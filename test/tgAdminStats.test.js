process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

test('tgbot getAdminDailyStats uses 1/2/3/4 seed weights and aggregates nodes, online users, traffic, and games', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-tg-adminstats-'));
  const rawDb = new Database(path.join(dir, 'panel.db'));
  rawDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT,
      telegram_id TEXT,
      trust_level INTEGER DEFAULT 0,
      is_blocked INTEGER DEFAULT 0,
      is_frozen INTEGER DEFAULT 0,
      traffic_limit INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE tg_checkin (
      user_id INTEGER,
      date TEXT,
      amount INTEGER DEFAULT 0,
      UNIQUE(user_id, date)
    );
    CREATE TABLE traffic_daily (
      user_id INTEGER,
      node_id INTEGER,
      date TEXT,
      uplink INTEGER DEFAULT 0,
      downlink INTEGER DEFAULT 0
    );
    CREATE TABLE tg_fortune_draws (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      month TEXT,
      bonus_bytes INTEGER DEFAULT 0
    );
    CREATE TABLE tg_farm_steals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thief_id INTEGER,
      day TEXT
    );
  `);

  const { today, shiftIsoDate } = require('../src/utils/tgGame');
  const day = today();
  const yesterday = shiftIsoDate(day, -1);
  const monthPrefix = day.slice(0, 7);

  // 4 users across levels 0, 1, 2, 3 (one frozen, one blocked)
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, trust_level, is_blocked, is_frozen, created_at) VALUES (1, 'u0', '101', 0, 0, 0, datetime('now'))`).run();
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, trust_level, is_blocked, is_frozen, created_at) VALUES (2, 'u1', '102', 1, 0, 0, datetime('now', '-5 days'))`).run();
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, trust_level, is_blocked, is_frozen, created_at) VALUES (3, 'u2', '', 2, 0, 1, datetime('now', '-5 days'))`).run();
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, trust_level, is_blocked, is_frozen, created_at) VALUES (4, 'u3', '104', 3, 1, 0, datetime('now', '-5 days'))`).run();

  // Users 1, 2, 3 checked in today => seeds = 1 + 2 + 3 = 6 (NOT old 1 + 2 + 4 = 7!)
  rawDb.prepare(`INSERT INTO tg_checkin (user_id, date) VALUES (1, ?), (2, ?), (3, ?)`).run(day, day, day);

  // Yesterday + today traffic
  rawDb.prepare(`INSERT INTO traffic_daily (user_id, node_id, date, uplink, downlink) VALUES (1, 1, ?, 1000, 2000)`).run(yesterday);
  rawDb.prepare(`INSERT INTO traffic_daily (user_id, node_id, date, uplink, downlink) VALUES (1, 1, ?, 3000, 4000)`).run(day);

  // Fortune & farm steals
  rawDb.prepare(`INSERT INTO tg_fortune_draws (user_id, month, bonus_bytes) VALUES (1, ?, 1073741824), (2, ?, 2147483648)`).run(monthPrefix, monthPrefix);
  rawDb.prepare(`INSERT INTO tg_farm_steals (thief_id, day) VALUES (1, ?), (2, ?)`).run(day, day);

  const dbPath = require.resolve('../src/services/database');
  const healthPath = require.resolve('../src/services/health');
  const agentWsPath = require.resolve('../src/services/agent-ws');
  const tgbotPath = require.resolve('../src/services/tgbot');
  const prev = {
    db: require.cache[dbPath],
    health: require.cache[healthPath],
    agentWs: require.cache[agentWsPath],
    tgbot: require.cache[tgbotPath],
    token: process.env.TG_BOT_TOKEN,
  };

  delete process.env.TG_BOT_TOKEN;
  delete require.cache[tgbotPath];

  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: {
      getDb: () => rawDb,
      getAllNodes: () => [
        { id: 1, name: '🇯🇵 东京节点', host: '1.1.1.1', is_active: 1 },
        { id: 2, name: '🇸🇬 新加坡离线', host: '2.2.2.2', is_active: 0 },
      ],
      getTodayTraffic: () => ({ total_up: 3000, total_down: 4000 }),
      getGlobalTraffic: () => ({ total_up: 100000, total_down: 200000 }),
    },
  };
  require.cache[healthPath] = {
    id: healthPath, filename: healthPath, loaded: true,
    exports: {
      getOnlineCache: () => ({
        full: { nodeUsers: new Map([[1, new Set([1, 2])], [2, new Set([99])]]) },
        summary: { online: 2 },
      }),
    },
  };
  require.cache[agentWsPath] = {
    id: agentWsPath, filename: agentWsPath, loaded: true,
    exports: {
      getConnectedAgents: () => [{ nodeId: 1, ip: '1.1.1.1' }],
    },
  };

  t.after(async () => {
    delete require.cache[tgbotPath];
    if (prev.db) require.cache[dbPath] = prev.db; else delete require.cache[dbPath];
    if (prev.health) require.cache[healthPath] = prev.health; else delete require.cache[healthPath];
    if (prev.agentWs) require.cache[agentWsPath] = prev.agentWs; else delete require.cache[agentWsPath];
    if (prev.tgbot) require.cache[tgbotPath] = prev.tgbot;
    if (prev.token !== undefined) process.env.TG_BOT_TOKEN = prev.token;
    rawDb.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const tgbot = require(tgbotPath);
  const stats = tgbot._test.getAdminDailyStats();

  assert.equal(stats.checkinUsers, 3);
  assert.equal(stats.checkinSeeds, 6); // 1 + 2 + 3
  assert.equal(stats.totalUsers, 4);
  assert.equal(stats.bindUsers, 3);
  assert.equal(stats.activeUsers, 2);
  assert.equal(stats.frozenUsers, 1);
  assert.equal(stats.blockedUsers, 1);
  assert.equal(stats.totalNodes, 2);
  assert.equal(stats.onlineNodes, 1);
  assert.deepEqual(stats.offlineNodeNames, ['🇸🇬 新加坡离线']);
  assert.equal(stats.agentOnlineCount, 1);
  assert.equal(stats.onlineUsers, 2);
  assert.equal(stats.yesterdayTrafficBytes, 3000);
  assert.equal(stats.todayTrafficBytes, 7000);
  assert.equal(stats.monthFortuneDraws, 2);
  assert.equal(stats.monthFortuneBonusBytes, 3 * 1073741824);
  assert.equal(stats.todaySteals, 2);

  const { text, reply_markup } = tgbot._test.formatAdminStatsMessage(stats);
  assert.ok(text.includes('⚠️ 1 / 2 在线（🔴 🇸🇬 新加坡离线）'));
  assert.ok(text.includes('实时在线用户：<b>2</b> 人'));
  assert.ok(text.includes('正常 2 · 冻结 1 · 封禁 1'));
  assert.ok(text.includes('理论发放上限 6 颗种子'));
  assert.ok(text.includes('本月灵签：2 次'));
  assert.ok(text.includes('今日偷菜 2 次'));
  assert.equal(reply_markup.inline_keyboard[0][0].callback_data, 'tg:my:admin_refresh');
  assert.ok(reply_markup.inline_keyboard[0][1].url.endsWith('/admin'));
});
