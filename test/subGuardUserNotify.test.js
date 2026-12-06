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

test('notify.userSubGuardAlert formats Version 1 message without privacy fields and deduplicates within 24h', async (t) => {
  const notifyPath = require.resolve('../src/services/notify');
  const dbPath = require.resolve('../src/services/database');
  const prevNotify = require.cache[notifyPath];
  const prevDb = require.cache[dbPath];
  const prevFetch = global.fetch;

  const settings = new Map([
    ['tg_bot_token', 'bot-test-token'],
    ['guard_mode', 'enforce'],
    ['guard_token_window_ms', '60000'],
    ['guard_token_max_req', '2'],
    ['guard_token_ban_ms', '1800000'],
    ['guard_auto_reset_ua_24h_limit', '3'],
    ['guard_notify_user_tg', 'true'],
  ]);
  const auditCalls = [];
  const fetchCalls = [];

  delete require.cache[notifyPath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      getSetting: (k) => settings.get(k),
      addAuditLog: (...args) => auditCalls.push(args),
    },
  };
  global.fetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      async json() { return { ok: true }; },
    };
  };

  t.after(() => {
    global.fetch = prevFetch;
    delete require.cache[notifyPath];
    if (prevNotify) require.cache[notifyPath] = prevNotify;
    if (prevDb) require.cache[dbPath] = prevDb;
    else delete require.cache[dbPath];
  });

  const { notify, _test } = require('../src/services/notify');
  _test._subGuardNotifyCache.clear();

  const user = { id: 88, username: 'secret_alice_name', telegram_id: '99887766', is_blocked: 0 };
  const t0 = 1_700_000_000_000;

  const first = await notify.userSubGuardAlert(user, 'token_rate_limited', { now: t0 });
  assert.equal(first, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].body.chat_id, '99887766');
  assert.equal(fetchCalls[0].body.parse_mode, 'HTML');

  const sentText = fetchCalls[0].body.text;
  assert.match(sentText, /订阅安全风控提醒/);
  assert.match(sentText, /每分钟最多拉取 2 次（超限临时封 30 分钟）/);
  assert.match(sentText, /24h 内出现第 4 个客户端自动重置订阅和 UUID/);
  assert.match(sentText, /<blockquote>/);
  assert.match(sentText, /<b>为避免打扰，24 小时内订阅风控只通知一次。<\/b>/);
  assert.doesNotMatch(sentText, /secret_alice_name/);

  // 1 hour later, even a different risk control event for the same user is deduplicated
  const second = await notify.userSubGuardAlert(user, 'token_auto_reset_ua', { now: t0 + 3600 * 1000 });
  assert.equal(second, false);
  assert.equal(fetchCalls.length, 1);

  // > 24h later, notification is allowed again with auto-reset reason
  const third = await notify.userSubGuardAlert(user, 'token_auto_reset_ua', { now: t0 + 24 * 3600 * 1000 + 1000 });
  assert.equal(third, true);
  assert.equal(fetchCalls.length, 2);
  assert.match(fetchCalls[1].body.text, /24 小时内使用客户端数量超出上限/);

  // Disabled toggle stops notification
  settings.set('guard_notify_user_tg', 'false');
  const fourth = await notify.userSubGuardAlert(user, 'token_abuse_detected', { now: t0 + 49 * 3600 * 1000 });
  assert.equal(fourth, false);
  assert.equal(fetchCalls.length, 2);
  assert.equal(auditCalls.length, 2);
});

test('subscription route does not notify on 403 unknown_ua, but notifies on 429 and 24h auto-reset', async (t) => {
  const routePath = require.resolve('../src/routes/subscription');
  const dbPath = require.resolve('../src/services/database');
  const notifyPath = require.resolve('../src/services/notify');
  const eventsPath = require.resolve('../src/services/configEvents');
  const rateLimitPath = require.resolve('../src/middleware/rateLimit');

  const prev = {
    route: require.cache[routePath],
    db: require.cache[dbPath],
    notify: require.cache[notifyPath],
    events: require.cache[eventsPath],
    rateLimit: require.cache[rateLimitPath],
  };

  const guardNotifyCalls = [];
  const sampleUser = {
    id: 42,
    username: 'bob',
    telegram_id: '123456',
    sub_token: 'valid-token-42',
    is_blocked: 0,
    is_frozen: 0,
    traffic_limit: -1,
    trust_level: 0,
  };

  let uaCount = 1;
  const mockDb = {
    getSetting: (k) => {
      if (k === 'guard_mode') return 'enforce';
      if (k === 'guard_token_window_ms') return '60000';
      if (k === 'guard_token_max_req') return '1';
      if (k === 'guard_token_ban_ms') return '900000';
      if (k === 'guard_auto_reset_ua_24h_limit') return '2';
      return null;
    },
    getUserBySubToken: (tok) => (tok === 'valid-token-42' ? { ...sampleUser } : null),
    logSubAccess: () => {},
    logSubAccessEvent: () => {},
    countDistinctSubAccessUas: () => uaCount,
    resetSubToken: () => 'new-token-42',
    rotateUserAllNodeUuids: () => 2,
    clearSubAccessWindow: () => {},
    addAuditLog: () => {},
    getSubAccessIPs: () => [],
    getAllNodes: () => [],
    getUserAllNodeUuids: () => [],
    getUserTraffic: () => ({ total_up: 0, total_down: 0, free_bytes: 0 }),
    getSubSigConfig: () => ({ mode: 'off' }),
  };

  delete require.cache[routePath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
  require.cache[notifyPath] = {
    id: notifyPath,
    filename: notifyPath,
    loaded: true,
    exports: {
      notify: {
        ops() {},
        abuse() {},
        userSubGuardAlert: (u, reason) => {
          guardNotifyCalls.push({ userId: u?.id, reason });
          return Promise.resolve(true);
        },
      },
    },
  };
  require.cache[eventsPath] = { id: eventsPath, filename: eventsPath, loaded: true, exports: { emitSyncAll() {} } };
  require.cache[rateLimitPath] = {
    id: rateLimitPath,
    filename: rateLimitPath,
    loaded: true,
    exports: { subLimiter: (_req, _res, next) => next() },
  };

  t.after(() => {
    delete require.cache[routePath];
    if (prev.route) require.cache[routePath] = prev.route;
    if (prev.db) require.cache[dbPath] = prev.db; else delete require.cache[dbPath];
    if (prev.notify) require.cache[notifyPath] = prev.notify; else delete require.cache[notifyPath];
    if (prev.events) require.cache[eventsPath] = prev.events; else delete require.cache[eventsPath];
    if (prev.rateLimit) require.cache[rateLimitPath] = prev.rateLimit; else delete require.cache[rateLimitPath];
  });

  const subRouter = require('../src/routes/subscription');
  const app = express();
  app.use('/', subRouter);
  const { server, baseUrl } = await startServer(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // 1. 403 unknown_ua must NOT send TG notification
  const res403 = await fetch(`${baseUrl}/sub/valid-token-42`, {
    headers: { 'User-Agent': 'Mozilla/5.0 Chrome/120' },
  });
  assert.equal(res403.status, 403);
  assert.equal(guardNotifyCalls.length, 0);

  // 2. First allowed proxy request passes (200), second within window hits 429 and sends notification
  const resOk = await fetch(`${baseUrl}/sub/valid-token-42`, {
    headers: { 'User-Agent': 'ClashMeta/1.0' },
  });
  assert.equal(resOk.status, 200);
  const res429 = await fetch(`${baseUrl}/sub/valid-token-42`, {
    headers: { 'User-Agent': 'ClashMeta/1.0' },
  });
  assert.equal(res429.status, 429);
  assert.deepEqual(guardNotifyCalls, [{ userId: 42, reason: 'token_rate_limited' }]);

  // 3. Auto-reset UA overflow triggers token_auto_reset_ua notification
  uaCount = 3;
  const resetResult = subRouter._test.enforceUaAutoReset(sampleUser, 'v2rayN/6.0', '1.2.3.4');
  assert.equal(resetResult.reason, 'token_auto_reset_ua');
  assert.deepEqual(guardNotifyCalls[1], { userId: 42, reason: 'token_auto_reset_ua' });
});
