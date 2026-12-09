process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

test('checkResourceThresholds filters transient low-CPU load spikes, debounces real sustained load, and honors 0=off', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vless-res-alert-'));
  const rawDb = new Database(path.join(dir, 'panel.db'));
  rawDb.exec(`
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT,
      detail TEXT,
      ip TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  const settings = new Map([
    ['resource_alert_disk', '90'],
    ['resource_alert_mem', '90'],
    ['resource_alert_load', '2'],
    ['resource_alert_cooldown', '60'],
  ]);
  const opsMsgs = [];

  const healthPath = require.resolve('../src/services/health');
  const dbPath = require.resolve('../src/services/database');
  const notifyPath = require.resolve('../src/services/notify');
  const loggerPath = require.resolve('../src/services/logger');

  const prev = {
    health: require.cache[healthPath],
    db: require.cache[dbPath],
    notify: require.cache[notifyPath],
    logger: require.cache[loggerPath],
  };

  delete require.cache[healthPath];
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: {
      getDb: () => rawDb,
      getSetting: (k) => settings.get(k) ?? null,
      addAuditLog: (uid, action, detail, ip) => rawDb.prepare('INSERT INTO audit_log (user_id, action, detail, ip) VALUES (?, ?, ?, ?)').run(uid, action, detail, ip),
    },
  };
  require.cache[notifyPath] = {
    id: notifyPath, filename: notifyPath, loaded: true,
    exports: { notify: { ops: (m) => { opsMsgs.push(m); return Promise.resolve(); } }, send: () => Promise.resolve() },
  };
  require.cache[loggerPath] = {
    id: loggerPath, filename: loggerPath, loaded: true,
    exports: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };

  t.after(async () => {
    delete require.cache[healthPath];
    for (const [k, mp] of Object.entries({ health: healthPath, db: dbPath, notify: notifyPath, logger: loggerPath })) {
      if (prev[k]) require.cache[mp] = prev[k]; else delete require.cache[mp];
    }
    rawDb.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const health = require(healthPath);

  // 1. High 1m load + low CPU (2.5%): never triggers across repeated reports
  for (let i = 0; i < 5; i++) {
    health.checkResourceThresholds(10, '法兰克福-银杏', { loadAvg: [2.5, 1.2, 0.4], cpuUsage: 2.5, memUsage: 30, diskUsage: 20 });
  }
  // 2. High 5m load + low CPU (3.0%): never triggers either
  for (let i = 0; i < 5; i++) {
    health.checkResourceThresholds(10, '法兰克福-银杏', { loadAvg: [2.8, 2.5, 1.8], cpuUsage: 3.0, memUsage: 30, diskUsage: 20 });
  }
  assert.equal(opsMsgs.length, 0);

  // 3. True sustained load (5m load > 2 AND CPU >= 60%): 1st and 2nd do NOT alert, 3rd consecutive alerts
  health.checkResourceThresholds(11, '东京-测试', { loadAvg: [3.4, 3.1, 2.2], cpuUsage: 82.5, memUsage: 40, diskUsage: 20 });
  health.checkResourceThresholds(11, '东京-测试', { loadAvg: [3.4, 3.1, 2.2], cpuUsage: 82.5, memUsage: 40, diskUsage: 20 });
  assert.equal(opsMsgs.length, 0);

  health.checkResourceThresholds(11, '东京-测试', { loadAvg: [3.4, 3.1, 2.2], cpuUsage: 82.5, memUsage: 40, diskUsage: 20 });
  assert.equal(opsMsgs.length, 1);
  assert.ok(opsMsgs[0].includes('5分钟负载: 3.10 (CPU 82.5%)'));

  // 4. Setting thresholds to '0' genuinely disables alerts
  settings.set('resource_alert_disk', '0');
  settings.set('resource_alert_mem', '0');
  settings.set('resource_alert_load', '0');
  health.invalidateAutomationSettingsCache();
  // Expire TTL or force fresh check by using clean settings helper directly
  await new Promise(r => setTimeout(r, 10));
  // Reset health module cache to read fresh resource settings cache
  delete require.cache[healthPath];
  const health2 = require(healthPath);
  for (let i = 0; i < 4; i++) {
    health2.checkResourceThresholds(12, '关闭测试', { loadAvg: [9.0, 9.0, 9.0], cpuUsage: 99, memUsage: 99, diskUsage: 99 });
  }
  assert.equal(opsMsgs.length, 1);
});
