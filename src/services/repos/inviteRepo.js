const crypto = require('crypto');
const { toSqlUtc, dateKeyInTimeZone } = require('../../utils/time');

const GB = 1024 * 1024 * 1024;
const INVITE_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_INVITE_PRICE_GB = 100;

let _getDb;
let _getUserById;
let _getUserTraffic;
let _getSetting;
let _addAuditLog;

function init(deps) {
  _getDb = deps.getDb;
  _getUserById = deps.getUserById;
  _getUserTraffic = deps.getUserTraffic;
  _getSetting = deps.getSetting;
  _addAuditLog = deps.addAuditLog;
}

function getInvitePriceGb() {
  const raw = _getSetting ? _getSetting('invite_code_price_gb') : '';
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0 && n <= 100000) {
    return Math.round(n * 100) / 100;
  }
  return DEFAULT_INVITE_PRICE_GB;
}

function getInviteCostBytes(priceGb = getInvitePriceGb()) {
  return Math.round(priceGb * GB);
}

function getShanghaiDayWindowUtc(now = new Date()) {
  const dateKey = dateKeyInTimeZone(now, 'Asia/Shanghai');
  const [y, m, d] = dateKey.split('-').map(Number);
  const startMs = Date.UTC(y, m - 1, d, -8, 0, 0);
  const endMs = Date.UTC(y, m - 1, d + 1, -8, 0, 0);
  return {
    dateKey,
    startSql: toSqlUtc(new Date(startMs)),
    endSql: toSqlUtc(new Date(endMs)),
  };
}

function generateInviteCodeValue() {
  return crypto.randomBytes(6).toString('base64url').toUpperCase();
}

function cleanupExpiredInviteCodes() {
  const d = _getDb();
  const expired = d.prepare(`
    DELETE FROM invite_codes
    WHERE used_at IS NULL
      AND expires_at <= datetime('now')
  `).run();
  return { deletedExpired: expired.changes };
}

function getLatestInviteCodeByUser(userId) {
  return _getDb().prepare(`
    SELECT *
    FROM invite_codes
    WHERE inviter_user_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `).get(userId) || null;
}

function getActiveInviteCodesByUser(userId) {
  return _getDb().prepare(`
    SELECT *
    FROM invite_codes
    WHERE inviter_user_id = ?
      AND used_at IS NULL
      AND expires_at > datetime('now')
    ORDER BY created_at DESC, id DESC
  `).all(userId);
}

function getActiveInviteCodeByUser(userId) {
  return _getDb().prepare(`
    SELECT *
    FROM invite_codes
    WHERE inviter_user_id = ?
      AND used_at IS NULL
      AND expires_at > datetime('now')
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `).get(userId) || null;
}

function getTodayInviteCountByUser(userId, now = new Date()) {
  const { startSql, endSql } = getShanghaiDayWindowUtc(now);
  const row = _getDb().prepare(`
    SELECT COUNT(*) AS cnt
    FROM invite_codes
    WHERE inviter_user_id = ?
      AND created_at >= ?
      AND created_at < ?
  `).get(userId, startSql, endSql);
  return Number(row?.cnt || 0);
}

function getUsedInviteCountByUser(userId) {
  const row = _getDb().prepare(`
    SELECT COUNT(*) AS cnt
    FROM invite_codes
    WHERE inviter_user_id = ?
      AND used_at IS NOT NULL
  `).get(userId);
  return Number(row?.cnt || 0);
}

function getInviteGenerateStatusByUser(userId, isAdmin = false, now = new Date()) {
  const latest = getLatestInviteCodeByUser(userId);
  const activeCodes = getActiveInviteCodesByUser(userId);
  const activeInvite = activeCodes[0] || null;
  const priceGb = getInvitePriceGb();
  const costBytes = getInviteCostBytes(priceGb);
  const usedInviteCount = getUsedInviteCountByUser(userId);
  const todayCount = getTodayInviteCountByUser(userId, now);
  const dayWindow = getShanghaiDayWindowUtc(now);

  if (isAdmin) {
    return {
      activeInvite,
      activeCodes,
      latestInvite: latest,
      usedInviteCount,
      todayCount,
      priceGb: 0,
      costBytes: 0,
      remainingBytes: -1,
      canGenerate: true,
      blockReason: '',
      nextGenerateAt: null,
    };
  }

  const user = _getUserById ? _getUserById(userId) : null;
  const billedTotal = _getUserTraffic ? Number(_getUserTraffic(userId)?.billed_total || 0) : 0;
  const remainingBytes = user
    ? (user.traffic_limit < 0 ? -1 : Math.max(0, Number(user.traffic_limit || 0) - billedTotal))
    : 0;

  let blockReason = '';
  if (!user || user.is_blocked || user.is_frozen) {
    blockReason = 'user_restricted';
  } else if (todayCount > 0) {
    blockReason = 'daily_limit';
  } else if (user.traffic_limit < 0) {
    blockReason = 'infinite_unsupported';
  } else if (remainingBytes < costBytes) {
    blockReason = 'insufficient_traffic';
  }

  return {
    activeInvite,
    activeCodes,
    latestInvite: latest,
    usedInviteCount,
    todayCount,
    priceGb,
    costBytes,
    remainingBytes,
    canGenerate: !blockReason,
    blockReason,
    nextGenerateAt: todayCount > 0 ? dayWindow.endSql : null,
  };
}

function getUsableInviteCode(code) {
  const value = String(code || '').trim().toUpperCase();
  if (!value) return null;
  return _getDb().prepare(`
    SELECT *
    FROM invite_codes
    WHERE code = ?
      AND used_at IS NULL
      AND expires_at > datetime('now')
    LIMIT 1
  `).get(value) || null;
}

function generateInviteCodeForUser(userId, isAdmin = false, now = new Date()) {
  const d = _getDb();
  const priceGb = getInvitePriceGb();
  const costBytes = isAdmin ? 0 : getInviteCostBytes(priceGb);
  const dayWindow = getShanghaiDayWindowUtc(now);
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();

  const tx = d.transaction(() => {
    const user = d.prepare('SELECT * FROM users WHERE id = ?').get(userId) || (_getUserById ? _getUserById(userId) : null);

    let remainingBytes = -1;
    if (!isAdmin) {
      if (!user || user.is_blocked || user.is_frozen) {
        return {
          ok: false,
          reason: 'user_restricted',
          priceGb,
          costBytes,
          remainingBytes: 0,
        };
      }

      const todayInvite = d.prepare(`
        SELECT *
        FROM invite_codes
        WHERE inviter_user_id = ?
          AND created_at >= ?
          AND created_at < ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get(userId, dayWindow.startSql, dayWindow.endSql);

      if (todayInvite) {
        return {
          ok: false,
          reason: 'daily_limit',
          invite: getActiveInviteCodeByUser(userId) || todayInvite,
          activeCodes: getActiveInviteCodesByUser(userId),
          nextGenerateAt: dayWindow.endSql,
          priceGb,
          costBytes,
        };
      }

      if (user.traffic_limit < 0) {
        return {
          ok: false,
          reason: 'infinite_unsupported',
          priceGb,
          costBytes,
          remainingBytes: -1,
        };
      }

      const billedTotal = _getUserTraffic ? Number(_getUserTraffic(userId)?.billed_total || 0) : 0;
      remainingBytes = Math.max(0, Number(user.traffic_limit || 0) - billedTotal);
      if (remainingBytes < costBytes) {
        return {
          ok: false,
          reason: 'insufficient_traffic',
          priceGb,
          costBytes,
          remainingBytes,
        };
      }

      const minLimitRequired = billedTotal + costBytes;
      const upd = d.prepare(`
        UPDATE users
        SET traffic_limit = traffic_limit - ?
        WHERE id = ?
          AND traffic_limit >= ?
      `).run(costBytes, userId, minLimitRequired);

      if (upd.changes !== 1) {
        return {
          ok: false,
          reason: 'insufficient_traffic',
          priceGb,
          costBytes,
          remainingBytes,
        };
      }
      remainingBytes -= costBytes;
    }

    let code = '';
    let generated = false;
    let attempts = 0;
    while (attempts < 5) {
      code = generateInviteCodeValue();
      const exists = d.prepare('SELECT 1 FROM invite_codes WHERE code = ? LIMIT 1').get(code);
      if (!exists) {
        generated = true;
        break;
      }
      attempts++;
    }
    if (!generated) {
      throw new Error('failed to generate invite code');
    }

    const createdAtSql = toSqlUtc(new Date(nowMs));
    const expiresAt = isAdmin ? '9999-12-31 23:59:59' : toSqlUtc(new Date(nowMs + INVITE_CODE_TTL_MS));
    d.prepare(`
      INSERT INTO invite_codes (inviter_user_id, code, expires_at, created_at)
      VALUES (?, ?, ?, ?)
    `).run(userId, code, expiresAt, createdAtSql);

    const activeCodes = getActiveInviteCodesByUser(userId);
    return {
      ok: true,
      invite: activeCodes[0] || getActiveInviteCodeByUser(userId),
      activeCodes,
      nextGenerateAt: isAdmin ? null : dayWindow.endSql,
      priceGb: isAdmin ? 0 : priceGb,
      costBytes,
      remainingBytes,
    };
  });

  return tx();
}

function getInviteAdminSummary(now = new Date()) {
  const d = _getDb();
  const { startSql, endSql } = getShanghaiDayWindowUtc(now);
  const activeCount = d.prepare(`
    SELECT COUNT(*) AS cnt
    FROM invite_codes
    WHERE used_at IS NULL AND expires_at > datetime('now')
  `).get()?.cnt || 0;
  const usedCount = d.prepare(`
    SELECT COUNT(*) AS cnt
    FROM invite_codes
    WHERE used_at IS NOT NULL
  `).get()?.cnt || 0;
  const todayCount = d.prepare(`
    SELECT COUNT(*) AS cnt
    FROM invite_codes
    WHERE created_at >= ? AND created_at < ?
  `).get(startSql, endSql)?.cnt || 0;
  return {
    activeCount: Number(activeCount),
    usedCount: Number(usedCount),
    todayCount: Number(todayCount),
    priceGb: getInvitePriceGb(),
  };
}

module.exports = {
  GB,
  INVITE_CODE_TTL_MS,
  DEFAULT_INVITE_PRICE_GB,
  init,
  getInvitePriceGb,
  getInviteCostBytes,
  getShanghaiDayWindowUtc,
  cleanupExpiredInviteCodes,
  getActiveInviteCodesByUser,
  getInviteGenerateStatusByUser,
  getUsableInviteCode,
  generateInviteCodeForUser,
  getInviteAdminSummary,
};
