const express = require('express');
const db = require('../../services/database');
const aws = require('../../services/aws');
const deployService = require('../../services/deploy');
const { notify } = require('../../services/notify');
const logger = require('../../services/logger');
const { parseIntId } = require('../../utils/validators');
const { asyncHandler } = require('../../utils/asyncHandler');

const router = express.Router();

// AWS 实例缓存
let _awsInstancesCache = { data: null, ts: 0 };
function clearAwsInstancesCache() {
  _awsInstancesCache = { data: null, ts: 0 };
}

function parseSocks5Url(socks5Url) {
  if (!socks5Url) return { host: null, port: 1080, user: null, pass: null };
  const u = new URL(socks5Url);
  if (!['socks5:', 'socks:'].includes(u.protocol)) throw new Error('仅支持 socks5:// 或 socks://');
  if (!u.hostname || !u.port) throw new Error('请包含主机和端口');
  return {
    host: u.hostname,
    port: parseInt(u.port) || 1080,
    user: u.username ? decodeURIComponent(u.username) : null,
    pass: u.password ? decodeURIComponent(u.password) : null
  };
}

router.get('/aws/config', (req, res) => {
  const accounts = db.getAwsAccounts();
  res.json({
    configured: accounts.length > 0,
    count: accounts.length,
    accounts: accounts.map(a => ({
      id: a.id, name: a.name, defaultRegion: a.default_region,
      socks5_host: a.socks5_host, socks5_port: a.socks5_port,
      hasSocksAuth: Boolean(a.socks5_user || a.socks5_pass),
      enabled: !!a.enabled,
      accessKeyMasked: a.access_key ? a.access_key.substring(0, 4) + '***' + a.access_key.slice(-4) : ''
    }))
  });
});

router.get('/aws/bindings', (req, res) => {
  const nodes = db.getAllNodes()
    .filter(n => !n.is_manual)
    .map(n => ({
      id: n.id,
      name: n.name,
      host: n.host,
      protocol: n.protocol || 'vless',
      aws_instance_id: n.aws_instance_id || null,
      aws_type: n.aws_type || null,
      aws_region: n.aws_region || null,
      aws_account_id: n.aws_account_id || null,
    }));
  res.json({ ok: true, nodes });
});

router.post('/aws/config', (req, res) => {
  const { name, accessKey, secretKey, socks5Url } = req.body;
  if (!name || !accessKey || !secretKey) {
    return res.status(400).json({ error: '请填写账号名、Access Key、Secret Key' });
  }
  let socks = { host: null, port: 1080, user: null, pass: null };
  try { socks = parseSocks5Url(socks5Url); } catch (e) {
    return res.status(400).json({ error: `SOCKS5 URL 格式错误: ${e.message}` });
  }
  aws.setAwsConfig({
    name, accessKey, secretKey, defaultRegion: 'us-east-1',
    socks5Host: socks.host, socks5Port: socks.port, socks5User: socks.user, socks5Pass: socks.pass
  });
  clearAwsInstancesCache();
  db.addAuditLog(req.user.id, 'aws_config', `新增 AWS 账号: ${name}`, req.clientIp || req.ip);
  res.json({ ok: true });
});

router.put('/aws/config/:id', (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const current = db.getAwsAccountById(id);
  if (!current) return res.status(404).json({ error: '账号不存在' });
  const { name, socks5Url, accessKey, secretKey, enabled, clearSocksAuth } = req.body || {};
  const updates = { name: (name && String(name).trim()) || current.name };
  if (accessKey && String(accessKey).trim()) updates.access_key = String(accessKey).trim();
  if (secretKey && String(secretKey).trim()) updates.secret_key = String(secretKey).trim();
  if (typeof enabled === 'boolean') updates.enabled = enabled ? 1 : 0;

  if (socks5Url !== undefined) {
    const trimmedSocks = String(socks5Url || '').trim();
    let socks;
    try {
      socks = trimmedSocks === '' ? { host: null, port: 1080, user: null, pass: null } : parseSocks5Url(trimmedSocks);
    } catch (e) {
      return res.status(400).json({ error: `SOCKS5 URL 格式错误: ${e.message}` });
    }
    // 编辑账号回显不含密码时，若仅修改账号名/同主机端口且未显式清空，保留原有 SOCKS5 认证凭据
    const sameEndpoint = trimmedSocks !== ''
      && socks.host === current.socks5_host
      && Number(socks.port || 1080) === Number(current.socks5_port || 1080);
    const keepExistingAuth = sameEndpoint && socks.user === null && socks.pass === null && !clearSocksAuth;
    Object.assign(updates, {
      socks5_host: socks.host,
      socks5_port: socks.port,
      socks5_user: keepExistingAuth ? current.socks5_user : socks.user,
      socks5_pass: keepExistingAuth ? current.socks5_pass : socks.pass,
    });
  }
  db.updateAwsAccount(id, updates);
  clearAwsInstancesCache();
  db.addAuditLog(req.user.id, 'aws_config_edit', `编辑 AWS 账号 #${id}`, req.clientIp || req.ip);
  res.json({ ok: true });
});

router.delete('/aws/config/:id', (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  db.getDb().prepare('UPDATE nodes SET aws_instance_id = NULL, aws_type = NULL, aws_region = NULL, aws_account_id = NULL WHERE aws_account_id = ?').run(id);
  db.deleteAwsAccount(id);
  clearAwsInstancesCache();
  db.addAuditLog(req.user.id, 'aws_config_delete', `删除 AWS 账号 #${id}`, req.clientIp || req.ip);
  res.json({ ok: true });
});

router.post('/aws/socks-test', async (req, res) => {
  const { socks5Url } = req.body || {};
  if (!socks5Url) return res.status(400).json({ error: '请填写 SOCKS5 URL' });
  let url;
  try {
    url = new URL(socks5Url);
    if (!['socks5:', 'socks:'].includes(url.protocol)) throw new Error('仅支持 socks5:// 或 socks://');
    if (!url.hostname || !url.port) throw new Error('请包含主机和端口');
  } catch (e) {
    return res.status(400).json({ error: `SOCKS5 URL 格式错误: ${e.message}` });
  }
  try {
    const https = require('https');
    const { SocksProxyAgent } = require('socks-proxy-agent');
    const agent = new SocksProxyAgent(socks5Url);
    const ip = await new Promise((resolve, reject) => {
      const r = https.get('https://api.ipify.org?format=json', { agent, timeout: 12000 }, (resp) => {
        let data = '';
        resp.on('data', c => data += c);
        resp.on('end', () => {
          try { const j = JSON.parse(data || '{}'); if (!j.ip) return reject(new Error('未获取到出口 IP')); resolve(j.ip); }
          catch { reject(new Error('返回格式异常')); }
        });
      });
      r.on('timeout', () => r.destroy(new Error('连接超时')));
      r.on('error', reject);
    });
    res.json({ ok: true, ip });
  } catch (e) {
    res.status(500).json({ error: `代理验证失败: ${e?.message || '未知错误'}` });
  }
});

router.get('/aws/instances', async (req, res) => {
  const region = req.query.region || undefined;
  const type = req.query.type || 'ec2';
  const accountId = parseInt(req.query.accountId) || undefined;
  try {
    const instances = type === 'lightsail'
      ? await aws.listLightsailInstances(region, accountId)
      : await aws.listEC2Instances(region, accountId);
    res.json(instances);
  } catch (e) { res.status(500).json({ error: '获取实例列表失败' }); }
});

router.post('/nodes/:id/aws-bind', asyncHandler(async (req, res) => {
  const { aws_instance_id, aws_type, aws_region, aws_account_id } = req.body;
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const node = db.getNodeById(id);
  if (!node) return res.status(404).json({ error: '节点不存在' });
  db.updateNode(node.id, {
    aws_instance_id: aws_instance_id || null,
    aws_type: aws_instance_id ? (aws_type || 'ec2') : null,
    aws_region: aws_instance_id ? (aws_region || null) : null,
    aws_account_id: aws_instance_id && aws_account_id ? parseInt(aws_account_id) : null
  });
  clearAwsInstancesCache();
  if (aws_instance_id) {
    try { await aws.tagInstance(aws_instance_id, { Name: node.name }, aws_type || 'ec2', aws_region, aws_account_id ? parseInt(aws_account_id) : undefined); }
    catch (e) { logger.warn({ err: e, instanceId: aws_instance_id }, '[AWS绑定] 打标签失败'); }
  }
  db.addAuditLog(req.user.id, 'aws_bind', `绑定 AWS: ${node.name} → ${aws_instance_id} (${aws_type}) [账号:${aws_account_id || '默认'}]`, req.clientIp || req.ip);
  res.json({ ok: true });
}));

async function executeNodeSwapIp(req, res, node, instanceId, type, region, accountId) {
  db.addAuditLog(req.user.id, 'aws_swap_ip', `手动换 IP: ${node.name}`, req.clientIp || req.ip);
  const result = await aws.swapNodeIp(node, instanceId, type, region, accountId);
  if (result.success) {
    clearAwsInstancesCache();
    notify.ops(`🔄 ${node.name} 手动换 IP: ${result.oldIp} → ${result.newIp}`).catch(() => {});
  }
  return res.json(result);
}

router.post('/nodes/:id/swap-ip', async (req, res) => {
  const id = parseIntId(req.params.id);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const node = db.getNodeById(id);
  if (!node) return res.status(404).json({ error: '节点不存在' });
  if (!node.aws_instance_id) return res.status(400).json({ error: '节点未绑定 AWS 实例' });
  try {
    return await executeNodeSwapIp(req, res, node, node.aws_instance_id, node.aws_type, node.aws_region, node.aws_account_id);
  } catch (e) {
    logger.error({ err: e }, 'AWS 换 IP 失败');
    const errMsg = typeof aws.formatAwsError === 'function' ? aws.formatAwsError(e, '换 IP 失败') : (e?.message || '换 IP 失败');
    return res.status(500).json({ error: errMsg });
  }
});

router.get('/aws/all-instances', async (req, res) => {
  const force = req.query.force === '1';
  try {
    if (!force && _awsInstancesCache.data && Date.now() - _awsInstancesCache.ts < 600000) {
      return res.json(_awsInstancesCache.data);
    }
    const results = await aws.listAllInstances();
    _awsInstancesCache = { data: results, ts: Date.now() };
    res.json(results);
  } catch (e) {
    if (_awsInstancesCache.data) return res.json(_awsInstancesCache.data);
    res.status(500).json({ error: '获取全部实例失败' });
  }
});

// 获取所有 AWS 区域元信息和当前启用列表
router.get('/aws/regions', (req, res) => {
  let enabled = aws.ALL_AWS_REGIONS; // 默认全部启用
  try {
    const raw = db.getSetting('aws_enabled_regions');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) enabled = parsed;
    }
  } catch (_) { /* 配置损坏忽略 */ }
  res.json({
    all: aws.ALL_AWS_REGIONS,
    meta: aws.AWS_REGION_META,
    enabled,
  });
});

// 保存启用的区域列表
router.post('/aws/regions', (req, res) => {
  const { regions } = req.body || {};
  if (!Array.isArray(regions)) {
    return res.status(400).json({ error: '参数 regions 必须为数组' });
  }
  // 仅允许已知区域
  const valid = regions.filter(r => aws.ALL_AWS_REGIONS.includes(r));
  db.setSetting('aws_enabled_regions', JSON.stringify(valid));
  // 清缓存让下次刷新立即生效
  _awsInstancesCache = { data: null, ts: 0 };
  db.addAuditLog(req.user.id, 'aws_enabled_regions', `更新启用区域: ${valid.length} 个`, req.clientIp || req.ip);
  res.json({ ok: true, count: valid.length });
});

router.post('/aws/start', async (req, res) => {
  const { instanceId, region, type, accountId } = req.body;
  if (!instanceId) return res.status(400).json({ error: '缺少 instanceId' });
  try {
    if (type === 'lightsail') await aws.startLightsailInstance(instanceId, region, accountId ? parseInt(accountId) : undefined);
    else await aws.startEC2Instance(instanceId, region, accountId ? parseInt(accountId) : undefined);
    clearAwsInstancesCache();
    db.addAuditLog(req.user.id, 'aws_start', `开机: ${instanceId} (${type})`, req.clientIp || req.ip);
    res.json({ ok: true });
  } catch (e) { logger.error({ err: e }, 'AWS 开机失败'); res.status(500).json({ error: typeof aws.formatAwsError === 'function' ? aws.formatAwsError(e, '开机操作失败') : '开机操作失败' }); }
});

router.post('/aws/stop', async (req, res) => {
  const { instanceId, region, type, accountId } = req.body;
  if (!instanceId) return res.status(400).json({ error: '缺少 instanceId' });
  try {
    if (type === 'lightsail') await aws.stopLightsailInstance(instanceId, region, accountId ? parseInt(accountId) : undefined);
    else await aws.stopEC2Instance(instanceId, region, accountId ? parseInt(accountId) : undefined);
    clearAwsInstancesCache();
    db.addAuditLog(req.user.id, 'aws_stop', `关机: ${instanceId} (${type})`, req.clientIp || req.ip);
    res.json({ ok: true });
  } catch (e) { logger.error({ err: e }, 'AWS 关机失败'); res.status(500).json({ error: typeof aws.formatAwsError === 'function' ? aws.formatAwsError(e, '关机操作失败') : '关机操作失败' }); }
});

router.post('/aws/terminate', async (req, res) => {
  const { instanceId, region, type, accountId } = req.body;
  if (!instanceId) return res.status(400).json({ error: '缺少 instanceId' });
  try {
    if (type === 'lightsail') await aws.terminateLightsailInstance(instanceId, region, accountId ? parseInt(accountId) : undefined);
    else await aws.terminateEC2Instance(instanceId, region, accountId ? parseInt(accountId) : undefined);
    clearAwsInstancesCache();
    db.addAuditLog(req.user.id, 'aws_terminate', `终止实例: ${instanceId} (${type})`, req.clientIp || req.ip);
    res.json({ ok: true });
  } catch (e) { logger.error({ err: e }, 'AWS 终止实例失败'); res.status(500).json({ error: typeof aws.formatAwsError === 'function' ? aws.formatAwsError(e, '终止实例失败') : '终止实例失败' }); }
});

router.post('/aws/swap-ip', async (req, res) => {
  const { instanceId, type, region, accountId } = req.body;
  if (!instanceId) return res.status(400).json({ error: '缺少 instanceId' });
  const reqAccId = accountId ? parseInt(accountId, 10) : null;
  const allNodes = db.getAllNodes();
  const node = allNodes.find((n) => {
    if (n.aws_instance_id !== instanceId) return false;
    if (region && n.aws_region && n.aws_region !== region) return false;
    if (reqAccId && n.aws_account_id && Number(n.aws_account_id) !== reqAccId) return false;
    if (type && n.aws_type && n.aws_type !== type) return false;
    return true;
  });
  try {
    if (node) {
      return await executeNodeSwapIp(req, res, node, instanceId, type || node.aws_type, region || node.aws_region, reqAccId || node.aws_account_id);
    } else {
      let result;
      if (type === 'lightsail') result = await aws.swapLightsailIp(instanceId, region, reqAccId || undefined);
      else result = await aws.swapEC2Ip(instanceId, region, reqAccId || undefined);
      clearAwsInstancesCache();
      db.addAuditLog(req.user.id, 'aws_swap_ip', `换IP: ${instanceId} ${result.oldIp} → ${result.newIp}`, req.clientIp || req.ip);
      res.json({ success: true, newIp: result.newIp, oldIp: result.oldIp });
    }
  } catch (e) {
    logger.error({ err: e }, 'AWS 换 IP 失败');
    const errMsg = typeof aws.formatAwsError === 'function' ? aws.formatAwsError(e, '换 IP 操作失败') : (e?.message || '换 IP 操作失败');
    res.status(500).json({ error: errMsg });
  }
});

router.post('/aws/launch-and-deploy', async (req, res) => {
  const { accountId, region, type, spec, sshPassword } = req.body;
  if (!accountId || !region || !type) return res.status(400).json({ error: '参数不完整' });
  if (!sshPassword) return res.status(400).json({ error: '请填写 SSH 密码（用于部署）' });

  res.json({ ok: true, message: '创建中...' });

  try {
    db.addAuditLog(req.user.id, 'aws_launch', `开始创建: ${type} ${spec} in ${region} (账号#${accountId})`, req.clientIp || req.ip);

    let instanceId;
    if (type === 'lightsail') {
      const name = `panel-${Date.now()}`;
      await aws.launchLightsailInstance(region, spec, name, parseInt(accountId), sshPassword);
      instanceId = name;
    } else {
      const result = await aws.launchEC2Instance(region, spec, parseInt(accountId), sshPassword);
      instanceId = result.instanceId;
    }
    logger.info({ instanceId, type, region, accountId: parseInt(accountId) }, '[一键部署] 实例已创建');

    const inst = await aws.waitForInstanceRunning(instanceId, type, region, parseInt(accountId));
    const publicIp = inst.publicIp || inst.publicIpAddress;
    logger.info({ instanceId, publicIp, type, region, accountId: parseInt(accountId) }, '[一键部署] 实例就绪');
    if (!publicIp) throw new Error('实例无公网 IP');

    const { checkPort } = require('../../services/health');
    let sshReady = false;
    for (let i = 0; i < 24; i++) {
      await new Promise(r => setTimeout(r, 5000));
      sshReady = await checkPort(publicIp, 22, 5000);
      if (sshReady) break;
    }
    if (!sshReady) throw new Error('SSH 120秒内未就绪');

    await deployService.deployNode({
      host: publicIp, ssh_password: sshPassword, ssh_port: 22,
      ssh_user: 'root',
      triggered_by: req.user.id
    }, db);

    const allNodes = db.getAllNodes();
    const newNode = allNodes.find(n => n.host === publicIp);
    if (newNode) {
      db.updateNode(newNode.id, { aws_instance_id: instanceId, aws_type: type, aws_region: region, aws_account_id: parseInt(accountId) });
      if (type === 'lightsail') {
        try { await aws.openLightsailPort(instanceId, newNode.port, region, parseInt(accountId)); }
        catch (e) { logger.warn({ err: e, instanceId, port: newNode.port }, '[一键部署] Lightsail 放行端口失败'); }
      } else if (typeof aws.openEc2Port === 'function') {
        try { await aws.openEc2Port(instanceId, newNode.port, region, parseInt(accountId)); }
        catch (e) { logger.warn({ err: e, instanceId, port: newNode.port }, '[一键部署] EC2 放行端口失败'); }
      }
      try { await aws.tagInstance(instanceId, { Name: newNode.name }, type, region, parseInt(accountId)); }
      catch (e) { logger.warn({ err: e, instanceId, nodeId: newNode.id }, '[一键部署] 打标签失败'); }
    }
    clearAwsInstancesCache();

    db.addAuditLog(req.user.id, 'aws_launch_done', `一键部署完成: ${instanceId} IP: ${publicIp}`, req.clientIp || req.ip);
    notify.ops(`🚀 一键部署完成: ${instanceId} (${publicIp})`).catch((err) => {
      logger.debug({ err, instanceId }, '发送一键部署成功通知失败，已忽略');
    });
  } catch (e) {
    logger.error(`[一键部署] 失败: ${e.message}`);
    db.addAuditLog(req.user.id, 'aws_launch_fail', `一键部署失败: ${e.message}`, req.clientIp || req.ip);
    notify.ops(`❌ 一键部署失败: ${e.message}`).catch((err) => {
      logger.debug({ err, error: e.message }, '发送一键部署失败通知失败，已忽略');
    });
  }
});

// 自动绑定：根据节点 IP 匹配 AWS 实例
router.post('/aws/auto-bind', asyncHandler(async (req, res) => {
  const allInstances = await aws.listAllInstances();
  const allNodes = db.getAllNodes();
  const protoRank = { vless: 0, hy2: 1, ss: 2 };
  const unboundNodes = allNodes
    .filter(n => !n.aws_instance_id && !n.is_manual)
    .sort((a, b) => (protoRank[a.protocol] ?? 3) - (protoRank[b.protocol] ?? 3));
  if (!unboundNodes.length) return res.json({ ok: true, bound: 0, details: [] });

  // 按 accountId:region:instanceId 组合去重，避免跨账号/跨区 Lightsail 同名实例误判碰撞
  const makeInstanceKey = (accId, reg, instId) => `${accId || ''}|${reg || ''}|${instId || ''}`;
  const boundInstanceKeys = new Set(
    allNodes.filter(n => n.aws_instance_id).map(n => makeInstanceKey(n.aws_account_id, n.aws_region, n.aws_instance_id))
  );

  // 构建 IP → 实例映射
  const ipMap = new Map();
  for (const account of allInstances) {
    for (const inst of account.instances) {
      if (inst.publicIp && inst.state === 'running') {
        ipMap.set(inst.publicIp, {
          instanceId: inst.instanceId || inst.instanceName,
          type: inst.instanceType === 'lightsail' ? 'lightsail' : 'ec2',
          region: inst.region,
          accountId: inst.accountId,
        });
      }
    }
  }

  const details = [];
  for (const node of unboundNodes) {
    const match = ipMap.get(node.host) || ipMap.get(node.ssh_host);
    if (!match) continue;
    const matchKey = makeInstanceKey(match.accountId, match.region, match.instanceId);
    if (boundInstanceKeys.has(matchKey)) continue;
    boundInstanceKeys.add(matchKey);
    db.updateNode(node.id, {
      aws_instance_id: match.instanceId,
      aws_type: match.type,
      aws_region: match.region,
      aws_account_id: match.accountId,
    });
    try { await aws.tagInstance(match.instanceId, { Name: node.name }, match.type, match.region, match.accountId); } catch (_) {}
    details.push({ nodeId: node.id, nodeName: node.name, instanceId: match.instanceId });
    db.addAuditLog(req.user.id, 'aws_auto_bind', `自动绑定: ${node.name} → ${match.instanceId}`, req.clientIp || req.ip);
  }

  if (details.length > 0) clearAwsInstancesCache();
  res.json({ ok: true, bound: details.length, details });
}));

module.exports = router;
