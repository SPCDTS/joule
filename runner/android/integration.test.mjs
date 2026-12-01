import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { setDefaultCACertificates, getCACertificates } from 'node:tls';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, randomBytes, createPrivateKey } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { build } from 'esbuild';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { android, digest } from './native.mjs';
import { claim, connect, localArc, decodeQR } from './phone.mjs';
import { desktopFixture } from './desktop.fixture.mjs';
import { serveConnection } from '../src/cua-reverse-bridge.ts';

test(
  'one cua registration: owner QR → signed synthetic Xiaomi screen; unauthorized zero dispatch, phone loss leaves desktop usable',
  { timeout: 15000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joule-android-')),
      servers = [],
      sockets = [],
      caBefore = getCACertificates();
    let backend, multiplex;
    const listen = async (h) => {
      servers.push(h);
      h.listen(0, '127.0.0.1');
      await once(h, 'listening');
      return h.address().port;
    };
    try {
      const workerModule = join(dir, 'worker.mjs');
      await build({
        stdin: {
          contents:
            "export * from './cua/pairing';export {McpConnection} from './mcp/connection';export {mcpCallerScope} from './mcp/access';",
          resolveDir: fileURLToPath(
            new URL('../../workers/src/', import.meta.url),
          ),
        },
        banner: {
          js: "import {createRequire as fromUrl} from 'node:module'; const require=fromUrl(import.meta.url);",
        },
        platform: 'node',
        format: 'esm',
        bundle: true,
        outfile: workerModule,
        logLevel: 'silent',
      });
      const {
        issuePairingTicket,
        devicePairing,
        buildPairingPayload,
        McpConnection,
        mcpCallerScope,
      } = await import(pathToFileURL(workerModule));
      const one = {
        name: 'android_get_screen_state',
        inputSchema: {
          type: 'object',
          properties: { timeout: { type: 'integer' } },
          required: ['timeout'],
        },
        annotations: { readOnlyHint: true },
      };
      const two = {
        name: 'android_press_back',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object' },
        annotations: { readOnlyHint: false },
      };
      const review = {
        [one.name]: { tier: 'sensitive', signature: digest(one) },
        [two.name]: { tier: 'interaction', signature: digest(two) },
      };
      const authority = {
        kind: 'message',
        scope: 'owner',
        actor: 'owner',
        owner: true,
        generation: 1,
        replyChannel: 'qq',
      };
      const scopeOf = (auth) =>
        mcpCallerScope(auth, 'fixture-thread-namespace');
      const owner = scopeOf(authority),
        child = scopeOf({
          ...authority,
          kind: 'subagent',
          subagentId: 'explicit',
        }),
        outsider = scopeOf({
          ...authority,
          kind: 'subagent',
          subagentId: 'not-granted',
        }),
        space = 'android:xiaomi-test',
        origin = 'https://worker.example';
      const token = randomBytes(32).toString('hex'),
        tokenPath = join(dir, 'arc-token');
      writeFileSync(tokenPath, token, { mode: 0o600 });
      let calls = 0,
        onDispatch;
      const arcPort = await listen(
        createServer(async (req, res) => {
          assert.equal(req.url, '/mcp');
          assert.equal(req.headers.authorization, 'Bearer ' + token);
          let raw = '';
          for await (const b of req) raw += b;
          const m = JSON.parse(raw);
          if (m.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          let result;
          if (m.method === 'initialize')
            result = {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
            };
          else if (m.method === 'tools/list')
            result = m.params.cursor
              ? { tools: [two] }
              : { tools: [one], nextCursor: '2' };
          else {
            calls++;
            onDispatch?.();
            result = {
              content: [{ type: 'text', text: 'fixture-native-reply' }],
              structuredContent: { roundTrip: true, screen: '合成小米：设置' },
            };
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
        }),
      );
      const conf = join(dir, 'test.cnf'),
        cert = join(dir, 'test.pem'),
        tlsKey = join(dir, 'test.key');
      writeFileSync(
        conf,
        '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n',
      );
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-nodes',
          '-newkey',
          'rsa:2048',
          '-days',
          '1',
          '-config',
          conf,
          '-keyout',
          tlsKey,
          '-out',
          cert,
        ],
        { stdio: 'ignore' },
      );
      setDefaultCACertificates([readFileSync(cert, 'utf8')]);
      const deviceHttp = createTlsServer({
          key: readFileSync(tlsKey),
          cert: readFileSync(cert),
        }),
        devicePort = await listen(deviceHttp),
        ro = 'wss://127.0.0.1:' + devicePort,
        policyFile = join(dir, 'policy.json');
      let policy = {};
      const save = () => writeFileSync(policyFile, JSON.stringify(policy));
      save();
      backend = android({
        http: deviceHttp,
        state: dir,
        policyFile,
        review,
        space,
        relay: ro + '/relay/v1/connect',
      });
      multiplex = new WebSocketServer({ port: 0, host: '127.0.0.1' });
      await once(multiplex, 'listening');
      const connectPromise = once(multiplex, 'connection');
      const upstream = new WebSocket(
        'ws://127.0.0.1:' + multiplex.address().port,
      );
      sockets.push(upstream);
      await once(upstream, 'open');
      const desktop='relay:desktop-test',socketPath=join(dir,'desktop.sock'); // deliberately absent at cold start
      const stopBridge=serveConnection(upstream,socketPath,undefined,backend);
      const [hub] = await connectPromise;
      sockets.push(hub);
      const pending = new Map();
      hub.on('message', (raw) => {
        if (raw.toString() === 'ping') return hub.send('pong');
        const f = JSON.parse(raw);
        pending.get(f.session)?.(f.message);
      });
      const send = (sid, msg) =>
        hub.send(JSON.stringify({ session: sid, message: msg }));
      const registry = {
        id: 'cua',
        enabled: true,
        transport: {
          kind: 'reverse-websocket',
          headers: {},
          secretHeaders: {},
        },
        credential: { kind: 'managed' },
      };
      const env = {
        PUBLIC_ORIGIN: origin,
        OAUTH_STORE_KEY: randomBytes(32).toString('hex'),
        REGISTRY: {
          getByName: () => ({
            mcpConfig: async () => ({ enabled: true, servers: [registry] }),
            mcpServerCurrent: async (id) => id === 'cua',
          }),
        },
        BRIDGE: {
          getByName: () => ({
            fetch: async () => {
              const sid = randomUUID(),
                sock = new EventTarget();
              sock.accept = () => {};
              sock.readyState = 1;
              sock.send = (data) => send(sid, JSON.parse(data));
              sock.close = () => {
                pending.delete(sid);
                hub.send(JSON.stringify({ session: sid, close: true }));
              };
              pending.set(sid, (m) =>
                sock.dispatchEvent(
                  new MessageEvent('message', { data: JSON.stringify(m) }),
                ),
              );
              return { webSocket: sock };
            },
          }),
        },
      };
      const encoder = join(dir, 'render.mjs');
      await build({
        entryPoints: [
          fileURLToPath(
            new URL('../../workers/src/shared/qrcode-png.ts', import.meta.url),
          ),
        ],
        platform: 'node',
        format: 'esm',
        bundle: true,
        outfile: encoder,
      });
      const { renderQrPng } = await import(pathToFileURL(encoder));
      const ticket = await issuePairingTicket(env, 'android'),
        q = decodeQR(
          Buffer.from(
            renderQrPng(buildPairingPayload('android', ticket).qrText),
          ),
        );
      const request = (url, init) => devicePairing(new Request(url, init), env);
      assert.equal(
        (
          await request(origin + '/cua/join/claim', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + ticket.ticket,
              'X-Cua-Client': 'a'.repeat(64),
            },
          })
        ).status,
        401,
      );
      const phoneDir = join(dir, 'phone');
      await claim(q, { dir: phoneDir, origin, relayOrigin: ro, request });
      await assert.rejects(
        claim(q, {
          dir: join(dir, 'another'),
          origin,
          relayOrigin: ro,
          request,
        }),
      );
      await assert.rejects(issuePairingTicket(env, 'android'));
      let ready;
      const online = new Promise((r) => (ready = r));
      const phone = connect({
        url: JSON.parse(readFileSync(join(phoneDir, 'route.json'))).relay,
        space,
        key: createPrivateKey(readFileSync(join(phoneDir, 'device.pem'))),
        arc: localArc(tokenPath, arcPort),
        onReady: ready,
      });
      await Promise.race([online,phone.then(()=>{throw Error('phone closed before ready')})]);
      const grant = (args) => ({
        version: randomUUID(),
        start: Date.now() - 10,
        end: Date.now() + 60000,
        uses: args ? 1 : 8,
        ...(args ? { args: digest(args) } : {}),
      });
      policy = {
        [owner]: { [space]: { [one.name]: grant({timeout:100}), [two.name]: grant({}) } },
        [child]: { [space]: { [one.name]: grant({timeout:200}) } },
      };
      save();
      const limits = {
        messageBytes: 8 * 1024 * 1024,
        catalogBytes: 65536,
        maxPages: 2,
        maxTools: 20,
        callMs: 3000,
        connectMs: 3000,
      };
      const session = async (scope) => {
        const con = await McpConnection.open(
          registry,
          env,
          limits,
          AbortSignal.timeout(8000),
          () => {},
        );
        assert.equal(
          (await con.listTools(AbortSignal.timeout(2000))).length,
          3,
        );
        return async (name, args) => {
          try {
            return {
              result: await con.callTool(
                name,
                args,
                { scope },
                AbortSignal.timeout(3000),
              ),
            };
          } catch {
            return { error: true };
          }
        };
      };
      const a = await session(owner),
        b = await session(child),
        x = await session(outsider);
      const decode=r=>JSON.parse(r.result.content[0].text);
      const cards=decode(await a('list_spaces',{}));
      assert.equal(cards.filter(c=>c.id===space).length,1);
      assert.deepEqual(cards.find(c=>c.id===space),{id:space,name:space,os:'android',status:'ready'});
      const list=async fn=>decode(await fn('list_tools',{space,service:'driver'})).tools.map(t=>t.name);
      assert.deepEqual(await list(a),[one.name,two.name]);assert.deepEqual(await list(b),[one.name]);
      assert.deepEqual(await list(x),[]);assert.ok(!decode(await x('list_spaces',{})).some(c=>c.id===space));
      const call=(fn,n,args)=>fn('call_tool',{space,service:'driver',tool:n,arguments:args});
      assert.ok((await call(x,one.name,{timeout:100})).error);assert.equal(calls,0);
      assert.ok((await call(a,one.name,{timeout:111})).error);assert.equal(calls,0);
      assert.equal((await call(a,one.name,{timeout:100})).result.structuredContent.screen,'合成小米：设置');
      assert.ok((await call(a,one.name,{timeout:100})).error);assert.equal(calls,1);
      const stall={stall:false,hits:0,blockInit:true,inits:0};
      const {desktopHttp}=await desktopFixture(dir,space,stall);servers.push(desktopHttp);
      const cold=await session(owner);
      assert.deepEqual(decode(await cold('list_spaces',{})).map(c=>c.id),[space]);assert.equal(stall.inits,2);
      assert.deepEqual(await list(cold),[one.name,two.name]);
      assert.ok((await call(cold,one.name,{timeout:100})).error);assert.equal(calls,1);
      stall.blockInit=false;
      assert.ok(decode(await a('list_spaces',{})).some(c=>c.id===desktop));
      stall.stall=true;
      const partial=decode(await a('list_spaces',{}));
      assert.deepEqual(partial.map(c=>c.id),[space]);assert.equal(stall.hits,1);
      const denied=decode(await x('list_spaces',{}));assert.ok(!denied.some(c=>c.id===space));
      const details=decode(await a('list_tools',{space,service:'driver',name:'press_back'})).tools;
      assert.equal(details.length,1);assert.deepEqual(details[0].outputSchema,two.outputSchema);assert.deepEqual(details[0].annotations,two.annotations);
      assert.equal(
        (await call(b, one.name, { timeout: 200 })).result.structuredContent
          .roundTrip,
        true,
      );
      stall.stall=false;
      assert.ok(decode(await a('list_spaces',{})).some(c=>c.id===desktop));
      assert.ok((await call(x, one.name, {})).error);
      assert.ok((await call(b, two.name, {})).error);
      assert.ok((await call(a, two.name, { bad: true })).error);
      assert.equal(calls, 2);
      assert.ok((await call(a, two.name, {})).result);
      assert.ok((await call(a, two.name, {})).error);
      assert.equal(calls, 3);
      assert.ok((await call(a, one.name, {})).error);
      assert.equal(calls, 3);
      policy[child][space][one.name]=grant({timeout:100});save();
      onDispatch = () => {
        delete policy[child];
        save();
      };
      assert.ok((await call(b, one.name, { timeout: 100 })).error);
      assert.equal(calls, 4);
      assert.ok((await call(b, one.name, {})).error);
      assert.equal(calls, 4);
      // A live desktop really disappears (not merely slow) while the same phone/session remains signed in.
      assert.ok(decode(await a('list_spaces',{})).some(c=>c.id===desktop));
      desktopHttp.closeAllConnections();await new Promise(resolve=>desktopHttp.close(resolve));
      assert.deepEqual(decode(await a('list_spaces',{})).map(c=>c.id),[space]);
      policy[owner][space][one.name]=grant({timeout:300});save();onDispatch=()=>{};
      assert.ok((await call(x,one.name,{timeout:300})).error);assert.equal(calls,4);
      assert.equal((await call(a,one.name,{timeout:300})).result.structuredContent.screen,'合成小米：设置');assert.equal(calls,5);
      const restored=await desktopFixture(dir,space);servers.push(restored.desktopHttp);
      assert.ok(decode(await a('list_spaces',{})).some(c=>c.id===desktop));
      assert.equal((await a('call_tool',{space:desktop,service:'driver',tool:'screenshot',arguments:{}})).result.content[0].text,'desktop alive');
      backend.close();
      await phone;
      assert.equal((await a('call_tool',{space:desktop,service:'driver',tool:'screenshot',arguments:{}})).result.content[0].text,'desktop alive');
      const admin=await session('owner');
      assert.equal(decode(await admin('list_spaces',{})).find(c=>c.id===space).status,'offline');
      assert.ok((await call(a,one.name,{timeout:100})).error);assert.equal(calls,5);
      await stopBridge();
      upstream.close();
      multiplex.close();
    } finally {
      setDefaultCACertificates(caBefore);
      multiplex?.close();
      backend?.close();
      for (const s of sockets) s.terminate();
      for (const h of servers) {
        h.closeAllConnections();
        h.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
