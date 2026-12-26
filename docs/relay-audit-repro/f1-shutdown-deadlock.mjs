import * as net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
const RELAY='/Users/user/wsp/koyeb-proxy/relay';
const require=createRequire(RELAY+'/package.json');
const { NestFactory } = require('@nestjs/core');
const { WebSocket } = require('ws');
const { AppModule } = await import('file://'+RELAY+'/dist/app.module.js');
const { RelayService } = await import('file://'+RELAY+'/dist/relay.service.js');
const { createTunnelHub } = await import('file://'+RELAY+'/dist/tunnel-hub.js');
const { createLogger } = await import('file://'+RELAY+'/dist/logger.js');
const TOKEN='shutdown-token-0123456789abcdef0123456789';
const echo=net.createServer(s=>s.on('data',d=>s.write(d)));
await new Promise(r=>echo.listen(0,'127.0.0.1',r));
const echoPort=echo.address().port;
const config={port:0,token:TOKEN,colams:'colams',allowedHosts:['qq.com'],allowedPorts:new Set([443]),maxConns:20,logLevel:'info',docsEnabled:false};
const app=await NestFactory.create(AppModule.forRoot(config),{logger:false});
await app.listen(0,'127.0.0.1');
const port=app.getHttpServer().address().port;
const svc=app.get(RelayService);
const customHub=createTunnelHub({config,logger:createLogger('info'),lookup:async()=>[{address:'93.184.216.34',family:4}],connectTcp:async()=>net.connect({host:'127.0.0.1',port:echoPort})});
svc.hub=customHub;
const ws=new WebSocket(`ws://127.0.0.1:${port}/tunnel`,{headers:{'X-Relay-Colams':'colams',Authorization:`Bearer ${TOKEN}`}});
await once(ws,'open');
let got=null; ws.on('message',(d,b)=>{got={text:d.toString(),binary:b};});
ws.send(JSON.stringify({type:'connect',host:'www.qq.com',port:443}));
for(let i=0;i<50&&!got;i++) await delay(20);
console.log('connected message:',JSON.stringify(got));
// echo test
let echoGot=null; ws.on('message',(d,b)=>{if(b) echoGot=d.toString();});
ws.send(Buffer.from('ping-through-tunnel'));
await delay(50); console.log('echo:',echoGot);
console.log('active tunnels before close:',svc.activeTunnels);
let closedFlag=false; const closePromise=app.close().then(()=>{closedFlag=true; console.log('app.close resolved');});
const t=Date.now();
await delay(1500); console.log('after 1.5s app.close settled?',closedFlag,'activeTunnels',svc.activeTunnels);
if(!closedFlag){
  console.log('=> app.close is BLOCKED by live tunnel before onApplicationShutdown can run. Closing client WS manually to unblock...');
  ws.close();
  await Promise.race([closePromise, delay(5000)]);
  console.log('after ws.close, closedFlag',closedFlag,'elapsed',Date.now()-t);
}
await Promise.race([closePromise, delay(1000)]);
if(!closedFlag){ console.log('still blocked; calling hub.closeConnections() manually'); customHub.closeConnections(); await Promise.race([closePromise, delay(2000)]); console.log('final closedFlag',closedFlag); }
ws.terminate(); echo.close();
console.log('exit app');