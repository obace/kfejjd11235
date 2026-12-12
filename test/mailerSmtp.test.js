process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const nodemailer = require('nodemailer');

const db = require('../src/services/database');
const { encrypt } = require('../src/utils/crypto');

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function makeFakeMailerDb(initialSettings = {}) {
  const store = { ...initialSettings };
  return {
    store,
    getSetting: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : ''),
    setSetting: (key, val) => { store[key] = String(val); },
    addAuditLog: () => {},
  };
}

async function withMockedModule(targetPath, mocks, fn) {
  const resolvedTarget = require.resolve(targetPath);
  const prevTarget = require.cache[resolvedTarget];
  const prevMocks = new Map();

  delete require.cache[resolvedTarget];
  for (const [depPath, exp] of Object.entries(mocks)) {
    const resolvedDep = require.resolve(depPath);
    prevMocks.set(resolvedDep, require.cache[resolvedDep]);
    require.cache[resolvedDep] = { id: resolvedDep, filename: resolvedDep, loaded: true, exports: exp };
  }

  try {
    const mod = require(resolvedTarget);
    return await fn(mod);
  } finally {
    delete require.cache[resolvedTarget];
    if (prevTarget) require.cache[resolvedTarget] = prevTarget;
    else delete require.cache[resolvedTarget];
    for (const [resolvedDep, prev] of prevMocks.entries()) {
      if (prev) require.cache[resolvedDep] = prev;
      else delete require.cache[resolvedDep];
    }
  }
}

test('mailer builds RFC from object, invalidates cache on fromEmail change, and drops auto-submitted headers', async (t) => {
  const fakeDb = makeFakeMailerDb({
    smtp_enabled: 'true',
    smtp_host: 'mail.example.com',
    smtp_port: '465',
    smtp_secure: 'true',
    smtp_user: 'user@mail.example.com',
    smtp_pass: encrypt('secret-pass'),
    smtp_from_name: '',
    smtp_from_email: 'sender1@mail.example.com',
  });

  const sentPayloads = [];
  const createdConfigs = [];
  let closedCount = 0;

  const fakeNodemailer = {
    createTransport: (opts) => {
      createdConfigs.push(opts);
      return {
        sendMail: async (payload) => {
          sentPayloads.push(payload);
          return { messageId: payload.messageId };
        },
        verify: async () => true,
        close: () => { closedCount += 1; },
      };
    },
  };

  await withMockedModule(
    '../src/services/mailer',
    {
      '../src/services/database': fakeDb,
      nodemailer: fakeNodemailer,
    },
    async (mailer) => {
      const cfg = mailer.getConfig();
      assert.equal(cfg.fromName, 'CD.SD 安全中心');
      assert.deepEqual(mailer.resolveFromObject(cfg), {
        name: 'CD.SD 安全中心',
        address: 'sender1@mail.example.com',
      });

      const key1 = mailer.buildCacheKey(cfg);
      const key2 = mailer.buildCacheKey({ ...cfg, fromEmail: 'sender2@mail.example.com' });
      assert.notEqual(key1, key2);

      await mailer.sendMail({
        to: 'recipient@example.org',
        subject: '账号通知',
        text: '第一行通知内容\n\n第二段说明',
      });

      assert.equal(createdConfigs.length, 1);
      assert.equal(createdConfigs[0].name, 'mail.example.com');
      assert.equal(sentPayloads.length, 1);
      assert.deepEqual(sentPayloads[0].from, {
        name: 'CD.SD 安全中心',
        address: 'sender1@mail.example.com',
      });
      assert.equal(sentPayloads[0].replyTo, 'sender1@mail.example.com');
      assert.match(sentPayloads[0].messageId, /^<[0-9a-f-]+@mail\.example\.com>$/i);
      assert.equal(sentPayloads[0].headers['Auto-Submitted'], undefined);
      assert.equal(sentPayloads[0].headers['X-Auto-Response-Suppress'], undefined);
      assert.match(sentPayloads[0].html, /第一行通知内容/);
      assert.match(sentPayloads[0].html, /第二段说明/);

      // Changing only fromEmail must recreate transporter and close previous one
      fakeDb.store.smtp_from_email = 'sender2@sub.example.com';
      await mailer.sendMail({
        to: 'recipient@example.org',
        subject: '二次通知',
        text: '测试缓存刷新',
      });

      assert.equal(createdConfigs.length, 2);
      assert.equal(closedCount, 1);
      assert.equal(createdConfigs[1].name, 'sub.example.com');

      await assert.rejects(
        () => mailer.sendMail({ to: 'bad-email', subject: 'x', text: 'y' }),
        /收件邮箱格式不合法/
      );
    }
  );
});

test('POST /smtp/config validates port, email, SSL mismatch and initial password', async () => {
  const fakeDb = makeFakeMailerDb({ smtp_pass: '' });
  await withMockedModule(
    '../src/routes/admin/adminSettings',
    {
      '../src/services/database': fakeDb,
      '../src/services/mailer': {
        DEFAULT_FROM_NAME: 'CD.SD 安全中心',
        escapeHtml: (s) => String(s),
        getConfig: () => ({}),
        sendMail: async () => ({ ok: true }),
      },
    },
    async (router) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.user = { id: 1 };
        req.clientIp = '127.0.0.1';
        next();
      });
      app.use('/admin/api', router);

      const { server, baseUrl } = await startServer(app);
      try {
        const postConfig = (body) => fetch(`${baseUrl}/admin/api/smtp/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

        // port=0 must fail instead of falling back to 587
        let res = await postConfig({
          enabled: true,
          host: 'smtp.example.com',
          port: 0,
          secure: false,
          user: 'u@example.com',
          pass: 'secret',
          fromEmail: 'u@example.com',
        });
        assert.equal(res.status, 400);

        // invalid fromEmail must fail
        res = await postConfig({
          enabled: true,
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          user: 'u@example.com',
          pass: 'secret',
          fromEmail: 'not-an-email',
        });
        assert.equal(res.status, 400);

        // port 465 without secure must fail
        res = await postConfig({
          enabled: true,
          host: 'smtp.example.com',
          port: 465,
          secure: false,
          user: 'u@example.com',
          pass: 'secret',
          fromEmail: 'u@example.com',
        });
        assert.equal(res.status, 400);

        // port 587 with secure must fail
        res = await postConfig({
          enabled: true,
          host: 'smtp.example.com',
          port: 587,
          secure: true,
          user: 'u@example.com',
          pass: 'secret',
          fromEmail: 'u@example.com',
        });
        assert.equal(res.status, 400);

        // missing password with no saved password must fail
        res = await postConfig({
          enabled: true,
          host: 'smtp.example.com',
          port: 465,
          secure: true,
          user: 'u@example.com',
          pass: '',
          fromEmail: 'u@example.com',
        });
        assert.equal(res.status, 400);

        // valid config succeeds and uses neutral default fromName
        res = await postConfig({
          enabled: true,
          host: 'smtp.example.com',
          port: 465,
          secure: true,
          user: 'u@example.com',
          pass: 'secret',
          fromName: '',
          fromEmail: 'u@example.com',
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.ok, true);
        assert.equal(fakeDb.store.smtp_from_name, 'CD.SD 安全中心');
        assert.equal(fakeDb.store.smtp_port, '465');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  );
});

test('POST /smtp/test validates email and sends clean HTML + text without duplicate verifyConnection', async () => {
  const fakeDb = makeFakeMailerDb({});
  const sendCalls = [];
  const fakeMailer = {
    DEFAULT_FROM_NAME: 'CD.SD 安全中心',
    escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    getConfig: () => ({
      enabled: true,
      host: 'us1.workspace.org',
      port: 465,
      secure: true,
      user: 'oba@mail.cd.sd',
      pass: 'configured',
      fromName: 'CD.SD 安全中心',
      fromEmail: 'oba@mail.cd.sd',
    }),
    verifyConnection: async () => {
      throw new Error('verifyConnection should not be called separately during /smtp/test');
    },
    sendMail: async (mail) => {
      sendCalls.push(mail);
      return { messageId: '<test@mail.cd.sd>' };
    },
  };

  await withMockedModule(
    '../src/routes/admin/adminSettings',
    {
      '../src/services/database': fakeDb,
      '../src/services/mailer': fakeMailer,
    },
    async (router) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.user = { id: 1 };
        req.clientIp = '127.0.0.1';
        next();
      });
      app.use('/admin/api', router);

      const { server, baseUrl } = await startServer(app);
      try {
        let res = await fetch(`${baseUrl}/admin/api/smtp/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: 'invalid-address' }),
        });
        assert.equal(res.status, 400);

        res = await fetch(`${baseUrl}/admin/api/smtp/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: 'user@gmail.com' }),
        });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.ok, true);
        assert.equal(sendCalls.length, 1);
        assert.equal(sendCalls[0].subject, '发信服务连通性确认通知');
        assert.match(sendCalls[0].text, /CD\.SD 安全中心 <oba@mail\.cd\.sd>/);
        assert.match(sendCalls[0].html, /us1\.workspace\.org:465/);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  );
});

test('POST /auth/forgot-send-code surfaces specific SMTP error message', async (t) => {
  const mailer = require('../src/services/mailer');
  const authRoutePath = require.resolve('../src/routes/auth');

  t.mock.method(db, 'getUserByEmail', () => ({ id: 42, email: 'member@example.com' }));
  t.mock.method(mailer, 'sendMail', async () => {
    const err = new Error('535 Authentication failed');
    err.code = 'EAUTH';
    err.responseCode = 535;
    throw err;
  });

  delete require.cache[authRoutePath];
  const authRouter = require('../src/routes/auth');

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { csrfToken: 'test-csrf-token' };
    next();
  });
  app.use('/auth', authRouter);

  const { server, baseUrl } = await startServer(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await fetch(`${baseUrl}/auth/forgot-send-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': 'test-csrf-token',
    },
    body: JSON.stringify({ email: 'member@example.com' }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.equal(data.error, '邮件服务认证失败，请检查后台 SMTP 用户名或密码');
});
