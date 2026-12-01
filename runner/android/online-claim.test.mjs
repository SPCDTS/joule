import {spawn,spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {issueAndroidClaim} from './online.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {consume} from './online-claim.mjs';
test('online one-shot persists, enforces expiry and suppresses old claims after clock rollback',t=>{
 const dir=mkdtempSync(join(tmpdir(),'rc2-claim-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const p={claim:'a'.repeat(64),expires:120_050};
 consume(dir,p,120_000);assert.throws(()=>consume(dir,p,120_001));assert.throws(()=>consume(dir,p,120_050));
 assert.throws(()=>consume(dir,{...p,expires:200_000},120_001));assert.throws(()=>consume(dir,{...p,claim:'../other'},120_001));
 consume(dir,{claim:'b'.repeat(64),expires:240_001},240_000);
 assert.deepEqual(readdirSync(join(dir,'online-claims')),['4']);assert.throws(()=>consume(dir,p,120_001));
});

test('production issuance to durable consumption: 80ms transit, signed clock offsets, strict boundaries and replay',t=>{
 const dir=mkdtempSync(join(tmpdir(),'rc2-clock-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const worker=6_000_000,network=80;let seq=0;
 const issue=()=>issueAndroidClaim((++seq).toString(16).padStart(64,'0'),worker);
 const deliver=(permit,offset)=>consume(dir,permit,worker+network+offset);
 // At exactly 60 s of remaining local validity the cap is inclusive; 1 ms beyond must fail.
 const edge=issue();assert.equal(edge.expires,worker+55_000);
 assert.throws(()=>deliver(edge,-5_081),/android_denied/);deliver(edge,-5_080);
 for(const offset of [-5_000,-1_000,-500,0,500,1_000,5_000]){
   const p=issue();deliver(p,offset);assert.throws(()=>deliver(p,offset),{code:'EEXIST'});
 }
 const expiry=issue();consume(dir,expiry,expiry.expires-1);
 assert.throws(()=>consume(dir,issue(),expiry.expires),/android_denied/);
 assert.throws(()=>consume(dir,issue(),expiry.expires+1),/android_denied/);
 // Move the durable clock floor ahead, including cleanup, then try a fresh, previously
 // unused claim at a rolled-back local time: positive construction must not bypass the guard.
 const future=worker+120_000;consume(dir,issueAndroidClaim('f'.repeat(64),future),future);
 assert.throws(()=>consume(dir,issue(),worker+network),/android_denied/);
});

test('expired unused claim cannot return on same-minute rollback or restart; old floor migrates conservatively',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'rc2-restart-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const base=6_000_000, unused=issueAndroidClaim('a'.repeat(64),base), fresh=issueAndroidClaim('b'.repeat(64),base+55_000);
 const script="import {consume} from "+JSON.stringify(new URL('./online-claim.mjs',import.meta.url).href)+";try{consume(process.argv[1],JSON.parse(process.argv[2]),Number(process.argv[3]));}catch(e){console.error(e.message);process.exitCode=2;}";
 const args=(p,now)=>['--input-type=module','-e',script,dir,JSON.stringify(p),String(now)];
 const run=(p,now)=>spawnSync(process.execPath,args(p,now),{encoding:'utf8',timeout:4000});
 writeFileSync(join(dir,'online-clock'),String(Math.floor(base/60000)-1));
 assert.equal(run(unused,base-500).status,2);
 assert.equal(readFileSync(join(dir,'online-clock'),'utf8'),'ms-v2:'+String(base-1));
 // First observe expiry (no successful operation at that time), then go back by 1001 ms.
 assert.equal(run(unused,unused.expires+1).status,2);
 assert.equal(readFileSync(join(dir,'online-clock'),'utf8'),'ms-v2:'+String(unused.expires+1));
 assert.equal(run(unused,unused.expires-1000).status,2);
 assert.equal(run(fresh,unused.expires-1000).status,2);
 const now=unused.expires+2;
 const launch=()=>new Promise((ok,no)=>{const proc=spawn(process.execPath,args(fresh,now),{stdio:'ignore',timeout:4000});proc.once('error',no);proc.once('exit',ok);});
 assert.deepEqual((await Promise.all([launch(),launch()])).sort(),[0,2]);
 assert.equal(run(fresh,now+1).status,2);
});
