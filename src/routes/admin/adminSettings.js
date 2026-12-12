const express = require('express');
const db = require('../../services/database');
const { DEFAULT_FROM_NAME, escapeHtml, getConfig, sendMail } = require('../../services/mailer');
const { dateKeyInTimeZone, formatDateTimeInTimeZone, parseDateInput, normalizeLegacyLocalSqlToUtc } = require('../../utils/time');
const { parseIntId, isValidEmail } = require('../../utils/validators');
const { encrypt, decrypt } = require('../../utils/crypto');

const router = express.Router();
const ADMIN_STATS_CACHE_TTL_MS = Math.max(1000, parseInt(process.env.ADMIN_STATS_CACHE_TTL_MS || '5000', 10) || 5000);
const _adminStatsCache = new Map();

function getCachedAdminStats(key) {
  const cached = _adminStatsCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.ts >= ADMIN_STATS_CACHE_TTL_MS) {
    _adminStatsCache.delete(key);
    return null;
  }
  return cached.payload;
}

function setCachedAdminStats(key, payload) {
  _adminStatsCache.set(key, { ts: Date.now(), payload });
}

function resolveLastPatrol(d) {
  const settingRaw = db.getSetting('ops_last_patrol') || '';
  const fromSetting = normalizeLegacyLocalSqlToUtc(settingRaw);
  const row = d.prepare(`
    SELECT MAX(created_at) as last_patrol
    FROM audit_log
    WHERE action LIKE '%patrol%' OR action = 'health_check'
  `).get() || {};
  const fromAudit = normalizeLegacyLocalSqlToUtc(row.last_patrol || '');

  if (!fromSetting) return fromAudit;
  if (!fromAudit) return fromSetting;

  const tSetting = parseDateInput(fromSetting).getTime();
  const tAudit = parseDateInput(fromAudit).getTime();
  if (Number.isNaN(tSetting)) return fromAudit;
  if (Number.isNaN(tAudit)) return fromSetting;
  return tAudit > tSetting ? fromAudit : fromSetting;
}

const AUDIT_ACTION_LABELS = {
  abuse_alert: '节点连接告警',
  agent_online: 'Agent 上线',
  agent_offline: 'Agent 离线',
  panel_start: '面板启动',
  resource_load_high: '系统高负载告警',
  user_multi_node_observe: '多节点并发观察',
  sub_token_auto_reset_ua: '多端超限自动重置订阅',
  sub_guard_user_tg_notify: '用户风控 TG 提醒',
  sub_unknown_ua: '未知客户端观察',
  warn_no_checkin: '未签到预警通知',
  auto_delete_no_checkin: '未签到自动清理',
  auto_freeze_no_checkin: '未签到自动冻结',
  sub_fetch: '拉取 VLESS 订阅',
  sub6_fetch: '拉取 IPv6 订阅',
  subhy2_fetch: '拉取 Hy2 订阅',
  suball_fetch: '拉取聚合订阅',
  sub_self_reset: '用户自助重置订阅',
  login: '账号登录',
  login_email: '邮箱登录',
  login_nodeloc: 'NodeLoc 登录',
  profile_update: '修改昵称',
  password_change: '修改密码',
  tg_unbind: '解绑 Telegram',
  admin_tg_unbind: '管理员解绑 TG',
  logout: '退出登录',
  user_register: '用户注册',
  user_register_email: '邮箱注册',
  user_register_oauth: 'OAuth 注册',
  invite_code_generate: '兑换邀请码',
  invite_registration_toggle: '邀请码注册开关',
  invite_price_update: '邀请码兑换价格',
  tg_bind: '绑定 Telegram',
  tg_bind_gift: '绑定 TG 赠流',
  fortune_draw: '仙姑灵签',
  set_group: '变更用户组',
  user_block: '封禁/解封用户',
  user_freeze: '冻结用户',
  user_unfreeze: '解冻用户',
  user_delete: '删除用户',
  token_reset: '重置用户订阅',
  traffic_limit: '设置流量限额',
  set_expiry: '设置到期时间',
  guard_config: '更新风控配置',
  automation_config: '更新自动化配置',
  node_update_basic: '编辑节点信息',
  node_update_level: '修改节点等级',
  node_delete: '删除节点',
  node_add_manual: '手动添加节点',
  aws_swap_ip: 'AWS 换 IP',
  aws_auto_bind: 'AWS 智能绑定',
  aws_bind: '绑定 AWS 实例',
  default_user_group: '修改默认用户组',
  node_deploy: '部署节点',
  node_deploy_ss: '部署 SS 节点',
  node_deploy_dual: '部署双协议节点',
  node_deploy_hy2: '部署 Hy2 节点',
  node_traffic_cap: '节点流量上限',
  node_update_group: '节点分组标签',
  logs_clear: '清空日志',
};

function getAuditActionLabel(action) {
  const key = String(action || '').trim();
  return AUDIT_ACTION_LABELS[key] || key || '-';
}

// 日志
router.get('/logs', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const rawType = String(req.query.type || 'all').trim();
  const type = ['system', 'user', 'all'].includes(rawType) ? rawType : 'all';
  const search = String(req.query.search || '').trim();
  const limit = 50;
  const offset = (page - 1) * limit;
  const data = db.getAuditLogs(limit, offset, type, { search });
  // 返回原始纯文本（前端使用 textContent 渲染，避免双重转义出 &quot; 等字符）
  if (data.rows) {
    data.rows = data.rows.map(r => ({
      ...r,
      action_label: getAuditActionLabel(r.action),
      created_at_display: formatDateTimeInTimeZone(r.created_at, 'Asia/Shanghai'),
    }));
  }
  const pages = Math.max(1, Math.ceil((data.total || 0) / limit));
  res.json({ ...data, type, page, limit, pages });
});

router.post('/logs/clear', (req, res) => {
  const rawType = String(req.body?.type || 'all').trim();
  const clearType = ['all', 'system', 'user'].includes(rawType) ? rawType : 'all';
  const result = db.clearAuditLogs(clearType);
  const labelMap = { all: '全部日志', system: '系统日志', user: '操作日志' };
  db.addAuditLog(req.user.id, 'logs_clear', `清空${labelMap[clearType] || '日志'} (${result?.changes ?? 0} 条)`, req.clientIp || req.ip);
  res.json({ ok: true, cleared: result?.changes ?? 0, type: clearType });
});

// 通知
router.post('/notify/config', (req, res) => {
  const { token, chatId } = req.body;
  if (token) db.setSetting('tg_bot_token', token);
  if (chatId) db.setSetting('tg_chat_id', chatId);
  res.json({ ok: true });
});

router.post('/notify/test', async (req, res) => {
  try {
    const { send } = require('../../services/notify');
    await send('🔔 测试通知 - 来自大姨子的后台');
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

function buildSmtpTestEmail({ fromName, fromEmail, host, port, sentAt }) {
  const safeSender = fromName ? `${fromName} <${fromEmail}>` : fromEmail;
  const text = [
    '您好：',
    '',
    '这是一封系统发信配置确认邮件，用于验证当前 SMTP 通道、发件人地址与签名配置是否正常工作。',
    '',
    `发件人：${safeSender}`,
    `发信服务器：${host}:${port}`,
    `发送时间：${sentAt} (UTC+8)`,
    '',
    '收到此邮件说明发信链路运行正常，无需回复本邮件。',
  ].join('\n');

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;max-width:560px;margin:20px auto;padding:24px;border:1px solid #e5e7eb;border-radius:8px;color:#111827;line-height:1.6;">
  <p style="margin:0 0 12px;font-size:15px;font-weight:600;">发信服务配置确认</p>
  <p style="margin:0 0 16px;font-size:14px;color:#374151;">这是一封系统发信配置确认邮件，用于验证当前 SMTP 通道、发件人地址与签名配置是否正常工作。</p>
  <div style="margin:16px 0;padding:14px 16px;background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;font-size:13px;color:#374151;">
    <p style="margin:0 0 6px;"><strong>发件人：</strong>${escapeHtml(safeSender)}</p>
    <p style="margin:0 0 6px;"><strong>发信服务器：</strong>${escapeHtml(host)}:${escapeHtml(String(port))}</p>
    <p style="margin:0;"><strong>发送时间：</strong>${escapeHtml(sentAt)} (UTC+8)</p>
  </div>
  <p style="margin:12px 0 0;font-size:12px;color:#6b7280;">收到此邮件说明发信链路运行正常，无需回复本邮件。</p>
</div>`;

  return {
    subject: '发信服务连通性确认通知',
    text,
    html,
  };
}

router.post('/smtp/config', (req, res) => {
  try {
    const enabled = req.body?.enabled === true || req.body?.enabled === 'true';
    const secure = req.body?.secure === true || req.body?.secure === 'true';
    const host = String(req.body?.host || '').trim();
    const user = String(req.body?.user || '').trim();
    const fromName = String(req.body?.fromName || '').trim().slice(0, 64) || DEFAULT_FROM_NAME;
    const fromEmail = String(req.body?.fromEmail || '').trim();
    const rawPort = String(req.body?.port ?? '').trim();
    const port = rawPort === '' ? 587 : Number(rawPort);
    const pass = String(req.body?.pass || '');

    if (rawPort !== '' && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
      return res.status(400).json({ ok: false, error: 'SMTP 端口必须为 1-65535 的整数' });
    }

    if (enabled) {
      if (!host) return res.status(400).json({ ok: false, error: 'SMTP 主机不能为空' });
      if (!user) return res.status(400).json({ ok: false, error: 'SMTP 用户名不能为空' });
      if (!fromEmail || !isValidEmail(fromEmail)) {
        return res.status(400).json({ ok: false, error: '发件邮箱格式不正确' });
      }
      if (port === 465 && !secure) {
        return res.status(400).json({ ok: false, error: '465 端口通常需要启用 SSL/TLS，请勾选使用 SSL/TLS' });
      }
      if (port === 587 && secure) {
        return res.status(400).json({ ok: false, error: '587 端口为 STARTTLS 端口，请取消勾选直接 SSL/TLS' });
      }
      const hasSavedPass = Boolean(decrypt(db.getSetting('smtp_pass')));
      if (!pass && !hasSavedPass) {
        return res.status(400).json({ ok: false, error: '首次启用 SMTP 必须填写密码' });
      }
    } else if (fromEmail && !isValidEmail(fromEmail)) {
      return res.status(400).json({ ok: false, error: '发件邮箱格式不正确' });
    }

    db.setSetting('smtp_enabled', enabled ? 'true' : 'false');
    db.setSetting('smtp_host', host);
    db.setSetting('smtp_port', String(port));
    db.setSetting('smtp_secure', secure ? 'true' : 'false');
    db.setSetting('smtp_user', user);
    db.setSetting('smtp_from_name', fromName);
    db.setSetting('smtp_from_email', fromEmail);
    if (pass) db.setSetting('smtp_pass', encrypt(pass));
    db.addAuditLog(req.user.id, 'smtp_config_update', '更新 SMTP 配置', req.clientIp || req.ip);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: '保存 SMTP 配置失败' });
  }
});

router.post('/smtp/test', async (req, res) => {
  try {
    const to = String(req.body?.to || '').trim();
    if (!isValidEmail(to)) {
      return res.status(400).json({ ok: false, error: '请输入有效的测试收件邮箱' });
    }
    const cfg = getConfig();
    if (!cfg.enabled || !cfg.host || !cfg.user || !cfg.pass) {
      return res.status(400).json({ ok: false, error: 'SMTP 未启用或配置不完整，请先保存完整配置' });
    }
    const sentAt = formatDateTimeInTimeZone(new Date());
    const mail = buildSmtpTestEmail({
      fromName: cfg.fromName,
      fromEmail: cfg.fromEmail || cfg.user,
      host: cfg.host,
      port: cfg.port,
      sentAt,
    });
    await sendMail({
      to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    });
    db.addAuditLog(req.user.id, 'smtp_test_send', `发送 SMTP 测试邮件到 ${to}`, req.clientIp || req.ip);
    return res.json({ ok: true });
  } catch (err) {
    return res.json({ ok: false, error: err.message || '测试发送失败' });
  }
});

router.post('/notify/event', (req, res) => {
  const { key, enabled } = req.body;
  const allowedEvents = [
    'tg_on_node_down', 'tg_on_node_blocked', 'tg_on_rotate',
    'tg_on_abuse', 'tg_on_traffic', 'tg_on_register', 'tg_on_deploy',
    'tg_on_ops',
  ];
  if (key && allowedEvents.includes(key)) {
    db.setSetting(key, enabled ? 'true' : 'false');
  }
  res.json({ ok: true });
});

// 公告 & 限制
router.post('/announcement', (req, res) => {
  db.setSetting('announcement', req.body.text || '');
  res.json({ ok: true });
});

router.post('/max-users', (req, res) => {
  db.setSetting('max_users', String(parseInt(req.body.max) || 0));
  res.json({ ok: true });
});

// 注册开关
router.post('/registration-open', (req, res) => {
  const open = req.body.open === true || req.body.open === 'true';
  db.setSetting('registration_open', open ? 'true' : 'false');
  db.addAuditLog(req.user.id, 'registration_toggle', open ? '开放注册' : '关闭注册', req.clientIp || req.ip);
  res.json({ ok: true, open });
});

router.post('/invite-registration-open', (req, res) => {
  const open = req.body?.open === true || req.body?.open === 'true';
  db.setSetting('invite_registration_enabled', open ? 'true' : 'false');
  db.addAuditLog(req.user.id, 'invite_registration_toggle', open ? '开启邀请码注册（仅限邮箱注册）' : '关闭邀请码注册', req.clientIp || req.ip);
  res.json({ ok: true, open });
});

router.post('/invite-price', (req, res) => {
  const raw = String(req.body?.priceGb ?? '').trim();
  const num = Number(raw);
  if (!raw || !Number.isFinite(num) || num <= 0 || num > 100000) {
    return res.status(400).json({ ok: false, error: '邀请码兑换价格必须为 0 ~ 100000 GB 的正数' });
  }
  const cleanPrice = Math.round(num * 100) / 100;
  db.setSetting('invite_code_price_gb', String(cleanPrice));
  db.addAuditLog(req.user.id, 'invite_price_update', `设置邀请码兑换价格: ${cleanPrice} GB`, req.clientIp || req.ip);
  return res.json({ ok: true, priceGb: cleanPrice });
});

router.post('/auto-delete-unbound-tg', (req, res) => {
  const open = req.body.open === true || req.body.open === 'true';
  db.setSetting('auto_delete_unbound_tg_enabled', open ? 'true' : 'false');
  db.addAuditLog(req.user.id, 'auto_delete_unbound_tg_toggle', open ? '开启未绑定TG自动删除' : '关闭未绑定TG自动删除', req.clientIp || req.ip);
  res.json({ ok: true, open });
});

router.post('/nodeloc-registration-open', (req, res) => {
  const open = req.body.open === true || req.body.open === 'true';
  db.setSetting('nodeloc_registration_open', open ? 'true' : 'false');
  db.addAuditLog(req.user.id, 'nodeloc_registration_toggle', open ? '开放 NodeLoc 注册' : '关闭 NodeLoc 注册', req.clientIp || req.ip);
  res.json({ ok: true, open });
});

router.post('/nodeloc-login-open', (req, res) => {
  const open = req.body.open === true || req.body.open === 'true';
  db.setSetting('nodeloc_login_open', open ? 'true' : 'false');
  db.addAuditLog(req.user.id, 'nodeloc_login_toggle', open ? '开启 NodeLoc 登录' : '隐藏 NodeLoc 登录', req.clientIp || req.ip);
  res.json({ ok: true, open });
});

// 允许注册的邮箱后缀
router.post('/allowed-email-domains', (req, res) => {
  const raw = String(req.body.domains || '').trim();
  const domains = raw.split(/[,，\s]+/).map(d => d.replace(/^@/, '').trim().toLowerCase()).filter(Boolean).join(',');
  db.setSetting('allowed_email_domains', domains);
  db.addAuditLog(req.user.id, 'allowed_email_domains', domains || '不限制', req.clientIp || req.ip);
  res.json({ ok: true });
});

// 订阅访问
router.get('/sub-access/:userId', (req, res) => {
  const userId = parseIntId(req.params.userId);
  if (!userId) return res.status(400).json({ error: '参数错误' });
  const hours = parseInt(req.query.hours) || 24;
  const rows = db.getSubAccessIPs(userId, hours).map((r) => ({
    ...r,
    last_access_display: formatDateTimeInTimeZone(r.last_access, 'Asia/Shanghai'),
  }));
  res.json(rows);
});

// 订阅统计
router.get('/sub-stats', (req, res) => {
  const hours = parseInt(req.query.hours) || 24;
  const page = parseInt(req.query.page) || 1;
  const sortRaw = String(req.query.sort || 'request');
  const onlyHigh = req.query.high === '1';
  const search = String(req.query.q || '').trim().slice(0, 64);
  const cacheKey = `sub-stats:${hours}:${page}:${sortRaw}:${onlyHigh ? 1 : 0}:${search}`;
  const cached = getCachedAdminStats(cacheKey);
  if (cached) return res.json(cached);
  const limit = 20;
  const offset = (page - 1) * limit;
  const sortMap = {
    count: 'request',
    request: 'request',
    success: 'success',
    deny: 'deny',
    ip: 'ip',
    ua: 'ua',
    last: 'last',
    ok_rate: 'ok_rate',
  };
  const sort = sortMap[sortRaw] || 'request';

  const data = db.getSubAccessStatsV2(hours, limit, offset, onlyHigh, sort, search);
  if (Array.isArray(data?.overview?.top_invalid_tokens)) {
    data.overview.top_invalid_tokens = data.overview.top_invalid_tokens.map((item) => ({
      ...item,
      last_access_display: formatDateTimeInTimeZone(item.last_access, 'Asia/Shanghai'),
    }));
  }
  const hasV2Data = (data.total || 0) > 0 || Boolean(search) || Number(data?.overview?.total_requests || 0) > 0;
  if (Array.isArray(data.data)) {
    data.data = data.data.map((r) => ({
      ...r,
      last_access_display: formatDateTimeInTimeZone(r.last_access, 'Asia/Shanghai'),
      source: 'event',
    }));
  }

  if (hasV2Data) {
    const pages = Math.max(1, Math.ceil((data.total || 0) / limit));
    const payload = { ...data, page, limit, pages, source: 'event' };
    setCachedAdminStats(cacheKey, payload);
    return res.json(payload);
  }

  // 兼容旧数据：若新事件表暂无数据，回退到 sub_access_log 统计
  const legacySort = sortRaw === 'ip' ? 'ip' : (sortRaw === 'last' ? 'last' : 'count');
  const legacy = db.getSubAccessStats(hours, limit, offset, onlyHigh, legacySort);
  if (Array.isArray(legacy.data)) {
    legacy.data = legacy.data.map((r) => ({
      ...r,
      request_count: r.pull_count || 0,
      ok_count: r.pull_count || 0,
      deny_count: 0,
      ok_rate: r.pull_count > 0 ? 100 : 0,
      deny_rate: 0,
      deny_ratio: 0,
      ua_count: 0,
      top_deny_reason: '',
      source: 'legacy',
      last_access_display: formatDateTimeInTimeZone(r.last_access, 'Asia/Shanghai'),
    }));
  }
  const pages = Math.max(1, Math.ceil((legacy.total || 0) / limit));
  const legacyTotalRequests = (legacy.data || []).reduce((s, x) => s + Number(x.request_count || 0), 0);
  const payload = {
    ...legacy,
    page,
    limit,
    pages,
    source: 'legacy',
    overview: {
      total_requests: legacyTotalRequests,
      allow_requests: legacyTotalRequests,
      deny_requests: 0,
      allow_rate: legacyTotalRequests > 0 ? 100 : 0,
      deny_rate: 0,
      user_count: Number(legacy.total || 0),
      denied_user_count: 0,
      deny_reasons: [],
    },
  };
  setCachedAdminStats(cacheKey, payload);
  return res.json(payload);
});

router.get('/sub-stats/:userId/detail', (req, res) => {
  const userId = parseIntId(req.params.userId);
  if (!userId) return res.status(400).json({ error: '参数错误' });
  const hours = parseInt(req.query.hours) || 24;
  const cacheKey = `sub-stats-detail:${userId}:${hours}`;
  const cached = getCachedAdminStats(cacheKey);
  if (cached) return res.json(cached);
  const detail = db.getSubAccessUserDetailV2(userId, hours);
  let userStatus = null;
  try {
    const u = typeof db.getUserById === 'function' ? db.getUserById(userId) : null;
    if (u) {
      userStatus = {
        id: u.id,
        username: u.username || '',
        is_frozen: !!u.is_frozen,
        is_blocked: !!u.is_blocked,
        is_admin: !!u.is_admin,
      };
    }
  } catch (_) { /* 测试或精简 mock 环境忽略 */ }
  const hasV2Data = Number(detail?.summary?.request_count || 0) > 0;
  if (hasV2Data) {
    const payload = {
      ...detail,
      user: userStatus,
      source: 'event',
      summary: {
        ...detail.summary,
        last_access_display: formatDateTimeInTimeZone(detail.summary?.last_access, 'Asia/Shanghai'),
      },
      ips: (detail.ips || []).map((r) => ({
        ...r,
        last_access_display: formatDateTimeInTimeZone(r.last_access, 'Asia/Shanghai'),
      })),
      reasons: (detail.reasons || []).map((r) => ({
        ...r,
        last_access_display: formatDateTimeInTimeZone(r.last_access, 'Asia/Shanghai'),
      })),
      timeline: (detail.timeline || []).map((r) => ({
        ...r,
        time_display: formatDateTimeInTimeZone(r.time, 'Asia/Shanghai'),
      })),
    };
    setCachedAdminStats(cacheKey, payload);
    return res.json(payload);
  }

  // 兼容旧数据
  const legacy = db.getSubAccessUserDetail(userId, hours);
  const legacyReqCount = (legacy.ips || []).reduce((sum, r) => sum + Number(r.count || 0), 0);
  const legacyLastAccess = legacy.timeline?.[0]?.time || legacy.ips?.[0]?.last_access || null;
  const payload = {
    source: 'legacy',
    summary: {
      request_count: legacyReqCount,
      ok_count: legacyReqCount,
      deny_count: 0,
      ok_rate: legacyReqCount > 0 ? 100 : 0,
      deny_rate: 0,
      ip_count: (legacy.ips || []).length,
      ua_count: (legacy.uas || []).length,
      risk_level: 'low',
      last_access: legacyLastAccess,
      last_access_display: formatDateTimeInTimeZone(legacyLastAccess, 'Asia/Shanghai'),
    },
    ips: (legacy.ips || []).map((r) => ({
      ...r,
      ok_count: r.count || 0,
      deny_count: 0,
      last_access_display: formatDateTimeInTimeZone(r.last_access, 'Asia/Shanghai'),
    })),
    uas: (legacy.uas || []).map((r) => ({
      ...r,
      ok_count: r.count || 0,
      deny_count: 0,
    })),
    reasons: [],
    routes: [],
    timeline: (legacy.timeline || []).map((r) => ({
      ...r,
      route: String(r.ua || '').toLowerCase().includes('clash') ? 'sub' : 'sub',
      result: 'allow',
      reason: 'legacy_ok',
      http_status: 200,
      client_type: '',
      time_display: formatDateTimeInTimeZone(r.time, 'Asia/Shanghai'),
    })),
  };
  setCachedAdminStats(cacheKey, payload);
  return res.json(payload);
});

// 并发多节点观察（安全中心）
router.get('/security/multi-node-observe', (req, res) => {
  const hours = Math.max(1, parseInt(req.query.hours, 10) || 24);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = 20;
  const offset = (page - 1) * limit;
  const overview = db.getUserMultiNodeObserveOverview(hours) || {};
  const rowsData = db.getUserMultiNodeObserveEvents(hours, limit, offset) || { total: 0, rows: [] };
  const nodeNameMap = new Map();
  try {
    const allNodes = typeof db.getAllNodes === 'function' ? db.getAllNodes() : [];
    for (const n of (allNodes || [])) {
      nodeNameMap.set(String(n.id), n.name || ('#' + n.id));
    }
  } catch (_) { /* 忽略 */ }
  const total = Number(rowsData.total || 0);
  const parsed = (rowsData.rows || []).map((r) => {
    const nodeCount = Number(r.node_count || 0);
    const nodes = String(r.nodes_sample || '').split(',').map((x) => x.trim()).filter(Boolean);
    const nodeNames = nodes.map((id) => nodeNameMap.get(id) || id);
    const riskLevel = nodeCount >= 4 ? 'high' : 'mid';
    const totalTrafficBytes = Number(r.total_traffic_bytes || 0);
    const totalTrafficMb = (totalTrafficBytes / 1048576).toFixed(1);
    return {
      id: r.id,
      time: r.created_at,
      time_display: formatDateTimeInTimeZone(r.created_at, 'Asia/Shanghai', true),
      detail: `用户#${r.user_id} user=${r.username || '-'} window=${r.window_seconds || 0}s nodes=${nodeCount} traffic=${totalTrafficMb}MB sample=[${String(r.nodes_sample || '')}]`,
      user_id: Number(r.user_id || 0) || null,
      username: r.username || '',
      node_count: nodeCount,
      nodes,
      node_names: nodeNames,
      risk_level: riskLevel,
      window_seconds: Number(r.window_seconds || 0),
      total_traffic_bytes: totalTrafficBytes,
      total_traffic_mb: totalTrafficMb,
    };
  });
  const pages = Math.max(1, Math.ceil(total / limit));

  res.json({
    data: parsed,
    total,
    page,
    limit,
    pages,
    overview: {
      total_events: Number(overview.total_events || 0),
      user_count: Number(overview.user_count || 0),
      avg_node_count: Number(overview.avg_node_count || 0),
      high_count: Number(overview.high_count || 0),
      mid_count: Number(overview.mid_count || 0),
      low_count: 0,
      avg_traffic_bytes: Number(overview.avg_traffic_bytes || 0),
      max_traffic_bytes: Number(overview.max_traffic_bytes || 0),
    },
  });
});

// 自动化运维配置
const AUTOMATION_DEFAULTS = {
  auto_restart_xray: 'true',
  auto_restart_max: '2',
  resource_alert_disk: '90',
  resource_alert_mem: '90',
  resource_alert_load: '2',
  resource_alert_cooldown: '60',
  traffic_exceed_action: 'notify',
  traffic_exceed_threshold_gb: '20',
  traffic_exceed_hard_limit_gb: '50',
  auto_freeze_no_checkin_enabled: 'false',
  auto_freeze_no_checkin_days: '30',
  auto_freeze_traffic_enabled: 'false',
  traffic_alert_enabled: 'false',
  traffic_alert_threshold_gb: '100',
};

router.get('/automation-config', (req, res) => {
  const cfg = {};
  for (const [k, defVal] of Object.entries(AUTOMATION_DEFAULTS)) {
    const raw = db.getSetting(k);
    cfg[k] = (raw !== undefined && raw !== null && raw !== '') ? raw : defVal;
  }
  // OPS API Key 只显示前 8 位
  const opsKey = process.env.OPS_API_KEY || '';
  cfg.ops_api_key_preview = opsKey ? opsKey.slice(0, 8) + '...' : '未配置';
  cfg.ops_api_key_configured = !!opsKey;
  res.json(cfg);
});

router.post('/automation-config', (req, res) => {
  try {
    const validators = {
      auto_restart_xray: v => v === 'true' || v === 'false' ? v : null,
      auto_restart_max: v => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n <= 10 ? String(n) : null; },
      resource_alert_disk: v => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 && n <= 100 ? String(n) : null; },
      resource_alert_mem: v => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 && n <= 100 ? String(n) : null; },
      resource_alert_load: v => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 && n <= 100 ? String(n) : null; },
      resource_alert_cooldown: v => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 1 && n <= 1440 ? String(n) : null; },
      traffic_exceed_action: v => v === 'notify' || v === 'freeze' ? v : null,
      traffic_exceed_threshold_gb: v => { const n = parseFloat(v); return Number.isFinite(n) && n >= 1 && n <= 10000 ? String(n) : null; },
      traffic_exceed_hard_limit_gb: v => { const n = parseFloat(v); return Number.isFinite(n) && n >= 1 && n <= 10000 ? String(n) : null; },
      auto_freeze_no_checkin_enabled: v => v === 'true' || v === 'false' ? v : null,
      auto_freeze_no_checkin_days: v => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 1 && n <= 365 ? String(n) : null; },
      auto_freeze_traffic_enabled: v => v === 'true' || v === 'false' ? v : null,
      traffic_alert_enabled: v => v === 'true' || v === 'false' ? v : null,
      traffic_alert_threshold_gb: v => { const n = parseFloat(v); return Number.isFinite(n) && n >= 1 && n <= 10000 ? String(n) : null; },
    };

    const nextValues = {};
    for (const [k, v] of Object.entries(req.body || {})) {
      const validate = validators[k];
      if (!validate) continue;
      const safe = validate(String(v));
      if (safe !== null) nextValues[k] = safe;
    }

    const effAction = nextValues.traffic_exceed_action ?? db.getSetting('traffic_exceed_action') ?? AUTOMATION_DEFAULTS.traffic_exceed_action;
    const effFreeze = nextValues.auto_freeze_traffic_enabled ?? db.getSetting('auto_freeze_traffic_enabled') ?? AUTOMATION_DEFAULTS.auto_freeze_traffic_enabled;
    const effThresh = parseFloat(nextValues.traffic_exceed_threshold_gb ?? db.getSetting('traffic_exceed_threshold_gb') ?? AUTOMATION_DEFAULTS.traffic_exceed_threshold_gb);
    const effHard = parseFloat(nextValues.traffic_exceed_hard_limit_gb ?? db.getSetting('traffic_exceed_hard_limit_gb') ?? AUTOMATION_DEFAULTS.traffic_exceed_hard_limit_gb);
    if (effFreeze === 'true' && effAction === 'notify' && Number.isFinite(effThresh) && Number.isFinite(effHard) && effHard < effThresh) {
      return res.status(400).json({ ok: false, error: '硬上限不能小于告警阈值' });
    }

    for (const [k, safe] of Object.entries(nextValues)) {
      db.setSetting(k, safe);
    }
    try { require('../../services/health').invalidateAutomationSettingsCache(); } catch (_) {}
    db.addAuditLog(req.user.id, 'automation_config', '更新自动化运维配置', req.clientIp || req.ip);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

// Agent 批量更新（管理面板入口）
router.post('/agents/update-all', async (req, res) => {
  try {
    const agentWs = require('../../services/agent-ws');
    const agents = agentWs.getConnectedAgents();
    if (agents.length === 0) {
      return res.json({ ok: true, total: 0, successCount: 0, results: [] });
    }
    const results = [];
    for (const agent of agents) {
      try {
        const result = await agentWs.sendCommand(agent.nodeId, { type: 'self_update' });
        results.push({ nodeId: agent.nodeId, nodeName: agent.nodeName, ...result });
      } catch (err) {
        results.push({ nodeId: agent.nodeId, nodeName: agent.nodeName, success: false, error: 'Command failed' });
      }
    }
    const successCount = results.filter(r => r.success).length;
    db.addAuditLog(req.user.id, 'agent_update_all', `批量更新 Agent: ${successCount}/${agents.length} 成功`, req.clientIp || req.ip);
    res.json({ ok: true, total: agents.length, successCount, results });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

// 用户组重置周期配置
router.get('/group-reset-config', (req, res) => {
  const defaults = [[1,7],[1,15],[1,0],[0,0]];
  const cfg = [];
  for (let i = 0; i <= 3; i++) {
    const uRaw = parseInt(db.getSetting(`group_${i}_uuid_days`));
    const sRaw = parseInt(db.getSetting(`group_${i}_sub_days`));
    cfg.push({
      level: i,
      uuid_days: Number.isFinite(uRaw) ? uRaw : defaults[i][0],
      sub_days: Number.isFinite(sRaw) ? sRaw : defaults[i][1],
    });
  }
  const portRaw = parseInt(db.getSetting('port_rotate_days'));
  const port_rotate_days = Number.isFinite(portRaw) ? portRaw : 0;
  res.json({ ok: true, groups: cfg, port_rotate_days });
});

router.post('/group-reset-config', (req, res) => {
  const { groups, port_rotate_days } = req.body;
  if (!Array.isArray(groups) || groups.length !== 4) return res.status(400).json({ error: '参数错误' });
  for (let i = 0; i <= 3; i++) {
    const g = groups[i];
    const uuid = Math.max(0, Math.min(365, parseInt(g.uuid_days) || 0));
    const sub = Math.max(0, Math.min(365, parseInt(g.sub_days) || 0));
    db.setSetting(`group_${i}_uuid_days`, String(uuid));
    db.setSetting(`group_${i}_sub_days`, String(sub));
  }
  if (port_rotate_days !== undefined) {
    const pd = Math.max(0, Math.min(365, parseInt(port_rotate_days) || 0));
    db.setSetting('port_rotate_days', String(pd));
  }
  db.addAuditLog(req.user.id, 'group_reset_config', '更新用户组重置周期配置', req.clientIp || req.ip);
  res.json({ ok: true });
});

// 风控配置
const GUARD_KEYS = [
  { key: 'guard_mode', default: 'off' },
  { key: 'guard_token_window_ms', default: '60000' },
  { key: 'guard_token_max_req', default: '20' },
  { key: 'guard_token_ban_ms', default: '900000' },
  { key: 'guard_behavior_window_ms', default: '120000' },
  { key: 'guard_behavior_max_ips', default: '6' },
  { key: 'guard_behavior_max_uas', default: '4' },
  { key: 'guard_auto_reset_ua_24h_limit', default: '0' },
  { key: 'guard_ua_allowlist', default: '' },
  { key: 'guard_notify_user_tg', default: 'true' },
];

router.get('/guard-config', (req, res) => {
  const cfg = {};
  for (const g of GUARD_KEYS) cfg[g.key] = db.getSetting(g.key) ?? g.default;
  res.json({ ok: true, config: cfg });
});

router.post('/guard-config', (req, res) => {
  const { config } = req.body;
  if (!config || typeof config !== 'object') return res.status(400).json({ error: '参数错误' });
  const allowed = ['off', 'observe', 'enforce'];
  if (config.guard_mode && !allowed.includes(config.guard_mode)) return res.status(400).json({ error: '无效模式' });
  for (const g of GUARD_KEYS) {
    if (config[g.key] !== undefined) db.setSetting(g.key, String(config[g.key]));
  }
  try { require('../subscription').reloadSubGuard(); } catch (_) {}
  db.addAuditLog(req.user.id, 'guard_config', '更新风控配置', req.clientIp || req.ip);
  res.json({ ok: true });
});

// 订阅协议可见性
router.post('/sub-visibility', (req, res) => {
  const { vless, ss, hy2 } = req.body;
  db.setSetting('sub_visible_vless', vless ? 'true' : 'false');
  db.setSetting('sub_visible_ss', ss ? 'true' : 'false');
  db.setSetting('sub_visible_hy2', hy2 ? 'true' : 'false');
  db.addAuditLog(req.user.id, 'sub_visibility', `订阅可见性: VLESS=${!!vless} SS=${!!ss} Hy2=${!!hy2}`, req.clientIp || req.ip);
  res.json({ ok: true });
});

module.exports = router;
