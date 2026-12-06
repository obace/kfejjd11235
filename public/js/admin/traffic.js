/* traffic.js — 流量统计相关 */

let currentRange = 'today';
let currentUserSort = 'total';
let currentNodeSort = 'total';
let currentTrafficPage = 1;
let trafficChart = null;
let _trafficReqSeq = 0;
let _nodeTrafficReqSeq = 0;

function closeUserDetailModal() {
  const modal = document.getElementById('user-detail-modal');
  if (modal) modal.classList.add('hidden');
}

function _getUserDetailCardStyle() {
  return 'width:min(680px,96vw);max-height:92vh;overflow-y:auto;margin:0 auto;';
}

function fmtBytes(b) {
  const n = Number(b || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  return (n / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0) + ' ' + u[i];
}

function escHtml(v) {
  if (v == null) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toSafeInt(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function getRangeDisplayLabel() {
  const map = { today: '今日', '7d': '近 7 天', '30d': '近 30 天', all: '全部累计' };
  if (currentRange === 'date') {
    const val = document.getElementById('traffic-date')?.value || '';
    return val ? ('指定日期 ' + val) : '今日';
  }
  return map[currentRange] || currentRange;
}

function getEffectiveRangeParam() {
  if (currentRange === 'date') {
    const dateVal = (document.getElementById('traffic-date')?.value || '').trim();
    return dateVal || 'today';
  }
  return currentRange;
}

function switchRange(range) {
  if (range === 'date') {
    const dateVal = (document.getElementById('traffic-date')?.value || '').trim();
    currentRange = dateVal ? 'date' : 'today';
  } else {
    currentRange = range;
  }
  document.querySelectorAll('#traffic-range-btns button').forEach(btn => {
    btn.className = (currentRange !== 'date' && btn.dataset.range === currentRange)
      ? 'js-traffic-range text-[11px] px-2.5 py-1 rounded-lg transition bg-rose-600 text-white'
      : 'js-traffic-range text-[11px] px-2.5 py-1 rounded-lg transition glass text-gray-400 hover:text-white';
  });
  loadTraffic(1);
}

function updateSortIcons(prefix, activeCol) {
  ['up', 'down', 'total'].forEach((col) => {
    const el = document.getElementById(prefix + col);
    if (el) el.textContent = col === activeCol ? '▼' : '';
  });
}

function sortUserTraffic(col) {
  if (!['up', 'down', 'total'].includes(col)) return;
  currentUserSort = col;
  updateSortIcons('traffic-sort-icon-', col);
  loadTraffic(1, { skipNodes: true });
}

function sortNodeTraffic(col) {
  if (!['up', 'down', 'total'].includes(col)) return;
  currentNodeSort = col;
  updateSortIcons('node-traffic-sort-icon-', col);
  loadNodeTraffic();
}

function renderTrafficOverview(overview) {
  if (!overview) return;
  if (overview.today) {
    const tUp = Number(overview.today.total_up || 0);
    const tDown = Number(overview.today.total_down || 0);
    const elTotal = document.getElementById('traffic-today-total');
    const elDetail = document.getElementById('traffic-today-detail');
    if (elTotal) elTotal.textContent = fmtBytes(tUp + tDown);
    if (elDetail) elDetail.textContent = '↑ ' + fmtBytes(tUp) + '　↓ ' + fmtBytes(tDown);
  }
  if (overview.global) {
    const gUp = Number(overview.global.total_up || 0);
    const gDown = Number(overview.global.total_down || 0);
    const elTotal = document.getElementById('traffic-global-total');
    const elDetail = document.getElementById('traffic-global-detail');
    if (elTotal) elTotal.textContent = fmtBytes(gUp + gDown);
    if (elDetail) elDetail.textContent = '↑ ' + fmtBytes(gUp) + '　↓ ' + fmtBytes(gDown);
  }
}

function renderTrafficPagination(pager, page, pages) {
  pager.innerHTML = '';
  if (!pages || pages <= 1) return;
  const mkBtn = (text, targetPage, active) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = String(text);
    btn.className = active
      ? 'text-xs px-2.5 py-1 rounded-lg bg-rose-600 text-white'
      : 'text-xs px-2.5 py-1 rounded-lg glass text-gray-400 hover:text-white';
    if (!active) btn.addEventListener('click', () => loadTraffic(targetPage, { skipNodes: true }));
    return btn;
  };
  if (page > 1) {
    pager.appendChild(mkBtn('«', 1, false));
    pager.appendChild(mkBtn('‹', page - 1, false));
  }
  let s = Math.max(1, page - 3);
  const e = Math.min(pages, s + 6);
  if (e - s < 6) s = Math.max(1, e - 6);
  for (let p = s; p <= e; p++) {
    pager.appendChild(mkBtn(p, p, p === page));
  }
  if (page < pages) {
    pager.appendChild(mkBtn('›', page + 1, false));
    pager.appendChild(mkBtn('»', pages, false));
  }
}

async function loadTraffic(page = 1, opts = {}) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  currentTrafficPage = safePage;
  const reqSeq = ++_trafficReqSeq;
  const rangeParam = getEffectiveRangeParam();
  const queryKey = currentRange === 'date' ? 'date' : 'range';
  const url = '/admin/api/traffic?' + queryKey + '=' + encodeURIComponent(rangeParam) + '&sortBy=' + encodeURIComponent(currentUserSort) + '&page=' + safePage;

  try {
    const res = await fetch(url);
    const d = await res.json().catch(() => ({}));
    if (reqSeq !== _trafficReqSeq) return;
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));

    renderTrafficOverview(d.overview);

    const summaryEl = document.getElementById('traffic-range-summary');
    if (summaryEl) {
      const sUp = Number(d.summary?.total_up || 0);
      const sDown = Number(d.summary?.total_down || 0);
      summaryEl.innerHTML =
        '<span>当前统计：<b class="text-white">' + escHtml(getRangeDisplayLabel()) + '</b> · 上榜用户合计 ↑ ' + fmtBytes(sUp) + ' / ↓ ' + fmtBytes(sDown) + '（总计 <b class="text-rose-400">' + fmtBytes(sUp + sDown) + '</b>）</span>' +
        '<span class="text-gray-500" title="节点流量与全站总流量含已注销用户的历史用量">注：全站累计与节点榜含已删用户历史</span>';
    }

    const body = document.getElementById('traffic-body');
    const offset = (d.page - 1) * 20;
    body.innerHTML = '';
    if (!d.rows || d.rows.length === 0) {
      body.innerHTML = '<tr><td colspan="5" class="py-6 px-4 text-gray-600 text-xs text-center">该时段暂无流量数据</td></tr>';
    } else {
      d.rows.forEach((u, i) => {
        const tr = document.createElement('tr');
        tr.className = 'border-b border-white/5 hover:bg-white/[0.02]';
        const safeUserId = toSafeInt(u.id, 0);
        const safeUsername = escHtml(u.username || '-');
        tr.innerHTML = `
          <td class="py-2 px-4 text-[11px] text-gray-500">${offset + i + 1}</td>
          <td class="py-2 px-4 text-xs"><a href="#" data-user-id="${safeUserId}" class="js-show-user-detail text-cyan-400 hover:text-cyan-300 hover:underline cursor-pointer">${safeUsername}</a></td>
          <td class="py-2 px-4 text-xs">${fmtBytes(u.total_up)}</td>
          <td class="py-2 px-4 text-xs">${fmtBytes(u.total_down)}</td>
          <td class="py-2 px-4 text-xs font-medium text-rose-400">${fmtBytes(u.total_up + u.total_down)}</td>
        `;
        tr.querySelector('.js-show-user-detail')?.addEventListener('click', (e) => {
          e.preventDefault();
          showUserDetail(safeUserId);
        });
        body.appendChild(tr);
      });
    }

    const pages = Math.max(1, Number(d.pages || 1));
    document.getElementById('traffic-info').textContent = '共 ' + d.total + ' 人（第 ' + d.page + '/' + pages + ' 页）';
    renderTrafficPagination(document.getElementById('traffic-pager'), d.page, pages);

    if (!opts.skipNodes) {
      loadNodeTraffic();
    }
  } catch (e) {
    if (reqSeq !== _trafficReqSeq) return;
    console.error('loadTraffic error', e);
    const body = document.getElementById('traffic-body');
    if (body) body.innerHTML = '<tr><td colspan="5" class="py-6 px-4 text-red-400 text-xs text-center">加载失败: ' + escHtml(e.message || '请刷新重试') + '</td></tr>';
  }
}

async function loadNodeTraffic() {
  const reqSeq = ++_nodeTrafficReqSeq;
  const rangeParam = getEffectiveRangeParam();
  const rangeLabelEl = document.getElementById('node-traffic-range-label');
  if (rangeLabelEl) rangeLabelEl.textContent = '当前统计：' + getRangeDisplayLabel();

  try {
    const res = await fetch('/admin/api/traffic/nodes?range=' + encodeURIComponent(rangeParam) + '&sortBy=' + encodeURIComponent(currentNodeSort));
    const d = await res.json().catch(() => ({}));
    if (reqSeq !== _nodeTrafficReqSeq) return;
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));

    const body = document.getElementById('node-traffic-body');
    body.innerHTML = '';
    if (!d.rows || d.rows.length === 0) {
      body.innerHTML = '<tr><td colspan="5" class="py-6 px-4 text-gray-600 text-xs text-center">暂无节点流量数据</td></tr>';
      return;
    }

    d.rows.forEach((n, i) => {
      const tr = document.createElement('tr');
      tr.className = 'border-b border-white/5 hover:bg-white/[0.02]';

      const tdRank = document.createElement('td');
      tdRank.className = 'py-2 px-4 text-[11px] text-gray-500';
      tdRank.textContent = String(i + 1);

      const tdName = document.createElement('td');
      tdName.className = 'py-2 px-4 text-xs text-white';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = n.name || '-';
      tdName.appendChild(nameSpan);

      const proto = String(n.protocol || 'vless');
      const protoBadge = document.createElement('span');
      protoBadge.className = proto === 'ss'
        ? 'text-[10px] bg-cyan-800/60 text-cyan-300 px-1.5 py-0.5 rounded ml-1.5'
        : proto === 'hy2'
          ? 'text-[10px] bg-amber-800/60 text-amber-300 px-1.5 py-0.5 rounded ml-1.5'
          : 'text-[10px] bg-indigo-800/60 text-indigo-300 px-1.5 py-0.5 rounded ml-1.5';
      protoBadge.textContent = proto === 'ss' ? 'SS' : proto === 'hy2' ? 'Hy2' : 'VLESS';
      tdName.appendChild(protoBadge);

      if (n.is_active === 0) {
        const offBadge = document.createElement('span');
        offBadge.className = 'text-[10px] bg-gray-500/20 text-gray-400 px-1.5 py-0.5 rounded ml-1';
        offBadge.textContent = '未在线';
        tdName.appendChild(offBadge);
      }

      const tdUp = document.createElement('td');
      tdUp.className = 'py-2 px-4 text-xs';
      tdUp.textContent = fmtBytes(n.total_up);

      const tdDown = document.createElement('td');
      tdDown.className = 'py-2 px-4 text-xs';
      tdDown.textContent = fmtBytes(n.total_down);

      const tdTotal = document.createElement('td');
      tdTotal.className = 'py-2 px-4 text-xs font-medium text-rose-400';
      tdTotal.textContent = fmtBytes((n.total_up || 0) + (n.total_down || 0));

      tr.append(tdRank, tdName, tdUp, tdDown, tdTotal);
      body.appendChild(tr);
    });
  } catch (e) {
    if (reqSeq !== _nodeTrafficReqSeq) return;
    console.error('loadNodeTraffic error', e);
    const body = document.getElementById('node-traffic-body');
    if (body) body.innerHTML = '<tr><td colspan="5" class="py-6 px-4 text-red-400 text-xs text-center">加载失败</td></tr>';
  }
}

async function loadTrafficChart() {
  try {
    const res = await fetch('/admin/api/traffic/trend?days=30');
    const data = await res.json();
    const ctx = document.getElementById('traffic-chart');
    if (!ctx) return;
    if (trafficChart) trafficChart.destroy();
    const labels = data.map(d => d.date.slice(5));
    const toGB = v => +(v / 1073741824).toFixed(3);
    const rawUp = data.map(d => Number(d.total_up || 0));
    const rawDown = data.map(d => Number(d.total_down || 0));
    trafficChart = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: '上传 (GB)', data: rawUp.map(toGB), borderColor: '#f43f5e', backgroundColor: 'rgba(244,63,94,0.1)', fill: true, tension: 0.3, pointRadius: 2 },
          { label: '下载 (GB)', data: rawDown.map(toGB), borderColor: '#8b5cf6', backgroundColor: 'rgba(139,92,246,0.1)', fill: true, tension: 0.3, pointRadius: 2 }
        ]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: '#9ca3af', font: { size: 11 } } },
          tooltip: {
            callbacks: {
              label(context) {
                const rawBytes = context.datasetIndex === 0 ? rawUp[context.dataIndex] : rawDown[context.dataIndex];
                const prefix = context.datasetIndex === 0 ? '上传: ' : '下载: ';
                return prefix + fmtBytes(rawBytes);
              }
            }
          }
        },
        scales: {
          x: { ticks: { color: '#6b7280', font: { size: 10 } }, grid: { color: 'rgba(255,255,255,0.03)' } },
          y: { ticks: { color: '#6b7280', font: { size: 10 }, callback: v => v + ' GB' }, grid: { color: 'rgba(255,255,255,0.05)' } }
        }
      }
    });
  } catch (e) { console.error('chart error', e); }
}

if (location.hash === '#traffic') {
  setTimeout(() => {
    loadTraffic(1);
    loadTrafficChart();
  }, 50);
}

function bindUserDetailModalActions(modal) {
  modal.querySelectorAll('[data-action="close-user-detail"]').forEach((btn) => {
    btn.addEventListener('click', closeUserDetailModal);
  });
  modal.querySelector('[data-action="toggle-user-block"]')?.addEventListener('click', async (e) => {
    const userId = toSafeInt(e.currentTarget.dataset.userId, 0);
    if (!userId) return;
    const res = await fetch('/admin/api/users/' + userId + '/toggle-block', {
      method: 'POST',
      headers: { 'X-CSRF-Token': _csrf, Accept: 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (data.ok) {
      showToast(data.message || '状态已更新');
      showUserDetail(userId);
    }
  });
  modal.querySelector('[data-action="reset-user-token"]')?.addEventListener('click', async (e) => {
    const userId = toSafeInt(e.currentTarget.dataset.userId, 0);
    if (!userId) return;
    const ok = await _confirm('重置该用户订阅链接并同步刷新全部节点 UUID？（旧节点配置将立即失效）');
    if (!ok) return;
    const res = await fetch('/admin/api/users/' + userId + '/reset-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': _csrf, Accept: 'application/json' },
      body: JSON.stringify({ rotateUuid: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      showToast('✅ ' + (data.message || '订阅与节点 UUID 已重置'));
      showUserDetail(userId);
    } else {
      showToast('❌ ' + (data.error || '重置失败'));
    }
  });
}

// 用户详情弹窗
async function showUserDetail(userId) {
  let modal = document.getElementById('user-detail-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'user-detail-modal';
    modal.className = 'fixed inset-0 z-50 hidden overflow-y-auto bg-black/60 backdrop-blur-sm p-3';
    modal.onclick = (e) => { if (e.target === modal) closeUserDetailModal(); };
    document.body.appendChild(modal);
  }
  modal.classList.add('flex', 'justify-center', 'items-center');
  modal.classList.remove('hidden');
  modal.innerHTML = `<div class="glass rounded-2xl p-6 mx-auto" style="${_getUserDetailCardStyle()}"><p class="text-gray-400 text-sm text-center">⏳ 加载中...</p></div>`;

  try {
    const res = await fetch('/admin/api/users/' + userId + '/detail');
    const d = await res.json();
    if (d.error) {
      modal.innerHTML = `<div class="glass rounded-2xl p-6 mx-auto" style="${_getUserDetailCardStyle()}"><p class="text-red-400">${escHtml(d.error)}</p><div class="pt-4 text-right"><button type="button" data-action="close-user-detail" class="text-xs px-3 py-1.5 rounded-lg bg-white/10 text-gray-300 hover:text-white">关闭</button></div></div>`;
      bindUserDetailModalActions(modal);
      return;
    }

    const u = d.info;
    const safeUsername = escHtml(u.username || '');
    const safeCreatedAt = escHtml(u.created_at_display || u.created_at || '未知');
    const safeLastLogin = escHtml(u.last_login_display || u.last_login || '未知');
    const safeExpiresAt = escHtml(u.expires_at_display || u.expires_at || '');
    const safeUserId = toSafeInt(u.id, 0);
    const safeTrustLevel = toSafeInt(u.trust_level, 0);
    const groupDefs = [{name:'普通用户',color:'#9ca3af',badge:''},{name:'VIP',color:'#34d399',badge:'🌿'},{name:'SVIP',color:'#a78bfa',badge:'👑'},{name:'SSVIP',color:'#fbbf24',badge:'💎'}];
    const g = groupDefs[Math.min(safeTrustLevel,3)] || groupDefs[0];
    const groupHtml = `<span style="background:#b8860b;color:#fff;padding:1px 7px;border-radius:6px;font-size:11px">${g.badge} ${escHtml(g.name)}</span>`;
    const badges = [];
    if (u.is_admin) badges.push('<span class="px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 text-[10px]">管理员</span>');
    if (u.is_blocked) badges.push('<span class="px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 text-[10px]">🚫 封禁</span>');
    if (u.is_frozen) badges.push('<span class="px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400 text-[10px]">❄️ 冻结</span>');

    const limitVal = Number(u.traffic_limit);
    const limitLabel = limitVal < 0
      ? '无限'
      : limitVal === 0
        ? '0 B（未分配额度）'
        : fmtBytes(limitVal) + '（账号总限额）';

    const ipsHtml = d.subAccess.ips.length > 0
      ? d.subAccess.ips.map(ip => `<div class="flex justify-between text-xs py-1 border-b border-white/5"><span class="text-gray-300">${escHtml(ip.ip || '')}</span><span class="text-gray-500">${toSafeInt(ip.count, 0)}次 · ${escHtml(ip.last_access_display || ip.last_access || '')}</span></div>`).join('')
      : '<p class="text-gray-600 text-xs">24h内无拉取记录</p>';

    const uasHtml = d.subAccess.uas.length > 0
      ? d.subAccess.uas.map(ua => {
        const rawUa = ua.ua || '';
        const safeUa = escHtml(rawUa);
        return `<div class="flex justify-between text-xs py-1 border-b border-white/5"><span class="text-gray-300 truncate mr-2" title="${safeUa}">${safeUa || '(空)'}</span><span class="text-gray-500 shrink-0">${toSafeInt(ua.count, 0)}次</span></div>`;
      }).join('')
      : '<p class="text-gray-600 text-xs">无UA记录</p>';

    const timelineHtml = d.subAccess.timeline.length > 0
      ? d.subAccess.timeline.slice(0, 10).map(t => `<div class="text-[11px] py-1 border-b border-white/5 text-gray-400"><span class="text-gray-500">${escHtml(t.time_display || t.time || '')}</span> · ${escHtml(t.ip || '')} · <span class="text-gray-600 truncate">${escHtml((t.ua || '').slice(0, 40))}</span></div>`).join('')
      : '<p class="text-gray-600 text-xs">无记录</p>';

    modal.innerHTML = `
      <div class="glass rounded-2xl p-4 space-y-4 mx-auto" style="${_getUserDetailCardStyle()}">
        <div class="sticky top-0 z-10 -mx-4 px-4 py-2 mb-1 bg-[#1a1520]/95 backdrop-blur-sm border-b border-white/10 flex items-center justify-between">
          <div>
            <h3 class="text-white font-semibold">${safeUsername}</h3>
            <div class="flex items-center gap-2 mt-1">
              ${groupHtml}
              ${badges.join(' ')}
            </div>
          </div>
          <button type="button" data-action="close-user-detail" class="text-gray-500 hover:text-white text-lg px-2 py-1" aria-label="关闭详情弹窗">✕</button>
        </div>

        <div class="grid grid-cols-2 gap-2 text-xs">
          <div class="glass rounded-xl p-3"><p class="text-gray-500 text-[10px]">今日流量</p><p class="text-white font-medium">${fmtBytes(d.todayTraffic.up + d.todayTraffic.down)}</p><p class="text-gray-500 text-[10px]">↑${fmtBytes(d.todayTraffic.up)} ↓${fmtBytes(d.todayTraffic.down)}</p></div>
          <div class="glass rounded-xl p-3"><p class="text-gray-500 text-[10px]">累计流量</p><p class="text-white font-medium">${fmtBytes(d.totalTraffic.up + d.totalTraffic.down)}</p><p class="text-gray-500 text-[10px]">↑${fmtBytes(d.totalTraffic.up)} ↓${fmtBytes(d.totalTraffic.down)}</p></div>
        </div>

        <div class="text-[11px] text-gray-500 space-y-1">
          <div>注册: ${safeCreatedAt} · 最后活跃: ${safeLastLogin}</div>
          ${u.expires_at ? '<div>到期: ' + safeExpiresAt + '</div>' : ''}
          <div>流量限额: ${limitLabel}</div>
        </div>

        <div>
          <h4 class="text-gray-400 text-xs font-medium mb-2">📡 订阅拉取 IP（24h）</h4>
          <div class="glass rounded-xl p-3 max-h-32 overflow-y-auto">${ipsHtml}</div>
        </div>

        <div>
          <h4 class="text-gray-400 text-xs font-medium mb-2">🔍 User-Agent（24h）</h4>
          <div class="glass rounded-xl p-3 max-h-32 overflow-y-auto">${uasHtml}</div>
        </div>

        <div>
          <h4 class="text-gray-400 text-xs font-medium mb-2">⏱ 最近拉取记录</h4>
          <div class="glass rounded-xl p-3 max-h-40 overflow-y-auto">${timelineHtml}</div>
        </div>

        <div class="flex flex-wrap gap-2 pt-2">
          <button type="button" data-action="toggle-user-block" data-user-id="${safeUserId}" class="text-xs px-3 py-1.5 rounded-lg ${u.is_blocked ? 'bg-emerald-600/40 text-emerald-300' : 'bg-red-500/20 text-red-400'} hover:opacity-80 transition">${u.is_blocked ? '✅ 解封' : '🚫 封禁'}</button>
          <button type="button" data-action="reset-user-token" data-user-id="${safeUserId}" class="text-xs px-3 py-1.5 rounded-lg bg-amber-500/20 text-amber-400 hover:opacity-80 transition">🔄 重置订阅</button>
          <button type="button" data-action="close-user-detail" class="text-xs px-3 py-1.5 rounded-lg bg-white/10 text-gray-300 hover:text-white transition ml-auto">关闭</button>
        </div>
      </div>
    `;
    bindUserDetailModalActions(modal);
  } catch (e) {
    modal.innerHTML = `<div class="glass rounded-2xl p-6 mx-auto" style="${_getUserDetailCardStyle()}"><p class="text-red-400 text-sm">加载失败: ${escHtml(e.message || '未知错误')}</p><div class="pt-4 text-right"><button type="button" data-action="close-user-detail" class="text-xs px-3 py-1.5 rounded-lg bg-white/10 text-gray-300 hover:text-white">关闭</button></div></div>`;
    bindUserDetailModalActions(modal);
  }
}
