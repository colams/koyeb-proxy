import * as http from 'node:http';
import * as net from 'node:net';
import { domainToASCII } from 'node:url';
import type { Duplex } from 'node:stream';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';

import { identifyLocalClient } from './client-identity';
import type { ClientIdentity } from './client-identity';
import { openRelayTunnel } from './relay-tunnel';
import type { PendingMessage, RelayConfig } from './relay-tunnel';
import { connectViaUpstream, proxyError } from './upstream';
import type { ProxyErrorDetails } from './upstream';
import type { UpstreamProxy } from './upstream';

export interface LocalProxyOptions {
  httpPort: number;
  socks5Port: number;
  upstream: UpstreamProxy | null;
  relay: RelayConfig | null;
  connectTimeoutMs?: number;
  /** 等 relay connected 帧的独立预算（毫秒）；未设时用 openRelayTunnel 默认 15s。 */
  connectedTimeoutMs?: number;
  /** 绕过 Koyeb relay、直接经上游代理连接的域名后缀；未设时用 DEFAULT_RELAY_BYPASS_HOSTS。 */
  relayBypassHosts?: string[];
  /** 按连接来源 App 记账：outbound = App→目标，inbound = 目标→App。 */
  trafficObserver?: (identity: ClientIdentity | null, direction: 'inbound' | 'outbound', bytes: number) => void;
  /** 测试可注入；默认用 lsof 按 remotePort 反查本地进程。 */
  identifyClient?: (remotePort: number) => Promise<ClientIdentity | null>;
  /** 连接目标/relay 失败时通知 main（用于非阻塞 toast，不是模态弹窗）。
   *  message 为带耗时明细的错误文本，details 为结构化耗时详情（undefined 表示无）。 */
  onTunnelError?: (error: { code: string; host: string; port: number; protocol: 'http' | 'socks5'; message?: string; details?: ProxyErrorDetails }) => void;
}

type Tunnel =
  | { kind: 'socket'; socket: net.Socket }
  | { kind: 'relay'; ws: WebSocket; pendingMessages: PendingMessage[] };

const MAX_WS_PAYLOAD = 32 * 1024;
const WS_HIGH_WATER = 1024 * 1024;
const WS_LOW_WATER = 256 * 1024;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  403: 'Forbidden',
  502: 'Bad Gateway',
  504: 'Gateway Timeout',
};

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function normalizeHost(raw: string): string | null {
  let host = raw.trim().toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || host.length > 253) return null;
  if (net.isIP(host)) return host.includes('%') ? null : host;
  if (/[\s/\\:?#@\[\]%\u0000-\u001f\u007f]/.test(host)) return null;
  let ascii: string;
  try { ascii = domainToASCII(host); } catch { return null; }
  if (!ascii) return null;
  const labels = ascii.split('.');
  if (labels.some((label) => !HOST_LABEL_RE.test(label))) return null;
  return ascii;
}

export function parseAuthority(authority: string | undefined, defaultPort = 443): { host: string; port: number } | null {
  if (!authority) return null;
  let hostPart = '';
  let portPart = '';
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0) return null;
    hostPart = authority.slice(1, end);
    if (authority[end + 1] !== ':') return null;
    portPart = authority.slice(end + 2);
  } else {
    const i = authority.lastIndexOf(':');
    if (i >= 0) { hostPart = authority.slice(0, i); portPart = authority.slice(i + 1); }
    else hostPart = authority;
  }
  if (!hostPart) return null;
  const host = normalizeHost(hostPart);
  if (!host) return null;
  const port = portPart === '' ? defaultPort : Number(portPart);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/** 这些目标走直接 TCP；其他目标默认送 Koyeb relay。 */
export function isDirectHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local')) return true;
  if (net.isIP(lower) === 4 && lower.startsWith('127.')) return true;
  if (net.isIP(lower) === 6 && (lower === '::1' || lower === '0:0:0:0:0:0:0:1')) return true;
  return false;
}

/**
 * 需要绕过 Koyeb relay、直接经上游代理连接的域名后缀。
 * 腾讯云 COS（*myqcloud.com 等）默认走上游代理直连，**不经过 Koyeb relay**：
 * 实测 relay（Koyeb）连广州 COS 不稳定（403/504 波动，TCP 10s 超时 → 504 是
 * WorkBuddy 10000 的根源），而上游代理直连稳定（0.3s 返回腾讯 COS 自己的
 * AccessDenied XML，证明真连通，非屏蔽响应）。可用 RELAY_BYPASS_HOSTS 覆盖。
 */
export const DEFAULT_RELAY_BYPASS_HOSTS: readonly string[] = Object.freeze([
  // 腾讯 COS：relay 连广州 COS 不稳（403/504 波动，TCP 10s 超时）；.4 直连稳定。
  '.myqcloud.com',
  '.qcloud.com',
  '.myqcloud.cn',
  '.cos.tencentcos.cn',
  // WorkBuddy 自身域名：relay 连 www.workbuddy.ai 慢（实测 7.9–12.4s，常耗尽 10s 共享预算
  // 导致 RELAY_WS_TIMEOUT）；.4 直连 0.39s 返回 200。
  '.workbuddy.ai',
  '.workbuddy.cn',
]);

export function isRelayBypassHost(host: string, suffixes: readonly string[] = DEFAULT_RELAY_BYPASS_HOSTS): boolean {
  const lower = host.toLowerCase();
  return suffixes.some((suffix) => {
    const s = suffix.toLowerCase();
    if (s.startsWith('.')) return lower === s.slice(1) || lower.endsWith(s);
    return lower === s || lower.endsWith('.' + s);
  });
}

/** 解析 RELAY_BYPASS_HOSTS（逗号分隔后缀），空/未设返回默认清单。 */
export function parseRelayBypassHosts(raw: string | undefined): string[] {
  const text = String(raw ?? '').trim();
  if (!text) return [...DEFAULT_RELAY_BYPASS_HOSTS]; // 默认空：腾讯系必须走 relay
  return text
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => /^(\.[a-z0-9-]+)+$/.test(item) || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(item));
}

function listen(server: net.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => { server.off('listening', onListening); reject(err); };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      if (address && typeof address === 'object') resolve(address.port);
      else resolve(port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function connectDirect(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(proxyError('CONNECT_TIMEOUT', '连接目标超时'));
    }, Math.max(1, timeoutMs));
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

class SocketReader {
  private buffer: Buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private closed = false;
  private failure: Error | null = null;
  private readonly onData = (chunk: Buffer): void => {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    this.wake();
  };
  private readonly onClose = (): void => { this.closed = true; this.wake(); };
  private readonly onError = (err: Error): void => { this.failure = err; this.wake(); };

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData);
    socket.once('close', this.onClose);
    socket.once('error', this.onError);
  }

  private wake(): void {
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  async readExactly(size: number): Promise<Buffer> {
    while (this.buffer.length < size) {
      if (this.failure) throw this.failure;
      if (this.closed) throw new Error('socket closed');
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    const out = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return out;
  }

  /** 进入数据转发前调用：拿走多余字节，并停止向本 reader 追加。 */
  detach(): Buffer {
    this.socket.off('data', this.onData);
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rest;
  }
}

function socksReply(rep: number): Buffer {
  return Buffer.from([5, rep, 0, 1, 0, 0, 0, 0, 0, 0]);
}

function socksRepForError(code: string): number {
  if (code === 'HOST_NOT_ALLOWED' || code === 'PORT_NOT_ALLOWED' || code === 'PRIVATE_ADDRESS') return 0x02;
  if (code === 'DNS_FAILED' || code === 'CONNECT_TIMEOUT') return 0x04;
  if (code === 'CONNECT_FAILED') return 0x05;
  return 0x01;
}

export interface RelayTestResult {
  ok: boolean;
  /** 失败时的错误码（成功时为 null），例如 RELAY_AUTH_FAILED / HOST_NOT_ALLOWED / CONNECT_TIMEOUT。 */
  code: string | null;
  /** 人读结果。 */
  message: string;
  /** 测试时使用的配置快照（不含 token 明文）；未配置时对应字段为 undefined。 */
  used: { wsUrl?: string; upstream?: string | null; colams?: string; hasToken: boolean };
}

export class LocalProxyService {
  private readonly options: LocalProxyOptions;
  private httpServer: http.Server | null = null;
  private socksServer: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private started = false;
  private actualHttpPort = 0;
  private actualSocksPort = 0;
  private lastError: string | null = null;

  constructor(options: LocalProxyOptions) {
    this.options = options;
    this.actualHttpPort = options.httpPort;
    this.actualSocksPort = options.socks5Port;
  }

  get listening(): boolean { return this.started; }
  get httpPort(): number { return this.actualHttpPort; }
  get socks5Port(): number { return this.actualSocksPort; }
  get error(): string | null { return this.lastError; }

  private track(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.lastError = null;
    const httpServer = http.createServer((req, res) => {
      res.writeHead(501, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({ error: 'connect_only' }) + '\n');
    });
    httpServer.on('connect', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleHttpConnect(req, socket, head);
    });
    httpServer.on('connection', (socket) => this.track(socket));
    httpServer.on('clientError', (_err, socket) => { socket.destroy(); });
    const socksServer = net.createServer((socket) => { void this.handleSocks(socket); });
    socksServer.on('connection', (socket) => this.track(socket));
    this.httpServer = httpServer;
    this.socksServer = socksServer;
    try {
      this.actualHttpPort = await listen(httpServer, this.options.httpPort);
      this.actualSocksPort = await listen(socksServer, this.options.socks5Port);
      this.started = true;
    } catch (error) {
      this.lastError = (error as Error).message;
      await this.stop();
      throw error;
    }
  }

  /**
   * 端到端测试 relay 链路：上游 CONNECT → TLS → WS 升级 → connect 帧 → connected。
   * 不经过 local-proxy 的 HTTP/SOCKS 入口，直接用当前注入的 upstream/relay 配置。
   * 成功后立即关闭隧道，不留下连接。
   */
  async testRelay(targetHost = 'www.qq.com', targetPort = 443, timeoutMs = 20_000): Promise<RelayTestResult> {
    const relay = this.options.relay;
    const upstream = this.options.upstream;
    if (!relay) {
      return { ok: false, code: 'RELAY_NOT_CONFIGURED', message: '尚未配置 Koyeb 中继（RELAY_WS_URL）', used: { hasToken: false } };
    }
    if (!upstream) {
      return { ok: false, code: 'UPSTREAM_NOT_CONFIGURED', message: '尚未配置上游代理（KOYEB_UPSTREAM_PROXY / HTTPS_PROXY 等）', used: { wsUrl: relay.wsUrl, colams: relay.colams, hasToken: Boolean(relay.token) } };
    }
    const used: RelayTestResult['used'] = {
      wsUrl: relay.wsUrl,
      upstream: `${upstream.host}:${upstream.port}`,
      colams: relay.colams,
      hasToken: Boolean(relay.token),
    };
    try {
      const tunnel = await openRelayTunnel({ upstream, relay, host: targetHost, port: targetPort, timeoutMs });
      tunnel.ws.close(1000, 'test ok');
      return { ok: true, code: null, message: `链路正常（${targetHost}:${targetPort} 经 relay 可达）`, used };
    } catch (error) {
      const code = typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code as string : 'CONNECT_FAILED';
      const message = error instanceof Error ? error.message : code;
      return { ok: false, code, message, used };
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const close = (server: net.Server | null): Promise<void> => new Promise((resolve) => {
      if (!server) { resolve(); return; }
      try { server.close(() => resolve()); } catch { resolve(); }
    });
    await Promise.all([close(this.httpServer), close(this.socksServer)]);
    this.httpServer = null;
    this.socksServer = null;
  }

  private observe(identity: ClientIdentity | null, direction: 'inbound' | 'outbound', bytes: number): void {
    if (bytes > 0) this.options.trafficObserver?.(identity, direction, bytes);
  }

  private async resolveIdentity(remotePort: number | undefined): Promise<ClientIdentity | null> {
    if (typeof remotePort !== 'number') return null;
    try {
      return await (this.options.identifyClient ?? identifyLocalClient)(remotePort);
    } catch {
      return null;
    }
  }

  private async openTunnel(host: string, port: number): Promise<Tunnel> {
    const timeoutMs = this.options.connectTimeoutMs ?? 20_000;
    if (isDirectHost(host)) {
      if (port === this.actualHttpPort || port === this.actualSocksPort) {
        throw proxyError('SELF_LOOP', '不能通过本地代理访问本地代理自身');
      }
      return { kind: 'socket', socket: await connectDirect(host, port, timeoutMs) };
    }
    // 国内云服务（如腾讯云 COS）绕过 Koyeb 海外 relay：relay 连不上、国内上游代理能直连。
    if (isRelayBypassHost(host, this.options.relayBypassHosts)) {
      if (!this.options.upstream) throw proxyError('UPSTREAM_NOT_CONFIGURED', '该域名需要绕过 relay 直连，但尚未配置上游代理');
      return { kind: 'socket', socket: await connectViaUpstream(this.options.upstream, host, port, timeoutMs) };
    }
    if (!this.options.relay) throw proxyError('RELAY_NOT_CONFIGURED', '尚未配置 Koyeb relay');
    if (!this.options.upstream) throw proxyError('UPSTREAM_NOT_CONFIGURED', '尚未配置上游代理');
    const tunnel = await openRelayTunnel({
      upstream: this.options.upstream,
      relay: this.options.relay,
      host,
      port,
      timeoutMs,
      ...(this.options.connectedTimeoutMs !== undefined ? { connectedTimeoutMs: this.options.connectedTimeoutMs } : {}),
    });
    return { kind: 'relay', ws: tunnel.ws, pendingMessages: tunnel.pendingMessages };
  }

  private closeTunnel(tunnel: Tunnel): void {
    if (tunnel.kind === 'socket') tunnel.socket.destroy();
    else tunnel.ws.terminate();
  }

  private httpErrorStatus(code: string): number {
    if (code === 'HOST_NOT_ALLOWED' || code === 'PORT_NOT_ALLOWED' || code === 'PRIVATE_ADDRESS') return 403;
    if (code === 'CONNECT_TIMEOUT' || code === 'DNS_FAILED' || code.includes('TIMEOUT')) return 504;
    return 502;
  }

  private sendHttpError(socket: Duplex, code: string): void {
    if (socket.destroyed) return;
    const status = this.httpErrorStatus(code);
    const body = JSON.stringify({ error: code }) + '\n';
    const head = [
      `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}`,
      'Content-Type: application/json; charset=utf-8',
      `Content-Length: ${Buffer.byteLength(body)}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n');
    try { socket.end(head + body); } catch { socket.destroy(); }
  }

  private async handleHttpConnect(req: http.IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on('error', () => {});
    const target = parseAuthority(req.url, 443);
    if (!target) { this.sendHttpError(client, 'BAD_TARGET'); return; }
    const clientSocket = client as net.Socket;
    const identity = await this.resolveIdentity(clientSocket.remotePort);
    try {
      const tunnel = await this.openTunnel(target.host, target.port);
      if (client.destroyed || !client.writable) { this.closeTunnel(tunnel); return; }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      this.startBridge(clientSocket, tunnel, head, identity);
    } catch (error) {
      const code = typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code as string : 'CONNECT_FAILED';
      this.options.onTunnelError?.({ code, host: target.host, port: target.port, protocol: 'http', message: error instanceof Error ? error.message : undefined, details: (error as { details?: ProxyErrorDetails }).details });
      this.sendHttpError(client, code);
    }
  }

  private startBridge(client: net.Socket, tunnel: Tunnel, initialData: Buffer, identity: ClientIdentity | null): void {
    if (tunnel.kind === 'socket') this.bridgeSockets(client, tunnel.socket, initialData, identity);
    else this.bridgeRelay(client, tunnel.ws, tunnel.pendingMessages, initialData, identity);
  }

  private bridgeSockets(client: net.Socket, remote: net.Socket, initialData: Buffer, identity: ClientIdentity | null): void {
    client.on('error', () => {});
    remote.on('error', () => { if (!client.destroyed) client.destroy(); });
    client.on('close', () => { if (!remote.destroyed) remote.destroy(); });
    remote.on('close', () => { if (!client.destroyed) client.destroy(); });
    client.on('data', (chunk: Buffer) => this.observe(identity, 'outbound', chunk.length));
    remote.on('data', (chunk: Buffer) => this.observe(identity, 'inbound', chunk.length));
    if (initialData.length) { this.observe(identity, 'outbound', initialData.length); remote.write(initialData); }
    client.pipe(remote);
    remote.pipe(client);
  }

  private bridgeRelay(client: net.Socket, ws: WebSocket, pending: PendingMessage[], initialData: Buffer, identity: ClientIdentity | null): void {
    let wsPausedForClient = false;
    client.on('error', () => {});
    ws.on('error', () => { if (!client.destroyed) client.destroy(); });
    ws.on('close', () => { if (!client.destroyed) client.destroy(); });
    client.on('close', () => {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.close(1000, 'client closed'); } catch { ws.terminate(); }
        const force = setTimeout(() => ws.terminate(), 2000);
        force.unref?.();
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    });

    const sendClientBytes = (chunk: Buffer): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      for (let offset = 0; offset < chunk.length; offset += MAX_WS_PAYLOAD) {
        const frame = chunk.subarray(offset, offset + MAX_WS_PAYLOAD);
        ws.send(frame, { binary: true }, (err?: Error) => {
          if (err) { if (!client.destroyed) client.destroy(); return; }
          if (client.isPaused() && ws.bufferedAmount <= WS_LOW_WATER) client.resume();
        });
      }
      if (ws.bufferedAmount >= WS_HIGH_WATER) client.pause();
    };

    const onWsMessage = (data: RawData, isBinary: boolean): void => {
      if (!isBinary) {
        try { ws.close(1002, 'only binary frames allowed'); } catch { ws.terminate(); }
        if (!client.destroyed) client.destroy();
        return;
      }
      if (client.destroyed) return;
      const payload = rawToBuffer(data);
      this.observe(identity, 'inbound', payload.length);
      const ok = client.write(payload);
      if (!ok && !wsPausedForClient) {
        wsPausedForClient = true;
        ws.pause();
        client.once('drain', () => { wsPausedForClient = false; if (ws.readyState === WebSocket.OPEN) ws.resume(); });
      }
    };

    client.on('data', (chunk: Buffer) => {
      this.observe(identity, 'outbound', chunk.length);
      sendClientBytes(chunk);
    });
    for (const message of pending) onWsMessage(message.data, message.isBinary);
    ws.on('message', onWsMessage);
    client.resume();
    if (initialData.length) {
      this.observe(identity, 'outbound', initialData.length);
      sendClientBytes(initialData);
    }
  }

  private async handleSocks(socket: net.Socket): Promise<void> {
    socket.on('error', () => {});
    const reader = new SocketReader(socket);
    let replied = false;
    try {
      const greeting = await reader.readExactly(2);
      if (greeting[0] !== 5) { socket.end(); return; }
      const methods = await reader.readExactly(greeting[1]);
      if (!methods.includes(0)) { socket.end(Buffer.from([5, 0xff])); return; }
      socket.write(Buffer.from([5, 0]));
      const header = await reader.readExactly(4);
      if (header[0] !== 5 || header[2] !== 0) { socket.end(socksReply(0x01)); return; }
      if (header[1] !== 1) { socket.end(socksReply(0x07)); return; }
      if (header[3] !== 3) { socket.end(socksReply(0x08)); return; }
      const length = (await reader.readExactly(1))[0];
      if (length === 0) { socket.end(socksReply(0x08)); return; }
      const host = (await reader.readExactly(length)).toString('utf8');
      const port = (await reader.readExactly(2)).readUInt16BE(0);
      const normalized = normalizeHost(host);
      if (!normalized) { socket.end(socksReply(0x02)); return; }
      const identity = await this.resolveIdentity(socket.remotePort);
      let tunnel: Tunnel;
      try {
        tunnel = await this.openTunnel(normalized, port);
      } catch (error) {
        const code = typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code as string : 'CONNECT_FAILED';
        this.options.onTunnelError?.({ code, host: normalized, port, protocol: 'socks5', message: error instanceof Error ? error.message : undefined, details: (error as { details?: ProxyErrorDetails }).details });
        socket.end(socksReply(socksRepForError(code)));
        return;
      }
      if (socket.destroyed) { this.closeTunnel(tunnel); return; }
      socket.write(socksReply(0x00));
      replied = true;
      const extra = reader.detach();
      this.startBridge(socket, tunnel, extra, identity);
    } catch {
      if (!replied && !socket.destroyed) socket.destroy();
    }
  }
}
