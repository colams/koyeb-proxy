import { spawn } from 'node:child_process';
import * as net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
const require = createRequire('/Users/user/wsp/koyeb-proxy/relay/package.json');
const { WebSocket } = require('ws');
const RELAY='/Users/user/wsp/koyeb-proxy/relay';
const TOKEN='audit-token-0123456789abcdef0123456789abcdef';
const s=net.createServer(); await new Promise(r=>s.listen(0,'127.0.0.1',r)); const port=s.address().port; await new Promise(r=>s.close(r));
const child=spawn(process.execPath,['dist/main.js'],{cwd:RELAY,env:{...process.env,PORT:String(port),RELAY_TOKEN:TOKEN,RELAY_ALLOWED_HOSTS:'qq.com',LOG_LEVEL:'debug'},stdio:['ignore','pipe','pipe']});
let out='',err=''; child.stdout.on('data',d=>out+=d); child.stderr.on('data',d=>err+=d);
let t0=Date.now(); child.on('close',(c,sig)=>console.log('child close at',Date.now()-t0,'code',c,'sig',sig)); child.on('exit',(c,sig)=>console.log('child exit at',Date.now()-t0,'code',c,'sig',sig));
for(let i=0;i<100;i++){try{const r=await fetch(`http://127.0.0.1:${port}/healthz`); if(r.ok) break;}catch{} await delay(100);}
const ws=new WebSocket(`ws://127.0.0.1:${port}/tunnel`,{headers:{'X-Relay-Colams':'colams',Authorization:`Bearer ${TOKEN}`}});
await once(ws,'open'); console.log('ws open');
ws.on('close',(code,reason)=>console.log('ws close at',Date.now()-t0,'code',code,'reason',String(reason)));
ws.on('error',e=>console.log('ws err',e.message));
t0=Date.now();
console.log('sending SIGTERM'); child.kill('SIGTERM');
await delay(12000);
console.log('after 12s: child exitCode',child.exitCode,'signalCode',child.signalCode,'ws.readyState',ws.readyState);
console.log('OUT:\n'+out); console.log('ERR tail:\n'+err.slice(-1000));
try{ws.terminate();}catch{}
try{child.kill('SIGKILL');}catch{}