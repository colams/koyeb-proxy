import * as tls from 'node:tls';
import type { Socket } from 'node:net';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';

import { connectViaUpstream, proxyError } from './upstream';
import type { UpstreamProxy } from './upstream';

export interface RelayConfig {
  wsUrl: string;
  token: string;
  colams: string;
}

export interface PendingMessage {
  data: Buffer;
  isBinary: boolean;
}

export interface RelayTunnel {
  ws: WebSocket;
  /** 收到 connected 之后、调用方来挂桥之前已经到达的消息。 */
  pendingMessages: PendingMessage[];
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * 经过已有的上游 HTTP 代理 CONNECT 到 Koyeb relay:443，TLS，然后 WebSocket。
 * token 只放在 Authorization: Bearer Header。
 */
export async function openRelayTunnel(options: {
  upstream: UpstreamProxy;
  relay: RelayConfig;
  host: string;
  port: number;
  timeoutMs?: number;
}): Promise<RelayTunnel> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(1, deadline - Date.now());

  let relayUrl: URL;
  try {
    relayUrl = new URL(options.relay.wsUrl);
  } catch {
    throw proxyError('RELAY_URL_INVALID', 'RELAY_WS_URL 不是合法 URL');
  }
  if (relayUrl.protocol !== 'wss:') {
    throw proxyError('RELAY_URL_INVALID', 'RELAY_WS_URL 必须以 wss:// 开头');
  }
  if (!relayUrl.hostname) throw proxyError('RELAY_URL_INVALID', 'RELAY_WS_URL 缺少主机名');
  const relayPort = Number(relayUrl.port || 443);

  let rawSocket: Socket | null = null;
  let tlsSocket: tls.TLSSocket | null = null;
  let ws: WebSocket | null = null;

  try {
    rawSocket = await connectViaUpstream(options.upstream, relayUrl.hostname, relayPort, remaining());
    const connectPromise = new Promise<tls.TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => reject(proxyError('RELAY_TLS_TIMEOUT', '连接 Koyeb relay 的 TLS 握手超时')), remaining());
      const sock = tls.connect({
        socket: rawSocket as Socket,
        servername: relayUrl.hostname,
        ALPNProtocols: ['http/1.1'],
      });
      tlsSocket = sock; // 超时 reject 时 catch 也能 destroy 它，避免泄漏/迟到 error
      sock.once('secureConnect', () => { clearTimeout(timer); resolve(sock); });
      sock.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
    await connectPromise;

    ws = new WebSocket(options.relay.wsUrl, {
      createConnection: () => tlsSocket as tls.TLSSocket,
      headers: {
        // relay 侧未设置 RELAY_TOKEN 时不带 Authorization（只靠 X-Relay-Colams 门禁）。
        ...(options.relay.token ? { Authorization: `Bearer ${options.relay.token}` } : {}),
        'X-Relay-Colams': options.relay.colams,
      },
      handshakeTimeout: remaining(),
      perMessageDeflate: false,
      maxPayload: 32 * 1024,
      followRedirects: false,
    });
    // 必须始终保持 error 监听器：握手失败时 cleanup() 会移除临时监听，随后 catch 里的
    // ws.terminate()（CONNECTING 状态）会异步 emit('error', 'WebSocket was closed before...')，
    // 没有监听器就会变成 Electron main 的阻塞式 Uncaught Exception 弹窗。
    ws.on('error', () => {});

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(proxyError('RELAY_WS_TIMEOUT', '等待 relay WebSocket 握手超时'));
      }, remaining());
      const cleanup = (): void => {
        clearTimeout(timer);
        ws?.off('open', onOpen);
        ws?.off('error', onError);
        ws?.off('close', onClose);
        ws?.off('unexpected-response', onUnexpected);
      };
      const onOpen = (): void => { if (settled) return; settled = true; cleanup(); resolve(); };
      const onError = (err: Error): void => { if (settled) return; settled = true; cleanup(); reject(err); };
      const onClose = (): void => { if (settled) return; settled = true; cleanup(); reject(proxyError('RELAY_WS_CLOSED', 'WebSocket 握手前被关闭')); };
      const onUnexpected = (req: unknown, res: import('node:http').IncomingMessage): void => {
        const status = res.statusCode ?? 0;
        res.resume();
        if (settled) return;
        settled = true;
        cleanup();
        reject(proxyError(status === 401 || status === 403 ? 'RELAY_AUTH_FAILED' : 'RELAY_UPGRADE_REJECTED', `relay 拒绝了 WebSocket 升级（HTTP ${status}）`));
      };
      ws!.once('open', onOpen);
      ws!.once('error', onError);
      ws!.once('close', onClose);
      ws!.once('unexpected-response', onUnexpected);
    });

    // 先登记 message 监听，再发 connect；connected 之后到达的任何消息都进 pending，避免丢数据。
    const pendingMessages: PendingMessage[] = [];
    let connectedResolve: ((message: PendingMessage) => void) | null = null;
    let connectedReject: ((error: Error) => void) | null = null;
    let connected = false;
    const connectedPromise = new Promise<PendingMessage>((resolve, reject) => {
      connectedResolve = resolve;
      connectedReject = reject;
    });
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const message: PendingMessage = { data: rawToBuffer(data), isBinary };
      if (!connected) {
        connected = true;
        connectedResolve?.(message);
      } else {
        pendingMessages.push(message);
      }
    });
    ws.on('error', (err: Error) => { connectedReject?.(err); });
    ws.on('close', () => { connectedReject?.(proxyError('RELAY_CLOSED_BEFORE_CONNECTED', 'relay 在 connected 之前关闭')); });

    ws.send(JSON.stringify({ type: 'connect', host: options.host, port: options.port }));
    const first = await Promise.race([
      connectedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(proxyError('RELAY_CONNECTED_TIMEOUT', '等待 relay connected 超时')), remaining())),
    ]);
    if (first.isBinary) throw proxyError('RELAY_PROTOCOL_ERROR', 'relay 在 connected 之前发了二进制帧');
    let reply: { type?: unknown; code?: unknown; message?: unknown };
    try { reply = JSON.parse(first.data.toString('utf8')) as { type?: unknown; code?: unknown; message?: unknown }; }
    catch { throw proxyError('RELAY_PROTOCOL_ERROR', 'relay 的 connected 回复不是 JSON'); }
    if (reply.type === 'error') {
      const code = typeof reply.code === 'string' ? reply.code : 'RELAY_ERROR';
      throw proxyError(code, typeof reply.message === 'string' ? reply.message : 'relay 返回错误');
    }
    if (reply.type !== 'connected') throw proxyError('RELAY_PROTOCOL_ERROR', '首条 reply 不是 connected');

    return { ws, pendingMessages };
  } catch (error) {
    try { ws?.terminate(); } catch {}
    try { (tlsSocket as tls.TLSSocket | null)?.destroy(); } catch {}
    try { rawSocket?.destroy(); } catch {}
    if (error instanceof Error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (typeof code === 'string') throw error;
      throw proxyError('RELAY_CONNECT_FAILED', error.message);
    }
    throw error;
  }
}
