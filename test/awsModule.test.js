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

async function withMockedAwsService({ mockDb, ec2SendImpl, lsSendImpl, emitSyncAllFn, checkPortFn, syncNodeConfigFn }, fn) {
  const awsPath = require.resolve('../src/services/aws');
  const dbPath = require.resolve('../src/services/database');
  const ec2SdkPath = require.resolve('@aws-sdk/client-ec2');
  const lsSdkPath = require.resolve('@aws-sdk/client-lightsail');
  const eventsPath = require.resolve('../src/services/configEvents');
  const healthPath = require.resolve('../src/services/health');
  const deployPath = require.resolve('../src/services/deploy');
  const loggerPath = require.resolve('../src/services/logger');

  const prev = {
    aws: require.cache[awsPath],
    db: require.cache[dbPath],
    ec2Sdk: require.cache[ec2SdkPath],
    lsSdk: require.cache[lsSdkPath],
    events: require.cache[eventsPath],
    health: require.cache[healthPath],
    deploy: require.cache[deployPath],
    logger: require.cache[loggerPath],
  };

  const realEc2 = require('@aws-sdk/client-ec2');
  const realLs = require('@aws-sdk/client-lightsail');

  class MockEC2Client {
    send(cmd) { return ec2SendImpl(cmd); }
  }
  class MockLightsailClient {
    send(cmd) { return lsSendImpl(cmd); }
  }

  delete require.cache[awsPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
  require.cache[ec2SdkPath] = {
    id: ec2SdkPath, filename: ec2SdkPath, loaded: true,
    exports: { ...realEc2, EC2Client: MockEC2Client },
  };
  require.cache[lsSdkPath] = {
    id: lsSdkPath, filename: lsSdkPath, loaded: true,
    exports: { ...realLs, LightsailClient: MockLightsailClient },
  };
  require.cache[eventsPath] = {
    id: eventsPath, filename: eventsPath, loaded: true,
    exports: { emitSyncAll: emitSyncAllFn || (() => {}) },
  };
  require.cache[healthPath] = {
    id: healthPath, filename: healthPath, loaded: true,
    exports: { checkPort: checkPortFn || (async () => false) },
  };
  require.cache[deployPath] = {
    id: deployPath, filename: deployPath, loaded: true,
    exports: { syncNodeConfig: syncNodeConfigFn || (async () => false) },
  };
  require.cache[loggerPath] = {
    id: loggerPath, filename: loggerPath, loaded: true,
    exports: { info() {}, warn() {}, error() {}, debug() {} },
  };

  try {
    const awsSvc = require('../src/services/aws');
    await fn(awsSvc);
  } finally {
    delete require.cache[awsPath];
    for (const [k, p] of [
      ['aws', awsPath], ['db', dbPath], ['ec2Sdk', ec2SdkPath], ['lsSdk', lsSdkPath],
      ['events', eventsPath], ['health', healthPath], ['deploy', deployPath], ['logger', loggerPath],
    ]) {
      if (prev[k]) require.cache[p] = prev[k];
      else delete require.cache[p];
    }
  }
}

test('swapEC2Ip allocates new EIP before releasing old EIP and rolls back on associate failure', async () => {
  const mockDb = {
    getAwsAccountById: () => ({ id: 1, enabled: 1, access_key: 'ak', secret_key: 'sk', default_region: 'us-east-1' }),
  };

  // Case 1: Allocate fails (non-quota) -> old EIP is never touched
  {
    const ops = [];
    await withMockedAwsService({
      mockDb,
      ec2SendImpl: async (cmd) => {
        const name = cmd.constructor.name;
        ops.push(name);
        if (name === 'DescribeInstancesCommand') {
          return { Reservations: [{ Instances: [{ InstanceId: 'i-1', Placement: { AvailabilityZone: 'us-east-1a' }, PublicIpAddress: '1.1.1.1', NetworkInterfaces: [{ NetworkInterfaceId: 'eni-1' }] }] }] };
        }
        if (name === 'DescribeAddressesCommand') {
          return { Addresses: [{ AllocationId: 'eipalloc-old', AssociationId: 'eipassoc-old', PublicIp: '1.1.1.1' }] };
        }
        if (name === 'AllocateAddressCommand') {
          throw new Error('network timeout');
        }
        return {};
      },
    }, async (awsSvc) => {
      await assert.rejects(() => awsSvc.swapEC2Ip('i-1', 'us-east-1', 1), /network timeout/);
      assert.equal(ops.includes('DisassociateAddressCommand'), false);
      assert.equal(ops.includes('ReleaseAddressCommand'), false);
    });
  }

  // Case 2: Associate fails -> re-associates old EIP and releases newly allocated EIP
  {
    const assocCalls = [];
    const releasedIds = [];
    await withMockedAwsService({
      mockDb,
      ec2SendImpl: async (cmd) => {
        const name = cmd.constructor.name;
        if (name === 'DescribeInstancesCommand') {
          return { Reservations: [{ Instances: [{ InstanceId: 'i-1', Placement: { AvailabilityZone: 'us-east-1a' }, PublicIpAddress: '1.1.1.1', NetworkInterfaces: [{ NetworkInterfaceId: 'eni-1' }] }] }] };
        }
        if (name === 'DescribeAddressesCommand') {
          return { Addresses: [{ AllocationId: 'eipalloc-old', AssociationId: 'eipassoc-old', PublicIp: '1.1.1.1' }] };
        }
        if (name === 'AllocateAddressCommand') {
          return { AllocationId: 'eipalloc-new', PublicIp: '2.2.2.2' };
        }
        if (name === 'AssociateAddressCommand') {
          assocCalls.push(cmd.input.AllocationId);
          if (cmd.input.AllocationId === 'eipalloc-new') throw new Error('associate rejected');
          return {};
        }
        if (name === 'ReleaseAddressCommand') {
          releasedIds.push(cmd.input.AllocationId);
          return {};
        }
        return {};
      },
    }, async (awsSvc) => {
      await assert.rejects(() => awsSvc.swapEC2Ip('i-1', 'us-east-1', 1), /associate rejected/);
      assert.deepEqual(assocCalls, ['eipalloc-new', 'eipalloc-old']);
      assert.deepEqual(releasedIds, ['eipalloc-new']);
    });
  }

  // Case 3: Success -> allocates new, disassociates old, associates new, THEN releases old
  {
    const seq = [];
    await withMockedAwsService({
      mockDb,
      ec2SendImpl: async (cmd) => {
        const name = cmd.constructor.name;
        seq.push(name + (cmd.input?.AllocationId ? ':' + cmd.input.AllocationId : ''));
        if (name === 'DescribeInstancesCommand') {
          return { Reservations: [{ Instances: [{ InstanceId: 'i-1', Placement: { AvailabilityZone: 'us-east-1a' }, PublicIpAddress: '1.1.1.1', NetworkInterfaces: [{ NetworkInterfaceId: 'eni-1' }] }] }] };
        }
        if (name === 'DescribeAddressesCommand') {
          return { Addresses: [{ AllocationId: 'eipalloc-old', AssociationId: 'eipassoc-old', PublicIp: '1.1.1.1' }] };
        }
        if (name === 'AllocateAddressCommand') {
          return { AllocationId: 'eipalloc-new', PublicIp: '2.2.2.2' };
        }
        return {};
      },
    }, async (awsSvc) => {
      const res = await awsSvc.swapEC2Ip('i-1', 'us-east-1', 1);
      assert.deepEqual(res, { oldIp: '1.1.1.1', newIp: '2.2.2.2', allocationId: 'eipalloc-new' });
      assert.deepEqual(seq, [
        'DescribeInstancesCommand',
        'DescribeAddressesCommand',
        'AllocateAddressCommand',
        'DisassociateAddressCommand',
        'AssociateAddressCommand:eipalloc-new',
        'ReleaseAddressCommand:eipalloc-old',
      ]);
    });
  }
});

test('swapLightsailIp allocates new static IP before detaching old static IP', async () => {
  const ops = [];
  const mockDb = {
    getAwsAccountById: () => ({ id: 1, enabled: 1, access_key: 'ak', secret_key: 'sk', default_region: 'ap-northeast-1' }),
  };

  await withMockedAwsService({
    mockDb,
    lsSendImpl: async (cmd) => {
      const name = cmd.constructor.name;
      ops.push(name);
      if (name === 'GetStaticIpsCommand') {
        return { staticIps: [{ name: 'old-ip', ipAddress: '3.3.3.3', attachedTo: 'ls-1' }] };
      }
      if (name === 'AllocateStaticIpCommand') {
        throw new Error('transient error');
      }
      return {};
    },
  }, async (awsSvc) => {
    await assert.rejects(() => awsSvc.swapLightsailIp('ls-1', 'ap-northeast-1', 1), /transient error/);
    assert.equal(ops.includes('DetachStaticIpCommand'), false);
    assert.equal(ops.includes('ReleaseStaticIpCommand'), false);
  });
});

test('swapNodeIp updates peers matched via ssh_host and triggers emitSyncAll', async () => {
  const updates = [];
  let syncAllCalls = 0;
  const nodes = [
    { id: 1, name: 'Main-VLESS', host: '1.1.1.1', ssh_host: '10.10.10.10', protocol: 'vless', ip_version: 4, is_manual: 0 },
    { id: 2, name: 'Peer-SS-V6', host: '2001:db8::1', ssh_host: '10.10.10.10', protocol: 'ss', ip_version: 6, is_manual: 0 },
    { id: 3, name: 'Peer-Hy2', host: '10.10.10.10', ssh_host: '10.10.10.10', protocol: 'hy2', ip_version: 4, is_manual: 0 },
  ];

  const mockDb = {
    getAwsAccountById: () => ({ id: 1, enabled: 1, access_key: 'ak', secret_key: 'sk', default_region: 'us-east-1' }),
    getAllNodes: () => nodes.map(n => ({ ...n })),
    getNodeById: (id) => ({ ...nodes.find(n => n.id === id) }),
    updateNode: (id, patch) => {
      updates.push({ id, patch });
      const idx = nodes.findIndex(n => n.id === id);
      if (idx >= 0) nodes[idx] = { ...nodes[idx], ...patch };
    },
    addAuditLog: () => {},
  };

  await withMockedAwsService({
    mockDb,
    ec2SendImpl: async (cmd) => {
      const name = cmd.constructor.name;
      if (name === 'DescribeInstancesCommand') {
        return { Reservations: [{ Instances: [{ InstanceId: 'i-1', Placement: { AvailabilityZone: 'us-east-1a' }, PublicIpAddress: '1.1.1.1', NetworkInterfaces: [{ NetworkInterfaceId: 'eni-1' }] }] }] };
      }
      if (name === 'DescribeAddressesCommand') return { Addresses: [] };
      if (name === 'AllocateAddressCommand') return { AllocationId: 'eipalloc-2', PublicIp: '2.2.2.2' };
      return {};
    },
    emitSyncAllFn: () => { syncAllCalls++; },
    checkPortFn: async () => true,
    syncNodeConfigFn: async () => true,
  }, async (awsSvc) => {
    const res = await awsSvc.swapNodeIp({ ...nodes[0] }, 'i-1', 'ec2', 'us-east-1', 1);
    assert.equal(res.success, true);
    assert.equal(res.newIp, '2.2.2.2');
    assert.ok(syncAllCalls >= 1);
    assert.ok(updates.some(u => u.id === 2 && u.patch.ssh_host === '2.2.2.2' && !('host' in u.patch)));
    assert.ok(updates.some(u => u.id === 3 && u.patch.ssh_host === '2.2.2.2' && u.patch.host === '2.2.2.2'));
  });
});

test('adminAws routes preserve SOCKS5 auth on edit and match multi-account/region Lightsail names', async (t) => {
  const routePath = require.resolve('../src/routes/admin/adminAws');
  const dbPath = require.resolve('../src/services/database');
  const awsPath = require.resolve('../src/services/aws');
  const deployPath = require.resolve('../src/services/deploy');
  const notifyPath = require.resolve('../src/services/notify');
  const loggerPath = require.resolve('../src/services/logger');

  const prev = {
    route: require.cache[routePath],
    db: require.cache[dbPath],
    aws: require.cache[awsPath],
    deploy: require.cache[deployPath],
    notify: require.cache[notifyPath],
    logger: require.cache[loggerPath],
  };

  const accounts = new Map([
    [1, { id: 1, name: 'acc1', access_key: 'AKIA11112222', secret_key: 'sec', default_region: 'us-east-1', socks5_host: '127.0.0.1', socks5_port: 1080, socks5_user: 'u1', socks5_pass: 'p1', enabled: 1 }],
  ]);
  const nodes = [
    { id: 10, name: 'JP-LS', host: '4.4.4.4', is_manual: 0, aws_instance_id: 'Ubuntu-1', aws_type: 'lightsail', aws_region: 'ap-northeast-1', aws_account_id: 1 },
    { id: 11, name: 'SG-LS', host: '5.5.5.5', is_manual: 0, aws_instance_id: 'Ubuntu-1', aws_type: 'lightsail', aws_region: 'ap-southeast-1', aws_account_id: 2 },
  ];
  const swappedTargets = [];

  const mockDb = {
    getAwsAccounts: () => Array.from(accounts.values()),
    getAwsAccountById: (id) => accounts.get(id) || null,
    updateAwsAccount: (id, patch) => accounts.set(id, { ...accounts.get(id), ...patch }),
    getAllNodes: () => nodes.map(n => ({ ...n })),
    updateNode: () => {},
    addAuditLog: () => {},
  };
  const mockAws = {
    ALL_AWS_REGIONS: ['ap-northeast-1', 'ap-southeast-1'],
    AWS_REGION_META: {},
    formatAwsError: (e, f) => e?.message || f,
    swapNodeIp: async (node, instId, type, region, accId) => {
      swappedTargets.push({ nodeId: node.id, instId, region, accId });
      return { success: true, oldIp: node.host, newIp: '9.9.9.9' };
    },
    listAllInstances: async () => [
      {
        accountId: 1,
        accountName: 'acc1',
        instances: [
          { instanceId: 'Ubuntu-1', instanceType: 'lightsail', region: 'ap-northeast-1', accountId: 1, publicIp: '4.4.4.4', state: 'running' },
          { instanceId: 'Ubuntu-1', instanceType: 'lightsail', region: 'ap-southeast-1', accountId: 2, publicIp: '5.5.5.5', state: 'running' },
        ],
      },
    ],
  };

  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
  require.cache[awsPath] = { id: awsPath, filename: awsPath, loaded: true, exports: mockAws };
  require.cache[deployPath] = { id: deployPath, filename: deployPath, loaded: true, exports: {} };
  require.cache[notifyPath] = { id: notifyPath, filename: notifyPath, loaded: true, exports: { notify: { ops: async () => {} } } };
  require.cache[loggerPath] = { id: loggerPath, filename: loggerPath, loaded: true, exports: { info() {}, warn() {}, error() {}, debug() {} } };

  t.after(() => {
    delete require.cache[routePath];
    for (const [k, p] of [
      ['route', routePath], ['db', dbPath], ['aws', awsPath],
      ['deploy', deployPath], ['notify', notifyPath], ['logger', loggerPath],
    ]) {
      if (prev[k]) require.cache[p] = prev[k];
      else delete require.cache[p];
    }
  });

  const router = require('../src/routes/admin/adminAws');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 1 }; next(); });
  app.use('/admin/api', router);
  const { server, baseUrl } = await startServer(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // 1. Edit account without re-entering user:pass@ keeps socks5_user & socks5_pass
  const putResp = await fetch(`${baseUrl}/admin/api/aws/config/1`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'acc1-renamed', socks5Url: 'socks5://127.0.0.1:1080', enabled: false }),
  });
  assert.equal(putResp.status, 200);
  assert.equal(accounts.get(1).name, 'acc1-renamed');
  assert.equal(accounts.get(1).socks5_user, 'u1');
  assert.equal(accounts.get(1).socks5_pass, 'p1');
  assert.equal(accounts.get(1).enabled, 0);

  // 2. GET /aws/config exposes hasSocksAuth
  const cfgResp = await fetch(`${baseUrl}/admin/api/aws/config`);
  const cfgBody = await cfgResp.json();
  assert.equal(cfgBody.accounts[0].hasSocksAuth, true);
  assert.equal(cfgBody.accounts[0].enabled, false);

  // 3. swap-ip matches node #11 (ap-southeast-1, acc 2) instead of node #10 (ap-northeast-1, acc 1)
  const swapResp = await fetch(`${baseUrl}/admin/api/aws/swap-ip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instanceId: 'Ubuntu-1', type: 'lightsail', region: 'ap-southeast-1', accountId: 2 }),
  });
  assert.equal(swapResp.status, 200);
  assert.deepEqual(swappedTargets, [{ nodeId: 11, instId: 'Ubuntu-1', region: 'ap-southeast-1', accId: 2 }]);

  // 4. GET /aws/bindings returns bindable nodes
  const bindResp = await fetch(`${baseUrl}/admin/api/aws/bindings`);
  const bindBody = await bindResp.json();
  assert.equal(bindBody.ok, true);
  assert.equal(bindBody.nodes.length, 2);
});
