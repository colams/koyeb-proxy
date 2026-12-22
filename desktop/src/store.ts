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

/** 0600、原子写入的配置文件（不含 token/凭据）。 */
export function saveConfig(filePath: string, config: StoredConfig): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}
