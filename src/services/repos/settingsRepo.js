let _getDb;

const SYSTEM_SOURCE_IPS = ['system', 'agent', 'tg_bind', 'tg_checkin', 'web_fortune'];

function init(deps) {
  _getDb = deps.getDb;
}

function addAuditLog(userId, action, detail, ip) {
  _getDb().prepare("INSERT INTO audit_log (user_id, action, detail, ip, created_at) VALUES (?, ?, ?, ?, datetime('now'))").run(userId, action, detail, ip);
}

function escapeLikePattern(s) {
  return String(s == null ? '' : s).replace(/[\\%_]/g, '\\$&');
}

function getAuditLogs(limit = 50, offset = 0, type = 'all', options = {}) {
  const d = _getDb();
  const safeLimit = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
  const sysPlaceholders = SYSTEM_SOURCE_IPS.map(() => '?').join(', ');
  const conditions = [];
  const params = [];

  if (type === 'system') {
    conditions.push(`COALESCE(a.ip, '') IN (${sysPlaceholders})`);
    params.push(...SYSTEM_SOURCE_IPS);
  } else if (type === 'user') {
    conditions.push(`COALESCE(a.ip, '') NOT IN (${sysPlaceholders})`);
    params.push(...SYSTEM_SOURCE_IPS);
  }

  const rawSearch = String(options?.search || '').trim();
  if (rawSearch) {
    const likeVal = '%' + escapeLikePattern(rawSearch) + '%';
    conditions.push(`(
      a.action LIKE ? ESCAPE '\\'
      OR COALESCE(a.detail, '') LIKE ? ESCAPE '\\'
      OR COALESCE(a.ip, '') LIKE ? ESCAPE '\\'
      OR COALESCE(u.username, '') LIKE ? ESCAPE '\\'
    )`);
    params.push(likeVal, likeVal, likeVal, likeVal);
  }

  const where = conditions.length ? ('WHERE ' + conditions.join(' AND ')) : '';
  const rows = d.prepare(`
    SELECT a.*, u.username FROM audit_log a
    LEFT JOIN users u ON a.user_id = u.id
    ${where}
    ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?
  `).all(...params, safeLimit, safeOffset);

  const total = d.prepare(`
    SELECT COUNT(*) as c FROM audit_log a
    LEFT JOIN users u ON a.user_id = u.id
    ${where}
  `).get(...params).c;

  return { rows, total };
}

function clearAuditLogs(type = 'all') {
  const d = _getDb();
  const sysPlaceholders = SYSTEM_SOURCE_IPS.map(() => '?').join(', ');
  if (type === 'system') {
    return d.prepare(`DELETE FROM audit_log WHERE COALESCE(ip, '') IN (${sysPlaceholders})`).run(...SYSTEM_SOURCE_IPS);
  }
  if (type === 'user') {
    return d.prepare(`DELETE FROM audit_log WHERE COALESCE(ip, '') NOT IN (${sysPlaceholders})`).run(...SYSTEM_SOURCE_IPS);
  }
  return d.prepare('DELETE FROM audit_log').run();
}

function getSetting(key) {
  const row = _getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSetting(key, value) {
  _getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
}

module.exports = {
  init,
  addAuditLog, getAuditLogs, clearAuditLogs,
  getSetting, setSetting,
};
