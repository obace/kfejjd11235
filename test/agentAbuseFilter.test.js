process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

test('agent-ws ignores high_conn_count alerts and throttles remaining abuse audit logs', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-abuse-filter-'));
  const rawDb = new Database(path.join(dir, 'panel.db'));
  rawDb.exec(`
    CREATE TABLE abuse_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id INTEGER,
      user_id INTEGER,
      alert_type TEXT,
      detail TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  const agentWsPath = require.resolve('../src/services/agent-ws');
  const dbPath = require.resolve('../src/services/database');
  const healthPath = require.resolve('../src/services/health');
  const notifyPath = require.resolve('../src/services/notify');
  const loggerPath = require.resolve('../src/services/logger');

  const prev = {
    agentWs: require.cache[agentWsPath],
    db: require.cache[dbPath],
    health: require.cache[healthPath],
    notify: require.cache[notifyPath],
    logger: require.cache[loggerPath],
  };

  const auditCalls = [];
  const notifyCalls = [];

  delete require.cache[agentWsPath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      getDb: () => rawDb,
      getNodeById: (id) => ({ id, name: 'Test-Node', host: '1.1.1.1', ip_version: 4 }),
      getAllNodes: () => [],
      recordMetrics: () => {},
      addAuditLog: (...args) => auditCalls.push(args),
    },
  };
  require.cache[healthPath] = {
    id: healthPath,
    filename: healthPath,
    loaded: true,
    exports: { updateFromAgentReport: () => {} },
  };
  require.cache[notifyPath] = {
    id: notifyPath,
    filename: notifyPath,
    loaded: true,
    exports: { notify: { abuseAlert: (...args) => notifyCalls.push(args) } },
  };
  require.cache[loggerPath] = {
    id: loggerPath,
    filename: loggerPath,
    loaded: true,
    exports: { info() {}, warn() {}, error() {}, debug() {} },
  };

  t.after(async () => {
    delete require.cache[agentWsPath];
    for (const [k, p] of [
      ['agentWs', agentWsPath], ['db', dbPath], ['health', healthPath],
      ['notify', notifyPath], ['logger', loggerPath],
    ]) {
      if (prev[k]) require.cache[p] = prev[k];
      else delete require.cache[p];
    }
    try { rawDb.close(); } catch (_) {}
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const agentWs = require('../src/services/agent-ws');
  const { handleReport, agents } = agentWs._test;
  handleReport._alertThrottle = {};
  agents.set(60, { nodeId: 60, _lastMetricsWrite: Date.now() });

  const ws = { _agentState: { nodeId: 60 } };

  // 1. high_conn_count is completely ignored
  handleReport(ws, {
    xrayAlive: true,
    abuseAlerts: [{ type: 'high_conn_count', totalConns: 280, threshold: 100 }],
  });
  assert.equal(rawDb.prepare('SELECT COUNT(*) as c FROM abuse_log').get().c, 0);
  assert.equal(notifyCalls.length, 0);
  assert.equal(auditCalls.length, 0);

  // 2. Real non-high_conn_count alert still writes DB + notifies + writes throttled audit log
  handleReport(ws, {
    xrayAlive: true,
    abuseAlerts: [{ type: 'traffic_spike', userId: 7, rateMbps: 500 }],
  });
  handleReport(ws, {
    xrayAlive: true,
    abuseAlerts: [{ type: 'traffic_spike', userId: 7, rateMbps: 520 }],
  });
  assert.equal(rawDb.prepare('SELECT COUNT(*) as c FROM abuse_log').get().c, 2);
  assert.equal(notifyCalls.length, 1);
  assert.equal(auditCalls.length, 1);
  assert.match(auditCalls[0][2], /traffic_spike/);
});
