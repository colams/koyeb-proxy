import type { ProxySettings } from '../types';
import type { RelayConfig } from './relay-tunnel';
import { parseRelayBypassHosts } from './local-proxy';
import { parseUpstreamProxy } from './upstream';
import type { UpstreamProxy } from './upstream';

export interface LocalProxyEnvSettings {
  upstream: UpstreamProxy | null;
  relay: RelayConfig | null;
  /** 等 relay connected 帧的独立预算（毫秒）；来自 RELAY_CONNECTED_TIMEOUT_MS，未设时为 undefined（用默认 15s）。 */
  connectedTimeoutMs?: number;
  /** 绕过 relay 直连的域名后缀；来自 RELAY_BYPASS_HOSTS，未设时用 DEFAULT_RELAY_BYPASS_HOSTS。 */
  relayBypassHosts?: string[];
}

function firstNonEmpty(env: NodeJS.ProcessEnv, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** relay 的全局门禁值：RELAY_COLAMS，未设置时与 relay 默认值一致用 colams。 */
export function readRelayColams(env: NodeJS.ProcessEnv = process.env): string {
  return firstNonEmpty(env, ['RELAY_COLAMS']) ?? 'colams';
}

/**
 * 从环境变量读内嵌 local-proxy 的配置（PoC 阶段，之后会有网络设置页 + Keychain）。
 * 上游代理：KOYEB_UPSTREAM_PROXY（优先），否则当前 shell 的 HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy。
 * 中继：RELAY_WS_URL / KOYEB_RELAY_WS_URL；只设 wsUrl 即视为已配置（是否走 Koyeb 由客户端自己决定）。
 * RELAY_TOKEN 可选：relay 侧设了 RELAY_TOKEN 时填相同值，否则留空（token 为 '' 时请求不带 Authorization）。
 * RELAY_COLAMS 默认 colams。
 * RELAY_CONNECTED_TIMEOUT_MS 可选：等 relay connected 帧的独立预算（1–120000 毫秒），默认 15000。
 *   与共享预算分开：共享预算只覆盖上游 CONNECT + TLS + WS 握手，等 connected 不受它挤占。
 */
export function readLocalProxyEnv(env: NodeJS.ProcessEnv = process.env): LocalProxyEnvSettings {
  const upstreamRaw = firstNonEmpty(env, ['KOYEB_UPSTREAM_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']);
  const upstream = parseUpstreamProxy(upstreamRaw);
  const wsUrl = firstNonEmpty(env, ['KOYEB_RELAY_WS_URL', 'RELAY_WS_URL']);
  const token = firstNonEmpty(env, ['RELAY_TOKEN']);
  const colams = readRelayColams(env);
  const relay: RelayConfig | null = wsUrl ? { wsUrl, token: token ?? '', colams } : null;
  return { upstream, relay, connectedTimeoutMs: readConnectedTimeoutMs(env), relayBypassHosts: parseRelayBypassHosts(env.RELAY_BYPASS_HOSTS) };
}

/** RELAY_CONNECTED_TIMEOUT_MS：1–120000 的整数毫秒；非法值抛错由调用方处理，未设返回 undefined。 */
export function readConnectedTimeoutMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = firstNonEmpty(env, ['RELAY_CONNECTED_TIMEOUT_MS']);
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`RELAY_CONNECTED_TIMEOUT_MS 必须是 1–120000 的正整数: ${raw}`);
  const value = Number(raw);
  if (value < 1 || value > 120_000) throw new Error(`RELAY_CONNECTED_TIMEOUT_MS 必须是 1–120000 的正整数: ${raw}`);
  return value;
}

export function localProxyOptionsFromEnv(proxy: ProxySettings, env: NodeJS.ProcessEnv = process.env) {
  const { upstream, relay, connectedTimeoutMs, relayBypassHosts } = readLocalProxyEnv(env);
  return { httpPort: proxy.httpPort, socks5Port: proxy.socks5Port, upstream, relay, connectedTimeoutMs, relayBypassHosts };
}
