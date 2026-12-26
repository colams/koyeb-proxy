import http from 'node:http';
import * as net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { Writable } from 'node:stream';
const require = createRequire('/Users/user/wsp/koyeb-proxy/relay/package.json');
const { WebSocket } = require('ws');
const { createTunnelHub } = await import('file:///Users/user/wsp/koyeb-proxy/relay/dist/tunnel-hub.js');
const { LIMITS } = await import('file:///Users/user/wsp/koyeb-proxy/relay/dist/config.js');
const { createLogger } = await import('file:///Users/user/wsp/koyeb-proxy/relay/dist/logger.js');

const TOKEN = 'bp-token-0123456789abcdef0123456789ab';
let logs = '';
const sink = new Writable({ write(chunk, enc, cb) { logs += chunk; cb(); } });
const logger = createLogger('debug', { stdout: sink, stderr: sink });

const serverSockets = [];
const clientSockets = [];
const targetServer = net.createServer({ pauseOnConnect: true }, (s) => { serverSockets.push(s); s.on('error', () => {}); });
await new Promise((res) => targetServer.listen(0, '127.0.0.1', res));
const targetPort = targetServer.address().port;
const config = { port: 0, token: TOKEN, colams: 'colams', allowedHosts: ['qq.com'], allowedPorts: new Set([443]), maxConns: 20, logLevel: 'debug', docsEnabled: false };
const hub = createTunnelHub({
  config, logger,
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  connectTcp: async () => { const s = net.connect({ host: '127.0.0.1', port: targetPort }); clientSockets.push(s); return s; },
  limits: { ...LIMITS, pingIntervalMs: 100, handshakeTimeoutMs: 2000, connectTimeoutMs: 2000 },
});
const server = http.createServer((req, res) => { res.statusCode = 404; res.end(); });
server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
await new Promise((res) => server.listen(0, '127.0.0.1', res));
const port = server.address().port;
const ws = new WebSocket(`ws://127.0.0.1:${port}/tunnel`, { headers: { 'X-Relay-Colams': 'colams', Authorization: `Bearer ${TOKEN}` } });
await once(ws, 'open');
let connected = false;
ws.on('message', (data, isBinary) => { if (!isBinary && String(data) === '{"type":"connected"}') connected = true; });
ws.send(JSON.stringify({ type: 'connect', host: 'www.qq.com', port: 443 }));
for (let i = 0; i < 100 && !connected; i++) await delay(10);
const hubWs = [...hub.tunnels][0];
let pings = 0; ws.on('ping', () => pings++);
let closed = false; let closeCode = null;
ws.on('close', (code) => { closed = true; closeCode = code; });

// 发送量足以让目标写缓冲满并触发 client→target 队列，但低于 clientQueueLimitBytes。
const buf = Buffer.alloc(32768, 0x61);
let sent = 0;
for (let i = 0; i < 20; i++) { ws.send(buf); sent++; }
await delay(600);
console.log('sent', sent, 'hubWs.isPaused', hubWs.isPaused, 'clientSocket.writableLength', clientSockets[0]?.writableLength, 'client received pings', pings, 'closed', closed, 'code', closeCode);
console.log('heartbeat events:', logs.split('\n').filter((l) => /heartbeat_timeout/.test(l)).join('\n') || '(none)');

// 恢复目标读取，验证队列冲刷后数据继续转发。
let received = 0;
serverSockets[0]?.on('data', (chunk) => { received += chunk.length; });
serverSockets[0]?.resume();
await delay(300);
console.log('after target drain: received bytes', received, 'closed', closed, 'code', closeCode);
ws.terminate();
for (const s of [...serverSockets, ...clientSockets]) s.destroy();
hub.closeConnections(); for (const w of hub.tunnels) w.terminate();
server.closeAllConnections?.();
await new Promise((res) => server.close(res));
await new Promise((res) => targetServer.close(res));
