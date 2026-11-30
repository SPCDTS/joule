import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('offline policy commit preserves unrelated grants and mode; invalid mutation leaves original untouched',t=>{
  const d=mkdtempSync(join(tmpdir(),'policy-test-'));t.after(()=>rmSync(d,{recursive:true,force:true}));
  const scope='1'.repeat(64), other='2'.repeat(64),space='android:fixture', name='android_probe';
  const f=join(d,'policy.json'), review=join(d,'review.json'), unrelated={fixture:true};
  writeFileSync(f,JSON.stringify({[other]:unrelated}),{mode:0o640});writeFileSync(review,JSON.stringify({[name]:{tier:'interaction'}}));
  const cli=fileURLToPath(new URL('../../deploy/android/policy.mjs',import.meta.url));
  const run=(mode,input,...args)=>spawnSync(process.execPath,[cli,mode,f,scope,space,name,...args],{input,encoding:'utf8',env:{ANDROID_REVIEW:review}}).status;
  assert.equal(run('grant','{}','30','1'),0);
  const granted=readFileSync(f,'utf8'), row=JSON.parse(granted)[scope][space][name];
  assert.ok(row.version);assert.equal(row.uses,1);assert.equal(statSync(f).mode&0o777,0o640);
  assert.equal(run('grant','{}','30','2'),1);assert.equal(readFileSync(f,'utf8'),granted);
  assert.equal(run('revoke',''),0);const p=JSON.parse(readFileSync(f));assert.deepEqual(p[other],unrelated);assert.equal(p[scope][space][name],undefined);
  assert.deepEqual(readdirSync(d).sort(),['policy.json','review.json']);
});
