/* logs.js — 日志相关 */

let currentLogType = 'system';
let _logsReqSeq = 0;
let _logSearchTimer = null;

function switchLogType(type) {
  currentLogType = type;
  document.querySelectorAll('.js-log-type-btn[data-logtype]').forEach(btn => {
    btn.className = btn.dataset.logtype === type
      ? 'text-xs px-3 py-1.5 rounded-lg transition bg-rose-600 text-white js-log-type-btn'
      : 'text-xs px-3 py-1.5 rounded-lg transition glass text-gray-400 hover:text-white js-log-type-btn';
  });
  loadLogs(1);
}

function renderLogsPagination(pager, page, pages) {
  pager.innerHTML = '';
  if (!pages || pages <= 1) return;
  const mkBtn = (text, targetPage, active) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = String(text);
    btn.className = active
      ? 'text-xs px-2.5 py-1 rounded-lg bg-rose-600 text-white'
      : 'text-xs px-2.5 py-1 rounded-lg glass text-gray-400 hover:text-white';
    if (!active) btn.addEventListener('click', () => loadLogs(targetPage));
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

function buildLogSourceCell(l) {
  const td = document.createElement('td');
  td.className = 'py-2 px-4 text-xs whitespace-nowrap';
  const ip = String(l.ip || '').trim();

  if (ip === 'system' || ip === 'agent' || ip === 'tg_bind' || ip === 'tg_checkin' || ip === 'web_fortune') {
    const badge = document.createElement('span');
    badge.className = ip === 'system'
      ? 'text-amber-400'
      : ip === 'agent'
        ? 'text-cyan-400'
        : 'text-emerald-400';
    badge.textContent = ip === 'system'
      ? '系统'
      : ip === 'agent'
        ? 'Agent'
        : ip === 'tg_bind'
          ? 'TG绑定'
          : ip === 'tg_checkin'
            ? 'TG签到'
            : '仙姑灵签';
    td.appendChild(badge);
    if (l.username) {
      const userSpan = document.createElement('span');
      userSpan.className = 'text-gray-400 ml-1';
      userSpan.textContent = '(' + l.username + ')';
      td.appendChild(userSpan);
    }
    return td;
  }

  const nameSpan = document.createElement('span');
  nameSpan.className = 'text-white';
  nameSpan.textContent = l.username || '-';
  td.appendChild(nameSpan);

  if (ip) {
    const ipSpan = document.createElement('span');
    ipSpan.className = 'text-gray-500 text-[11px] ml-1.5 font-mono';
    ipSpan.textContent = ip;
    td.appendChild(ipSpan);
  }
  return td;
}

async function loadLogs(page = 1) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const reqSeq = ++_logsReqSeq;
  const search = (document.getElementById('log-search')?.value || '').trim();
  const params = new URLSearchParams({
    page: String(safePage),
    type: currentLogType,
  });
  if (search) params.set('search', search);

  try {
    const res = await fetch('/admin/api/logs?' + params.toString());
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    if (reqSeq !== _logsReqSeq) return;

    const tbody = document.getElementById('log-body');
    tbody.innerHTML = '';
    const rows = d.rows || [];
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="py-8 px-4 text-gray-500 text-xs text-center">暂无匹配日志</td></tr>';
    } else {
      rows.forEach(l => {
        const tr = document.createElement('tr');
        tr.className = 'border-b border-white/5 hover:bg-white/[0.02]';

        const tdTime = document.createElement('td');
        tdTime.className = 'py-2 px-4 text-xs text-gray-500 whitespace-nowrap';
        tdTime.textContent = l.created_at_display || l.created_at || '-';

        const tdUser = buildLogSourceCell(l);

        const tdAction = document.createElement('td');
        tdAction.className = 'py-2 px-4 text-xs whitespace-nowrap';
        const labelSpan = document.createElement('span');
        labelSpan.className = 'text-gray-200';
        labelSpan.textContent = l.action_label || l.action || '-';
        tdAction.appendChild(labelSpan);
        if (l.action && l.action_label && l.action_label !== l.action) {
          const codeSpan = document.createElement('span');
          codeSpan.className = 'text-gray-600 text-[10px] ml-1.5 font-mono';
          codeSpan.textContent = l.action;
          tdAction.appendChild(codeSpan);
        }

        const tdDetail = document.createElement('td');
        tdDetail.className = 'py-2 px-4 text-xs text-gray-400 max-w-md truncate cursor-pointer';
        tdDetail.textContent = l.detail || '';
        tdDetail.title = l.detail || '';
        tdDetail.addEventListener('click', () => {
          const expanded = tdDetail.classList.toggle('truncate');
          if (!expanded) {
            tdDetail.classList.remove('max-w-md');
            tdDetail.classList.add('whitespace-pre-wrap', 'break-all', 'text-gray-200');
          } else {
            tdDetail.classList.add('max-w-md');
            tdDetail.classList.remove('whitespace-pre-wrap', 'break-all', 'text-gray-200');
          }
        });

        tr.append(tdTime, tdUser, tdAction, tdDetail);
        tbody.appendChild(tr);
      });
    }

    const pages = Math.max(1, Number(d.pages || 1));
    document.getElementById('log-info').textContent = '共 ' + (d.total || 0) + ' 条（第 ' + (d.page || 1) + '/' + pages + ' 页）';
    renderLogsPagination(document.getElementById('log-pager'), d.page || 1, pages);
  } catch (e) {
    if (reqSeq !== _logsReqSeq) return;
    console.error('loadLogs error', e);
    const tbody = document.getElementById('log-body');
    if (tbody) tbody.innerHTML = '<tr><td colspan="4" class="py-6 px-4 text-red-400 text-xs text-center">加载失败，请刷新重试</td></tr>';
  }
}

async function clearLogs(clearType = 'all') {
  const targetType = ['system', 'user', 'all'].includes(clearType) ? clearType : 'all';
  const msg = targetType === 'system'
    ? '确定清空全部「系统/告警」日志？此操作不可恢复'
    : targetType === 'user'
      ? '确定清空全部「操作日志」？此操作不可恢复'
      : '确定清空全部日志？此操作不可恢复';
  if (!await _confirm(msg)) return;
  try {
    const res = await fetch('/admin/api/logs/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' },
      body: JSON.stringify({ type: targetType }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.ok) {
      if (typeof showToast === 'function') showToast('❌ ' + (d.error || '清空失败'));
      return;
    }
    if (typeof showToast === 'function') showToast('✅ 已清理 ' + (d.cleared || 0) + ' 条日志');
    loadLogs(1);
  } catch (_) {
    if (typeof showToast === 'function') showToast('❌ 网络错误，清理失败');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('log-search')?.addEventListener('input', () => {
    clearTimeout(_logSearchTimer);
    _logSearchTimer = setTimeout(() => loadLogs(1), 300);
  });
});
