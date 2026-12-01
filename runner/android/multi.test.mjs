// Two synthetic ARC responders; production phone, native routing and reverse JSON-RPC code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { android, digest, path } from './native.mjs';
import { registry } from './registry.mjs';
import { connect } from './phone.mjs';
import { serveReverse } from './legacy-reverse.fixture.mjs';
import { serveConnection } from '../src/cua-reverse-bridge.ts';
import { desktopFixture } from './desktop.fixture.mjs';
const method = {name:'android_probe', inputSchema:{type:'object', additionalProperties:false}};
const review = {[method.name]:{tier:'read',signature:digest(method)}};
const grant = () => ({version:randomUUID(),start:Date.now()-1,end:Date.now()+60000,uses:8});
const keypair = () => {
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  return {key:privateKey,publicKey:publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('hex')};
};
test('one reverse registration multiplexes two signed phone links without sharing grants, replies or pending work', {timeout:12000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'android-two-')), policyFile=join(dir,'policy.json'), http=createServer();
  const backend=android({http,state:dir,policyFile,review,maxDevices:2,relay:'fixture'});
  const transports=new Map();
  http.prependListener('upgrade',(q,s)=>transports.set(q.headers['x-joule-android-space'],s));
  http.listen(0,'127.0.0.1'); await once(http,'listening');
  const url='ws://127.0.0.1:'+http.address().port+path;
  const bridge=new WebSocketServer({host:'127.0.0.1',port:0}); await once(bridge,'listening');
  const accepted=once(bridge,'connection'), serviceSocket=new WebSocket('ws://127.0.0.1:'+bridge.address().port);
  const [worker]=await accepted; await once(serviceSocket,'open');
  const {socketPath,desktopHttp}=await desktopFixture(dir);
  const stopBridge=serveConnection(serviceSocket,socketPath,undefined,backend);
  t.after(async()=>{
    await stopBridge();desktopHttp.closeAllConnections();desktopHttp.close();
    for(const s of transports.values()) s.destroy();
    backend.close(); http.close(); worker.terminate(); serviceSocket.terminate(); bridge.close();
    rmSync(dir,{force:true,recursive:true});
  });
  const session=randomUUID(), pending=new Map();
  worker.on('message',buf=>{
    if(buf.toString()==='ping'){worker.send('pong');return;}const f=JSON.parse(buf); if(f.close)return;pending.get(f.message.id)?.(f.message); pending.delete(f.message.id);
  });
  function rpc(method,params={},sid=session) {
    const id=randomUUID(),future=new Promise(resolve=>pending.set(id,resolve));
    worker.send(JSON.stringify({session:sid,message:{jsonrpc:'2.0',id,method,params}})); return future;
  }
  const enroll=(publicKey,invitation=randomUUID())=>rpc('joule/android/pair',{action:'claim',invitation,publicKey});
  const a=keypair(),b=keypair(),ticket=randomUUID();
  a.space=(await enroll(a.publicKey,ticket)).result.space;
  assert.equal((await enroll(b.publicKey,ticket)).result.status,'used');
  assert.equal((await enroll(a.publicKey)).result.status,'used');
  b.space=(await enroll(b.publicKey)).result.space; assert.notEqual(a.space,b.space);
  assert.equal((await rpc('joule/android/pair',{action:'ready'})).result.status,'full');
  const A='a'.repeat(64),B='b'.repeat(64), policy={
    [A]:{[a.space]:{[method.name]:grant()}},[B]:{[b.space]:{[method.name]:grant()}}
  };
  const save=()=>writeFileSync(policyFile,JSON.stringify(policy)); save();
  const counts=[0,0],hooks=[];
  function dial(k,index,space=k.space) {
    const ready=Promise.withResolvers();
    const done=connect({url,space,key:k.key,onReady:ready.resolve,arc:{
      open:async()=>[method],call:async()=>{counts[index]++;await hooks[index]?.();return {content:[{type:'text',text:index?'B-only':'A-only'}]};}
    }});
    return {done,ready:ready.promise};
  }
  // B cannot sign into A, even when A is offline. Knowing the selector is insufficient.
  await dial(b,1,a.space).done;
  let left=dial(a,0); const right=dial(b,1); await Promise.all([left.ready,right.ready]);
  // Same single physical registration; independent child MCP sessions like ThreadMcp's bounded device lanes.
  const request=async(scope,name,args={})=>{
    const sid=randomUUID();
    try {
      const initialized=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}},sid);
      assert.equal(initialized.result.serverInfo.name,'cua-spaces');
      worker.send(JSON.stringify({session:sid,message:{jsonrpc:'2.0',method:'notifications/initialized'}}));
      return await rpc('tools/call',{name,arguments:name==='list_spaces'?{}:{...args,service:'driver'},_meta:{'joule/caller':{scope}}},sid);
    } finally {worker.send(JSON.stringify({session:sid,close:true}));}
  };
  const call=(scope,space)=>request(scope,'call_tool',{space,tool:method.name,arguments:{}});
  const cards=async scope=>JSON.parse((await request(scope,'list_spaces')).result.content[0].text).filter(c=>c.os==='android').map(c=>c.id);
  assert.deepEqual(await cards(A),[a.space]);assert.deepEqual(await cards(B),[b.space]);
  for(const target of [b.space,'android:nonexistent'])assert.deepEqual(JSON.parse((await request(A,'list_tools',{space:target})).result.content[0].text).tools,[]);
  assert.ok((await call(A,b.space)).error); assert.ok((await call(B,a.space)).error); assert.deepEqual(counts,[0,0]);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  hooks[0]=async()=>{entered.resolve();await release.promise;};
  const old=call(A,a.space); await entered.promise;
  assert.ok((await call(A,a.space)).error); // one native dispatch per device, no queue
  assert.equal((await call(B,b.space)).result.content[0].text,'B-only'); // same reverse session while A is held
  const bVersion=policy[B][b.space][method.name].version;
  delete policy[A][a.space][method.name];save();
  assert.deepEqual(await cards(A),[]);assert.deepEqual(await cards(B),[b.space]);
  policy[A][a.space][method.name]=grant();save();release.resolve();
  assert.ok((await old).error); assert.deepEqual(counts,[1,1]); hooks[0]=undefined;
  assert.equal((await call(A,a.space)).result.content[0].text,'A-only');
  const held=Promise.withResolvers(),resume=Promise.withResolvers(); hooks[0]=async()=>{held.resolve();await resume.promise;};
  const lost=call(A,a.space);await held.promise;transports.get(a.space).destroy();await left.done;
  assert.ok((await lost).error);resume.resolve();hooks[0]=undefined;
  assert.equal((await call(B,b.space)).result.content[0].text,'B-only');
  left=dial(a,0);await left.ready;
  assert.equal((await call(A,a.space)).result.content[0].text,'A-only');
  assert.equal((await call(B,b.space)).result.content[0].text,'B-only');
  assert.deepEqual(counts,[4,3]);assert.equal(policy[B][b.space][method.name].version,bVersion);
  assert.equal(readdirSync(join(dir,'used')).length,7);
});
test('single-device configuration migrates its exact binding, invitation and spent version without widening access', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'android-import-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const legacy='android:old-phone',a=keypair(),b=keypair(),scope='a'.repeat(64),invite=randomUUID(),g={...grant(),uses:1};
  const file=join(dir,'binding.json'),used=join(dir,'used'),policyFile=join(dir,'policy.json');
  const raw=JSON.stringify({publicKey:a.publicKey,invitation:invite});
  writeFileSync(file,raw);mkdirSync(used);const marker=digest([scope,legacy,method.name,g.version,0]);mkdirSync(join(used,marker));
  const policy=JSON.stringify({[scope]:{[legacy]:{[method.name]:g}}});writeFileSync(policyFile,policy);
  assert.throws(()=>registry(dir,undefined,2));assert.equal(readFileSync(file,'utf8'),raw);
  const http=createServer(), backend=android({http,state:dir,space:legacy,maxDevices:2,policyFile,review,relay:'test'});
  t.after(()=>{backend.close();http.close();});
  assert.equal(backend.control({action:'claim',publicKey:b.publicKey,invitation:invite}).status,'used');
  const second=backend.control({action:'claim',publicKey:b.publicKey,invitation:randomUUID()});assert.equal(second.status,'ok');
  const persisted=registry(dir,legacy,2);assert.deepEqual(persisted.get(legacy),{space:legacy,publicKey:a.publicKey,invitation:invite});
  assert.equal(persisted.get(second.space).publicKey,b.publicKey);assert.throws(()=>registry(dir,'android:renamed',2));
  assert.throws(()=>registry(dir,legacy,1));assert.equal(readFileSync(policyFile,'utf8'),policy);
  http.listen(0,'127.0.0.1');await once(http,'listening');
  const ready=Promise.withResolvers(), dispatched=[];
  const ws=new WebSocket('ws://127.0.0.1:'+http.address().port+path,'joule-android-v1'); // pre-migration connector, no selector
  t.after(()=>ws.terminate());
  ws.on('message',async buf=>{const m=JSON.parse(buf);if(m.type==='challenge'){
    assert.equal(m.space,legacy);
    const {sign}=await import('node:crypto');const sig=sign(null,Buffer.from(['JOULE-ANDROID/1',legacy,m.nonce].join('\n')),a.key).toString('base64');
    ws.send(JSON.stringify({type:'hello',space:legacy,tools:[method],sig}));
  }else if(m.type==='ready')ready.resolve();else dispatched.push(m);});
  await ready.promise;
  await assert.rejects(backend.invoke(scope,'call_tool',{space:legacy,tool:method.name,arguments:{}}));
  assert.deepEqual(dispatched,[]);assert.deepEqual(readdirSync(used),[marker]);
  assert.deepEqual((await backend.invoke(scope,'list_tools',{space:second.space})).structuredContent.tools,[]);
});

test('reverse cancellation affects one request, keeps other devices and slots intact',async t=>{
  const { EventEmitter }=await import('node:events'), socket=new EventEmitter(), frames=[];
  socket.readyState=1;socket.send=raw=>frames.push(JSON.parse(raw).message);
  socket.terminate=()=>assert.fail('unexpected close');
  const a=Promise.withResolvers(),b=Promise.withResolvers(),active=[];
  serveReverse(socket,{invoke:async(_scope,_name,args)=>{active.push(args.device);return (args.device==='a'?a:b).promise;}});
  t.after(()=>socket.emit('close'));
  const session=randomUUID(),emit=m=>socket.emit('message',Buffer.from(JSON.stringify({session,message:{jsonrpc:'2.0',...m}})),false);
  emit({id:0,method:'initialize',params:{}});emit({method:'notifications/initialized'});
  for(const [id,device] of [[1,'a'],[2,'b']])emit({id,method:'tools/call',params:{name:'call_tool',arguments:{device}}});
  emit({method:'notifications/cancelled',params:{requestId:1}});
  assert.deepEqual(active,['a','b']);b.resolve({content:[]});a.resolve({content:[]});
  await new Promise(resolve=>setImmediate(resolve));emit({id:3,method:'ping'});
  assert.deepEqual(frames.map(f=>f.id),[0,2,3]);assert.deepEqual(frames[2].result,{});
});
