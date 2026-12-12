const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const db = require('../services/database');
const logger = require('../services/logger');
const { emitSyncAll } = require('../services/configEvents');
const { requireAuth } = require('../middleware/auth');
const { csrfProtection } = require('../middleware/csrf');
const { getClientIp, parseIpAllowlist, isIpAllowed } = require('../utils/clientIp');
const { safeTokenEqual } = require('../utils/securityTokens');
const { toPosInt, isValidEmail } = require('../utils/validators');
const { hashPassword, verifyPassword } = require('../utils/password');
const { sendMail } = require('../services/mailer');

const router = express.Router();
const usedTempLoginTokens = new Map();

const NODELOC_OIDC = {
  authUrl: 'https://www.nodeloc.com/oauth-provider/authorize',
  tokenUrl: 'https://www.nodeloc.com/oauth-provider/token',
  userinfoUrl: 'https://www.nodeloc.com/oauth-provider/userinfo',
  scope: 'openid profile email',
};

// 邮箱验证码存储: email -> { code, expiresAt, attempts }
const emailCodes = new Map();
// 独立发送冷却记录，防止验证码因输错 5 次被删除后绕过 60 秒冷却
const emailSendCooldowns = new Map();
const CODE_TTL = 10 * 60 * 1000; // 10 分钟
const CODE_COOLDOWN = 60 * 1000;  // 60 秒发送间隔
const GMAIL_ALIAS_ERR = 'Gmail 地址不支持包含点号(.)或加号(+)等别名字符，请使用无符号纯净前缀注册';

// 全局每小时发送量限制，防止被滥用导致 SMTP 封号
const GLOBAL_HOURLY_LIMIT = 200;
let globalSendCount = 0;
let globalSendWindowStart = Date.now();

function checkGlobalSendLimit() {
  const now = Date.now();
  if (now - globalSendWindowStart > 60 * 60 * 1000) {
    globalSendCount = 0;
    globalSendWindowStart = now;
  }
  if (globalSendCount >= GLOBAL_HOURLY_LIMIT) return false;
  globalSendCount++;
  return true;
}

// 同一收件人每小时最多 10 封
const recipientSendTimes = new Map(); // email -> [timestamps]
const RECIPIENT_HOURLY_LIMIT = 10;

function checkRecipientLimit(email) {
  const now = Date.now();
  const times = (recipientSendTimes.get(email) || []).filter(t => now - t < 60 * 60 * 1000);
  if (times.length >= RECIPIENT_HOURLY_LIMIT) return false;
  times.push(now);
  recipientSendTimes.set(email, times);
  return true;
}

function cleanupExpiredCodes() {
  const now = Date.now();
  for (const [k, v] of emailCodes) {
    if (now > v.expiresAt) emailCodes.delete(k);
  }
  for (const [k, sentAt] of emailSendCooldowns) {
    if (now - sentAt >= CODE_COOLDOWN) emailSendCooldowns.delete(k);
  }
  for (const [k, times] of recipientSendTimes) {
    const valid = times.filter(t => now - t < 60 * 60 * 1000);
    if (valid.length === 0) recipientSendTimes.delete(k);
    else recipientSendTimes.set(k, valid);
  }
  // forgotCodes 在文件后面定义，setInterval 回调执行时已初始化
  try { for (const [k, v] of forgotCodes) { if (now > v.expiresAt) forgotCodes.delete(k); } } catch (_) {}
}
setInterval(cleanupExpiredCodes, 5 * 60 * 1000).unref();

// Gmail 别名标准化：去掉点号和加号后缀，防止同一邮箱多次注册
function normalizeGmail(email) {
  const [local, domain] = email.split('@');
  if (!domain || !['gmail.com', 'googlemail.com'].includes(domain)) return email;
  return local.replace(/\./g, '').replace(/\+.*$/, '') + '@gmail.com';
}

function isGmailDotAbuse(email) {
  const [local, domain] = email.split('@');
  if (!domain || !['gmail.com', 'googlemail.com'].includes(domain)) return false;
  return /[.+]/.test(local);
}

function isEmailRegistered(email) {
  if (db.getUserByEmail(email)) return true;
  const norm = normalizeGmail(email);
  if (norm !== email && db.getUserByEmail(norm)) return true;
  // 检查已注册邮箱标准化后是否与当前一致
  const allUsers = db.getAllUsers();
  return allUsers.some(u => u.email && normalizeGmail(u.email.toLowerCase()) === norm);
}

function isInviteRegistrationEnabled() {
  return db.getSetting('invite_registration_enabled') !== 'false';
}

function getUsedTokenTtlMs() {
  return toPosInt(process.env.TEMP_LOGIN_USED_TOKEN_TTL_MS, 24 * 60 * 60 * 1000, 1000, 30 * 24 * 60 * 60 * 1000);
}

function getUsedTokenMaxEntries() {
  return toPosInt(process.env.TEMP_LOGIN_USED_TOKEN_MAX_ENTRIES, 10000, 1, 200000);
}

if (process.env.TEMP_LOGIN_ENABLED === 'true') {
  logger.warn('TEMP_LOGIN_ENABLED=true，请确保仅用于应急且已配置严格访问限制');
}

// 登录页
router.get('/login', (req, res) => {
  res.render('login', {
    error: req.query.error || '',
    message: req.query.message || '',
    registrationOpen: db.getSetting('registration_open') !== 'false',
    firstUserMode: db.getUserCount() === 0,
    nodelocConfigured: !!(process.env.NODELOC_CLIENT_ID && process.env.NODELOC_CLIENT_SECRET),
    nodelocLoginOpen: db.getSetting('nodeloc_login_open') !== 'false',
  });
});

function getNodeLocRedirectUri(req) {
  if (process.env.NODELOC_REDIRECT_URI) return process.env.NODELOC_REDIRECT_URI;
  if (process.env.PANEL_DOMAIN) return `https://${process.env.PANEL_DOMAIN}/auth/nodeloc/callback`;
  return `${req.protocol}://${req.get('host')}/auth/nodeloc/callback`;
}

function getOAuthErrorMessage(err) {
  const message = String(err?.message || '');
  if (message.includes('missing_config')) return 'NodeLoc 登录未配置，请联系管理员';
  if (message.includes('invalid_state')) return '登录状态已失效，请重试';
  if (message.includes('no_code')) return 'NodeLoc 未返回授权码，请重试';
  return 'NodeLoc 登录失败，请稍后重试';
}

const nodelocLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'NodeLoc 登录请求过于频繁，请稍后再试',
  standardHeaders: true,
  legacyHeaders: false,
});

router.get('/nodeloc', nodelocLoginLimiter, (req, res) => {
  try {
    if (db.getSetting('nodeloc_login_open') === 'false') {
      return res.redirect('/auth/login?error=' + encodeURIComponent('NodeLoc 登录已关闭'));
    }
    const clientId = process.env.NODELOC_CLIENT_ID;
    const clientSecret = process.env.NODELOC_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new Error('missing_config');

    const state = crypto.randomBytes(24).toString('base64url');
    const nonce = crypto.randomBytes(24).toString('base64url');
    req.session.nodelocOAuth = { state, nonce, createdAt: Date.now() };

    const url = new URL(NODELOC_OIDC.authUrl);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', getNodeLocRedirectUri(req));
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', NODELOC_OIDC.scope);
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    return req.session.save((err) => {
      if (err) {
        logger.error({ err }, '保存 NodeLoc OAuth session 失败');
        return res.redirect('/auth/login?error=' + encodeURIComponent('NodeLoc 登录失败，请稍后重试'));
      }
      return res.redirect(url.toString());
    });
  } catch (err) {
    return res.redirect('/auth/login?error=' + encodeURIComponent(getOAuthErrorMessage(err)));
  }
});

async function handleNodeLocCallback(req, res) {
  try {
    if (db.getSetting('nodeloc_login_open') === 'false') {
      return res.redirect('/auth/login?error=' + encodeURIComponent('NodeLoc 登录已关闭'));
    }
    const clientId = process.env.NODELOC_CLIENT_ID;
    const clientSecret = process.env.NODELOC_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new Error('missing_config');
    if (req.query.error) throw new Error(String(req.query.error));
    const code = String(req.query.code || '');
    if (!code) throw new Error('no_code');

    const state = String(req.query.state || '');
    const saved = req.session.nodelocOAuth;
    delete req.session.nodelocOAuth;
    if (!saved || !state || !safeTokenEqual(saved.state, state)) throw new Error('invalid_state');
    if (Date.now() - Number(saved.createdAt || 0) > 10 * 60 * 1000) throw new Error('invalid_state');

    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: getNodeLocRedirectUri(req),
      client_id: clientId,
      client_secret: clientSecret,
    });
    const tokenResp = await fetch(NODELOC_OIDC.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: tokenBody,
    });
    const tokenJson = await tokenResp.json().catch(() => ({}));
    if (!tokenResp.ok || !tokenJson.access_token) {
      logger.warn({ status: tokenResp.status, tokenJson }, 'NodeLoc token 交换失败');
      throw new Error('token_failed');
    }

    const infoResp = await fetch(NODELOC_OIDC.userinfoUrl, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}`, Accept: 'application/json' },
    });
    const profile = await infoResp.json().catch(() => ({}));
    if (!infoResp.ok || !profile.sub) {
      logger.warn({ status: infoResp.status, profile }, 'NodeLoc userinfo 获取失败');
      throw new Error('userinfo_failed');
    }

    const subject = String(profile.sub);
    const usernameSeed = profile.preferred_username || profile.username || profile.nickname || profile.name || profile.email || subject;
    let user = db.getUserByOAuth('nodeloc', subject);
    if (!user) {
      // 新用户:受 nodeloc_registration_open 开关控制（独立于邮箱注册）；关闭时暂停 NodeLoc 新用户注册（老用户登录不受影响）
      if (db.getSetting('nodeloc_registration_open') === 'false') {
        db.addAuditLog(null, 'register_blocked', `暂停 NodeLoc 注册：拦截新用户 ${usernameSeed}`, getClientIp(req));
        return res.redirect('/auth/login?error=' + encodeURIComponent('暂停 NodeLoc 注册'));
      }
      if (isMaxUsersReached()) {
        db.addAuditLog(null, 'register_blocked', `注册人数已达上限：拦截 NodeLoc 新用户 ${usernameSeed}`, getClientIp(req));
        return res.redirect('/auth/login?error=' + encodeURIComponent('注册人数已达上限，暂不接受新用户'));
      }
      user = db.createOAuthUser({
        provider: 'nodeloc',
        subject,
        usernameSeed,
        email: profile.email,
        displayName: profile.name || profile.nickname || usernameSeed,
        avatarUrl: profile.picture || profile.avatar_url || profile.avatar,
        ip: getClientIp(req),
      });
    }

    if (user.is_blocked) return res.redirect('/auth/login?error=' + encodeURIComponent('账号已被封禁'));

    req.logIn(user, (err) => {
      if (err) return res.redirect('/auth/login?error=' + encodeURIComponent('登录失败'));
      const loginIP = getClientIp(req);
      db.getDb().prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(user.id);
      db.addAuditLog(user.id, 'login_nodeloc', `用户 ${user.username} 使用 NodeLoc 登录`, loginIP, req.get('user-agent') || '');
      tryAutoUnfreezeOnLogin(user, loginIP, 'NodeLoc 登录自动解冻');
      return res.redirect('/');
    });
  } catch (err) {
    logger.warn({ err }, 'NodeLoc OAuth 登录失败');
    return res.redirect('/auth/login?error=' + encodeURIComponent(getOAuthErrorMessage(err)));
  }
}

router.get('/nodeloc/callback', nodelocLoginLimiter, handleNodeLocCallback);
router.get('/callback', nodelocLoginLimiter, handleNodeLocCallback);

const sendCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: JSON.stringify({ ok: false, error: '当前 IP 请求过于频繁（15分钟限10次），请稍后再试' }),
  standardHeaders: true,
  legacyHeaders: false,
});

// 邮箱注册入口页
router.get('/email-register', (req, res) => {
  const firstUserMode = db.getUserCount() === 0;
  const registrationOpen = db.getSetting('registration_open') !== 'false';
  const maxUsersReached = !firstUserMode && isMaxUsersReached();
  const allowedDomains = db.getSetting('allowed_email_domains') || '';
  res.render('email-register', {
    error: req.query.error || '',
    message: req.query.message || '',
    email: req.query.email || '',
    inviteCode: req.query.inviteCode || '',
    registrationClosed: !firstUserMode && !registrationOpen,
    maxUsersReached,
    allowedDomains,
    firstUserMode,
    inviteEnabled: isInviteRegistrationEnabled(),
  });
});

function buildVerificationEmailHtml({ title, code }) {
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;max-width:500px;margin:20px auto;padding:24px;border:1px solid #e5e7eb;border-radius:8px;color:#111827;line-height:1.6;">
  <p style="margin:0 0 16px;font-size:15px;font-weight:600;">您好：</p>
  <p style="margin:0 0 16px;font-size:14px;color:#374151;">您正在进行${title || '身份验证'}，本次验证码为：</p>
  <div style="margin:20px 0;padding:16px;background-color:#f3f4f6;border-radius:6px;text-align:center;">
    <span style="font-size:30px;font-weight:bold;letter-spacing:6px;color:#111827;font-family:Consolas,Monaco,monospace;">${code}</span>
  </div>
  <p style="margin:16px 0 8px;font-size:13px;color:#4b5563;">验证码在 10 分钟内有效，请勿向他人泄露。</p>
  <p style="margin:0;font-size:12px;color:#9ca3af;">如非您本人操作，请忽略此邮件。</p>
</div>`;
}

// 发送邮箱验证码
router.post('/send-email-code', sendCodeLimiter, csrfProtection, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const inviteCode = normalizeInviteCode(req.body?.inviteCode || '');
  if (!isValidEmail(email)) return res.json({ ok: false, error: '邮箱格式不正确' });
  if (isGmailDotAbuse(email)) return res.json({ ok: false, error: GMAIL_ALIAS_ERR });
  if (isEmailRegistered(email)) return res.json({ ok: false, error: '该邮箱已注册' });

  // 首位用户免验证码：系统无用户时跳过邮件发送，直接标记通过
  if (db.getUserCount() === 0) {
    emailCodes.set(email, { code: '000000', expiresAt: Date.now() + CODE_TTL, attempts: 0 });
    return res.json({ ok: true, skipCode: true });
  }

  // 注册开关检查
  const registrationOpen = db.getSetting('registration_open') !== 'false';
  if (!registrationOpen) {
    return res.json({ ok: false, error: '注册已关闭' });
  }
  if (isMaxUsersReached()) {
    return res.json({ ok: false, error: '注册人数已达上限，暂不接受新用户' });
  }
  if (isInviteRegistrationEnabled()) {
    const inviteError = getInviteError(inviteCode);
    if (inviteError) {
      return res.json({ ok: false, error: inviteError });
    }
  }

  // 邮箱后缀检查
  const allowedDomains = (db.getSetting('allowed_email_domains') || '').split(',').filter(Boolean);
  if (allowedDomains.length > 0) {
    const domain = email.split('@')[1] || '';
    if (!allowedDomains.includes(domain)) {
      return res.json({ ok: false, error: `该邮箱后缀不允许注册（仅支持: ${allowedDomains.map(d => '@' + d).join('、')}）` });
    }
  }

  const lastSentAt = emailSendCooldowns.get(email) || 0;
  const elapsed = Date.now() - lastSentAt;
  if (elapsed < CODE_COOLDOWN) {
    const remainSec = Math.max(1, Math.ceil((CODE_COOLDOWN - elapsed) / 1000));
    return res.json({ ok: false, error: `操作过于频繁，请等待 ${remainSec} 秒后再试`, retryAfterSec: remainSec });
  }

  if (!checkGlobalSendLimit()) {
    return res.json({ ok: false, error: '系统发信已达本小时全局上限（200封/小时），请稍后重试' });
  }
  if (!checkRecipientLimit(email)) {
    return res.json({ ok: false, error: '该邮箱本小时发送次数已达上限（10封/小时），请稍后再试' });
  }

  const code = String(crypto.randomInt(100000, 1000000));
  emailCodes.set(email, { code, expiresAt: Date.now() + CODE_TTL, attempts: 0 });
  emailSendCooldowns.set(email, Date.now());

  try {
    await sendMail({
      to: email,
      subject: `注册验证码：${code}`,
      html: buildVerificationEmailHtml({
        title: '账号注册',
        code,
      }),
      text: `您好：\n\n您正在注册账号，本次验证码为：${code}\n\n验证码在 10 分钟内有效，请勿向他人泄露。如非本人操作，请忽略此邮件。`,
    });
    res.json({ ok: true });
  } catch (err) {
    logger.warn({ err, email }, '发送验证码邮件失败');
    emailCodes.delete(email);
    emailSendCooldowns.delete(email);
    res.json({ ok: false, error: getSendMailErrorMessage(err) });
  }
});

const emailRegisterLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: '注册请求过于频繁，请稍后重试',
  standardHeaders: true,
  legacyHeaders: false,
});

const emailLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: '登录请求过于频繁，请稍后重试',
  standardHeaders: true,
  legacyHeaders: false,
});

function normalizeInviteCode(code) {
  return String(code || '').trim().toUpperCase();
}

function getInviteError(inviteCode) {
  const code = normalizeInviteCode(inviteCode);
  if (!code) return '请输入邀请码';
  const invite = db.getUsableInviteCode(code);
  if (!invite) return '邀请码无效或已过期';
  return '';
}

function getSendMailErrorMessage(err) {
  const code = String(err?.code || '').toUpperCase();
  const responseCode = Number(err?.responseCode || 0);
  const message = String(err?.message || '');

  if (code === 'EAUTH' || responseCode === 535 || /authentication failed/i.test(message)) {
    return '邮件服务认证失败，请检查后台 SMTP 用户名或密码';
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKET' || code === 'ECONNECTION') {
    return '邮件服务器连接失败，请检查 SMTP 主机、端口或网络';
  }
  if (/recipient|address|mailbox unavailable|no such user/i.test(message)) {
    return '收件邮箱地址无效';
  }
  return '邮件发送失败，请稍后重试';
}

function isMaxUsersReached() {
  const maxUsers = parseInt(db.getSetting('max_users') || '0', 10);
  return Number.isFinite(maxUsers) && maxUsers > 0 && db.getUserCount() >= maxUsers;
}

function tryAutoUnfreezeOnLogin(user, loginIP, reasonLabel = '登录自动解冻') {
  if (!user || !user.is_frozen) return;
  const canUnfreeze =
    user.freeze_reason === 'inactive' ||
    user.freeze_reason === 'traffic' ||
    (user.freeze_reason === 'traffic_limit' && !db.isTrafficExceeded(user.id));
  if (canUnfreeze) {
    db.unfreezeUser(user.id);
    db.addAuditLog(user.id, 'login_auto_unfreeze', `用户 ${user.username} ${reasonLabel}`, loginIP);
    emitSyncAll();
  }
}

router.post('/email-register', emailRegisterLimiter, csrfProtection, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const displayName = String(req.body?.name || '').trim();
  const password = String(req.body?.password || '');
  const passwordConfirm = String(req.body?.passwordConfirm || '');
  const code = String(req.body?.code || '').replace(/\s/g, '');
  const inviteCode = normalizeInviteCode(req.body?.inviteCode || '');
  const fail = (msg) => res.redirect('/auth/email-register?error=' + encodeURIComponent(msg) + '&email=' + encodeURIComponent(email) + '&inviteCode=' + encodeURIComponent(inviteCode));

  if (!isValidEmail(email)) {
    return fail('邮箱格式不正确');
  }
  if (isGmailDotAbuse(email)) {
    return fail(GMAIL_ALIAS_ERR);
  }
  if (password.length < 8) {
    return fail('密码至少 8 位');
  }
  if (password.length > 128) {
    return fail('密码长度不能超过 128 位');
  }
  if (password !== passwordConfirm) {
    return fail('两次密码不一致');
  }
  if (isEmailRegistered(email)) {
    return fail('该邮箱已注册');
  }

  // 首位用户跳过注册开关、邀请码和邮箱域名限制
  const isFirstUser = db.getUserCount() === 0;
  const inviteRegistrationEnabled = isInviteRegistrationEnabled();
  if (!isFirstUser) {
    const registrationOpen = db.getSetting('registration_open') !== 'false';
    if (!registrationOpen) {
      return fail('注册已关闭，暂不接受新用户');
    }
    if (isMaxUsersReached()) {
      return fail('注册人数已达上限，暂不接受新用户');
    }

    const allowedDomains = (db.getSetting('allowed_email_domains') || '').split(',').filter(Boolean);
    if (allowedDomains.length > 0) {
      const domain = email.split('@')[1] || '';
      if (!allowedDomains.includes(domain)) {
        return fail('该邮箱后缀不允许注册');
      }
    }

    if (inviteRegistrationEnabled) {
      const inviteError = getInviteError(inviteCode);
      if (inviteError) {
        return fail(inviteError);
      }
    }
  }

  // 所有前置条件合法后再核验邮箱验证码（避免并发或参数错误导致验证码过早浪费）
  const stored = emailCodes.get(email);
  if (!stored || Date.now() > stored.expiresAt) {
    emailCodes.delete(email);
    return fail('验证码已过期，请重新发送');
  }
  if (stored.attempts >= 5) {
    emailCodes.delete(email);
    return fail('验证码错误次数过多，请重新发送');
  }
  if (!safeTokenEqual(stored.code, code)) {
    stored.attempts++;
    return fail('验证码错误');
  }

  const username = db.resolveAvailableUsername(email);

  try {
    const passwordHash = hashPassword(password);
    if (!passwordHash) {
      return fail('密码处理失败');
    }
    const newUser = isFirstUser || !inviteRegistrationEnabled
      ? db.createEmailUser({
          username,
          email,
          passwordHash,
          displayName,
          ip: getClientIp(req),
        })
      : db.createInvitedEmailUser({
          username,
          email,
          passwordHash,
          displayName,
          inviteCode,
          ip: getClientIp(req),
        });

    emailCodes.delete(email);
    emailSendCooldowns.delete(email);

    req.logIn(newUser, (err) => {
      emitSyncAll();
      if (err) {
        return res.redirect('/auth/login?message=' + encodeURIComponent('注册成功，请登录'));
      }
      db.addAuditLog(newUser.id, 'login_email', `用户 ${newUser.username} 邮箱登录`, getClientIp(req), req.get('user-agent') || '');
      return res.redirect('/');
    });
  } catch (err) {
    const msg = String(err?.message || '');
    if (msg === 'invite required' || msg === 'invalid invite' || msg === 'invite already used') {
      return fail('邀请码无效或已被使用，请更换有效邀请码');
    }
    if (/UNIQUE constraint failed/i.test(msg)) {
      return fail('该邮箱或用户名已被占用');
    }
    logger.error({ err, email }, '邮箱注册失败');
    return fail('注册失败，请稍后重试');
  }
});

// ─── 找回密码 ───
const forgotCodes = new Map(); // email -> { code, expiresAt, attempts }

router.get('/forgot-password', (req, res) => {
  res.render('forgot-password', { nonce: res.locals.nonce || '' });
});

router.post('/forgot-send-code', emailLoginLimiter, csrfProtection, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!isValidEmail(email)) return res.json({ ok: false, error: '邮箱格式不正确' });
  const user = db.getUserByEmail(email);
  if (!user) return res.json({ ok: false, error: '该邮箱未注册' });

  const existing = forgotCodes.get(email);
  if (existing && Date.now() - (existing.expiresAt - CODE_TTL) < CODE_COOLDOWN) {
    return res.json({ ok: false, error: '操作过于频繁，请等待 60 秒倒计时结束后再试' });
  }

  if (!checkGlobalSendLimit()) {
    return res.json({ ok: false, error: '系统发信已达本小时全局上限（200封/小时），请稍后重试' });
  }
  if (!checkRecipientLimit(email)) {
    return res.json({ ok: false, error: '该邮箱本小时发送次数已达上限（10封/小时），请稍后再试' });
  }

  const code = String(crypto.randomInt(100000, 1000000));
  forgotCodes.set(email, { code, expiresAt: Date.now() + CODE_TTL, attempts: 0 });

  try {
    await sendMail({
      to: email,
      subject: `密码重置验证码：${code}`,
      html: buildVerificationEmailHtml({
        title: '密码重置',
        code,
      }),
      text: `您好：\n\n您正在重置账号密码，本次验证码为：${code}\n\n验证码在 10 分钟内有效，请勿向他人泄露。如非本人操作，请忽略此邮件。`,
    });
    res.json({ ok: true });
  } catch (err) {
    logger.warn({ err, email }, '发送重置验证码失败');
    forgotCodes.delete(email);
    res.json({ ok: false, error: getSendMailErrorMessage(err) });
  }
});

router.post('/forgot-reset', emailLoginLimiter, csrfProtection, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const code = String(req.body?.code || '').trim();
  const password = String(req.body?.password || '');

  const stored = forgotCodes.get(email);
  if (!stored || Date.now() > stored.expiresAt) {
    forgotCodes.delete(email);
    return res.json({ ok: false, error: '验证码已过期，请重新发送' });
  }
  stored.attempts++;
  if (stored.attempts > 5) {
    forgotCodes.delete(email);
    return res.json({ ok: false, error: '验证码错误次数过多，请重新发送' });
  }
  if (!safeTokenEqual(stored.code, code)) {
    return res.json({ ok: false, error: '验证码错误' });
  }
  if (password.length < 8) {
    return res.json({ ok: false, error: '密码至少 8 位' });
  }
  if (password.length > 128) {
    return res.json({ ok: false, error: '密码长度不能超过 128 位' });
  }

  const user = db.getUserByEmail(email);
  if (!user) return res.json({ ok: false, error: '用户不存在' });

  const passwordHash = hashPassword(password);
  db.getDb().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, user.id);
  forgotCodes.delete(email);
  db.addAuditLog(user.id, 'password_reset', `用户 ${user.username} 通过邮箱重置密码`, getClientIp(req), req.get('user-agent') || '');
  res.json({ ok: true });
});

router.post('/generate-invite-code', requireAuth, csrfProtection, (req, res) => {
  try {
    const isAdmin = !!req.user?.is_admin;
    const result = db.generateInviteCodeForUser(req.user.id, isAdmin);
    if (!result.ok) {
      if (result.reason === 'user_restricted') {
        return res.status(403).json({ ok: false, reason: result.reason, error: '账号处于冻结或封禁状态，无法兑换邀请码' });
      }
      if (result.reason === 'infinite_unsupported') {
        return res.status(400).json({ ok: false, reason: result.reason, error: '无限流量配额暂不支持扣除流量兑换邀请码' });
      }
      if (result.reason === 'insufficient_traffic') {
        const remainGb = ((Number(result.remainingBytes || 0)) / (1024 * 1024 * 1024)).toFixed(2);
        return res.status(400).json({
          ok: false,
          reason: result.reason,
          error: `可用剩余流量不足（需 ${result.priceGb} GB，当前剩余 ${remainGb} GB）`,
          priceGb: result.priceGb,
          remainingBytes: result.remainingBytes,
        });
      }
      return res.json({
        ok: false,
        reason: result.reason || 'daily_limit',
        error: '每天每用户只允许兑换 1 个邀请码，请明日 00:00 后再试',
        invite: result.invite || null,
        activeCodes: result.activeCodes || [],
        nextGenerateAt: result.nextGenerateAt || null,
      });
    }

    if (!isAdmin && Number(result.costBytes || 0) > 0) {
      emitSyncAll();
    }
    const logDetail = isAdmin
      ? `生成邀请码 ${result.invite.code}（管理员）`
      : `兑换邀请码 ${result.invite.code}（消耗 ${result.priceGb} GB 流量）`;
    db.addAuditLog(req.user.id, 'invite_code_generate', logDetail, getClientIp(req));
    return res.json({
      ok: true,
      invite: result.invite,
      activeCodes: result.activeCodes || (result.invite ? [result.invite] : []),
      nextGenerateAt: result.nextGenerateAt || null,
      priceGb: result.priceGb,
      costBytes: result.costBytes || 0,
      remainingBytes: result.remainingBytes,
    });
  } catch (err) {
    logger.error({ err, userId: req.user?.id }, '兑换邀请码失败');
    return res.status(500).json({ ok: false, error: '兑换邀请码失败，请稍后重试' });
  }
});

router.post('/email-login', emailLoginLimiter, csrfProtection, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) {
    return res.redirect('/auth/login?error=' + encodeURIComponent('请输入邮箱和密码'));
  }
  // 防 scrypt DoS：拒绝超长密码（合法用户不会有这种密码）
  if (password.length > 128) {
    return res.redirect('/auth/login?error=' + encodeURIComponent('邮箱或密码错误'));
  }
  const user = db.getUserByEmail(email);
  if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
    return res.redirect('/auth/login?error=' + encodeURIComponent('邮箱或密码错误'));
  }
  if (user.is_blocked) {
    return res.redirect('/auth/login?error=' + encodeURIComponent('账号已被封禁'));
  }

  req.logIn(user, (err) => {
    if (err) {
      return res.redirect('/auth/login?error=' + encodeURIComponent('登录失败'));
    }
    const loginIP = getClientIp(req);
    db.getDb().prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(user.id);
    db.addAuditLog(user.id, 'login_email', `用户 ${user.username} 邮箱登录`, loginIP, req.get('user-agent') || '');
    tryAutoUnfreezeOnLogin(user, loginIP, '登录自动解冻');
    return res.redirect('/');
  });
});

const tempLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: '临时登录请求过于频繁，请稍后再试',
  standardHeaders: true,
  legacyHeaders: false,
});

function verifyTempLoginEnabled() {
  if (process.env.TEMP_LOGIN_ENABLED !== 'true') {
    return { ok: false, status: 404, message: 'Not Found' };
  }
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.TEMP_LOGIN_ALLOW_PROD !== 'true'
  ) {
    return { ok: false, status: 404, message: 'Not Found' };
  }
  return { ok: true };
}

function consumeTempLoginTokenIfNeeded(expected) {
  const oneTime = process.env.TEMP_LOGIN_ONE_TIME !== 'false';
  const fingerprint = crypto.createHash('sha256').update(String(expected || '')).digest('hex');
  const now = Date.now();
  const ttlMs = getUsedTokenTtlMs();
  const maxEntries = getUsedTokenMaxEntries();

  // TTL 清理：允许过期 token 指纹被回收，避免长期膨胀。
  for (const [fp, ts] of usedTempLoginTokens) {
    if (now - ts > ttlMs) usedTempLoginTokens.delete(fp);
  }

  // 容量保护：超过阈值后按最旧时间戳淘汰。
  if (usedTempLoginTokens.size > maxEntries) {
    const sorted = [...usedTempLoginTokens.entries()].sort((a, b) => a[1] - b[1]);
    const removeCount = usedTempLoginTokens.size - maxEntries;
    for (let i = 0; i < removeCount; i++) usedTempLoginTokens.delete(sorted[i][0]);
  }

  if (!oneTime) return { ok: true };
  const usedAt = usedTempLoginTokens.get(fingerprint);
  if (usedAt && (now - usedAt) <= ttlMs) {
    return { ok: false, message: '临时 token 已使用' };
  }
  usedTempLoginTokens.set(fingerprint, now);
  if (usedTempLoginTokens.size > maxEntries) {
    const sorted = [...usedTempLoginTokens.entries()].sort((a, b) => a[1] - b[1]);
    const removeCount = usedTempLoginTokens.size - maxEntries;
    for (let i = 0; i < removeCount; i++) usedTempLoginTokens.delete(sorted[i][0]);
  }
  return { ok: true };
}

// 临时登录通道（仅用于应急审查）
// 用法：POST /auth/temp-login  body: { token: "xxxx" }
// 需要环境变量：TEMP_LOGIN_ENABLED=true + TEMP_LOGIN_TOKEN=xxxx (+ TEMP_LOGIN_ALLOW_PROD=true 才允许生产环境)
// 可选过期时间：TEMP_LOGIN_EXPIRES_AT=毫秒时间戳
router.get('/temp-login', (req, res) => {
  const check = verifyTempLoginEnabled();
  if (!check.ok) return res.status(check.status).send(check.message);
  return res.status(405).send('Method Not Allowed: use POST /auth/temp-login');
});

router.post('/temp-login', tempLoginLimiter, (req, res) => {
  const check = verifyTempLoginEnabled();
  if (!check.ok) return res.status(check.status).send(check.message);

  const expected = process.env.TEMP_LOGIN_TOKEN || '';
  const token = req.body?.token || req.headers['x-temp-login-token'] || '';
  const expiresAt = parseInt(process.env.TEMP_LOGIN_EXPIRES_AT || '0', 10);
  const loginIP = getClientIp(req);
  const allowlist = parseIpAllowlist(process.env.TEMP_LOGIN_IP_ALLOWLIST || '');

  if (!expected) {
    return res.status(403).send('临时登录未配置 token');
  }
  if (expiresAt > 0 && Date.now() > expiresAt) {
    return res.status(403).send('临时登录已过期');
  }
  if (!safeTokenEqual(token, expected)) {
    return res.status(403).send('token 无效');
  }
  if (allowlist.length > 0 && !isIpAllowed(loginIP, allowlist)) {
    return res.status(403).send('当前 IP 不在允许列表');
  }
  const consumeResult = consumeTempLoginTokenIfNeeded(expected);
  if (!consumeResult.ok) {
    return res.status(403).send(consumeResult.message);
  }

  const row = db.getDb().prepare('SELECT id FROM users WHERE is_admin = 1 AND is_blocked = 0 ORDER BY id ASC LIMIT 1').get();
  if (!row) {
    return res.status(500).send('未找到可用管理员账号');
  }

  const user = db.getUserById(row.id);
  if (!user) {
    return res.status(500).send('管理员账号加载失败');
  }

  req.logIn(user, (err) => {
    if (err) return res.status(500).send('登录失败');
    db.addAuditLog(user.id, 'temp_login', `临时通道登录 ${user.username}`, loginIP, req.get('user-agent') || '');
    res.redirect('/admin');
  });
});

// 登出
router.post('/logout', csrfProtection, (req, res) => {
  if (req.user) {
    db.addAuditLog(req.user.id, 'logout', `用户 ${req.user.username} 登出`, getClientIp(req));
  }
  req.logout(() => {
    res.redirect('/auth/login');
  });
});

module.exports = router;
module.exports._test = {
  consumeTempLoginTokenIfNeeded,
  usedTempLoginTokens,
};
