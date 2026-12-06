process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const express = require('express');
const Database = require('better-sqlite3');

const opsRepo = require('../src/services/repos/opsRepo');

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function withMockedAdminSettingsRouter(mockDb, fn) {
  const routePath = require.resolve('../src/routes/admin/adminSettings');
  const dbPath = require.resolve('../src/services/database');
  const prevRoute = require.cache[routePath];
  const prevDb = require.cache[dbPath];

  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

  try {
    const router = require('../src/routes/admin/adminSettings');
    await fn(router);
  } finally {
    delete require.cache[routePath];
    if (prevRoute) require.cache[routePath] = prevRoute;
    else delete require.cache[routePath];
    if (prevDb) require.cache[dbPath] = prevDb;
    else delete require.cache[dbPath];
  }
}

test('opsRepo multi-node observe overview and pagination are correct in hours window', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-multi-node-'));
  const dbPath = path.join(dir, 'panel.db');
  const db = new Database(dbPath);

  t.after(async () => {
    try { db.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE user_multi_node_observe_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      username TEXT DEFAULT '',
      node_count INTEGER NOT NULL DEFAULT 0,
      nodes_sample TEXT DEFAULT '',
      window_seconds INTEGER DEFAULT 0,
      total_traffic_bytes INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  opsRepo.init({ getDb: () => db });

  opsRepo.addUserMultiNodeObserveEvent({
    userId: 101,
    username: 'alice',
    nodeCount: 5,
    nodesSample: ['hk-1', 'sg-1', 'jp-1'],
    windowSeconds: 120,
    totalTrafficBytes: 1073741824,
  });
  opsRepo.addUserMultiNodeObserveEvent({
    userId: 101,
    username: 'alice',
    nodeCount: 3,
    nodesSample: ['hk-1', 'us-1'],
    windowSeconds: 120,
    totalTrafficBytes: 524288000,
  });
  opsRepo.addUserMultiNodeObserveEvent({
    userId: 202,
    username: 'bob',
    nodeCount: 2,
    nodesSample: ['sg-1', 'us-2'],
    windowSeconds: 120,
    totalTrafficBytes: 600000000,
  });

  db.prepare(`
    INSERT INTO user_multi_node_observe_event
      (user_id, username, node_count, nodes_sample, window_seconds, total_traffic_bytes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now', '-48 hours'))
  `).run(303, 'charlie', 4, 'old-1,old-2', 120, 800000000);

  const overview = opsRepo.getUserMultiNodeObserveOverview(24);
  assert.equal(overview.total_events, 3);
  assert.equal(overview.user_count, 2);
  assert.equal(overview.high_count, 1);
  assert.equal(overview.mid_count, 2);
  assert.ok(Number(overview.avg_traffic_bytes) > 0);
  assert.equal(Number(overview.max_traffic_bytes), 1073741824);

  const page1 = opsRepo.getUserMultiNodeObserveEvents(24, 2, 0);
  assert.equal(page1.total, 3);
  assert.equal(page1.rows.length, 2);
  assert.equal(page1.rows[0].id, 3);
  assert.equal(page1.rows[1].id, 2);

  const page2 = opsRepo.getUserMultiNodeObserveEvents(24, 2, 2);
  assert.equal(page2.total, 3);
  assert.equal(page2.rows.length, 1);
  assert.equal(page2.rows[0].id, 1);
});

test('GET /security/multi-node-observe returns full overview and paged rows contract', async (t) => {
  const mockDb = {
    getUserMultiNodeObserveOverview: () => ({
      total_events: 99,
      user_count: 12,
      avg_node_count: 3.75,
      high_count: 60,
      mid_count: 30,
      avg_traffic_bytes: 600000000,
      max_traffic_bytes: 1073741824,
    }),
    getUserMultiNodeObserveEvents: (_hours, _limit, _offset) => ({
      total: 41,
      rows: [{
        id: 88,
        user_id: 7,
        username: 'tester',
        node_count: 4,
        nodes_sample: 'hk-1,sg-2',
        window_seconds: 180,
        total_traffic_bytes: 750000000,
        created_at: '2026-02-27 16:30:45',
      }],
    }),
  };

  await withMockedAdminSettingsRouter(mockDb, async (router) => {
    const app = express();
    app.use('/admin/api', router);

    const { server, baseUrl } = await startServer(app);
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const resp = await fetch(`${baseUrl}/admin/api/security/multi-node-observe?hours=24&page=2`);
    assert.equal(resp.status, 200);

    const data = await resp.json();
    assert.equal(data.total, 41);
    assert.equal(data.page, 2);
    assert.equal(data.limit, 20);
    assert.equal(data.pages, 3);

    assert.equal(data.overview.total_events, 99);
    assert.equal(data.overview.user_count, 12);
    assert.equal(data.overview.avg_node_count, 3.75);

    assert.equal(data.data.length, 1);
    assert.equal(data.data[0].id, 88);
    assert.equal(data.data[0].risk_level, 'high');
    assert.deepEqual(data.data[0].nodes, ['hk-1', 'sg-2']);
    assert.ok(String(data.data[0].time_display).startsWith('2026-02-28 00:30'));
  });
});

test('trackConcurrentNodeUsage filters url-test probes, decays sliding window, and catches true multi-host concurrency', () => {
  const dbService = require('../src/services/database');
  const health = require('../src/services/health');
  const origGetAllNodes = dbService.getAllNodes;
  const origGetUserById = dbService.getUserById;
  const origAddEvent = dbService.addUserMultiNodeObserveEvent;
  const origAddAudit = dbService.addAuditLog;

  const events = [];
  try {
    const nodes = [
      { id: 1, name: 'HK-1', host: '1.1.1.1', ssh_host: '1.1.1.1', protocol: 'hy2' },
      { id: 2, name: 'HK-1-SS', host: '1.1.1.1', ssh_host: '1.1.1.1', protocol: 'ss' },
      { id: 3, name: 'JP-1', host: '2.2.2.2', ssh_host: '2.2.2.2', protocol: 'hy2' },
      { id: 4, name: 'SG-1', host: '3.3.3.3', ssh_host: '3.3.3.3', protocol: 'hy2' },
    ];
    dbService.getAllNodes = () => nodes;
    dbService.getUserById = (id) => ({ id, username: 'tester' });
    dbService.addUserMultiNodeObserveEvent = (ev) => events.push(ev);
    dbService.addAuditLog = () => {};

    health._test.resetOnlineCache();
    const { trackConcurrentNodeUsage, flushBufferedHealthWrites } = health._test;
    const base = Date.now() - 400_000;

    // 场景 1: 单节点大流量 (60MB) + 另 2 个节点仅有测速小流量 (10KB/次 持续多轮)，不应触发并发误报
    for (let i = 0; i < 6; i++) {
      const uids = new Map([[1, new Set([101])], [3, new Set([101])], [4, new Set([101])]]);
      const traffic = new Map([
        [1, new Map([[101, 15 * 1048576]])],
        [3, new Map([[101, 10240]])],
        [4, new Map([[101, 10240]])],
      ]);
      trackConcurrentNodeUsage(uids, traffic, base + i * 20_000);
    }
    flushBufferedHealthWrites();
    assert.equal(events.length, 0);

    // 场景 2: 同机双协议 (node 1 和 2 同 ssh_host=1.1.1.1) + node 3 共 2 台物理机达标，不应触发 (>=3 物理机)
    const t2 = base + 300_000;
    trackConcurrentNodeUsage(
      new Map([[1, new Set([102])], [2, new Set([102])], [3, new Set([102])]]),
      new Map([
        [1, new Map([[102, 20 * 1048576]])],
        [2, new Map([[102, 20 * 1048576]])],
        [3, new Map([[102, 20 * 1048576]])],
      ]),
      t2
    );
    flushBufferedHealthWrites();
    assert.equal(events.length, 0);

    // 场景 3: 120s 窗口内 3 台物理机各自 >= 2MB 且合计 >= 50MB，应精准触发 1 次并重算正确流量
    trackConcurrentNodeUsage(
      new Map([[1, new Set([103])], [3, new Set([103])], [4, new Set([103])]]),
      new Map([
        [1, new Map([[103, 30 * 1048576]])],
        [3, new Map([[103, 15 * 1048576]])],
        [4, new Map([[103, 10 * 1048576]])],
      ]),
      t2
    );
    flushBufferedHealthWrites();
    assert.equal(events.length, 1);
    assert.equal(events[0].userId, 103);
    assert.equal(events[0].nodeCount, 3);
    assert.equal(events[0].windowSeconds, 120);
    assert.equal(events[0].totalTrafficBytes, 55 * 1048576);
  } finally {
    dbService.getAllNodes = origGetAllNodes;
    dbService.getUserById = origGetUserById;
    dbService.addUserMultiNodeObserveEvent = origAddEvent;
    dbService.addAuditLog = origAddAudit;
    health._test.resetOnlineCache();
  }
});
