const db = require('./database');
const logger = require('./logger');
const { formatDateTimeInTimeZone, toSqlUtc } = require('../utils/time');

const SUB_GUARD_NOTIFY_WINDOW_MS = 24 * 60 * 60 * 1000;
const SUB_GUARD_NOTIFY_CACHE_MAX = 10000;
const _subGuardNotifyCache = new Map();

function trimSubGuardCache(now = Date.now()) {
  for (const [k, ts] of _subGuardNotifyCache) {
    if (now - ts >= SUB_GUARD_NOTIFY_WINDOW_MS) _subGuardNotifyCache.delete(k);
  }
  if (_subGuardNotifyCache.size <= SUB_GUARD_NOTIFY_CACHE_MAX) return;
  const sorted = [..._subGuardNotifyCache.entries()].sort((a, b) => a[1] - b[1]);
  const removeCount = _subGuardNotifyCache.size - SUB_GUARD_NOTIFY_CACHE_MAX;
  for (let i = 0; i < removeCount; i++) _subGuardNotifyCache.delete(sorted[i][0]);
}

function getSubGuardSettingsSnapshot() {
  const s = (k, def) => {
    try { return db.getSetting(k) ?? def; } catch (_) { return def; }
  };
  const mode = String(s('guard_mode', 'off') || 'off');
  const winSec = Math.max(1, Math.round((parseInt(s('guard_token_window_ms', '60000'), 10) || 60000) / 1000));
  const maxReq = Math.max(1, parseInt(s('guard_token_max_req', '20'), 10) || 20);
  const banMin = Math.max(1, Math.round((parseInt(s('guard_token_ban_ms', '900000'), 10) || 900000) / 60000));
  const autoReset = Math.max(0, parseInt(s('guard_auto_reset_ua_24h_limit', '0'), 10) || 0);
  return { mode, winSec, maxReq, banMin, autoReset };
}

function buildSubGuardRuleLines(snapshot = getSubGuardSettingsSnapshot()) {
  const { mode, winSec, maxReq, banMin, autoReset } = snapshot;
  const modeText = mode === 'enforce'
    ? '拦截非代理软件请求'
    : (mode === 'observe' ? '仅记录未知客户端（不拦截）' : '不拦截客户端类型');
  const rateText = (winSec === 60 ? '每分钟' : ('每 ' + winSec + ' 秒')) + '最多拉取 ' + maxReq + ' 次（超限临时封 ' + banMin + ' 分钟）';
  const resetText = autoReset > 0
    ? ('24h 内出现第 ' + (autoReset + 1) + ' 个客户端自动重置订阅和 UUID')
    : '24h 不自动重置订阅';
  return [modeText, rateText, resetText];
}

function formatSubGuardTriggerReason(reasonKey, snapshot = getSubGuardSettingsSnapshot()) {
  const { banMin } = snapshot;
  switch (reasonKey) {
    case 'token_auto_reset_ua':
      return '在 24 小时内使用客户端数量超出上限，原订阅链接及节点凭据已自动重置';
    case 'token_abuse_detected':
      return '短时间内存在高频切换行为，已触发临时保护（约 ' + banMin + ' 分钟后自动恢复）';
    case 'token_rate_limited':
    case 'ip_rate_limited':
    case 'token_temporarily_blocked':
    default:
      return '短时间内拉取频率过高，已触发临时限流保护（约 ' + banMin + ' 分钟后自动恢复）';
  }
}

function nowShanghaiText() {
  return formatDateTimeInTimeZone(new Date(), 'Asia/Shanghai', true);
}

function getConfig() {
  const token = db.getSetting('tg_bot_token');
  const chatId = db.getSetting('tg_chat_id');
  return (token && chatId) ? { token, chatId } : null;
}

function escTg(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 给 fetch 调用加统一超时（默认 8s），避免 TG API 长时间无响应阻塞
const TG_FETCH_TIMEOUT_MS = 8000;
async function tgFetch(url, init) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TG_FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally { clearTimeout(timer); }
}

async function send(text) {
  const cfg = getConfig();
  if (!cfg) return;
  try {
    const res = await tgFetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.chatId, text, parse_mode: 'HTML' })
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      logger.warn({ status: res.status, body }, 'TG send failed');
    }
  } catch (e) { logger.error({ err: e.message }, 'TG send error'); }
}

async function sendToUser(telegramId, text) {
  // 直接发给指定 TG 用户（使用环境变量 TG_BOT_TOKEN 或数据库配置）
  const token = process.env.TG_BOT_TOKEN || db.getSetting('tg_bot_token');
  if (!token || !telegramId) return false;
  try {
    const res = await tgFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: telegramId, text, parse_mode: 'HTML' })
    });
    const data = await res.json();
    if (!data.ok) {
      logger.warn({ telegramId, desc: data.description }, 'TG sendToUser failed');
      return false;
    }
    return true;
  } catch (e) {
    logger.warn({ err: e.message, telegramId }, 'TG sendToUser error');
    return false;
  }
}

// 通知类型
const notify = {
  nodeDown(nodeName) {
    if (db.getSetting('tg_on_node_down') !== 'true') return Promise.resolve();
    return send(`🔴 <b>节点离线</b>\n节点: ${escTg(nodeName)}\n时间: ${nowShanghaiText()}`).catch(() => {});
  },
  nodeUp(nodeName) {
    // 恢复通知复用 node_down 开关：关心掉线则同时关心恢复
    if (db.getSetting('tg_on_node_down') !== 'true') return Promise.resolve();
    return send(`🟢 <b>节点恢复</b>\n节点: ${escTg(nodeName)}\n时间: ${nowShanghaiText()}`).catch(() => {});
  },
  nodeBlocked(nodeName, action) {
    if (db.getSetting('tg_on_node_blocked') !== 'true') return Promise.resolve();
    return send(`🧱 <b>节点疑似被墙</b>\n节点: ${escTg(nodeName)}\n动作: ${escTg(action || '等待处理')}\n时间: ${nowShanghaiText()}`).catch(() => {});
  },
  nodeIpChanged(nodeName, oldIp, newIp) {
    // 复用节点离线开关：关心节点状态则同时关心 IP 变更
    if (db.getSetting('tg_on_node_down') !== 'true') return Promise.resolve();
    return send(`🔁 <b>节点IP已自动修正</b>\n节点: ${escTg(nodeName)}\n旧IP: ${escTg(oldIp)}\n新IP: ${escTg(newIp)}\n时间: ${nowShanghaiText()}`).catch(() => {});
  },
  rotate(result) {
    if (db.getSetting('tg_on_rotate') !== 'true') return Promise.resolve();
    return send(`🔄 <b>自动轮换完成</b>\n节点同步: ✅${result.success} ❌${result.failed}\nUUID重置: ${result.uuidCount}\n订阅重置: ${result.tokenCount}`).catch(() => {});
  },
  abuse(username, ipCount) {
    if (db.getSetting('tg_on_abuse') !== 'true') return Promise.resolve();
    return send(`⚠️ <b>订阅异常</b>\n用户: ${escTg(username)}\n${ipCount} 个不同 IP 拉取订阅`).catch(() => {});
  },
  trafficExceed(username, bytes) {
    if (db.getSetting('tg_on_traffic') !== 'true') return Promise.resolve();
    const gb = (bytes / 1073741824).toFixed(2);
    return send(`📊 <b>流量超标</b>\n用户: ${escTg(username)}\n今日已用: ${gb} GB`).catch(() => {});
  },
  userRegister(username, profile) {
    if (db.getSetting('tg_on_register') !== 'true') return Promise.resolve();
    const total = db.getUserCount();
    const { getGroupLabel } = require('../utils/userGroup');
    const lv = profile?.trust_level ?? 0;
    let msg = `👤 <b>新用户注册</b>\n`;
    msg += `用户名: ${escTg(username)}\n`;
    if (profile?.name && profile.name !== username) msg += `昵称: ${escTg(profile.name)}\n`;
    msg += `用户组: ${escTg(getGroupLabel(lv))}\n`;
    msg += `总用户: ${total}\n`;
    msg += `时间: ${nowShanghaiText()}`;
    return send(msg).catch(() => {});
  },
  deploy(nodeName, success, detail) {
    if (db.getSetting('tg_on_deploy') !== 'true') return Promise.resolve();
    return send(`${success ? '✅' : '❌'} <b>节点部署${success ? '成功' : '失败'}</b>\n节点: ${escTg(nodeName)}\n${escTg(detail || '')}\n时间: ${nowShanghaiText()}`).catch(() => {});
  },
  ops(msg) {
    if (db.getSetting('tg_on_ops') !== 'true') return Promise.resolve();
    return send(msg).catch(() => {});
  },
  abuseAlert(nodeName, alertType, detail) {
    // 复用 ops 通知开关
    if (db.getSetting('tg_on_ops') !== 'true') return Promise.resolve();
    const typeLabel = {
      'high_conn_count': '⚡ 连接数异常',
      'traffic_spike': '📈 流量速率异常',
    }[alertType] || `⚠️ ${alertType}`;
    let msg = `🚨 <b>节点滥用告警</b>\n类型: ${typeLabel}\n节点: ${escTg(nodeName)}\n`;
    if (typeof detail === 'object') {
      if (detail.userId) msg += `用户ID: ${detail.userId}\n`;
      if (detail.totalConns) msg += `活跃连接: ${detail.totalConns}\n`;
      if (detail.rateMbps) msg += `速率: ${detail.rateMbps} Mbps\n`;
    }
    msg += `时间: ${nowShanghaiText()}`;
    return send(msg).catch(() => {});
  },
  // 给指定用户发流量预警（不走 ops 通道，发到用户私聊）
  async userTrafficAlert(user, usedGb) {
    if (!user || !user.telegram_id) return false;
    const text = `⚠️ <b>流量预警</b>\n\n您今日已用 <b>${usedGb.toFixed(2)} GB</b>，已超出预警阈值。\n\n如非本人使用，请尽快重置订阅。\n本人使用请忽略。`;
    return await sendToUser(user.telegram_id, text);
  },
  // 用户长期未签到即将删除注销预警通知（提前 1 天私聊预警）
  async warnNoCheckin(user, inactiveDays, deleteDays) {
    if (!user || !user.telegram_id) return false;
    const text = `⚠️ <b>账号即将注销预警</b>\n\n`
      + `亲爱的 <b>${escTg(user.username)}</b>：\n`
      + `系统检测到您已连续 <b>${inactiveDays} 天</b> 未在 Telegram 签到。\n\n`
      + `📌 <b>平台规则</b>：\n`
      + `根据平台保活规则，若连续 <b>${deleteDays} 天</b> 未签到，您的账号及节点订阅将在 <b>明日凌晨</b> 被系统自动注销清理。\n\n`
      + `💡 <b>如何保留账号？</b>\n`
      + `无需繁琐操作，直接在此处回复发送：<code>/checkin</code> 即可立即完成签到并重置保活周期！`;
    return await sendToUser(user.telegram_id, text);
  },
  // 订阅风控触发通知（仅 429 与 24h 多客户端重置，24h 内全账号最多通知 1 次，不暴露用户名/IP/UA）
  async userSubGuardAlert(user, reasonKey, opts = {}) {
    if (!user || !user.id || !user.telegram_id || user.is_blocked) return false;
    try {
      if (db.getSetting('guard_notify_user_tg') === 'false') return false;
      const botToken = process.env.TG_BOT_TOKEN || db.getSetting('tg_bot_token');
      if (!botToken) return false;
    } catch (_) {
      return false;
    }

    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const cacheKey = String(user.id);
    const cachedAt = _subGuardNotifyCache.get(cacheKey);
    if (cachedAt && now - cachedAt < SUB_GUARD_NOTIFY_WINDOW_MS) {
      return false;
    }

    // 跨重启持久化兜底检查（若真实 DB 存在 audit_log）
    try {
      const d = typeof db.getDb === 'function' ? db.getDb() : null;
      if (d) {
        const cutoffSql = toSqlUtc(new Date(now - SUB_GUARD_NOTIFY_WINDOW_MS));
        const recent = d.prepare(
          "SELECT 1 FROM audit_log WHERE user_id = ? AND action = 'sub_guard_user_tg_notify' AND created_at >= ? LIMIT 1"
        ).get(user.id, cutoffSql);
        if (recent) {
          _subGuardNotifyCache.set(cacheKey, now);
          trimSubGuardCache(now);
          return false;
        }
      }
    } catch (_) { /* 单元测试或无 audit_log 时忽略 */ }

    // 并发重入前先行占位，防止同秒多次 429 连发多条私聊
    _subGuardNotifyCache.set(cacheKey, now);
    trimSubGuardCache(now);

    const snapshot = getSubGuardSettingsSnapshot();
    const triggerReason = formatSubGuardTriggerReason(reasonKey, snapshot);
    const ruleLines = buildSubGuardRuleLines(snapshot);

    const text =
      '🛡️ <b>订阅安全风控提醒</b>\n\n' +
      '系统检测到您的订阅<b>' + escTg(triggerReason) + '</b>，当前请求已被安全策略保护性处理。\n\n' +
      '<blockquote>📌 <b>当前系统规则</b>\n' + ruleLines.map((l) => '• ' + escTg(l)).join('\n') + '</blockquote>\n\n' +
      '💡 <b>处理建议</b>\n' +
      '<b>1.</b> 若为本人操作，请降低客户端自动更新频率，勿用浏览器直接打开，避免多设备短时频繁切换。\n' +
      '<b>2.</b> 若已触发自动重置，请前往网站后台重新复制最新订阅地址导入。\n' +
      '<b>3.</b> 若怀疑链接泄露或非本人操作，请立即登录网站后台手动点击「<b>重置订阅</b>」，使旧链接失效。\n\n' +
      '<b>为避免打扰，24 小时内订阅风控只通知一次。</b>';

    const ok = await sendToUser(user.telegram_id, text);
    if (ok) {
      try {
        db.addAuditLog?.(user.id, 'sub_guard_user_tg_notify', '已私聊发送订阅风控提醒: ' + reasonKey, 'system');
      } catch (_) {}
    }
    return ok;
  }
};

module.exports = {
  send,
  sendToUser,
  notify,
  _test: {
    _subGuardNotifyCache,
    buildSubGuardRuleLines,
    formatSubGuardTriggerReason,
  },
};
