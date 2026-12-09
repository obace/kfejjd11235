const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const subAccessRepo = require('../src/services/repos/subAccessRepo');

test('sub access v2 aggregates success/deny stats from event stream', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-sub-event-'));
  const dbPath = path.join(dir, 'panel.db');
  const db = new Database(dbPath);

  t.after(async () => {
    try { db.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL
    );
    CREATE TABLE sub_access_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      ip TEXT NOT NULL,
      ua TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE sub_access_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      token_prefix TEXT DEFAULT '',
      route TEXT DEFAULT 'sub',
      result TEXT NOT NULL DEFAULT 'allow',
      reason TEXT DEFAULT 'ok',
      ip TEXT DEFAULT '',
      ua TEXT DEFAULT '',
      client_type TEXT DEFAULT '',
      http_status INTEGER DEFAULT 200,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  db.prepare(`INSERT INTO users (id, username) VALUES (1, 'alice'), (2, 'bob')`).run();

  subAccessRepo.init({ getDb: () => db });

  subAccessRepo.logSubAccessEvent({
    userId: 1,
    tokenPrefix: 'tok-a',
    route: 'sub',
    result: 'allow',
    reason: 'ok',
    ip: '1.1.1.1',
    ua: 'clash',
    clientType: 'clash',
    httpStatus: 200,
  });
  subAccessRepo.logSubAccessEvent({
    userId: 1,
    tokenPrefix: 'tok-a',
    route: 'sub',
    result: 'deny',
    reason: 'unknown_ua',
    ip: '1.1.1.2',
    ua: 'Mozilla/5.0',
    clientType: 'v2ray',
    httpStatus: 403,
  });
  subAccessRepo.logSubAccessEvent({
    userId: 1,
    tokenPrefix: 'tok-a',
    route: 'sub',
    result: 'deny',
    reason: 'unknown_ua',
    ip: '1.1.1.3',
    ua: 'curl/8.0',
    clientType: 'v2ray',
    httpStatus: 403,
  });
  subAccessRepo.logSubAccessEvent({
    userId: 1,
    tokenPrefix: 'tok-a',
    route: 'sub6',
    result: 'allow',
    reason: 'ok_cache',
    ip: '1.1.1.1',
    ua: 'clash',
    clientType: 'clash',
    httpStatus: 200,
  });
  subAccessRepo.logSubAccessEvent({
    userId: 2,
    tokenPrefix: 'tok-b',
    route: 'sub',
    result: 'allow',
    reason: 'ok',
    ip: '2.2.2.2',
    ua: 'clash',
    clientType: 'clash',
    httpStatus: 200,
  });

  const overview = subAccessRepo.getSubEventOverview(24);
  assert.equal(overview.total_requests, 5);
  assert.equal(overview.allow_requests, 3);
  assert.equal(overview.deny_requests, 2);
  assert.equal(overview.user_count, 2);
  assert.equal(overview.denied_user_count, 1);
  assert.equal(overview.deny_reasons[0].reason, 'unknown_ua');
  assert.equal(overview.deny_reasons[0].count, 2);

  const stats = subAccessRepo.getSubAccessStatsV2(24, 20, 0, false, 'request');
  assert.equal(stats.total, 2);
  const alice = stats.data.find((r) => r.user_id === 1);
  assert.ok(alice);
  assert.equal(alice.request_count, 4);
  assert.equal(alice.ok_count, 2);
  assert.equal(alice.deny_count, 2);
  assert.equal(alice.ip_count, 3);
  assert.equal(alice.top_deny_reason, 'unknown_ua');

  const detail = subAccessRepo.getSubAccessUserDetailV2(1, 24);
  assert.equal(detail.summary.request_count, 4);
  assert.equal(detail.summary.ok_count, 2);
  assert.equal(detail.summary.deny_count, 2);
  assert.equal(detail.reasons[0].reason, 'unknown_ua');
  assert.equal(detail.reasons[0].count, 2);
  assert.ok(detail.routes.some((r) => r.route === 'sub6'));
  assert.ok(detail.timeline.length >= 1);
});

test('sub access repo counts distinct UAs case-insensitively and clears recent window', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-sub-ua-window-'));
  const dbPath = path.join(dir, 'panel.db');
  const db = new Database(dbPath);

  t.after(async () => {
    try { db.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL
    );
    CREATE TABLE sub_access_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      ip TEXT NOT NULL,
      ua TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE sub_access_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      token_prefix TEXT DEFAULT '',
      route TEXT DEFAULT 'sub',
      result TEXT NOT NULL DEFAULT 'allow',
      reason TEXT DEFAULT 'ok',
      ip TEXT DEFAULT '',
      ua TEXT DEFAULT '',
      client_type TEXT DEFAULT '',
      http_status INTEGER DEFAULT 200,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare(`INSERT INTO users (id, username) VALUES (1, 'alice')`).run();

  subAccessRepo.init({ getDb: () => db });

  db.prepare(`
    INSERT INTO sub_access_log (user_id, ip, ua, created_at) VALUES
    (1, '1.1.1.1', 'Clash', datetime('now')),
    (1, '1.1.1.2', ' clash ', datetime('now')),
    (1, '1.1.1.3', 'v2rayN/6.45', datetime('now')),
    (1, '1.1.1.4', '', datetime('now')),
    (1, '1.1.1.5', 'Shadowrocket', datetime('now', '-30 hours'))
  `).run();
  db.prepare(`
    INSERT INTO sub_access_event (user_id, token_prefix, route, result, reason, ip, ua, client_type, http_status, created_at) VALUES
    (1, 'tok-a', 'sub', 'allow', 'ok', '1.1.1.1', 'Clash', 'clash', 200, datetime('now')),
    (1, 'tok-a', 'sub', 'allow', 'ok', '1.1.1.2', 'v2rayN/6.45', 'v2ray', 200, datetime('now')),
    (1, 'tok-a', 'sub', 'allow', 'ok', '1.1.1.3', 'Shadowrocket', 'clash', 200, datetime('now', '-30 hours'))
  `).run();

  assert.equal(subAccessRepo.countDistinctSubAccessUas(1, 24), 2);

  subAccessRepo.clearSubAccessWindow(1, 24);

  const recentLogCount = db.prepare(`
    SELECT COUNT(*) AS c FROM sub_access_log
    WHERE user_id = 1 AND created_at > datetime('now', '-24 hours')
  `).get().c;
  const recentEventCount = db.prepare(`
    SELECT COUNT(*) AS c FROM sub_access_event
    WHERE user_id = 1 AND created_at > datetime('now', '-24 hours')
  `).get().c;
  const oldLogCount = db.prepare(`
    SELECT COUNT(*) AS c FROM sub_access_log
    WHERE user_id = 1 AND created_at <= datetime('now', '-24 hours')
  `).get().c;

  assert.equal(recentLogCount, 0);
  assert.equal(recentEventCount, 0);
  assert.equal(oldLogCount, 1);
});

test('subAccessRepo splits valid vs invalid_token overview, supports search, and aligns onlyHigh filter with buildRiskLevel', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-sub-sec-v2-'));
  const dbPath = path.join(dir, 'panel.db');
  const db = new Database(dbPath);

  t.after(async () => {
    try { db.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    CREATE TABLE sub_access_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      token_prefix TEXT DEFAULT '',
      route TEXT DEFAULT 'sub',
      result TEXT NOT NULL DEFAULT 'allow',
      reason TEXT DEFAULT 'ok',
      ip TEXT DEFAULT '',
      ua TEXT DEFAULT '',
      client_type TEXT DEFAULT '',
      http_status INTEGER DEFAULT 200,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare(`INSERT INTO users (id, username) VALUES (1, 'alice'), (2, 'bob_mid')`).run();
  subAccessRepo.init({ getDb: () => db });

  // 有效用户 1: 8 个不同 UA -> 应判定为 high
  for (let i = 1; i <= 8; i++) {
    subAccessRepo.logSubAccessEvent({
      userId: 1, tokenPrefix: 'tok1', route: 'sub', result: 'allow', reason: 'ok',
      ip: '1.1.1.1', ua: 'Client-' + i, httpStatus: 200,
    });
  }
  // 有效用户 2: 8 个不同 IP, 1 个 UA, 无拒绝 -> 应判定为 mid，不能被 onlyHigh 误筛进来
  for (let i = 1; i <= 8; i++) {
    subAccessRepo.logSubAccessEvent({
      userId: 2, tokenPrefix: 'tok2', route: 'sub', result: 'allow', reason: 'ok',
      ip: '2.2.2.' + i, ua: 'Clash', httpStatus: 200,
    });
  }
  // 匿名失效 token 拦截 3 次
  for (let i = 0; i < 3; i++) {
    subAccessRepo.logSubAccessEvent({
      userId: null, tokenPrefix: 'dead1234', route: 'sub', result: 'deny', reason: 'invalid_token',
      ip: '9.9.9.9', ua: 'Clash', httpStatus: 403,
    });
  }

  const ov = subAccessRepo.getSubEventOverview(24);
  assert.equal(ov.total_requests, 19);
  assert.equal(ov.valid_total_requests, 16);
  assert.equal(ov.valid_allow_rate, 100);
  assert.equal(ov.anon_deny_requests, 3);
  assert.equal(ov.invalid_token_requests, 3);
  assert.equal(ov.top_invalid_tokens.length, 1);
  assert.equal(ov.top_invalid_tokens[0].token_prefix, 'dead1234');
  assert.equal(ov.top_invalid_tokens[0].count, 3);

  const highOnly = subAccessRepo.getSubAccessStatsV2(24, 20, 0, true, 'request', '');
  assert.equal(highOnly.total, 1);
  assert.equal(highOnly.data[0].user_id, 1);
  assert.equal(highOnly.data[0].risk_level, 'high');

  const searchByName = subAccessRepo.getSubAccessStatsV2(24, 20, 0, false, 'request', 'bob_');
  assert.equal(searchByName.total, 1);
  assert.equal(searchByName.data[0].user_id, 2);

  const searchById = subAccessRepo.getSubAccessStatsV2(24, 20, 0, false, 'request', '1');
  assert.equal(searchById.total, 1);
  assert.equal(searchById.data[0].user_id, 1);
});


test('countDistinctSubAccessUas counts only allowed proxy clients, ignores browsers/bots, and merges minor versions', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-ua-family-'));
  const db = new Database(path.join(dir, 'panel.db'));
  t.after(async () => {
    try { db.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    CREATE TABLE sub_access_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ip TEXT NOT NULL, ua TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE sub_access_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, token_prefix TEXT DEFAULT '', route TEXT DEFAULT 'sub',
      result TEXT NOT NULL DEFAULT 'allow', reason TEXT DEFAULT 'ok', ip TEXT DEFAULT '', ua TEXT DEFAULT '',
      client_type TEXT DEFAULT '', http_status INTEGER DEFAULT 200, created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare(`INSERT INTO users (id, username) VALUES (1, 'alice')`).run();
  subAccessRepo.init({ getDb: () => db });

  const ins = db.prepare(`
    INSERT INTO sub_access_event (user_id, result, http_status, ua, created_at) VALUES (1, ?, ?, ?, datetime('now'))
  `);
  // 1. Allowed proxy clients across version upgrades -> should collapse into 3 distinct families
  ins.run('allow', 200, 'clash.meta/v1.19.29');
  ins.run('allow', 200, 'clash.meta/v1.19.32');
  ins.run('allow', 200, 'clash-meta');
  ins.run('allow', 200, 'FlClash/v0.8.93 clash-verge Platform/android');
  ins.run('allow', 200, 'FlClash/v0.9.3 clash-verge Platform/android');
  ins.run('allow', 200, 'FlClash/v0.9.2 clash-verge Platform/windows');

  // 2. Allowed browser & link preview crawlers -> MUST be ignored
  ins.run('allow', 200, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36');
  ins.run('allow', 200, 'Mozilla/5.0 (Linux; Android 16) MicroMessenger/8.0.56 WeChat');
  ins.run('allow', 200, 'TelegramBot (like TwitterBot)');

  // 3. Denied/rate-limited requests -> MUST NOT be counted even if proxy UA
  ins.run('deny', 403, 'Shadowrocket/3488 CFNetwork/3826.600.41.2.1 Darwin/24.6.0');
  ins.run('deny', 429, 'Loon/1015 CFNetwork/3826.600.41.2.1 Darwin/24.6.0');

  assert.equal(subAccessRepo.countDistinctSubAccessUas(1, 24), 3);
});
