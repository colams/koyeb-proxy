import { app, BrowserWindow, ipcMain, safeStorage } from 'electron';
import type { Tray } from 'electron';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { findRunningPids, listProcesses, scanInstalledApps } from './apps';
import { buildLaunchSpec, buildPlainLaunchSpec, buildProxyOnlyLaunchSpec, SANDBOX_EXECUTABLE } from './launch-plan';
import type { LaunchSpec } from './launch-plan';
import { LocalProxyService } from './local-proxy/local-proxy';
import { readLocalProxyEnv, readRelayColams } from './local-proxy/settings';
import type { LocalProxyEnvSettings } from './local-proxy/settings';
import { parseUpstreamProxy } from './local-proxy/upstream';
import type { ProxyErrorDetails } from './local-proxy/upstream';
import { loadConfig, saveConfig } from './store';
import { TrafficStats } from './traffic-stats';
import type { TrafficSnapshot } from './traffic-stats';
import { appIconPath, createTray, refreshTrayMenu } from './tray';
import type { TrayStatus } from './tray-status';
import type {
  AppListView,
  AppRouting,
  AppRoutingResult,
  DesktopStatus,
  LaunchResult,
  NetworkSettingsView,
  RelayTestResult,
  SaveNetworkSettingsResult,
  ScannedApp,
  SandboxStatus,
  StoredConfig,
  StoredNetworkConfig,
} from './types';

/**
 * 应用显示名固定为「PoC Tool」（窗口标题 / macOS 菜单栏应用名 / 打包后 .app 名）。
 * 同时把 userData 固定在 koyeb-proxy-desktop：Electron 的 userData 默认随 app.name，
 * 若放任 productName 变化会让 userData 目录漂移，导致已保存的配置"看起来丢了"。
 */
app.setName('PoC Tool');
app.setPath('userData', path.join(app.getPath('appData'), 'koyeb-proxy-desktop'));

/**
 * 单实例锁：客户端只允许一个实例运行。第二个实例启动时直接退出，
 * 第一个实例收到 'second-instance' 事件后把已有窗口拉到前台。
 * 同时避免两个实例同时抢占内置 local-proxy 的 7890/7891 端口（EADDRINUSE）。
 */
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

let mainWindow: BrowserWindow | null = null;
let configPath = '';
let config: StoredConfig;
let appCache: ScannedApp[] | null = null;
let localProxy: LocalProxyService | null = null;
let localProxyEnvSettings: LocalProxyEnvSettings | null = null;
let localProxyError: string | null = null;
let trafficStats: TrafficStats | null = null;
let tray: Tray | null = null;
let trayRefreshTimer: ReturnType<typeof setInterval> | null = null;

const noticeTimestamps = new Map<string, number>();
const notifiedTunnelCodes = new Set<string>();
type NoticeKind = 'warn' | 'error' | 'success';

/** 非阻塞提示：只发到 renderer 的底部 toast；相同 key 冷却期内最多一次（按 key 独立计时）。 */
function pushNotice(message: string, kind: NoticeKind = 'warn', key = message, cooldownMs = 15000): void {
  const now = Date.now();
  const last = noticeTimestamps.get(key) ?? 0;
  if (now - last < cooldownMs) return;
  noticeTimestamps.set(key, now);
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:notice', { message, kind });
    }
  } catch { /* 窗口不可用时只是不显示 toast */ }
  console.warn(`[notice] ${message}`);
}

const TUNNEL_ERROR_HINT: Record<string, string> = {
  RELAY_NOT_CONFIGURED: '还没有配置 Koyeb 中继',
  UPSTREAM_NOT_CONFIGURED: '还没有可用的上游代理',
  RELAY_AUTH_FAILED: 'Koyeb 中继鉴权失败（检查 RELAY_COLAMS；relay 设置了 RELAY_TOKEN 时还要带相同 token）',
  RELAY_UPGRADE_REJECTED: 'Koyeb 中继拒绝了 WebSocket 升级（检查服务是否在线 / RELAY_COLAMS）',
  RELAY_WS_TIMEOUT: '等待中继 WebSocket 握手超时',
  RELAY_TLS_TIMEOUT: '连接中继的 TLS 握手超时',
  RELAY_WS_CLOSED: '中继在握手阶段关闭了连接',
  RELAY_CONNECTED_TIMEOUT: '等待中继 connected 超时',
  RELAY_CONNECT_FAILED: '连接 Koyeb 中继失败',
  HOST_NOT_ALLOWED: '目标域名被 Koyeb 中继拒绝（relay 设置了 RELAY_ALLOWED_HOSTS 清单且域名不在其中；IP 字面量也不允许）',
  PORT_NOT_ALLOWED: '目标端口不在 Koyeb 白名单内',
  PRIVATE_ADDRESS: '目标解析为私网地址，已拒绝',
  DNS_FAILED: '目标域名解析失败',
  CONNECT_TIMEOUT: '连接目标超时',
  CONNECT_FAILED: '连接目标失败',
  UPSTREAM_AUTH_FAILED: '上游代理认证失败',
  UPSTREAM_REJECTED: '上游代理拒绝 CONNECT',
  UPSTREAM_TIMEOUT: '上游代理 CONNECT 超时',
  UPSTREAM_CONNECT_FAILED: '上游代理 CONNECT 失败',
  TARGET_ERROR: '目标连接中断',
  BACKPRESSURE: '本地写队列积压过多（目标或客户端读取过慢），已断开',
};

function notifyTunnelError(error: { code: string; host: string; port: number; protocol: 'http' | 'socks5'; message?: string; details?: ProxyErrorDetails }): void {
  const hint = TUNNEL_ERROR_HINT[error.code] ?? error.code;
  // 超时类错误带上各步耗时（message 已含「耗时/预算/各步明细」），方便直接定位时间花在哪。
  const timing = error.details ? `，耗时 ${error.details.elapsedMs}ms${error.details.step ? `（${error.details.step}）` : ''}` : '';
  console.warn(`[tunnel] ${error.code} ${error.host}:${error.port} (${error.protocol})${error.message ? ': ' + error.message : ''}`);
  if (notifiedTunnelCodes.has(error.code)) return; // 同一错误码每次启动只 toast 一次，避免持续打扰
  notifiedTunnelCodes.add(error.code);
  pushNotice(`连接失败：${error.host}:${error.port} — ${hint}（${error.code}${timing}）`, 'warn', `tunnel:${error.code}`, 15000);
}

// 兜底：Electron 默认会用模态弹窗展示 main 的未捕获异常。这里改成日志 + 非阻塞 toast，防止反复弹窗。
process.on('uncaughtException', (error) => {
  process.stderr.write(`[main] uncaughtException: ${error.stack || error.message}\n`);
  pushNotice('主进程出现意外错误，已继续运行（详情见终端日志）', 'warn', 'uncaught-exception', 30000);
});
process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  process.stderr.write(`[main] unhandledRejection: ${detail}\n`);
  pushNotice('后台发生未处理错误，已继续运行（详情见终端日志）', 'warn', 'unhandled-rejection', 30000);
});

function trafficSnapshot(): TrafficSnapshot {
  if (trafficStats) return trafficStats.snapshot();
  const now = new Date().toISOString();
  return { since: now, updatedAt: now, totals: { outbound: 0, inbound: 0, total: 0 }, apps: [] };
}

function sandboxStatus(): SandboxStatus {
  let available = false;
  try {
    if (fs.existsSync(SANDBOX_EXECUTABLE)) {
      fs.accessSync(SANDBOX_EXECUTABLE, fs.constants.X_OK);
      available = true;
    }
  } catch {
    available = false;
  }
  return { available, path: SANDBOX_EXECUTABLE };
}

function localProxyFlags(): { upstreamConfigured: boolean; relayConfigured: boolean; localProxyError: string | null } {
  return {
    upstreamConfigured: Boolean(localProxyEnvSettings?.upstream),
    relayConfigured: Boolean(localProxyEnvSettings?.relay),
    localProxyError,
  };
}

/** 桌面端默认 RELAY_TOKEN：用户没填时自动使用（与 relay 侧约定）。 */
const DEFAULT_RELAY_TOKEN = 'koyeb-proxy-relay';

function decryptSecret(encoded: string | undefined): string {
  if (!encoded) return '';
  try {
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
  } catch {
    return '';
  }
}

/** 读取保存的 token/上游代理：优先新明文字段，否则回退旧加密字段（兼容已有配置）。 */
function storedSecretPlain(plain: string | undefined, encrypted: string | undefined): string {
  const value = (plain ?? '').trim();
  if (value) return value;
  return decryptSecret(encrypted).trim();
}

/** 保存的配置优先；缺的字段回退到环境变量。是否走 Koyeb 由客户端决定：只填 wsUrl 即启用，token 可选。 */
function resolveNetworkSettings(): LocalProxyEnvSettings {
  const env = readLocalProxyEnv(process.env);
  const stored = config.network;
  const savedToken = storedSecretPlain(stored.relayToken, stored.relayTokenEncrypted);
  const savedUpstreamUrl = storedSecretPlain(stored.upstreamProxyUrl, stored.upstreamProxyUrlEncrypted);
  const savedUpstream = parseUpstreamProxy(savedUpstreamUrl);
  const wsUrl = (stored.relayWsUrl || '').trim() || env.relay?.wsUrl || '';
  // token 优先级：已保存 > 环境变量 > 默认值 koyeb-proxy-relay
  const token = savedToken || env.relay?.token || DEFAULT_RELAY_TOKEN;
  return {
    upstream: savedUpstream ?? env.upstream ?? null,
    relay: wsUrl ? { wsUrl, token, colams: readRelayColams(process.env) } : null,
    connectedTimeoutMs: env.connectedTimeoutMs,
  };
}

function networkSettingsView(): NetworkSettingsView {
  const settings = localProxyEnvSettings ?? { upstream: null, relay: null };
  const upstream = settings.upstream;
  return {
    relayWsUrl: settings.relay?.wsUrl ?? '',
    hasRelayToken: Boolean(settings.relay?.token),
    // 回显已保存的 token 明文（用户明确要求回显，方便确认已保存）。
    relayToken: settings.relay?.token ?? '',
    relayConfigured: Boolean(settings.relay),
    upstreamConfigured: Boolean(upstream),
    upstreamProxyHint: upstream
      ? upstream.host.includes(':') ? `[${upstream.host}]:${upstream.port}` : `${upstream.host}:${upstream.port}`
      : null,
  };
}

function createLocalProxyService(): LocalProxyService {
  const settings = localProxyEnvSettings ?? { upstream: null, relay: null };
  return new LocalProxyService({
    httpPort: config.proxy.httpPort,
    socks5Port: config.proxy.socks5Port,
    upstream: settings.upstream,
    relay: settings.relay,
    connectedTimeoutMs: settings.connectedTimeoutMs,
    trafficObserver: (identity, direction, bytes) => trafficStats?.record(identity, direction, bytes),
    onTunnelError: notifyTunnelError,
  });
}

async function restartLocalProxy(): Promise<void> {
  const previous = localProxy;
  localProxy = null;
  if (previous) {
    try { await previous.stop(); } catch { /* 旧实例清理失败不影响重建 */ }
  }
  localProxyEnvSettings = resolveNetworkSettings();
  localProxy = createLocalProxyService();
  try {
    await localProxy.start();
    localProxyError = null;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    localProxyError = err.code === 'EADDRINUSE' ? '本地代理端口已被占用' : err.message;
  }
}

async function getAppEntries(refresh = false): Promise<ScannedApp[]> {
  if (refresh || !appCache) {
    appCache = await scanInstalledApps();
  }
  return appCache;
}

async function buildAppListView(): Promise<AppListView> {
  const entries = await getAppEntries();
  const processes = await listProcesses();
  const apps = entries.map((entry) => ({
    ...entry,
    runningPids: findRunningPids(entry.executablePath, processes),
  }));
  const known = new Set(entries.map((entry) => entry.id));
  const appRouting: Record<string, AppRouting> = {};
  for (const [id, routing] of Object.entries(config.appRouting)) {
    if (known.has(id)) appRouting[id] = routing;
  }
  return {
    apps,
    appRouting,
    proxy: config.proxy,
    sandbox: sandboxStatus(),
    localProxyListening: localProxy?.listening === true,
    ...localProxyFlags(),
  };
}

async function desktopStatus(): Promise<DesktopStatus> {
  return {
    sandbox: sandboxStatus(),
    localProxyListening: localProxy?.listening === true,
    proxy: config.proxy,
    ...localProxyFlags(),
  };
}

function spawnSandboxed(spec: LaunchSpec): Promise<{ pid: number; stderrText: () => string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderr = '';
    const child = spawn(spec.command, spec.args, {
      env: spec.env,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    // 捕获 sandbox-exec / App 的 stderr：EXITED_EARLY 时把真实原因（如
    // sandbox_apply: Operation not permitted，即外层已在沙箱中无法再嵌套）带进错误信息。
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4096);
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      const pid = child.pid;
      child.unref();
      if (typeof pid === 'number') resolve({ pid, stderrText: () => stderr });
      else reject(new Error('sandbox-exec 启动后没有返回 PID'));
    });
  });
}

/** 普通启动（两个开关都关）：直接 spawn App 可执行文件，不套 sandbox-exec。 */
function spawnPlain(spec: LaunchSpec): Promise<{ pid: number; stderrText: () => string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderr = '';
    const child = spawn(spec.command, spec.args, {
      env: spec.env,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4096);
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      const pid = child.pid;
      child.unref();
      if (typeof pid === 'number') resolve({ pid, stderrText: () => stderr });
      else reject(new Error('启动后没有返回 PID'));
    });
  });
}

async function waitForPidsExit(pids: number[], timeoutMs = 5000): Promise<number[]> {
  let alive = pids;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const processes = await listProcesses();
    const aliveSet = new Set(processes.map((item) => item.pid));
    alive = pids.filter((pid) => aliveSet.has(pid));
    if (alive.length === 0) return [];
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return alive;
}

async function launchThroughProxy(id: string): Promise<LaunchResult> {
  const entries = await getAppEntries();
  const appInfo = entries.find((entry) => entry.id === id);
  if (!appInfo) {
    return { ok: false, code: 'APP_NOT_FOUND', message: '找不到这个 App，请刷新列表后重试。' };
  }
  const routing = config.appRouting[id];
  if (!routing) {
    return { ok: false, code: 'NOT_CONFIGURED', message: '这个 App 还没有配置路由开关。' };
  }
  const useProxy = routing.proxy;
  const useSandbox = useProxy && routing.sandbox === true;
  if (useSandbox && !sandboxStatus().available) {
    return { ok: false, code: 'SANDBOX_UNAVAILABLE', message: '走本地代理需要 /usr/bin/sandbox-exec，当前系统找不到。' };
  }

  // 每次都重新看进程：已运行时直接退出旧实例再启动（不再询问），
  // 避免刚在 Dock 里打开过的实例绕过当前路由配置。
  const before = await listProcesses();
  const pids = findRunningPids(appInfo.executablePath, before);
  if (pids.length > 0) {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
    const stillAlive = await waitForPidsExit(pids);
    if (stillAlive.length > 0) {
      return {
        ok: false,
        code: 'STOP_TIMEOUT',
        pids: stillAlive,
        appName: appInfo.name,
        message: '旧实例没有在 5 秒内退出，请手动退出 App 后再试。',
      };
    }
  }

  try {
    // 两个开关都关 → 普通启动（不套 sandbox、不注入代理）；「走本地代理」开 → 代理环境变量，
    // 「套沙箱」默认不选中 = 只走代理、不套沙箱；勾上后再用 sandbox-exec 限制出网。
    // 「走 Koyeb 中继」开关只影响 local-proxy 的转发行为，不改变 App 的启动方式。
    const spec = !useProxy
      ? buildPlainLaunchSpec(appInfo)
      : useSandbox
        ? buildLaunchSpec(appInfo, config.proxy)
        : buildProxyOnlyLaunchSpec(appInfo, config.proxy);
    const { pid, stderrText } = useSandbox ? await spawnSandboxed(spec) : await spawnPlain(spec);

    // spawn 成功不代表 App 真能跑：sandbox 不兼容或 App 自身启动失败时可能立刻退出。
    await new Promise((resolve) => setTimeout(resolve, 600));
    const afterLaunch = await listProcesses();
    if (!afterLaunch.some((entry) => entry.pid === pid)) {
      const detail = stderrText().trim();
      return {
        ok: false,
        code: 'EXITED_EARLY',
        pid,
        appName: appInfo.name,
        message: detail
          ? `该 App 启动后立即退出了：${detail}（常见原因：桌面端当前运行在受限沙箱中，无法再嵌套 sandbox-exec；或该 App 自身与 sandbox 不兼容。请从 Finder/Dock 正常启动桌面端后再试。）`
          : '该 App 启动后立即退出了，可能与 sandbox 不兼容（系统自带 App 的 App Sandbox / Chromium 内层沙箱等）。请先手动确认它能正常启动。',
      };
    }
    return { ok: true, pid, appName: appInfo.name };
  } catch (error) {
    return { ok: false, code: 'SPAWN_FAILED', message: (error as Error).message };
  }
}

function registerIpc(): void {
  ipcMain.handle('desktop:status', async (): Promise<DesktopStatus> => desktopStatus());

  ipcMain.handle('traffic:snapshot', (): TrafficSnapshot => trafficSnapshot());
  ipcMain.handle('traffic:reset', (): TrafficSnapshot => trafficStats?.reset() ?? trafficSnapshot());

  ipcMain.handle('network:view', (): NetworkSettingsView => networkSettingsView());

  ipcMain.handle('relay:test', async (): Promise<RelayTestResult> => {
    const service = localProxy ?? createLocalProxyService();
    return service.testRelay();
  });

  ipcMain.handle('network:save', async (_event, payload: unknown): Promise<SaveNetworkSettingsResult> => {
    const input = (payload ?? {}) as { relayWsUrl?: unknown; relayToken?: unknown; upstreamProxyUrl?: unknown };
    if (typeof input.relayWsUrl !== 'string') return { ok: false, message: '参数错误' };
    const wsInput = input.relayWsUrl.trim();
    const tokenInput = typeof input.relayToken === 'string' ? input.relayToken.trim() : '';
    const upstreamInput = typeof input.upstreamProxyUrl === 'string' ? input.upstreamProxyUrl.trim() : '';

    if (wsInput) {
      try {
        const url = new URL(wsInput);
        if (url.protocol !== 'wss:') return { ok: false, message: 'Koyeb 中继地址必须是 wss://...' };
        if (!url.hostname) return { ok: false, message: 'Koyeb 中继地址缺少主机名' };
        if (url.pathname !== '/tunnel') return { ok: false, message: '中继路径必须是 /tunnel' };
        if (url.username || url.password || url.search) return { ok: false, message: '不要把凭据或 token 放进 URL' };
      } catch {
        return { ok: false, message: 'Koyeb 中继地址不是合法 URL' };
      }
    }
    if (tokenInput && /\s/.test(tokenInput)) {
      return { ok: false, message: 'RELAY_TOKEN 不能含空白字符' };
    }
    if (upstreamInput && !parseUpstreamProxy(upstreamInput)) {
      return { ok: false, message: '上游代理 URL 必须是 http://[user:pass@]host:port 形式' };
    }
    const network: StoredNetworkConfig = { ...config.network, relayWsUrl: wsInput };
    // 回显设计下输入框总有当前值：非空 = 保存/替换；空 = 用户主动清除（resolveNetworkSettings 回退到默认值）。
    // token 与上游代理不再用 safeStorage 加密：本地个人工具直接明文保存；同时删除旧加密字段避免歧义。
    if (tokenInput) network.relayToken = tokenInput;
    else delete network.relayToken;
    if (upstreamInput) network.upstreamProxyUrl = upstreamInput;
    else delete network.upstreamProxyUrl;
    delete network.relayTokenEncrypted;
    delete network.upstreamProxyUrlEncrypted;
    const nextConfig: StoredConfig = { ...config, network };
    try {
      saveConfig(configPath, nextConfig);
    } catch (error) {
      return { ok: false, message: `保存网络设置失败：${(error as Error).message}` };
    }
    config = nextConfig;
    await restartLocalProxy();
    return {
      ok: true,
      settings: networkSettingsView(),
      ...(localProxyError ? { message: `设置已保存，但本地代理重启失败：${localProxyError}` } : {}),
    };
  });

  ipcMain.handle('apps:list', async (_event, payload?: unknown): Promise<AppListView> => {
    const refresh = Boolean(payload && typeof payload === 'object' && (payload as { refresh?: boolean }).refresh);
    await getAppEntries(refresh);
    return buildAppListView();
  });

  ipcMain.handle('apps:routing', async (_event, payload: unknown): Promise<AppRoutingResult> => {
    const data = (payload ?? {}) as { id?: unknown; proxy?: unknown; relay?: unknown; sandbox?: unknown };
    if (
      typeof data.id !== 'string' ||
      typeof data.proxy !== 'boolean' ||
      typeof data.relay !== 'boolean' ||
      (data.sandbox !== undefined && typeof data.sandbox !== 'boolean')
    ) {
      return { ok: false, code: 'BAD_REQUEST', message: '参数错误' };
    }
    const entries = await getAppEntries();
    if (!entries.some((entry) => entry.id === data.id)) {
      return { ok: false, code: 'APP_NOT_FOUND', message: '找不到这个 App' };
    }
    const routing: AppRouting = { proxy: data.proxy, relay: data.relay, sandbox: data.sandbox === true };
    const nextConfig: StoredConfig = { ...config, appRouting: { ...config.appRouting, [data.id]: routing } };
    try {
      saveConfig(configPath, nextConfig);
    } catch (error) {
      return { ok: false, code: 'SAVE_FAILED', message: (error as Error).message };
    }
    config = nextConfig;
    return { ok: true, routing };
  });

  ipcMain.handle('apps:launch', async (_event, payload: unknown): Promise<LaunchResult> => {
    const id = (payload as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string') return { ok: false, code: 'BAD_REQUEST', message: '参数错误' };
    return launchThroughProxy(id);
  });


}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 860,
    minHeight: 600,
    title: 'PoC Tool',
    icon: appIconPath(path.join(__dirname, 'resources')),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  void win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

/** 把已有窗口拉到前台；窗口不存在（用户关闭过）则重建。 */
function showMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
}

/** 聚合托盘菜单要展示的运行态。 */
function currentTrayStatus(): TrayStatus {
  return {
    localProxyListening: localProxy?.listening === true,
    relayConfigured: Boolean(localProxyEnvSettings?.relay),
    traffic: trafficStats ? trafficStats.snapshot() : null,
  };
}

/** 创建系统托盘图标并周期刷新状态菜单（流量变化）。 */
function setupTray(): void {
  const resourcesDir = path.join(__dirname, 'resources');
  tray = createTray(resourcesDir, currentTrayStatus(), showMainWindow, () => app.quit());
  trayRefreshTimer = setInterval(() => {
    refreshTrayMenu(tray, currentTrayStatus(), showMainWindow, () => app.quit());
  }, 3000);
  trayRefreshTimer.unref?.();
}

app.whenReady().then(async () => {
  configPath = path.join(app.getPath('userData'), 'config.json');
  config = loadConfig(configPath);

  // 本地代理是桌面软件的一部分：启动时在 main 进程内自动监听 127.0.0.1:7890 / 7891。
  // 不需要用户另开一个终端，也不需要外部的 local-proxy 进程。
  trafficStats = new TrafficStats(path.join(app.getPath('userData'), 'traffic-stats.json'));
  localProxyEnvSettings = resolveNetworkSettings();
  localProxy = createLocalProxyService();
  try {
    await localProxy.start();
    localProxyError = null;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    localProxyError = err.code === 'EADDRINUSE' ? '本地代理端口已被占用' : err.message;
  }

  registerIpc();
  createWindow();

  // 系统托盘（任务栏/菜单栏）图标；macOS Dock 换成客户端图标。
  setupTray();
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(appIconPath(path.join(__dirname, 'resources')));
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  trafficStats?.flush();
  if (trayRefreshTimer) clearInterval(trayRefreshTimer);
  tray?.destroy();
  tray = null;
  if (localProxy) void localProxy.stop();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
