process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

test('GFW block detection only notifies TG (or swaps AWS if bound) without modifying/marking panel nodes', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-health-gfw-'));
  const rawDb = new Database(path.join(dir, 'panel.db'));
  rawDb.exec(`
    CREATE TABLE traffic (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id INTEGER,
      uplink INTEGER DEFAULT 0,
      downlink INTEGER DEFAULT 0,
      recorded_at TEXT
    );
    CREATE TABLE traffic_daily (
      node_id INTEGER,
      date TEXT,
      uplink INTEGER DEFAULT 0,
      downlink INTEGER DEFAULT 0
    );
  `);

  const nodes = [
    // Unbound container / CF node
    { id: 1, name: '🐳 容器-CF优选', host: 'cf.example.com', ssh_host: '10.0.0.1', is_manual: 0, is_active: 1, aws_instance_id: null, remark: '', protocol: 'vless', port: 443 },
    // AWS-bound node
    { id: 2, name: '🇯🇵 东京-AWS', host: '20.0.0.2', ssh_host: '20.0.0.2', is_manual: 0, is_active: 1, aws_instance_id: 'i-aws2', aws_type: 'ec2', aws_region: 'ap-northeast-1', aws_account_id: 1, remark: '', protocol: 'vless', port: 443 },
    // Legacy node previously stuck with 被墙 remark
    { id: 3, name: '🇺🇸 美国-旧标记', host: '30.0.0.3', ssh_host: '30.0.0.3', is_manual: 0, is_active: 0, aws_instance_id: null, remark: '🧱 疑似单向被墙 (探针:cn-shanghai)', protocol: 'vless', port: 443 },
  ];

  // Sudden zero traffic fixture for node 1: >1MB traffic 6h ago, 0 traffic recently
  rawDb.prepare(`INSERT INTO traffic (node_id, uplink, downlink, recorded_at) VALUES (1, 2000000, 1000000, datetime('now', '-6 hours'))`).run();

  const updateCalls = [];
  const opsMsgs = [];
  const swapCalls = [];

  const healthPath = require.resolve('../src/services/health');
  const dbPath = require.resolve('../src/services/database');
  const notifyPath = require.resolve('../src/services/notify');
  const awsPath = require.resolve('../src/services/aws');
  const agentWsPath = require.resolve('../src/services/agent-ws');
  const loggerPath = require.resolve('../src/services/logger');

  const prev = {
    health: require.cache[healthPath],
    db: require.cache[dbPath],
    notify: require.cache[notifyPath],
    aws: require.cache[awsPath],
    agentWs: require.cache[agentWsPath],
    logger: require.cache[loggerPath],
  };

  delete require.cache[healthPath];
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: {
      getDb: () => rawDb,
      getAllNodes: (onlyActive = false) => (onlyActive ? nodes.filter(n => n.is_active) : nodes).map(n => ({ ...n })),
      getNodeById: (id) => {
        const found = nodes.find(n => n.id === id);
        return found ? { ...found } : null;
      },
      updateNode: (id, patch) => {
        updateCalls.push({ id, patch });
        const idx = nodes.findIndex(n => n.id === id);
        if (idx >= 0) nodes[idx] = { ...nodes[idx], ...patch };
      },
      getSetting: () => '',
      getUsersByIds: () => [],
      addAuditLog: () => {},
      flushBufferedAuditLogs: () => {},
    },
  };
  require.cache[notifyPath] = {
    id: notifyPath, filename: notifyPath, loaded: true,
    exports: {
      notify: {
        ops: (msg) => { opsMsgs.push(msg); return Promise.resolve(); },
        nodeDown: () => Promise.resolve(),
        nodeUp: () => Promise.resolve(),
        nodeBlocked: () => { throw new Error('should notify via notify.ops without requiring separate flag'); },
        highLoad: () => Promise.resolve(),
      },
      send: () => Promise.resolve(),
    },
  };
  require.cache[awsPath] = {
    id: awsPath, filename: awsPath, loaded: true,
    exports: {
      swapNodeIp: async (node, instId) => {
        swapCalls.push({ nodeId: node.id, instId });
        return { success: true, oldIp: node.host, newIp: '99.99.99.99' };
      },
    },
  };
  require.cache[agentWsPath] = {
    id: agentWsPath, filename: agentWsPath, loaded: true,
    exports: {
      isAgentOnline: (id) => id === 1 || id === 2,
    },
  };
  require.cache[loggerPath] = {
    id: loggerPath, filename: loggerPath, loaded: true,
    exports: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };

  t.after(async () => {
    delete require.cache[healthPath];
    for (const [k, p] of Object.entries({ health: healthPath, db: dbPath, notify: notifyPath, aws: awsPath, agentWs: agentWsPath, logger: loggerPath })) {
      if (prev[k]) require.cache[p] = prev[k]; else delete require.cache[p];
    }
    rawDb.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const health = require(healthPath);

  // 1. Probe reports 3 consecutive failures for unbound node 1 & AWS node 2
  const payload = [{ id: 1, reachable: false }, { id: 2, reachable: false }];
  await health.handleCnProbeReport('cn-shanghai', payload);
  await health.handleCnProbeReport('cn-shanghai', payload);
  const res3 = await health.handleCnProbeReport('cn-shanghai', payload);

  assert.deepEqual(res3.notifiedIds, [1, 2]);
  assert.deepEqual(res3.triggeredSwapIds, [2]);

  // Crucial: neither node 1 nor node 2 is disabled or marked 被墙 in DB
  assert.equal(nodes[0].is_active, 1);
  assert.equal(nodes[0].remark, '');
  assert.equal(nodes[1].is_active, 1);
  assert.equal(nodes[1].remark, '');
  assert.equal(updateCalls.length, 0);

  // Unbound node 1 got TG notification, only AWS node 2 called swapNodeIp
  assert.ok(opsMsgs.some(m => m.includes('容器-CF优选') && m.includes('未绑定 AWS')));
  assert.equal(swapCalls.length, 1);
  assert.equal(swapCalls[0].instId, 'i-aws2');

  // Repeating 3 failures inside cooldown does NOT re-spam unbound node 1
  const beforeSpamCount = opsMsgs.length;
  await health.handleCnProbeReport('cn-shanghai', [{ id: 1, reachable: false }]);
  await health.handleCnProbeReport('cn-shanghai', [{ id: 1, reachable: false }]);
  const resCooldown = await health.handleCnProbeReport('cn-shanghai', [{ id: 1, reachable: false }]);
  assert.deepEqual(resCooldown.notifiedIds, []);
  assert.equal(opsMsgs.length, beforeSpamCount);

  // 2. checkSuddenZeroTraffic also notifies TG without altering node status/remark
  opsMsgs.length = 0;
  health.checkSuddenZeroTraffic();
  assert.equal(nodes[0].is_active, 1);
  assert.equal(nodes[0].remark, '');
  assert.equal(updateCalls.length, 0);
  assert.ok(opsMsgs.some(m => m.includes('容器-CF优选') && m.includes('未绑定 AWS')));

  // 3. Legacy stuck node 3 recovers automatically when healthy Agent heartbeat arrives
  health.updateFromAgentReport(3, { xrayAlive: true, hysteriaAlive: false });
  assert.equal(nodes[2].is_active, 1);
  assert.equal(nodes[2].remark, '');
});
