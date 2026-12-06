const { EC2Client, DescribeInstancesCommand, AllocateAddressCommand, AssociateAddressCommand, DisassociateAddressCommand, ReleaseAddressCommand, DescribeAddressesCommand, RunInstancesCommand, TerminateInstancesCommand, StartInstancesCommand, StopInstancesCommand, DescribeImagesCommand, CreateTagsCommand, AuthorizeSecurityGroupIngressCommand } = require('@aws-sdk/client-ec2');
const { LightsailClient, GetInstancesCommand, GetStaticIpsCommand, AllocateStaticIpCommand, AttachStaticIpCommand, DetachStaticIpCommand, ReleaseStaticIpCommand, CreateInstancesCommand, DeleteInstanceCommand, StartInstanceCommand, StopInstanceCommand, OpenInstancePublicPortsCommand } = require('@aws-sdk/client-lightsail');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const { SocksProxyAgent } = require('socks-proxy-agent');
const db = require('./database');
const logger = require('./logger');
const { encrypt, decrypt } = require('../utils/crypto');

// ========== AWS 区域常量 ==========

// 所有支持的 AWS 商用区域（按地理分组），用于实例查询
const ALL_AWS_REGIONS = [
  // 美洲
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2',
  'ca-central-1', 'ca-west-1',
  'mx-central-1',
  'sa-east-1',
  // 欧洲
  'eu-west-1', 'eu-west-2', 'eu-west-3',
  'eu-central-1', 'eu-central-2',
  'eu-north-1',
  'eu-south-1', 'eu-south-2',
  // 亚太
  'ap-east-1', 'ap-east-2',
  'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3',
  'ap-southeast-1', 'ap-southeast-2', 'ap-southeast-3', 'ap-southeast-4', 'ap-southeast-5', 'ap-southeast-7',
  'ap-south-1', 'ap-south-2',
  // 中东与非洲
  'me-south-1', 'me-central-1',
  'il-central-1',
  'af-south-1',
];

// Lightsail 支持的区域（子集），需要单独维护
// 参考 https://docs.aws.amazon.com/general/latest/gr/lightsail.html
const LIGHTSAIL_REGIONS = new Set([
  'us-east-1', 'us-east-2', 'us-west-2',
  'ca-central-1',
  'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-north-1',
  'ap-northeast-1', 'ap-northeast-2',
  'ap-south-1',
  'ap-southeast-1', 'ap-southeast-2', 'ap-southeast-3', 'ap-southeast-5',
]);

// 区域元信息：分组 + 中文名（供前端展示）
const AWS_REGION_META = {
  'us-east-1':      { group: '美洲',     name: '弗吉尼亚 N.', lightsail: true  },
  'us-east-2':      { group: '美洲',     name: '俄亥俄',       lightsail: true  },
  'us-west-1':      { group: '美洲',     name: '北加州',       lightsail: false },
  'us-west-2':      { group: '美洲',     name: '俄勒冈',       lightsail: true  },
  'ca-central-1':   { group: '美洲',     name: '加拿大中部',   lightsail: true  },
  'ca-west-1':      { group: '美洲',     name: '加拿大西部',   lightsail: false },
  'mx-central-1':   { group: '美洲',     name: '墨西哥',       lightsail: false },
  'sa-east-1':      { group: '美洲',     name: '圣保罗',       lightsail: false },
  'eu-west-1':      { group: '欧洲',     name: '爱尔兰',       lightsail: true  },
  'eu-west-2':      { group: '欧洲',     name: '伦敦',         lightsail: true  },
  'eu-west-3':      { group: '欧洲',     name: '巴黎',         lightsail: true  },
  'eu-central-1':   { group: '欧洲',     name: '法兰克福',     lightsail: true  },
  'eu-central-2':   { group: '欧洲',     name: '苏黎世',       lightsail: false },
  'eu-north-1':     { group: '欧洲',     name: '斯德哥尔摩',   lightsail: true  },
  'eu-south-1':     { group: '欧洲',     name: '米兰',         lightsail: false },
  'eu-south-2':     { group: '欧洲',     name: '西班牙',       lightsail: false },
  'ap-east-1':      { group: '亚太',     name: '香港',         lightsail: false },
  'ap-east-2':      { group: '亚太',     name: '台北',         lightsail: false },
  'ap-northeast-1': { group: '亚太',     name: '东京',         lightsail: true  },
  'ap-northeast-2': { group: '亚太',     name: '首尔',         lightsail: true  },
  'ap-northeast-3': { group: '亚太',     name: '大阪',         lightsail: false },
  'ap-southeast-1': { group: '亚太',     name: '新加坡',       lightsail: true  },
  'ap-southeast-2': { group: '亚太',     name: '悉尼',         lightsail: true  },
  'ap-southeast-3': { group: '亚太',     name: '雅加达',       lightsail: true  },
  'ap-southeast-4': { group: '亚太',     name: '墨尔本',       lightsail: false },
  'ap-southeast-5': { group: '亚太',     name: '吉隆坡',       lightsail: true  },
  'ap-southeast-7': { group: '亚太',     name: '曼谷',         lightsail: false },
  'ap-south-1':     { group: '亚太',     name: '孟买',         lightsail: true  },
  'ap-south-2':     { group: '亚太',     name: '海得拉巴',     lightsail: false },
  'me-south-1':     { group: '中东与非洲', name: '巴林',       lightsail: false },
  'me-central-1':   { group: '中东与非洲', name: '阿联酋',     lightsail: false },
  'il-central-1':   { group: '中东与非洲', name: '以色列',     lightsail: false },
  'af-south-1':     { group: '中东与非洲', name: '开普敦',     lightsail: false },
};

// ========== 配置管理 ==========

function getAwsConfig(accountId) {
  if (accountId) {
    const a = db.getAwsAccountById(accountId);
    if (!a || !a.enabled) return null;
    return {
      accountId: a.id,
      name: a.name,
      accessKey: a.access_key,
      secretKey: a.secret_key,
      defaultRegion: a.default_region || 'us-east-1',
      socks5_host: a.socks5_host,
      socks5_port: a.socks5_port || 1080,
      socks5_user: a.socks5_user,
      socks5_pass: a.socks5_pass
    };
  }

  // 向后兼容旧版单账号 settings
  const accessKey = decrypt(db.getSetting('aws_access_key') || '');
  const secretKey = decrypt(db.getSetting('aws_secret_key') || '');
  const defaultRegion = db.getSetting('aws_default_region') || 'us-east-1';
  if (!accessKey || !secretKey) return null;
  return { accessKey, secretKey, defaultRegion };
}

function setAwsConfig(cfg) {
  if (!cfg.name) {
    // 保留旧版入口：写入 settings
    if (cfg.accessKey) db.setSetting('aws_access_key', encrypt(cfg.accessKey));
    if (cfg.secretKey) db.setSetting('aws_secret_key', encrypt(cfg.secretKey));
    if (cfg.defaultRegion) db.setSetting('aws_default_region', cfg.defaultRegion);
    return;
  }

  // 新版：写入 aws_accounts
  return db.addAwsAccount({
    name: cfg.name,
    access_key: cfg.accessKey,
    secret_key: cfg.secretKey,
    default_region: cfg.defaultRegion || 'us-east-1',
    socks5_host: cfg.socks5Host,
    socks5_port: cfg.socks5Port || 1080,
    socks5_user: cfg.socks5User,
    socks5_pass: cfg.socks5Pass,
    enabled: true
  });
}

const _proxyAgentCache = new Map();
const PROXY_AGENT_CACHE_MAX = 100;

function getCachedProxyAgent(proxyUrl) {
  if (_proxyAgentCache.has(proxyUrl)) return _proxyAgentCache.get(proxyUrl);
  if (_proxyAgentCache.size >= PROXY_AGENT_CACHE_MAX) {
    const firstKey = _proxyAgentCache.keys().next().value;
    _proxyAgentCache.delete(firstKey);
  }
  const agent = new SocksProxyAgent(proxyUrl);
  _proxyAgentCache.set(proxyUrl, agent);
  return agent;
}

function buildRequestHandler(cfg) {
  const opts = {
    connectionTimeout: 5000,
    requestTimeout: 8000,
  };
  if (cfg?.socks5_host) {
    const auth = cfg.socks5_user ? `${encodeURIComponent(cfg.socks5_user)}:${encodeURIComponent(cfg.socks5_pass || '')}@` : '';
    const proxyUrl = `socks5://${auth}${cfg.socks5_host}:${cfg.socks5_port || 1080}`;
    const agent = getCachedProxyAgent(proxyUrl);
    opts.httpAgent = agent;
    opts.httpsAgent = agent;
  }
  return new NodeHttpHandler(opts);
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const count = Math.max(1, Math.min(limit, items.length || 1));
  const runners = Array.from({ length: count }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function isQuotaExceededError(err) {
  const code = String(err?.name || err?.Code || err?.code || '');
  const msg = String(err?.message || '');
  return /AddressLimitExceeded|LimitExceeded/i.test(code) || /maximum number of addresses|static ip limit/i.test(msg);
}

function formatAwsError(err, fallback = 'AWS 操作失败') {
  if (!err) return fallback;
  const code = String(err.name || err.Code || err.code || '');
  const msg = String(err.message || '');
  if (/AddressLimitExceeded/i.test(code) || /maximum number of addresses/i.test(msg)) {
    return '该区域弹性 IP (EIP) 配额已满，请先清理闲置 EIP';
  }
  if (/LimitExceeded/i.test(code) || /static ip limit/i.test(msg)) {
    return 'Lightsail 静态 IP 配额已满，请先清理未绑定静态 IP';
  }
  if (/AuthFailure|InvalidClientTokenId|SignatureDoesNotMatch|UnrecognizedClientException/i.test(code)) {
    return 'AWS Access Key / Secret Key 无效或签名失败';
  }
  if (/UnauthorizedOperation|AccessDenied/i.test(code)) {
    return 'IAM 账号缺少对应操作权限';
  }
  if (/timeout|ETIMEDOUT|ECONNREFUSED|Socks|proxy/i.test(msg)) {
    return `连接 AWS 超时或代理不可达（${msg}）`;
  }
  return msg || fallback;
}

function withTimeout(promise, ms = 10000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('AWS region request timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function getEC2Client(region, accountId) {
  const cfg = getAwsConfig(accountId);
  if (!cfg) throw new Error('AWS 未配置');
  return new EC2Client({
    region: region || cfg.defaultRegion,
    credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey },
    maxAttempts: 1,
    requestHandler: buildRequestHandler(cfg)
  });
}

function getLightsailClient(region, accountId) {
  const cfg = getAwsConfig(accountId);
  if (!cfg) throw new Error('AWS 未配置');
  return new LightsailClient({
    region: region || cfg.defaultRegion,
    credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey },
    maxAttempts: 1,
    requestHandler: buildRequestHandler(cfg)
  });
}

// ========== EC2 操作 ==========

// 解析 EC2 实例公网 IP（兼容普通/Wavelength）
function resolveEc2PublicIp(instance) {
  const assoc = instance.NetworkInterfaces?.[0]?.Association;
  return instance.PublicIpAddress || assoc?.PublicIp || assoc?.CarrierIp || null;
}

// 列出实例
async function listEC2Instances(region, accountId) {
  const ec2 = getEC2Client(region, accountId);
  const res = await ec2.send(new DescribeInstancesCommand({}));
  const instances = [];
  const missingIpIds = [];
  for (const r of res.Reservations || []) {
    for (const i of r.Instances || []) {
      const nameTag = (i.Tags || []).find(t => t.Key === 'Name');
      const az = i.Placement?.AvailabilityZone || '';
      const isWavelength = az.includes('-wl');
      const publicIp = resolveEc2PublicIp(i);
      instances.push({
        instanceId: i.InstanceId,
        name: nameTag?.Value || '',
        state: i.State?.Name,
        publicIp,
        privateIp: i.PrivateIpAddress,
        type: i.InstanceType,
        region: region || getAwsConfig(accountId)?.defaultRegion,
        launchTime: i.LaunchTime,
        isWavelength,
        networkInterfaceId: i.NetworkInterfaces?.[0]?.NetworkInterfaceId,
        availabilityZone: az
      });
      if (i.InstanceId && !publicIp) missingIpIds.push(i.InstanceId);
    }
  }

  // 没有公网 IP 的实例，再查一次 EIP（补充 CarrierIp）
  if (missingIpIds.length) {
    try {
      const addrRes = await ec2.send(new DescribeAddressesCommand({
        Filters: [{ Name: 'instance-id', Values: missingIpIds }]
      }));
      const eipMap = new Map();
      for (const addr of addrRes.Addresses || []) {
        if (!addr.InstanceId) continue;
        if (addr.PublicIp) eipMap.set(addr.InstanceId, addr.PublicIp);
        else if (addr.CarrierIp) eipMap.set(addr.InstanceId, addr.CarrierIp);
      }
      for (const inst of instances) {
        if (!inst.publicIp && inst.instanceId && eipMap.has(inst.instanceId)) {
          inst.publicIp = eipMap.get(inst.instanceId);
        }
      }
    } catch (_) { /* ignore */ }
  }

  return instances;
}

// 换 IP（EC2 弹性 IP）：释放旧 EIP → 分配新 EIP → 绑定
// 自动检测 Wavelength 实例，使用 Carrier IP 路径
async function swapEC2Ip(instanceId, region, accountId) {
  const ec2 = getEC2Client(region, accountId);

  // 0. 查询实例信息，判断是否 Wavelength
  const descRes = await ec2.send(new DescribeInstancesCommand({
    InstanceIds: [instanceId]
  }));
  const inst = descRes.Reservations?.[0]?.Instances?.[0];
  if (!inst) throw new Error('实例不存在: ' + instanceId);
  const az = inst.Placement?.AvailabilityZone || '';
  const isWavelength = az.includes('-wl');
  const networkInterfaceId = inst.NetworkInterfaces?.[0]?.NetworkInterfaceId;

  if (isWavelength) {
    // ===== Wavelength 路径：使用 Carrier IP =====
    if (!networkInterfaceId) throw new Error('Wavelength 实例无网络接口');
    const eniPrivateIp = inst.NetworkInterfaces?.[0]?.PrivateIpAddress || undefined;
    const oldCarrierIp = inst.NetworkInterfaces?.[0]?.Association?.CarrierIp;

    // 1. 查找当前绑定的旧 EIP
    const addrRes = await ec2.send(new DescribeAddressesCommand({
      Filters: [{ Name: 'network-interface-id', Values: [networkInterfaceId] }]
    }));
    const oldEip = addrRes.Addresses?.[0];
    const oldAllocId = oldEip?.AllocationId;
    logger.info({ instanceId, hasOldEip: !!oldEip, allocId: oldAllocId, carrierIp: oldEip?.CarrierIp }, '[AWS-WL] 查询旧地址');

    // 2. 先分配新 EIP（Wavelength 需要 NetworkBorderGroup = AZ）
    const allocRes = await ec2.send(new AllocateAddressCommand({
      Domain: 'vpc', NetworkBorderGroup: az
    }));
    const newAllocId = allocRes.AllocationId;
    const newIp = allocRes.CarrierIp || allocRes.PublicIp;
    logger.info({ instanceId, newIp, newAllocId }, '[AWS-WL] 分配新 EIP');

    // 3. 绑定新 EIP 到网络接口（会自动顶掉旧的绑定）
    try {
      await ec2.send(new AssociateAddressCommand({
        AllocationId: newAllocId,
        NetworkInterfaceId: networkInterfaceId,
        PrivateIpAddress: eniPrivateIp
      }));
    } catch (assocErr) {
      try { await ec2.send(new ReleaseAddressCommand({ AllocationId: newAllocId })); } catch (_) {}
      throw assocErr;
    }
    logger.info({ instanceId, newIp }, '[AWS-WL] 绑定新 EIP 完成');

    // 4. 释放旧 EIP（绑定新的后旧的已自动解绑）
    if (oldAllocId) {
      // 先等 5 秒让 AWS 状态传播
      await new Promise(r => setTimeout(r, 5000));

      // 列出所有未绑定的 Wavelength EIP，逐一释放
      try {
        const allAddrs = await ec2.send(new DescribeAddressesCommand({}));
        const orphaned = (allAddrs.Addresses || []).filter(a =>
          !a.AssociationId && a.AllocationId && a.AllocationId !== newAllocId &&
          (a.CarrierIp || (a.NetworkBorderGroup && a.NetworkBorderGroup.includes('-wl')))
        );
        logger.info({ instanceId, orphanCount: orphaned.length, orphanIds: orphaned.map(a => a.AllocationId) }, '[AWS-WL] 查找未绑定的 Wavelength EIP');

        for (const addr of orphaned) {
          try {
            await ec2.send(new ReleaseAddressCommand({
              AllocationId: addr.AllocationId,
              NetworkBorderGroup: addr.NetworkBorderGroup || az
            }));
            logger.info({ instanceId, allocId: addr.AllocationId, ip: addr.CarrierIp || addr.PublicIp }, '[AWS-WL] 清理孤立 EIP 成功');
          } catch (relErr) {
            logger.warn({ instanceId, allocId: addr.AllocationId, err: relErr.message }, '[AWS-WL] 清理孤立 EIP 失败');
          }
        }
      } catch (listErr) {
        logger.warn({ instanceId, err: listErr.message }, '[AWS-WL] 列出地址失败');
      }
    }

    return { oldIp: oldEip?.CarrierIp || oldEip?.PublicIp || oldCarrierIp, newIp, allocationId: newAllocId };
  }

  // ===== 普通 EC2 路径（先申请新 EIP 再替换，防止中途失败失联） =====

  // 1. 查找当前绑定的弹性 IP（无 EIP 时回退记录实例当前公网 IP）
  const addrRes = await ec2.send(new DescribeAddressesCommand({
    Filters: [{ Name: 'instance-id', Values: [instanceId] }]
  }));
  const oldEip = addrRes.Addresses?.[0];
  const oldPublicIp = oldEip?.PublicIp || resolveEc2PublicIp(inst);

  // 2. 优先分配新 EIP；仅在配额已满且存在旧 EIP 时才先释放旧 EIP 腾名额
  let allocRes;
  let releasedOldEarly = false;
  try {
    allocRes = await ec2.send(new AllocateAddressCommand({ Domain: 'vpc' }));
  } catch (allocErr) {
    if (oldEip && isQuotaExceededError(allocErr)) {
      logger.warn({ instanceId, oldIp: oldEip.PublicIp }, '[AWS] EIP 配额已满，先释放旧 EIP 再重新申请');
      if (oldEip.AssociationId) {
        await ec2.send(new DisassociateAddressCommand({ AssociationId: oldEip.AssociationId }));
      }
      await ec2.send(new ReleaseAddressCommand({ AllocationId: oldEip.AllocationId }));
      releasedOldEarly = true;
      allocRes = await ec2.send(new AllocateAddressCommand({ Domain: 'vpc' }));
    } else {
      throw allocErr;
    }
  }
  const newIp = allocRes.PublicIp;
  const newAllocId = allocRes.AllocationId;
  logger.info({ instanceId, newIp, allocationId: newAllocId }, '[AWS] 分配新 EIP');

  // 3. 若未提前释放，先解绑旧 EIP（仍保留 Allocation），绑定新 EIP；若绑定失败则恢复旧 EIP
  let disassociatedOld = false;
  try {
    if (!releasedOldEarly && oldEip?.AssociationId) {
      await ec2.send(new DisassociateAddressCommand({ AssociationId: oldEip.AssociationId }));
      disassociatedOld = true;
    }
    await ec2.send(new AssociateAddressCommand({
      InstanceId: instanceId,
      AllocationId: newAllocId
    }));
  } catch (assocErr) {
    if (disassociatedOld && oldEip?.AllocationId) {
      try {
        await ec2.send(new AssociateAddressCommand({
          InstanceId: instanceId,
          AllocationId: oldEip.AllocationId
        }));
      } catch (restoreErr) {
        logger.error({ instanceId, oldAllocId: oldEip.AllocationId, err: restoreErr.message }, '[AWS] 绑定新 EIP 失败且回滚旧 EIP 失败');
      }
    }
    try { await ec2.send(new ReleaseAddressCommand({ AllocationId: newAllocId })); } catch (_) {}
    throw assocErr;
  }
  logger.info({ instanceId, newIp }, '[AWS] 绑定新 EIP');

  // 4. 新 EIP 确认绑定成功后，安全释放旧 EIP
  if (!releasedOldEarly && oldEip?.AllocationId && oldEip.AllocationId !== newAllocId) {
    try {
      await ec2.send(new ReleaseAddressCommand({ AllocationId: oldEip.AllocationId }));
      logger.info({ instanceId, oldIp: oldEip.PublicIp }, '[AWS] 释放旧 EIP');
    } catch (relErr) {
      logger.warn({ instanceId, oldAllocId: oldEip.AllocationId, err: relErr.message }, '[AWS] 清理旧 EIP 失败（新 EIP 已生效）');
    }
  }

  return { oldIp: oldPublicIp, newIp, allocationId: newAllocId };
}

// 终止实例
async function terminateEC2Instance(instanceId, region, accountId) {
  const ec2 = getEC2Client(region, accountId);
  await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
  return true;
}

// 启动/停止实例
async function startEC2Instance(instanceId, region, accountId) {
  const ec2 = getEC2Client(region, accountId);
  await ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
  return true;
}

async function stopEC2Instance(instanceId, region, accountId) {
  const ec2 = getEC2Client(region, accountId);
  await ec2.send(new StopInstancesCommand({ InstanceIds: [instanceId] }));
  return true;
}

// ========== Lightsail 操作 ==========

// 列出 Lightsail 实例
async function listLightsailInstances(region, accountId) {
  const ls = getLightsailClient(region, accountId);
  const res = await ls.send(new GetInstancesCommand({}));
  return (res.instances || []).map(i => ({
    instanceName: i.name,
    state: i.state?.name,
    publicIp: i.publicIpAddress,
    privateIp: i.privateIpAddress,
    staticIp: i.isStaticIp,
    region: i.location?.regionName,
    az: i.location?.availabilityZone,
    blueprintId: i.blueprintId,
    bundleId: i.bundleId
  }));
}

// Lightsail 换 IP：优先分配新静态 IP 再替换，配额不足时再释放旧 IP 重试
async function swapLightsailIp(instanceName, region, accountId) {
  const ls = getLightsailClient(region, accountId);

  // 1. 查找当前绑定的静态 IP（无静态 IP 时回退记录实例当前公网 IP）
  const ipsRes = await ls.send(new GetStaticIpsCommand({}));
  const oldStaticIp = (ipsRes.staticIps || []).find(ip => ip.attachedTo === instanceName);
  let oldIp = oldStaticIp?.ipAddress || null;
  if (!oldIp) {
    try {
      const lsList = await listLightsailInstances(region, accountId);
      oldIp = lsList.find(i => i.instanceName === instanceName)?.publicIp || null;
    } catch (_) {}
  }

  // 2. 优先分配新静态 IP；仅在配额满且有旧静态 IP 时先清理旧 IP
  const newName = `panel-${instanceName}-${Date.now()}`;
  let releasedOldEarly = false;
  try {
    await ls.send(new AllocateStaticIpCommand({ staticIpName: newName }));
  } catch (allocErr) {
    if (oldStaticIp && isQuotaExceededError(allocErr)) {
      logger.warn({ instanceName, oldIp }, '[AWS] Lightsail 静态 IP 配额已满，先释放旧 IP 再分配');
      await ls.send(new DetachStaticIpCommand({ staticIpName: oldStaticIp.name }));
      await ls.send(new ReleaseStaticIpCommand({ staticIpName: oldStaticIp.name }));
      releasedOldEarly = true;
      await ls.send(new AllocateStaticIpCommand({ staticIpName: newName }));
    } else {
      throw allocErr;
    }
  }

  // 3. 若未提前释放，先解绑旧静态 IP，再绑定新静态 IP（失败则尝试回绑旧静态 IP）
  let detachedOld = false;
  try {
    if (!releasedOldEarly && oldStaticIp) {
      await ls.send(new DetachStaticIpCommand({ staticIpName: oldStaticIp.name }));
      detachedOld = true;
    }
    await ls.send(new AttachStaticIpCommand({ staticIpName: newName, instanceName }));
  } catch (attachErr) {
    if (detachedOld && oldStaticIp) {
      try {
        await ls.send(new AttachStaticIpCommand({ staticIpName: oldStaticIp.name, instanceName }));
      } catch (restoreErr) {
        logger.error({ instanceName, oldName: oldStaticIp.name, err: restoreErr.message }, '[AWS] Lightsail 绑定新 IP 失败且恢复旧 IP 失败');
      }
    }
    try { await ls.send(new ReleaseStaticIpCommand({ staticIpName: newName })); } catch (_) {}
    throw attachErr;
  }

  // 4. 新静态 IP 绑定成功后再释放旧静态 IP
  if (!releasedOldEarly && oldStaticIp) {
    try {
      await ls.send(new ReleaseStaticIpCommand({ staticIpName: oldStaticIp.name }));
      logger.info({ instanceName, oldIp }, '[AWS] Lightsail 释放旧 IP');
    } catch (relErr) {
      logger.warn({ instanceName, oldName: oldStaticIp.name, err: relErr.message }, '[AWS] 清理 Lightsail 旧静态 IP 失败');
    }
  }

  // 5. 获取新 IP 地址
  const newIpsRes = await ls.send(new GetStaticIpsCommand({}));
  const newStaticIp = (newIpsRes.staticIps || []).find(ip => ip.name === newName);
  const newIp = newStaticIp?.ipAddress;

  logger.info({ instanceName, newIp }, '[AWS] Lightsail 新 IP 绑定完成');
  return { oldIp, newIp, staticIpName: newName };
}

// ========== 节点换 IP 联动 ==========

/**
 * 节点换 IP 完整流程：
 * 1. 调用 AWS 换 IP
 * 2. 更新数据库节点记录
 * 3. 等待 SSH 可用
 * 4. 同步 xray 配置
 */
const _swappingInstances = new Set();
const _recentSwappedAt = new Map();
const SWAP_COOLDOWN_MS = 2 * 60 * 1000;

async function swapNodeIp(node, awsInstanceId, awsType, awsRegion, awsAccountId) {
  const log = [];
  const l = (msg) => {
    log.push(msg);
    logger.info({ nodeId: node?.id, nodeName: node?.name, awsInstanceId, awsType }, `[换IP] ${msg}`);
  };

  const lockKey = `${awsAccountId || 'default'}:${awsRegion || 'default'}:${awsInstanceId}`;
  if (_swappingInstances.has(lockKey)) {
    return { success: false, error: '该实例正在换 IP 中，请勿重复操作', skipped: true };
  }
  const lastAt = _recentSwappedAt.get(lockKey) || 0;
  if (Date.now() - lastAt < SWAP_COOLDOWN_MS) {
    return { success: false, error: '该实例 2 分钟内已执行过换 IP，已跳过重复操作', skipped: true };
  }
  _swappingInstances.add(lockKey);

  try {
    l(`开始换 IP: ${node.name} (${node.host})`);

    // 1. 换 IP
    let result;
    if (awsType === 'lightsail') {
      result = await swapLightsailIp(awsInstanceId, awsRegion, awsAccountId);
    } else {
      result = await swapEC2Ip(awsInstanceId, awsRegion, awsAccountId);
    }

    if (!result.newIp) throw new Error('未获取到新 IP');
    _recentSwappedAt.set(lockKey, Date.now());
    l(`IP 变更: ${result.oldIp} → ${result.newIp}`);

    // 2. 更新数据库（触发节点 + 同机节点，兼容 host != ssh_host 的同机关联）
    const oldHost = node.host;
    const oldSshHost = node.ssh_host || oldHost;
    db.updateNode(node.id, { host: result.newIp, ssh_host: result.newIp });
    const allNodes = db.getAllNodes();
    const peerNodes = allNodes.filter(n => n.id !== node.id && !n.is_manual && (
      n.host === oldHost ||
      n.ssh_host === oldHost ||
      (oldSshHost && (n.ssh_host === oldSshHost || n.host === oldSshHost))
    ));
    for (const peer of peerNodes) {
      const updates = { ssh_host: result.newIp };
      if (peer.ip_version !== 6 && (peer.host === oldHost || peer.host === oldSshHost)) {
        // 非 IPv6 的同机节点（如 vless、hy2）一并更新 host
        updates.host = result.newIp;
      }
      // IPv6 节点仅更新 ssh_host，不动 IPv6 host
      db.updateNode(peer.id, updates);
      l(`同机节点 ${peer.name} (${peer.protocol}) ${updates.host ? 'host+' : ''}ssh_host 已更新`);
    }
    l('数据库已更新');

    // 先触发配置与订阅缓存刷新，避免旧 IP 滞留订阅
    try {
      const { emitSyncAll } = require('./configEvents');
      emitSyncAll();
    } catch (_) {}

    // 3. 等待 SSH 可用（最多等 60 秒）
    l('等待 SSH 可用...');
    const { checkPort } = require('./health'); // 延迟加载避免循环依赖
    let sshReady = false;
    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 5000));
      sshReady = await checkPort(result.newIp, node.ssh_port || 22, 5000);
      if (sshReady) break;
    }

    if (!sshReady) {
      db.addAuditLog(null, 'aws_swap_ip', `${node.name} IP变更(SSH未就绪): ${result.oldIp} → ${result.newIp}`, 'system');
      l('⚠️ SSH 60秒内未就绪，跳过配置同步');
      return { success: true, newIp: result.newIp, oldIp: result.oldIp, log: log.join('\n'), sshReady: false };
    }
    l('SSH 已就绪');

    // 4. 同步 xray 配置
    const { syncNodeConfig } = require('./deploy'); // 延迟加载避免循环依赖
    const updatedNode = db.getNodeById(node.id);
    const syncOk = await syncNodeConfig(updatedNode, db);
    if (syncOk) {
      l('✅ xray 配置已同步');
      db.updateNode(node.id, { is_active: 1, remark: '' });
    } else {
      l('⚠️ xray 配置同步失败');
    }

    // 4b. 同步同机节点的配置和状态
    for (const peer of peerNodes) {
      try {
        const updatedPeer = db.getNodeById(peer.id);
        const peerSyncOk = await syncNodeConfig(updatedPeer, db);
        if (peerSyncOk) {
          db.updateNode(peer.id, { is_active: 1, remark: '' });
          l(`✅ 同机节点 ${peer.name} 配置已同步`);
        } else {
          l(`⚠️ 同机节点 ${peer.name} 配置同步失败`);
        }
      } catch (e) {
        l(`⚠️ 同机节点 ${peer.name} 同步异常: ${e.message}`);
      }
    }

    // 5. 再次触发全局同步并写审计日志
    try {
      const { emitSyncAll } = require('./configEvents');
      emitSyncAll();
    } catch (_) {}
    db.addAuditLog(null, 'aws_swap_ip', `${node.name} IP变更: ${result.oldIp} → ${result.newIp}`, 'system');

    return { success: true, newIp: result.newIp, oldIp: result.oldIp, log: log.join('\n'), sshReady };

  } catch (e) {
    const errMsg = formatAwsError(e);
    l(`❌ 换 IP 失败: ${errMsg}`);
    return { success: false, error: errMsg, log: log.join('\n') };
  } finally {
    _swappingInstances.delete(lockKey);
  }
}

// ========== Lightsail 启停/终止 ==========

async function startLightsailInstance(instanceName, region, accountId) {
  const ls = getLightsailClient(region, accountId);
  await ls.send(new StartInstanceCommand({ instanceName }));
  return true;
}

async function stopLightsailInstance(instanceName, region, accountId) {
  const ls = getLightsailClient(region, accountId);
  await ls.send(new StopInstanceCommand({ instanceName }));
  return true;
}

async function terminateLightsailInstance(instanceName, region, accountId) {
  const ls = getLightsailClient(region, accountId);
  await ls.send(new DeleteInstanceCommand({ instanceName, forceDeleteAddOns: true }));
  return true;
}

// ========== 获取最新 Ubuntu ARM64 AMI ==========

function inferEc2Arch(instanceType = 't4g.micro') {
  const family = String(instanceType || 't4g.micro').split('.')[0].toLowerCase();
  return (/^[a-z]\d+g/.test(family) || family === 'a1') ? 'arm64' : 'x86_64';
}

function buildRootPasswordUserData(sshPassword) {
  if (!sshPassword) return null;
  const b64Cred = Buffer.from(`root:${sshPassword}`, 'utf8').toString('base64');
  return [
    '#!/bin/bash',
    `echo "${b64Cred}" | base64 -d | chpasswd`,
    'sed -i "s/^#*PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config',
    'sed -i "s/^#*PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config',
    'rm -f /etc/ssh/sshd_config.d/60-cloudimg-settings.conf /etc/ssh/sshd_config.d/50-cloud-init.conf',
    'systemctl restart ssh || systemctl restart sshd || true'
  ].join('\n');
}

async function getLatestUbuntuAmi(region, accountId, arch = 'arm64') {
  const ec2 = getEC2Client(region, accountId);
  const amiArch = arch === 'x86_64' ? 'x86_64' : 'arm64';
  const namePattern = amiArch === 'x86_64'
    ? 'ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*'
    : 'ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*';
  const res = await ec2.send(new DescribeImagesCommand({
    Filters: [
      { Name: 'name', Values: [namePattern] },
      { Name: 'state', Values: ['available'] },
      { Name: 'architecture', Values: [amiArch] }
    ],
    Owners: ['099720109477'] // Canonical
  }));
  const images = (res.Images || []).sort((a, b) => (b.CreationDate || '').localeCompare(a.CreationDate || ''));
  if (images.length === 0) throw new Error(`未找到 Ubuntu ${amiArch} AMI`);
  return images[0].ImageId;
}

// ========== 创建实例 ==========

async function launchEC2Instance(region, instanceType, accountId, sshPassword) {
  const ec2 = getEC2Client(region, accountId);
  const targetType = instanceType || 't4g.micro';
  const arch = inferEc2Arch(targetType);
  const amiId = await getLatestUbuntuAmi(region, accountId, arch);
  const userDataScript = buildRootPasswordUserData(sshPassword);

  const params = {
    ImageId: amiId,
    InstanceType: targetType,
    MinCount: 1,
    MaxCount: 1,
    // 使用默认 VPC 和安全组，需要公网 IP
    NetworkInterfaces: [{
      DeviceIndex: 0,
      AssociatePublicIpAddress: true,
      Groups: [] // 使用默认安全组
    }]
  };
  if (userDataScript) {
    params.UserData = Buffer.from(userDataScript, 'utf8').toString('base64');
  }

  const res = await ec2.send(new RunInstancesCommand(params));
  const instance = res.Instances?.[0];
  if (!instance) throw new Error('EC2 创建失败');
  return { instanceId: instance.InstanceId, state: instance.State?.Name };
}

async function launchLightsailInstance(region, bundleId, instanceName, accountId, sshPassword) {
  const ls = getLightsailClient(region, accountId);
  const az = region + 'a'; // 默认用 a 可用区
  const userDataScript = buildRootPasswordUserData(sshPassword);
  const params = {
    instanceNames: [instanceName],
    availabilityZone: az,
    blueprintId: 'ubuntu_22_04',
    bundleId: bundleId || 'nano_3_0',
  };
  if (userDataScript) {
    params.userData = userDataScript;
  }
  await ls.send(new CreateInstancesCommand(params));
  return { instanceName, state: 'pending' };
}

async function openLightsailPort(instanceName, port, region, accountId) {
  const ls = getLightsailClient(region, accountId);
  const p = parseInt(port, 10);
  if (!p || p < 1 || p > 65535) return;
  await ls.send(new OpenInstancePublicPortsCommand({
    instanceName,
    portInfo: {
      fromPort: p,
      toPort: p,
      protocol: 'all'
    }
  }));
}

async function openEc2Port(instanceId, port, region, accountId) {
  const ec2 = getEC2Client(region, accountId);
  const p = parseInt(port, 10);
  if (!p || p < 1 || p > 65535) return;
  const desc = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
  const sgId = desc.Reservations?.[0]?.Instances?.[0]?.SecurityGroups?.[0]?.GroupId;
  if (!sgId) return;
  for (const ipProtocol of ['tcp', 'udp']) {
    try {
      await ec2.send(new AuthorizeSecurityGroupIngressCommand({
        GroupId: sgId,
        IpPermissions: [{
          IpProtocol: ipProtocol,
          FromPort: p,
          ToPort: p,
          IpRanges: [{ CidrIp: '0.0.0.0/0', Description: 'panel-node-port' }],
        }],
      }));
    } catch (e) {
      if (!/InvalidPermission.Duplicate/i.test(String(e?.name || e?.Code || e?.message || ''))) {
        throw e;
      }
    }
  }
}

// ========== 等待实例就绪 ==========

async function waitForInstanceRunning(instanceId, type, region, accountId, maxWaitMs = 180000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    await new Promise(r => setTimeout(r, 5000));
    try {
      if (type === 'lightsail') {
        const instances = await listLightsailInstances(region, accountId);
        const inst = instances.find(i => i.instanceName === instanceId);
        if (inst?.state === 'running') return inst;
      } else {
        const instances = await listEC2Instances(region, accountId);
        const inst = instances.find(i => i.instanceId === instanceId);
        if (inst?.state === 'running' && (inst?.publicIp || inst?.isWavelength)) return inst;
      }
    } catch (e) {
      logger.warn({ err: e, instanceId, type, region, accountId }, '[等待实例] 查询失败');
    }
  }
  throw new Error('等待实例就绪超时');
}

// ========== 实例标签 ==========

async function tagInstance(instanceId, tags, type, region, accountId) {
  if (type === 'lightsail') {
    // Lightsail 不支持 CreateTags，跳过
    return;
  }
  const ec2 = getEC2Client(region, accountId);
  const ec2Tags = Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
  await ec2.send(new CreateTagsCommand({
    Resources: [instanceId],
    Tags: ec2Tags
  }));
}

// ========== 获取所有账号的所有实例 ==========

async function listAllInstances() {
  const accounts = db.getAwsAccounts(true); // 只获取启用的
  const allNodes = db.getAllNodes();
  // 构建节点映射: accountId:region:aws_instance_id -> node
  const nodeMap = {};
  for (const n of allNodes) {
    if (n.aws_instance_id && n.aws_account_id) {
      nodeMap[`${n.aws_account_id}:${n.aws_region}:${n.aws_instance_id}`] = n;
    }
  }

  const results = [];
  // 决定要查询的区域：若 settings 里配置了启用列表则用之，否则用全集
  let enabledRegions = null;
  try {
    const raw = db.getSetting('aws_enabled_regions');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) enabledRegions = parsed;
    }
  } catch (_) { /* 配置损坏忽略，回退到全集 */ }
  const REGIONS = enabledRegions || ALL_AWS_REGIONS;

  for (const account of accounts) {
    const accountResult = { accountId: account.id, accountName: account.name, instances: [] };
    // 每个账号查询启用的区域
    const regionList = [account.default_region || 'us-east-1', ...REGIONS.filter(r => r !== (account.default_region || 'us-east-1'))];
    const uniqueRegions = [...new Set(regionList)];

    // 限制单账号区域并发上限为 6，避免走 SOCKS5 代理时数十路同时握手导致批量假超时
    const regionResults = await runWithConcurrency(uniqueRegions, 6, async (region) => {
      const regionInstances = [];
      try {
        const ec2List = await withTimeout(listEC2Instances(region, account.id), 10000);
        for (const inst of ec2List) {
          const node = nodeMap[`${account.id}:${region}:${inst.instanceId}`];
          regionInstances.push({
            ...inst,
            instanceType: 'ec2',
            ec2Type: inst.type,
            accountId: account.id,
            accountName: account.name,
            boundNode: node ? { id: node.id, name: node.name, host: node.host, remark: node.remark, is_active: node.is_active } : null
          });
        }
      } catch (e) { /* 区域无权限等忽略 */ }
      // Lightsail 仅在支持的区域调用（避免不必要的报错和延迟）
      if (LIGHTSAIL_REGIONS.has(region)) {
        try {
          const lsList = await withTimeout(listLightsailInstances(region, account.id), 10000);
          for (const inst of lsList) {
            const node = nodeMap[`${account.id}:${inst.region || region}:${inst.instanceName}`];
            regionInstances.push({
              instanceId: inst.instanceName,
              name: inst.instanceName,
              state: inst.state,
              publicIp: inst.publicIp,
              region: inst.region || region,
              instanceType: 'lightsail',
              bundleId: inst.bundleId,
              accountId: account.id,
              accountName: account.name,
              boundNode: node ? { id: node.id, name: node.name, host: node.host, remark: node.remark, is_active: node.is_active } : null
            });
          }
        } catch (e) { /* 忽略 */ }
      }
      return regionInstances;
    });
    for (const ri of regionResults) {
      accountResult.instances.push(...ri);
    }
    // 过滤掉 terminated 实例
    accountResult.instances = accountResult.instances.filter(i => i.state !== 'terminated');
    results.push(accountResult);
  }

  return results;
}

module.exports = {
  setAwsConfig,
  listEC2Instances, swapEC2Ip, terminateEC2Instance, startEC2Instance, stopEC2Instance,
  listLightsailInstances, swapLightsailIp,
  startLightsailInstance, stopLightsailInstance, terminateLightsailInstance,
  swapNodeIp,
  launchEC2Instance, launchLightsailInstance, openLightsailPort, openEc2Port,
  waitForInstanceRunning, tagInstance, listAllInstances,
  formatAwsError,
  ALL_AWS_REGIONS, AWS_REGION_META,
};
