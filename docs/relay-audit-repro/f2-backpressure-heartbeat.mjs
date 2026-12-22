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
const config = { port: 0, token: TOKEN, allowedHosts: ['qq.com'], allowedPorts: new Set([443]), maxConns: 20, logLevel: 'debug', docsEnabled: false };
const hub = createTunnelHub({
  config, logger,
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  connectTcp: async () => { const s = net.connect({ host: '127.0.0.1', port: targetPort }); clientSockets.push(s); return s; },
  limits: { ...LIMITS, pingIntervalMs: 100, handshakeTimeoutMs: 2000, connectTimeoutMs: 2000 },
});
const server = http.createServer((req,res)=>{ res.statusCode=404; res.end(); });
server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
await new Promise((res) => server.listen(0, '127.0.0.1', res));
const port = server.address().port;
const ws = new WebSocket(`ws://127.0.0.1:${port}/tunnel`, { headers: { Authorization: `Bearer ${TOKEN}` } });
await once(ws, 'open');
let connected = false;
ws.on('message', (data, isBinary) => { if (!isBinary && String(data) === '{"type":"connected"}') connected = true; });
ws.send(JSON.stringify({ type: 'connect', host: 'www.qq.com', port: 443 }));
for (let i=0;i<100 && !connected;i++) await delay(10);
const hubWs = [...hub.tunnels][0];
let pings = 0; ws.on('ping', () => pings++);
let closed = false; let closeCode = null;
ws.on('close', (code) => { closed = true; closeCode = code; });
const buf = Buffer.alloc(32768, 0x61);
let sent = 0;
while (!hubWs.isPaused && sent < 1200) { for (let i=0;i<8 && !hubWs.isPaused;i++) { ws.send(buf); sent++; } await delay(1); }
console.log('paused after sent', sent, 'clientSocket.writableLength', clientSockets[0]?.writableLength, 'client ws bufferedAmount', ws.bufferedAmount);
while (sent < 600 && !closed) { ws.send(buf); sent++; if (sent % 50 === 0) await delay(1); }
console.log('after topup: sent', sent, 'closed', closed, 'hub.isPaused', hubWs.isPaused, 'bufLen', ws.bufferedAmount);
const t0 = Date.now();
for (let i=0;i<100 && !closed;i++) await delay(50);
console.log('closed?', closed, 'code', closeCode, 'after ms', Date.now()-t0, 'client received pings', pings);
console.log('logs containing heartbeat:', logs.split('\n').filter(l => /heartbeat|tunnel_closed|tunnel_error/.test(l)).join('\n'));
if (!closed) ws.terminate();
for (const s of [...serverSockets, ...clientSockets]) s.destroy();
hub.closeConnections(); for (const w of hub.tunnels) w.terminate();
server.closeAllConnections?.();
await new Promise((res)=>server.close(res));
await new Promise((res)=>targetServer.close(res));