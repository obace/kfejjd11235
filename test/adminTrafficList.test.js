process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const express = require('express');
const Database = require('better-sqlite3');

const trafficRepo = require('../src/services/repos/trafficRepo');
const { dateKeyInTimeZone, dateKeyDaysAgo } = require('../src/utils/time');

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('trafficRepo validates ranges, uses traffic_user_total for all-time, sorts, and pads trend days', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-traffic-list-'));
  const db = new Database(path.join(dir, 'panel.db'));

  t.after(async () => {
    try { db.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      name TEXT
    );
    CREATE TABLE nodes (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT DEFAULT 'vless',
      is_active INTEGER DEFAULT 1
    );
    CREATE TABLE traffic_daily (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      node_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      uplink INTEGER DEFAULT 0,
      downlink INTEGER DEFAULT 0,
      UNIQUE(user_id, node_id, date)
    );
    CREATE TABLE traffic_user_total (
      user_id INTEGER PRIMARY KEY,
      total_up INTEGER DEFAULT 0,
      total_down INTEGER DEFAULT 0,
      free_bytes INTEGER DEFAULT 0
    );
  `);

  const today = dateKeyInTimeZone(new Date(), 'Asia/Shanghai');
  const twoDaysAgo = dateKeyDaysAgo(2, 'Asia/Shanghai');

  db.prepare(`INSERT INTO users (id, username, name) VALUES (1, 'alice', 'Alice'), (2, 'bob', 'Bob'), (3, 'legacy', 'Legacy')`).run();
  db.prepare(`INSERT INTO nodes (id, name, protocol, is_active) VALUES (10, 'Node-A', 'vless', 1), (11, 'Node-B', 'hy2', 0)`).run();

  db.prepare(`INSERT INTO traffic_daily (user_id, node_id, date, uplink, downlink) VALUES (?, ?, ?, ?, ?)`)
    .run(1, 10, today, 500, 100);
  db.prepare(`INSERT INTO traffic_daily (user_id, node_id, date, uplink, downlink) VALUES (?, ?, ?, ?, ?)`)
    .run(2, 11, today, 100, 900);
  db.prepare(`INSERT INTO traffic_daily (user_id, node_id, date, uplink, downlink) VALUES (?, ?, ?, ?, ?)`)
    .run(1, 10, twoDaysAgo, 200, 200);

  // User 3 only has historical total in traffic_user_total (beyond 120d daily retention)
  db.prepare(`INSERT INTO traffic_user_total (user_id, total_up, total_down, free_bytes) VALUES (1, 700, 300, 0), (2, 100, 900, 0), (3, 5000, 5000, 0)`).run();

  trafficRepo.init({ getDb: () => db });

  // 1. normalizeTrafficRange guards bogus dates
  assert.equal(trafficRepo.normalizeTrafficRange('2026-02-31'), 'today');
  assert.equal(trafficRepo.normalizeTrafficRange('invalid'), 'today');
  assert.equal(trafficRepo.normalizeTrafficRange('2026-02-28'), '2026-02-28');

  // 2. range=all reads from traffic_user_total cleanly (includes user 3)
  const allRes = trafficRepo.getUsersTrafficByRange('all', 20, 0, 'total');
  assert.equal(allRes.total, 3);
  assert.equal(allRes.rows[0].id, 3);
  assert.deepEqual(allRes.summary, { total_up: 5800, total_down: 6200 });

  // 3. sorting by upload vs download on today
  const todayUp = trafficRepo.getUsersTrafficByRange('today', 20, 0, 'up');
  assert.deepEqual(todayUp.rows.map(r => r.id), [1, 2]);
  const todayDown = trafficRepo.getUsersTrafficByRange('today', 20, 0, 'down');
  assert.deepEqual(todayDown.rows.map(r => r.id), [2, 1]);

  // 4. nodes include protocol & is_active and respect sortBy
  const nodeUp = trafficRepo.getNodesTrafficByRange('today', 'up');
  assert.equal(nodeUp[0].id, 10);
  assert.equal(nodeUp[0].protocol, 'vless');
  assert.equal(nodeUp[1].id, 11);
  assert.equal(nodeUp[1].is_active, 0);

  // 5. getTrafficTrend fills continuous days (no gaps)
  const trend = trafficRepo.getTrafficTrend(4);
  assert.equal(trend.length, 4);
  assert.equal(trend[3].date, today);
  assert.equal(trend[1].date, twoDaysAgo);
  assert.equal(trend[2].total_up + trend[2].total_down, 0);
});

test('adminTraffic routes validate date/range, clamp page, support sortBy, and cache responses', async (t) => {
  const routePath = require.resolve('../src/routes/admin/adminTraffic');
  const dbPath = require.resolve('../src/services/database');
  const prevRoute = require.cache[routePath];
  const prevDb = require.cache[dbPath];

  const userCalls = [];
  const nodeCalls = [];
  const mockDb = {
    getUsersTrafficByRange: (...args) => {
      userCalls.push(args);
      return { rows: [{ id: 1, username: 'alice', total_up: 10, total_down: 20 }], total: 1, summary: { total_up: 10, total_down: 20 } };
    },
    getNodesTrafficByRange: (...args) => {
      nodeCalls.push(args);
      return [{ id: 5, name: 'N5', protocol: 'hy2', is_active: 1, total_up: 5, total_down: 15 }];
    },
    getTrafficTrend: (days) => [{ date: '2026-12-06', total_up: 1, total_down: 2, days }],
    getTodayTraffic: () => ({ total_up: 10, total_down: 20 }),
    getGlobalTraffic: () => ({ total_up: 100, total_down: 200 }),
  };

  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

  t.after(() => {
    delete require.cache[routePath];
    if (prevRoute) require.cache[routePath] = prevRoute;
    if (prevDb) require.cache[dbPath] = prevDb;
    else delete require.cache[dbPath];
  });

  const router = require('../src/routes/admin/adminTraffic');
  const app = express();
  app.use('/admin/api', router);
  const { server, baseUrl } = await startServer(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // Invalid date -> 400
  const badDate = await fetch(`${baseUrl}/admin/api/traffic?date=2026-02-31`);
  assert.equal(badDate.status, 400);

  // Invalid range -> 400
  const badRange = await fetch(`${baseUrl}/admin/api/traffic?range=unknown`);
  assert.equal(badRange.status, 400);

  // Empty date falls back cleanly to today; negative page clamps to 1
  const okResp = await fetch(`${baseUrl}/admin/api/traffic?date=&page=-5&sortBy=up`);
  assert.equal(okResp.status, 200);
  const body = await okResp.json();
  assert.equal(body.page, 1);
  assert.equal(body.range, 'today');
  assert.equal(body.sortBy, 'up');
  assert.deepEqual(body.overview.today, { total_up: 10, total_down: 20 });
  assert.deepEqual(userCalls[0], ['today', 20, 0, 'up']);

  // Second identical call hits 5s cache
  const cachedResp = await fetch(`${baseUrl}/admin/api/traffic?date=&page=1&sortBy=up`);
  assert.equal(cachedResp.status, 200);
  assert.equal(userCalls.length, 1);

  // Nodes sortBy + invalid date check
  const badNodeDate = await fetch(`${baseUrl}/admin/api/traffic/nodes?date=not-a-date`);
  assert.equal(badNodeDate.status, 400);

  const nodeResp = await fetch(`${baseUrl}/admin/api/traffic/nodes?range=7d&sortBy=down`);
  assert.equal(nodeResp.status, 200);
  assert.deepEqual(nodeCalls[0], ['7d', 'down']);
});
