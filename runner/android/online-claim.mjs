import {MAX_CLAIM_FUTURE_MS} from './online.mjs';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,mkdirSync,readdirSync,rmSync,openSync,closeSync,fsyncSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
const syncDir=p=>{const fd=openSync(p,'r');try{fsyncSync(fd);}finally{closeSync(fd);}};
const denied=()=>{throw Error('android_denied');};
const minute=60_000;

function readFloor(file) {
  let raw;
  try{raw=readFileSync(file,'utf8');}catch(e){if(e.code==='ENOENT')return {last:-1,legacy:false};throw e;}
  const legacy=/^\d{1,15}$/.test(raw);
  if(!legacy && !/^ms-v2:\d{1,16}$/.test(raw))denied();
  // v1 lost the position within the minute. Round UP, not down. A former binary
  // rejects the nonnumeric v2 value rather than forgetting its newer floor.
  const last=legacy ? (Number(raw)+1)*minute-1 : Number(raw.slice(6));
  if(!Number.isSafeInteger(last))denied();
  return {last,legacy};
}

// SQLite supplies an OS-backed writer lock, released on process death (no stale PID lock).
// High-water and marker files keep the existing rename + file/directory fsync contract.
// Never restore this directory from a release archive; no dispatch before durable success.
export function consume(state,permit,clockSample) {
  if(!Number.isSafeInteger(permit.expires)||
    typeof permit.claim!=='string'||!/^[a-f0-9]{64}$/.test(permit.claim))denied();
  const db=new DatabaseSync(join(state,'online-ledger-lock.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=500; BEGIN IMMEDIATE');
    const now=clockSample===undefined?Date.now():clockSample;
    if(!Number.isSafeInteger(now)||now<0)denied();
    const floor=join(state,'online-clock'),{last,legacy}=readFloor(floor);
    if(last===-1&&existsSync(join(state,'online-claims')))denied();
    if(now>last || legacy){
      const temp=floor+'.tmp',fd=openSync(temp,'w',0o600);
      try{writeFileSync(fd,'ms-v2:'+Math.max(last,now));fsyncSync(fd);}finally{closeSync(fd);}
      renameSync(temp,floor);syncDir(state);
    }
    // Record time even for a well-formed expired claim. A later clock rollback,
    // including one within the same minute after restart, cannot undo that observation.
    if(now<last||permit.expires<=now||permit.expires>now+MAX_CLAIM_FUTURE_MS)denied();
    const current=Math.floor(now/minute),epoch=Math.floor(permit.expires/minute),root=join(state,'online-claims');
    if(mkdirSync(root,{recursive:true,mode:0o700}))syncDir(state);
    for(const name of readdirSync(root)){
      if(!/^\d{1,15}$/.test(name)||Number(name)>current+1)denied();
      if(Number(name)<current)rmSync(join(root,name),{recursive:true});
    }
    const bucket=join(root,String(epoch));if(mkdirSync(bucket,{recursive:true,mode:0o700}))syncDir(root);
    if(readdirSync(bucket).length>=4096)throw Error('android_busy');
    mkdirSync(join(bucket,permit.claim),{mode:0o700});syncDir(bucket);
  }finally{db.close();}
}
