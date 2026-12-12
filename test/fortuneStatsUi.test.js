process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const ejs = require('ejs');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

test('fortune service getGlobalStats / getState / drawFortune and redesigned fortune.ejs', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-fortune-ui-'));
  const rawDb = new Database(path.join(dir, 'panel.db'));
  const auditLogs = [];
  rawDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT,
      telegram_id TEXT,
      is_blocked INTEGER DEFAULT 0,
      traffic_limit INTEGER DEFAULT 0,
      traffic_used INTEGER DEFAULT 0
    );
    CREATE TABLE tg_checkin (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      amount INTEGER NOT NULL DEFAULT 1,
      UNIQUE(user_id, date)
    );
  `);
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, traffic_limit, traffic_used) VALUES (1, 'alice', '1001', 10737418240, 0)`).run();
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, traffic_limit, traffic_used) VALUES (2, 'bob', '1002', 21474836480, 0)`).run();
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, traffic_limit, traffic_used) VALUES (3, 'zero_user', '1003', 0, 0)`).run();
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, traffic_limit, traffic_used) VALUES (4, 'new_alt', '1004', 53687091200, 0)`).run();

  const dbPath = require.resolve('../src/services/database');
  const fortunePath = require.resolve('../src/services/fortune');
  const tgGamePath = require.resolve('../src/utils/tgGame');
  const prevDb = require.cache[dbPath];
  const prevFortune = require.cache[fortunePath];
  const prevTgGame = require.cache[tgGamePath];

  delete require.cache[fortunePath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      getDb: () => rawDb,
      getUserById: (id) => rawDb.prepare('SELECT * FROM users WHERE id = ?').get(id),
      getUserTraffic: () => ({ total_up: 0, total_down: 0, billed_total: 0 }),
      addAuditLog: (...args) => auditLogs.push(args),
    },
  };

  t.after(async () => {
    if (prevDb) require.cache[dbPath] = prevDb; else delete require.cache[dbPath];
    if (prevFortune) require.cache[fortunePath] = prevFortune; else delete require.cache[fortunePath];
    if (prevTgGame) require.cache[tgGamePath] = prevTgGame;
    rawDb.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const fortune = require('../src/services/fortune');

  // 1. Empty table stats
  const emptyStats = fortune.getGlobalStats();
  assert.deepEqual(emptyStats, { uniqueUsers: 0, totalDraws: 0, totalBonusBytes: 0 });

  // 2. Historical draw for user 1 in an earlier month
  const user1 = rawDb.prepare('SELECT * FROM users WHERE id = 1').get();
  fortune.getState(user1);
  rawDb.prepare(`
    INSERT INTO tg_fortune_draws
      (user_id, month, tier_key, level_name, title, poem, rate, before_remaining_bytes, bonus_bytes)
    VALUES (1, '2025-01', 'ss', '上上签', '天降横财', '诗句', 1.0, 1000, 1000)
  `).run();

  // Seed 15 previous-month check-ins for users 1, 2, 3, and only 14 (+ 15 current month) for user 4
  assert.equal(fortune.previousMonth('2026-01'), '2025-12');
  const prevMonth = fortune.previousMonth();
  const curMonth = new Date().toISOString().slice(0, 7);
  const insCheckin = rawDb.prepare('INSERT INTO tg_checkin (user_id, date, amount) VALUES (?, ?, 1)');
  for (let d = 1; d <= 15; d++) {
    const dayStr = String(d).padStart(2, '0');
    insCheckin.run(1, `${prevMonth}-${dayStr}`);
    insCheckin.run(2, `${prevMonth}-${dayStr}`);
    insCheckin.run(3, `${prevMonth}-${dayStr}`);
    insCheckin.run(4, `${curMonth}-${dayStr}`);
    if (d <= 14) insCheckin.run(4, `${prevMonth}-${dayStr}`);
  }

  const preDrawState = fortune.getState(user1);
  assert.equal(preDrawState.eligibility.eligible, true);
  assert.equal(preDrawState.eligibility.prevCheckins, 15);
  assert.equal(preDrawState.ok, true);
  assert.deepEqual(preDrawState.globalStats, { uniqueUsers: 1, totalDraws: 1, totalBonusBytes: 1000 });

  // 3. User 1 draws again in current month: uniqueUsers stays 1, totalDraws becomes 2
  const draw1 = fortune.drawFortune(user1);
  assert.equal(draw1.ok, true);
  assert.equal(draw1.globalStats.uniqueUsers, 1);
  assert.equal(draw1.globalStats.totalDraws, 2);
  assert.equal(draw1.globalStats.totalBonusBytes, 1000 + draw1.record.bonusBytes);

  // 4. User 2 draws in current month: uniqueUsers becomes 2, totalDraws becomes 3
  const user2 = rawDb.prepare('SELECT * FROM users WHERE id = 2').get();
  const draw2 = fortune.drawFortune(user2);
  assert.equal(draw2.ok, true);
  assert.equal(draw2.globalStats.uniqueUsers, 2);
  assert.equal(draw2.globalStats.totalDraws, 3);
  assert.equal(draw2.globalStats.totalBonusBytes, 1000 + draw1.record.bonusBytes + draw2.record.bonusBytes);

  // 5. Render redesigned fortune.ejs with stats and verify required DOM hooks + CSP
  const viewPath = path.join(__dirname, '..', 'views', 'fortune.ejs');
  const html = await ejs.renderFile(viewPath, {
    nonce: 'test-nonce-123',
    fortuneStats: {
      uniqueUsers: 1234,
      totalDraws: 2345,
      totalBonusBytes: 1.5 * 1024 * 1024 * 1024 * 1024,
    },
  });

  assert.ok(html.includes('<style nonce="test-nonce-123">'));
  assert.ok(html.includes('累计参与人数'));
  assert.ok(html.includes('1,234 人'));
  assert.ok(html.includes('累计求签次数'));
  assert.ok(html.includes('2,345 次'));
  assert.ok(html.includes('累计赠送额外流量'));
  assert.ok(html.includes('1.50 TB'));

  for (const id of [
    'btnBackPanel', 'statUniqueUsers', 'statTotalDraws', 'statTotalBonus',
    'curMonth', 'curRemaining', 'curEligibility', 'curStatus', 'stageUnbound',
    'stageIneligible', 'eligPrevBar', 'eligCurBar',
    'stageDraw', 'stageResultWrap', 'stageResult', 'cylinderBox',
    'resBadge', 'resTitle', 'resPoem', 'resStats', 'resNote',
    'actBar', 'btnDraw', 'toast',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing element #${id} in fortune.ejs`);
  }

  // Ensure no inline scripts or inline onclick handlers violate CSP
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>/gi)].filter(m => !/\bsrc=/.test(m[1]));
  assert.equal(inlineScripts.length, 0, 'fortune.ejs must not contain inline <script> tags');
  assert.ok(!/\bonclick=/i.test(html), 'fortune.ejs must not contain inline onclick attributes');

  // 5b. Fixed GB tiers (+300 / +500 / +1000 GB) apply directly even when remaining traffic is 0
  const GB = 1024 * 1024 * 1024;
  const allowedBonus = new Set([300 * GB, 500 * GB, 1000 * GB]);
  assert.ok(allowedBonus.has(draw1.record.bonusBytes));
  assert.ok(allowedBonus.has(draw2.record.bonusBytes));
  assert.equal(draw1.record.capped, false);

  const zeroUser = rawDb.prepare('SELECT * FROM users WHERE id = 3').get();
  const drawZero = fortune.drawFortune(zeroUser);
  assert.equal(drawZero.ok, true);
  assert.ok(allowedBonus.has(drawZero.record.bonusBytes));
  assert.equal(drawZero.record.beforeRemainingBytes, 0);
  assert.equal(drawZero.record.afterRemainingBytes, drawZero.record.bonusBytes);
  const zeroAfterDb = rawDb.prepare('SELECT traffic_limit FROM users WHERE id = 3').get();
  assert.equal(zeroAfterDb.traffic_limit, drawZero.record.bonusBytes);
  assert.ok(auditLogs.some(a => a[0] === 3 && String(a[2]).includes('直接获赠')));
  assert.deepEqual(fortune.TIERS.map(t => t.levelName), ['上上签', '上吉签', '中吉签']);
  assert.ok(html.includes('上月TG签到（满15天解锁）'));
  assert.equal(html.includes('或面板签到'), false);
  assert.ok(html.includes('🏮 上上签'));
  assert.ok(html.includes('🌸 上吉签'));
  assert.ok(html.includes('🎋 中吉签'));
  assert.ok(html.includes('直接赠送 1000 GB'));
  assert.ok(html.includes('直接赠送 500 GB'));
  assert.ok(html.includes('直接赠送 300 GB'));
  assert.equal(html.includes('翻倍'), false);

  // 5c. User 4 (14 prev-month check-ins, 15 current-month) must be blocked as ineligible
  const altUser = rawDb.prepare('SELECT * FROM users WHERE id = 4').get();
  const altState = fortune.getState(altUser);
  assert.equal(altState.eligibility.eligible, false);
  assert.equal(altState.eligibility.prevCheckins, 14);
  assert.equal(altState.eligibility.currentMonthCheckins, 15);
  const altDraw = fortune.drawFortune(altUser);
  assert.equal(altDraw.ok, false);
  assert.equal(altDraw.ineligible, true);
  assert.equal(rawDb.prepare('SELECT traffic_limit FROM users WHERE id = 4').get().traffic_limit, 53687091200);

  // 6. Fallback render without optional locals works cleanly
  const fallbackHtml = await ejs.renderFile(viewPath, {});
  assert.ok(fallbackHtml.includes('0 人'));
  assert.ok(fallbackHtml.includes('0 次'));
  assert.ok(fallbackHtml.includes('0 B'));
});
