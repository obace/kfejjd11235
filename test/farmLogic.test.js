process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const ejs = require('ejs');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

test('farm service atomic planting, mature-only visit filtering, steal safety, and farm-game.ejs CSP', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-farm-logic-'));
  const rawDb = new Database(path.join(dir, 'panel.db'));
  rawDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT,
      telegram_id TEXT,
      trust_level INTEGER DEFAULT 0,
      is_blocked INTEGER DEFAULT 0,
      is_frozen INTEGER DEFAULT 0,
      freeze_reason TEXT,
      traffic_limit INTEGER DEFAULT 0,
      traffic_used INTEGER DEFAULT 0
    );
  `);

  // User 1: SVIP (3 unlocked plots), limited traffic
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, trust_level, traffic_limit) VALUES (1, 'farmer1', '2001', 2, 10737418240)`).run();
  // User 2: neighbor with mature crops
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, trust_level, traffic_limit) VALUES (2, 'neighbor2', '2002', 1, 10737418240)`).run();
  // User 3: blocked neighbor with mature crops (must never appear in visit or allow steal)
  rawDb.prepare(`INSERT INTO users (id, username, telegram_id, trust_level, is_blocked, traffic_limit) VALUES (3, 'blocked3', '2003', 1, 1, 10737418240)`).run();
  // Users 4..43: 40 neighbors with ONLY immature crops
  const insUser = rawDb.prepare(`INSERT INTO users (id, username, telegram_id, trust_level, traffic_limit) VALUES (?, ?, ?, 1, 10737418240)`);
  for (let id = 4; id <= 43; id++) {
    insUser.run(id, `immature_${id}`, String(2000 + id));
  }

  const dbPath = require.resolve('../src/services/database');
  const farmPath = require.resolve('../src/services/farm');
  const prevDb = require.cache[dbPath];
  const prevFarm = require.cache[farmPath];

  delete require.cache[farmPath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      getDb: () => rawDb,
      isTrafficExceeded: () => false,
      unfreezeUser: () => {},
      addAuditLog: () => {},
    },
  };

  t.after(async () => {
    if (prevDb) require.cache[dbPath] = prevDb; else delete require.cache[dbPath];
    if (prevFarm) require.cache[farmPath] = prevFarm; else delete require.cache[farmPath];
    rawDb.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const farm = require('../src/services/farm');
  farm.ensureTables();

  const farmer1 = rawDb.prepare('SELECT * FROM users WHERE id = 1').get();

  // 1. Atomic plant: 1 seed cannot plant 2 plots, and planting occupied plot preserves seed
  farm.setSeeds(1, 1);
  const p1 = farm.plant(farmer1, 0);
  assert.equal(p1.ok, true);
  assert.equal(p1.seedsLeft, 0);
  const p2 = farm.plant(farmer1, 1);
  assert.equal(p2.ok, false);
  assert.equal(farm.getSeeds(1), 0);

  // Planting occupied plot with seeds = 2 must fail and NOT consume any seed
  farm.setSeeds(1, 2);
  const pDup = farm.plant(farmer1, 0);
  assert.equal(pDup.ok, false);
  assert.equal(farm.getSeeds(1), 2);

  // 2. getRandomFarm must skip blocked user 3 and 40 immature users, reliably finding neighbor 2
  const now = Date.now();
  const matureAt = now - (farm.CROP.hours * 3600 * 1000 + 5000);
  const insPlot = rawDb.prepare('INSERT INTO tg_farm_plots (user_id, slot, crop, planted_at) VALUES (?, 0, ?, ?)');
  insPlot.run(2, 'lotus', matureAt);
  insPlot.run(3, 'lotus', matureAt); // blocked user
  for (let id = 4; id <= 43; id++) {
    insPlot.run(id, 'lotus', now); // immature
  }

  for (let i = 0; i < 5; i++) {
    const visit = farm.getRandomFarm(farmer1);
    assert.equal(visit.ok, true);
    assert.equal(visit.victimId, 2);
  }

  // 3. steal rejects blocked target and enforces zero-sum + limit
  const blockedSteal = farm.steal(farmer1, 3, 0);
  assert.equal(blockedSteal.ok, false);

  const okSteal = farm.steal(farmer1, 2, 0);
  assert.equal(okSteal.ok, true);
  assert.equal(okSteal.gainedGb, 1);

  const neighbor2 = rawDb.prepare('SELECT * FROM users WHERE id = 2').get();
  const harv = farm.harvest(neighbor2, 0);
  assert.equal(harv.ok, true);
  assert.equal(harv.gainedGb, 4); // 5 GB - 1 GB stolen

  // 4. getRandomFarm returns dailyLimitReached when daily limit is hit
  rawDb.prepare('INSERT INTO tg_farm_steals (thief_id, victim_id, slot, planted_at, stolen_gb, day, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
    .run(1, 10, 0, matureAt, require('../src/utils/tgGame').today(), now);
  for (let slot = 1; slot <= 3; slot++) {
    rawDb.prepare('INSERT INTO tg_farm_steals (thief_id, victim_id, slot, planted_at, stolen_gb, day, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run(1, 11, slot, matureAt, require('../src/utils/tgGame').today(), now);
  }
  const overLimit = farm.getRandomFarm(farmer1);
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.dailyLimitReached, true);

  // 5. Render views/farm-game.ejs and assert harvest-all button & CSP compliance
  const viewPath = path.join(__dirname, '..', 'views', 'farm-game.ejs');
  const html = await ejs.renderFile(viewPath, { nonce: 'farm-nonce-1' });
  assert.ok(html.includes('<style nonce="farm-nonce-1">'));
  assert.ok(html.includes('id="btnHarvestAll"'));
  assert.ok(html.includes('id="mainActBar"'));
  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'farm-game.js'), 'utf8');
  assert.ok(!/\bonerror=/.test(jsSrc), 'farm-game.js must not use inline onerror attributes');
});
