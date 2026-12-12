const express = require('express');
const db = require('../services/database');
const { buildVlessLink, buildSsLink, buildHy2Link } = require('../utils/vless');
const { formatBytes } = require('../utils/formatBytes');
const { requireAuth } = require('../middleware/auth');
const { csrfProtection } = require('../middleware/csrf');
const logger = require('../services/logger');
const { toSqlUtc, dateKeyDaysAgo, formatDateTimeInTimeZone } = require('../utils/time');
const { hashPassword, verifyPassword } = require('../utils/password');
const {
  getUserNodeUuidMap,
  buildSubUrl,
  canUserAccessNode,
} = require('../utils/routeHelpers');
const { getGroup, getGroupLabel, getGroupResetConfig } = require('../utils/userGroup');
const { getOnlineCache } = require('../services/health');
const { resolveVisibleOnlineSummary } = require('./stats');
const { emitSyncAll } = require('../services/configEvents');

const router = express.Router();

function getNowShanghaiParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false
  });
  const p = Object.fromEntries(fmt.formatToParts(date).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return {
    year: parseInt(p.year), month: parseInt(p.month), day: parseInt(p.day),
    hour: parseInt(p.hour), minute: parseInt(p.minute), second: parseInt(p.second)
  };
}

function shanghaiToUtcMs(year, month, day, hour = 0, minute = 0, second = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute, second);
}

function nextUuidResetAtMs(now = new Date()) {
  const n = getNowShanghaiParts(now);
  const today3 = shanghaiToUtcMs(n.year, n.month, n.day, 3, 0, 0);
  if (now.getTime() < today3) return today3;
  const t = new Date(shanghaiToUtcMs(n.year, n.month, n.day, 12, 0, 0));
  t.setUTCDate(t.getUTCDate() + 1);
  const y = getNowShanghaiParts(t);
  return shanghaiToUtcMs(y.year, y.month, y.day, 3, 0, 0);
}

function nextTokenResetAtMs(user, subDays, now = new Date()) {
  if (subDays <= 0) return -1;
  const last = user.last_token_reset;
  if (!last || last === '2000-01-01') {
    const n = getNowShanghaiParts(now);
    const todayMs = shanghaiToUtcMs(n.year, n.month, n.day, 3, 0, 0);
    let next = new Date(todayMs);
    next.setUTCDate(next.getUTCDate() + subDays);
    return next.getTime();
  }
  const [y,m,d] = String(last).split('-').map(v => parseInt(v));
  if (!y || !m || !d) return nextUuidResetAtMs(now);
  const last3 = shanghaiToUtcMs(y, m, d, 3, 0, 0);
  let next = new Date(last3);
  next.setUTCDate(next.getUTCDate() + subDays);
  while (next.getTime() < now.getTime()) {
    next.setUTCDate(next.getUTCDate() + subDays);
  }
  return next.getTime();
}

function nextUuidResetAtMsForGroup(user, uuidDays, now = new Date()) {
  if (uuidDays <= 0) return -1;
  if (uuidDays === 1) return nextUuidResetAtMs(now);
  const db = require('../services/database');
  const level = Math.min(Math.max(user.trust_level || 0, 0), 3);
  const lastDate = db.getSetting(`group_${level}_last_uuid_rotate`);
  if (!lastDate) {
    // 没有历史记录，从今天起算
    const n = getNowShanghaiParts(now);
    const todayMs = shanghaiToUtcMs(n.year, n.month, n.day, 3, 0, 0);
    let next = new Date(todayMs);
    next.setUTCDate(next.getUTCDate() + uuidDays);
    return next.getTime();
  }
  const [y,m,d] = String(lastDate).split('-').map(v => parseInt(v));
  if (!y || !m || !d) return nextUuidResetAtMs(now);
  const last3 = shanghaiToUtcMs(y, m, d, 3, 0, 0);
  let next = new Date(last3);
  next.setUTCDate(next.getUTCDate() + uuidDays);
  while (next.getTime() < now.getTime()) {
    next.setUTCDate(next.getUTCDate() + uuidDays);
  }
  return next.getTime();
}

router.get('/', requireAuth, (req, res) => {
  const user = req.user;

  const nodes = db.getAllNodes(true).filter((n) => canUserAccessNode(req.user, n));

  const traffic = db.getUserTraffic(user.id);
  const globalTraffic = db.getGlobalTraffic();
  const uuidMap = getUserNodeUuidMap(user.id, nodes);

  const userNodes = nodes.map(n => {
    const userUuid = uuidMap.get(Number(n.id)) || '';
    let link;
    if (n.protocol === 'hy2') link = buildHy2Link({ ...n, _userId: user.id }, userUuid);
    else if (n.protocol === 'ss') link = buildSsLink(n, userUuid);
    else link = buildVlessLink(n, userUuid);
    return { ...n, link };
  });

  // 初始在线人数（复用 /api/panel-summary 同一口径，避免首屏先闪现 0 人）
  let initialOnlineCount = 0;
  try {
    initialOnlineCount = resolveVisibleOnlineSummary(user, getOnlineCache()).online || 0;
  } catch (_) { /* 忽略 */ }

  const nodeAiTags = {};
  try {
    const d = db.getDb();
    const deployNodes = d.prepare("SELECT DISTINCT detail FROM audit_log WHERE action = 'deploy'").all();
    deployNodes.forEach(r => {
      const match = (r.detail || '').match(/节点.*?[:：]\s*(.+)/);
      if (match) nodeAiTags[match[1]] = nodeAiTags[match[1]] || [];
    });
    const sevenDaysAgo = toSqlUtc(new Date(Date.now() - 7 * 86400000));
    const swapNodes = d.prepare(`
      SELECT DISTINCT detail FROM audit_log
      WHERE action IN ('auto_swap_ip','swap_ip','ip_rotated') AND created_at > ?
    `).all(sevenDaysAgo);
    nodes.forEach(n => {
      const tags = [];
      const swapMatch = swapNodes.some(r => (r.detail || '').includes(n.name) || (r.detail || '').includes(n.host));
      if (swapMatch) tags.push('ai_swap');
      if (tags.length) nodeAiTags[n.id] = tags;
    });
  } catch (err) {
    logger.debug({ err, userId: user?.id }, '读取节点 AI 标签失败，已忽略');
  }

  const groupCfg = getGroupResetConfig(db);
  const gl = Math.min(Math.max(user.trust_level || 0, 0), 3);
  const myUuidDays = groupCfg[gl].uuid_days;
  const mySubDays = groupCfg[gl].sub_days;
  const inviteStatus = db.getInviteGenerateStatusByUser(user.id, !!user.is_admin);
  const canUseInviteFeature = true;

  res.render('panel', {
    user, userNodes, traffic, globalTraffic, formatBytes,
    trafficLimit: user.traffic_limit,
    nodeAiTags,
    initialOnlineCount,
    subUrl: buildSubUrl(req, user.sub_token, 'sub'),
    subUrl6: buildSubUrl(req, user.sub_token, 'sub6'),
    subHy2Url: buildSubUrl(req, user.sub_token, 'subhy2'),
    subAllUrl: buildSubUrl(req, user.sub_token, 'suball'),
    subVisibleVless: db.getSetting('sub_visible_vless') !== 'false',
    subVisibleSs: db.getSetting('sub_visible_ss') !== 'false',
    subVisibleHy2: db.getSetting('sub_visible_hy2') !== 'false',
    nextUuidResetAt: nextUuidResetAtMsForGroup(user, myUuidDays),
    nextSubResetAt: nextTokenResetAtMs(user, mySubDays),
    announcement: db.getSetting('announcement') || '',
    expiresAt: user.expires_at || null,
    userGroup: getGroup(user.trust_level),
    userGroupLabel: getGroupLabel(user.trust_level),
    tgBound: !!user.telegram_id,
    tgBotEnabled: !!process.env.TG_BOT_TOKEN,
    tgBindGiftLabel: (() => {
      const b = parseInt(db.getSetting('default_traffic_limit'), 10);
      return (!Number.isFinite(b) || b < 0) ? '超大' : `${Math.round(b / 1073741824)}GB`;
    })(),
    uuidResetLabel: myUuidDays > 0 ? `每${myUuidDays}天` : '不重置',
    subResetLabel: mySubDays > 0 ? `每${mySubDays}天` : '不重置',
    activeInvite: inviteStatus.activeInvite,
    activeInviteCodes: inviteStatus.activeCodes || (inviteStatus.activeInvite ? [inviteStatus.activeInvite] : []),
    usedInviteCount: inviteStatus.usedInviteCount || 0,
    invitePriceGb: inviteStatus.priceGb ?? 100,
    inviteBlockReason: inviteStatus.blockReason || '',
    inviteRemainingBytes: inviteStatus.remainingBytes ?? 0,
    nextInviteGenerateAt: inviteStatus.nextGenerateAt,
    canGenerateInvite: canUseInviteFeature && inviteStatus.canGenerate,
    canUseInviteFeature,
    inviteEnabled: db.getSetting('invite_registration_enabled') !== 'false',
    nodelocPaymentEnabled: !!(process.env.NODELOC_PAYMENT_ID && (process.env.NODELOC_PAYMENT_TOKEN || process.env.NODELOC_PAYMENT_SECRET)),
    formatDateTimeInTimeZone,
  });
});

const SUB_RESET_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TG_UNBIND_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

const SECURITY_ACTION_LABELS = {
  login_email: '邮箱登录',
  login_nodeloc: 'NodeLoc 登录',
  temp_login: '临时通道登录',
  password_change: '修改密码',
  password_reset: '重置密码',
  tg_bind: '绑定 Telegram',
  tg_unbind: '解绑 / 换绑 TG',
  sub_self_reset: '重置订阅与节点 UUID',
  profile_update: '修改个人昵称',
};

function getAuditCooldownStatus(userId, action, windowMs) {
  try {
    const last = db.getDb().prepare('SELECT created_at FROM audit_log WHERE user_id = ? AND action = ? ORDER BY id DESC LIMIT 1').get(userId, action);
    if (last && last.created_at) {
      const lastMs = Date.parse(String(last.created_at).replace(' ', 'T') + 'Z');
      const elapsed = Date.now() - lastMs;
      if (Number.isFinite(lastMs) && elapsed >= 0 && elapsed < windowMs) {
        return {
          remainingMs: windowMs - elapsed,
          nextAllowedAt: new Date(lastMs + windowMs),
        };
      }
    }
  } catch (_) { /* 审计查询失败不阻断 */ }
  return { remainingMs: 0, nextAllowedAt: null };
}

function formatRemainingWait(ms) {
  const totalHours = Math.max(1, Math.ceil(ms / 3600000));
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days > 0 && hours > 0) return `${days} 天 ${hours} 小时`;
  if (days > 0) return `${days} 天`;
  return `${hours} 小时`;
}

function summarizeUserAgent(rawUa) {
  const ua = String(rawUa || '').trim();
  if (!ua) return '未记录浏览器标识';
  let os = '未知系统';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = '浏览器';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Chrome\/|CriOS\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\/|FxiOS\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\/|CriOS\//i.test(ua)) browser = 'Safari';
  else if (/MicroMessenger/i.test(ua)) browser = '微信内置浏览器';
  else if (/Telegram/i.test(ua)) browser = 'Telegram';
  else if (/curl|wget|node/i.test(ua)) browser = '脚本客户端';

  return `${browser} · ${os}`;
}

function buildUser7DayTraffic(userId) {
  const rows = db.getUserTrafficDailyAgg(userId, 7) || [];
  const map = new Map(rows.map((r) => [r.date, r]));
  const result = [];
  for (let i = 6; i >= 0; i--) {
    const date = dateKeyDaysAgo(i, 'Asia/Shanghai');
    const row = map.get(date);
    const up = Number(row?.total_up || 0);
    const down = Number(row?.total_down || 0);
    result.push({
      date,
      label: date.slice(5),
      up,
      down,
      total: up + down,
    });
  }
  return result;
}

router.get('/api/account/overview', requireAuth, (req, res) => {
  const user = db.getUserById(req.user.id);
  if (!user) return res.status(404).json({ ok: false, error: '用户不存在' });

  const grp = getGroup(user.trust_level);
  const traffic = db.getUserTraffic(user.id) || { total_up: 0, total_down: 0, free_bytes: 0, billed_total: 0 };
  const used = Number(traffic.total_up || 0) + Number(traffic.total_down || 0);
  const billed = traffic.billed_total != null ? Number(traffic.billed_total) : used;
  const limit = Number(user.traffic_limit ?? -1);
  const remaining = limit < 0 ? -1 : Math.max(0, limit - billed);
  const daily7 = buildUser7DayTraffic(user.id);

  const tgCooldown = getAuditCooldownStatus(user.id, 'tg_unbind', TG_UNBIND_COOLDOWN_MS);
  const subCooldown = getAuditCooldownStatus(user.id, 'sub_self_reset', SUB_RESET_INTERVAL_MS);

  const rawLogs = typeof db.getUserSecurityLogs === 'function' ? db.getUserSecurityLogs(user.id, 12) : [];
  const securityLogs = rawLogs.map((r) => {
    const rawUa = String(r.ua || '').trim().slice(0, 160);
    return {
      timeDisplay: formatDateTimeInTimeZone(r.created_at, 'Asia/Shanghai', true),
      action: r.action,
      actionLabel: SECURITY_ACTION_LABELS[r.action] || r.action || '安全操作',
      browserLabel: summarizeUserAgent(rawUa),
      ua: rawUa,
    };
  });

  return res.json({
    ok: true,
    profile: {
      username: user.username,
      name: user.name || user.username,
      email: user.email || '',
      authType: user.auth_type || 'email',
      groupName: grp.name,
      groupBadge: grp.badge || '',
      hasPassword: Boolean(user.password_hash),
      createdAtDisplay: formatDateTimeInTimeZone(user.created_at, 'Asia/Shanghai'),
      expiresAtDisplay: user.expires_at ? formatDateTimeInTimeZone(user.expires_at, 'Asia/Shanghai') : '永不过期',
    },
    tg: {
      bound: Boolean(user.telegram_id),
      telegramId: user.telegram_id ? String(user.telegram_id) : '',
      botEnabled: Boolean(process.env.TG_BOT_TOKEN),
      unbindRemainingMs: tgCooldown.remainingMs,
      nextUnbindAtDisplay: tgCooldown.nextAllowedAt ? formatDateTimeInTimeZone(tgCooldown.nextAllowedAt, 'Asia/Shanghai', true) : '',
    },
    subReset: {
      remainingMs: subCooldown.remainingMs,
      nextResetAtDisplay: subCooldown.nextAllowedAt ? formatDateTimeInTimeZone(subCooldown.nextAllowedAt, 'Asia/Shanghai', true) : '',
    },
    traffic: {
      summary: {
        up: Number(traffic.total_up || 0),
        down: Number(traffic.total_down || 0),
        used,
        billed,
        free: Number(traffic.free_bytes || 0),
        limit,
        remaining,
      },
      daily7,
    },
    securityLogs,
  });
});

router.post('/api/account/profile', requireAuth, csrfProtection, (req, res) => {
  const user = db.getUserById(req.user.id);
  if (!user) return res.status(404).json({ ok: false, error: '用户不存在' });
  const name = String(req.body?.name || '').replace(/[\r\n\t]/g, ' ').trim();
  if (!name || name.length > 32) {
    return res.status(400).json({ ok: false, error: '昵称长度需为 1 ~ 32 个字符' });
  }
  db.getDb().prepare('UPDATE users SET name = ? WHERE id = ?').run(name, user.id);
  db.addAuditLog(user.id, 'profile_update', `修改昵称: ${name}`, req.clientIp || req.ip, req.get('user-agent') || '');
  return res.json({ ok: true, name });
});

router.post('/api/account/change-password', requireAuth, csrfProtection, (req, res) => {
  const user = db.getUserById(req.user.id);
  if (!user) return res.status(404).json({ ok: false, error: '用户不存在' });
  if (!user.password_hash) {
    return res.status(400).json({ ok: false, error: '当前账号为第三方联合登录，无需在此修改密码' });
  }
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  const confirmPassword = String(req.body?.confirmPassword || '');

  if (!currentPassword) return res.status(400).json({ ok: false, error: '请输入当前密码' });
  if (currentPassword.length > 128) return res.status(400).json({ ok: false, error: '当前密码错误' });
  if (newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ ok: false, error: '新密码长度需为 8 ~ 128 位' });
  }
  if (newPassword !== confirmPassword) {
    return res.status(400).json({ ok: false, error: '两次输入的新密码不一致' });
  }
  if (!verifyPassword(currentPassword, user.password_hash)) {
    return res.status(400).json({ ok: false, error: '当前密码错误' });
  }
  if (currentPassword === newPassword) {
    return res.status(400).json({ ok: false, error: '新密码不能与当前密码相同' });
  }

  const nextHash = hashPassword(newPassword);
  db.getDb().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(nextHash, user.id);
  db.addAuditLog(user.id, 'password_change', `用户 ${user.username} 自助修改密码`, req.clientIp || req.ip, req.get('user-agent') || '');
  return res.json({ ok: true });
});

router.post('/api/tg-unbind', requireAuth, csrfProtection, (req, res) => {
  const user = db.getUserById(req.user.id);
  if (!user || !user.telegram_id) return res.json({ ok: false, error: '当前未绑定 Telegram' });

  const cooldown = getAuditCooldownStatus(user.id, 'tg_unbind', TG_UNBIND_COOLDOWN_MS);
  if (cooldown.remainingMs > 0) {
    return res.json({
      ok: false,
      error: `每 7 天仅限自助换绑 1 次，还需等待 ${formatRemainingWait(cooldown.remainingMs)}`,
      remainingMs: cooldown.remainingMs,
      nextAllowedAt: formatDateTimeInTimeZone(cooldown.nextAllowedAt, 'Asia/Shanghai', true),
    });
  }

  db.unbindTelegram(user.id);
  db.addAuditLog(user.id, 'tg_unbind', '用户自助解绑/换绑 Telegram', req.clientIp || req.ip, req.get('user-agent') || '');

  let url = '';
  let command = '';
  try {
    const { generateBindToken, getBotUsername } = require('../services/tgbot');
    const botUsername = getBotUsername();
    if (botUsername) {
      const token = generateBindToken(user.id);
      url = `https://t.me/${botUsername}?start=bind_${token}`;
      command = `/bind ${token}`;
    }
  } catch (_) {}

  return res.json({ ok: true, url, command });
});

router.post('/api/tg-bind-token', requireAuth, csrfProtection, (req, res) => {
  const { generateBindToken, getBotUsername } = require('../services/tgbot');
  const botUsername = getBotUsername();
  if (!botUsername) return res.json({ ok: false, error: 'TG Bot 未配置' });
  const token = generateBindToken(req.user.id);
  res.json({ ok: true, url: `https://t.me/${botUsername}?start=bind_${token}`, command: `/bind ${token}` });
});

// 用户主动重置订阅链接 + 节点 UUID（自助换线，防滥用：每 24 小时限一次，基于审计日志持久判断）
router.post('/api/reset-subscription', requireAuth, csrfProtection, (req, res) => {
  const userId = req.user.id;
  const user = db.getUserById(userId);
  if (!user) return res.json({ ok: false, error: '用户不存在' });

  const cooldown = getAuditCooldownStatus(userId, 'sub_self_reset', SUB_RESET_INTERVAL_MS);
  if (cooldown.remainingMs > 0) {
    const waitH = Math.ceil(cooldown.remainingMs / 3600000);
    return res.json({ ok: false, error: `每天只能重置一次，请约 ${waitH} 小时后再试` });
  }

  const clientIp = req.clientIp || req.ip;
  try {
    const newToken = db.resetSubToken(userId);
    const rotated = db.rotateUserAllNodeUuids(userId);
    try { db.clearSubAccessWindow(userId, 24); } catch (_) {}
    db.addAuditLog(userId, 'sub_self_reset', `用户主动重置订阅+UUID: ${user.username} new=${String(newToken).slice(0, 8)} uuid=${rotated}`, clientIp, req.get('user-agent') || '');
    // 立即推送全节点配置，使旧 UUID 失效、新 UUID 生效（与系统自动重置一致）
    try { emitSyncAll(); } catch (_) {}
    return res.json({ ok: true, rotated });
  } catch (err) {
    logger.error({ err, userId }, '用户自助重置订阅失败');
    return res.json({ ok: false, error: '重置失败，请稍后再试' });
  }
});

router.get('/settings', requireAuth, (req, res) => {
  const user = db.getUserById(req.user.id) || req.user;
  res.render('settings', {
    user,
    userGroup: getGroup(user.trust_level),
    nonce: res.locals.nonce || '',
  });
});

router.get('/monitor', requireAuth, (req, res) => {
  res.render('monitor', { user: req.user, nonce: res.locals.nonce || '' });
});

module.exports = router;
