const TelegramBot = require('node-telegram-bot-api');
const crypto = require('crypto');
const db = require('./database');
const logger = require('./logger');
const { formatBytes } = require('../utils/formatBytes');
const { getGroupLabel } = require('../utils/userGroup');
const { getRegionEmoji } = require('../utils/regions');
const { getTzDateParts, shiftIsoDate, today, weekKey } = require('../utils/tgGame');
const { formatDateTimeInTimeZone } = require('../utils/time');
const { buildOnlineAgentSet } = require('../utils/agentMap');
const { getOnlineCache } = require('./health');
const agentWs = require('./agent-ws');
const farm = require('./farm');
const fortune = require('./fortune');

const TOKEN = process.env.TG_BOT_TOKEN;
let bot = null;
const DOMAIN = process.env.PANEL_DOMAIN || 'vip.sd';
let _botUsername = null;

const MENU = {
  checkin: '📌 签到',
  farm: '🌾 农场',
  fortune: '🎋 求签',
  me: '👤 我的',
  sub: '🔗 订阅',
  bind: '🔐 绑定账号',
  help: 'ℹ️ 功能介绍',
  support: '🧭 面板入口',
};

const MY_ACTIONS = {
  traffic: 'tg:my:traffic',
  nodes: 'tg:my:nodes',
  sub: 'tg:my:sub',
  admin: 'tg:my:admin',
  adminRefresh: 'tg:my:admin_refresh',
};

function getNodeEmoji(name) {
  return getRegionEmoji(normalizeNodeName(name));
}

function getBotUsername() { return _botUsername; }

// ─── 工具函数 ───
function getUserByTgId(tgId) {
  return db.getDb().prepare('SELECT * FROM users WHERE telegram_id = ?').get(String(tgId));
}

function getActorId(msg) {
  return msg?.actor?.id ?? msg?.from?.id ?? null;
}

function countCurrentStreak(userId, endDate = today()) {
  if (!db.getDb().prepare('SELECT 1 FROM tg_checkin WHERE user_id = ? AND date = ?').get(userId, endDate)) {
    return 0;
  }
  let streak = 1;
  for (let i = 1; i <= 365; i++) {
    const prev = shiftIsoDate(endDate, -i);
    const has = db.getDb().prepare('SELECT 1 FROM tg_checkin WHERE user_id = ? AND date = ?').get(userId, prev);
    if (!has) break;
    streak += 1;
  }
  return streak;
}

function isPrivateChat(msg) {
  return msg.chat.type === 'private';
}

function sendPrivateOnly(msg) {
  return bot.sendMessage(
    msg.chat.id,
    '🔒 该功能仅限私聊使用，请私聊我获取敏感信息。',
    { reply_to_message_id: msg.message_id }
  );
}

function chatOptions(msg, extra = {}) {
  return { ...extra };
}

function clearKeyboardOptions(extra = {}) {
  return {
    ...extra,
    reply_markup: { remove_keyboard: true },
  };
}

function isAdminUser(user) {
  return !!(user && Number(user.is_admin) === 1);
}

function myInlineKeyboard(user) {
  const rows = [
    [{ text: '📊 7天流量', callback_data: MY_ACTIONS.traffic }, { text: '📡 节点状态', callback_data: MY_ACTIONS.nodes }],
    [{ text: '🔗 我的订阅', callback_data: MY_ACTIONS.sub }],
  ];
  if (isAdminUser(user)) {
    rows.push([{ text: '🛠 管理总览', callback_data: MY_ACTIONS.admin }]);
  }
  return { inline_keyboard: rows };
}

function getPanelUrl() {
  return `https://${DOMAIN}`;
}

function normalizeNodeName(name) {
  return String(name || '')
    .replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, '')
    .replace(/🏠/g, '')
    .trim();
}

function sendWelcome(msg, bound = !!getUserByTgId(getActorId(msg))) {
  const user = bound ? getUserByTgId(getActorId(msg)) : null;
  const base = bound
    ? '🍑 欢迎来到小姨子的诱惑！\n\n每天来逛逛，签到领种子、农场收流量：\n📌 签到 — 每日领取农场种子\n🌾 农场 — 种下种子，成熟收获流量\n🎋 求签 — 上月签到满 15 次解锁，直赠 300 / 500 / 1000 GB 流量\n👤 我的 — 查看个人信息与流量\n🔗 订阅 — 获取你的订阅链接'
    : '🍑 欢迎来到小姨子的诱惑！\n\n先完成账号绑定，即可开始签到领种子、农场种菜收流量、每月求签领流量。';
  const hint = bound
    ? '\n\n💡 点击左下角菜单，或直接发送 /checkin、/farm、/fortune 开始～'
    : '\n\n💡 点击左下角菜单，或从面板点击 Telegram 图标完成绑定。';
  const adminHint = isAdminUser(user) ? '\n🛠 你是管理员，发送 /adminstats 查看今日运营总览。' : '';
  return bot.sendMessage(msg.chat.id, `${base}${hint}${adminHint}`, clearKeyboardOptions());
}

function escapeTgHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getAdminDailyStats() {
  const d = db.getDb();
  const day = today();
  const yesterday = shiftIsoDate(day, -1);
  const monthPrefix = day.slice(0, 7);
  const monthStart = `${monthPrefix}-01`;

  // 签到人数 + 按当前农场规则（普通=1, VIP=2, SVIP=3, SSVIP=4）计算的理论发放上限
  const checkin = d.prepare(`
    SELECT
      COUNT(*) AS users,
      COALESCE(SUM(
        CASE
          WHEN u.trust_level >= 3 THEN 4
          WHEN u.trust_level >= 2 THEN 3
          WHEN u.trust_level >= 1 THEN 2
          ELSE 1
        END
      ), 0) AS seeds
    FROM tg_checkin c
    JOIN users u ON u.id = c.user_id
    WHERE c.date = ?
  `).get(day);

  // 注册用户及账号状态（created_at 为 UTC，按 +8 小时换算到 Asia/Shanghai 自然日）
  const userAgg = d.prepare(`
    SELECT
      COUNT(*) AS totalUsers,
      COALESCE(SUM(CASE WHEN date(created_at, '+8 hours') = ? THEN 1 ELSE 0 END), 0) AS newUsers,
      COALESCE(SUM(CASE WHEN telegram_id IS NOT NULL AND telegram_id != '' THEN 1 ELSE 0 END), 0) AS bindUsers,
      COALESCE(SUM(CASE WHEN COALESCE(is_blocked, 0) = 1 THEN 1 ELSE 0 END), 0) AS blockedUsers,
      COALESCE(SUM(CASE WHEN COALESCE(is_blocked, 0) = 0 AND COALESCE(is_frozen, 0) = 1 THEN 1 ELSE 0 END), 0) AS frozenUsers
    FROM users
  `).get(day);
  const totalUsers = Number(userAgg?.totalUsers || 0);
  const blockedUsers = Number(userAgg?.blockedUsers || 0);
  const frozenUsers = Number(userAgg?.frozenUsers || 0);
  const activeUsers = Math.max(0, totalUsers - blockedUsers - frozenUsers);

  // 节点与实时在线（沿用后台节点在线人数去重逻辑）
  let allNodes = [];
  try { allNodes = db.getAllNodes() || []; } catch (_) {}
  const totalNodes = allNodes.length;
  const onlineNodes = allNodes.filter((n) => n.is_active).length;
  const offlineNodeNames = allNodes.filter((n) => !n.is_active).map((n) => n.name || `#${n.id}`);

  let onlineUsers = 0;
  let agentOnlineCount = 0;
  try {
    const onlineAgents = buildOnlineAgentSet(agentWs.getConnectedAgents(), allNodes);
    agentOnlineCount = onlineAgents.size;
    const onlineCache = getOnlineCache();
    const nodeUsersMap = onlineCache?.full?.nodeUsers;
    if (nodeUsersMap instanceof Map) {
      const activeSet = new Set();
      for (const n of allNodes) {
        if (!n.is_active) continue;
        const setOnNode = nodeUsersMap.get(Number(n.id));
        if (setOnNode) {
          for (const uid of setOnNode) activeSet.add(Number(uid));
        }
      }
      onlineUsers = activeSet.size;
    } else {
      onlineUsers = Number(onlineCache?.summary?.online || 0);
    }
  } catch (_) {}

  // 整站流量（今日 / 昨日 / 本月 / 累计）
  const todayT = db.getTodayTraffic() || { total_up: 0, total_down: 0 };
  const globalT = db.getGlobalTraffic() || { total_up: 0, total_down: 0 };
  const yestT = d.prepare('SELECT COALESCE(SUM(uplink), 0) AS up, COALESCE(SUM(downlink), 0) AS down FROM traffic_daily WHERE date = ?').get(yesterday);
  const monthT = d.prepare('SELECT COALESCE(SUM(uplink), 0) AS up, COALESCE(SUM(downlink), 0) AS down FROM traffic_daily WHERE date >= ? AND date <= ?').get(monthStart, day);

  // 小游戏活跃（本月灵签 + 今日偷菜）
  let monthFortuneDraws = 0;
  let monthFortuneBonusBytes = 0;
  try {
    const fr = d.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(bonus_bytes), 0) AS b FROM tg_fortune_draws WHERE month = ?').get(monthPrefix);
    monthFortuneDraws = Number(fr?.c || 0);
    monthFortuneBonusBytes = Number(fr?.b || 0);
  } catch (_) {}

  let todaySteals = 0;
  try {
    const sr = d.prepare('SELECT COUNT(*) AS c FROM tg_farm_steals WHERE day = ?').get(day);
    todaySteals = Number(sr?.c || 0);
  } catch (_) {}

  return {
    day,
    updatedAt: formatDateTimeInTimeZone(new Date(), 'Asia/Shanghai', true) || day,
    totalNodes,
    onlineNodes,
    offlineNodeNames,
    agentOnlineCount,
    onlineUsers,
    totalUsers,
    newUsers: Number(userAgg?.newUsers || 0),
    bindUsers: Number(userAgg?.bindUsers || 0),
    activeUsers,
    frozenUsers,
    blockedUsers,
    checkinUsers: Number(checkin?.users || 0),
    checkinSeeds: Number(checkin?.seeds || 0),
    monthFortuneDraws,
    monthFortuneBonusBytes,
    todaySteals,
    todayTrafficBytes: (todayT.total_up || 0) + (todayT.total_down || 0),
    yesterdayTrafficBytes: (yestT?.up || 0) + (yestT?.down || 0),
    monthTrafficBytes: (monthT?.up || 0) + (monthT?.down || 0),
    globalTrafficBytes: (globalT.total_up || 0) + (globalT.total_down || 0),
  };
}

function formatAdminStatsMessage(stats) {
  let nodeLine;
  if (stats.totalNodes === 0) {
    nodeLine = '暂无节点';
  } else if (stats.onlineNodes === stats.totalNodes) {
    nodeLine = `🟢 ${stats.onlineNodes} / ${stats.totalNodes} 全部在线`;
  } else {
    const preview = stats.offlineNodeNames.slice(0, 5).map(escapeTgHtml).join('、');
    const extra = stats.offlineNodeNames.length > 5 ? ` 等${stats.offlineNodeNames.length}台` : '';
    nodeLine = `⚠️ ${stats.onlineNodes} / ${stats.totalNodes} 在线（🔴 ${preview}${extra}）`;
  }

  const text =
    `🛠 <b>管理总览</b>
` +
    `🕒 ${escapeTgHtml(stats.updatedAt)}（北京）

` +
    `<b>📡 节点与实时在线</b>
` +
    `• 节点状态：${nodeLine}
` +
    `• 实时在线用户：<b>${stats.onlineUsers}</b> 人（Agent ${stats.agentOnlineCount}/${stats.totalNodes}）

` +
    `<b>👥 用户与互动</b>
` +
    `• 注册用户：${stats.totalUsers} 人（今日 +${stats.newUsers} · TG 绑定 ${stats.bindUsers}）
` +
    `• 账号状态：正常 ${stats.activeUsers} · 冻结 ${stats.frozenUsers} · 封禁 ${stats.blockedUsers}
` +
    `• 今日签到：${stats.checkinUsers} 人（理论发放上限 ${stats.checkinSeeds} 颗种子）
` +
    `• 本月灵签：${stats.monthFortuneDraws} 次（+${formatBytes(stats.monthFortuneBonusBytes)}）· 今日偷菜 ${stats.todaySteals} 次

` +
    `<b>📊 流量概览</b>
` +
    `• 今日整站：<b>${formatBytes(stats.todayTrafficBytes)}</b>（昨日 ${formatBytes(stats.yesterdayTrafficBytes)}）
` +
    `• 本月累计：${formatBytes(stats.monthTrafficBytes)}
` +
    `• 历史总计：${formatBytes(stats.globalTrafficBytes)}`;

  const reply_markup = {
    inline_keyboard: [[
      { text: '🔄 刷新数据', callback_data: MY_ACTIONS.adminRefresh },
      { text: '🖥 打开管理后台', url: `${getPanelUrl()}/admin` },
    ]],
  };
  return { text, reply_markup };
}

async function handleAdminStats(msg, { edit = false } = {}) {
  const user = getUserByTgId(getActorId(msg));
  if (!user) return sendBindPrompt(msg);
  if (!isAdminUser(user)) return bot.sendMessage(msg.chat.id, '⛔ 仅管理员可查看这个入口', chatOptions(msg));

  const stats = getAdminDailyStats();
  const { text, reply_markup } = formatAdminStatsMessage(stats);
  if (edit && msg.message_id) {
    try {
      return await bot.editMessageText(text, {
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        parse_mode: 'HTML',
        reply_markup,
      });
    } catch (err) {
      if (String(err?.message || '').includes('message is not modified')) return null;
      throw err;
    }
  }
  return bot.sendMessage(
    msg.chat.id,
    text,
    chatOptions(msg, { parse_mode: 'HTML', reply_markup })
  );
}

function sendBindPrompt(msg) {
  const panelUrl = getPanelUrl();
  return bot.sendMessage(
    msg.chat.id,
    `🔐 请先绑定账号\n\n1. 登录面板：${panelUrl}\n2. 点击个人页里的 Telegram 图标\n3. 跳转机器人后完成绑定`,
    clearKeyboardOptions()
  );
}

// 签到时若用户因长期未签到被冻结，自动解冻
function _tryUnfreezeAfterCheckin(userId) {
  const user = db.getUserById(userId);
  if (user && user.is_frozen && user.freeze_reason === 'tg_inactive') {
    db.unfreezeUser(userId);
    db.addAuditLog(null, 'tg_inactive_unfreeze', `签到后自动解冻: ${user.username}`, 'system');
    try { require('./configEvents').emitSyncAll(); } catch (_) {}
  }
}

function runCheckin(userId, d, bytes) {
  const stmtInsert = db.getDb().prepare('INSERT OR IGNORE INTO tg_checkin (user_id, date, amount) VALUES (?, ?, ?)');
  const stmtUser = db.getDb().prepare('SELECT id, username, trust_level, traffic_limit FROM users WHERE id = ?');
  const stmtTraffic = db.getDb().prepare('UPDATE users SET traffic_limit = ? WHERE id = ?');
  const stmtCheckins = db.getDb().prepare('SELECT COUNT(*) as c FROM tg_checkin WHERE user_id = ?');
  const stmtSetGroup = db.getDb().prepare('UPDATE users SET trust_level = ? WHERE id = ?');
  const stmtAudit = db.getDb().prepare("INSERT INTO audit_log (user_id, action, detail, ip, created_at) VALUES (?, ?, ?, ?, datetime('now'))");

  return db.getDb().transaction(() => {
    const user = stmtUser.get(userId);
    if (!user) return { ok: false, reason: 'missing_user' };
    const inserted = stmtInsert.run(userId, d, bytes);
    if (!inserted.changes) return { ok: false, reason: 'already_checked_in' };

    if (user.traffic_limit >= 0) {
      stmtTraffic.run(Math.max(0, user.traffic_limit + bytes), userId);
    }

    const totalCheckins = stmtCheckins.get(userId).c;
    const currentLevel = user.trust_level || 0;
    let newLevel = currentLevel;
    if (totalCheckins >= 30 && currentLevel < 3) newLevel = 3;
    else if (totalCheckins >= 15 && currentLevel < 2) newLevel = 2;
    else if (totalCheckins >= 7 && currentLevel < 1) newLevel = 1;

    if (newLevel > currentLevel) {
      const groupLabel = getGroupLabel(newLevel);
      stmtSetGroup.run(newLevel, userId);
      stmtAudit.run(userId, 'set_group', `累计签到${totalCheckins}天自动升级: ${groupLabel}`, 'tg_checkin');
    }

    return { ok: true, totalCheckins, currentLevel, newLevel };
  })();
}

function executeCheckinForUser(user) {
  if (!user || !user.id) return { ok: false, error: '用户不存在' };
  if (user.is_blocked) return { ok: false, error: '账号已被封禁' };
  if (!user.telegram_id) {
    return { ok: false, unboundTg: true, error: '请先绑定 Telegram 账号后再进行签到' };
  }

  const d = today();
  const totalCheckinsBefore = db.getDb().prepare('SELECT COUNT(*) as c FROM tg_checkin WHERE user_id = ?').get(user.id).c;
  const streakBefore = countCurrentStreak(user.id, d);
  // 签到不再发流量：传 0，只记录签到 + 累计升级
  const result = runCheckin(user.id, d, 0);
  if (result.ok) { _tryUnfreezeAfterCheckin(user.id); }
  if (!result.ok) {
    const text = `📌 今天已经签到过了\n\n🔥 连续签到：${streakBefore} 天\n📦 累计签到：${totalCheckinsBefore} 天\n🌾 去农场把种子种下，成熟后可收获流量～`;
    return {
      ok: false,
      alreadyCheckedIn: true,
      streak: streakBefore,
      totalCheckins: totalCheckinsBefore,
      message: text,
      error: '今天已经签到过了',
    };
  }

  // 发放种子（按升级后的等级）
  const updatedUser = db.getUserById(user.id);
  const seedRes = farm.grantDailySeeds(updatedUser);
  const streak = countCurrentStreak(user.id, d);
  const upgradeMsg = result.newLevel > result.currentLevel ? `\n🎊 用户组升级：${getGroupLabel(result.newLevel)}` : '';

  let progressLine = '';
  const effectiveLevel = result.newLevel > result.currentLevel ? result.newLevel : result.currentLevel;
  if (effectiveLevel < 1) progressLine = `📈 距离升级 🌿 VIP 还需签到 ${Math.max(0, 7 - result.totalCheckins)} 天`;
  else if (effectiveLevel < 2) progressLine = `📈 距离升级 👑 SVIP 还需签到 ${Math.max(0, 15 - result.totalCheckins)} 天`;
  else if (effectiveLevel < 3) progressLine = `📈 距离升级 💎 SSVIP 还需签到 ${Math.max(0, 30 - result.totalCheckins)} 天`;
  else progressLine = '🏆 已达最高等级 💎 SSVIP';
  const broadbandLine = result.totalCheckins >= 7 ? '🏠 家宽：已解锁' : `🏠 家宽：再签到 ${Math.max(0, 7 - result.totalCheckins)} 天解锁`;

  let seedLine;
  if (seedRes.full) {
    seedLine = `🌾 你的仓库还有 ${seedRes.seeds} 颗种子（已满），本次不再赠送。\n快去农场把种子种下吧，成熟后可收获流量～ 🌱`;
  } else {
    seedLine = `🎁 获得种子：${seedRes.granted} 颗　（仓库 ${seedRes.seeds}/${seedRes.cap}）`;
  }

  const text = `📌 今日签到成功\n\n${seedLine}\n🔥 连续签到：${streak} 天\n📦 累计签到：${result.totalCheckins} 天${upgradeMsg}\n\n${progressLine}\n${broadbandLine}\n\n🌾 发送 /farm 进入农场种菜收流量`;
  return {
    ok: true,
    alreadyCheckedIn: false,
    streak,
    totalCheckins: result.totalCheckins,
    grantedSeeds: seedRes.granted || 0,
    seeds: seedRes.seeds,
    seedCap: seedRes.cap,
    seedFull: !!seedRes.full,
    upgraded: result.newLevel > result.currentLevel,
    newGroupLabel: result.newLevel > result.currentLevel ? getGroupLabel(result.newLevel) : null,
    progressLine,
    broadbandLine,
    seedLine,
    message: text,
  };
}

function handleCheckin(msg) {
  const user = getUserByTgId(getActorId(msg));
  if (!user) return sendBindPrompt(msg);
  const res = executeCheckinForUser(user);
  return bot.sendMessage(msg.chat.id, res.message || res.error || '签到失败', chatOptions(msg));
}

function handleMe(msg) {
  const user = getUserByTgId(getActorId(msg));
  if (!user) return sendBindPrompt(msg);

  const traffic = db.getUserTraffic(user.id);
  const used = (traffic.total_up || 0) + (traffic.total_down || 0);
  const billedUsed = traffic.billed_total != null ? traffic.billed_total : used;
  const limit = user.traffic_limit;
  const remaining = limit < 0 ? -1 : Math.max(0, limit - billedUsed);
  const status = user.is_frozen ? '❄️ 已冻结' : user.is_blocked ? '🚫 已封禁' : '✅ 正常';
  const expiry = user.expires_at ? user.expires_at.slice(0, 10) : '永不过期';
  const group = getGroupLabel(user.trust_level);
  const totalCheckins = db.getDb().prepare('SELECT COUNT(*) as c FROM tg_checkin WHERE user_id = ?').get(user.id).c;
  const totalCheckinGB = db.getDb().prepare('SELECT COALESCE(SUM(amount), 0) as s FROM tg_checkin WHERE user_id = ?').get(user.id).s;
  const streak = countCurrentStreak(user.id, today());

  let nextGoal = '';
  const level = user.trust_level || 0;
  if (level < 1) nextGoal = `\n🏠 累计签到满 7 天可解锁家宽\n📅 再签 ${Math.max(0, 7 - totalCheckins)} 天升 🌿 VIP`;
  else if (level < 2) nextGoal = `\n📅 再签 ${Math.max(0, 15 - totalCheckins)} 天升 👑 SVIP`;
  else if (level < 3) nextGoal = `\n📅 再签 ${Math.max(0, 30 - totalCheckins)} 天升 💎 SSVIP`;

  return bot.sendMessage(
    msg.chat.id,
    `👤 <b>${user.username}</b>\n🏷️ 用户组: ${group}\n\n📊 状态: ${status}\n📅 到期: ${expiry}\n\n📈 已用流量: ${formatBytes(used)}\n💰 剩余流量: ${remaining < 0 ? '∞' : formatBytes(remaining)}\n\n📌 累计签到: ${totalCheckins} 次 · 连续 ${streak} 天\n🎁 签到获得: ${formatBytes(totalCheckinGB)}${nextGoal}`,
    chatOptions(msg, { parse_mode: 'HTML', reply_markup: myInlineKeyboard(user) })
  );
}

function handleTraffic(msg) {
  const user = getUserByTgId(getActorId(msg));
  if (!user) return sendBindPrompt(msg);

  const days = db.getUserTrafficDailyAgg(user.id, 7);
  if (!days || days.length === 0) return bot.sendMessage(msg.chat.id, '📊 最近 7 天没有流量记录', chatOptions(msg));

  const maxBytes = Math.max(...days.map((d) => d.total_up + d.total_down), 1);
  const BAR_LEN = 12;
  const lines = days.map((d) => {
    const total = d.total_up + d.total_down;
    const len = Math.round((total / maxBytes) * BAR_LEN);
    const bar = '█'.repeat(len) + '░'.repeat(BAR_LEN - len);
    return `${d.date.slice(5)} ${bar} ${formatBytes(total)}`;
  });

  return bot.sendMessage(msg.chat.id, `📊 <b>最近 7 天流量</b>\n\n<code>${lines.join('\n')}</code>`, chatOptions(msg, { parse_mode: 'HTML' }));
}

function handleNodes(msg) {
  const user = getUserByTgId(getActorId(msg));
  if (!user) return sendBindPrompt(msg);

  const nodes = db.getAllNodes(true);
  if (!nodes.length) return bot.sendMessage(msg.chat.id, '暂无可用节点', chatOptions(msg));

  const fmtNode = (n) => {
    const icon = n.is_active ? '🟢' : '🔴';
    const emoji = getNodeEmoji(n.name);
    const name = normalizeNodeName(n.name);
    return `${icon} ${emoji} ${name}`;
  };

  const vlessNodes = nodes.filter((n) => n.protocol === 'vless');
  const hy2Nodes = nodes.filter((n) => n.protocol === 'hy2');

  const sections = [];
  if (vlessNodes.length) sections.push(`🌐 <b>VLESS</b>\n${vlessNodes.map(fmtNode).join('\n')}`);
  if (hy2Nodes.length) sections.push(`⚡ <b>Hysteria2</b>\n${hy2Nodes.map(fmtNode).join('\n')}`);

  if (!sections.length) return bot.sendMessage(msg.chat.id, '暂无可用节点', chatOptions(msg));

  return bot.sendMessage(msg.chat.id, `📡 <b>节点状态</b>\n\n${sections.join('\n\n')}`, chatOptions(msg, { parse_mode: 'HTML' }));
}

function handleSub(msg) {
  if (!isPrivateChat(msg)) return sendPrivateOnly(msg);
  const user = getUserByTgId(getActorId(msg));
  if (!user) return sendBindPrompt(msg);

  const token = user.sub_token;
  if (!token) return bot.sendMessage(msg.chat.id, '❌ 订阅令牌不存在，请联系管理员', chatOptions(msg));

  const { appendSignature } = require('../utils/subSignature');
  const base = getPanelUrl();
  const vlessUrl = appendSignature(`${base}/sub/${token}`, token, 'sub');
  const sub6Url = appendSignature(`${base}/sub6/${token}`, token, 'sub6');
  const hy2Url = appendSignature(`${base}/subhy2/${token}`, token, 'subhy2');
  const allUrl = appendSignature(`${base}/suball/${token}`, token, 'suball');

  // 仅当后台开启 IPv6 订阅可见时，才显示 IPv6 链接
  const showIpv6 = db.getSetting('sub_visible_ss') !== 'false';
  const ipv6Section = showIpv6 ? `\n\n🌐 IPv6: <code>${sub6Url}</code>` : '';

  return bot.sendMessage(
    msg.chat.id,
    `🔗 <b>订阅链接</b>\n\n🎯 组合: <code>${allUrl}</code>\n\n🌐 VLESS: <code>${vlessUrl}</code>${ipv6Section}\n\n⚡ Hysteria2: <code>${hy2Url}</code>\n\n⚠️ 请勿泄露，客户端会自动识别格式`,
    chatOptions(msg, { parse_mode: 'HTML' })
  );
}

// ─── 命令处理 ───

if (!TOKEN) {
  module.exports = {
    init() {},
    shutdown() {},
    generateBindToken,
    getBotUsername,
    probeAndUnbindBlockers: async () => ({ checked: 0, blocked: 0 }),
    _test: { today, weekKey, shiftIsoDate, countCurrentStreak, getTzDateParts, getAdminDailyStats, formatAdminStatsMessage, handleAdminStats },
  };
  return;
}

bot = new TelegramBot(TOKEN, {
  polling: {
    interval: 1000,
    autoStart: true,
    params: { timeout: 30 },
  },
  request: {
    family: 4,
    timeout: 45000,
  },
});

// 严格按 update_id 去重，彻底杜绝同一条 TG 消息/回调被重复处理
let _lastProcessedUpdateId = 0;
const _origProcessUpdate = bot.processUpdate.bind(bot);
bot.processUpdate = function (update) {
  if (update && typeof update.update_id === 'number') {
    if (update.update_id <= _lastProcessedUpdateId) return;
    _lastProcessedUpdateId = update.update_id;
  }
  return _origProcessUpdate(update);
};


// 绑定 TG 后发放注册赠送流量（防刷账本控制，同身份/同 TG 仅发放一次），并触发节点同步；返回提示文案后缀

function _afterTgBindGrant(userId) {
  try { db.addAuditLog(userId, 'tg_bind', '绑定 TG', 'tg_bind'); } catch (_) {}
  try {
    const res = db.grantTgBindGift(userId);
    if (res && res.granted) {
      try { require('./configEvents').emitSyncAll(); } catch (_) {}
      try { db.addAuditLog(userId, 'tg_bind_gift', '绑定 TG 发放注册赠送流量', 'tg_bind'); } catch (_) {}
      const label = res.bytes < 0 ? '超大流量' : `${Math.round(res.bytes / 1073741824)}GB 流量`;
      return `\n🎁 已到账 ${label}！`;
    } else if (res && res.alreadyClaimed) {
      return `\n⚠️ 提示：该账号（或 Telegram）此前已领取过新人赠送流量，无法重复领取。请通过每日 /checkin 签到或农场种植获取流量。`;
    }
  } catch (_) { /* 忽略发放失败，不影响绑定 */ }
  return '';
}

// /start (含深度链接绑定)
bot.onText(/\/start(?:\s+(.+))?/, (msg, match) => {
  if (!isPrivateChat(msg)) return;
  const param = (match[1] || '').trim();
  if (param.startsWith('bind_')) {
    // 深度链接绑定
    const token = param.slice(5);
    const tgId = String(msg.from.id);
    const user = db.getDb().prepare('SELECT * FROM users WHERE tg_bind_token = ?').get(token);
    const existing = getUserByTgId(tgId);
    if (existing) {
      if (user && existing.id !== user.id) {
        return bot.sendMessage(msg.chat.id, `❌ 该 Telegram 已绑定其他账号（${existing.username}），请先在原账号解绑后再换绑`, chatOptions(msg));
      }
      return bot.sendMessage(msg.chat.id, `✅ 已绑定账号: ${existing.username}`, chatOptions(msg));
    }
    if (!user) return bot.sendMessage(msg.chat.id, '❌ 无效的绑定令牌，请从面板重新获取', chatOptions(msg));
    if (user.telegram_id) return bot.sendMessage(msg.chat.id, '❌ 该账号已绑定其他 Telegram', chatOptions(msg));
    db.getDb().prepare('UPDATE users SET telegram_id = ?, tg_bind_token = NULL WHERE id = ?').run(tgId, user.id);
    const giftLine = _afterTgBindGrant(user.id);
    return bot.sendMessage(msg.chat.id, `✅ 绑定成功！\n账号: ${user.username}${giftLine}\n\n发送 /checkin 每日签到领种子，/farm 进农场种菜收流量。`, chatOptions(msg));
  }

  return sendWelcome(msg);
});

// /bind <token>
bot.onText(/\/bind(?:\s+(.+))?/, (msg, match) => {
  if (!isPrivateChat(msg)) return;
  const tgId = String(msg.from.id);
  const token = (match[1] || '').trim();
  const user = token ? db.getDb().prepare('SELECT * FROM users WHERE tg_bind_token = ?').get(token) : null;
  const existing = getUserByTgId(tgId);
  if (existing) {
    if (user && existing.id !== user.id) {
      return bot.sendMessage(msg.chat.id, `❌ 该 Telegram 已绑定其他账号（${existing.username}），请先在原账号解绑后再换绑`, chatOptions(msg));
    }
    return bot.sendMessage(msg.chat.id, `✅ 已绑定账号: ${existing.username}`, chatOptions(msg));
  }

  if (!token) return sendBindPrompt(msg);

  if (!user) return bot.sendMessage(msg.chat.id, '❌ 无效的绑定令牌', chatOptions(msg));
  if (user.telegram_id) return bot.sendMessage(msg.chat.id, '❌ 该账号已绑定其他 Telegram', chatOptions(msg));

  db.getDb().prepare('UPDATE users SET telegram_id = ?, tg_bind_token = NULL WHERE id = ?').run(tgId, user.id);
  const giftLine = _afterTgBindGrant(user.id);
  return bot.sendMessage(msg.chat.id, `✅ 绑定成功！\n账号: ${user.username}${giftLine}`, chatOptions(msg));
});

// /checkin
bot.onText(/\/checkin/, (msg) => { if (!isPrivateChat(msg)) return; return handleCheckin(msg); });
bot.onText(/\/farm/, (msg) => { if (!isPrivateChat(msg)) return; return sendFarm(msg); });
bot.onText(/\/fortune/, (msg) => { if (!isPrivateChat(msg)) return; return handleFortune(msg); });

// /me
bot.onText(/\/me/, (msg) => { if (!isPrivateChat(msg)) return; return handleMe(msg); });

bot.onText(/\/adminstats/, (msg) => { if (!isPrivateChat(msg)) return; return handleAdminStats(msg); });

// /lucky


// /traffic
bot.onText(/\/traffic/, (msg) => { if (!isPrivateChat(msg)) return; return handleTraffic(msg); });

// /nodes
bot.onText(/\/nodes/, (msg) => { if (!isPrivateChat(msg)) return; return handleNodes(msg); });

// /sub
bot.onText(/\/sub/, (msg) => { if (!isPrivateChat(msg)) return; return handleSub(msg); });


bot.on('message', (msg) => {
  if (!isPrivateChat(msg)) return; // 仅响应私聊，群聊静默
  const text = String(msg.text || '').trim();
  if (!text || text.startsWith('/')) return;

  if (text === MENU.checkin) return void handleCheckin(msg);
  if (text === MENU.farm) return void sendFarm(msg);
  if (text === MENU.fortune) return void handleFortune(msg);
  if (text === MENU.me) return void handleMe(msg);
  if (text === MENU.sub) return void handleSub(msg);
  if (text === MENU.bind) return void sendBindPrompt(msg);
  if (text === MENU.help) return void sendWelcome(msg);
  if (text === MENU.support) {
    return void bot.sendMessage(msg.chat.id, `🧭 面板入口：${getPanelUrl()}`, chatOptions(msg));
  }
});

// ===== 农场：种菜收流量 =====
function sendFarm(msg) {
  const user = getUserByTgId(getActorId(msg));
  if (!user) return sendBindPrompt(msg);
  return bot.sendMessage(msg.chat.id,
    '🌾 <b>我的农场</b>\n\n种菜收流量，会员等级越高地块越多、收益越大～\n点下方按钮进入农场：',
    chatOptions(msg, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '🌱 进入农场', web_app: { url: `${getPanelUrl()}/farm-game` } }]] },
    }));
}

// ===== 仙姑灵签：每月求签直赠流量 =====
function handleFortune(msg) {
  const user = getUserByTgId(getActorId(msg));
  if (!user) return sendBindPrompt(msg);

  const res = fortune.drawFortune(user);
  if (!res.ok && !res.alreadyDrawn) {
    if (res.ineligible && res.eligibility) {
      const e = res.eligibility;
      return bot.sendMessage(
        msg.chat.id,
        `🔒 <b>本月求签资格尚未解锁</b>\n\n` +
          `需上月（${e.prevMonth}）TG 签到满 <b>${e.requiredCheckins}</b> 次才可求签\n` +
          `📌 上月已签：<b>${e.prevCheckins} / ${e.requiredCheckins}</b> 次\n` +
          `📅 本月（${e.currentMonth}）已签：<b>${e.currentMonthCheckins} / ${e.requiredCheckins}</b> 次\n\n` +
          `💡 发送 /checkin 每日签到满 15 次，下月 1 日即可解锁仙姑灵签！`,
        chatOptions(msg, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🎋 查看灵签进度', web_app: { url: `${getPanelUrl()}/fortune` } }]] },
        })
      );
    }
    return bot.sendMessage(msg.chat.id, `🎋 ${res.error || '求签失败'}`, chatOptions(msg, {
      reply_markup: { inline_keyboard: [[{ text: '🎋 查看灵签', web_app: { url: `${getPanelUrl()}/fortune` } }]] },
    }));
  }

  const rec = res.record;
  const header = res.alreadyDrawn
    ? `🎋 <b>你在 ${rec.month} 月已求过签</b>`
    : `🏮 <b>仙姑灵签 · 诚心祈福成功！</b>`;

  const trafficBlock = rec.beforeRemainingBytes < 0
    ? `💧 当前剩余流量：<b>∞ (无限流量)</b>`
    : `💧 求签前剩余：<b>${formatBytes(rec.beforeRemainingBytes)}</b>\n` +
      `🎁 灵签额外加成 (${rec.rateLabel}${rec.capped ? ' · 已达单月额外 1 TB 上限' : ''})：<b>+${formatBytes(rec.bonusBytes)}</b>\n` +
      `✨ 求签后剩余：<b>${formatBytes(rec.afterRemainingBytes)}</b>`;

  const footer = res.alreadyDrawn
    ? `\n\n⏳ 每月限求 1 次，下月 1 日 00:00 重置`
    : `\n\n🎉 灵签赠流已直接到账！下月 1 日可再次求签`;

  const text =
    `${header}\n\n` +
    `【<b>${rec.badge} · ${rec.title}</b>】\n` +
    `<blockquote>${rec.poem}</blockquote>\n\n` +
    `${trafficBlock}${footer}`;

  return bot.sendMessage(msg.chat.id, text, chatOptions(msg, {
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: '🎋 查看灵签卷轴', web_app: { url: `${getPanelUrl()}/fortune` } }]] },
  }));
}

bot.on('callback_query', async (query) => {
  const msg = query.message ? { ...query.message, actor: query.from } : null;
  const data = query.data;
  if (!msg || !data) return;
  if (!isPrivateChat(msg)) { try { await bot.answerCallbackQuery(query.id); } catch (_) {} return; } // 仅私聊

  try {
    if (data === MY_ACTIONS.traffic) await handleTraffic(msg);
    else if (data === MY_ACTIONS.nodes) await handleNodes(msg);
    else if (data === MY_ACTIONS.sub) await handleSub(msg);
    else if (data === MY_ACTIONS.admin) await handleAdminStats(msg);
    else if (data === MY_ACTIONS.adminRefresh) await handleAdminStats(msg, { edit: true });
    await bot.answerCallbackQuery(query.id);
  } catch (err) {
    await bot.answerCallbackQuery(query.id, { text: '操作失败，请稍后重试' }).catch(() => {});
    logger.warn({ err: err.message, data }, 'TG callback failed');
  }
});

// 错误处理 — 遇到 429 限流时暂停 polling 等待恢复
// 注意：node-telegram-bot-api 内部 _polling() 的 .finally() 会在普通网络错误后自动重连，
// 切勿再次调用 startPolling({ restart: true })，否则会在同一进程内分裂出多个并发轮询循环导致 409 Conflict 和重复回消息。
let _pollingRestartTimer = null;
let _pollingWatchdogTimer = null;
bot.on('polling_error', (err) => {
  const msg = err.message || '';
  logger.error({ err: msg }, 'TG Bot polling error');
  if (msg.includes('429')) {
    if (_pollingRestartTimer) return;
    const wait = parseInt(msg.match(/retry after (\d+)/)?.[1], 10) || 10;
    logger.warn({ wait }, 'TG 429 限流，暂停 polling');
    _pollingRestartTimer = setTimeout(() => {
      _pollingRestartTimer = null;
      if (!bot.isPolling()) {
        bot.startPolling({ restart: false }).catch(() => {});
      }
    }, wait * 1000);
    bot.stopPolling().catch(() => {});
  }
});

function init() {
  bot.getMe().then((me) => {
    _botUsername = me.username;
    const commands = [
      { command: 'start', description: '打开机器人菜单' },
      { command: 'checkin', description: '每日签到领种子' },
      { command: 'farm', description: '农场种菜收流量' },
      { command: 'fortune', description: '每月求签直领流量（需上月签到满15次）' },
      { command: 'me', description: '查看个人信息' },
      { command: 'sub', description: '获取订阅链接' },
      { command: 'traffic', description: '近7天流量' },
      { command: 'nodes', description: '节点状态' },
      { command: 'adminstats', description: '管理员查看今日总览' },
    ];
    return Promise.all([
      bot.setMyCommands(commands),
      bot.setMyCommands(commands, { scope: { type: 'all_private_chats' } }),
      bot.setChatMenuButton({ menu_button: { type: 'commands' } }),
    ]);
  }).catch((err) => {
    logger.warn({ err: err.message }, 'TG menu setup failed');
  });
  logger.info('TG Bot 已启动');
}

function generateBindToken(userId) {
  const token = require('crypto').randomBytes(16).toString('hex');
  db.getDb().prepare('UPDATE users SET tg_bind_token = ? WHERE id = ?').run(token, userId);
  return token;
}

// 静默探测拉黑/停用机器人的已绑定用户（发 typing 状态，用户无感），并解绑（telegram_id 置空）
// 使其纳入「未绑定」横幅提示与 7 天自动清理。供每日定时任务调用。
async function probeAndUnbindBlockers() {
  if (!bot) return { checked: 0, blocked: 0 };
  const rows = db.getDb().prepare("SELECT id, username, telegram_id FROM users WHERE telegram_id IS NOT NULL AND telegram_id != '' AND is_blocked = 0").all();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const blocked = [];
  for (const u of rows) {
    const chatId = String(u.telegram_id);
    try {
      await bot.sendChatAction(chatId, 'typing');
    } catch (err) {
      const body = err && err.response && err.response.body;
      const code = body && body.error_code;
      if (code === 429) {
        const wait = (body.parameters && body.parameters.retry_after ? body.parameters.retry_after : 2) + 1;
        await sleep(wait * 1000);
        try { await bot.sendChatAction(chatId, 'typing'); }
        catch (e2) { if (e2 && e2.response && e2.response.body && e2.response.body.error_code === 403) blocked.push(u); }
      } else if (code === 403) {
        blocked.push(u);
      }
      // 其它错误（网络等）忽略，避免误解绑
    }
    await sleep(60);
  }
  if (blocked.length > 0) {
    const d = db.getDb();
    const upd = d.prepare('UPDATE users SET telegram_id = NULL WHERE id = ?');
    d.transaction(() => { for (const u of blocked) upd.run(u.id); })();
    db.addAuditLog(null, 'unbind_tg_blocker', `定时探测解绑 ${blocked.length} 个拉黑机器人的用户: ${blocked.map((u) => u.username).join(', ')}`, 'system');
    logger.info({ count: blocked.length, users: blocked.map((u) => u.username) }, '定时探测解绑拉黑机器人用户');
  }
  return { checked: rows.length, blocked: blocked.length };
}

function shutdown() {
  if (_pollingRestartTimer) {
    clearTimeout(_pollingRestartTimer);
    _pollingRestartTimer = null;
  }
  if (_pollingWatchdogTimer) {
    clearInterval(_pollingWatchdogTimer);
    _pollingWatchdogTimer = null;
  }
  if (bot) {
    try { bot.stopPolling({ cancel: true }).catch(() => {}); } catch (_) {}
  }
}

module.exports = {
  init,
  shutdown,
  generateBindToken,
  getBotUsername,
  probeAndUnbindBlockers,
  executeCheckinForUser,
  _test: { today, weekKey, shiftIsoDate, countCurrentStreak, getTzDateParts },
};
