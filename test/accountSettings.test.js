process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const express = require('express');
const ejs = require('ejs');
const Database = require('better-sqlite3');

const db = require('../src/services/database');
const settingsRepo = require('../src/services/repos/settingsRepo');
const { hashPassword, verifyPassword } = require('../src/utils/password');
const { toSqlUtc } = require('../src/utils/time');

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function makePanelTestDb() {
  const d = new Database(':memory:');
  d.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      auth_type TEXT DEFAULT 'email',
      username TEXT UNIQUE NOT NULL,
      name TEXT,
      trust_level INTEGER DEFAULT 1,
      email TEXT,
      password_hash TEXT,
      sub_token TEXT UNIQUE NOT NULL,
      telegram_id TEXT,
      tg_bind_token TEXT,
      is_admin INTEGER DEFAULT 0,
      is_blocked INTEGER DEFAULT 0,
      is_frozen INTEGER DEFAULT 0,
      traffic_limit INTEGER DEFAULT 53687091200,
      expires_at TEXT,
      created_at TEXT DEFAULT '2026-12-01 00:00:00'
    );
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      detail TEXT,
      ip TEXT,
      ua TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  return d;
}

test('settingsRepo writes ua and getUserSecurityLogs excludes IP completely', () => {
  const d = makePanelTestDb();
  settingsRepo.init({ getDb: () => d });

  settingsRepo.addAuditLog(10, 'login_email', '用户 test 邮箱登录', '203.0.113.88', 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0');
  settingsRepo.addAuditLog(10, 'sub_self_reset', 'ip=203.0.113.88', '203.0.113.88', 'Mozilla/5.0 (iPhone) Safari/605.1');
  settingsRepo.addAuditLog(10, 'admin_secret_op', '不应暴露给用户的内部动作', '198.51.100.1', 'curl/8.0');

  const logs = settingsRepo.getUserSecurityLogs(10, 10);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].action, 'sub_self_reset');
  assert.match(logs[0].ua, /iPhone/);
  assert.equal('ip' in logs[0], false);
  assert.equal(logs[1].action, 'login_email');
  assert.match(logs[1].ua, /Chrome\/131/);
  assert.equal('ip' in logs[1], false);

  // Also test legacy table without ua column
  const legacyDb = new Database(':memory:');
  legacyDb.exec(`
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      detail TEXT,
      ip TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  settingsRepo.init({ getDb: () => legacyDb });
  settingsRepo.addAuditLog(5, 'login_email', 'legacy', '10.0.0.1', 'Chrome/131');
  const legacyLogs = settingsRepo.getUserSecurityLogs(5, 5);
  assert.equal(legacyLogs.length, 1);
  assert.equal(legacyLogs[0].ua, '');
  assert.equal('ip' in legacyLogs[0], false);
});

test('panel account APIs manage profile, password, 7-day TG unbind cooldown, 7d traffic & IP-free security logs', async (t) => {
  const d = makePanelTestDb();
  settingsRepo.init({ getDb: () => d });

  const pwHash = hashPassword('OldPass123!');
  d.prepare(`
    INSERT INTO users (id, auth_type, username, name, email, password_hash, sub_token, telegram_id, trust_level)
    VALUES (1, 'email', 'alice', 'Alice', 'alice@example.com', ?, 'sub-alice', '777888999', 1)
  `).run(pwHash);
  d.prepare(`
    INSERT INTO users (id, auth_type, username, name, email, password_hash, sub_token, telegram_id, trust_level)
    VALUES (2, 'nodeloc', 'bob', 'Bob', 'bob@example.com', NULL, 'sub-bob', NULL, 1)
  `).run();

  settingsRepo.addAuditLog(1, 'login_email', '用户 alice 邮箱登录', '203.0.113.77', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36');

  t.mock.method(db, 'getDb', () => d);
  t.mock.method(db, 'getUserById', (id) => d.prepare('SELECT * FROM users WHERE id = ?').get(id));
  t.mock.method(db, 'addAuditLog', (uid, action, detail, ip, ua) => settingsRepo.addAuditLog(uid, action, detail, ip, ua));
  t.mock.method(db, 'getUserSecurityLogs', (uid, lim) => settingsRepo.getUserSecurityLogs(uid, lim));
  t.mock.method(db, 'unbindTelegram', (uid) => {
    d.prepare('UPDATE users SET telegram_id = NULL, tg_bind_token = NULL WHERE id = ?').run(uid);
  });
  t.mock.method(db, 'getUserTraffic', () => ({
    total_up: 1024 * 1024,
    total_down: 5 * 1024 * 1024,
    free_bytes: 512 * 1024,
    billed_total: 5632 * 1024,
  }));
  t.mock.method(db, 'getUserTrafficDailyAgg', () => {
    const today = new Date().toISOString().slice(0, 10);
    return [{ date: today, total_up: 1024, total_down: 2048 }];
  });

  const panelRoutePath = require.resolve('../src/routes/panel');
  const tgbotPath = require.resolve('../src/services/tgbot');
  const prevTg = require.cache[tgbotPath];
  require.cache[tgbotPath] = {
    id: tgbotPath,
    filename: tgbotPath,
    loaded: true,
    exports: {
      generateBindToken: () => 'new-bind-token',
      getBotUsername: () => 'demo_test_bot',
    },
  };
  delete require.cache[panelRoutePath];
  const panelRouter = require('../src/routes/panel');

  let activeUserId = 1;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = d.prepare('SELECT * FROM users WHERE id = ?').get(activeUserId);
    req.isAuthenticated = () => true;
    req.session = { csrfToken: 'csrf-tok' };
    req.clientIp = '203.0.113.77';
    next();
  });
  app.use('/', panelRouter);

  const { server, baseUrl } = await startServer(app);
  t.after(() => {
    delete require.cache[panelRoutePath];
    if (prevTg) require.cache[tgbotPath] = prevTg;
    else delete require.cache[tgbotPath];
    return new Promise((resolve) => server.close(resolve));
  });

  // 1. Account overview: 7 days padded, TG bound, no IP exposed in JSON!
  let res = await fetch(`${baseUrl}/api/account/overview`);
  assert.equal(res.status, 200);
  const ovRaw = await res.text();
  assert.equal(ovRaw.includes('203.0.113.77'), false, 'Response must never leak user IP');
  const ov = JSON.parse(ovRaw);
  assert.equal(ov.ok, true);
  assert.equal(ov.profile.hasPassword, true);
  assert.equal(ov.tg.bound, true);
  assert.equal(ov.traffic.daily7.length, 7);
  assert.equal(ov.securityLogs.length, 1);
  assert.equal(ov.securityLogs[0].browserLabel, 'Chrome · Windows');
  assert.equal('ip' in ov.securityLogs[0], false);

  // 2. Profile update
  res = await fetch(`${baseUrl}/api/account/profile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 'csrf-tok', 'user-agent': 'Firefox/130.0 (X11; Linux x86_64)' },
    body: JSON.stringify({ name: 'Alice New' }),
  });
  assert.equal(res.status, 200);
  assert.equal(d.prepare('SELECT name FROM users WHERE id = 1').get().name, 'Alice New');

  // 3. Change password checks
  res = await fetch(`${baseUrl}/api/account/change-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 'csrf-tok' },
    body: JSON.stringify({ currentPassword: 'WrongPass', newPassword: 'NewPass456!', confirmPassword: 'NewPass456!' }),
  });
  assert.equal(res.status, 400);

  res = await fetch(`${baseUrl}/api/account/change-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 'csrf-tok', 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1' },
    body: JSON.stringify({ currentPassword: 'OldPass123!', newPassword: 'NewPass456!', confirmPassword: 'NewPass456!' }),
  });
  assert.equal(res.status, 200);
  const updatedHash = d.prepare('SELECT password_hash FROM users WHERE id = 1').get().password_hash;
  assert.equal(verifyPassword('NewPass456!', updatedHash), true);

  // OAuth user without password_hash cannot change password
  activeUserId = 2;
  res = await fetch(`${baseUrl}/api/account/change-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 'csrf-tok' },
    body: JSON.stringify({ currentPassword: 'x', newPassword: 'NewPass456!', confirmPassword: 'NewPass456!' }),
  });
  assert.equal(res.status, 400);
  activeUserId = 1;

  // 4. Self TG unbind succeeds & returns new bind link + sets 7-day cooldown
  res = await fetch(`${baseUrl}/api/tg-unbind`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 'csrf-tok', 'user-agent': 'Mozilla/5.0 (iPhone) Safari/605.1' },
    body: '{}',
  });
  const unbind1 = await res.json();
  assert.equal(unbind1.ok, true);
  assert.equal(unbind1.url, 'https://t.me/demo_test_bot?start=bind_new-bind-token');
  assert.equal(unbind1.command, '/bind new-bind-token');
  assert.equal(d.prepare('SELECT telegram_id FROM users WHERE id = 1').get().telegram_id, null);

  // Re-bind user and verify 2nd unbind within 7 days is blocked
  d.prepare("UPDATE users SET telegram_id = '111222333' WHERE id = 1").run();
  res = await fetch(`${baseUrl}/api/tg-unbind`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 'csrf-tok' },
    body: '{}',
  });
  const unbindBlocked = await res.json();
  assert.equal(unbindBlocked.ok, false);
  assert.match(unbindBlocked.error, /每 7 天仅限自助换绑 1 次/);

  // Backdate tg_unbind audit log by 8 days -> next unbind succeeds
  const eightDaysAgo = toSqlUtc(new Date(Date.now() - 8 * 86400000));
  d.prepare("UPDATE audit_log SET created_at = ? WHERE user_id = 1 AND action = 'tg_unbind'").run(eightDaysAgo);
  res = await fetch(`${baseUrl}/api/tg-unbind`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-csrf-token': 'csrf-tok' },
    body: '{}',
  });
  const unbind2 = await res.json();
  assert.equal(unbind2.ok, true);
});

test('POST /admin/api/users/:id/unbind-tg force unbinds TG regardless of cooldown', async () => {
  let unboundUserId = null;
  const fakeDb = {
    getUserById: (id) => (id === 9 ? { id: 9, username: 'target', telegram_id: '555666' } : null),
    unbindTelegram: (id) => { unboundUserId = id; },
    addAuditLog: () => {},
  };

  const routePath = require.resolve('../src/routes/admin/adminUsers');
  const dbPath = require.resolve('../src/services/database');
  const prevRoute = require.cache[routePath];
  const prevDb = require.cache[dbPath];
  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

  try {
    const router = require('../src/routes/admin/adminUsers');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 1, is_admin: 1 }; req.clientIp = '127.0.0.1'; next(); });
    app.use('/admin/api', router);

    const { server, baseUrl } = await startServer(app);
    try {
      const res = await fetch(`${baseUrl}/admin/api/users/9/unbind-tg`, { method: 'POST' });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
      assert.equal(unboundUserId, 9);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    delete require.cache[routePath];
    if (prevRoute) require.cache[routePath] = prevRoute; else delete require.cache[routePath];
    if (prevDb) require.cache[dbPath] = prevDb; else delete require.cache[dbPath];
  }
});

test('panel.ejs links to standalone /settings page without modal', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'panel.ejs'), {
    title: '节点面板',
    user: { id: 1, username: 'u', name: 'U', is_admin: 0, trust_level: 1 },
    userNodes: [],
    traffic: { total_up: 0, total_down: 0, billed_total: 0, free_bytes: 0 },
    globalTraffic: { total_up: 0, total_down: 0 },
    formatBytes: (n) => `${n} B`,
    trafficLimit: 50 * 1024 * 1024 * 1024,
    nodeAiTags: {},
    initialOnlineCount: 0,
    subUrl: 'https://example.com/sub/1',
    subUrl6: 'https://example.com/sub6/1',
    subHy2Url: 'https://example.com/subhy2/1',
    subAllUrl: 'https://example.com/suball/1',
    subVisibleVless: true,
    subVisibleSs: true,
    subVisibleHy2: true,
    announcement: '',
    nextUuidResetAt: -1,
    nextSubResetAt: -1,
    expiresAt: null,
    userGroup: { level: 1, name: 'VIP', badge: '🌿' },
    userGroupLabel: '🌿 VIP',
    tgBound: true,
    tgBotEnabled: true,
    tgBindGiftLabel: '50GB',
    uuidResetLabel: '不重置',
    subResetLabel: '不重置',
    activeInvite: null,
    activeInviteCodes: [],
    usedInviteCount: 0,
    invitePriceGb: 100,
    inviteBlockReason: '',
    inviteRemainingBytes: 50 * 1024 * 1024 * 1024,
    nextInviteGenerateAt: null,
    canGenerateInvite: false,
    canUseInviteFeature: true,
    inviteEnabled: false,
    nodelocPaymentEnabled: false,
    formatDateTimeInTimeZone: () => '',
    csrfToken: 'test-csrf',
    nonce: 'test-nonce',
  });
  assert.match(html, /href="\/settings"/);
  assert.match(html, /href="\/settings#tg"/);
  assert.equal(html.includes('id="account-settings-modal"'), false);
});

test('GET /settings renders standalone settings.ejs cleanly', async (t) => {
  t.mock.method(db, 'getUserById', () => ({
    id: 1,
    username: 'u',
    name: 'U',
    is_admin: 0,
    trust_level: 1,
  }));

  const panelRoutePath = require.resolve('../src/routes/panel');
  delete require.cache[panelRoutePath];
  const panelRouter = require('../src/routes/panel');

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => {
    req.user = { id: 1, username: 'u', name: 'U', is_admin: 0, trust_level: 1, is_blocked: 0 };
    req.isAuthenticated = () => true;
    req.session = { csrfToken: 'test-csrf' };
    res.locals.csrfToken = 'test-csrf';
    res.locals.nonce = 'test-nonce';
    next();
  });
  app.use('/', panelRouter);

  const { server, baseUrl } = await startServer(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await fetch(`${baseUrl}/settings`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /个人设置/);
  assert.match(html, /id="profile"/);
  assert.match(html, /id="tg"/);
  assert.match(html, /id="traffic"/);
  assert.match(html, /id="security"/);
  assert.match(html, /不记录也不展示任何 IP 地址/);
  // OAuth user without password_hash must not render password input fields
  assert.equal(html.includes('id="set-pw-form"'), false);
  assert.match(html, /第三方联合登录/);
});
