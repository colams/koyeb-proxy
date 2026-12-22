import type { ProxySettings } from '../types';
import type { RelayConfig } from './relay-tunnel';
import { parseUpstreamProxy } from './upstream';
import type { UpstreamProxy } from './upstream';

export interface LocalProxyEnvSettings {
  upstream: UpstreamProxy | null;
  relay: RelayConfig | null;
}

function firstNonEmpty(env: NodeJS.ProcessEnv, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * 从环境变量读内嵌 local-proxy 的配置（PoC 阶段，之后会有网络设置页 + Keychain）。
 * 上游代理：KOYEB_UPSTREAM_PROXY（优先），否则当前 shell 的 HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy。
 * 中继：RELAY_WS_URL / KOYEB_RELAY_WS_URL + RELAY_TOKEN；两者缺一视为未配置。
 */
export function readLocalProxyEnv(env: NodeJS.ProcessEnv = process.env): LocalProxyEnvSettings {
  const upstreamRaw = firstNonEmpty(env, ['KOYEB_UPSTREAM_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']);
  const upstream = parseUpstreamProxy(upstreamRaw);
  const wsUrl = firstNonEmpty(env, ['KOYEB_RELAY_WS_URL', 'RELAY_WS_URL']);
  const token = firstNonEmpty(env, ['RELAY_TOKEN']);
  const relay: RelayConfig | null = wsUrl && token ? { wsUrl, token } : null;
  return { upstream, relay };
}

export function localProxyOptionsFromEnv(proxy: ProxySettings, env: NodeJS.ProcessEnv = process.env) {
  const { upstream, relay } = readLocalProxyEnv(env);
  return { httpPort: proxy.httpPort, socks5Port: proxy.socks5Port, upstream, relay };
}
