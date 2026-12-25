import * as fs from 'node:fs';
import * as path from 'node:path';

import { DEFAULT_PROXY } from './launch-plan';
import type { AppRouting, ProxySettings, StoredConfig, StoredNetworkConfig } from './types';

export function defaultConfig(): StoredConfig {
  return { appRouting: {}, proxy: { ...DEFAULT_PROXY }, network: { relayWsUrl: '' } };
}

function normalizeRouting(value: unknown): AppRouting | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { proxy?: unknown; relay?: unknown; sandbox?: unknown };
  if (typeof raw.proxy !== 'boolean' && typeof raw.relay !== 'boolean') return null;
  // sandbox 缺省 false：旧配置没有这个字段时「套沙箱」不选中（只走本地代理，不套 sandbox-exec）。
  return { proxy: raw.proxy === true, relay: raw.relay === true, sandbox: raw.sandbox === true };
}

function normalizeAppRouting(value: unknown, legacyConfiguredApps: unknown): Record<string, AppRouting> {
  // 新格式：App id → { proxy, relay }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const result: Record<string, AppRouting> = {};
    for (const [id, routing] of Object.entries(value as Record<string, unknown>)) {
      if (!id) continue;
      const normalized = normalizeRouting(routing);
      if (normalized) result[id] = normalized;
    }
    return result;
  }
  // 旧格式迁移：configuredApps 字符串数组 → 每个 App { proxy: true, relay: false, sandbox: false }
  if (Array.isArray(legacyConfiguredApps)) {
    const result: Record<string, AppRouting> = {};
    for (const id of legacyConfiguredApps) {
      if (typeof id === 'string' && id.length > 0) result[id] = { proxy: true, relay: false, sandbox: false };
    }
    return result;
  }
  return {};
}

function normalizeNetwork(value: unknown): StoredNetworkConfig {
  const raw = (value ?? {}) as Partial<StoredNetworkConfig>;
  return {
    relayWsUrl: typeof raw.relayWsUrl === 'string' ? raw.relayWsUrl : '',
    ...(typeof raw.relayToken === 'string' && raw.relayToken ? { relayToken: raw.relayToken } : {}),
    ...(typeof raw.upstreamProxyUrl === 'string' && raw.upstreamProxyUrl ? { upstreamProxyUrl: raw.upstreamProxyUrl } : {}),
    // 旧加密字段保留，供读取迁移（新明文字段缺失时回退解密）。
    ...(typeof raw.relayTokenEncrypted === 'string' && raw.relayTokenEncrypted
      ? { relayTokenEncrypted: raw.relayTokenEncrypted }
      : {}),
    ...(typeof raw.upstreamProxyUrlEncrypted === 'string' && raw.upstreamProxyUrlEncrypted
      ? { upstreamProxyUrlEncrypted: raw.upstreamProxyUrlEncrypted }
      : {}),
  };
}

function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function normalizeProxy(value: unknown): ProxySettings {
  const raw = (value ?? {}) as Partial<ProxySettings>;
  return {
    httpPort: validPort(raw.httpPort) ? raw.httpPort : DEFAULT_PROXY.httpPort,
    socks5Port: validPort(raw.socks5Port) ? raw.socks5Port : DEFAULT_PROXY.socks5Port,
  };
}

/** 容错读取配置；配置坏了也不让 Electron 启动失败。旧版 configuredApps 自动迁移为 appRouting。 */
export function normalizeConfig(raw: unknown): StoredConfig {
  const value = (raw ?? {}) as Partial<StoredConfig> & { configuredApps?: unknown };
  return {
    appRouting: normalizeAppRouting(value.appRouting, value.configuredApps),
    proxy: normalizeProxy(value.proxy),
    network: normalizeNetwork(value.network),
  };
}

export function loadConfig(filePath: string): StoredConfig {
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return defaultConfig();
  }
}

/**
 * 0600 写入配置文件。优先「写 tmp → rename」的原子写；
 * rename 失败（macOS 沙箱/扩展属性/文件锁导致的 EPERM/EXDEV 等）时回退为直接写目标文件，
 * 并清理残留 tmp，保证保存不会因原子写机制本身而失败。
 */
export function saveConfig(filePath: string, config: StoredConfig): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const data = JSON.stringify(config, null, 2) + '\n';
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (error) {
    // 原子写不可用时回退：直接写目标文件（丢失原子性，但保证保存成功）。
    try { fs.writeFileSync(filePath, data, { encoding: 'utf8', mode: 0o600 }); } catch { throw error; }
    try { fs.unlinkSync(tmp); } catch { /* tmp 可能没写成 */ }
  }
}
