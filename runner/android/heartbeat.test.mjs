import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { phoneLink } from './phone.mjs';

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
