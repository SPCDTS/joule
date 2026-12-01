// A single private ledger for the service. Never recycle enrollment invitations or aliases.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, openSync, closeSync, fsyncSync, renameSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
const validSpace = /^android:[a-z0-9-]{1,48}$/, key = /^[a-f0-9]{64}$/,
  invite = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const bad = () => { throw Error('invalid Android device registry'); };
const valid = (re, value) => typeof value === 'string' && re.test(value);
const derived = publicKey => 'android:' + createHash('sha256').update(Buffer.from(publicKey,'hex')).digest('hex').slice(0,48);
export function registry(state, legacySpace, capacity) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 32 ||
      (legacySpace !== undefined && !valid(validSpace,legacySpace))) bad();
  const file = join(state, 'binding.json'), lockDb = join(state, 'registry-lock.sqlite');
  let cached = null;
  function load() {
    let st;
    try { st = statSync(file, { bigint: true }); }
    catch (e) { if (e.code === 'ENOENT') { cached = null; return { v: 2, devices: [] }; } throw e; }
    if (cached && cached.mtimeNs === st.mtimeNs && cached.ctimeNs === st.ctimeNs && cached.size === st.size) {
      return cached.data;
    }
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw?.v === undefined) {
      if (!legacySpace || !valid(key,raw?.publicKey) || !valid(invite,raw?.invitation) ||
          Object.keys(raw).sort().join(',') !== 'invitation,publicKey') bad();
      return {v:1,legacy:legacySpace,devices:[{space:legacySpace,publicKey:raw.publicKey,invitation:raw.invitation}]};
    }
    if(raw.v!==2 || !Array.isArray(raw.devices) || !raw.devices.length || raw.devices.length>capacity ||
       (raw.legacy!==undefined && (raw.legacy!==legacySpace || !raw.devices.some(d=>d?.space===raw.legacy)))) bad();
    const spaces=new Set(), keys=new Set(), invitations=new Set();
    for(const d of raw.devices) {
      if(!valid(key,d?.publicKey) || !valid(invite,d.invitation) || !valid(validSpace,d.space) ||
        (d.space!==raw.legacy && d.space!==derived(d.publicKey)) ||
        spaces.has(d.space) || keys.has(d.publicKey) || invitations.has(d.invitation)) bad();
      spaces.add(d.space); keys.add(d.publicKey); invitations.add(d.invitation);
    }
    cached = { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, data: raw };
    return raw;
  }
  function save(data) {
    const temp=file+'.'+randomUUID();
    let fd;
    try {
      fd=openSync(temp,'wx',0o600); writeFileSync(fd,JSON.stringify({...data,v:2})+'\n'); fsyncSync(fd); closeSync(fd); fd=undefined;
      renameSync(temp,file);
      cached = null;
      const dir=openSync(state,'r'); try { fsyncSync(dir); } finally { closeSync(dir); }
    } finally {
      if(fd!==undefined) closeSync(fd);
      try {unlinkSync(temp);} catch(e) {if(e.code!=='ENOENT') throw e;}
    }
  }
  function locked(fn) {
    const db = new DatabaseSync(lockDb);
    try {
      db.exec('PRAGMA busy_timeout=500; BEGIN IMMEDIATE');
      const result = fn(load());
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      db.close();
    }
  }
  // Import only with the explicitly supplied original ANDROID_SPACE. Keep policy and used/ untouched.
  locked(data=>{if(data.v===1) save(data);});
  return {
    snapshot() {return new Map(load().devices.map(d=>[d.space,d]));},
    get(space) {return load().devices.find(d=>d.space===space);},
    legacy() {return load().legacy;},
    control(p,relay) {
      if (p?.action==='ready') return {status:load().devices.length<capacity?'ready':'full'};
      if(p?.action!=='claim' || !valid(key,p.publicKey) || !valid(invite,p.invitation)) return {status:'invalid'};
      return locked(data=>{
        if(data.devices.length>=capacity || data.devices.some(d=>d.publicKey===p.publicKey || d.invitation===p.invitation)) return {status:'used'};
        const alias=capacity===1 && !data.devices.length && legacySpace;
        const space=alias || derived(p.publicKey);
        if(data.devices.some(d=>d.space===space)) return {status:'used'};
        if(alias) data.legacy=alias;
        data.devices.push({space,publicKey:p.publicKey,invitation:p.invitation});
        save(data);
        return {status:'ok',space,relay};
      });
    }
  };
}
