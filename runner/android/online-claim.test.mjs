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
