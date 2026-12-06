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
