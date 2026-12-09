process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');

test('agent-ws logs agent_online only on first post-deploy online and skips reconnects', async (t) => {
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

  let fakeNode = {
    id: 77,
    name: '🇯🇵 东京-测试节点',
    agent_token: 'node-secret-token-12345',
    last_check: null,
  };
  const auditLogs = [];

  delete require.cache[agentWsPath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      getNodeById: (id) => (id === 77 ? { ...fakeNode } : null),
      getSetting: () => '',
      updateNode: (id, fields) => {
        if (id === 77 && fields.last_check) fakeNode.last_check = fields.last_check;
      },
      addAuditLog: (userId, action, detail, ip) => {
        auditLogs.push({ userId, action, detail, ip });
      },
    },
  };
  require.cache[healthPath] = {
    id: healthPath, filename: healthPath, loaded: true,
    exports: { getPeerNodes: () => [], mirrorPeerState: () => {} },
  };
  require.cache[notifyPath] = {
    id: notifyPath, filename: notifyPath, loaded: true,
    exports: { abuse: () => {}, nodeDown: () => {} },
  };
  require.cache[loggerPath] = {
    id: loggerPath, filename: loggerPath, loaded: true,
    exports: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };

  t.after(() => {
    try { require(agentWsPath).shutdown(); } catch {}
    for (const [k, p] of Object.entries({ agentWs: agentWsPath, db: dbPath, health: healthPath, notify: notifyPath, logger: loggerPath })) {
      if (prev[k]) require.cache[p] = prev[k]; else delete require.cache[p];
    }
  });

  const agentWs = require(agentWsPath);
  const makeWs = (ip) => ({
    _authTimer: null,
    _agentState: { authenticated: false, nodeId: null, ip },
    sent: [],
    send(payload) { this.sent.push(JSON.parse(payload)); },
    close() {},
  });

  // 1. First-ever connection after node creation/deploy (last_check is null)
  const ws1 = makeWs('1.2.3.4');
  agentWs._test.handleNormalAuth(ws1, { nodeId: 77, token: 'node-secret-token-12345', version: '1.0' });
  assert.deepEqual(ws1.sent, [{ type: 'auth_ok' }]);
  assert.ok(fakeNode.last_check, 'last_check should be stamped on initial online');
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0].action, 'agent_online');

  // 2. Subsequent reconnect / panel restart (last_check already populated): no extra audit log
  const ws2 = makeWs('1.2.3.4');
  agentWs._test.handleNormalAuth(ws2, { nodeId: 77, token: 'node-secret-token-12345', version: '1.0' });
  assert.deepEqual(ws2.sent, [{ type: 'auth_ok' }]);
  assert.equal(auditLogs.length, 1);
});


test('agent-ws checkDisconnectOffline skips offline alert when same-host peer agent is online', async (t) => {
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

  const node117 = { id: 117, name: '🇸🇬 新加坡-雪映红梅', is_active: 1, remark: '' };
  const node119 = { id: 119, name: '🇸🇬 新加坡-风帆远影', is_active: 1, remark: '' };
  const dbUpdates = [];
  const mirrorCalls = [];
  const auditLogs = [];
  const nodeDownCalls = [];

  delete require.cache[agentWsPath];
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: {
      getNodeById: (id) => (id === 117 ? { ...node117 } : id === 119 ? { ...node119 } : null),
      getSetting: () => '',
      updateNode: (id, patch) => {
        dbUpdates.push({ id, patch });
        if (id === 117) Object.assign(node117, patch);
      },
      addAuditLog: (userId, action, detail, ip) => auditLogs.push({ userId, action, detail, ip }),
    },
  };
  require.cache[healthPath] = {
    id: healthPath, filename: healthPath, loaded: true,
    exports: {
      getPeerNodes: (n) => (n.id === 117 ? [node119] : []),
      mirrorPeerState: (peers, status, remark) => mirrorCalls.push({ peers, status, remark }),
    },
  };
  require.cache[notifyPath] = {
    id: notifyPath, filename: notifyPath, loaded: true,
    exports: { notify: { abuse: () => {}, nodeDown: (msg) => nodeDownCalls.push(msg) } },
  };
  require.cache[loggerPath] = {
    id: loggerPath, filename: loggerPath, loaded: true,
    exports: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };

  t.after(() => {
    try { require(agentWsPath).shutdown(); } catch {}
    for (const [k, mp] of Object.entries({ agentWs: agentWsPath, db: dbPath, health: healthPath, notify: notifyPath, logger: loggerPath })) {
      if (prev[k]) require.cache[mp] = prev[k]; else delete require.cache[mp];
    }
  });

  const agentWs = require(agentWsPath);
  const { agents, checkDisconnectOffline } = agentWs._test;

  // 1. Peer 119 holds the active WS Agent connection -> 117 disconnecting must NOT trigger offline alert
  agents.set(119, { nodeId: 119, ws: { readyState: 1, close() {} } });
  const alertedWithPeer = checkDisconnectOffline(117);
  assert.equal(alertedWithPeer, false);
  assert.equal(dbUpdates.length, 0);
  assert.equal(mirrorCalls.length, 0);
  assert.equal(auditLogs.length, 0);
  assert.equal(nodeDownCalls.length, 0);
  assert.equal(node117.is_active, 1);

  // 2. Peer 119 also disconnects -> true host outage MUST alert offline
  agents.delete(119);
  const alertedWithoutPeer = checkDisconnectOffline(117);
  assert.equal(alertedWithoutPeer, true);
  assert.equal(node117.is_active, 0);
  assert.equal(node117.remark, '🔴 断开');
  assert.equal(mirrorCalls.length, 1);
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0].action, 'agent_offline');
  assert.deepEqual(nodeDownCalls, ['🇸🇬 新加坡-雪映红梅 (Agent 断开)']);
});
