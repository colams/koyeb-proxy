import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';

import { LocalProxyService, isDirectHost, isUpstreamDirectHost, parseAuthority } from '../src/local-proxy/local-proxy';
import { connectViaUpstream, parseUpstreamProxy } from '../src/local-proxy/upstream';
import { readLocalProxyEnv } from '../src/local-proxy/settings';
import { defaultConfig, loadConfig, saveConfig } from '../src/store';
import { TrafficStats } from '../src/traffic-stats';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

async function listen(server: net.Server | http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return (server.address() as net.AddressInfo).port;
}

async function startEcho(): Promise<number> {
  const server = net.createServer((socket) => socket.on('data', (chunk: Buffer) => socket.write(chunk)));
  const port = await listen(server);
  cleanups.push(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  return port;
}

function inbox(socket: net.Socket) {
  let buffer = Buffer.alloc(0);
  let failure: Error | null = null;
  const waiters: Array<() => void> = [];
  const wake = (): void => { for (const waiter of waiters.splice(0)) waiter(); };
  socket.on('data', (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); wake(); });
  socket.on('error', (err: Error) => { failure = err; wake(); });
  socket.on('close', () => { failure = new Error('socket closed'); wake(); });
  return {
    async waitFor(predicate: (data: Buffer) => boolean, timeoutMs = 2000): Promise<Buffer> {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(buffer)) {
        if (failure) throw failure;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('等待数据超时');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => resolve(), remaining);
          waiters.push(() => { clearTimeout(timer); resolve(); });
        });
      }
      const out = buffer;
      buffer = Buffer.alloc(0);
      return out;
    },
  };
}

afterEach(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

describe('local-proxy 核心', () => {
  it('HTTP CONNECT 到 localhost 目标：先回 200，再原样转发双向字节', async () => {
    const echoPort = await startEcho();
    const service = new LocalProxyService({ httpPort: 0, socks5Port: 0, upstream: null, relay: null });
    cleanups.push(() => service.stop());
    await service.start();
    expect(service.listening).toBe(true);
    const client = net.connect({ host: '127.0.0.1', port: service.httpPort });
    cleanups.push(() => { client.destroy(); });
    await once(client, 'connect');
    const data = inbox(client);
    client.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
    const header = await data.waitFor((b) => b.includes('\r\n\r\n'));
    expect(header.toString('latin1')).toContain('HTTP/1.1 200 Connection Established');
    client.write('hello local proxy');
    const echo = await data.waitFor((b) => b.includes('hello local proxy'));
    expect(echo.toString()).toContain('hello local proxy');
  });

  it('没有配置 relay 时，非 localhost 目标的 CONNECT 返回 502 RELAY_NOT_CONFIGURED，并通知 onTunnelError', async () => {
    const errors: Array<{ code: string; host: string; port: number; protocol: string }> = [];
    const service = new LocalProxyService({ httpPort: 0, socks5Port: 0, upstream: null, relay: null, onTunnelError: (info) => errors.push(info) });
    cleanups.push(() => service.stop());
    await service.start();
    const client = net.connect({ host: '127.0.0.1', port: service.httpPort });
    cleanups.push(() => { client.destroy(); });
    await once(client, 'connect');
    client.write('CONNECT www.qq.com:443 HTTP/1.1\r\nHost: www.qq.com:443\r\n\r\n');
    const chunks: Buffer[] = [];
    client.on('data', (chunk: Buffer) => chunks.push(chunk));
    await new Promise<void>((resolve) => client.once('close', () => resolve()));
    const text = Buffer.concat(chunks).toString();
    expect(text).toContain('502 Bad Gateway');
    expect(text).toContain('RELAY_NOT_CONFIGURED');
    expect(errors[0]).toMatchObject({ code: 'RELAY_NOT_CONFIGURED', host: 'www.qq.com', port: 443, protocol: 'http' });
  });

  it('SOCKS5：握手、CONNECT 127.0.0.1 目标并转发字节', async () => {
    const echoPort = await startEcho();
    const service = new LocalProxyService({ httpPort: 0, socks5Port: 0, upstream: null, relay: null });
    cleanups.push(() => service.stop());
    await service.start();
    const client = net.connect({ host: '127.0.0.1', port: service.socks5Port });
    cleanups.push(() => { client.destroy(); });
    await once(client, 'connect');
    const data = inbox(client);
    client.write(Buffer.from([5, 1, 0]));
    const hello = await data.waitFor((b) => b.length >= 2);
    expect([...hello.subarray(0, 2)]).toEqual([5, 0]);
    const host = Buffer.from('127.0.0.1');
    const port = Buffer.alloc(2); port.writeUInt16BE(echoPort);
    client.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, port]));
    const reply = await data.waitFor((b) => b.length >= 10);
    expect(reply[0]).toBe(5);
    expect(reply[1]).toBe(0);
    client.write(Buffer.from('socks5 works'));
    const echoed = await data.waitFor((b) => b.includes('socks5 works'));
    expect(echoed.toString()).toContain('socks5 works');
  });

  it('parseAuthority / isDirectHost：端口、IPv6 与 localhost 直连判定', () => {
    expect(parseAuthority('www.qq.com:443')).toEqual({ host: 'www.qq.com', port: 443 });
    expect(parseAuthority('WWW.QQ.COM.')).toEqual({ host: 'www.qq.com', port: 443 });
    expect(parseAuthority('[::1]:8443')).toEqual({ host: '::1', port: 8443 });
    expect(parseAuthority('bad host:443')).toBeNull();
    expect(parseAuthority('host:0')).toBeNull();
    expect(isDirectHost('localhost')).toBe(true);
    expect(isDirectHost('127.12.0.1')).toBe(true);
    expect(isDirectHost('foo.local')).toBe(true);
    expect(isDirectHost('www.qq.com')).toBe(false);
    expect(isUpstreamDirectHost('www.codebuddy.ai')).toBe(true);
    expect(isUpstreamDirectHost('codebuddy.ai')).toBe(true);
    expect(isUpstreamDirectHost('www.codebuddy.ai.')).toBe(true);
    expect(isUpstreamDirectHost('evilcodebuddy.ai')).toBe(false);
    expect(isUpstreamDirectHost('codebuddy.ai.evil.com')).toBe(false);
    expect(isUpstreamDirectHost('www.workbuddy.ai')).toBe(false);
  });

  it('codebuddy.ai 绕过 relay，直接经上游代理 CONNECT（relay 的 PRIVATE_ADDRESS 绕行）', async () => {
    const echoPort = await startEcho();
    const targets: string[] = [];
    const fakeProxy = http.createServer();
    fakeProxy.on('connect', (req, client) => {
      targets.push(req.url ?? '');
      const upstream = net.connect({ host: '127.0.0.1', port: echoPort });
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.once('error', () => client.destroy());
    });
    const proxyPort = await listen(fakeProxy);
    cleanups.push(async () => { await new Promise<void>((resolve) => fakeProxy.close(() => resolve())); });
    const service = new LocalProxyService({
      httpPort: 0, socks5Port: 0,
      upstream: { host: '127.0.0.1', port: proxyPort },
      relay: { wsUrl: 'wss://relay.test/tunnel', token: '', colams: 'test-colams' },
    });
    cleanups.push(() => service.stop());
    await service.start();
    const client = net.connect({ host: '127.0.0.1', port: service.httpPort });
    cleanups.push(() => { client.destroy(); });
    await once(client, 'connect');
    const data = inbox(client);
    client.write('CONNECT www.codebuddy.ai:443 HTTP/1.1\r\nHost: www.codebuddy.ai:443\r\n\r\n');
    const header = await data.waitFor((b) => b.includes('\r\n\r\n'));
    expect(header.toString('latin1')).toContain('HTTP/1.1 200 Connection Established');
    expect(targets).toEqual(['www.codebuddy.ai:443']);
    client.write('hello codebuddy');
    const echoed = await data.waitFor((b) => b.includes('hello codebuddy'));
    expect(echoed.toString()).toContain('hello codebuddy');
  });

  it('parseUpstreamProxy / connectViaUpstream：带 Basic 认证的 CONNECT 可连通', async () => {
    const echoPort = await startEcho();
    const authHeaders: string[] = [];
    const fakeProxy = http.createServer();
    fakeProxy.on('connect', (req, client, head) => {
      authHeaders.push(String(req.headers['proxy-authorization'] ?? ''));
      const target = req.url ?? '';
      const i = target.lastIndexOf(':');
      const host = target.slice(0, i);
      const port = Number(target.slice(i + 1));
      const upstream = net.connect({ host, port });
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.once('error', () => client.destroy());
    });
    const proxyPort = await listen(fakeProxy);
    cleanups.push(async () => { await new Promise<void>((resolve) => fakeProxy.close(() => resolve())); });
    const parsed = parseUpstreamProxy(`http://user:p%40ss@127.0.0.1:${proxyPort}`);
    expect(parsed).toMatchObject({ host: '127.0.0.1', port: proxyPort });
    expect(parsed?.authorization).toBe('Basic ' + Buffer.from('user:p@ss').toString('base64'));
    const socket = await connectViaUpstream(parsed!, '127.0.0.1', echoPort, 1000);
    cleanups.push(() => { socket.destroy(); });
    socket.write('via upstream');
    const echoed = await once(socket, 'data');
    expect((echoed[0] as Buffer).toString()).toContain('via upstream');
    expect(authHeaders[0]).toBe(parsed!.authorization);
  });

  it('流量：经代理转发的字节按 App identity 记入 outbound/inbound', async () => {
    const echoPort = await startEcho();
    const dir = mkdtempSync(path.join(tmpdir(), 'lp-traffic-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const stats = new TrafficStats(path.join(dir, 'traffic.json'));
    const identity = { id: 'app:/Applications/Example.app', name: 'Example', pid: 123 };
    const service = new LocalProxyService({
      httpPort: 0, socks5Port: 0, upstream: null, relay: null,
      identifyClient: async () => identity,
      trafficObserver: (id, direction, bytes) => stats.record(id, direction, bytes),
    });
    cleanups.push(() => service.stop());
    await service.start();
    const client = net.connect({ host: '127.0.0.1', port: service.httpPort });
    cleanups.push(() => { client.destroy(); });
    await once(client, 'connect');
    const data = inbox(client);
    client.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
    await data.waitFor((b) => b.includes('\r\n\r\n'));
    client.write(Buffer.alloc(4096, 'x'));
    await data.waitFor((b) => b.length >= 4096);
    const snap = stats.snapshot();
    expect(snap.totals).toMatchObject({ outbound: 4096, inbound: 4096, total: 8192 });
    expect(snap.apps[0]).toMatchObject({ name: 'Example', outbound: 4096, inbound: 4096, total: 8192 });
  });

  it('readLocalProxyEnv：读 https_proxy 小写变量与 RELAY_* 配置', () => {
    const read = readLocalProxyEnv({
      https_proxy: 'http://u:p@127.0.0.1:3128',
      RELAY_WS_URL: 'wss://relay.test/tunnel',
      RELAY_TOKEN: 'tok',
      RELAY_COLAMS: 'test-colams',
    });
    expect(read.upstream?.host).toBe('127.0.0.1');
    expect(read.upstream?.port).toBe(3128);
    expect(read.relay).toEqual({ wsUrl: 'wss://relay.test/tunnel', token: 'tok', colams: 'test-colams' });
    const defaults = readLocalProxyEnv({ RELAY_WS_URL: 'wss://relay.test/tunnel', RELAY_TOKEN: 'tok' });
    expect(defaults.relay?.colams).toBe('colams');
  });

  it('readLocalProxyEnv：只设 RELAY_WS_URL（无 token）也视为已配置，token 为空串；未设 wsUrl 则为 null', () => {
    const read = readLocalProxyEnv({ RELAY_WS_URL: 'wss://relay.test/tunnel' });
    expect(read.relay).toEqual({ wsUrl: 'wss://relay.test/tunnel', token: '', colams: 'colams' });
    expect(readLocalProxyEnv({}).relay).toBeNull();
  });

  it('store：rename 失败时回退为直接写目标文件，不留残留 tmp', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lp-store-fallback-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = path.join(dir, 'config.json');

    // 第一次正常写
    saveConfig(cfgPath, { ...defaultConfig(), network: { relayWsUrl: 'wss://a.test/tunnel' } });
    expect(loadConfig(cfgPath).network.relayWsUrl).toBe('wss://a.test/tunnel');

    // 模拟 rename 失败：让目标路径变成一个目录（rename 到已存在目录会 EISDIR/EPERM）
    // 这里用更直接的方式：monkey-patch fs.renameSync 抛 EPERM
    const fs = require('node:fs');
    const originalRename = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); };
    try {
      saveConfig(cfgPath, { ...defaultConfig(), network: { relayWsUrl: 'wss://b.test/tunnel' } });
    } finally {
      fs.renameSync = originalRename;
    }
    // 回退后内容应已写入目标文件
    expect(loadConfig(cfgPath).network.relayWsUrl).toBe('wss://b.test/tunnel');
    // 不应残留 tmp
    const leftovers = require('node:fs').readdirSync(dir).filter((f: string) => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('store：token 保存后可回读；清除（置空）后字段被删除', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lp-store-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = path.join(dir, 'config.json');

    let config = { ...defaultConfig(), network: { relayWsUrl: 'wss://relay.test/tunnel', relayToken: 'PLAIN_V1' } };
    saveConfig(cfgPath, config);
    expect(loadConfig(cfgPath).network.relayToken).toBe('PLAIN_V1');

    // 只改 wsUrl，token 保留
    config = loadConfig(cfgPath);
    saveConfig(cfgPath, { ...config, network: { ...config.network, relayWsUrl: 'wss://new.test/tunnel' } });
    expect(loadConfig(cfgPath).network.relayToken).toBe('PLAIN_V1');

    // 清除 token（模拟用户清空输入框后保存）
    config = loadConfig(cfgPath);
    const cleared = { ...config, network: { ...config.network } };
    delete cleared.network.relayToken;
    saveConfig(cfgPath, cleared);
    expect(loadConfig(cfgPath).network.relayToken).toBeUndefined();
    expect(loadConfig(cfgPath).network.relayWsUrl).toBe('wss://new.test/tunnel');
  });

  it('store：旧加密字段仍被保留读取（迁移兼容）', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lp-store-migrate-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = path.join(dir, 'config.json');
    const config = { ...defaultConfig(), network: { relayWsUrl: 'wss://relay.test/tunnel', relayTokenEncrypted: 'ENC_V1' } };
    saveConfig(cfgPath, config);
    expect(loadConfig(cfgPath).network.relayTokenEncrypted).toBe('ENC_V1');
  });

  it('F2 回归：relay→client 背压下不暂停 WS，自动 pong 仍可被 relay 收到', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 32 * 1024 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });
    const wssPort = (wss.address() as net.AddressInfo).port;

    // 模拟不读取数据的本地 App，制造 relay→client 背压。
    let blockedApp: net.Socket | null = null;
    const appServer = net.createServer({ pauseOnConnect: true }, (socket) => {
      blockedApp = socket;
      socket.on('error', () => {});
    });
    const appPort = await listen(appServer);
    cleanups.push(async () => {
      blockedApp?.destroy();
      await new Promise<void>((resolve) => appServer.close(() => resolve()));
    });
    const appSide = net.connect({ host: '127.0.0.1', port: appPort });
    await once(appSide, 'connect');
    for (let i = 0; i < 50 && !blockedApp; i += 1) await delay(5);
    expect(blockedApp).not.toBeNull();

    const wsClient = new WebSocket(`ws://127.0.0.1:${wssPort}`);
    await once(wsClient, 'open');
    const wsRelaySide = [...wss.clients][0];

    const service = new LocalProxyService({ httpPort: 0, socks5Port: 0, upstream: null, relay: null });
    (service as unknown as { bridgeRelay: (...args: unknown[]) => void })
      .bridgeRelay(appSide, wsClient, [], Buffer.alloc(0), null);

    // 发送量足以触发 client.write 返回 false，但低于 WS_HIGH_WATER，不会触发 BACKPRESSURE 主动断开。
    const frame = Buffer.alloc(32 * 1024, 0x61);
    for (let i = 0; i < 20; i += 1) wsRelaySide.send(frame);
    await delay(150);

    const pong = once(wsRelaySide, 'pong') as Promise<unknown>;
    wsRelaySide.ping();
    await Promise.race([
      pong,
      delay(1000).then(() => { throw new Error('背压下未收到自动 pong'); }),
    ]);
    expect(wsClient.isPaused).toBe(false);
    wsClient.terminate();
  });
});
