process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const express = require('express');
const Database = require('better-sqlite3');

const settingsRepo = require('../src/services/repos/settingsRepo');

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('settingsRepo.getAuditLogs classifies system/agent vs user, searches, and clears by scope', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-audit-logs-'));
  const db = new Database(path.join(dir, 'panel.db'));

  t.after(async () => {
    try { db.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      detail TEXT,
      ip TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  db.prepare(`INSERT INTO users (id, username) VALUES (1, 'admin'), (2, 'alice')`).run();
  db.prepare(`
    INSERT INTO audit_log (id, user_id, action, detail, ip, created_at) VALUES
      (1, NULL, 'abuse_alert', 'agent alert', 'agent', '2026-12-06 01:00:00'),
      (2, NULL, 'panel_start', 'server started', 'system', '2026-12-06 01:00:00'),
      (3, 2, 'guard_config', 'updated "mode" & rules', '9.9.9.9', '2026-12-06 01:00:00'),
      (4, 2, 'sub_self_reset', 'reset by user', NULL, '2026-12-06 01:00:00'),
      (5, 2, 'tg_bind', 'bound tg', 'tg_bind', '2026-12-06 01:00:00')
  `).run();

  settingsRepo.init({ getDb: () => db });

  // 1. system includes system/agent/tg_bind; deterministic order DESC by id
  const sysAll = settingsRepo.getAuditLogs(50, 0, 'system');
  assert.deepEqual(sysAll.rows.map(r => r.id), [5, 2, 1]);

  // 2. user includes real IP AND NULL IP, excludes system/agent/tg_bind
  const userAll = settingsRepo.getAuditLogs(50, 0, 'user');
  assert.deepEqual(userAll.rows.map(r => r.id), [4, 3]);

  // 3. search matches IP, username, detail
  const searched = settingsRepo.getAuditLogs(50, 0, 'all', { search: '9.9.9.9' });
  assert.deepEqual(searched.rows.map(r => r.id), [3]);

  // 4. clearAuditLogs('system') removes only system/agent logs and preserves user logs
  const clearSys = settingsRepo.clearAuditLogs('system');
  assert.equal(clearSys.changes, 3);
  const remaining = settingsRepo.getAuditLogs(50, 0, 'all');
  assert.deepEqual(remaining.rows.map(r => r.id), [4, 3]);
});

test('GET /logs avoids double escaping, translates action labels, and clamps page; POST /logs/clear forwards scope', async (t) => {
  const routePath = require.resolve('../src/routes/admin/adminSettings');
  const dbPath = require.resolve('../src/services/database');
  const prevRoute = require.cache[routePath];
  const prevDb = require.cache[dbPath];

  let lastLogsArgs = null;
  const clearCalls = [];
  const auditCalls = [];

  const mockDb = {
    getAuditLogs: (...args) => {
      lastLogsArgs = args;
      return {
        total: 2,
        rows: [
          {
            id: 9,
            action: 'guard_config',
            detail: 'updated "rule" & <ok>',
            username: 'admin',
            ip: '1.2.3.4',
            created_at: '2026-12-06 01:00:00',
          },
          {
            id: 10,
            action: 'fortune_draw',
            detail: 'draw',
            username: 'alice',
            ip: 'web_fortune',
            created_at: '2026-12-06 01:00:00',
          },
        ],
      };
    },
    clearAuditLogs: (type) => {
      clearCalls.push(type);
      return { changes: 42 };
    },
    addAuditLog: (...args) => auditCalls.push(args),
  };

  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

  t.after(() => {
    delete require.cache[routePath];
    if (prevRoute) require.cache[routePath] = prevRoute;
    if (prevDb) require.cache[dbPath] = prevDb;
    else delete require.cache[dbPath];
  });

  const router = require('../src/routes/admin/adminSettings');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 1 }; next(); });
  app.use('/admin/api', router);
  const { server, baseUrl } = await startServer(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await fetch(`${baseUrl}/admin/api/logs?page=-4&type=invalid&search=rule`);
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.page, 1);
  assert.equal(body.type, 'all');
  assert.deepEqual(lastLogsArgs, [50, 0, 'all', { search: 'rule' }]);
  assert.equal(body.rows[0].detail, 'updated "rule" & <ok>');
  assert.equal(body.rows[0].action_label, '更新风控配置');
  assert.equal(body.rows[1].action_label, '仙姑灵签');
  assert.equal(body.rows[0].created_at_display, '2026-12-06 09:00');

  const clrRes = await fetch(`${baseUrl}/admin/api/logs/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'system' }),
  });
  assert.equal(clrRes.status, 200);
  const clrBody = await clrRes.json();
  assert.deepEqual(clrBody, { ok: true, cleared: 42, type: 'system' });
  assert.deepEqual(clearCalls, ['system']);
  assert.equal(auditCalls.length, 1);

  // Verify subscription.js no longer writes sub*_fetch audit logs and noisy button is gone from UI
  const subCode = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'subscription.js'), 'utf8');
  assert.ok(!subCode.includes('suball_fetch'));
  const secEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'partials', 'admin-sections.ejs'), 'utf8');
  assert.ok(!secEjs.includes('btn-clear-noisy-logs'));
  assert.ok(!secEjs.includes('log-hide-noisy'));
});
