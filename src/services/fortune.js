// 每月求签小游戏 —— 直接赠送固定流量（不按剩余流量翻倍）
// 上上签(10%): +1000 GB | 上吉签(30%): +500 GB | 中吉签(60%): +300 GB
const db = require('./database');
const { today } = require('../utils/tgGame');

const GB = 1024 * 1024 * 1024;
const REQUIRED_PREV_MONTH_CHECKINS = 15;

const TIERS = [
  {
    key: 'ss',
    levelName: '上上签',
    badge: '🏮 上上签',
    bonusGb: 1000,
    rateLabel: '+1000 GB',
    weight: 10,
    color: '#f43f5e',
    poems: [
      { title: '千吉鸿运', text: '仙姑垂青降洪福，千吉直入玉壶中。\n一朝赐下千G量，纵横云海任逍遥！' },
      { title: '瑶池天赐', text: '瑶池紫气漫重楼，金签一响解千愁。\n千G仙露倾囊赠，万水千山不卡顿！' },
      { title: '九天揽月', text: '长风破浪正当时，红绸摇落上上枝。\n今日直赠一千G，畅行四海永无阻！' },
    ],
  },
  {
    key: 's',
    levelName: '上吉签',
    badge: '🌸 上吉签',
    bonusGb: 500,
    rateLabel: '+500 GB',
    weight: 30,
    color: '#fb923c',
    poems: [
      { title: '五福临门', text: '春风十里桃花香，仙签轻落映红妆。\n诚心一拜五百G，追剧冲浪两相欢！' },
      { title: '星河顺遂', text: '星汉灿烂照归途，五百仙源入宝库。\n晚峰如梭亦从容，快意清风伴君游！' },
      { title: '贵人呈祥', text: '竹影摇风瑞气生，五百吉流随签成。\n本月自在畅心意，福泽绵延事事兴！' },
    ],
  },
  {
    key: 'a',
    levelName: '中吉签',
    badge: '🎋 中吉签',
    bonusGb: 300,
    rateLabel: '+300 GB',
    weight: 60,
    color: '#fbbf24',
    poems: [
      { title: '三阳开泰', text: '云淡风轻日暖融，灵签初启喜相逢。\n三百好礼先入袋，细水长流正兴隆！' },
      { title: '顺风万里', text: '松风竹露两相宜，三百甘霖润心田。\n月月相伴稳如山，从容漫步云端间！' },
      { title: '平安喜乐', text: '花开时节又逢君，一纸中吉意最真。\n稳稳加赠三百G，顺风顺水度今春！' },
    ],
  },
];

function currentMonth() {
  return today().slice(0, 7); // YYYY-MM (Asia/Shanghai)
}

function previousMonth(month = currentMonth()) {
  const [yStr, mStr] = String(month).split('-');
  let y = Number(yStr);
  let m = Number(mStr) - 1;
  if (m <= 0) {
    y -= 1;
    m = 12;
  }
  return `${y}-${String(m).padStart(2, '0')}`;
}

function getCheckinCountForMonth(userId, month) {
  const row = db.getDb().prepare(`
    SELECT COUNT(DISTINCT date) AS cnt
    FROM tg_checkin
    WHERE user_id = ?
      AND date LIKE ?
  `).get(userId, `${month}-%`);
  return Number(row?.cnt || 0);
}

function getCheckinEligibility(userId, month = currentMonth()) {
  const prevMonth = previousMonth(month);
  const prevCheckins = getCheckinCountForMonth(userId, prevMonth);
  const currentMonthCheckins = getCheckinCountForMonth(userId, month);
  return {
    eligible: prevCheckins >= REQUIRED_PREV_MONTH_CHECKINS,
    prevMonth,
    prevCheckins,
    requiredCheckins: REQUIRED_PREV_MONTH_CHECKINS,
    currentMonth: month,
    currentMonthCheckins,
  };
}

function ensureTables() {
  db.getDb().exec(`
    CREATE TABLE IF NOT EXISTS tg_fortune_draws (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      tier_key TEXT NOT NULL,
      level_name TEXT NOT NULL,
      title TEXT NOT NULL,
      poem TEXT NOT NULL,
      rate REAL NOT NULL,
      before_remaining_bytes INTEGER NOT NULL DEFAULT 0,
      bonus_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_id, month)
    );
    CREATE INDEX IF NOT EXISTS idx_fortune_user_month ON tg_fortune_draws(user_id, month);
  `);
}

function getUserRemainingBytes(user) {
  const traffic = db.getUserTraffic(user.id);
  const used = (traffic.total_up || 0) + (traffic.total_down || 0);
  const billedUsed = traffic.billed_total != null ? traffic.billed_total : used;
  const limit = user.traffic_limit;
  if (limit < 0) return { infinite: true, remainingBytes: -1 };
  return { infinite: false, remainingBytes: Math.max(0, limit - billedUsed) };
}

function pickRandomTier() {
  const totalWeight = TIERS.reduce((acc, t) => acc + t.weight, 0);
  let r = Math.random() * totalWeight;
  for (const t of TIERS) {
    if (r < t.weight) return t;
    r -= t.weight;
  }
  return TIERS[TIERS.length - 1];
}

function formatRecord(row) {
  if (!row) return null;
  const tier = TIERS.find(t => t.key === row.tier_key) || TIERS[2];
  const bonusBytes = Number(row.bonus_bytes || 0);
  const bonusGbNum = Math.round(bonusBytes / GB);
  const rateLabel = row.before_remaining_bytes < 0
    ? '无限流量尊享'
    : (bonusGbNum > 0 ? `+${bonusGbNum} GB` : tier.rateLabel);
  return {
    month: row.month,
    tierKey: row.tier_key,
    levelName: row.level_name,
    badge: tier.badge,
    color: tier.color,
    rate: row.rate,
    rateLabel,
    title: row.title,
    poem: row.poem,
    beforeRemainingBytes: row.before_remaining_bytes,
    bonusBytes,
    capped: false,
    afterRemainingBytes: row.before_remaining_bytes < 0 ? -1 : row.before_remaining_bytes + bonusBytes,
    createdAt: row.created_at,
  };
}

function getGlobalStats() {
  ensureTables();
  const row = db.getDb().prepare(`
    SELECT
      COUNT(*) AS totalDraws,
      COUNT(DISTINCT user_id) AS uniqueUsers,
      COALESCE(SUM(bonus_bytes), 0) AS totalBonusBytes
    FROM tg_fortune_draws
  `).get();
  return {
    uniqueUsers: Number(row?.uniqueUsers || 0),
    totalDraws: Number(row?.totalDraws || 0),
    totalBonusBytes: Number(row?.totalBonusBytes || 0),
  };
}

function getState(user) {
  ensureTables();
  const month = currentMonth();
  const row = db.getDb().prepare('SELECT * FROM tg_fortune_draws WHERE user_id = ? AND month = ?').get(user.id, month);
  const rem = getUserRemainingBytes(user);
  const eligibility = getCheckinEligibility(user.id, month);
  return {
    ok: true,
    month,
    drawn: !!row,
    record: formatRecord(row),
    infinite: rem.infinite,
    remainingBytes: rem.remainingBytes,
    eligibility,
    globalStats: getGlobalStats(),
  };
}

function drawFortune(user) {
  ensureTables();
  if (!user || !user.id) return { ok: false, error: '用户不存在' };
  if (user.is_blocked) return { ok: false, error: '账号已被封禁' };
  if (!user.telegram_id) {
    return { ok: false, unboundTg: true, error: '请先绑定 Telegram 账号后再进行求签' };
  }

  const month = currentMonth();
  const existing = db.getDb().prepare('SELECT * FROM tg_fortune_draws WHERE user_id = ? AND month = ?').get(user.id, month);
  if (existing) {
    return {
      ok: false,
      alreadyDrawn: true,
      error: '本月已经求过签啦，请下月再来～',
      record: formatRecord(existing),
    };
  }

  const eligibility = getCheckinEligibility(user.id, month);
  if (!eligibility.eligible) {
    return {
      ok: false,
      ineligible: true,
      eligibility,
      error: `暂未解锁本月求签：需上月（${eligibility.prevMonth}）在 TG 机器人签到满 ${REQUIRED_PREV_MONTH_CHECKINS} 天，当前仅签到 ${eligibility.prevCheckins} 天`,
    };
  }

  const freshUser = db.getUserById(user.id);
  const rem = getUserRemainingBytes(freshUser);
  const tier = pickRandomTier();
  const poemObj = tier.poems[Math.floor(Math.random() * tier.poems.length)];
  const beforeBytes = rem.infinite ? -1 : rem.remainingBytes;
  const bonusBytes = rem.infinite ? 0 : tier.bonusGb * GB;

  const tx = db.getDb().transaction(() => {
    const ins = db.getDb().prepare(`
      INSERT OR IGNORE INTO tg_fortune_draws
        (user_id, month, tier_key, level_name, title, poem, rate, before_remaining_bytes, bonus_bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(user.id, month, tier.key, tier.levelName, poemObj.title, poemObj.text, 0, beforeBytes, bonusBytes);

    if (ins.changes === 0) {
      return null;
    }

    if (!rem.infinite && bonusBytes > 0) {
      db.getDb().prepare('UPDATE users SET traffic_limit = traffic_limit + ? WHERE id = ? AND traffic_limit >= 0').run(bonusBytes, user.id);
      if (freshUser && freshUser.is_frozen && freshUser.freeze_reason === 'traffic_limit') {
        try {
          if (typeof db.isTrafficExceeded === 'function' && typeof db.unfreezeUser === 'function' && !db.isTrafficExceeded(user.id)) {
            db.unfreezeUser(user.id);
          }
        } catch (_) {}
      }
    }

    const detailMsg = rem.infinite
      ? `${month} 求签【${tier.levelName}·${poemObj.title}】无限流量尊享`
      : `${month} 求签【${tier.levelName}·${poemObj.title}】直接获赠 ${tier.bonusGb} GB`;
    db.addAuditLog(user.id, 'fortune_draw', detailMsg, 'web_fortune');
    return db.getDb().prepare('SELECT * FROM tg_fortune_draws WHERE user_id = ? AND month = ?').get(user.id, month);
  });

  const savedRow = tx();
  if (!savedRow) {
    const row = db.getDb().prepare('SELECT * FROM tg_fortune_draws WHERE user_id = ? AND month = ?').get(user.id, month);
    return {
      ok: false,
      alreadyDrawn: true,
      error: '本月已经求过签啦，请下月再来～',
      record: formatRecord(row),
    };
  }

  return {
    ok: true,
    month,
    record: formatRecord(savedRow),
    eligibility,
    globalStats: getGlobalStats(),
  };
}

module.exports = {
  TIERS,
  REQUIRED_PREV_MONTH_CHECKINS,
  previousMonth,
  getCheckinEligibility,
  getState,
  drawFortune,
  getGlobalStats,
};
