// Loopback-only native peers for exercise.py; never use a service/device credential.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:https';
import { createServer as plain } from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { join } from 'node:path';
const { WebSocket, WebSocketServer } = createRequire(new URL('../../../runner/package.json', import.meta.url))('ws');
const [mode, dir] = process.argv.slice(2);
const file = n => join(dir, n);
const ca = readFileSync(file('site.pem'));
const path = '/relay/v1/connect', protocol = 'joule-android-v1', space = 'android:fixture';
const token = 'rc3-public-loopback-test-value-only';
if (mode === 'serve') {
  const keys = generateKeyPairSync('ed25519');
  writeFileSync(file('fixture-key'), keys.privateKey.export({ type:'pkcs8',format:'pem' }), {mode:0o600});
  const publicKey=keys.publicKey.export({ type:'spki',format:'der' }).subarray(-32).toString('hex');
  writeFileSync(file('state/binding.json'), JSON.stringify({v:2,legacy:space,devices:[{space,publicKey,invitation:randomUUID()}]}));
  const worker = createServer({cert:ca,key:readFileSync(file('site.key'))});
  const desktop = plain(), local = plain();
  for (const [server, check, echo] of [
    [worker, q => q.url === '/mcp/reverse/cua' && q.headers.authorization === 'Bearer '+token, false],
    [desktop, q => q.url === path && q.headers['x-cua-machine-id'] === 'desktop' && q.headers.authorization === 'Bearer '+token, true],
  ]) {
    const ws = new WebSocketServer({noServer:true});
    server.on('upgrade',(q,s,h) => {
      if (!check(q)) return s.destroy();
      ws.handleUpgrade(q,s,h,peer => { if(echo) peer.on('message',b => peer.send(b)); });
    });
    server.listen(0,'127.0.0.1'); await once(server,'listening');
  }
  local.listen(file('cua.sock')); await once(local,'listening');
  console.log(JSON.stringify([worker.address().port,desktop.address().port]));
  const {createInterface}=await import('node:readline');
  for await (const line of createInterface({input:process.stdin})) {
    const [which,port]=line.split(' ');
    await probe(which,port);
    console.log('ok');
  }
} else throw Error('unknown mode');
async function probe(which,port) {
  const android = which !== 'desktop';
  const ws = new WebSocket('wss://127.0.0.1:'+port+path,android?[protocol]:[],
    { ca,handshakeTimeout:3000,headers:android?{'X-Joule-Android-Space':space}:{'X-Cua-Machine-Id':'desktop',Authorization:'Bearer '+token} });
  const msg = async () => (await once(ws,'message',{signal:AbortSignal.timeout(3000)}))[0].toString();
  if (which === 'off') await assert.rejects(once(ws,'open'),/404/);
  else if (android) {
    const challenge=JSON.parse(await msg());
    assert.equal(challenge.type,'challenge'); assert.equal(challenge.space,space);
    const ready=msg(), sig=sign(null,Buffer.from(['JOULE-ANDROID/1',space,challenge.nonce].join('\n')),readFileSync(file('fixture-key')));
    ws.send(JSON.stringify({type:'hello',space,tools:[{name:'android_test',inputSchema:{type:'object'}}],sig:sig.toString('base64')}));
    assert.equal(JSON.parse(await ready).type,'ready'); ws.close();
  } else {
    await once(ws,'open'); const ack=msg(), v=randomUUID(); ws.send(v); assert.equal(await ack,v); ws.close();
  }
}
