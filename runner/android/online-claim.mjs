import {MAX_CLAIM_FUTURE_MS} from './online.mjs';
import {mkdirSync,readdirSync,rmSync,openSync,closeSync,fsyncSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
const syncDir=p=>{const fd=openSync(p,'r');try{fsyncSync(fd);}finally{closeSync(fd);}};
const denied=()=>{throw Error('android_denied');};
// One configured state writer. Never dispatch until the one-shot marker is durable. Track the
// highest observed minute before cleanup: a backward wall-clock jump can't resurrect a swept claim.
export function consume(state,permit,now=Date.now()) {
  if (!Number.isSafeInteger(permit.expires)||permit.expires<=now||permit.expires>now+MAX_CLAIM_FUTURE_MS||
    typeof permit.claim!=='string'||!/^[a-f0-9]{64}$/.test(permit.claim))denied();
  const current=Math.floor(now/60000),epoch=Math.floor(permit.expires/60000);
  const root=join(state,'online-claims'),floor=join(state,'online-clock');
  if(mkdirSync(root,{recursive:true,mode:0o700}))syncDir(state);
  let last=-1;
  try{const raw=readFileSync(floor,'utf8');if(!/^\d{1,15}$/.test(raw))denied();last=Number(raw);}
  catch(e){if(e.code!=='ENOENT')throw e;}
  if(current<last)denied();
  if(current>last){
    const temp=floor+'.tmp',fd=openSync(temp,'w',0o600);
    try{writeFileSync(fd,String(current));fsyncSync(fd);}finally{closeSync(fd);}
    renameSync(temp,floor);syncDir(state);
    for(const name of readdirSync(root)){
      if(!/^\d{1,15}$/.test(name)||Number(name)>current+1)denied();
      if(Number(name)<current)rmSync(join(root,name),{recursive:true});
    }
  }
  const bucket=join(root,String(epoch));if(mkdirSync(bucket,{recursive:true,mode:0o700}))syncDir(root);
  if(readdirSync(bucket).length>=4096)throw Error('android_busy');
  mkdirSync(join(bucket,permit.claim),{mode:0o700});syncDir(bucket);
}
