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
  /** 不是秘密：Koyeb WebSocket 地址；token 只存 safeStorage 加密后的 base64。 */
  relayWsUrl: string;
  relayTokenEncrypted?: string;
  upstreamProxyUrlEncrypted?: string;
}

export interface StoredConfig {
  configuredApps: string[];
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

export interface ConfiguredResult {
  ok: boolean;
  code?: string;
  message?: string;
  configured?: string[];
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
  configuredApps: string[];
  proxy: ProxySettings;
  sandbox: SandboxStatus;
  localProxyListening: boolean;
  upstreamConfigured: boolean;
  relayConfigured: boolean;
  localProxyError: string | null;
}
