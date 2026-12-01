import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claim, localArc, phoneLink } from './phone.mjs';

// No wall-clock sleeps, real endpoints or replaying emulator. Exercise the production link handlers.
function clock() {
  let now=0, seq=0;
  const entries=new Map();
  const add=(fn,ms,repeat)=>{const id=++seq;entries.set(id,{fn,at:now+ms,repeat});return id;};
  return {setTimeout:(f,ms)=>add(f,ms,0),clearTimeout:id=>entries.delete(id),
    setInterval:(f,ms)=>add(f,ms,ms),clearInterval:id=>entries.delete(id),
    count:()=>entries.size, tick(ms){
      const end=now+ms;
      for(;;){const next=[...entries].sort((a,b)=>a[1].at-b[1].at)[0];
        if(!next || next[1].at>end)break;
        const [id,t]=next;now=t.at;if(t.repeat)t.at+=t.repeat;else entries.delete(id);t.fn();}
      now=end;
    }};
}
class Socket extends EventEmitter {
  readyState=1; frames=[]; terminated=0;
  send(raw){this.frames.push(raw==='ping'?raw:JSON.parse(raw));}
  terminate(){this.terminated++;this.readyState=2;} // close delivery deliberately delayed
  closeNow(){this.readyState=3;this.emit('close');}
  frame(m){this.emit('message',Buffer.from(JSON.stringify(m)),false);}
}
test('phone: pre-ready ping cannot extend handshake; ready ping and calls renew only this link',async()=>{
  const c=clock(), space='android:test', key=generateKeyPairSync('ed25519').privateKey;
  let count=0, ready=0;const held=Promise.withResolvers();
  const start=ws=>phoneLink(ws,{space,key,tools:[{name:'probe'}],arc:{call:async()=>++count===1?held.promise:{ok:true}},onReady:()=>ready++},c);
  const signed=ws=>{ws.frame({type:'challenge',space,nonce:'0'.repeat(64)});assert.equal(ws.frames.at(-1).type,'hello');ws.frame({type:'ready'});};
  const call=(ws,id)=>ws.frame({type:'call',name:'probe',id:id.repeat(32),arguments:{}});
  const pre=new Socket(), preDone=start(pre);c.tick(9000);pre.emit('ping');c.tick(1000);
  assert.equal(pre.terminated,1);assert.equal(c.count(),0);pre.closeNow();await preDone;
  const a=new Socket(),done=start(a);signed(a);c.tick(74000);a.emit('ping');c.tick(74000);assert.equal(a.terminated,0);
  call(a,'a');c.tick(74999);assert.equal(a.terminated,0);c.tick(1);assert.equal(a.terminated,1);
  call(a,'b');assert.equal(count,1);assert.equal(c.count(),0);a.closeNow();await done;
  const b=new Socket(),again=start(b);signed(b);held.resolve({old:true});await new Promise(setImmediate);
  assert.equal(ready,2);assert.equal(count,1);assert.equal(a.frames.length,1);assert.equal(b.frames.length,1);
  call(b,'c');await new Promise(setImmediate);assert.equal(count,2);assert.equal(b.frames.at(-1).id,'c'.repeat(32));
  b.closeNow();await again;c.tick(150000);assert.equal(b.terminated,0);assert.equal(c.count(),0);
});

test('phone: claim validates local relayOrigin before network call and tolerates +60s clock lag', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-claim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let fetches = 0;
  const origin = 'https://owner.example', relayOrigin = 'wss://relay.example';
  const qr = { v: 1, origin, claimUrl: origin + '/cua/join/android/claim', ticket: 't', expires: Date.now() + 620_000 };
  await assert.rejects(
    claim(qr, { dir, origin, relayOrigin: 'https://wrong-scheme.example', request: async () => { fetches++; throw Error('unexpected'); } }),
    /invalid_relay_origin/,
  );
  assert.equal(fetches, 0);
  await claim(qr, {
    dir, origin, relayOrigin,
    request: async () => Response.json({ space: 'android:lag-ok', relay: relayOrigin + '/relay/v1/connect' }),
  });
  await assert.rejects(
    claim(qr, { dir, origin, relayOrigin, request: async () => { fetches++; throw Error('unexpected'); } }),
    /already_enrolled/,
  );
  assert.equal(fetches, 0);
});

test('phone: localArc turns JSON-RPC error on tools/call into isError result without throwing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-arc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tok = join(dir, 'arc.key');
  writeFileSync(tok, 'local-arc-token\n', { mode: 0o600 });
  const srv = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const m = JSON.parse(raw);
    if (m.method === 'notifications/initialized') { res.writeHead(200); res.end(); return; }
    let payload;
    if (m.method === 'initialize') payload = { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } };
    else if (m.method === 'tools/list') payload = { jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'android_tap', inputSchema: { type: 'object' } }] } };
    else payload = { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'accessibility_busy' } };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  srv.listen(0, '127.0.0.1'); await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const arc = localArc(tok, srv.address().port);
  assert.equal((await arc.open()).length, 1);
  const res = await arc.call('android_tap', {});
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /accessibility_busy/);
});
