if (!process.env.SESSION_SECRET) {
  process.env.SESSION_SECRET = 'test-session-secret';
}

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

test('adminNodes deploy routes default empty ssh_password to Xiaoshihou886 and preserve custom password', async (t) => {
  const routePath = require.resolve('../src/routes/admin/adminNodes');
  const dbPath = require.resolve('../src/services/database');
  const deployPath = require.resolve('../src/services/deploy');
  const agentWsPath = require.resolve('../src/services/agent-ws');
  const cleanupPath = require.resolve('../src/services/nodeCleanup');
  const loggerPath = require.resolve('../src/services/logger');
  const configEventsPath = require.resolve('../src/services/configEvents');

  const prev = {
    route: require.cache[routePath],
    db: require.cache[dbPath],
    deploy: require.cache[deployPath],
    agentWs: require.cache[agentWsPath],
    cleanup: require.cache[cleanupPath],
    logger: require.cache[loggerPath],
    configEvents: require.cache[configEventsPath],
  };

  const calls = [];
  delete require.cache[routePath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      getAllNodes: () => [],
      addAuditLog: () => {},
    },
  };
  require.cache[deployPath] = {
    id: deployPath,
    filename: deployPath,
    loaded: true,
    exports: {
      deployNode: async (sshInfo) => { calls.push({ fn: 'deployNode', sshInfo }); },
      deploySsNode: async (sshInfo) => { calls.push({ fn: 'deploySsNode', sshInfo }); },
      deployDualNode: async (sshInfo) => { calls.push({ fn: 'deployDualNode', sshInfo }); },
      deployHy2Node: async (sshInfo) => { calls.push({ fn: 'deployHy2Node', sshInfo }); },
    },
  };
  require.cache[agentWsPath] = { id: agentWsPath, filename: agentWsPath, loaded: true, exports: {} };
  require.cache[cleanupPath] = { id: cleanupPath, filename: cleanupPath, loaded: true, exports: { getStatus: () => ({}), startCleanup: () => ({}) } };
  require.cache[loggerPath] = { id: loggerPath, filename: loggerPath, loaded: true, exports: { error() {}, warn() {}, info() {}, debug() {} } };
  require.cache[configEventsPath] = { id: configEventsPath, filename: configEventsPath, loaded: true, exports: { emitSyncNode() {} } };

  t.after(() => {
    delete require.cache[routePath];
    for (const [key, modPath] of [
      ['route', routePath],
      ['db', dbPath],
      ['deploy', deployPath],
      ['agentWs', agentWsPath],
      ['cleanup', cleanupPath],
      ['logger', loggerPath],
      ['configEvents', configEventsPath],
    ]) {
      if (prev[key]) require.cache[modPath] = prev[key];
      else delete require.cache[modPath];
    }
  });

  const router = require('../src/routes/admin/adminNodes');
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    req.user = { id: 1 };
    req.clientIp = '127.0.0.1';
    next();
  });
  app.use('/admin/api', router);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function postForm(endpoint, params) {
    return fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      redirect: 'manual',
    });
  }

  // 1. deploy-smart without ssh_password -> defaults to Xiaoshihou886
  const r1 = await postForm('/admin/api/nodes/deploy-smart', {
    host: '1.2.3.4',
    ssh_password: '',
    enable_vless: 'on',
  });
  assert.equal(r1.status, 302);
  assert.equal(r1.headers.get('location'), '/admin?msg=deploying#nodes');

  // 2. deploy-smart with custom ssh_password -> preserves custom password
  const r2 = await postForm('/admin/api/nodes/deploy-smart', {
    host: '1.2.3.5',
    ssh_password: 'CustomPass!123',
    enable_vless: 'on',
    enable_ss: 'on',
    enable_hy2: 'on',
  });
  assert.equal(r2.status, 302);
  assert.equal(r2.headers.get('location'), '/admin?msg=deploying#nodes');

  // 3. legacy endpoints also default empty ssh_password
  await postForm('/admin/api/nodes/deploy', { host: '1.2.3.6', ssh_password: '' });
  await postForm('/admin/api/nodes/deploy-ss', { host: '1.2.3.7' });
  await postForm('/admin/api/nodes/deploy-dual', { host: '1.2.3.8', ssh_password: '' });

  assert.equal(calls.length, 6);
  assert.deepEqual(
    calls.map((c) => [c.fn, c.sshInfo.host, c.sshInfo.ssh_password]),
    [
      ['deployNode', '1.2.3.4', 'Xiaoshihou886'],
      ['deployHy2Node', '1.2.3.5', 'CustomPass!123'],
      ['deployDualNode', '1.2.3.5', 'CustomPass!123'],
      ['deployNode', '1.2.3.6', 'Xiaoshihou886'],
      ['deploySsNode', '1.2.3.7', 'Xiaoshihou886'],
      ['deployDualNode', '1.2.3.8', 'Xiaoshihou886'],
    ]
  );
});

test('admin-nodes.ejs does not require ssh_password on smart deploy form', () => {
  const tpl = fs.readFileSync(path.join(__dirname, '../views/partials/admin-nodes.ejs'), 'utf8');
  assert.match(tpl, /name="ssh_password"[^>]*placeholder="SSH 密码（默认 Xiaoshihou886）"/);
  assert.doesNotMatch(tpl, /name="ssh_password"[^>]*required/);
  assert.doesNotMatch(tpl, /请填写 SSH 密码/);
});


test('deploy-smart runs vless + hy2 sequentially without overlap and passes socks5 config to both', async (t) => {
  const routePath = require.resolve('../src/routes/admin/adminNodes');
  const dbPath = require.resolve('../src/services/database');
  const deployPath = require.resolve('../src/services/deploy');
  const agentWsPath = require.resolve('../src/services/agent-ws');
  const cleanupPath = require.resolve('../src/services/nodeCleanup');
  const loggerPath = require.resolve('../src/services/logger');
  const configEventsPath = require.resolve('../src/services/configEvents');

  const prev = {
    route: require.cache[routePath],
    db: require.cache[dbPath],
    deploy: require.cache[deployPath],
    agentWs: require.cache[agentWsPath],
    cleanup: require.cache[cleanupPath],
    logger: require.cache[loggerPath],
    configEvents: require.cache[configEventsPath],
  };

  let active = 0;
  let maxConcurrent = 0;
  const events = [];

  delete require.cache[routePath];
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: { getAllNodes: () => [], addAuditLog: () => {} },
  };
  require.cache[deployPath] = {
    id: deployPath, filename: deployPath, loaded: true,
    exports: {
      deployHy2Node: async (sshInfo) => {
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        events.push({ step: 'hy2:start', socks5: sshInfo.socks5_host, port: sshInfo.socks5_port, user: sshInfo.socks5_user, pass: sshInfo.socks5_pass });
        await new Promise(r => setTimeout(r, 25));
        events.push({ step: 'hy2:end' });
        active--;
      },
      deployNode: async (sshInfo) => {
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        events.push({ step: 'vless:start', socks5: sshInfo.socks5_host, port: sshInfo.socks5_port, user: sshInfo.socks5_user, pass: sshInfo.socks5_pass });
        await new Promise(r => setTimeout(r, 15));
        events.push({ step: 'vless:end' });
        active--;
      },
      deploySsNode: async () => {},
      deployDualNode: async () => {},
    },
  };
  require.cache[agentWsPath] = { id: agentWsPath, filename: agentWsPath, loaded: true, exports: {} };
  require.cache[cleanupPath] = { id: cleanupPath, filename: cleanupPath, loaded: true, exports: { getStatus: () => ({}), startCleanup: () => ({}) } };
  require.cache[loggerPath] = { id: loggerPath, filename: loggerPath, loaded: true, exports: { error() {}, warn() {}, info() {}, debug() {} } };
  require.cache[configEventsPath] = { id: configEventsPath, filename: configEventsPath, loaded: true, exports: { emitSyncNode() {} } };

  t.after(() => {
    delete require.cache[routePath];
    for (const [key, modPath] of [
      ['route', routePath], ['db', dbPath], ['deploy', deployPath],
      ['agentWs', agentWsPath], ['cleanup', cleanupPath], ['logger', loggerPath], ['configEvents', configEventsPath],
    ]) {
      if (prev[key]) require.cache[modPath] = prev[key];
      else delete require.cache[modPath];
    }
  });

  const router = require(routePath);
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => { req.user = { id: 1 }; req.clientIp = '127.0.0.1'; next(); });
  app.use('/admin/api', router);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/api/nodes/deploy-smart`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      host: '9.9.9.9',
      enable_vless: 'on',
      enable_hy2: 'on',
      socks5_host: 'socks.landing.internal',
      socks5_port: '2080',
      socks5_user: 'alice',
      socks5_pass: 'secret',
    }).toString(),
    redirect: 'manual',
  });
  assert.equal(res.status, 302);

  for (let i = 0; i < 40 && events.length < 4; i++) { await new Promise(r => setTimeout(r, 20)); }
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(events.map(e => e.step), ['hy2:start', 'hy2:end', 'vless:start', 'vless:end']);
  assert.deepEqual(
    { socks5: events[0].socks5, port: events[0].port, user: events[0].user, pass: events[0].pass },
    { socks5: 'socks.landing.internal', port: 2080, user: 'alice', pass: 'secret' }
  );
  assert.deepEqual(
    { socks5: events[2].socks5, port: events[2].port, user: events[2].user, pass: events[2].pass },
    { socks5: 'socks.landing.internal', port: 2080, user: 'alice', pass: 'secret' }
  );
});
