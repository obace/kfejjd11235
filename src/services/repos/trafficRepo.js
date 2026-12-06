let _getDb;
const { dateKeyInTimeZone, dateKeyDaysAgo } = require('../../utils/time');
const logger = require('../logger');

function init(deps) {
  _getDb = deps.getDb;
}

function recordTraffic(userId, nodeId, uplink, downlink) {
  recordTrafficBatch([{ userId, nodeId, uplink, downlink }]);
}

function recordTrafficBatch(items) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  const d = _getDb();
  const today = dateKeyInTimeZone(new Date(), 'Asia/Shanghai');
  const stmtRaw = d.prepare('INSERT INTO traffic (user_id, node_id, uplink, downlink) VALUES (?, ?, ?, ?)');
  const stmtDaily = d.prepare(`
    INSERT INTO traffic_daily (user_id, node_id, date, uplink, downlink)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, node_id, date) DO UPDATE SET
      uplink = uplink + excluded.uplink,
      downlink = downlink + excluded.downlink
  `);
  const stmtUserTotal = d.prepare(`
    INSERT INTO traffic_user_total (user_id, total_up, total_down, free_bytes, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET
      total_up = total_up + excluded.total_up,
      total_down = total_down + excluded.total_down,
      free_bytes = COALESCE(free_bytes, 0) + excluded.free_bytes,
      updated_at = datetime('now')
  `);
  const stmtSiteTotal = d.prepare(`
    INSERT INTO traffic_site_total (id, total_up, total_down, updated_at)
    VALUES (1, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      total_up = total_up + excluded.total_up,
      total_down = total_down + excluded.total_down,
      updated_at = datetime('now')
  `);

  let count = 0;
  let totalUp = 0;
  let totalDown = 0;
  const tx = d.transaction((batch) => {
    for (const item of batch) {
      try {
        stmtRaw.run(item.userId, item.nodeId, item.uplink, item.downlink);
        stmtDaily.run(item.userId, item.nodeId, today, item.uplink, item.downlink);
        stmtUserTotal.run(item.userId, item.uplink, item.downlink, item.freeBytes || 0);
        totalUp += item.uplink;
        totalDown += item.downlink;
        count++;
      } catch (err) {
        logger.debug({ err: err.message, userId: item.userId, nodeId: item.nodeId }, '记录流量失败（实体可能已删除），已跳过');
      }
    }
    if (totalUp > 0 || totalDown > 0) {
      try {
        stmtSiteTotal.run(totalUp, totalDown);
      } catch (err) {
        logger.debug({ err }, '更新全站累计流量失败，已忽略');
      }
    }
  });
  tx(items);
  return count;
}

function getUserTraffic(userId) {
  const total = _getDb().prepare(`
    SELECT COALESCE(total_up, 0) as total_up, COALESCE(total_down, 0) as total_down, COALESCE(free_bytes, 0) as free_bytes
    FROM traffic_user_total WHERE user_id = ?
  `).get(userId);
  if (total) {
    total.billed_total = Math.max(0, total.total_up + total.total_down - total.free_bytes);
    return total;
  }
  // 兼容：极少数老数据未回填时兜底
  const fb = _getDb().prepare(`
    SELECT COALESCE(SUM(uplink), 0) as total_up, COALESCE(SUM(downlink), 0) as total_down
    FROM traffic_daily WHERE user_id = ?
  `).get(userId);
  fb.free_bytes = 0;
  fb.billed_total = fb.total_up + fb.total_down;
  return fb;
}

function getHostTraffic(sshHost) {
  return _getDb().prepare(`
    SELECT COALESCE(SUM(td.uplink), 0) as total_up, COALESCE(SUM(td.downlink), 0) as total_down
    FROM traffic_daily td
    JOIN nodes n ON td.node_id = n.id
    WHERE COALESCE(n.ssh_host, n.host) = ?
  `).get(sshHost);
}

function getGlobalTraffic() {
  try {
    const total = _getDb().prepare(`
      SELECT COALESCE(total_up, 0) as total_up, COALESCE(total_down, 0) as total_down
      FROM traffic_site_total WHERE id = 1
    `).get();
    if (total) return total;
  } catch (err) {
    logger.debug({ err }, '读取全站累计流量表失败，回退到日表聚合');
  }
  // 兼容：历史库不存在 traffic_site_total 时兜底
  return _getDb().prepare(`
    SELECT COALESCE(SUM(uplink), 0) as total_up, COALESCE(SUM(downlink), 0) as total_down
    FROM traffic_daily
  `).get();
}

function getTodayTraffic() {
  const today = dateKeyInTimeZone(new Date(), 'Asia/Shanghai');
  return _getDb().prepare(`
    SELECT COALESCE(SUM(uplink), 0) as total_up, COALESCE(SUM(downlink), 0) as total_down
    FROM traffic_daily WHERE date = ?
  `).get(today);
}

function isValidDateKey(str) {
  const s = String(str || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeTrafficRange(range) {
  const r = String(range || '').trim();
  if (r === 'today' || r === '7d' || r === '30d' || r === 'all') return r;
  if (isValidDateKey(r)) return r;
  return 'today';
}

function _rangeDateWhere(range) {
  const norm = normalizeTrafficRange(range);
  const today = dateKeyInTimeZone(new Date(), 'Asia/Shanghai');
  if (norm === 'today') return { where: 'WHERE date = ?', params: [today] };
  if (norm === '7d') return { where: 'WHERE date >= ?', params: [dateKeyDaysAgo(6, 'Asia/Shanghai')] };
  if (norm === '30d') return { where: 'WHERE date >= ?', params: [dateKeyDaysAgo(29, 'Asia/Shanghai')] };
  if (norm === 'all') return { where: '', params: [] };
  return { where: 'WHERE date = ?', params: [norm] };
}

function _resolveTrafficSortExpr(sortBy, upExpr, downExpr) {
  if (sortBy === 'up') return `${upExpr} DESC, (${upExpr} + ${downExpr}) DESC`;
  if (sortBy === 'down') return `${downExpr} DESC, (${upExpr} + ${downExpr}) DESC`;
  return `(${upExpr} + ${downExpr}) DESC`;
}

function _hasTable(d, tableName) {
  return Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

function getUsersTrafficByRange(range = 'today', limit = 20, offset = 0, sortBy = 'total') {
  const d = _getDb();
  const normRange = normalizeTrafficRange(range);
  const safeLimit = Math.max(1, Math.min(200, parseInt(limit, 10) || 20));
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
  const userCols = new Set(d.prepare('PRAGMA table_info(users)').all().map(c => c.name));
  const avatarExpr = userCols.has('avatar_url') ? 'u.avatar_url' : 'NULL as avatar_url';

  // 「全部」优先直接读增量汇总表 traffic_user_total（毫秒级且不受 120 天日表清理影响）
  if (normRange === 'all' && _hasTable(d, 'traffic_user_total')) {
    const tutHasData = d.prepare('SELECT 1 FROM traffic_user_total WHERE total_up > 0 OR total_down > 0 LIMIT 1').get();
    if (tutHasData) {
      const orderExpr = _resolveTrafficSortExpr(sortBy, 'tut.total_up', 'tut.total_down');
      const rows = d.prepare(`
        SELECT u.id, u.username, u.name, ${avatarExpr},
          COALESCE(tut.total_up, 0) as total_up,
          COALESCE(tut.total_down, 0) as total_down
        FROM traffic_user_total tut
        JOIN users u ON u.id = tut.user_id
        WHERE (COALESCE(tut.total_up, 0) + COALESCE(tut.total_down, 0)) > 0
        ORDER BY ${orderExpr}
        LIMIT ? OFFSET ?
      `).all(safeLimit, safeOffset);

      const agg = d.prepare(`
        SELECT COUNT(*) as c,
          COALESCE(SUM(tut.total_up), 0) as sum_up,
          COALESCE(SUM(tut.total_down), 0) as sum_down
        FROM traffic_user_total tut
        JOIN users u ON u.id = tut.user_id
        WHERE (COALESCE(tut.total_up, 0) + COALESCE(tut.total_down, 0)) > 0
      `).get();

      return {
        rows,
        total: agg?.c || 0,
        summary: { total_up: agg?.sum_up || 0, total_down: agg?.sum_down || 0 },
      };
    }
  }

  // 分时段排行：单次索引聚合 + JOIN users，在内存中完成排序与分页，避免重复扫表
  const { where, params } = _rangeDateWhere(normRange);
  const orderExpr = _resolveTrafficSortExpr(sortBy, 'agg.total_up', 'agg.total_down');
  const allRows = d.prepare(`
    SELECT u.id, u.username, u.name, ${avatarExpr},
      agg.total_up, agg.total_down
    FROM (
      SELECT user_id,
        COALESCE(SUM(uplink), 0) as total_up,
        COALESCE(SUM(downlink), 0) as total_down
      FROM traffic_daily
      ${where}
      GROUP BY user_id
      HAVING (total_up + total_down) > 0
    ) agg
    JOIN users u ON u.id = agg.user_id
    ORDER BY ${orderExpr}
  `).all(...params);

  let sumUp = 0;
  let sumDown = 0;
  for (const r of allRows) {
    sumUp += Number(r.total_up || 0);
    sumDown += Number(r.total_down || 0);
  }

  return {
    rows: allRows.slice(safeOffset, safeOffset + safeLimit),
    total: allRows.length,
    summary: { total_up: sumUp, total_down: sumDown },
  };
}

function getNodesTrafficByRange(range = 'today', sortBy = 'total') {
  const d = _getDb();
  const normRange = normalizeTrafficRange(range);
  const { where, params } = _rangeDateWhere(normRange);
  const nodeCols = new Set(d.prepare('PRAGMA table_info(nodes)').all().map(c => c.name));
  const protoExpr = nodeCols.has('protocol') ? 'n.protocol' : "'vless' as protocol";
  const activeExpr = nodeCols.has('is_active') ? 'n.is_active' : '1 as is_active';
  const orderExpr = _resolveTrafficSortExpr(sortBy, 'agg.total_up', 'agg.total_down');

  return d.prepare(`
    SELECT n.id, n.name, ${protoExpr}, ${activeExpr},
      agg.total_up, agg.total_down
    FROM (
      SELECT node_id,
        COALESCE(SUM(uplink), 0) as total_up,
        COALESCE(SUM(downlink), 0) as total_down
      FROM traffic_daily
      ${where}
      GROUP BY node_id
      HAVING (total_up + total_down) > 0
    ) agg
    JOIN nodes n ON n.id = agg.node_id
    ORDER BY ${orderExpr}
  `).all(...params);
}

function getTrafficTrend(days = 30) {
  const safeDays = Math.max(1, Math.min(90, parseInt(days, 10) || 30));
  const startDate = dateKeyDaysAgo(safeDays - 1, 'Asia/Shanghai');
  const rows = _getDb().prepare(`
    SELECT date,
      COALESCE(SUM(uplink), 0) as total_up,
      COALESCE(SUM(downlink), 0) as total_down
    FROM traffic_daily
    WHERE date >= ?
    GROUP BY date
    ORDER BY date ASC
  `).all(startDate);

  const byDate = new Map(rows.map(r => [r.date, r]));
  const filled = [];
  for (let i = safeDays - 1; i >= 0; i--) {
    const date = dateKeyDaysAgo(i, 'Asia/Shanghai');
    const hit = byDate.get(date);
    filled.push(hit || { date, total_up: 0, total_down: 0 });
  }
  return filled;
}

function getUserTrafficDailyAgg(userId, days = 30) {
  const startDate = dateKeyDaysAgo(days - 1, 'Asia/Shanghai');
  return _getDb().prepare(`
    SELECT date,
      COALESCE(SUM(uplink), 0) as total_up,
      COALESCE(SUM(downlink), 0) as total_down
    FROM traffic_daily
    WHERE user_id = ? AND date >= ?
    GROUP BY date
    ORDER BY date ASC
  `).all(userId, startDate);
}

async function cleanupTrafficHistory(rawRetentionDays = 1, dailyRetentionDays = 120) {
  const rawDays = Math.max(1, parseInt(rawRetentionDays) || 1);
  const dailyDays = Math.max(30, parseInt(dailyRetentionDays) || 120);
  const dailyCutoff = dateKeyDaysAgo(dailyDays - 1, 'Asia/Shanghai');
  const d = _getDb();

  // 异步分批小事务删除原始流量，每批让出事件循环，避免阻塞 WebSocket 心跳与定时任务
  const BATCH_SIZE = 10000;
  const stmtBatchRaw = d.prepare(`
    DELETE FROM traffic
    WHERE id IN (
      SELECT id FROM traffic
      WHERE recorded_at < datetime('now', ?)
      LIMIT ?
    )
  `);
  let rawDeleted = 0;
  for (let i = 0; i < 2000; i++) {
    const r = stmtBatchRaw.run(`-${rawDays} days`, BATCH_SIZE);
    rawDeleted += r.changes || 0;
    if ((r.changes || 0) < BATCH_SIZE) break;
    if ((i + 1) % 20 === 0) {
      try { d.pragma('wal_checkpoint(PASSIVE)'); } catch (_) {}
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }

  const r2 = d.prepare(`
    DELETE FROM traffic_daily
    WHERE date < ?
  `).run(dailyCutoff);

  try { d.pragma('wal_checkpoint(PASSIVE)'); } catch (_) {}

  return {
    rawDeleted,
    dailyDeleted: r2.changes || 0,
    rawDays,
    dailyDays,
    dailyCutoff,
  };
}

module.exports = {
  init,
  recordTraffic, recordTrafficBatch, getUserTraffic, getHostTraffic,
  getGlobalTraffic, getTodayTraffic, getUsersTrafficByRange, getNodesTrafficByRange,
  getTrafficTrend, getUserTrafficDailyAgg, cleanupTrafficHistory, normalizeTrafficRange
};
