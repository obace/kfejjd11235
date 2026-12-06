process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function withMockedAdminNodesRouter({ mockDb, mockAgentWs, mockConfigEvents, mockHealth }, fn) {
  const routePath = require.resolve('../src/routes/admin/adminNodes');
  const dbPath = require.resolve('../src/services/database');
  const agentWsPath = require.resolve('../src/services/agent-ws');
  const configEventsPath = require.resolve('../src/services/configEvents');
  const healthPath = require.resolve('../src/services/health');
  const deployPath = require.resolve('../src/services/deploy');
  const loggerPath = require.resolve('../src/services/logger');

  const prev = {
    route: require.cache[routePath],
    db: require.cache[dbPath],
    agentWs: require.cache[agentWsPath],
    configEvents: require.cache[configEventsPath],
    health: require.cache[healthPath],
    deploy: require.cache[deployPath],
    logger: require.cache[loggerPath],
  };

  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
  require.cache[agentWsPath] = { id: agentWsPath, filename: agentWsPath, loaded: true, exports: mockAgentWs || { getConnectedAgents: () => [], isAgentOnline: () => false } };
  require.cache[configEventsPath] = { id: configEventsPath, filename: configEventsPath, loaded: true, exports: mockConfigEvents || { emitSyncNode() {} } };
  require.cache[healthPath] = { id: healthPath, filename: healthPath, loaded: true, exports: mockHealth || { getOnlineCache: () => ({ full: null, summary: { online: 0 } }), cleanupNodeState() {} } };
  require.cache[deployPath] = { id: deployPath, filename: deployPath, loaded: true, exports: {} };
  require.cache[loggerPath] = { id: loggerPath, filename: loggerPath, loaded: true, exports: { error() {}, warn() {}, info() {}, debug() {} } };

  try {
    const router = require('../src/routes/admin/adminNodes');
    await fn(router);
  } finally {
    delete require.cache[routePath];
    for (const [key, modPath] of [
      ['route', routePath], ['db', dbPath], ['agentWs', agentWsPath],
      ['configEvents', configEventsPath], ['health', healthPath],
      ['deploy', deployPath], ['logger', loggerPath],
    ]) {
      if (prev[key]) require.cache[modPath] = prev[key];
      else delete require.cache[modPath];
    }
  }
}

test('GET /admin/api/nodes/online-status formats lastCheck in Asia/Shanghai and computes deadCount', async (t) => {
  const nodes = [
    { id: 1, name: 'Online', host: '1.1.1.1', ssh_host: '1.1.1.1', is_active: 1, remark: '', last_check: '2026-12-04 10:00:00' },
    { id: 2, name: 'UnknownDead', host: '2.2.2.2', ssh_host: '2.2.2.2', is_active: 0, remark: '', last_check: null },
    { id: 3, name: 'OfflineExplicit', host: '3.3.3.3', ssh_host: '3.3.3.3', is_active: 0, remark: '离线', last_check: '2026-12-04 00:00:00' },
  ];

  await withMockedAdminNodesRouter({
    mockDb: { getAllNodes: () => nodes },
  }, async (router) => {
    const app = express();
    app.use('/admin/api', router);
    const { server, baseUrl } = await startServer(app);
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const resp = await fetch(`${baseUrl}/admin/api/nodes/online-status`);
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.totalNodes, 3);
    assert.equal(body.deadCount, 1);
    assert.equal(body.nodes['1'].lastCheck, '2026-12-04 18:00');
    assert.equal(body.nodes['2'].lastCheck, '-');
    assert.equal(body.nodes['3'].lastCheck, '2026-12-04 08:00');
  });
});

test('POST /admin/api/nodes/:id/update-basic returns JSON errors, preserves manual ssh_host, and emits sync', async (t) => {
  const store = new Map([
    [1, { id: 1, name: 'CF-Node', host: 'cf.example.com', ssh_host: '10.0.0.1', is_manual: 1, is_active: 1, traffic_rate: 1, sni: 'cf.example.com', allow_insecure: 0 }],
    [2, { id: 2, name: 'VPS-A', host: '9.9.9.9', ssh_host: '9.9.9.9', is_manual: 0, is_active: 1, ip_version: 4, traffic_rate: 1 }],
    [3, { id: 3, name: 'VPS-A-SS', host: '9.9.9.9', ssh_host: '9.9.9.9', is_manual: 0, is_active: 1, ip_version: 4, traffic_rate: 1 }],
  ]);
  const syncedIds = [];

  const mockDb = {
    getNodeById: (id) => (store.has(id) ? { ...store.get(id) } : null),
    getNodeByName: (name) => Array.from(store.values()).find((n) => n.name === name) || null,
    getAllNodes: () => Array.from(store.values()).map((n) => ({ ...n })),
    updateNode: (id, patch) => {
      const cur = store.get(id);
      if (cur) store.set(id, { ...cur, ...patch });
    },
    addAuditLog: () => {},
  };

  await withMockedAdminNodesRouter({
    mockDb,
    mockConfigEvents: { emitSyncNode: (node) => { if (node) syncedIds.push(node.id); } },
  }, async (router) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 1 }; next(); });
    app.use('/admin/api', router);
    const { server, baseUrl } = await startServer(app);
    t.after(() => new Promise((resolve) => server.close(resolve)));

    // 1. Invalid host -> JSON 400
    const badHost = await fetch(`${baseUrl}/admin/api/nodes/1/update-basic`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CF-Node', host: 'bad host!!' }),
    });
    assert.equal(badHost.status, 400);
    assert.equal((await badHost.json()).ok, false);

    // 2. Duplicate name -> JSON 400
    const dupName = await fetch(`${baseUrl}/admin/api/nodes/1/update-basic`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'VPS-A', host: '1.1.1.1' }),
    });
    assert.equal(dupName.status, 400);
    assert.equal((await dupName.json()).error, '节点名称已存在');

    // 3. Manual node keeps original ssh_host while updating host/rate/sni
    const manualOk = await fetch(`${baseUrl}/admin/api/nodes/1/update-basic`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CF-Node-New', host: '104.16.1.1', traffic_rate: '0.5', sni: 'cdn.example.com', allow_insecure: 1 }),
    });
    assert.equal(manualOk.status, 200);
    const mBody = await manualOk.json();
    assert.equal(mBody.ok, true);
    assert.equal(store.get(1).ssh_host, '10.0.0.1');
    assert.equal(store.get(1).host, '104.16.1.1');
    assert.equal(store.get(1).traffic_rate, 0.5);
    assert.equal(store.get(1).sni, 'cdn.example.com');
    assert.equal(store.get(1).allow_insecure, 1);

    // 4. SSH node changing only host with preserved ssh_host does not overwrite ssh_host or peers
    const keepSsh = await fetch(`${baseUrl}/admin/api/nodes/2/update-basic`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'VPS-A', host: '8.8.8.8', ssh_host: '9.9.9.9' }),
    });
    assert.equal(keepSsh.status, 200);
    assert.equal(store.get(2).host, '8.8.8.8');
    assert.equal(store.get(2).ssh_host, '9.9.9.9');
    assert.equal(store.get(3).ssh_host, '9.9.9.9');

    assert.deepEqual(syncedIds, [1, 2]);
  });
});

test('POST /admin/api/nodes/:id/delete returns JSON success and 404 when missing', async (t) => {
  const deleted = [];
  const mockDb = {
    getNodeById: (id) => (id === 5 ? { id: 5, name: 'Node-5', host: '5.5.5.5', ssh_host: '5.5.5.5', protocol: 'vless' } : null),
    getAllNodes: () => [],
    deleteNode: (id) => deleted.push(id),
    addAuditLog: () => {},
  };

  await withMockedAdminNodesRouter({ mockDb }, async (router) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 1 }; next(); });
    app.use('/admin/api', router);
    const { server, baseUrl } = await startServer(app);
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const missing = await fetch(`${baseUrl}/admin/api/nodes/999/delete`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).ok, false);

    const okResp = await fetch(`${baseUrl}/admin/api/nodes/5/delete`, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(okResp.status, 200);
    assert.deepEqual(await okResp.json(), { ok: true, id: 5, name: 'Node-5' });
    assert.deepEqual(deleted, [5]);
  });
});
