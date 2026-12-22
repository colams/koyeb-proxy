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
      reject(proxyError('UPSTREAM_TIMEOUT', '上游代理 CONNECT 超时'));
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
