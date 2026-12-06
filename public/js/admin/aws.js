/* aws.js — AWS 账号管理、实例仪表盘、绑定/解绑、新建实例 */

window._awsAccounts = [];

async function loadAwsConfig() {
  const res = await fetch('/admin/api/aws/config');
  const cfg = await res.json();
  window._awsAccounts = cfg.accounts || [];
  const el = document.getElementById('aws-status');
  const list = document.getElementById('aws-accounts');
  const bindSel = document.getElementById('bind-account-id');

  if (cfg.configured) {
    el.textContent = '✅ ' + cfg.count + ' 个账号';
    el.className = 'text-xs px-2 py-0.5 rounded-full bg-white/10 text-gray-300';
  } else {
    el.textContent = '未配置';
    el.className = 'text-xs px-2 py-0.5 rounded-full bg-gray-500/20 text-gray-400';
  }

  list.innerHTML = (cfg.accounts || []).map(a =>
    '<div class="flex items-center justify-between rounded-xl bg-black/20 border border-white/5 px-3 py-2.5">' +
    '<div class="min-w-0"><div class="text-xs text-white font-medium truncate">#' + escapeHtml(a.id) + ' ' + escapeHtml(a.name) +
    (a.enabled ? '' : ' <span class="text-[10px] px-1.5 py-0.5 rounded bg-gray-500/20 text-gray-400">已禁用</span>') + '</div>' +
    '<div class="text-[11px] text-gray-500 mt-0.5 truncate">' + escapeHtml(a.accessKeyMasked) +
    (a.socks5_host ? ' · SOCKS ' + escapeHtml(a.socks5_host) + ':' + escapeHtml(a.socks5_port) + (a.hasSocksAuth ? ' (已认证)' : '') : '') + '</div></div>' +
    '<div class="flex items-center gap-2">' +
    '<button type="button" data-action="edit-aws-account" data-aws-id="' + parseInt(a.id) + '" class="text-gray-300 hover:text-white text-xs px-2 py-1 rounded-lg bg-white/5 border border-white/10">编辑</button>' +
    '<button type="button" data-action="delete-aws-account" data-aws-id="' + parseInt(a.id) + '" class="text-red-400 hover:text-red-300 text-xs px-2 py-1 rounded-lg bg-red-500/10 border border-red-500/20">删除</button>' +
    '</div></div>'
  ).join('') || '<p class="text-gray-500 text-xs">暂无 AWS 账号</p>';

  if (!list.dataset.boundActions) {
    list.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action][data-aws-id]');
      if (!btn) return;
      const id = parseInt(btn.dataset.awsId, 10);
      if (!Number.isFinite(id)) return;
      if (btn.dataset.action === 'edit-aws-account') editAwsAccount(id);
      if (btn.dataset.action === 'delete-aws-account') deleteAwsAccount(id);
    });
    list.dataset.boundActions = '1';
  }

  bindSel.innerHTML = (cfg.accounts || []).map(a => '<option value="' + escapeHtml(a.id) + '">#' + escapeHtml(a.id) + ' ' + escapeHtml(a.name) + '</option>').join('');
}

async function saveAwsConfig() {
  const name = document.getElementById('aws-name').value.trim();
  const ak = document.getElementById('aws-ak').value.trim();
  const sk = document.getElementById('aws-sk').value.trim();
  const socks5Url = document.getElementById('aws-socks-url').value.trim();
  if (!name) { toast('请填写账号名', 2500, 'error'); return; }
  if (!ak) { toast('请填写 Access Key', 2500, 'error'); return; }
  if (!sk) { toast('请填写 Secret Key', 2500, 'error'); return; }

  const res = await fetch('/admin/api/aws/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' },
    body: JSON.stringify({ name, accessKey: ak, secretKey: sk, socks5Url })
  });
  if (res.ok) {
    showToast('✅ AWS 账号已新增');
    ['aws-name', 'aws-ak', 'aws-sk', 'aws-socks-url'].forEach(id => document.getElementById(id).value = '');
    document.getElementById('aws-socks-test-result').textContent = '';
    loadAwsConfig();
  } else {
    const d = await res.json().catch(() => ({}));
    showToast('❌ ' + (d.error || '保存失败'));
  }
}

async function testSocksProxyInput(inputId, resultId) {
  const socks5Url = document.getElementById(inputId).value.trim();
  const resultEl = document.getElementById(resultId);
  if (!socks5Url) { showToast('请先填写 SOCKS5 URL'); return; }
  resultEl.textContent = '验证中...';
  const res = await fetch('/admin/api/aws/socks-test', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' },
    body: JSON.stringify({ socks5Url })
  });
  const d = await res.json().catch(() => ({}));
  if (res.ok && d.ok) {
    resultEl.textContent = '✅ 代理可用，出口 IP: ' + d.ip;
    resultEl.className = 'text-[11px] text-emerald-400 mt-1';
  } else {
    resultEl.textContent = '❌ 验证失败: ' + (d.error || '未知错误');
    resultEl.className = 'text-[11px] text-red-400 mt-1';
  }
}

async function testSocksProxy() {
  return testSocksProxyInput('aws-socks-url', 'aws-socks-test-result');
}

async function deleteAwsAccount(id) {
  if (!await _confirm('确定删除该 AWS 账号？')) return;
  const res = await fetch('/admin/api/aws/config/' + id, { method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' } });
  if (res.ok) { showToast('✅ 已删除账号'); loadAwsConfig(); }
  else showToast('❌ 删除失败');
}

function editAwsAccount(id) {
  const a = (window._awsAccounts || []).find(x => x.id === id);
  if (!a) { showToast('账号不存在'); return; }
  document.getElementById('edit-aws-id').value = id;
  document.getElementById('edit-aws-name').value = a.name || '';
  const akInput = document.getElementById('edit-aws-ak');
  const skInput = document.getElementById('edit-aws-sk');
  if (akInput) {
    akInput.value = '';
    akInput.placeholder = a.accessKeyMasked ? ('留空保留（当前 ' + a.accessKeyMasked + '）') : '留空保留原 AK';
  }
  if (skInput) skInput.value = '';
  const enabledEl = document.getElementById('edit-aws-enabled');
  if (enabledEl) enabledEl.checked = !!a.enabled;
  document.getElementById('edit-aws-socks').value = a.socks5_host ? 'socks5://' + a.socks5_host + ':' + (a.socks5_port || 1080) : '';
  document.getElementById('edit-aws-socks-hint')?.classList.toggle('hidden', !a.hasSocksAuth);
  document.getElementById('edit-aws-socks-test').textContent = '';
  document.getElementById('aws-edit-modal').classList.remove('hidden');
}

function closeAwsEditModal() {
  document.getElementById('aws-edit-modal').classList.add('hidden');
}

async function saveAwsEdit() {
  const id = parseInt(document.getElementById('edit-aws-id').value);
  const name = document.getElementById('edit-aws-name').value.trim();
  const socks5Url = document.getElementById('edit-aws-socks').value.trim();
  const accessKey = (document.getElementById('edit-aws-ak')?.value || '').trim();
  const secretKey = (document.getElementById('edit-aws-sk')?.value || '').trim();
  const enabledEl = document.getElementById('edit-aws-enabled');
  if (!id) { showToast('参数错误'); return; }
  if (!name) { showToast('账号名不能为空'); return; }
  const payload = { name, socks5Url };
  if (accessKey) payload.accessKey = accessKey;
  if (secretKey) payload.secretKey = secretKey;
  if (enabledEl) payload.enabled = !!enabledEl.checked;
  const res = await fetch('/admin/api/aws/config/' + id, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' },
    body: JSON.stringify(payload)
  });
  const d = await res.json().catch(() => ({}));
  if (res.ok) { showToast('✅ 账号已更新'); closeAwsEditModal(); loadAwsConfig(); }
  else showToast('❌ ' + (d.error || '更新失败'));
}

async function refreshAwsBindings() {
  const box = document.getElementById('aws-node-bindings');
  if (!box) return;
  try {
    const res = await fetch('/admin/api/aws/bindings', { cache: 'no-store' });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.ok || !Array.isArray(d.nodes)) return;
    box.innerHTML = d.nodes.map(n =>
      '<div class="flex items-center justify-between p-3 rounded-xl bg-black/20">' +
      '<div class="flex items-center gap-2">' +
      '<span class="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-gray-300 uppercase">' + escapeHtml(n.protocol || 'vless') + '</span>' +
      '<span class="text-white text-sm">' + escapeHtml(n.name) + '</span>' +
      '<span class="text-gray-500 text-xs">' + escapeHtml(n.host) + '</span>' +
      (n.aws_instance_id
        ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-300">' + escapeHtml(n.aws_type || 'ec2') + ': ' + escapeHtml(n.aws_instance_id) + ' (账号#' + escapeHtml(n.aws_account_id || '-') + ')</span>'
        : '') +
      '</div>' +
      '<div class="flex items-center gap-2">' +
      (n.aws_instance_id
        ? '<button type="button" class="text-xs bg-amber-600 hover:bg-amber-500 text-white px-3 py-1 rounded-lg transition js-swap-node-ip" data-node-id="' + Number(n.id) + '" data-node-name="' + escapeHtml(n.name) + '">🔄 换 IP</button>' +
          '<button type="button" class="text-xs text-gray-500 hover:text-red-400 js-unbind-aws" data-node-id="' + Number(n.id) + '">解绑</button>'
        : '<button type="button" class="text-xs text-blue-400 hover:text-blue-300 js-show-bind-aws" data-node-id="' + Number(n.id) + '">绑定</button>') +
      '</div></div>'
    ).join('') || '<p class="text-gray-500 text-xs">暂无可绑定节点</p>';
  } catch (_) {}
}

function showBindAws(nodeId) {
  document.getElementById('bind-node-id').value = nodeId;
  if (!window._awsAccounts || window._awsAccounts.length === 0) { showToast('请先新增 AWS 账号'); return; }
  document.getElementById('aws-bind-modal').classList.remove('hidden');
}

async function confirmBindAws() {
  const nodeId = document.getElementById('bind-node-id').value;
  const data = {
    aws_account_id: parseInt(document.getElementById('bind-account-id').value),
    aws_instance_id: document.getElementById('bind-instance-id').value.trim(),
    aws_type: document.getElementById('bind-type').value,
    aws_region: document.getElementById('bind-region').value || null
  };
  if (!data.aws_account_id) { showToast('请选择 AWS 账号'); return; }
  if (!data.aws_instance_id) { showToast('请填写实例 ID'); return; }
  const res = await fetch('/admin/api/nodes/' + nodeId + '/aws-bind', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' }, body: JSON.stringify(data) });
  if (res.ok) {
    showToast('✅ 已绑定');
    document.getElementById('aws-bind-modal').classList.add('hidden');
    await refreshAwsBindings();
    loadAllInstances(true);
  } else {
    const d = await res.json().catch(() => ({}));
    showToast('❌ ' + (d.error || '绑定失败'));
  }
}

async function unbindAws(nodeId) {
  if (!await _confirm('确定解绑？')) return;
  const res = await fetch('/admin/api/nodes/' + nodeId + '/aws-bind', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' }, body: JSON.stringify({ aws_instance_id: null, aws_type: null, aws_region: null, aws_account_id: null }) });
  if (res.ok) {
    showToast('✅ 已解绑');
    await refreshAwsBindings();
    loadAllInstances(true);
  } else {
    showToast('❌ 解绑失败');
  }
}

async function swapNodeIp(nodeId, nodeName, btn) {
  if (!await _confirm('确定给 ' + nodeName + ' 换 IP？将分配新 IP 并替换旧 IP')) return;
  const done = btnLoading(btn, '🔄 换IP中...');
  try {
    const res = await fetch('/admin/api/nodes/' + nodeId + '/swap-ip', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' } });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      toast('✅ 换 IP 成功: ' + (data.newIp || ''), 2800);
      refreshAwsBindings();
      setTimeout(() => loadAllInstances(true), 1500);
    } else {
      toast('❌ ' + (data.error || '换 IP 失败'), 3500, 'error');
    }
  } catch (e) { toast('❌ 网络错误', 3000, 'error'); }
  done();
}

const AWS_CACHE_KEY = 'aws_instances_cache';
const AWS_CACHE_TTL = 30 * 60 * 1000; // 30 分钟

async function loadAllInstances(force) {
  const loading = document.getElementById('aws-instances-loading');
  const container = document.getElementById('aws-instances-container');

  // 非强制刷新时尝试读本地缓存；无缓存时不强扫全部区域
  if (!force) {
    try {
      const cached = JSON.parse(localStorage.getItem(AWS_CACHE_KEY) || 'null');
      if (cached && Array.isArray(cached.data) && Date.now() - cached.ts < AWS_CACHE_TTL) {
        renderInstances(cached.data, container);
        loading.classList.add('hidden');
        container.classList.remove('hidden');
        return;
      }
    } catch (e) { console.warn('AWS cache read failed:', e); }
    return;
  }

  loading.textContent = '⏳ 正在加载实例列表...';
  loading.classList.remove('hidden');
  container.classList.add('hidden');
  try {
    const res = await fetch('/admin/api/aws/all-instances?force=1');
    const rawText = await res.text();
    let accounts;
    try { accounts = JSON.parse(rawText); } catch (_) { throw new Error('请求超时或返回异常 (' + res.status + ')'); }
    if (!res.ok) throw new Error(accounts.error || '加载失败');

    localStorage.setItem(AWS_CACHE_KEY, JSON.stringify({ ts: Date.now(), data: accounts }));
    renderInstances(accounts, container);
    loading.classList.add('hidden');
    container.classList.remove('hidden');
  } catch (e) {
    loading.textContent = '❌ ' + e.message;
  }
}

function renderInstances(accounts, container) {

    const fallbackRegionNames = {
      'us-east-1': '🇺🇸 弗吉尼亚 N.', 'us-east-2': '🇺🇸 俄亥俄', 'us-west-1': '🇺🇸 北加州', 'us-west-2': '🇺🇸 俄勒冈',
      'ca-central-1': '🇨🇦 加拿大中部', 'ca-west-1': '🇨🇦 加拿大西部', 'mx-central-1': '🇲🇽 墨西哥', 'sa-east-1': '🇧🇷 圣保罗',
      'eu-west-1': '🇮🇪 爱尔兰', 'eu-west-2': '🇬🇧 伦敦', 'eu-west-3': '🇫🇷 巴黎', 'eu-central-1': '🇩🇪 法兰克福',
      'eu-central-2': '🇨🇭 苏黎世', 'eu-north-1': '🇸🇪 斯德哥尔摩', 'eu-south-1': '🇮🇹 米兰', 'eu-south-2': '🇪🇸 西班牙',
      'ap-east-1': '🇭🇰 香港', 'ap-east-2': '🇹🇼 台北', 'ap-northeast-1': '🇯🇵 东京', 'ap-northeast-2': '🇰🇷 首尔',
      'ap-northeast-3': '🇯🇵 大阪', 'ap-southeast-1': '🇸🇬 新加坡', 'ap-southeast-2': '🇦🇺 悉尼', 'ap-southeast-3': '🇮🇩 雅加达',
      'ap-southeast-4': '🇦🇺 墨尔本', 'ap-southeast-5': '🇲🇾 吉隆坡', 'ap-southeast-7': '🇹🇭 曼谷',
      'ap-south-1': '🇮🇳 孟买', 'ap-south-2': '🇮🇳 海得拉巴', 'me-south-1': '🇧🇭 巴林', 'me-central-1': '🇦🇪 阿联酋',
      'il-central-1': '🇮🇱 以色列', 'af-south-1': '🇿🇦 开普敦'
    };

    let html = '';
    for (const acc of accounts) {
      if (acc.instances.length === 0) continue;
      html += '<div class="mb-5">' +
        '<div class="text-sm text-gray-400 mb-3 px-1">📦 ' + escapeHtml(acc.accountName) + ' <span class="text-gray-600">#' + escapeHtml(acc.accountId) + '</span></div>';

      const byRegion = {};
      for (const inst of acc.instances) {
        const r = inst.region || 'unknown';
        if (!byRegion[r]) byRegion[r] = [];
        byRegion[r].push(inst);
      }

      for (const [region, instances] of Object.entries(byRegion)) {
        const metaName = window._awsRegionMeta && window._awsRegionMeta[region] ? window._awsRegionMeta[region].name : '';
        const regionLabel = fallbackRegionNames[region] || (metaName ? ('🌐 ' + metaName + ' (' + region + ')') : ('🌐 ' + region));
        html += '<div class="mb-4">' +
          '<div class="text-sm text-gray-500 mb-2 px-1">' + regionLabel + '</div>' +
          '<div class="grid grid-cols-2 gap-3">';

        for (const inst of instances) {
          const isBlocked = inst.boundNode && (inst.boundNode.remark?.includes('被墙') || inst.boundNode.remark?.includes('离线') || !inst.boundNode.is_active);
          const safeInstId = encodeURIComponent(inst.instanceId || '');
          const safeInstType = encodeURIComponent(inst.instanceType || '');
          const safeRegion = encodeURIComponent(inst.region || '');
          const safeAccId = parseInt(inst.accountId) || 0;

          const stateColor = inst.state === 'running' ? 'border-emerald-500/20' : inst.state === 'stopped' ? 'border-gray-700' : 'border-yellow-500/20';
          const cardBg = isBlocked ? 'bg-red-500/5 border-red-500/20' : 'bg-white/[0.03] ' + stateColor;
          const dotColor = inst.state === 'running' ? 'bg-emerald-400' : inst.state === 'stopped' ? 'bg-gray-600' : 'bg-yellow-400';
          const typeBadge = inst.instanceType === 'lightsail'
            ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-400">LS</span>'
            : (inst.isWavelength
              ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-400">EC2</span><span class="text-[10px] px-1.5 py-0.5 rounded bg-orange-500/15 text-orange-400">WL</span>'
              : '<span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-400">EC2</span>');

          html += '<div class="' + cardBg + ' border rounded-2xl p-4 flex flex-col gap-3">' +
            // 第一行：状态点 + 名称 + 类型
            '<div class="flex items-center gap-2">' +
            '<span class="w-2.5 h-2.5 rounded-full ' + dotColor + ' flex-shrink-0"></span>' +
            '<span class="text-base text-white font-semibold truncate flex-1">' + escapeHtml(inst.name || inst.instanceId) + '</span>' +
            typeBadge +
            '</div>' +
            // 第二行：IP
            '<div class="text-sm font-mono ' + (inst.publicIp ? 'text-blue-300/90' : 'text-gray-500 italic') + '">' +
            (inst.publicIp || '无公网 IP') + '</div>' +
            // 第三行：绑定节点
            (inst.boundNode
              ? '<div class="text-sm truncate ' + (isBlocked ? 'text-red-400' : 'text-emerald-300/90') + '">' +
                (isBlocked ? '⚠️ ' : '🔗 ') + escapeHtml(inst.boundNode.name) + '</div>'
              : '<div class="text-sm text-gray-600">未绑定节点</div>') +
            // 换 IP 按钮（仅 running 实例）
            (inst.state === 'running'
              ? '<button type="button" data-action="aws-swap-ip" data-instance-id="' + safeInstId + '" data-instance-type="' + safeInstType + '" data-region="' + safeRegion + '" data-account-id="' + safeAccId + '" ' +
                'class="text-sm w-full py-2 rounded-xl text-center transition-colors ' +
                (isBlocked
                  ? 'bg-red-500/20 text-red-200 hover:bg-red-500/30'
                  : 'bg-white/5 text-gray-300 hover:bg-amber-500/20 hover:text-amber-200') + '">🔄 换 IP</button>'
              : '<div class="text-sm text-center text-gray-600 py-2">' + escapeHtml(inst.state) + '</div>') +
            '</div>';
        }
        html += '</div></div>';
      }
      html += '</div>';
    }
    if (!html) html = '<p class="text-gray-500 text-sm text-center py-4">暂无实例</p>';
    container.innerHTML = html;
    if (!container.dataset.boundSwapAction) {
      container.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action="aws-swap-ip"]');
        if (!btn) return;
        awsSwapIp(
          decodeURIComponent(btn.dataset.instanceId || ''),
          decodeURIComponent(btn.dataset.instanceType || ''),
          decodeURIComponent(btn.dataset.region || ''),
          parseInt(btn.dataset.accountId || '0', 10) || 0
        );
      });
      container.dataset.boundSwapAction = '1';
    }
    container.classList.remove('hidden');
}

async function awsSwapIp(instanceId, type, region, accountId) {
  if (!await _confirm('确定给 ' + instanceId + ' 换 IP？')) return;
  showToast('⏳ 换 IP 中...');
  try {
    const res = await fetch('/admin/api/aws/swap-ip', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window._csrf || '' },
      body: JSON.stringify({ instanceId, type, region, accountId })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      showToast('✅ 换 IP 成功' + (data.newIp ? ' 新IP: ' + data.newIp : ''));
      refreshAwsBindings();
      setTimeout(() => loadAllInstances(true), 2000);
    } else {
      showToast('❌ ' + (data.error || '换 IP 失败'));
    }
  } catch (e) { showToast('❌ 网络错误'); }
}
