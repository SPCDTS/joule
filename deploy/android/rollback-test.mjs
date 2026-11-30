// Isolated TLS/Caddy exercise. Use CUA_RELAY_BIN for the real relay; otherwise use the legacy WebSocket fixture.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { android, signed, digest, path, protocol } from '../../runner/android/native.mjs';
const { WebSocket, WebSocketServer } = createRequire(new URL('../../runner/package.json', import.meta.url))('ws');
const dir = mkdtempSync(join(tmpdir(), 'android-rollback-')), servers = [], clients = [];
const listen = async () => { const s = createServer(); servers.push(s); s.listen(0,'127.0.0.1'); await once(s,'listening'); return s; };
const port = s => s.address().port;
const freePort = async () => { const s = await listen(), n = port(s); await new Promise(ok => s.close(ok)); return n; };
const urls = new URL('./', import.meta.url);
const tool = { name:'android_test',inputSchema:{ type:'object' } }, scope = '1'.repeat(64), space = 'android:fixture';
let svc, caddy, realRelay;
try {
  const desktop = await listen(), legacy = new WebSocketServer({ noServer:true }), phone = await listen();
  const admin = await freePort(), entry = await freePort(), ca = join(dir,'ca.pem'), key = join(dir,'key.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',ca],{stdio:'ignore'});
  const auth = randomUUID(), adminAuth = randomUUID(), desktopPort=port(desktop);
  if(process.env.CUA_RELAY_BIN) {
    await new Promise(ok=>desktop.close(ok));
    const token=join(dir,'desktop-token'); writeFileSync(token,auth+'\n',{mode:0o600});
    realRelay=spawn(process.env.CUA_RELAY_BIN,['--listen','127.0.0.1:'+desktopPort,'--token-file',token,'--max-machines-per-token','1'],
      {cwd:dir,env:{HOME:dir,CUA_RELAY_ADMIN_TOKEN:adminAuth},stdio:'ignore'});
  }
  desktop.on('upgrade',(q,s,h) => {
    if(q.headers.authorization !== 'Bearer '+auth || q.headers['x-cua-machine-id'] !== 'desktop-fixture' || q.url !== path) return s.destroy();
    legacy.handleUpgrade(q,s,h,ws => ws.on('message', buf => ws.send(buf.toString())));
  });
  const p = join(dir,'policy.json'), start = Date.now();
  writeFileSync(p,JSON.stringify({[scope]:{[space]:{[tool.name]:{version:randomUUID(),start,end:start+120000,uses:1,args:digest({})}}}}));
  const options = { state:dir,space,policyFile:p,review:{[tool.name]:{tier:'interaction',signature:digest(tool)}},relay:'fixture' };
  svc = android({...options,http:phone});
  const kp = generateKeyPairSync('ed25519');
  const claim = {action:'claim',publicKey:kp.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('hex'),invitation:randomUUID()};
  assert.equal(svc.control(claim).status,'ok');
  const matcher = readFileSync(new URL('Caddyfile.inc',urls),'utf8').replace('127.0.0.1:18876','127.0.0.1:'+port(phone));
  const joinSnippet = readFileSync(new URL('../cua/Caddyfile',urls),'utf8').split('(join) {')[1].split('\n}\n')[0];
  const config = join(dir,'Caddyfile'), bin = process.env.CADDY_BIN || 'caddy';
  function writeConfig(enabled) {
    writeFileSync(config,['{','admin 127.0.0.1:'+admin,'auto_https off','grace_period 1s','}','(join) {'+joinSnippet,'}','https://127.0.0.1:'+entry+' {','bind 127.0.0.1','tls '+ca+' '+key,enabled?matcher:'','import join desktop-fixture '+desktopPort,'handle {','respond 404','}','}'].join('\n'));
  }
  writeConfig(true);
  caddy = spawn(bin,['run','--config',config,'--adapter','caddyfile'],{stdio:['ignore','ignore','pipe'],env:{...process.env,XDG_CONFIG_HOME:dir,XDG_DATA_HOME:dir}});
  let logs=""; caddy.stderr.on("data",b=>{logs=(logs+b).slice(-4096);});
  const deadline = Date.now()+5000;
  while(true) {try { const sock=connect(admin,'127.0.0.1'); await once(sock,'connect'); sock.destroy(); break; } catch {}
    if(Date.now()>deadline || caddy.exitCode!==null) throw Error('isolated Caddy failed: '+logs); await new Promise(ok=>setTimeout(ok,50));}
  const dial = (androidPeer=false, version='fixture') => {
    const ws = new WebSocket('wss://127.0.0.1:'+entry+path,androidPeer?[protocol]:[],{ca:readFileSync(ca),headers:androidPeer?{}:{Authorization:'Bearer '+auth,'X-Cua-Machine-Id':'desktop-fixture','X-Cua-Env-Driver-Version':version},handshakeTimeout:2000});
    clients.push(ws); return ws;
  };
  async function desktopProbe() {
    const version=randomUUID(), ws = dial(false,version); await once(ws,'open');
    if(realRelay) {
      const until = Date.now()+3000;
      for(;;) {
        const response=await fetch('http://127.0.0.1:'+desktopPort+'/relay/v1/machines',{signal:AbortSignal.timeout(1500),headers:{authorization:'Bearer '+adminAuth}});
        if(response.ok && (await response.json()).some(row=>row.id==='desktop-fixture' && row.version===version)) { console.log('Confirmed unique desktop registration'); break; }
        if(Date.now()>until) throw Error('legacy registration not visible');
        await new Promise(ok=>setTimeout(ok,20));
      }
    } else {
      const answer = once(ws,'message',{signal:AbortSignal.timeout(2500)}), value=randomUUID(); ws.send(value);
      assert.equal((await answer)[0].toString(),value);
    }
    if(ws.readyState!==WebSocket.CLOSED) { const end=once(ws,'close',{signal:AbortSignal.timeout(1500)}); if(realRelay) ws.terminate(); else ws.close(); await end; }
  }
  async function androidProbe() {
    const ws = dial(true); const msg = async () => JSON.parse((await once(ws,'message',{signal:AbortSignal.timeout(2500)}))[0]);
    const challenge=await msg(), ready=msg(); ws.send(JSON.stringify({type:'hello',space,tools:[tool],sig:sign(null,signed(space,challenge.nonce),kp.privateKey).toString('base64')}));
    assert.equal((await ready).type,'ready');
    ws.on('message', buf=>{const {id}=JSON.parse(buf); ws.send(JSON.stringify({id,type:'reply',result:{content:[]}}));});
  }
  await desktopProbe(); await androidProbe(); console.log('Android signed handshake confirmed');
  const args = {space,tool:tool.name,arguments:{}};
  await svc.invoke(scope,'call_tool',args);
  const disk = () => [readFileSync(join(dir,'binding.json'),'utf8'), readdirSync(join(dir,'used')).sort()];
  const before = disk(); assert.equal(before[1].length,1);
  execFileSync(process.execPath,[new URL('policy.mjs',urls).pathname,'revoke',p,scope,space,tool.name]);
  svc.close(); await new Promise(ok=>phone.close(ok)); writeConfig(false); console.log('Android stopped before matcher removal');
  await promisify(execFile)(bin,['reload','--address','127.0.0.1:'+admin,'--config',config,'--adapter','caddyfile'],{timeout:5000});
  await desktopProbe();
  await assert.rejects(once(dial(true),'open'),/404/);
  assert.deepEqual(disk(),before);
  // Start an isolated backend against the retained state, without restoring grants or exposing its route.
  svc=android({...options,http:await listen()});
  assert.equal(svc.control(claim).status,'used'); assert.deepEqual(disk(),before);
  assert.deepEqual((await svc.invoke(scope,'list_devices',{})).structuredContent.devices,[]);
  assert.equal(JSON.parse(readFileSync(p))[scope][space][tool.name],undefined);
  console.log('PASS: Android-only rollback; binding and spent use retained; desktop WSS reconnected via '+(realRelay?'actual cua-relay registration':'echo fixture'));
} finally {
  for(const ws of clients) ws.terminate(); svc?.close(); caddy?.kill(); realRelay?.kill('SIGKILL');
  for(const s of servers) if(s.listening) s.close();
  rmSync(dir,{recursive:true,force:true});
}
