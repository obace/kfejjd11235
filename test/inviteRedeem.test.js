process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const Database = require('better-sqlite3');

const inviteRepo = require('../src/services/repos/inviteRepo');
const userRepo = require('../src/services/repos/userRepo');

const GB = 1024 * 1024 * 1024;

function createMemorySchema() {
  const d = new Database(':memory:');
  d.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      auth_type TEXT DEFAULT 'email',
      username TEXT UNIQUE NOT NULL,
      name TEXT,
      avatar_url TEXT,
      trust_level INTEGER DEFAULT 0,
      email TEXT,
      password_hash TEXT,
      oauth_provider TEXT,
      oauth_subject TEXT,
      sub_token TEXT UNIQUE NOT NULL,
      telegram_id TEXT,
      is_admin INTEGER DEFAULT 0,
      is_blocked INTEGER DEFAULT 0,
      is_frozen INTEGER DEFAULT 0,
      freeze_reason TEXT,
      traffic_limit INTEGER DEFAULT -1,
      expires_at TEXT,
      last_login TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE invite_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inviter_user_id INTEGER NOT NULL,
      code TEXT UNIQUE NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_by_user_id INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE identity_gift_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identifier_type TEXT NOT NULL,
      identifier_val TEXT UNIQUE NOT NULL,
      trial_granted INTEGER DEFAULT 0,
      tg_gift_granted INTEGER DEFAULT 0,
      last_user_id INTEGER,
      last_claimed_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  return d;
}

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test('inviteRepo deducts configured GB traffic, enforces daily 1 per Beijing day, and handles insufficient/infinite traffic', () => {
  const d = createMemorySchema();
  const settings = { invite_code_price_gb: '100' };
  const billedByUser = { 2: 20 * GB, 3: 0, 4: 0 };

  d.prepare(`INSERT INTO users (id, username, sub_token, is_admin, traffic_limit) VALUES (1, 'admin', 'tok1', 1, -1)`).run();
  d.prepare(`INSERT INTO users (id, username, sub_token, is_admin, traffic_limit) VALUES (2, 'alice', 'tok2', 0, ?)`).run(150 * GB);
  d.prepare(`INSERT INTO users (id, username, sub_token, is_admin, traffic_limit) VALUES (3, 'bob', 'tok3', 0, ?)`).run(80 * GB);
  d.prepare(`INSERT INTO users (id, username, sub_token, is_admin, traffic_limit) VALUES (4, 'unlim', 'tok4', 0, -1)`).run();

  inviteRepo.init({
    getDb: () => d,
    getUserById: (id) => d.prepare('SELECT * FROM users WHERE id = ?').get(id),
    getUserTraffic: (id) => ({ billed_total: billedByUser[id] || 0 }),
    getSetting: (k) => settings[k] ?? '',
    addAuditLog: () => {},
  });

  // bob has only 80GB (<100GB)
  const bobFail = inviteRepo.generateInviteCodeForUser(3, false, new Date('2026-12-12T04:00:00Z'));
  assert.equal(bobFail.ok, false);
  assert.equal(bobFail.reason, 'insufficient_traffic');
  assert.equal(d.prepare('SELECT traffic_limit FROM users WHERE id = 3').get().traffic_limit, 80 * GB);

  // unlim non-admin (-1) cannot deduct
  const unlimFail = inviteRepo.generateInviteCodeForUser(4, false, new Date('2026-12-12T04:00:00Z'));
  assert.equal(unlimFail.ok, false);
  assert.equal(unlimFail.reason, 'infinite_unsupported');

  // alice has 150GB limit, 20GB billed -> 130GB remaining -> deducts 100GB leaving 50GB traffic_limit (30GB remaining)
  const day1 = new Date('2026-12-12T04:00:00Z'); // 12:00 Asia/Shanghai on 2026-12-12
  const aliceOk = inviteRepo.generateInviteCodeForUser(2, false, day1);
  assert.equal(aliceOk.ok, true);
  assert.equal(aliceOk.priceGb, 100);
  assert.equal(aliceOk.costBytes, 100 * GB);
  assert.ok(aliceOk.invite && aliceOk.invite.code);
  assert.equal(d.prepare('SELECT traffic_limit FROM users WHERE id = 2').get().traffic_limit, 50 * GB);

  // 2nd attempt same Beijing day -> blocked by daily_limit, traffic NOT deducted
  const aliceDay1Again = inviteRepo.generateInviteCodeForUser(2, false, new Date('2026-12-12T10:00:00Z'));
  assert.equal(aliceDay1Again.ok, false);
  assert.equal(aliceDay1Again.reason, 'daily_limit');
  assert.equal(d.prepare('SELECT traffic_limit FROM users WHERE id = 2').get().traffic_limit, 50 * GB);

  // Admin adjusts price to 25 GB; on next Beijing day (2026-12-13 00:05 Asia/Shanghai = 2026-12-12 16:05Z), alice succeeds with remaining 30GB!
  settings.invite_code_price_gb = '25';
  const day2 = new Date('2026-12-12T16:05:00Z');
  const aliceDay2 = inviteRepo.generateInviteCodeForUser(2, false, day2);
  assert.equal(aliceDay2.ok, true);
  assert.equal(aliceDay2.priceGb, 25);
  assert.equal(d.prepare('SELECT traffic_limit FROM users WHERE id = 2').get().traffic_limit, 25 * GB);
  assert.equal(aliceDay2.activeCodes.length, 2);

  // Admin generates without traffic deduction or daily cap
  const admin1 = inviteRepo.generateInviteCodeForUser(1, true, day1);
  const admin2 = inviteRepo.generateInviteCodeForUser(1, true, day1);
  assert.equal(admin1.ok, true);
  assert.equal(admin2.ok, true);
  assert.equal(admin1.costBytes, 0);
});

test('createInvitedEmailUser acts as entry ticket with standard 1GB trial, no extra invite gift, and preserves TG bind gift', () => {
  const d = createMemorySchema();
  const settings = {
    default_traffic_limit: String(100 * GB),
    default_user_group: '1',
  };

  d.prepare(`INSERT INTO users (id, username, email, sub_token, trust_level, traffic_limit) VALUES (1, 'inviter', 'inv@example.com', 'tok1', 1, ?)`).run(50 * GB);
  d.prepare(`INSERT INTO invite_codes (inviter_user_id, code, expires_at) VALUES (1, 'ENTRY001', '9999-12-31 23:59:59')`).run();

  userRepo.init({
    getDb: () => d,
    getSetting: (k) => settings[k] ?? '',
    notify: { userRegister: () => {} },
    addAuditLog: () => {},
  });

  const invitee = userRepo.createInvitedEmailUser({
    username: 'invitee1',
    email: 'invitee1@example.com',
    passwordHash: 'hashed-pw',
    displayName: 'Invitee One',
    inviteCode: 'entry001',
    ip: '127.0.0.1',
  });

  // Invitee gets only standard 1GB trial traffic (no extra 30GB bonus) and stays unbound to TG
  assert.equal(invitee.traffic_limit, 1 * GB);
  assert.equal(invitee.is_frozen, 0);
  assert.equal(invitee.telegram_id, null);

  // Inviter receives zero reward
  const inviterAfter = d.prepare('SELECT traffic_limit FROM users WHERE id = 1').get();
  assert.equal(inviterAfter.traffic_limit, 50 * GB);

  // Invite code is marked used
  const codeRow = d.prepare("SELECT * FROM invite_codes WHERE code = 'ENTRY001'").get();
  assert.ok(codeRow.used_at);
  assert.equal(codeRow.used_by_user_id, invitee.id);

  // Invitee still complies with TG bind gift rule later (receives standard 100GB bind gift)
  const ledger = d.prepare("SELECT * FROM identity_gift_ledger WHERE identifier_val = 'email:invitee1@example.com'").get();
  assert.equal(ledger.tg_gift_granted, 0);
  d.prepare("UPDATE users SET telegram_id = '999888' WHERE id = ?").run(invitee.id);
  const tgGift = userRepo.grantTgBindGift(invitee.id);
  assert.equal(tgGift.granted, true);
  assert.equal(tgGift.bytes, 100 * GB);
  assert.equal(d.prepare('SELECT traffic_limit FROM users WHERE id = ?').get(invitee.id).traffic_limit, 101 * GB);
});

test('admin settings endpoints toggle invite_registration_enabled and validate invite_code_price_gb', async () => {
  const settings = {};
  const fakeDb = {
    getSetting: (k) => settings[k] ?? '',
    setSetting: (k, v) => { settings[k] = String(v); },
    addAuditLog: () => {},
  };

  const routePath = require.resolve('../src/routes/admin/adminSettings');
  const dbPath = require.resolve('../src/services/database');
  const prevRoute = require.cache[routePath];
  const prevDb = require.cache[dbPath];

  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

  try {
    const router = require('../src/routes/admin/adminSettings');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 1, is_admin: 1 };
      req.clientIp = '127.0.0.1';
      next();
    });
    app.use('/admin/api', router);

    const { server, baseUrl } = await startServer(app);
    try {
      let res = await fetch(`${baseUrl}/admin/api/invite-registration-open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ open: true }),
      });
      assert.equal(res.status, 200);
      assert.equal(settings.invite_registration_enabled, 'true');

      res = await fetch(`${baseUrl}/admin/api/invite-registration-open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ open: false }),
      });
      assert.equal(res.status, 200);
      assert.equal(settings.invite_registration_enabled, 'false');

      res = await fetch(`${baseUrl}/admin/api/invite-price`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priceGb: 0 }),
      });
      assert.equal(res.status, 400);

      res = await fetch(`${baseUrl}/admin/api/invite-price`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priceGb: 55.5 }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, priceGb: 55.5 });
      assert.equal(settings.invite_code_price_gb, '55.5');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    delete require.cache[routePath];
    if (prevRoute) require.cache[routePath] = prevRoute;
    else delete require.cache[routePath];
    if (prevDb) require.cache[dbPath] = prevDb;
    else delete require.cache[dbPath];
  }
});
