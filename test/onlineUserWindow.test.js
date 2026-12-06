const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = 'test-session-secret';

const db = require('../src/services/database');
const health = require('../src/services/health');
const adminNodes = require('../src/routes/admin/adminNodes');
const agentWs = require('../src/services/agent-ws');

test('updateOnlineCache filters url-test probes and keeps rolling window accurate', () => {
  const origGetUsersByIds = db.getUsersByIds;
  const origGetAllNodes = db.getAllNodes;
  const { updateOnlineCache, resetOnlineCache, ONLINE_USER_WINDOW_MS, ONLINE_USER_MIN_BYTES } = health._test;

  try {
    assert.equal(ONLINE_USER_WINDOW_MS, 180000);
    assert.equal(ONLINE_USER_MIN_BYTES, 32768);

    const node = { id: 10, name: 'Node-10', host: '1.1.1.1', ssh_host: '1.1.1.1', protocol: 'hy2' };
    db.getAllNodes = () => [node];
    db.getUsersByIds = (ids) => ids.map((id) => ({ id, username: 'u' + id }));
    resetOnlineCache();

    const base = Date.now() - 250000;

    // 持续周期性测速流量（每次 6KB，每 45s 一次，持续 4 分钟）：滚动 180s 内总流量最多 ~24KB < 32KB，不应算在线
    for (let step = 0; step <= 5; step++) {
      updateOnlineCache(10, [{ userId: 101, direction: 'downlink', value: 6000, proto: 'hy2' }], {
        node,
        peerNodes: [],
        now: base + step * 45000,
      });
    }
    let cache = health.getOnlineCache();
    assert.equal(cache.summary.online, 0);
    assert.equal(cache.full.nodeUsers.get(10).has(101), false);

    // 用户 102 产生真实流量（>= 32KB）：立即计入在线
    const tActive = base + 230000;
    updateOnlineCache(10, [{ userId: 102, direction: 'downlink', value: 40000, proto: 'hy2' }], {
      node,
      peerNodes: [],
      now: tActive,
    });
    cache = health.getOnlineCache();
    assert.equal(cache.summary.online, 1);
    assert.equal(cache.full.nodeUsers.get(10).has(102), true);

    // 超过 180s 后（无新真实流量），用户 102 应平滑下线
    updateOnlineCache(10, [], {
      node,
      peerNodes: [],
      now: tActive + 190000,
    });
    cache = health.getOnlineCache();
    assert.equal(cache.summary.online, 0);
    assert.equal(cache.full.nodeUsers.get(10).has(102), false);
  } finally {
    db.getUsersByIds = origGetUsersByIds;
    db.getAllNodes = origGetAllNodes;
    resetOnlineCache();
  }
});

test('buildNodesOnlineSnapshot and /nodes/online-status exclude inactive nodes and deduplicate totalOnline', async (t) => {
  const origGetAllNodes = db.getAllNodes;
  const origGetUsersByIds = db.getUsersByIds;
  const origGetConnectedAgents = agentWs.getConnectedAgents;
  const { updateOnlineCache, resetOnlineCache } = health._test;

  try {
    db.getUsersByIds = (ids) => ids.map((id) => ({ id, username: 'u' + id }));
    agentWs.getConnectedAgents = () => [{ nodeId: 1 }, { nodeId: 2 }];
    const nodesList = [
      { id: 1, name: 'N1', host: '1.1.1.1', ssh_host: '1.1.1.1', protocol: 'hy2', is_active: 1, remark: '', last_check: '2026-12-04 00:00:00' },
      { id: 2, name: 'N2', host: '2.2.2.2', ssh_host: '2.2.2.2', protocol: 'hy2', is_active: 1, remark: '', last_check: '2026-12-04 00:00:00' },
      { id: 3, name: 'N3-off', host: '3.3.3.3', ssh_host: '3.3.3.3', protocol: 'hy2', is_active: 0, remark: '离线', last_check: '2026-12-04 00:00:00' },
    ];
    db.getAllNodes = (activeOnly) => (activeOnly ? nodesList.filter((n) => n.is_active) : nodesList);

    resetOnlineCache();
    const now = Date.now();
    // 用户 10 同时在节点 1 和 2，用户 11 在节点 1，用户 12 在已离线节点 3
    updateOnlineCache(1, [
      { userId: 10, direction: 'downlink', value: 50000, proto: 'hy2' },
      { userId: 11, direction: 'downlink', value: 50000, proto: 'hy2' },
    ], { node: nodesList[0], peerNodes: [], now });
    updateOnlineCache(2, [
      { userId: 10, direction: 'downlink', value: 50000, proto: 'hy2' },
    ], { node: nodesList[1], peerNodes: [], now });
    updateOnlineCache(3, [
      { userId: 12, direction: 'downlink', value: 50000, proto: 'hy2' },
    ], { node: nodesList[2], peerNodes: [], now });

    const snap = adminNodes.buildNodesOnlineSnapshot();
    assert.equal(snap.nodeOnlineCount.get(1), 2);
    assert.equal(snap.nodeOnlineCount.get(2), 1);
    assert.equal(snap.nodeOnlineCount.get(3), 0);
    assert.equal(snap.totalOnlineUsers, 2);

    const app = express();
    app.use('/admin/api', adminNodes);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const port = server.address().port;
    const resp = await fetch(`http://127.0.0.1:${port}/admin/api/nodes/online-status`);
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.ok, true);
    assert.equal(data.totalOnline, 2);
    assert.equal(data.nodes['1'].online, 2);
    assert.equal(data.nodes['2'].online, 1);
    assert.equal(data.nodes['3'].online, 0);
  } finally {
    db.getAllNodes = origGetAllNodes;
    db.getUsersByIds = origGetUsersByIds;
    agentWs.getConnectedAgents = origGetConnectedAgents;
    resetOnlineCache();
  }
});

test('panel.ejs uses initialOnlineCount and admin-nodes.ejs has live online polling', () => {
  const panelTpl = fs.readFileSync(path.join(__dirname, '../views/panel.ejs'), 'utf8');
  const adminNodesTpl = fs.readFileSync(path.join(__dirname, '../views/partials/admin-nodes.ejs'), 'utf8');
  assert.match(panelTpl, /id="online-count"[^>]*>.*initialOnlineCount/);
  assert.ok(adminNodesTpl.includes('/admin/api/nodes/online-status'));
  assert.ok(adminNodesTpl.includes('data-online-cell='));
});
