(() => {
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    try { tg.ready(); tg.expand(); } catch (_) {}
  }
  const initData = tg && tg.initData ? tg.initData : '';
  const btnBack = document.getElementById('btnBackPanel');
  if (btnBack && initData) {
    btnBack.style.display = 'none';
  }

  let toastTimer = null;
  function toast(msg, ms = 2600) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function formatBytes(bytes) {
    if (bytes < 0) return '∞ (无限)';
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return (bytes / Math.pow(1024, i)).toFixed(2) + ' ' + units[i];
  }

  function renderGlobalStats(gs) {
    if (!gs) return;
    const elUsers = document.getElementById('statUniqueUsers');
    const elDraws = document.getElementById('statTotalDraws');
    const elBonus = document.getElementById('statTotalBonus');
    if (elUsers) elUsers.textContent = (Number(gs.uniqueUsers) || 0).toLocaleString('en-US') + ' 人';
    if (elDraws) elDraws.textContent = (Number(gs.totalDraws) || 0).toLocaleString('en-US') + ' 次';
    if (elBonus) elBonus.textContent = formatBytes(Number(gs.totalBonusBytes) || 0);
  }

  async function api(url) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData }),
    });
    return r.json();
  }

  const stageUnbound = document.getElementById('stageUnbound');
  const stageIneligible = document.getElementById('stageIneligible');
  const stageDraw = document.getElementById('stageDraw');
  const stageResult = document.getElementById('stageResult');
  const stageResultWrap = document.getElementById('stageResultWrap') || stageResult;
  const actBar = document.getElementById('actBar');
  const btnDraw = document.getElementById('btnDraw');
  const cylinderBox = document.getElementById('cylinderBox');

  function setHidden(el, hide) {
    if (!el) return;
    el.classList.toggle('hidden', !!hide);
  }

  function renderEligibilityBar(elig) {
    const el = document.getElementById('curEligibility');
    if (!el || !elig) return;
    const req = Number(elig.requiredCheckins || 15);
    const prev = Number(elig.prevCheckins || 0);
    el.textContent = elig.eligible
      ? `✅ ${prev}/${req} 天 · 已解锁`
      : `🔒 ${prev}/${req} 天 · 未解锁`;
  }

  function renderIneligibleStage(elig) {
    setHidden(stageUnbound, true);
    setHidden(stageDraw, true);
    setHidden(stageResultWrap, true);
    setHidden(actBar, true);
    setHidden(stageIneligible, false);
    const statusEl = document.getElementById('curStatus');
    if (statusEl) statusEl.textContent = '上月签到不足';
    if (!elig) return;

    const req = Number(elig.requiredCheckins || 15);
    const prev = Number(elig.prevCheckins || 0);
    const cur = Number(elig.currentMonthCheckins || 0);

    const prevLabel = document.getElementById('eligPrevLabel');
    const prevText = document.getElementById('eligPrevText');
    const prevBar = document.getElementById('eligPrevBar');
    if (prevLabel) prevLabel.textContent = `上月（${elig.prevMonth}）TG 签到`;
    if (prevText) prevText.textContent = `${prev} / ${req} 天`;
    if (prevBar) {
      prevBar.style.width = Math.min(100, Math.round((prev / req) * 100)) + '%';
      prevBar.classList.toggle('done', prev >= req);
    }

    const curLabel = document.getElementById('eligCurLabel');
    const curText = document.getElementById('eligCurText');
    const curBar = document.getElementById('eligCurBar');
    if (curLabel) curLabel.textContent = `本月（${elig.currentMonth}）TG 签到`;
    if (curText) curText.textContent = `${cur} / ${req} 天`;
    if (curBar) {
      curBar.style.width = Math.min(100, Math.round((cur / req) * 100)) + '%';
      curBar.classList.toggle('done', cur >= req);
    }
  }

  function renderResult(rec, isJustDrawn) {
    setHidden(stageUnbound, true);
    setHidden(stageIneligible, true);
    setHidden(stageDraw, true);
    setHidden(actBar, true);
    if (stageResult) stageResult.dataset.tier = rec.tierKey || 'a';
    setHidden(stageResultWrap, false);

    document.getElementById('curMonth').textContent = rec.month;
    document.getElementById('curRemaining').textContent = rec.afterRemainingBytes < 0
      ? '∞ (无限)'
      : formatBytes(rec.afterRemainingBytes);
    document.getElementById('curStatus').textContent = `已求签（${rec.levelName}）`;

    document.getElementById('resBadge').textContent = `${rec.badge} · ${rec.rateLabel}`;
    document.getElementById('resTitle').textContent = `「${rec.title}」`;
    document.getElementById('resPoem').textContent = rec.poem;

    const statsEl = document.getElementById('resStats');
    if (rec.beforeRemainingBytes < 0) {
      statsEl.innerHTML =
        `<div class="s-row"><span>求签月份</span><b>${rec.month}</b></div>` +
        `<div class="s-row total"><span>当前剩余流量</span><b>∞ (无限流量)</b></div>`;
    } else {
      statsEl.innerHTML =
        `<div class="s-row"><span>求签前剩余流量</span><b>${formatBytes(rec.beforeRemainingBytes)}</b></div>` +
        `<div class="s-row bonus"><span>灵签直赠流量 (${rec.levelName})</span><b>+${formatBytes(rec.bonusBytes)}</b></div>` +
        `<div class="s-row total"><span>求签后剩余流量</span><b>${formatBytes(rec.afterRemainingBytes)}</b></div>`;
    }

    document.getElementById('resNote').textContent = isJustDrawn
      ? '🎉 灵签赠流已直接到账！每月限求 1 次，下月 1 日 00:00 重置'
      : `✨ 你在 ${rec.month} 月已求过签，每月 1 日 00:00 重置求签次数`;
  }

  async function loadState() {
    try {
      const d = await api('/farm/api/fortune/state');
      if (d.globalStats) renderGlobalStats(d.globalStats);
      if (d.eligibility) renderEligibilityBar(d.eligibility);
      if (!d.ok) {
        if (d.unboundTg) {
          document.getElementById('curStatus').textContent = '未绑定 TG';
          document.getElementById('curRemaining').textContent = '-';
          const elElig = document.getElementById('curEligibility');
          if (elElig) elElig.textContent = '-';
          setHidden(stageUnbound, false);
          setHidden(stageIneligible, true);
          setHidden(stageDraw, true);
          setHidden(stageResultWrap, true);
          setHidden(actBar, true);
          return;
        }
        toast(d.error || '加载失败');
        return;
      }

      document.getElementById('curMonth').textContent = d.month;
      document.getElementById('curRemaining').textContent = d.infinite
        ? '∞ (无限)'
        : formatBytes(d.remainingBytes || 0);

      if (d.drawn && d.record) {
        renderResult(d.record, false);
      } else if (d.eligibility && !d.eligibility.eligible) {
        renderIneligibleStage(d.eligibility);
      } else {
        document.getElementById('curStatus').textContent = '本月可求签 (剩 1 次)';
        setHidden(stageUnbound, true);
        setHidden(stageIneligible, true);
        setHidden(stageResultWrap, true);
        setHidden(stageDraw, false);
        setHidden(actBar, false);
      }
    } catch (e) {
      toast('网络错误，请刷新重试');
    }
  }

  let drawing = false;
  async function doDraw() {
    if (drawing) return;
    drawing = true;
    if (btnDraw) {
      btnDraw.disabled = true;
      btnDraw.textContent = '🏮 正在摇签祈福...';
    }
    if (cylinderBox) cylinderBox.classList.add('shaking');

    try {
      const [d] = await Promise.all([
        api('/farm/api/fortune/draw'),
        new Promise(r => setTimeout(r, 1200)),
      ]);
      if (d.globalStats) renderGlobalStats(d.globalStats);
      if (d.eligibility) renderEligibilityBar(d.eligibility);
      if (!d.ok) {
        if (d.alreadyDrawn && d.record) {
          renderResult(d.record, false);
        } else if (d.ineligible && d.eligibility) {
          renderIneligibleStage(d.eligibility);
          toast(d.error || '暂未满足求签资格', 3500);
        } else {
          toast(d.error || '求签失败', 3500);
        }
        return;
      }
      if (tg && tg.HapticFeedback) {
        try { tg.HapticFeedback.notificationOccurred('success'); } catch (_) {}
      }
      renderResult(d.record, true);
      toast(`🎉 抽中【${d.record.levelName}·${d.record.title}】！`);
    } catch (e) {
      toast('网络错误，请稍后重试');
    } finally {
      if (cylinderBox) cylinderBox.classList.remove('shaking');
      if (btnDraw) {
        btnDraw.disabled = false;
        btnDraw.textContent = '🏮 诚心摇签（本月限 1 次）';
      }
      drawing = false;
    }
  }

  if (btnDraw) btnDraw.addEventListener('click', doDraw);
  if (cylinderBox) cylinderBox.addEventListener('click', doDraw);

  loadState();
})();
