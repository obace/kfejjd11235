process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const express = require('express');
const Database = require('better-sqlite3');

const userRepo = require('../src/services/repos/userRepo');

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function withMockedAdminUsersRouter(mockDb, mockConfigEvents, fn) {
  const routePath = require.resolve('../src/routes/admin/adminUsers');
  const dbPath = require.resolve('../src/services/database');
  const eventsPath = require.resolve('../src/services/configEvents');
  const prevRoute = require.cache[routePath];
  const prevDb = require.cache[dbPath];
  const prevEvents = require.cache[eventsPath];

  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
  if (mockConfigEvents) {
    require.cache[eventsPath] = { id: eventsPath, filename: eventsPath, loaded: true, exports: mockConfigEvents };
  }

  try {
    const router = require('../src/routes/admin/adminUsers');
    await fn(router);
  } finally {
    delete require.cache[routePath];
    if (prevRoute) require.cache[routePath] = prevRoute;
    if (prevDb) require.cache[dbPath] = prevDb;
    else delete require.cache[dbPath];
    if (prevEvents) require.cache[eventsPath] = prevEvents;
    else delete require.cache[eventsPath];
  }
}

test('userRepo.getAllUsersPaged sanitizes secrets, supports id/email/tg search and status filters', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-user-list-'));
  const db = new Database(path.join(dir, 'panel.db'));

  t.after(async () => {
    try { db.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      name TEXT,
      email TEXT,
      telegram_id TEXT,
      password_hash TEXT,
      sub_token TEXT NOT NULL,
      tg_bind_token TEXT,
      traffic_limit INTEGER DEFAULT 0,
      is_admin INTEGER DEFAULT 0,
      is_blocked INTEGER DEFAULT 0,
      is_frozen INTEGER DEFAULT 0,
      trust_level INTEGER DEFAULT 0,
      expires_at TEXT,
      last_login TEXT
    );
    CREATE TABLE traffic_user_total (
      user_id INTEGER PRIMARY KEY,
      total_up INTEGER DEFAULT 0,
      total_down INTEGER DEFAULT 0,
      free_bytes INTEGER DEFAULT 0
    );
  `);

  db.prepare(`
    INSERT INTO users (id, username, name, email, telegram_id, password_hash, sub_token, tg_bind_token, traffic_limit, is_admin, is_blocked, is_frozen, expires_at)
    VALUES
      (101, 'alice', 'Alice', 'alice@example.com', '880011', 'hash1', 'sub1', 'bind1', 1000, 0, 0, 0, '2099-01-01 00:00:00'),
      (102, 'bob', 'Bob', 'bob@corp.test', '880022', 'hash2', 'sub2', 'bind2', 1000, 0, 0, 1, '2099-01-01 00:00:00'),
      (103, 'carol', 'Carol', 'carol@example.com', NULL, 'hash3', 'sub3', 'bind3', 1000, 0, 1, 0, '2099-01-01 00:00:00'),
      (104, 'dave', 'Dave', 'dave@example.com', NULL, 'hash4', 'sub4', 'bind4', 1000, 0, 0, 0, '2020-01-01 00:00:00'),
      (105, 'eve', 'Eve', 'eve@example.com', NULL, 'hash5', 'sub5', 'bind5', 500, 1, 0, 0, NULL)
  `).run();

  db.prepare(`
    INSERT INTO traffic_user_total (user_id, total_up, total_down, free_bytes)
    VALUES (105, 600, 0, 100), (101, 100, 100, 0)
  `).run();

  userRepo.init({ getDb: () => db });

  const all = userRepo.getAllUsersPaged(20, 0, '', 'id', 'ASC');
  assert.equal(all.total, 5);
  for (const row of all.rows) {
    assert.equal('password_hash' in row, false);
    assert.equal('sub_token' in row, false);
    assert.equal('tg_bind_token' in row, false);
  }

  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, '103', 'id', 'ASC').rows.map(r => r.id), [103]);
  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, '880022', 'id', 'ASC').rows.map(r => r.id), [102]);
  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, 'bob@corp', 'id', 'ASC').rows.map(r => r.id), [102]);

  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, '', 'id', 'ASC', 'normal').rows.map(r => r.id), [101, 105]);
  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, '', 'id', 'ASC', 'frozen').rows.map(r => r.id), [102]);
  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, '', 'id', 'ASC', 'blocked').rows.map(r => r.id), [103]);
  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, '', 'id', 'ASC', 'expired').rows.map(r => r.id), [104]);
  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, '', 'id', 'ASC', 'exhausted').rows.map(r => r.id), [105]);
  assert.deepEqual(userRepo.getAllUsersPaged(20, 0, '', 'id', 'ASC', 'admin').rows.map(r => r.id), [105]);
});

test('GET /admin/api/users strips secrets, formats Asia/Shanghai display fields, and clamps page', async (t) => {
  let lastCall = null;
  const mockDb = {
    getAllUsersPaged: (...args) => {
      lastCall = args;
      return {
        total: 2,
        rows: [
          {
            id: 1,
            username: 'alice',
            password_hash: 'secret-hash',
            sub_token: 'secret-sub-token',
            tg_bind_token: 'secret-bind-token',
            last_login: '2026-02-27 16:30:45',
            expires_at: '2026-02-27 16:30:00',
          },
          {
            id: 2,
            username: 'bob',
            last_login: null,
            expires_at: '2099-06-01 00:00:00',
          },
        ],
      };
    },
  };

  await withMockedAdminUsersRouter(mockDb, null, async (router) => {
    const app = express();
    app.use('/admin/api', router);
    const { server, baseUrl } = await startServer(app);
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const resp = await fetch(`${baseUrl}/admin/api/users?page=-3&status=frozen&search=alice`);
    assert.equal(resp.status, 200);
    const body = await resp.json();

    assert.equal(body.page, 1);
    assert.equal(lastCall[0], 20);
    assert.equal(lastCall[1], 0);
    assert.equal(lastCall[2], 'alice');
    assert.equal(lastCall[5], 'frozen');

    const [first, second] = body.rows;
    assert.equal('password_hash' in first, false);
    assert.equal('sub_token' in first, false);
    assert.equal('tg_bind_token' in first, false);
    assert.equal(first.last_login_display, '2026-02-28 00:30');
    assert.equal(first.expires_at_display, '2026-02-28');
    assert.equal(first.is_expired, true);

    assert.equal(second.last_login_display, '-');
    assert.equal(second.expires_at_display, '2099-06-01');
    assert.equal(second.is_expired, false);
  });
});

test('POST /admin/api/users/:id/reset-token rotates node UUIDs when rotateUuid=true', async (t) => {
  const calls = { resetSub: 0, rotateUuid: 0, syncAll: 0 };
  const mockDb = {
    getUserById: (id) => (id === 7 ? { id: 7, username: 'tester' } : null),
    resetSubToken: () => { calls.resetSub++; },
    rotateUserAllNodeUuids: (id) => { calls.rotateUuid++; assert.equal(id, 7); return 3; },
    addAuditLog: () => {},
  };
  const mockEvents = {
    emitSyncAll: () => { calls.syncAll++; },
  };

  await withMockedAdminUsersRouter(mockDb, mockEvents, async (router) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 1, username: 'admin' }; next(); });
    app.use('/admin/api', router);
    const { server, baseUrl } = await startServer(app);
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const res1 = await fetch(`${baseUrl}/admin/api/users/7/reset-token`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ rotateUuid: true }),
    });
    const d1 = await res1.json();
    assert.equal(res1.status, 200);
    assert.equal(d1.ok, true);
    assert.equal(d1.rotatedCount, 3);
    assert.deepEqual(calls, { resetSub: 1, rotateUuid: 1, syncAll: 1 });

    const res2 = await fetch(`${baseUrl}/admin/api/users/7/reset-token`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const d2 = await res2.json();
    assert.equal(d2.ok, true);
    assert.equal(d2.rotatedCount, 0);
    assert.deepEqual(calls, { resetSub: 2, rotateUuid: 1, syncAll: 1 });
  });
});
