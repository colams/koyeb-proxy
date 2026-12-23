import * as fs from 'node:fs';
import * as path from 'node:path';

import { DEFAULT_PROXY } from './launch-plan';
import type { ProxySettings, StoredConfig, StoredNetworkConfig } from './types';

export function defaultConfig(): StoredConfig {
  return { configuredApps: [], proxy: { ...DEFAULT_PROXY }, network: { relayWsUrl: '' } };
}

function normalizeNetwork(value: unknown): StoredNetworkConfig {
  const raw = (value ?? {}) as Partial<StoredNetworkConfig>;
  return {
    relayWsUrl: typeof raw.relayWsUrl === 'string' ? raw.relayWsUrl : '',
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

/** 容错读取配置；配置坏了也不让 Electron 启动失败。 */
export function normalizeConfig(raw: unknown): StoredConfig {
  const value = (raw ?? {}) as Partial<StoredConfig>;
  const configured = Array.isArray(value.configuredApps)
    ? value.configuredApps.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  return {
    configuredApps: [...new Set(configured)],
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
