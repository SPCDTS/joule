import {issueAndroidClaim} from './online.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {connect} from './phone.mjs';
import {startAndroidDriver} from './directory-host.mjs';

test('optional directory host binds loopback without a second registration; unreviewed native schema stays invisible',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'directory-driver-')),config=join(dir,'config.json'),policyFile=join(dir,'policy.json');
  t.after(()=>rmSync(dir,{force:true,recursive:true}));writeFileSync(policyFile,'{}');
  const listener=createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
  const port=listener.address().port;await new Promise(r=>listener.close(r));
  const cfg={releaseProfile:'worker-caps-v1',state:dir,maxDevices:2,port,relay:'wss://relay.example/relay/v1/connect'};
  const controller=new AbortController();t.after(()=>controller.abort());
  writeFileSync(config,JSON.stringify({...cfg,relay:'ws://relay.example/relay/v1/connect'}));
  await assert.rejects(startAndroidDriver(config,controller.signal));
  for(const stale of [{...cfg,releaseProfile:'native-v1'},{...cfg,policyFile}]){writeFileSync(config,JSON.stringify(stale));await assert.rejects(startAndroidDriver(config,controller.signal));}
  writeFileSync(config, JSON.stringify(cfg));
  const driver = await startAndroidDriver(config, controller.signal);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const binding = driver.control({ action: 'claim', publicKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'), invitation: randomUUID() });
  assert.equal(binding.status, 'ok');
  const scope = 'a'.repeat(64), space = binding.space, method = 'android_get_screen_state';
  writeFileSync(policyFile, JSON.stringify({ [scope]: { [space]: { [method]: { version: randomUUID(), start: Date.now() - 1, end: Date.now() + 60000, uses: 1, args: '0'.repeat(64) } } } }));
  const firstReady = Promise.withResolvers(); let calls = 0;
  const firstDone = connect({ space, key: privateKey, url: 'ws://127.0.0.1:' + port + '/relay/v1/connect', onReady: firstReady.resolve,
    arc: { open: async () => [{ name: method, inputSchema: { type: 'object', properties: { unreviewed: { type: 'string' } } } }, { name: 'helper_info', inputSchema: { type: 'object' } }], call: async () => { calls++; return { content: [] }; } } });
  await Promise.race([firstReady.promise, firstDone.then(() => { throw Error('handshake failed'); })]);
  assert.equal(driver.cards()[0].status, 'ready');
  assert.deepEqual((await driver.invoke(scope, 'list_tools', { space }, { version: 1, scope, op: 'list_tools', space, caps: ['screen'] })).structuredContent.tools, []);
  await assert.rejects(driver.invoke(scope, 'call_tool', { space, tool: method, arguments: {} }, { version: 1, scope, space, op: 'call_tool', caps: ['screen'], tool: method, ...issueAndroidClaim('a'.repeat(64)) }));
  assert.equal(calls, 0);
  // Ed25519-verified reconnect immediately supersedes the previous socket without waiting 50s for pong timeout.
  const secondReady = Promise.withResolvers();
  const secondDone = connect({ space, key: privateKey, url: 'ws://127.0.0.1:' + port + '/relay/v1/connect', onReady: secondReady.resolve,
    arc: { open: async () => [{ name: method, inputSchema: { type: 'object' } }], call: async () => ({ content: [] }) } });
  await Promise.race([secondReady.promise, secondDone.then(() => { throw Error('reconnect failed'); })]);
  await firstDone;
  assert.equal(driver.cards()[0].status, 'ready');
  controller.abort();
  await secondDone;
});