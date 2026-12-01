import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import {envelope} from './online.fixture.mjs';
import { android, path, protocol, signed } from './native.mjs';

test('static review gates both discovery and dispatch on a signed loopback peer', {timeout:5000}, async t => {
  const review = JSON.parse(readFileSync(new URL('./review.json', import.meta.url)));
  const make = name => ({name:'android_'+name, inputSchema:{type:'object',properties:{},required:[]}});
  const allowed = {...make('press_back'), title:'本地化', description:'new copy',
    inputSchema:{...make('press_back').inputSchema,title:'Input'}, annotations:{title:'label'}};
  const tools = [allowed,
    {...make('press_home'),inputSchema:{type:'object',properties:{title:{type:'string'}},required:['title']}},
    {...make('press_recents'),outputSchema:{type:'string'}},
    {...make('dismiss_keyboard'),annotations:{readOnlyHint:true}},
    {...make('open_notifications'),execution:{taskSupport:'required'}}, make('unreviewed')];
  const dir=mkdtempSync(join(tmpdir(),'arc-review-')), http=createServer();
  const space='android:fixture', scope='1'.repeat(64);
  const backend=android({http,state:dir,space,review,relay:'fixture'});
  const kp=generateKeyPairSync('ed25519');
  assert.equal(backend.control({action:'claim',publicKey:kp.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('hex'),invitation:randomUUID()}).status,'ok');
  http.listen(0,'127.0.0.1'); await once(http,'listening');
  const ws=new WebSocket('ws://127.0.0.1:'+http.address().port+path,[protocol]);
  t.after(()=>{ws.terminate();backend.close();http.close();rmSync(dir,{recursive:true,force:true});});
  const msg=async()=>JSON.parse((await once(ws,'message'))[0]);
  const challenge=await msg(), ready=msg();
  ws.send(JSON.stringify({type:'hello',space,tools,sig:sign(null,signed(space,challenge.nonce),kp.privateKey).toString('base64')}));
  assert.equal((await ready).type,'ready');
  const dispatched=[];
  ws.on('message',buf=>{const m=JSON.parse(buf);dispatched.push(m.name);
    ws.send(JSON.stringify({type:'reply',id:m.id,result:{content:[]}}));});
  const caps=['screen','interaction','sensitive'];
  const call=(tool,chosen=caps)=>{const args={space,tool,arguments:{}};return backend.invoke(scope,'call_tool',args,envelope(scope,[space],chosen,'call_tool',args,{reviewed:true}));};
  await assert.rejects(call(allowed.name,[]),/android_denied/);
  assert.deepEqual((await backend.invoke(scope,'list_tools',{space},envelope(scope,[space],caps,'list_tools',{space}))).structuredContent.tools,[allowed]);
  for (const tool of tools.slice(1)) await assert.rejects(call(tool.name),/android_denied/);
  assert.deepEqual(dispatched,[]);
  await call(allowed.name); assert.deepEqual(dispatched,[allowed.name]);
  review[allowed.name].tier='sensitive'; // a risk upgrade cannot inherit the old routine gesture capability
  await assert.rejects(call(allowed.name),/android_denied/);
  assert.deepEqual(dispatched,[allowed.name]);
});
