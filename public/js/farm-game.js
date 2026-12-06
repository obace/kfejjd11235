const tg = window.Telegram && window.Telegram.WebApp;
try { if (tg) { tg.ready(); tg.expand(); } } catch (e) {}

function resolveInitData() {
  if (tg && tg.initData) return tg.initData;
  try {
    const hash = window.location.hash ? window.location.hash.slice(1) : '';
    if (hash) {
      const p = new URLSearchParams(hash).get('tgWebAppData');
      if (p) return p;
    }
  } catch (e) {}
  return '';
}

const initData = resolveInitData();
if (!initData) {
  const backBtn = document.getElementById('btnBackPanel');
  if (backBtn) backBtn.style.display = 'inline-flex';
}

const GROUPS = ['普通', 'VIP', 'SVIP', 'SSVIP'];
let state = null;
let neighbor = null;
let actionLocked = false;
let toastTimer = null;

function toast(msg) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

function fmtRemain(sec) {
  if (sec <= 0) return '即将成熟';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return h + '小时' + m + '分';
  if (m > 0) return m + '分' + s + '秒';
  return s + '秒';
}

// 4 阶段生长（20 小时成熟，每 5 小时一阶段）
function growStage(p) {
  const fallbackTotal = (state && state.cropHours ? state.cropHours * 3600 : 72000);
  const total = p.totalSec || fallbackTotal;
  const elapsed = Math.max(0, total - (p.remainingSec || 0));
  const ratio = Math.min(1, elapsed / total);
  const B = '/img/farm/';
  if (p.mature) return { icon: '🌾', img: B + 'stage4.png', label: '已成熟', sway: false, ripe: true, pct: 100 };
  if (ratio < 0.25) return { icon: '🌰', img: B + 'stage0.png', label: '种子期', sway: false, pct: ratio * 100 };
  if (ratio < 0.50) return { icon: '🌱', img: B + 'stage1.png', label: '幼苗期', sway: true, pct: ratio * 100 };
  if (ratio < 0.75) return { icon: '🌿', img: B + 'stage2.png', label: '生长期', sway: true, pct: ratio * 100 };
  return { icon: '🌾', img: B + 'stage3.png', label: '成熟前', sway: true, pct: ratio * 100 };
}

// 作物图标：无内联事件以严格兼容 CSP，加载失败时回退 emoji
function createCropIcon(imgSrc, emoji, extraClass) {
  const img = document.createElement('img');
  img.className = 'icon' + (extraClass || '');
  img.src = imgSrc + '?v=4';
  img.alt = '';
  img.addEventListener('error', function () {
    const fallback = document.createElement('div');
    fallback.className = 'icon' + (extraClass || '');
    fallback.textContent = emoji;
    img.replaceWith(fallback);
  }, { once: true });
  return img;
}

async function api(path, body) {
  try {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ initData: initData }, body || {})),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, error: '网络错误' };
  }
}

function render() {
  if (!state) return;
  document.getElementById('seeds').textContent = state.seeds;
  document.getElementById('seedcap').textContent = state.seedCap;
  document.getElementById('unlocked').textContent = state.unlocked;
  document.getElementById('total').textContent = state.totalPlots;
  document.getElementById('grouplabel').textContent = GROUPS[state.group] || '-';
  document.getElementById('yieldgb').textContent = state.cropYieldGb;

  const infHint = document.getElementById('infiniteHint');
  if (infHint) infHint.classList.toggle('hidden', !state.infinite);

  const mainBar = document.getElementById('mainActBar');
  if (mainBar) mainBar.classList.remove('hidden');
  const btnCheckin = document.getElementById('btnFarmCheckin');
  if (btnCheckin) btnCheckin.classList.remove('hidden');

  const btnHarvestAll = document.getElementById('btnHarvestAll');
  if (btnHarvestAll) {
    if ((state.matureCount || 0) > 0) {
      btnHarvestAll.classList.remove('hidden');
      btnHarvestAll.textContent = '🌾 一键收获 (' + state.matureCount + '块)';
    } else {
      btnHarvestAll.classList.add('hidden');
    }
  }

  const grid = document.getElementById('grid');
  grid.innerHTML = '';
  state.plots.forEach(function (p) {
    const d = document.createElement('div');
    if (p.locked) {
      d.className = 'plot locked';
      d.innerHTML = '<div class="icon">🔒</div><div class="nm">未解锁</div><div class="st">升级会员开通</div>';
    } else if (!p.planted) {
      d.className = 'plot empty';
      d.innerHTML = '<div class="badge">' + (p.slot + 1) + '</div>';
      d.addEventListener('click', function () { plant(p.slot); });
    } else if (p.mature) {
      d.className = 'plot mature';
      const label = state.infinite ? '✨ 点击收获' : ('✨ 收获 +' + p.expectedGb + 'GB');
      d.innerHTML = '<div class="badge">' + (p.slot + 1) + '</div>'
        + '<div class="timer ripe">' + label + '</div>';
      d.appendChild(createCropIcon('/img/farm/stage4.png', '🌾'));
      d.addEventListener('click', function () { harvest(p.slot); });
    } else {
      const g = growStage(p);
      d.className = 'plot';
      d.innerHTML = '<div class="badge">' + (p.slot + 1) + '</div>'
        + '<div class="timer" data-timer-slot="' + p.slot + '">⏳ ' + fmtRemain(p.remainingSec) + '</div>'
        + '<div class="gbar"><i data-bar-slot="' + p.slot + '" style="width:' + g.pct.toFixed(0) + '%"></i></div>';
      d.appendChild(createCropIcon(g.img, g.icon, g.sway ? ' sprout' : ''));
    }
    grid.appendChild(d);
  });
}

async function plant(slot) {
  if (actionLocked) return;
  if (state && state.seeds <= 0) { toast('没有种子啦，每天签到可领取种子～'); return; }
  actionLocked = true;
  try {
    const r = await api('/farm/api/plant', { slot: slot });
    if (r.action && !r.action.ok) {
      toast(r.action.error || '播种失败');
    } else if (!r.ok) {
      toast(r.error || '播种失败');
    } else {
      toast('🌱 播种成功');
      try { tg && tg.HapticFeedback && tg.HapticFeedback.impactOccurred('light'); } catch (e) {}
    }
    if (r.ok) { state = r; render(); }
  } finally {
    actionLocked = false;
  }
}

async function harvest(slot) {
  if (actionLocked) return;
  actionLocked = true;
  try {
    const r = await api('/farm/api/harvest', { slot: slot });
    if (r.action && r.action.ok) {
      toast(r.action.infinite ? '✅ 收获成功（无限流量无需追加配额）' : ('✅ 收获 +' + r.action.gainedGb + 'GB'));
      try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
    } else {
      toast((r.action && r.action.error) || r.error || '收获失败');
    }
    if (r.ok) { state = r; render(); }
  } finally {
    actionLocked = false;
  }
}

async function harvestAll() {
  if (actionLocked) return;
  const btn = document.getElementById('btnHarvestAll');
  actionLocked = true;
  if (btn) btn.disabled = true;
  try {
    const r = await api('/farm/api/harvest-all', {});
    if (r.action && r.action.ok) {
      toast(r.action.infinite
        ? ('🌾 已收获 ' + r.action.count + ' 块作物（无限流量无需追加配额）')
        : ('🌾 收获' + r.action.count + '块 +' + r.action.gainedGb + 'GB'));
      try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
    } else {
      toast('没有可收获的作物');
    }
    if (r.ok) { state = r; render(); }
  } finally {
    if (btn) btn.disabled = false;
    actionLocked = false;
  }
}

// ───────── 邻居农场 / 偷菜 ─────────
const nFarm = document.getElementById('nFarm');

function closeNeighbor() {
  nFarm.classList.remove('show');
  neighbor = null;
  load();
}

function renderNeighbor() {
  if (!neighbor) return;
  document.getElementById('nName').textContent = neighbor.victimName || '邻居';
  document.getElementById('nPer').textContent = neighbor.stealPerGb;
  document.getElementById('nLeft').textContent = neighbor.stealLeftToday;

  const ng = document.getElementById('ngrid');
  ng.innerHTML = '';
  (neighbor.plots || []).forEach(function (p) {
    const d = document.createElement('div');
    if (p.locked) {
      d.className = 'plot locked';
      d.innerHTML = '<div class="icon">🔒</div><div class="nm">未解锁</div><div class="st">邻居还没开通</div>';
    } else if (!p.planted) {
      d.className = 'plot empty';
      d.innerHTML = '<div class="badge">' + (p.slot + 1) + '</div><div class="st" style="margin-top:56px;opacity:.75">空地一块</div>';
    } else if (p.mature) {
      if (p.stolenByMe || p.stealableLeftGb <= 0) {
        d.className = 'plot taken';
        d.innerHTML = '<div class="badge">' + (p.slot + 1) + '</div>'
          + '<div class="ntag">' + (p.stolenByMe ? '你偷过啦' : '已被偷光') + '</div>';
        d.appendChild(createCropIcon('/img/farm/stage4.png', '🌾'));
      } else {
        d.className = 'plot mature';
        d.innerHTML = '<div class="badge">' + (p.slot + 1) + '</div>'
          + '<div class="ntag">可偷 ' + p.stealableLeftGb + 'GB</div>'
          + '<div class="timer ripe">🥬 偷 +' + neighbor.stealPerGb + 'GB</div>';
        d.appendChild(createCropIcon('/img/farm/stage4.png', '🌾'));
        d.addEventListener('click', function () { steal(p.slot); });
      }
    } else {
      const g = growStage(p);
      d.className = 'plot';
      d.innerHTML = '<div class="badge">' + (p.slot + 1) + '</div>'
        + '<div class="timer" data-ntimer-slot="' + p.slot + '">⏳ ' + fmtRemain(p.remainingSec) + '</div>'
        + '<div class="gbar"><i data-nbar-slot="' + p.slot + '" style="width:' + g.pct.toFixed(0) + '%"></i></div>';
      d.appendChild(createCropIcon(g.img, g.icon, g.sway ? ' sprout' : ''));
    }
    ng.appendChild(d);
  });
}

async function visitNeighbor() {
  if (actionLocked) return;
  actionLocked = true;
  try {
    const r = await api('/farm/api/visit', {});
    if (!r.ok) { toast(r.error || '没有可逛的农场'); return; }
    neighbor = r;
    renderNeighbor();
    nFarm.classList.add('show');
    nFarm.scrollTop = 0;
  } finally {
    actionLocked = false;
  }
}

async function steal(slot) {
  if (!neighbor || actionLocked) return;
  actionLocked = true;
  try {
    const r = await api('/farm/api/steal', { victimId: neighbor.victimId, slot: slot });
    if (r.ok) {
      toast(r.infinite
        ? ('🥬 偷菜成功（无限流量无需追加配额）！今天还能偷 ' + r.stealLeftToday + ' 次')
        : ('🥬 偷到 +' + r.gainedGb + 'GB！今天还能偷 ' + r.stealLeftToday + ' 次'));
      try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
      const p = (neighbor.plots || []).find(function (x) { return x.slot === slot; });
      if (p) {
        p.stealableLeftGb = Math.max(0, p.stealableLeftGb - neighbor.stealPerGb);
        p.stolenByMe = true;
      }
      neighbor.stealLeftToday = r.stealLeftToday;
      renderNeighbor();
      if (r.stealLeftToday <= 0) { toast('今天偷菜次数已用完，明天再来～'); }
    } else {
      toast(r.error || '偷菜失败');
      actionLocked = false;
      await visitNeighbor();
      return;
    }
  } finally {
    actionLocked = false;
  }
}

async function doFarmCheckin() {
  if (actionLocked) return;
  const btn = document.getElementById('btnFarmCheckin');
  actionLocked = true;
  if (btn) btn.disabled = true;
  try {
    const r = await api('/farm/api/checkin', {});
    if (!r.ok) {
      toast(r.error || '请先绑定 Telegram 账号后再进行签到');
      return;
    }
    state = r;
    render();
    const c = r.checkin || {};
    if (c.alreadyCheckedIn) {
      toast('📌 今天已经签到过了（连续 ' + c.streak + ' 天 · 累计 ' + c.totalCheckins + ' 天）');
    } else if (c.ok) {
      toast('📌 签到成功！' + (c.seedFull ? '仓库种子已满' : ('获得 ' + c.grantedSeeds + ' 颗种子')) + '（连续 ' + c.streak + ' 天）');
      try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
    } else {
      toast(c.error || '签到失败');
    }
  } finally {
    if (btn) btn.disabled = false;
    actionLocked = false;
  }
}

function renderUnbound(msg) {
  const grid = document.getElementById('grid');
  if (grid) {
    grid.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'unbound-card';
    const h3 = document.createElement('h3');
    h3.textContent = '尚未绑定 Telegram 账号';
    const para = document.createElement('p');
    para.textContent = msg || '每日签到领种子与种菜收获需要先绑定 Telegram 账号。';
    const link = document.createElement('a');
    link.href = '/';
    link.textContent = '返回面板绑定 TG';
    card.appendChild(h3);
    card.appendChild(para);
    card.appendChild(link);
    grid.appendChild(card);
  }
  const mainBar = document.getElementById('mainActBar');
  if (mainBar) mainBar.classList.add('hidden');
  const btnCheckin = document.getElementById('btnFarmCheckin');
  if (btnCheckin) btnCheckin.classList.add('hidden');
}

function tickCountdowns() {
  let needReload = false;
  if (state && Array.isArray(state.plots) && !neighbor) {
    state.plots.forEach(function (p) {
      if (p.planted && !p.mature && p.remainingSec > 0) {
        p.remainingSec -= 1;
        const timerEl = document.querySelector('[data-timer-slot="' + p.slot + '"]');
        if (timerEl) timerEl.textContent = '⏳ ' + fmtRemain(p.remainingSec);
        const barEl = document.querySelector('[data-bar-slot="' + p.slot + '"]');
        if (barEl) barEl.style.width = growStage(p).pct.toFixed(0) + '%';
        if (p.remainingSec <= 0) needReload = true;
      }
    });
  }
  if (neighbor && Array.isArray(neighbor.plots)) {
    neighbor.plots.forEach(function (p) {
      if (p.planted && !p.mature && p.remainingSec > 0) {
        p.remainingSec -= 1;
        const timerEl = document.querySelector('[data-ntimer-slot="' + p.slot + '"]');
        if (timerEl) timerEl.textContent = '⏳ ' + fmtRemain(p.remainingSec);
        const barEl = document.querySelector('[data-nbar-slot="' + p.slot + '"]');
        if (barEl) barEl.style.width = growStage(p).pct.toFixed(0) + '%';
        if (p.remainingSec <= 0) {
          p.mature = true;
          p.stealableLeftGb = neighbor.stealPerGb ? 2 : 0;
        }
      }
    });
  }
  if (needReload && !actionLocked) load();
}

const btnHarvestAllEl = document.getElementById('btnHarvestAll');
if (btnHarvestAllEl) btnHarvestAllEl.addEventListener('click', harvestAll);
const btnVisitEl = document.getElementById('btnVisit');
if (btnVisitEl) btnVisitEl.addEventListener('click', visitNeighbor);
const nNextEl = document.getElementById('nNext');
if (nNextEl) nNextEl.addEventListener('click', visitNeighbor);
const nDoneEl = document.getElementById('nDone');
if (nDoneEl) nDoneEl.addEventListener('click', closeNeighbor);
const btnFarmCheckin = document.getElementById('btnFarmCheckin');
if (btnFarmCheckin) btnFarmCheckin.addEventListener('click', doFarmCheckin);

async function load() {
  const r = await api('/farm/api/state', {});
  if (!r.ok) {
    if (r.unboundTg) {
      renderUnbound(r.error);
      return;
    }
    const grid = document.getElementById('grid');
    if (grid) { grid.innerHTML = ''; const d = document.createElement('div'); d.className = 'loading'; d.textContent = r.error || '加载失败'; grid.appendChild(d); }
    return;
  }
  state = r;
  render();
}

load();
setInterval(tickCountdowns, 1000);
setInterval(function () { if (!neighbor) load(); }, 30000);
