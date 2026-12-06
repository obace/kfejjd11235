const express = require('express');
const db = require('../../services/database');

const router = express.Router();
const ADMIN_TRAFFIC_CACHE_TTL_MS = Math.max(1000, parseInt(process.env.ADMIN_TRAFFIC_CACHE_TTL_MS || '5000', 10) || 5000);
const _adminTrafficCache = new Map();

function getCachedTraffic(key) {
  const cached = _adminTrafficCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.ts >= ADMIN_TRAFFIC_CACHE_TTL_MS) {
    _adminTrafficCache.delete(key);
    return null;
  }
  return cached.payload;
}

function setCachedTraffic(key, payload) {
  if (_adminTrafficCache.size > 200) {
    const firstKey = _adminTrafficCache.keys().next().value;
    _adminTrafficCache.delete(firstKey);
  }
  _adminTrafficCache.set(key, { ts: Date.now(), payload });
}

function isValidDateParam(str) {
  const s = String(str || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseTrafficRangeQuery(query = {}) {
  if (query.date !== undefined) {
    const rawDate = String(query.date || '').trim();
    if (!rawDate) return { ok: true, range: 'today' };
    if (!isValidDateParam(rawDate)) {
      return { ok: false, error: '日期格式错误，应为 YYYY-MM-DD' };
    }
    return { ok: true, range: rawDate };
  }
  const rawRange = String(query.range || 'today').trim();
  if (!rawRange) return { ok: true, range: 'today' };
  if (['today', '7d', '30d', 'all'].includes(rawRange) || isValidDateParam(rawRange)) {
    return { ok: true, range: rawRange };
  }
  return { ok: false, error: '无效的时间范围参数' };
}

function parseTrafficSortBy(raw) {
  const s = String(raw || 'total').trim();
  return ['total', 'up', 'down'].includes(s) ? s : 'total';
}

router.get('/traffic', (req, res) => {
  const parsed = parseTrafficRangeQuery(req.query);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const sortBy = parseTrafficSortBy(req.query.sortBy);
  const range = parsed.range;
  const limit = 20;
  const offset = (page - 1) * limit;

  const cacheKey = `traffic:${range}:${sortBy}:${page}`;
  const cached = getCachedTraffic(cacheKey);
  if (cached) return res.json(cached);

  const data = db.getUsersTrafficByRange(range, limit, offset, sortBy);
  const pages = Math.max(1, Math.ceil((data.total || 0) / limit));
  const overview = {
    today: typeof db.getTodayTraffic === 'function' ? db.getTodayTraffic() : null,
    global: typeof db.getGlobalTraffic === 'function' ? db.getGlobalTraffic() : null,
  };
  const payload = { ...data, range, sortBy, page, limit, pages, overview };
  setCachedTraffic(cacheKey, payload);
  res.json(payload);
});

router.get('/traffic/nodes', (req, res) => {
  const parsed = parseTrafficRangeQuery(req.query);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  const range = parsed.range;
  const sortBy = parseTrafficSortBy(req.query.sortBy);
  const cacheKey = `traffic-nodes:${range}:${sortBy}`;
  const cached = getCachedTraffic(cacheKey);
  if (cached) return res.json(cached);

  const payload = { rows: db.getNodesTrafficByRange(range, sortBy), range, sortBy };
  setCachedTraffic(cacheKey, payload);
  res.json(payload);
});

router.get('/traffic/trend', (req, res) => {
  const days = Math.max(1, Math.min(90, parseInt(req.query.days, 10) || 30));
  const cacheKey = `traffic-trend:${days}`;
  const cached = getCachedTraffic(cacheKey);
  if (cached) return res.json(cached);

  const rows = db.getTrafficTrend(days);
  setCachedTraffic(cacheKey, rows);
  res.json(rows);
});

router._test = {
  _adminTrafficCache,
  parseTrafficRangeQuery,
  parseTrafficSortBy,
};

module.exports = router;
