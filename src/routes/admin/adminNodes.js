const express = require('express');
const db = require('../../services/database');
const deployService = require('../../services/deploy');
const agentWs = require('../../services/agent-ws');
const nodeCleanup = require('../../services/nodeCleanup');
const logger = require('../../services/logger');
const { emitSyncNode } = require('../../services/configEvents');
const { parseIntId, isValidHost } = require('../../utils/validators');
const { asyncHandler } = require('../../utils/asyncHandler');
const { getOnlineCache } = require('../../services/health');
const { buildOnlineAgentSet } = require('../../utils/agentMap');
const { formatDateTimeInTimeZone } = require('../../utils/time');

const router = express.Router();

function wantsJson(req) {
  const accept = req.headers.accept || '';
  const contentType = req.headers['content-type'] || '';
  return req.xhr || accept.includes('application/json') || contentType.includes('application/json');
}

function isDeadUnknownNode(node) {
  if (!node || node.is_active) return false;
  const remark = String(node.remark || '');
  return !['被墙', '离线', '部署中'].some((k) => remark.includes(k));
}

function buildNodesOnlineSnapshot(rawNodes = db.getAllNodes()) {
  const allNodes = rawNodes.map((n) => ({
    ...n,
    last_check_display: n.last_check ? formatDateTimeInTimeZone(n.last_check, 'Asia/Shanghai') : '-',
  }));
  const onlineAgents = buildOnlineAgentSet(agentWs.getConnectedAgents(), allNodes);
  const onlineCache = getOnlineCache();
  const rawNodeCounts = new Map();
  if (onlineCache.full && Array.isArray(onlineCache.full.nodes)) {
    for (const entry of onlineCache.full.nodes) {
      rawNodeCounts.set(Number(entry.nodeId), entry.count || 0);
    }
  }
  const nodeOnlineCount = new Map();
  const activeUsers = new Set();
  const nodeUsersMap = onlineCache.full?.nodeUsers;
  for (const n of allNodes) {
    const id = Number(n.id);
    if (!n.is_active) {
      nodeOnlineCount.set(id, 0);
      continue;
    }
    nodeOnlineCount.set(id, rawNodeCounts.get(id) || 0);
    if (nodeUsersMap instanceof Map) {
      const usersOnNode = nodeUsersMap.get(id);
      if (usersOnNode) {
        for (const uid of usersOnNode) activeUsers.add(Number(uid));
      }
    }
  }
  const totalOnlineUsers = nodeUsersMap instanceof Map
    ? activeUsers.size
    : Number(onlineCache?.summary?.online || 0);
  return { allNodes, onlineAgents, nodeOnlineCount, totalOnlineUsers };
}

function findDuplicateNodeName(name, excludeId = null) {
  const trimmedName = String(name || '').trim();
  if (!trimmedName) return null;
  const duplicate = db.getNodeByName(trimmedName);
  if (!duplicate) return null;
  if (excludeId && duplicate.id === excludeId) return null;
  return duplicate;
}

const DEFAULT_SSH_PASSWORD = process.env.DEFAULT_SSH_PASSWORD || 'Xiaoshihou886';

function buildDeploySshInfo(body, userId) {
  const {
    host, ssh_port, ssh_user, ssh_password, ss_method,
    socks5_host, socks5_port, socks5_user, socks5_pass
  } = body;
  return {
    host,
    ssh_port: parseInt(ssh_port) || 22,
    ssh_user: ssh_user || 'root',
    ssh_password: ssh_password || DEFAULT_SSH_PASSWORD,
    ss_method: ss_method || 'aes-256-gcm',
    socks5_host: socks5_host || null,
    socks5_port: parseInt(socks5_port) || 1080,
    socks5_user: socks5_user || null,
    socks5_pass: socks5_pass || null,
    triggered_by: userId
  };
}

// 统一部署入口
router.post('/nodes/deploy-smart', (req, res) => {
  const { host, enable_vless, enable_ss, enable_hy2 } = req.body;
  if (!host) return res.redirect('/admin#nodes');
  if (!isValidHost(host)) return res.redirect('/admin?msg=invalid_host#nodes');

  const existing = db.getAllNodes().find(n => n.ssh_host === host.trim() || n.host === host.trim());
  if (existing) {
    db.addAuditLog(req.user.id, 'node_deploy_dup', `重复 IP: ${host} (已有节点: ${existing.name})`, req.clientIp || req.ip);
    return res.redirect('/admin?msg=dup#nodes');
  }

  const vless = enable_vless === 'on';
  const ss = enable_ss === 'on';
  const hy2 = enable_hy2 === 'on';
  if (!vless && !ss && !hy2) return res.redirect('/admin#nodes');

  const sshInfo = buildDeploySshInfo(req.body, req.user.id);

  // 同机多协议按顺序依次异步执行，避免并发 SSH 抢 apt-get 锁及重复安装/覆盖 Agent
  const tasks = [];
  if (hy2) {
    db.addAuditLog(req.user.id, 'node_deploy_hy2_start', `开始Hy2部署: ${host}`, req.clientIp || req.ip);
    tasks.push({ label: '[Hy2部署异常]', run: () => deployService.deployHy2Node(sshInfo, db) });
  }
  if (vless && ss) {
    db.addAuditLog(req.user.id, 'node_deploy_dual_start', `开始双协议部署: ${host}`, req.clientIp || req.ip);
    tasks.push({ label: '[双协议部署异常]', run: () => deployService.deployDualNode(sshInfo, db) });
  } else if (vless) {
    db.addAuditLog(req.user.id, 'node_deploy_start', `开始VLESS部署: ${host}`, req.clientIp || req.ip);
    tasks.push({ label: '[部署异常]', run: () => deployService.deployNode(sshInfo, db) });
  } else if (ss) {
    db.addAuditLog(req.user.id, 'node_deploy_ss_start', `开始SS部署: ${host}`, req.clientIp || req.ip);
    tasks.push({ label: '[SS部署异常]', run: () => deployService.deploySsNode(sshInfo, db) });
  }

  (async () => {
    for (const task of tasks) {
      try {
        await task.run();
      } catch (err) {
        logger.error(task.label, err);
      }
    }
  })();

  res.redirect('/admin?msg=deploying#nodes');
});

router.post('/nodes/deploy-dual', (req, res) => {
  const { host } = req.body;
  if (!host) return res.redirect('/admin#nodes');
  if (!isValidHost(host)) return res.redirect('/admin?msg=invalid_host#nodes');

  const existing = db.getAllNodes().find(n => n.ssh_host === host.trim() || n.host === host.trim());
  if (existing) {
    db.addAuditLog(req.user.id, 'node_deploy_dup', `重复 IP: ${host} (已有节点: ${existing.name})`, req.clientIp || req.ip);
    return res.redirect('/admin?msg=dup#nodes');
  }

  db.addAuditLog(req.user.id, 'node_deploy_dual_start', `开始双协议部署: ${host}`, req.clientIp || req.ip);

  deployService.deployDualNode(buildDeploySshInfo(req.body, req.user.id), db)
    .catch(err => logger.error('[双协议部署异常]', err));

  res.redirect('/admin?msg=deploying#nodes');
});

router.post('/nodes/deploy-ss', (req, res) => {
  const { host } = req.body;
  if (!host) return res.redirect('/admin#nodes');
  if (!isValidHost(host)) return res.redirect('/admin?msg=invalid_host#nodes');

  const existing = db.getAllNodes().find(n => n.ssh_host === host.trim() || n.host === host.trim());
  if (existing) {
    db.addAuditLog(req.user.id, 'node_deploy_dup', `重复 IP: ${host} (已有节点: ${existing.name})`, req.clientIp || req.ip);
    return res.redirect('/admin?msg=dup#nodes');
  }

  db.addAuditLog(req.user.id, 'node_deploy_ss_start', `开始SS部署: ${host}`, req.clientIp || req.ip);

  deployService.deploySsNode(buildDeploySshInfo(req.body, req.user.id), db)
    .catch(err => logger.error('[SS部署异常]', err));

  res.redirect('/admin?msg=deploying#nodes');
});

router.post('/nodes/deploy', (req, res) => {
  const { host, socks5_host } = req.body;
  if (!host) return res.redirect('/admin#nodes');
  if (!isValidHost(host)) return res.redirect('/admin?msg=invalid_host#nodes');

  const existing = db.getAllNodes().find(n => n.ssh_host === host.trim() || n.host === host.trim());
  if (existing) {
    db.addAuditLog(req.user.id, 'node_deploy_dup', `重复 IP: ${host} (已有节点: ${existing.name})`, req.clientIp || req.ip);
    return res.redirect('/admin?msg=dup#nodes');
  }

  db.addAuditLog(req.user.id, 'node_deploy_start', `开始部署: ${host}${socks5_host ? ' (socks5→' + socks5_host + ')' : ''}`, req.clientIp || req.ip);

  deployService.deployNode(buildDeploySshInfo(req.body, req.user.id), db)
    .catch(err => logger.error('[部署异常]', err));

  res.redirect('/admin?msg=deploying#nodes');
});

router.get('/nodes/online-status', (_req, res) => {
  const { allNodes, onlineAgents, nodeOnlineCount, totalOnlineUsers } = buildNodesOnlineSnapshot();
  const nodes = {};
  let deadCount = 0;
  for (const n of allNodes) {
    const id = Number(n.id);
    if (isDeadUnknownNode(n)) deadCount++;
    nodes[id] = {
      online: nodeOnlineCount.get(id) || 0,
      isActive: !!n.is_active,
      remark: n.remark || '',
      agentOnline: onlineAgents.has(n.id),
      lastCheck: n.last_check_display || '-',
    };
  }
  res.json({ ok: true, totalOnline: totalOnlineUsers, totalNodes: allNodes.length, deadCount, nodes });
});

router.get('/nodes/cleanup-dead/status', (_req, res) => {
  res.json({ ok: true, status: nodeCleanup.getStatus() });
});

router.post('/nodes/cleanup-dead', (req, res) => {
  const result = nodeCleanup.startCleanup({
    userId: req.user?.id || null,
    clientIp: req.clientIp || req.ip || '',
  });
  res.json(result);
});

router.post('/nodes/:id/delete', (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: '参数错误' });
  const node = db.getNodeById(id);
  if (!node) {
    return wantsJson(req)
      ? res.status(404).json({ ok: false, error: '节点不存在' })
      : res.redirect('/admin#nodes');
  }

  const sshHost = node.ssh_host || node.host;
  const remainingPeers = db.getAllNodes().filter(n => n.id !== node.id && (n.ssh_host || n.host) === sshHost);
  const hasRemainingPeers = remainingPeers.length > 0;
  const isHy2 = node.protocol === 'hy2';
  const stopServiceCmd = isHy2 ? 'systemctl stop hysteria-server' : 'systemctl stop xray';
  const stopSshCmd = hasRemainingPeers
    ? `${stopServiceCmd}; systemctl disable ${isHy2 ? 'hysteria-server' : 'xray'}`
    : 'systemctl stop xray; systemctl disable xray; systemctl stop hysteria-server; systemctl disable hysteria-server; systemctl stop vless-agent; systemctl disable vless-agent';

  const agentOnline = agentWs.isAgentOnline(node.id);
  if (agentOnline) {
    agentWs.sendCommand(node.id, { type: 'exec', command: stopServiceCmd }).catch(err => {
      logger.warn(`[删除节点] Agent 停止服务失败: ${err.message}`);
    });
  }

  try {
    db.deleteNode(node.id);
    try { require('../../services/health').cleanupNodeState(node.id); } catch (_) { /* 忽略 */ }
    db.addAuditLog(req.user.id, 'node_delete', `删除节点: ${node.name}`, req.clientIp || req.ip);
  } catch (err) {
    logger.error({ err, nodeId: node.id }, '[删除节点] 数据库删除节点失败');
    return res.status(500).json({ error: `删除节点失败: ${err.message}` });
  }

  if (!agentOnline && (node.ssh_password || node.ssh_key_path)) {
    (async () => {
      try {
        const sshPromise = (async () => {
          const { NodeSSH } = require('node-ssh');
          const ssh = new NodeSSH();
          const connectOpts = {
            host: sshHost, port: node.ssh_port || 22,
            username: node.ssh_user || 'root', readyTimeout: 3000
          };
          if (node.ssh_key_path) connectOpts.privateKeyPath = node.ssh_key_path;
          else connectOpts.password = node.ssh_password;
          await ssh.connect(connectOpts);
          await ssh.execCommand(stopSshCmd, { execOptions: { timeout: 3000 } });
          ssh.dispose();
        })();

        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('SSH 连接超时')), 3000)
        );

        await Promise.race([sshPromise, timeoutPromise]);
      } catch (err) {
        logger.error(`[删除节点] 停止远端服务失败: ${err.message}`);
      }
    })();
  }

  if (wantsJson(req)) {
    return res.json({ ok: true, id: node.id, name: node.name });
  }
  res.redirect('/admin#nodes');
});

function sendUpdateError(req, res, status, errorMsg, redirectUrl) {
  if (wantsJson(req) || !redirectUrl) {
    return res.status(status).json({ ok: false, error: errorMsg });
  }
  return res.redirect(redirectUrl);
}

function updateNodeBasicInfo(req, res) {
  const { host, name } = req.body;
  const id = parseIntId(req.params.id);
  if (!id) return sendUpdateError(req, res, 400, '参数错误');

  const trimmedHost = String(host || '').trim();
  const trimmedName = String(name || '').trim();
  if (!trimmedHost || !isValidHost(trimmedHost)) {
    return sendUpdateError(req, res, 400, '连接地址格式非法（需为有效域名或 IP）');
  }
  if (!trimmedName) {
    return sendUpdateError(req, res, 400, '节点名称不能为空');
  }
  const duplicate = findDuplicateNodeName(trimmedName, id);
  if (duplicate) {
    db.addAuditLog(req.user.id, 'node_update_name_dup', `重复节点名称: ${trimmedName} (节点#${duplicate.id})`, req.clientIp || req.ip);
    return sendUpdateError(req, res, 400, '节点名称已存在', '/admin?msg=dup_name#nodes');
  }

  const node = db.getNodeById(id);
  if (!node) {
    return sendUpdateError(req, res, 404, '节点不存在');
  }

  const oldHost = node.host;
  const oldSshHost = node.ssh_host;
  const oldName = node.name;
  const hasExplicitSshHost = req.body.ssh_host !== undefined;
  const rawSshHost = String(req.body.ssh_host || '').trim();
  if (!node.is_manual && hasExplicitSshHost && rawSshHost && !isValidHost(rawSshHost)) {
    return sendUpdateError(req, res, 400, 'SSH 管理地址格式非法');
  }

  const baseUpdates = { name: trimmedName, host: trimmedHost };
  let nextSshHost = oldSshHost;
  if (!node.is_manual) {
    if (hasExplicitSshHost) {
      nextSshHost = rawSshHost || oldSshHost || trimmedHost;
      baseUpdates.ssh_host = nextSshHost;
    } else if (!oldSshHost || oldSshHost === oldHost) {
      // 兼容旧请求（未传 ssh_host 时仅当原 ssh_host 与 host 一致才跟随更新）
      nextSshHost = trimmedHost;
      baseUpdates.ssh_host = nextSshHost;
    }
  }
  db.updateNode(node.id, baseUpdates);

  const rate = parseFloat(req.body.traffic_rate);
  if (!isNaN(rate) && rate >= 0) db.updateNode(node.id, { traffic_rate: rate });
  // 反代型(手动)节点:跳过证书验证开关与 SNI 伪装域名
  if (node.is_manual) {
    const manualUpdates = { allow_insecure: req.body.allow_insecure ? 1 : 0 };
    if (req.body.sni !== undefined) manualUpdates.sni = String(req.body.sni || '').trim();
    db.updateNode(node.id, manualUpdates);
  }
  db.addAuditLog(req.user.id, 'node_update_basic', `节点更新: ${oldName}(${oldHost}) → ${trimmedName}(${trimmedHost})`, req.clientIp || req.ip);

  // 同步同机 peer 节点的 ssh_host（仅当非手动节点且 ssh_host 发生变化时同步）
  if (!node.is_manual && nextSshHost && nextSshHost !== oldSshHost) {
    const allNodes = db.getAllNodes();
    const peerNodes = allNodes.filter(n => n.id !== node.id && !n.is_manual && (n.ssh_host === oldSshHost || n.ssh_host === oldHost));
    for (const peer of peerNodes) {
      const updates = { ssh_host: nextSshHost };
      // 非 IPv6 节点的 host 若原本与旧 host 一致则一并更新
      if (peer.ip_version !== 6 && peer.host === oldHost) {
        updates.host = trimmedHost;
      }
      db.updateNode(peer.id, updates);
      db.addAuditLog(req.user.id, 'node_update_basic', `同机节点同步: ${peer.name} ssh_host → ${nextSshHost}`, req.clientIp || req.ip);
    }
  }

  const updatedNode = db.getNodeById(id);
  if (updatedNode && updatedNode.is_active && typeof emitSyncNode === 'function') {
    emitSyncNode(updatedNode);
  }

  if (wantsJson(req)) {
    return res.json({
      ok: true,
      node: updatedNode ? {
        id: updatedNode.id,
        name: updatedNode.name,
        host: updatedNode.host,
        ssh_host: updatedNode.ssh_host || '',
        traffic_rate: updatedNode.traffic_rate ?? 1,
        traffic_cap: updatedNode.traffic_cap || 0,
        is_manual: updatedNode.is_manual ? 1 : 0,
        sni: updatedNode.sni || '',
        allow_insecure: updatedNode.allow_insecure ? 1 : 0,
      } : null,
    });
  }
  res.redirect('/admin#nodes');
}

router.post('/nodes/:id/update-basic', updateNodeBasicInfo);
// 兼容旧入口
router.post('/nodes/:id/update-host', updateNodeBasicInfo);

router.get('/nodes/:id/info', (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const node = db.getNodeById(id);
  if (!node) return res.status(404).json({ error: '节点不存在' });
  res.json({
    traffic_cap: node.traffic_cap || 0,
    traffic_rate: node.traffic_rate ?? 1,
    node_id: node.id,
    ssh_host: node.ssh_host || node.host || '',
    is_manual: node.is_manual ? 1 : 0,
    agent_token: node.agent_token || '',
    sni: node.sni || '',
    ws_path: node.ws_path || '',
    allow_insecure: node.allow_insecure ? 1 : 0,
  });
});

router.post('/nodes/:id/traffic-cap', (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  // 节点流量上限上限：10000 TB（10 PB），防止数值溢出
  const MAX_NODE_TRAFFIC_TB = 10000;
  let capTb = parseFloat(req.body.cap_tb || 0);
  if (!Number.isFinite(capTb) || capTb < 0) capTb = 0;
  if (capTb > MAX_NODE_TRAFFIC_TB) capTb = MAX_NODE_TRAFFIC_TB;
  const cap = Math.round(capTb * 1099511627776);
  db.updateNode(id, { traffic_cap: cap });
  // 同机节点同步
  const node = db.getNodeById(id);
  if (node) {
    const sshHost = node.ssh_host || node.host;
    db.getAllNodes().filter(n => n.id !== id && (n.ssh_host || n.host) === sshHost).forEach(n => db.updateNode(n.id, { traffic_cap: cap }));
  }
  db.addAuditLog(req.user.id, 'node_traffic_cap', `设置流量上限: ${node?.name} → ${req.body.cap_tb || 0} TB`, req.clientIp || req.ip);
  res.json({ ok: true });
});

router.post('/nodes/:id/update-level', (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const node = db.getNodeById(id);
  const level = parseInt(req.body.level) || 0;
  if (node) {
    db.updateNode(node.id, { min_level: Math.max(0, Math.min(3, level)) });
    db.addAuditLog(req.user.id, 'node_update_level', `${node.name} 等级: Lv.${level}`, req.clientIp || req.ip);
    emitSyncNode(db.getNodeById(id));
  }
  res.json({ ok: true });
});

router.post('/nodes/:id/restart-xray', asyncHandler(async (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const node = db.getNodeById(id);
  if (!node) return res.status(404).json({ error: '节点不存在' });
  if (!agentWs.isAgentOnline(node.id)) {
    return res.json({ success: false, error: 'Agent 不在线' });
  }
  const cmdType = node.protocol === 'hy2' ? 'restart_hysteria' : 'restart_xray';
  const serviceName = node.protocol === 'hy2' ? 'Hysteria' : 'Xray';
  const result = await agentWs.sendCommand(node.id, { type: cmdType });
  db.addAuditLog(req.user.id, 'restart_xray', `重启 ${serviceName}: ${node.name}`, req.clientIp || req.ip);
  res.json(result);
}));

// Sprint 6: 更新节点分组/标签
router.post('/nodes/:id/update-group', (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const node = db.getNodeById(id);
  if (!node) return res.status(404).json({ error: '节点不存在' });
  const { group_name, tags } = req.body;
  db.updateNode(id, {
    group_name: (group_name || '').trim(),
    tags: (tags || '').trim()
  });
  db.addAuditLog(req.user.id, 'node_update_group', `${node.name} 分组: ${group_name || '无'}, 标签: ${tags || '无'}`, req.clientIp || req.ip);
  res.json({ ok: true });
});

// 更新节点 SS/IPv6 配置
router.post('/nodes/:id/update-ss', (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const node = db.getNodeById(id);
  if (!node) return res.status(404).json({ error: '节点不存在' });
  const { protocol, ip_version, ss_method, ss_password } = req.body;
  const updates = {};
  if (protocol) updates.protocol = protocol;
  if (ip_version !== undefined) updates.ip_version = parseInt(ip_version) || 4;
  if (ss_method) updates.ss_method = ss_method;
  if (ss_password !== undefined) updates.ss_password = ss_password;
  db.updateNode(id, updates);
  db.addAuditLog(req.user.id, 'node_update_ss', `${node.name} SS配置: protocol=${protocol}, ipv=${ip_version}`, req.clientIp || req.ip);
  res.json({ ok: true });
});

// 手动添加节点（SS/IPv6 / VLESS 反代型 WS·gRPC+TLS）
router.post('/nodes/manual', (req, res) => {
  const { name, host, port, protocol, ip_version, region, ss_method, ss_password,
          network, security, sni, ws_path, allow_insecure } = req.body;
  if (!name || !host || !port) return res.status(400).json({ error: '缺少必填字段' });
  if (!isValidHost(String(host).trim())) return res.status(400).json({ error: 'host 格式非法' });
  const trimmedName = String(name || '').trim();
  const duplicate = findDuplicateNodeName(trimmedName);
  if (duplicate) return res.status(400).json({ error: '节点名称已存在' });
  const p = parseInt(port);
  if (!p || p < 1 || p > 65535) return res.status(400).json({ error: '端口无效' });

  const proto = protocol === 'ss' ? 'ss' : protocol === 'hy2' ? 'hy2' : 'vless';
  const ipv = parseInt(ip_version) === 6 ? 6 : 4;

  // VLESS 传输/安全(反代型节点用):network ∈ tcp/ws/grpc,security ∈ none/tls
  const net = ['ws', 'grpc', 'tcp'].includes(network) ? network : 'tcp';
  const sec = ['tls', 'none'].includes(security) ? security : 'none';

  const { v4: uuidv4 } = require('uuid');
  const nodeData = {
    name: trimmedName,
    host: host.trim(),
    port: p,
    uuid: uuidv4(), // SS 不用但字段 NOT NULL
    protocol: proto,
    network: proto === 'vless' ? net : 'tcp',
    security: proto === 'vless' ? sec : 'none',
    ip_version: ipv,
    region: (region || '').trim(),
    is_manual: 1,
  };

  const result = db.addNode(nodeData);
  const nodeId = result.lastInsertRowid;

  // SS 特有字段通过 updateNode 写入
  if (proto === 'ss') {
    db.updateNode(nodeId, {
      ss_method: ss_method || 'aes-256-gcm',
      ss_password: ss_password || '',
    });
  } else if (proto === 'vless') {
    // sni / ws_path 不在 addNode 的 INSERT 列中,通过 updateNode 写入；sni 未填时默认保存初始域名，方便后续直接将 host 改为 CF 优选 IP
    const updates = {
      allow_insecure: allow_insecure ? 1 : 0,
      sni: String(sni || '').trim() || host.trim(),
    };
    if (ws_path !== undefined) updates.ws_path = String(ws_path || '').trim();
    db.updateNode(nodeId, updates);
  }

  db.addAuditLog(req.user.id, 'node_add_manual', `手动添加节点: ${name} (${proto}/IPv${ipv}${proto === 'vless' ? '/' + net + '+' + sec : ''})`, req.clientIp || req.ip);
  res.json({ ok: true, id: nodeId });
});

router.buildNodesOnlineSnapshot = buildNodesOnlineSnapshot;
module.exports = router;
