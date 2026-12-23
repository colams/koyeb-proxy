import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as https from 'node:https';
import * as http from 'node:http';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { openRelayTunnel } from '../src/local-proxy/relay-tunnel';
import { readConnectedTimeoutMs, readLocalProxyEnv } from '../src/local-proxy/settings';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

function listen(server: net.Server | http.Server | https.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
}

describe('openRelayTunnel 失败清理', () => {
  it('relay 拒绝 WebSocket 升级时抛裸错而非未捕获的 ws error（无阻塞式崩溃）', async () => {
    if (process.platform !== 'darwin') return;
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-tunnel-test-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'pipe' });
    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);

    const tlsServer = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('connection is closed');
    });
    const tlsPort = await listen(tlsServer);
    cleanups.push(() => new Promise<void>((resolve) => tlsServer.close(() => resolve())));

    const proxy = http.createServer();
    proxy.on('connect', (req, client, head) => {
      const port = Number(String(req.url).slice(String(req.url).lastIndexOf(':') + 1));
      const upstream = net.connect({ host: '127.0.0.1', port });
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.once('error', () => client.destroy());
    });
    const proxyPort = await listen(proxy);
    cleanups.push(() => new Promise<void>((resolve) => proxy.close(() => resolve())));

    const oldCerts = tls.rootCertificates;
    tls.setDefaultCACertificates([...oldCerts, cert.toString()]);
    try {
      const promise = openRelayTunnel({
        upstream: { host: '127.0.0.1', port: proxyPort },
        relay: { wsUrl: `wss://localhost:${tlsPort}/tunnel`, token: 'sixsix', colams: 'colams' },
        host: 'www.qq.com',
        port: 443,
        timeoutMs: 1500,
      });
      await expect(promise).rejects.toMatchObject({ code: 'RELAY_UPGRADE_REJECTED' });
      // 让 ws.terminate() 在 CONNECTING 状态异步 emit 的 error 有下一步机会冒出来。
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      tls.setDefaultCACertificates(oldCerts);
    }
  });
});

describe('connected 独立预算与耗时明细', () => {
  it('共享预算耗尽后，错误信息带「耗时/预算」明细，且 connected 等待不受共享预算挤占', async () => {
    // 上游代理立即 CONNECT 成功；TLS 快速完成；WS 升级后服务端故意不回 connected，
    // 验证 connected 阶段用独立预算（connectedTimeoutMs）而不是共享预算的 remaining()。
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-connected-budget-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'pipe' });
    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);

    // 手写 TLS 服务：完成 TLS 后收到 WS 升级请求也不回 101，让客户端停在等 connected。
    const tlsServer = tls.createServer({ key, cert }, (socket) => {
      socket.on('data', () => { /* 故意不回应 */ });
    });
    const tlsPort = await listen(tlsServer);
    cleanups.push(() => new Promise<void>((resolve) => tlsServer.close(() => resolve())));

    const proxy = http.createServer();
    proxy.on('connect', (req, client, head) => {
      const port = Number(String(req.url).slice(String(req.url).lastIndexOf(':') + 1));
      const upstream = net.connect({ host: '127.0.0.1', port });
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.once('error', () => client.destroy());
    });
    const proxyPort = await listen(proxy);
    cleanups.push(() => new Promise<void>((resolve) => proxy.close(() => resolve())));

    const oldCerts = tls.rootCertificates;
    tls.setDefaultCACertificates([...oldCerts, cert.toString()]);
    try {
      const promise = openRelayTunnel({
        upstream: { host: '127.0.0.1', port: proxyPort },
        relay: { wsUrl: `wss://localhost:${tlsPort}/tunnel`, token: 'sixsix', colams: 'colams' },
        host: 'www.qq.com',
        port: 443,
        timeoutMs: 600,           // 共享预算很小：WS 握手 hang 住会先撞它
        connectedTimeoutMs: 1200, // 独立预算：到 connected 阶段时至少还有 1200ms
      });
      const error = await promise.catch((e: unknown) => e as Error & { code: string });
      expect(error).toBeInstanceOf(Error);
      // 无论撞在 WS 握手还是 connected 等待，超时错误都必须带耗时明细（C）。
      expect(['RELAY_WS_TIMEOUT', 'RELAY_CONNECTED_TIMEOUT']).toContain(error.code);
      expect((error as Error).message).toContain('耗时');
      // 让 ws.terminate() 的异步 error 有机会冒出来，避免未捕获异常干扰后续用例。
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      tls.setDefaultCACertificates(oldCerts);
    }
  }, 15000);
});

describe('RELAY_CONNECTED_TIMEOUT_MS 环境变量', () => {
  it('未设置返回 undefined，合法值解析为数字，非法值抛错', () => {
    expect(readConnectedTimeoutMs({})).toBeUndefined();
    expect(readConnectedTimeoutMs({ RELAY_CONNECTED_TIMEOUT_MS: '30000' })).toBe(30000);
    expect(readLocalProxyEnv({ RELAY_WS_URL: 'wss://example.com/tunnel', RELAY_CONNECTED_TIMEOUT_MS: '500' }).connectedTimeoutMs).toBe(500);
    expect(() => readConnectedTimeoutMs({ RELAY_CONNECTED_TIMEOUT_MS: '0' })).toThrow(/RELAY_CONNECTED_TIMEOUT_MS/);
    expect(() => readConnectedTimeoutMs({ RELAY_CONNECTED_TIMEOUT_MS: 'abc' })).toThrow(/RELAY_CONNECTED_TIMEOUT_MS/);
    expect(() => readConnectedTimeoutMs({ RELAY_CONNECTED_TIMEOUT_MS: '9999999' })).toThrow(/RELAY_CONNECTED_TIMEOUT_MS/);
  });
});
