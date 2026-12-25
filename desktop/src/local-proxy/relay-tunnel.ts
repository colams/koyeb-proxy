import * as net from 'node:net';
import * as tls from 'node:tls';
import type { Socket } from 'node:net';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';

import { connectViaUpstream, proxyError, proxyErrorWithDetails } from './upstream';
import type { ProxyErrorDetails } from './upstream';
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

/** 建连各步耗时明细；超时错误会把它附进 message，方便定位时间花在哪一步。 */
export interface RelayStepTimings {
  upstreamConnectMs?: number;
  /** 未配置上游代理时，客户端直连 Koyeb relay 的 TCP 建连耗时。 */
  directConnectMs?: number;
  tlsMs?: number;
  wsHandshakeMs?: number;
  connectedMs?: number;
}

function timingsList(t: RelayStepTimings): string[] {
  const parts: string[] = [];
  if (t.upstreamConnectMs !== undefined) parts.push(`上游 CONNECT ${t.upstreamConnectMs}ms`);
  if (t.directConnectMs !== undefined) parts.push(`直连 relay ${t.directConnectMs}ms`);
  if (t.tlsMs !== undefined) parts.push(`TLS ${t.tlsMs}ms`);
  if (t.wsHandshakeMs !== undefined) parts.push(`WS 握手 ${t.wsHandshakeMs}ms`);
  if (t.connectedMs !== undefined) parts.push(`connected ${t.connectedMs}ms`);
  return parts;
}

function detailsFor(step: string, elapsedMs: number, budgetMs: number, timings: RelayStepTimings): ProxyErrorDetails {
  return { elapsedMs, budgetMs, step, timings: timingsList(timings) };
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * 未配置上游代理时，客户端直连 Koyeb relay 的 TCP（本机可达场景）。
 * 与 connectViaUpstream 对等：带超时，失败给结构化错误码。
 */
function connectDirectToRelay(host: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(proxyErrorWithDetails('RELAY_CONNECT_TIMEOUT', '直连 Koyeb relay 超时', { elapsedMs: Math.max(1, timeoutMs), budgetMs: timeoutMs, step: `直连 ${host}:${port}` }));
    }, Math.max(1, timeoutMs));
    sock.once('connect', () => { clearTimeout(timer); resolve(sock); });
    sock.once('error', (err) => { clearTimeout(timer); reject(proxyError('RELAY_CONNECT_FAILED', `连接 Koyeb relay 失败: ${err.message}`)); });
  });
}

/**
 * 到 Koyeb relay:443：配置了上游代理就经它 CONNECT，否则客户端直连；再 TLS + WebSocket。
 * token 只放在 Authorization: Bearer Header。
 */
export async function openRelayTunnel(options: {
  upstream: UpstreamProxy | null;
  relay: RelayConfig;
  host: string;
  port: number;
  timeoutMs?: number;
  /** 等待 relay connected 帧的独立预算（毫秒），默认 20_000。
   *  与 timeoutMs 的共享预算分开计算：共享预算覆盖前三步（上游 CONNECT + TLS + WS 握手），
   *  等 connected 是 relay 侧 DNS+TCP 建连目标（relay 侧 connectTimeoutMs 15s），
   *  客户端预算必须 > relay 侧预算，确保 relay 的错误帧能先到而不是客户端先超时。 */
  connectedTimeoutMs?: number;
}): Promise<RelayTunnel> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(1, deadline - Date.now());
  const connectedBudgetMs = options.connectedTimeoutMs ?? 20_000;
  const timings: RelayStepTimings = {};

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
    const stepStarted = Date.now();
    if (options.upstream) {
      rawSocket = await connectViaUpstream(options.upstream, relayUrl.hostname, relayPort, remaining());
      timings.upstreamConnectMs = Date.now() - stepStarted;
    } else {
      rawSocket = await connectDirectToRelay(relayUrl.hostname, relayPort, remaining());
      timings.directConnectMs = Date.now() - stepStarted;
    }
    const connectPromise = new Promise<tls.TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => reject(proxyErrorWithDetails('RELAY_TLS_TIMEOUT', '连接 Koyeb relay 的 TLS 握手超时', detailsFor('TLS 握手', Date.now() - stepStarted, remaining(), timings))), remaining());
      const sock = tls.connect({
        socket: rawSocket as Socket,
        servername: relayUrl.hostname,
        ALPNProtocols: ['http/1.1'],
      });
      tlsSocket = sock; // 超时 reject 时 catch 也能 destroy 它，避免泄漏/迟到 error
      sock.once('secureConnect', () => { clearTimeout(timer); timings.tlsMs = Date.now() - stepStarted; resolve(sock); });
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

    const wsStepStarted = Date.now();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(proxyErrorWithDetails('RELAY_WS_TIMEOUT', '等待 relay WebSocket 握手超时', detailsFor('WS 握手', Date.now() - wsStepStarted, remaining(), timings)));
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
    timings.wsHandshakeMs = Date.now() - wsStepStarted;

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

    const connectedStepStarted = Date.now();
    ws.send(JSON.stringify({ type: 'connect', host: options.host, port: options.port }));
    // 等 connected 用独立预算：relay 侧要对目标做 DNS + TCP 建连（limits.connectTimeoutMs 默认 10s），
    // 共享预算会被前三步挤占，跨境场景客户端先超时、relay 的错误帧来不及发出。
    const first = await Promise.race([
      connectedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(proxyErrorWithDetails('RELAY_CONNECTED_TIMEOUT', '等待 relay connected 超时', detailsFor('等 connected 帧', Date.now() - connectedStepStarted, connectedBudgetMs, timings))), connectedBudgetMs)),
    ]);
    timings.connectedMs = Date.now() - connectedStepStarted;
    if (first.isBinary) throw proxyError('RELAY_PROTOCOL_ERROR', 'relay 在 connected 之前发了二进制帧');
    let reply: { type?: unknown; code?: unknown; message?: unknown };
    try { reply = JSON.parse(first.data.toString('utf8')) as { type?: unknown; code?: unknown; message?: unknown }; }
    catch { throw proxyError('RELAY_PROTOCOL_ERROR', 'relay 的 connected 回复不是 JSON'); }
    if (reply.type === 'error') {
      const code = typeof reply.code === 'string' ? reply.code : 'RELAY_ERROR';
      throw proxyErrorWithDetails(code, typeof reply.message === 'string' ? reply.message : 'relay 返回错误', { elapsedMs: Date.now() - connectedStepStarted, budgetMs: connectedBudgetMs, step: '等 connected 帧', timings: timingsList(timings) });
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
