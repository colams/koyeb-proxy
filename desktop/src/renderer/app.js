const api = window.desktopApi;
const DEFAULT_RELAY_TOKEN = 'koyeb-proxy-relay';

let state = {
  apps: [],
  configuredApps: [],
  proxy: { httpPort: 7890, socks5Port: 7891 },
  sandbox: { available: false },
  localProxyListening: false,
  upstreamConfigured: false,
  relayConfigured: false,
  localProxyError: null,
};
let searchText = '';
let toastTimer = null;
let busy = false;
let trafficRefreshing = false;
let networkView = null;

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function badgeChar(name) {
  const trimmed = String(name || '?').trim();
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : '?';
}

function kindLabel(kind) {
  return kind === 'chromium' ? 'Chromium / Electron' : '普通 App';
}

function appMeta(app) {
  const running = app.runningPids.length
    ? `正在运行 · PID ${app.runningPids.join(', ')}`
    : '未运行';
  return `${kindLabel(app.kind)} · ${esc(app.bundleId || '无 bundleId')} · ${esc(running)}<br><span class="path">${esc(app.path)}</span>`;
}

function showToast(message, kind = '') {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = `toast ${kind}`;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = n;
  let index = -1;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[index]}`;
}

function renderTraffic(snapshot) {
  const totals = snapshot.totals || { outbound: 0, inbound: 0, total: 0 };
  $('trafficTotal').textContent = formatBytes(totals.total);
  $('trafficOutbound').textContent = formatBytes(totals.outbound);
  $('trafficInbound').textContent = formatBytes(totals.inbound);
  $('trafficTotal').title = `${Number(totals.total || 0).toLocaleString('en-US')} 字节`;
  $('trafficOutbound').title = `${Number(totals.outbound || 0).toLocaleString('en-US')} 字节`;
  $('trafficInbound').title = `${Number(totals.inbound || 0).toLocaleString('en-US')} 字节`;
  const since = new Date(snapshot.since);
  $('trafficSince').textContent = Number.isNaN(since.getTime())
    ? '累计统计（保存在本机）'
    : `自 ${since.toLocaleString('zh-CN', { hour12: false })} 起累计（保存在本机）`;

  const apps = Array.isArray(snapshot.apps) ? snapshot.apps : [];
  $('trafficEmpty').hidden = apps.length > 0;
  $('trafficAppsBody').innerHTML = apps.map((app) => `
    <tr>
      <td><span title="${esc(app.id)}">${esc(app.name)}</span></td>
      <td>${esc(formatBytes(app.outbound))}</td>
      <td>${esc(formatBytes(app.inbound))}</td>
      <td>${esc(formatBytes(app.total))}</td>
    </tr>`).join('');
}

async function refreshTraffic() {
  if (trafficRefreshing) return;
  trafficRefreshing = true;
  try {
    renderTraffic(await api.trafficSnapshot());
  } catch {
    // 统计失败不打断界面；下次轮询再试。
  } finally {
    trafficRefreshing = false;
  }
}

function renderNetworkSettings(view) {
  networkView = view;
  $('relayWsUrlInput').value = view.relayWsUrl || '';
  // 回显已保存的 token（用户明确要求回显）；留空表示未配置，将使用默认值 koyeb-proxy-relay。
  $('relayTokenInput').value = view.relayToken || '';
  $('relayTokenInput').placeholder = view.hasRelayToken
    ? '已保存（留空保持不变，填写则替换）'
    : `未配置，将使用默认值 ${DEFAULT_RELAY_TOKEN}`;
  $('upstreamProxyUrlInput').placeholder = view.upstreamConfigured
    ? `已有上游 ${view.upstreamProxyHint || ''} · 留空保持不变，填写则替换`
    : 'http://user:pass@host:port（可选）';
  const pieces = [];
  pieces.push(view.relayConfigured ? `当前中继：已配置（${view.relayWsUrl}）` : '当前中继：未配置');
  pieces.push(view.upstreamConfigured ? `上游：${view.upstreamProxyHint}` : '上游：未配置');
  $('networkHint').textContent = pieces.join(' · ');
}

async function loadNetworkSettings() {
  try {
    renderNetworkSettings(await api.networkView());
  } catch {
    $('networkHint').textContent = '读取网络设置失败';
  }
}

function renderStatus() {
  const sandbox = $('sandboxChip');
  if (state.sandbox.available) {
    sandbox.textContent = 'sandbox-exec ✓ 可用';
    sandbox.className = 'chip ok';
  } else {
    sandbox.textContent = 'sandbox-exec ✗ 不可用';
    sandbox.className = 'chip bad';
  }

  const proxy = $('proxyChip');
  if (state.localProxyListening) {
    proxy.textContent = `本地代理 ${state.proxy.httpPort} / ${state.proxy.socks5Port} ✓ 监听中`;
    proxy.className = 'chip ok';
  } else {
    proxy.textContent = `本地代理 ${state.proxy.httpPort} ✗ 未监听`;
    proxy.className = 'chip bad';
  }

  $('endpoint').textContent = `本机入口 127.0.0.1:${state.proxy.httpPort} / ${state.proxy.socks5Port}`;

  const warnings = [];
  if (!state.sandbox.available) {
    warnings.push('找不到 /usr/bin/sandbox-exec：无法给选中的 App 加出网限制。');
  }
  if (state.localProxyError) {
    warnings.push(`内置本地代理启动失败：${state.localProxyError}`);
  } else if (!state.localProxyListening) {
    warnings.push(`内置本地代理没有在 127.0.0.1:${state.proxy.httpPort} 监听。`);
  } else {
    if (!state.upstreamConfigured) {
      warnings.push('本地代理已自动启动，但还没找到上游代理（KOYEB_UPSTREAM_PROXY / HTTPS_PROXY / https_proxy）。连接 Koyeb 中继需要它。');
    }
    if (!state.relayConfigured) {
      warnings.push('本地代理已自动启动，但还没配置 Koyeb 中继（RELAY_WS_URL，token 可选）。非本机请求会返回 502 RELAY_NOT_CONFIGURED，本机 localhost 目标可直连。');
    }
  }
  $('warningBox').hidden = warnings.length === 0;
  $('warningBox').innerHTML = warnings.map((item) => `<p>⚠ ${esc(item)}</p>`).join('');
}

function renderConfigured() {
  const configured = state.configuredApps
    .map((id) => state.apps.find((app) => app.id === id))
    .filter(Boolean);
  $('configCount').textContent = String(configured.length);
  $('emptyConfigured').hidden = configured.length !== 0;
  $('configuredList').innerHTML = configured.map((app) => `
    <article class="app-row configured">
      <div class="badge">${esc(badgeChar(app.name))}</div>
      <div class="app-main">
        <h3>${esc(app.name)}</h3>
        <p class="meta">${appMeta(app)}</p>
      </div>
      <div class="actions">
        <button class="btn primary" type="button" data-action="launch" data-id="${esc(app.id)}">经代理启动</button>
        <button class="btn ghost small" type="button" data-action="unconfigure" data-id="${esc(app.id)}">移除配置</button>
      </div>
    </article>`).join('');
}

function renderPicker() {
  const needle = searchText.trim().toLowerCase();
  const candidates = state.apps.filter((app) => {
    if (state.configuredApps.includes(app.id)) return false;
    if (!needle) return true;
    return app.name.toLowerCase().includes(needle) || app.bundleId.toLowerCase().includes(needle);
  });
  $('emptyPicker').hidden = candidates.length !== 0;
  $('pickerList').innerHTML = candidates.slice(0, 200).map((app) => `
    <article class="app-row">
      <div class="badge">${esc(badgeChar(app.name))}</div>
      <div class="app-main">
        <h3>${esc(app.name)}</h3>
        <p class="meta">${esc(kindLabel(app.kind))} · ${esc(app.bundleId || '无 bundleId')}</p>
      </div>
      <div class="actions">
        <button class="btn ghost small" type="button" data-action="configure" data-id="${esc(app.id)}">配置走代理</button>
      </div>
    </article>`).join('');
}

function render() {
  renderStatus();
  renderConfigured();
  renderPicker();
}

async function reload(refresh = false) {
  try {
    state = await api.listApps(refresh);
    render();
  } catch (error) {
    showToast(`读取 App 列表失败：${error.message || error}`, 'error');
  }
}

async function afterChange() {
  await reload(false);
  // 进程刚 spawn 时 ps 可能还没显示，500ms 后再刷一次运行状态。
  setTimeout(() => { void reload(false); }, 500);
}

async function handleLaunch(id) {
  if (busy) return;
  busy = true;
  document.querySelectorAll('button[data-action="launch"]').forEach((button) => { button.disabled = true; });
  try {
    const result = await api.launchApp(id);
    if (result.ok) {
      showToast(`已通过 sandbox 启动「${result.appName}」 · PID ${result.pid}`, 'success');
      await afterChange();
      return;
    }
    if (result.code === 'ALREADY_RUNNING') {
      const ok = window.confirm(
        `「${result.appName}」正在运行。\n\n当前实例可能不是由本软件启动的，没有经过代理。要退出它并重新用沙箱启动吗？`,
      );
      if (ok) {
        const restart = await api.relaunchApp(id);
        if (restart.ok) {
          showToast(`已退出旧实例并重新启动「${restart.appName}」 · PID ${restart.pid}`, 'success');
          await afterChange();
        } else {
          showToast(`${restart.message || '重新启动失败'}${restart.code ? `（${restart.code}）` : ''}`, 'error');
        }
      }
      return;
    }
    showToast(`${result.message || '启动失败'}${result.code ? `（${result.code}）` : ''}`, 'error');
  } catch (error) {
    showToast(`启动失败：${error.message || error}`, 'error');
  } finally {
    busy = false;
    document.querySelectorAll('button[data-action="launch"]').forEach((button) => { button.disabled = false; });
  }
}

async function handleConfigure(id, enabled) {
  if (busy) return;
  busy = true;
  try {
    const result = await api.configureApp(id, enabled);
    if (!result.ok) {
      showToast(result.message || '保存配置失败', 'error');
      return;
    }
    if (enabled) showToast('已加入「走代理的 App」。现在可以点「经代理启动」。', 'success');
    await reload(false);
  } catch (error) {
    showToast(`保存配置失败：${error.message || error}`, 'error');
  } finally {
    busy = false;
  }
}

$('configuredList').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const id = button.dataset.id;
  if (button.dataset.action === 'launch') void handleLaunch(id);
  if (button.dataset.action === 'unconfigure') void handleConfigure(id, false);
});

$('pickerList').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action="configure"]');
  if (!button) return;
  void handleConfigure(button.dataset.id, true);
});

$('searchInput').addEventListener('input', (event) => {
  searchText = event.target.value;
  renderPicker();
});

$('refreshButton').addEventListener('click', () => {
  void reload(true);
});

$('saveNetworkButton').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  const button = $('saveNetworkButton');
  button.disabled = true;
  try {
    const result = await api.saveNetworkSettings({
      relayWsUrl: $('relayWsUrlInput').value.trim(),
      relayToken: $('relayTokenInput').value.trim(),
      upstreamProxyUrl: $('upstreamProxyUrlInput').value.trim(),
    });
    if (!result.ok) {
      showToast(result.message || '保存网络设置失败', 'error');
      return;
    }
    if (result.settings) renderNetworkSettings(result.settings);
    $('upstreamProxyUrlInput').value = '';
    await reload(false);
    if (result.message) showToast(result.message, 'warn');
    else showToast('网络设置已保存并应用', 'success');
  } catch (error) {
    showToast(`保存网络设置失败：${error.message || error}`, 'error');
  } finally {
    busy = false;
    button.disabled = false;
  }
});

$('testRelayButton').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  const button = $('testRelayButton');
  button.disabled = true;
  const resultEl = $('relayTestResult');
  resultEl.hidden = false;
  resultEl.className = 'note';
  resultEl.textContent = '测试中：上游 CONNECT → TLS → WS 升级 → connect 帧 → connected…';
  try {
    const result = await api.testRelay();
    if (result.ok) {
      resultEl.textContent = '✓ ' + result.message;
      resultEl.className = 'note ok';
      showToast('relay 链路正常', 'success');
    } else {
      const used = result.used;
      const detail = '使用配置：' + (used.wsUrl || '未配置') + ' · 上游 ' + (used.upstream ?? '未配置') + ' · colams ' + (used.colams || '未配置') + (used.hasToken ? ' · 已带 token' : ' · 未带 token');
      resultEl.textContent = '✗ ' + result.message + '（' + result.code + '）\n' + detail;
      resultEl.className = 'note error';
      showToast('relay 测试失败：' + result.code, 'error');
    }
  } catch (error) {
    resultEl.textContent = '✗ 测试异常：' + (error.message || error);
    resultEl.className = 'note error';
  } finally {
    busy = false;
    button.disabled = false;
  }
});
$('resetTrafficButton').addEventListener('click', async () => {
  if (!window.confirm('确定要把累计流量统计清零吗？')) return;
  try {
    renderTraffic(await api.resetTraffic());
    showToast('流量统计已清零', 'success');
  } catch (error) {
    showToast(`清零流量统计失败：${error.message || error}`, 'error');
  }
});

api.onNotice((notice) => showToast(notice.message || '发生错误', notice.kind || 'warn'));

void reload(false);
void refreshTraffic();
void loadNetworkSettings();
setInterval(() => { void refreshTraffic(); }, 1000);
