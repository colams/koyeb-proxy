import * as http from 'node:http';
import * as net from 'node:net';
import { URL } from 'node:url';

export interface UpstreamProxy {
  host: string;
  port: number;
  /** 预先构造的 `Basic ...` 头值；只放内存，不能写日志。 */
  authorization?: string;
}

export function proxyError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** 超时类错误的结构化详情：把「时间花在哪一步」直接放进错误，toast 与日志可见。 */
export interface ProxyErrorDetails {
  /** 已耗时（毫秒）。 */
  elapsedMs: number;
  /** 本步预算（毫秒）；共享预算超时可能为 0。 */
  budgetMs: number;
  /** 本步描述，如「上游代理 CONNECT」「TLS 握手」「等 connected 帧」。 */
  step?: string;
  /** 前面各步的耗时明细，如 ["上游 CONNECT 321ms", "TLS 890ms"]。 */
  timings?: string[];
}

/** 在 message 末尾附加可读的耗时明细；details 为空时原样返回。 */
export function formatErrorDetails(message: string, details?: ProxyErrorDetails): string {
  if (!details) return message;
  const parts: string[] = [];
  if (details.step) parts.push(details.step);
  parts.push(`耗时 ${details.elapsedMs}ms`);
  if (details.budgetMs > 0 && details.elapsedMs > details.budgetMs) parts.push(`预算 ${details.budgetMs}ms`);
  if (details.timings && details.timings.length > 0) parts.push(...details.timings);
  return `${message}（${parts.join('，')}）`;
}

/** 带结构化详情的 proxyError。 */
export type ProxyErrorWithDetails = Error & { code: string; details?: ProxyErrorDetails };

export function proxyErrorWithDetails(code: string, message: string, details?: ProxyErrorDetails): ProxyErrorWithDetails {
  const error = Object.assign(new Error(formatErrorDetails(message, details)), { code }) as ProxyErrorWithDetails;
  if (details) error.details = details;
  return error;
}

function decodePart(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * 解析 HTTPS_PROXY / https_proxy：只支持 http:// 上游代理。
 * 返回 null 代表未配置/非法；不会打日志。
 */
export function parseUpstreamProxy(raw: string | undefined | null): UpstreamProxy | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:') return null;
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const port = url.port ? Number(url.port) : 80;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  let authorization: string | undefined;
  if (url.username !== '' || url.password !== '') {
    const user = decodePart(url.username);
    const pass = decodePart(url.password);
    authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  }
  return { host, port, ...(authorization ? { authorization } : {}) };
}

export function formatAuthority(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * 对配置好的上游 HTTP 代理发 CONNECT，返回可用的裸 TCP socket（HTTP 200 之后）。
 * 代理认证只放在这个 CONNECT 请求的 Proxy-Authorization 里。
 */
export function connectViaUpstream(
  upstream: UpstreamProxy,
  targetHost: string,
  targetPort: number,
  timeoutMs = 10_000,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const targetAuthority = formatAuthority(targetHost, targetPort);
    let settled = false;
    const req = http.request({
      host: upstream.host,
      port: upstream.port,
      method: 'CONNECT',
      path: targetAuthority,
      headers: {
        Host: targetAuthority,
        ...(upstream.authorization ? { 'Proxy-Authorization': upstream.authorization } : {}),
      },
      agent: false,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(proxyErrorWithDetails('UPSTREAM_TIMEOUT', '上游代理 CONNECT 超时', { elapsedMs: Math.max(1, timeoutMs), budgetMs: timeoutMs, step: `上游代理 CONNECT ${upstream.host}:${upstream.port}` }));
    }, Math.max(1, timeoutMs));

    function fail(code: string, message: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(proxyError(code, message));
    }

    req.once('connect', (res, socket, head) => {
      if (settled) { socket.destroy(); return; }
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        res.resume();
        socket.destroy();
        fail(
          res.statusCode === 407 ? 'UPSTREAM_AUTH_FAILED' : 'UPSTREAM_REJECTED',
          `上游代理拒绝了 CONNECT（HTTP ${res.statusCode ?? 'unknown'}）`,
        );
        return;
      }
      settled = true;
      if (head && head.length > 0) socket.unshift(head);
      resolve(socket as net.Socket);
    });

    // 某些代理异常响应只走 response 事件，不触发 connect。
    req.once('response', (res) => {
      res.resume();
      fail('UPSTREAM_REJECTED', `上游代理未建立隧道（HTTP ${res.statusCode ?? 'unknown'}）`);
    });
    req.once('error', (err) => fail('UPSTREAM_CONNECT_FAILED', `上游代理 CONNECT 失败: ${err.message}`));
    req.end();
  });
}
