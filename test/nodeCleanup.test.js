if (!process.env.SESSION_SECRET) {
  process.env.SESSION_SECRET = 'test-session-secret';
}

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const Database = require('better-sqlite3');

const { isDeadUnknownNode, createNodeCleanupService } = require('../src/services/nodeCleanup');

function createTestDb() {
  const rawDb = new Database(':memory:');
  rawDb.pragma('foreign_keys = ON');
  rawDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL
    );
    CREATE TABLE nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      uuid TEXT NOT NULL,
      protocol TEXT DEFAULT 'vless',
      is_active INTEGER DEFAULT 1,
      remark TEXT
    );
    CREATE TABLE user_node_uuid (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      node_id INTEGER NOT NULL,
      uuid TEXT NOT NULL,
      FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
    );
    CREATE TABLE node_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id INTEGER NOT NULL,
      cpu_usage REAL
    );
    CREATE TABLE ops_diagnosis (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id INTEGER NOT NULL,
      FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
    );
    CREATE TABLE node_access_whitelist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      node_id INTEGER NOT NULL,
      FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
    );
    CREATE TABLE abuse_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id INTEGER,
      alert_type TEXT NOT NULL,
      FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE SET NULL
    );
    CREATE TABLE traffic (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      node_id INTEGER NOT NULL,
      uplink INTEGER DEFAULT 0,
      downlink INTEGER DEFAULT 0
    );
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      detail TEXT,
      ip TEXT
    );
  `);
  rawDb.prepare('INSERT INTO users (id, username) VALUES (?, ?)').run(1, 'admin');
  return rawDb;
}

test('isDeadUnknownNode matches only unknown-status inactive nodes', () => {
  assert.equal(isDeadUnknownNode({ is_active: 0, remark: '' }), true);
  assert.equal(isDeadUnknownNode({ is_active: 0, remark: null }), true);
  assert.equal(isDeadUnknownNode({ is_active: 0, remark: '🔴 断开' }), true);
  assert.equal(isDeadUnknownNode({ is_active: 0, remark: '🔴 Agent 失联' }), true);
  assert.equal(isDeadUnknownNode({ is_active: 0, remark: '❌ 部署失败: timeout' }), true);

  assert.equal(isDeadUnknownNode({ is_active: 1, remark: '' }), false);
  assert.equal(isDeadUnknownNode({ is_active: 0, remark: '🧱 疑似被墙 (零流量)' }), false);
  assert.equal(isDeadUnknownNode({ is_active: 0, remark: '🔴 Xray 离线 (Agent)' }), false);
  assert.equal(isDeadUnknownNode({ is_active: 0, remark: '⏳ 部署中...' }), false);
});

test('nodeCleanup deletes unknown-status nodes in chunks and preserves active/special nodes', async () => {
  const rawDb = createTestDb();
  const cleanedHealthIds = [];
  const dbAdapter = {
    getDb: () => rawDb,
    getAllNodes: () => rawDb.prepare('SELECT * FROM nodes ORDER BY id').all(),
    getNodeById: (id) => rawDb.prepare('SELECT * FROM nodes WHERE id = ?').get(id),
    addAuditLog: (userId, action, detail, ip) => {
      rawDb.prepare('INSERT INTO audit_log (user_id, action, detail, ip) VALUES (?, ?, ?, ?)').run(userId, action, detail, ip);
    },
  };

  const insNode = rawDb.prepare('INSERT INTO nodes (id, name, host, port, uuid, is_active, remark) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insNode.run(1, 'online-1', '1.1.1.1', 443, 'u1', 1, '');
  insNode.run(2, 'dead-1', '2.2.2.2', 443, 'u2', 0, '🔴 断开');
  insNode.run(3, 'blocked-1', '3.3.3.3', 443, 'u3', 0, '🧱 疑似被墙');
  insNode.run(4, 'offline-1', '4.4.4.4', 443, 'u4', 0, '🔴 Xray 离线');
  insNode.run(5, 'deploying-1', '5.5.5.5', 443, 'u5', 0, '⏳ 部署中...');
  insNode.run(6, 'dead-2', '6.6.6.6', 443, 'u6', 0, '🔴 Agent 失联');

  const insTraffic = rawDb.prepare('INSERT INTO traffic (user_id, node_id, uplink, downlink) VALUES (?, ?, ?, ?)');
  const insMetrics = rawDb.prepare('INSERT INTO node_metrics (node_id, cpu_usage) VALUES (?, ?)');
  const insAbuse = rawDb.prepare('INSERT INTO abuse_log (node_id, alert_type) VALUES (?, ?)');
  for (let i = 0; i < 5; i++) {
    insTraffic.run(1, 2, 10, 20);
    insMetrics.run(2, 12.5);
    insAbuse.run(2, 'multi_ip');
  }
  insTraffic.run(1, 6, 1, 2);
  insTraffic.run(1, 1, 99, 99);
  const insUuid = rawDb.prepare('INSERT INTO user_node_uuid (user_id, node_id, uuid) VALUES (?, ?, ?)');
  insUuid.run(1, 2, 'uuid-2');
  insUuid.run(1, 6, 'uuid-6');
  insUuid.run(1, 1, 'uuid-1');

  const service = createNodeCleanupService({
    db: dbAdapter,
    agentWs: { isAgentOnline: () => false },
    getHealth: () => ({ cleanupNodeState: (id) => cleanedHealthIds.push(id) }),
    logger: { info() {}, warn() {}, error() {} },
    chunkSize: 2,
    chunkDelayMs: 0,
  });

  const startRes = service.startCleanup({ userId: 1, clientIp: '127.0.0.1' });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.started, true);
  assert.equal(startRes.count, 2);

  const dupRes = service.startCleanup({ userId: 1, clientIp: '127.0.0.1' });
  assert.equal(dupRes.alreadyRunning, true);

  await service.waitForIdle();

  const status = service.getStatus();
  assert.equal(status.running, false);
  assert.equal(status.deletedNodes, 2);
  assert.deepEqual(status.deletedIds, [2, 6]);
  assert.equal(status.deletedTraffic, 6);
  assert.equal(status.deletedMetrics, 5);
  assert.equal(status.clearedAbuse, 5);
  assert.equal(status.deletedUuids, 2);

  const remainingIds = rawDb.prepare('SELECT id FROM nodes ORDER BY id').all().map((r) => r.id);
  assert.deepEqual(remainingIds, [1, 3, 4, 5]);
  assert.equal(rawDb.prepare('SELECT COUNT(*) as c FROM traffic WHERE node_id IN (2, 6)').get().c, 0);
  assert.equal(rawDb.prepare('SELECT COUNT(*) as c FROM traffic WHERE node_id = 1').get().c, 1);
  assert.equal(rawDb.prepare('SELECT COUNT(*) as c FROM abuse_log WHERE node_id IS NULL').get().c, 5);
  assert.deepEqual(cleanedHealthIds, [2, 6]);
  assert.equal(rawDb.prepare("SELECT COUNT(*) as c FROM audit_log WHERE action = 'node_delete'").get().c, 2);

  const emptyRes = service.startCleanup({ userId: 1, clientIp: '127.0.0.1' });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.started, false);
  assert.equal(emptyRes.count, 0);
});

test('adminNodes cleanup-dead routes return status and trigger background cleanup', async (t) => {
  const routePath = require.resolve('../src/routes/admin/adminNodes');
  const cleanupPath = require.resolve('../src/services/nodeCleanup');
  const dbPath = require.resolve('../src/services/database');
  const deployPath = require.resolve('../src/services/deploy');
  const agentWsPath = require.resolve('../src/services/agent-ws');
  const loggerPath = require.resolve('../src/services/logger');
  const configEventsPath = require.resolve('../src/services/configEvents');

  const prev = {
    route: require.cache[routePath],
    cleanup: require.cache[cleanupPath],
    db: require.cache[dbPath],
    deploy: require.cache[deployPath],
    agentWs: require.cache[agentWsPath],
    logger: require.cache[loggerPath],
    configEvents: require.cache[configEventsPath],
  };

  let capturedOpts = null;
  delete require.cache[routePath];
  require.cache[cleanupPath] = {
    id: cleanupPath,
    filename: cleanupPath,
    loaded: true,
    exports: {
      getStatus: () => ({ running: false, totalNodes: 0, processedNodes: 0, deletedNodes: 0, deletedIds: [] }),
      startCleanup: (opts) => {
        capturedOpts = opts;
        return { ok: true, started: true, count: 3, status: { running: true, totalNodes: 3, processedNodes: 0, deletedNodes: 0, deletedIds: [] } };
      },
    },
  };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {} };
  require.cache[deployPath] = { id: deployPath, filename: deployPath, loaded: true, exports: {} };
  require.cache[agentWsPath] = { id: agentWsPath, filename: agentWsPath, loaded: true, exports: {} };
  require.cache[loggerPath] = { id: loggerPath, filename: loggerPath, loaded: true, exports: { error() {}, warn() {}, info() {}, debug() {} } };
  require.cache[configEventsPath] = { id: configEventsPath, filename: configEventsPath, loaded: true, exports: { emitSyncNode() {} } };

  t.after(() => {
    delete require.cache[routePath];
    for (const [key, modPath] of [
      ['route', routePath],
      ['cleanup', cleanupPath],
      ['db', dbPath],
      ['deploy', deployPath],
      ['agentWs', agentWsPath],
      ['logger', loggerPath],
      ['configEvents', configEventsPath],
    ]) {
      if (prev[key]) require.cache[modPath] = prev[key];
      else delete require.cache[modPath];
    }
  });

  const router = require('../src/routes/admin/adminNodes');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 42 };
    req.clientIp = '10.0.0.1';
    next();
  });
  app.use('/admin/api', router);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const statusResp = await fetch(`${baseUrl}/admin/api/nodes/cleanup-dead/status`);
  assert.equal(statusResp.status, 200);
  const statusJson = await statusResp.json();
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.status.running, false);

  const startResp = await fetch(`${baseUrl}/admin/api/nodes/cleanup-dead`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(startResp.status, 200);
  const startJson = await startResp.json();
  assert.equal(startJson.ok, true);
  assert.equal(startJson.started, true);
  assert.equal(startJson.count, 3);
  assert.deepEqual(capturedOpts, { userId: 42, clientIp: '10.0.0.1' });
});
