export type AppKind = 'chromium' | 'native';

export interface ScannedApp {
  /** 绝对路径，作为 UI 与 IPC 中唯一可接受的 App id。 */
  id: string;
  name: string;
  bundleId: string;
  path: string;
  executablePath: string;
  kind: AppKind;
  runningPids: number[];
}

export interface ProxySettings {
  httpPort: number;
  socks5Port: number;
}

export interface StoredNetworkConfig {
  /** 不是秘密：Koyeb WebSocket 地址。 */
  relayWsUrl: string;
  /** 明文 RELAY_TOKEN：本地个人工具直接保存，不加密。 */
  relayToken?: string;
  /** 明文上游代理 URL（http://[user:pass@]host:port），不加密。 */
  upstreamProxyUrl?: string;
  /** 旧版 safeStorage 加密字段，仅用于读取迁移（兼容已有配置）；新写入不再使用。 */
  relayTokenEncrypted?: string;
  upstreamProxyUrlEncrypted?: string;
}

/** 单个 App 的路由开关：是否走本地代理（注入代理环境变量 + sandbox 限制）、是否经 Koyeb 中继。 */
export interface AppRouting {
  /** 走本地代理（127.0.0.1:7890/7891）：注入 HTTP_PROXY/ALL_PROXY 并用 sandbox-exec 限制出网。 */
  proxy: boolean;
  /** 经 Koyeb 中继：本地代理把非本机目标转发到 Koyeb relay。只影响 local-proxy 行为，不改变 App 启动方式。 */
  relay: boolean;
  /** 「走本地代理」时是否再套 sandbox-exec 限制出网（默认 false，不选中）。false = 只注入代理环境变量，不套沙箱。 */
  sandbox: boolean;
}

export interface StoredConfig {
  /** App id → 路由开关。替代旧版 configuredApps 字符串数组。 */
  appRouting: Record<string, AppRouting>;
  proxy: ProxySettings;
  network: StoredNetworkConfig;
}

export interface NetworkSettingsView {
  relayWsUrl: string;
  hasRelayToken: boolean;
  /** 回显已保存的 token 明文（用户明确要求回显；界面会展示在屏幕上）。 */
  relayToken: string;
  relayConfigured: boolean;
  upstreamProxyHint: string | null;
  upstreamConfigured: boolean;
}

export interface SaveNetworkSettingsResult {
  ok: boolean;
  message?: string;
  settings?: NetworkSettingsView;
}

export interface RelayTestResult {
  ok: boolean;
  code: string | null;
  message: string;
  used: { wsUrl?: string; upstream?: string | null; colams?: string; hasToken: boolean };
}

export interface SandboxStatus {
  available: boolean;
  path: string;
}

export interface DesktopStatus {
  sandbox: SandboxStatus;
  localProxyListening: boolean;
  proxy: ProxySettings;
  upstreamConfigured: boolean;
  relayConfigured: boolean;
  localProxyError: string | null;
}

export interface LaunchResult {
  ok: boolean;
  code?: string;
  message?: string;
  pid?: number;
  appName?: string;
  pids?: number[];
}

export interface AppListView {
  apps: ScannedApp[];
  /** App id → 路由开关（只含已扫描到的 App）。 */
  appRouting: Record<string, AppRouting>;
  proxy: ProxySettings;
  sandbox: SandboxStatus;
  localProxyListening: boolean;
  upstreamConfigured: boolean;
  relayConfigured: boolean;
  localProxyError: string | null;
}

/** 保存单个 App 路由开关的结果。 */
export interface AppRoutingResult {
  ok: boolean;
  code?: string;
  message?: string;
  routing?: AppRouting;
}
