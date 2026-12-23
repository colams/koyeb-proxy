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
