import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PairingSlots, pairMethod, pairingCaddy, registration, serveConnection } from '../src/cua-bridge.ts';

class FixtureSocket extends EventTarget {
  readyState = WebSocket.OPEN; bufferedAmount = 0; frames: string[] = [];
  send(data: string) { this.frames.push(data); this.dispatchEvent(new Event('reply')); }
  close() { this.dispatchEvent(new Event('close')); }
  frame(session: string, message: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ session, message }) })); }
  async rpc(session: string, method: string, params: object = {}) {
    const id = randomUUID(), signal = AbortSignal.timeout(3000);
    const waiting = (async () => { for (;;) { for (const t of this.frames) { const f = JSON.parse(t); if (f.session === session && f.message?.id === id) return f.message; } await once(this, 'reply', { signal }); } })();
    this.frame(session, { jsonrpc: '2.0', id, method, params }); return waiting;
  }
  endSession(session: string) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ session, close: true }) })); }
}

test('同一张配对码绑定首台设备，恢复、重试、退役和耗尽保持原端口身份', t => {
  const root = mkdtempSync(join(tmpdir(), 'pair-test-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const make = () => new PairingSlots(root, 'wss://relay.example.test'), store = make(), client = 'a'.repeat(64), claim = { action: 'claim', invitation: randomUUID(), client };
  assert.equal(store.request({ action: 'ready' }).status, 'ready');
  const issued = store.request(claim); assert.ok('registration' in issued && issued.registration && issued.deviceToken && issued.registration !== issued.deviceToken);
  if (process.platform !== 'win32') assert.equal(statSync(join(root, 'paired-1', 'registration.token')).mode & 0o777, 0o600);
  assert.deepEqual(make().request(claim), issued); assert.deepEqual(store.request({ ...claim, client: 'b'.repeat(64) }), { status: 'used' });
  writeFileSync(join(root, 'paired-1', 'retired'), ''); assert.equal(store.request(claim).status, 'used');
  const dirCaddy = pairingCaddy('directory');
  for (let i = 2; i <= 8; i++) {
    assert.equal(store.request({ ...claim, invitation: randomUUID(), client: i.toString().repeat(64) }).machineId, 'paired-' + i);
    assert.match(pairingCaddy('join'), new RegExp('import join paired-' + i + ' ' + (19100 + i)));
  }
  for (let i = 1; i <= 8; i++) assert.match(dirCaddy, new RegExp(`http://127\\.0\\.0\\.1:${19200 + i} \\{\\n import device-execution paired-${i} ${19100 + i}\\n import directory paired-${i} ${19100 + i}\\n\\}`));
  assert.equal(store.request({ action: 'ready' }).status, 'full'); assert.equal(store.request({ ...claim, invitation: randomUUID() }).status, 'full');
  assert.equal(new PairingSlots(root, 'wss://relay.example.test', '9').request({ ...claim, invitation: randomUUID() }).machineId, 'paired-9');
  assert.throws(() => pairingCaddy('directory', '101'));
});

for (const shell of ['powershell.exe', 'pwsh.exe']) {
  test(shell + ' 接入、私有目录及无配对码重连', { skip: process.platform !== 'win32' }, async t => {
    const { execFileSync } = await import('node:child_process'), { fileURLToPath } = await import('node:url');
    const dir = mkdtempSync(join(tmpdir(), 'cua-windows-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
    const env = { ...process.env }; for (const k of Object.keys(env)) if (k.toUpperCase() === 'PSMODULEPATH') delete env[k];
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./fixtures/cua-pair-windows.ps1', import.meta.url)), dir, fileURLToPath(new URL('../../workers/device/join.ps1', import.meta.url)), process.execPath], { timeout: 45_000, env });
  });
}

test('注册端点校验与心跳超时关闭', async t => {
  const env = { REVERSE_MCP_URL: 'wss://test.invalid/mcp/reverse/cua', REVERSE_MCP_TOKEN: 'x'.repeat(32), CUA_SOCKET_PATH: '/run/test.sock' };
  assert.equal(registration(env).socketPath, '/run/test.sock');
  for (const url of ['http://test.invalid/mcp/reverse/cua', 'wss://test.invalid/mcp/reverse/example', 'wss://test.invalid/mcp/reverse/cua?token=x']) assert.throws(() => registration({ ...env, REVERSE_MCP_URL: url }));
  assert.throws(() => registration({ ...env, CUA_SOCKET_PATH: 'test.sock' }));
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const ws = new FixtureSocket(); let closed = 0; ws.addEventListener('close', () => { closed++; });
  const stop = serveConnection(ws as unknown as WebSocket, '/unused.sock');
  try {
    t.mock.timers.tick(30_000); assert.deepEqual(ws.frames, ['ping']); ws.dispatchEvent(new MessageEvent('message', { data: 'pong' }));
    t.mock.timers.tick(10_000); assert.equal(closed, 0); t.mock.timers.tick(20_000); assert.deepEqual(ws.frames, ['ping', 'ping']);
    t.mock.timers.tick(10_000); assert.equal(closed, 1);
  } finally { await stop(); }
});

test('两个反向会话独立协商本机目录，兼容 JSON 与 SSE，仅列出和调用发现工具', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cua-dir-')), sock = process.platform === 'win32' ? '\\\\.\\pipe\\cua-directory-' + randomUUID() : join(dir, 'daemon.sock');
  const calls: string[] = [], removed: string[] = [], directoryCalls: string[] = [], card = { id: 'relay:fixture01', name: 'fixture', os: 'linux', private_metadata: 'not_for_directory' };
  let cards: unknown = [card], directoryFails = false; const running = new Set<string>(), removal = new EventTarget(), slow = new EventTarget();
  const http = createServer(async (req, res) => {
    assert.ok(req.url === '/mcp' && req.headers.authorization === undefined);
    const session = String(req.headers['mcp-session-id'] ?? '');
    if (req.method === 'DELETE') { running.delete(session); removed.push(session); res.writeHead(204).end(); removal.dispatchEvent(new Event('deleted')); return; }
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString()); let result;
    if (rpc.method === 'initialize') { assert.equal(session, ''); const a = randomUUID(); running.add(a); res.setHeader('Mcp-Session-Id', a); result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cua-spaces', version: 'fixture' } }; }
    else {
      assert.ok(running.has(session)); if (rpc.method === 'notifications/initialized' || rpc.method === 'notifications/cancelled') return void res.writeHead(202).end();
      calls.push(session + '/' + rpc.method);
      if (rpc.method === 'tools/list') result = { tools: ['list_spaces', 'list_tools', 'fixture_hello', 'create_space', 'delete_space', 'add_space', 'remove_space', 'upload', 'download', 'send_file'].map(name => ({ name, inputSchema: { type: 'object' } })) };
      else {
        directoryCalls.push(session + '/' + rpc.params.name);
        if (rpc.params.arguments.name === 'wait_for_cancel') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders(); slow.dispatchEvent(new Event('waiting')); return; }
        if (rpc.params.name === 'list_spaces') assert.deepEqual(rpc.params.arguments, {});
        result = { content: [{ type: 'text', text: JSON.stringify(rpc.params.name === 'list_spaces' ? cards : { service: 'driver', services: ['driver', 'unpublished_service'], count: 1, contract_version: 'fixture', tools: [{ name: 'hello', description: '问候' }] }) }], isError: rpc.params.name === 'list_spaces' && directoryFails };
      }
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
    if (rpc.method === 'tools/list') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('event: message\r\n'); res.end('data: ' + body + '\r\n\r\n'); }
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
  });
  try {
    http.listen(sock); await once(http, 'listening');
    const ws = new FixtureSocket(), stop = serveConnection(ws as unknown as WebSocket, sock);
    try {
      const a = randomUUID(), b = randomUUID(), initialize = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } };
      for (const s of [a, b]) assert.equal((await ws.rpc(s, 'initialize', initialize)).result.serverInfo.name, 'cua-spaces');
      assert.equal(running.size, 2); const [upA, upB] = [...running];
      const catalog = await ws.rpc(a, 'tools/list'), [listSpaces, listTools] = catalog.result.tools;
      assert.deepEqual(catalog.result.tools.map((t: { name: string }) => t.name), ['list_spaces', 'list_tools']);
      assert.ok(listSpaces.inputSchema.additionalProperties === false && listTools.inputSchema.required.join(',') === 'space,service' && listTools.inputSchema.properties.service.enum[0] === 'driver');
      const pat = new RegExp(listTools.inputSchema.properties.space.pattern);
      assert.ok(pat.test('relay:a-b1234z') && pat.test('relay:' + 'a'.repeat(64)));
      for (const bad of ['relay:-b12345z', 'relay:ab12345-', 'relay:1234567', 'relay:' + 'a'.repeat(65)]) assert.equal(pat.test(bad), false);
      assert.ok(calls.includes(upA + '/tools/list'));
      assert.deepEqual(JSON.parse((await ws.rpc(b, 'tools/call', { name: 'list_spaces', arguments: {} })).result.content[0].text), [{ id: 'relay:fixture01', name: 'fixture', os: 'linux' }]);
      assert.ok(calls.includes(upB + '/tools/call')); const before = calls.length;
      for (const [n, args] of [['fixture_hello', {}], ['create_space', { on: 'local', durable: false, reuse: false }], ['add_space', { space: card.id }], ['remove_space', { space: card.id }], ['upload', { space: card.id, path: '/tmp/x' }], ['download', { space: card.id, path: '/tmp/x' }], ['send_file', { space: card.id, path: '/tmp/x' }], ['delete_space', { space: 'local:session-test' }], ['delete_space', { space: card.id }], ['list_tools', { space: 'relay:fixture01', service: 'other' }]] as const) assert.ok((await ws.rpc(a, 'tools/call', { name: n, arguments: args })).error);
      assert.ok((await ws.rpc(a, 'resources/list')).error); assert.equal(calls.length, before);
      const driver = (space: string) => ws.rpc(a, 'tools/call', { name: 'list_tools', arguments: { space, service: 'driver' } }), gateStart = directoryCalls.length;
      for (const t of ['fixture', 'https://fixture.invalid/mcp', 'direct:fixture.invalid:443', 'relay:unknown01']) assert.equal((await driver(t)).error.data.reason, 'space_not_registered');
      cards = [card, card]; assert.equal((await driver(card.id)).error.data.reason, 'space_ambiguous');
      cards = { invalid: true }; assert.equal((await driver(card.id)).error.data.reason, 'directory_invalid');
      cards = [card]; directoryFails = true; assert.equal((await driver(card.id)).error.data.reason, 'directory_unavailable'); directoryFails = false;
      assert.deepEqual(directoryCalls.slice(gateStart), Array(7).fill(upA + '/list_spaces'));
      cards = [{ ...card, id: 'relay:-fixture1' }]; assert.equal((await driver('relay:-fixture1')).error.data.reason, 'space_not_registered');
      cards = [card]; assert.ok((await driver(card.id)).result); assert.deepEqual(directoryCalls.slice(-2), [upA + '/list_spaces', upA + '/list_tools']);
      const deleted = once(removal, 'deleted', { signal: AbortSignal.timeout(3000) }), waiting = once(slow, 'waiting', { signal: AbortSignal.timeout(3000) }), pendingId = randomUUID();
      ws.frame(a, { jsonrpc: '2.0', id: pendingId, method: 'tools/call', params: { name: 'list_tools', arguments: { space: 'relay:fixture01', service: 'driver', name: 'wait_for_cancel' } } });
      await waiting; ws.frame(a, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: pendingId } }); await deleted;
      assert.ok(removed.length === 1 && removed[0] === upA && ws.frames.some(t => { const f = JSON.parse(t); return f.session === a && f.close === true; }));
      assert.deepEqual(JSON.parse((await ws.rpc(b, 'tools/call', { name: 'list_tools', arguments: { space: 'relay:fixture01', service: 'driver' } })).result.content[0].text).services, ['driver']);
      const c = randomUUID(); await ws.rpc(c, 'initialize', initialize);
      const upC = [...running].find(x => x !== upB), detached = once(removal, 'deleted', { signal: AbortSignal.timeout(3000) }); ws.endSession(c); await detached;
      const disconnected = once(removal, 'deleted', { signal: AbortSignal.timeout(3000) }); ws.close(); await disconnected; assert.deepEqual(removed, [upA, upC, upB]);
      const next = new FixtureSocket(), stopNext = serveConnection(next as unknown as WebSocket, sock);
      try {
        const cc = calls.length; next.frame(b, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_spaces', arguments: {} } });
        assert.deepEqual(next.frames.map(f => JSON.parse(f)), [{ session: b, close: true }]); assert.equal(calls.length, cc); assert.equal(running.size, 0);
        await next.rpc(b, 'initialize', initialize); assert.ok([...running].every(x => !removed.includes(x)));
      } finally { await stopNext(); }
    } finally { await stop(); }
    assert.equal(running.size, 0);
  } finally { http.closeAllConnections(); await new Promise<void>(r => http.close(() => r())); await rm(dir, { recursive: true, force: true }); }
});

test('开放完整 6 个桥工具，校验参数与大载荷写入并过滤图片与错误细节', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cua-exec-')), sock = process.platform === 'win32' ? '\\\\.\\pipe\\cua-exec-' + randomUUID() : join(dir, 'daemon.sock'), space = 'relay:fixture01';
  const driverArgs = (tool: string, args?: object) => ({ space, service: 'driver', tool, ...(args === undefined ? {} : { arguments: args }) });
  const png = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC' };
  const jpg = { type: 'image' as const, mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]).toString('base64') };
  const largeContent = 'line-0123456789abcdef\n'.repeat(4000), seen: Array<{ name: string; args: Record<string, unknown> | undefined }> = [];
  let nextResult: CallToolResult | undefined, nextThrow: Error | undefined;
  const server = new Server({ name: 'cua-spaces', version: 'test' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ['list_spaces', 'list_tools', 'space_bash', 'space_job', 'space_write', 'call_tool', 'create_space', 'delete_space', 'upload', 'download', 'send_file'].map(name => ({ name, inputSchema: { type: 'object' as const } })) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: args } }) => {
    seen.push({ name, args }); const json = (d: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(d) }] });
    if (name === 'list_spaces') return json([{ id: space, name: 'fixture', os: 'macos' }]);
    if (name === 'list_tools') return json({ service: 'driver', tools: [{ name: 'screenshot', description: '截图', inputSchema: { type: 'object' } }] });
    if (nextThrow) { const e = nextThrow; nextThrow = undefined; throw e; }
    if (nextResult) { const r = nextResult; nextResult = undefined; return r; }
    if (name === 'space_bash') { const cmd = String(args?.command ?? ''); return { content: [{ type: 'text', text: cmd.includes('exit 7') ? 'stderr notice\n[exit 7]' : `ran:${cmd}:timeout=${args?.timeout}\n[exit 0]` }] }; }
    if (name === 'space_job') return json({ job: { job_id: 'job-1', action: args?.action }, ...(args?.action === 'list' ? { jobs: [{ job_id: 'job-1', status: 'running' }] } : {}) });
    if (name === 'space_write') return { content: [{ type: 'text', text: `wrote ${String((args?.content as string).length)} chars to ${args?.path}` }] };
    if (name === 'call_tool') return { _meta: { upstream_secret: 'do-not-leak' }, content: [{ type: 'text', text: `called:${args?.tool}` }, png, jpg], structuredContent: { ok: true, tool: args?.tool, echoArgs: args?.arguments } } as CallToolResult;
    throw new Error('unexpected upstream tool');
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), enableJsonResponse: true }); await server.connect(transport);
  const http = createServer((req, res) => { void transport.handleRequest(req, res); }), ws = new FixtureSocket(), stop = serveConnection(ws as unknown as WebSocket, sock);
  t.after(async () => { await stop(); await server.close(); http.closeAllConnections(); await new Promise<void>(r => http.close(() => r())); await rm(dir, { recursive: true, force: true }); });
  http.listen(sock); await once(http, 'listening');
  const session = randomUUID(); await ws.rpc(session, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const listed = (await ws.rpc(session, 'tools/list')).result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
  assert.deepEqual(listed.map(x => x.name), ['list_spaces', 'list_tools', 'space_bash', 'space_job', 'space_write', 'call_tool']);
  assert.ok(listed.find(x => x.name === 'list_spaces')?.annotations?.readOnlyHint && listed.find(x => x.name === 'list_tools')?.annotations?.readOnlyHint);
  for (const op of ['space_bash', 'space_job', 'space_write', 'call_tool']) assert.equal(listed.find(x => x.name === op)?.annotations?.readOnlyHint, false);
  const call = (name: string, args: object) => ws.rpc(session, 'tools/call', { name, arguments: args });
  for (const [n, args] of [['create_space', { on: 'local' }], ['delete_space', { space }], ['upload', { space, path: '/tmp/a' }], ['download', { space, path: '/tmp/a' }], ['send_file', { space, path: '/tmp/a' }], ['space_bash', { space, command: '' }], ['space_bash', { space, command: 'echo\0hi' }], ['space_bash', { space, command: 'echo hi', timeout: 51 }], ['space_bash', { space, command: 'echo hi', cwd: '/tmp' }], ['space_job', { space, action: 'start', command: 'sleep 1', notify: { channel: 'qq' } }], ['space_job', { space, action: 'start', command: 'sleep 1', wake: true }], ['space_job', { space, action: 'start' }], ['space_job', { space, action: 'start', command: 'sleep 1', until: { port: 8080 } }], ['space_job', { space, action: 'start', until: { file: '/tmp/a', port: 80 } }], ['space_job', { space, action: 'list', job: 'job-1' }], ['space_job', { space, action: 'logs', job: 'job-1', follow_ms: 25001 }], ['space_job', { space, action: 'start', command: 'env', env: { 'BAD-KEY': '1' } }], ['space_job', { space, action: 'start', command: 'env', env: { OK: 'a\0b' } }], ['space_write', { space, path: '/tmp/a\0b', content: 'hi' }], ['space_write', { space, path: '/tmp/a', content: 'x'.repeat(262145) }], ['space_write', { space, path: '/tmp/a', content: '你'.repeat(90000) }], ['space_write', { space, path: '/tmp/a', content: 'hi', mode: '0644' }], ['call_tool', { space, service: 'spaces', tool: 'list_windows' }], ['call_tool', { space, service: 'driver', tool: 'bad/tool' }], ['call_tool', { space, service: 'driver', tool: 'click', arguments: ['not-object'] }]] as const) assert.ok((await call(n, args)).error, `应拒绝非法调用 ${n}`);
  assert.equal(seen.length, 0);
  for (const [n, args] of [['space_bash', { command: 'pwd' }], ['space_job', { action: 'list' }], ['space_write', { path: '/tmp/x', content: 'ok' }], ['call_tool', { service: 'driver', tool: 'get_desktop_state' }]] as const) assert.equal((await call(n, { ...args, space: 'direct:unknown:18181' })).error.data.reason, 'space_not_registered');
  assert.equal((await call('space_bash', { space, command: 'uname -a && ls' })).result.content[0].text, 'ran:uname -a && ls:timeout=30\n[exit 0]');
  assert.equal((await call('space_bash', { space, command: 'false; exit 7', timeout: 50 })).result.content[0].text, 'stderr notice\n[exit 7]');
  assert.deepEqual(JSON.parse((await call('space_job', { space, action: 'start', command: 'npm test', name: 'tests', cwd: '/work', env: { CI: '1' }, timeout: 600 })).result.content[0].text), { job: { job_id: 'job-1', action: 'start' } });
  for (const args of [{ space, action: 'start', until: { port: 8080, host: '127.0.0.1', interval: 2 } }, { space, action: 'status', job: 'job-1' }, { space, action: 'logs', job: 'job-1', offset: 0, limit: 4096, follow_ms: 25000 }, { space, action: 'cancel', job: 'job-1' }, { space, action: 'list' }]) assert.ok((await call('space_job', args)).result);
  for (const [p, c] of [['/tmp/hello.txt', 'hello'], ['/tmp/large.txt', largeContent], ['/tmp/256k.txt', 'a'.repeat(262144)], ['/tmp/esc.txt', '"\n'.repeat(131072)]] as const) assert.equal((await call('space_write', { space, path: p, content: c })).result.content[0].text, `wrote ${c.length} chars to ${p}`);
  const shot = await call('call_tool', driverArgs('get_desktop_state'));
  assert.equal((shot.result as { _meta?: unknown })._meta, undefined); assert.deepEqual(shot.result.content, [{ type: 'text', text: 'called:get_desktop_state' }, png, jpg]);
  assert.deepEqual((await call('call_tool', driverArgs('click', { x: 100, y: 200, button: 'left' }))).result.structuredContent, { ok: true, tool: 'click', echoArgs: { x: 100, y: 200, button: 'left' } });
  nextResult = { content: [png, png, png, png, png, { type: 'image', mimeType: 'image/png', data: Buffer.from('not-a-valid-png').toString('base64') }, { ...png, mimeType: 'image/jpeg' }] };
  assert.deepEqual((await call('call_tool', driverArgs('get_desktop_state', {}))).result.content, [png, png, png, png, { type: 'text', text: '[Cua 图片超出格式或大小限制，已省略]' }, { type: 'text', text: '[Cua 图片超出格式或大小限制，已省略]' }, { type: 'text', text: '[Cua 图片超出格式或大小限制，已省略]' }]);
  nextResult = { isError: true, content: [{ type: 'text', text: 'E'.repeat(5000) }] };
  const upstreamErr = await call('call_tool', driverArgs('click', { x: 1, y: 2 })); assert.ok(upstreamErr.result.isError === true && upstreamErr.result.content[0].text.length === 4000);
  nextThrow = new Error('internal socket stack trace secret_path');
  const rpcErr = await call('space_bash', { space, command: 'pwd' }); assert.ok(rpcErr.error.data.reason === 'device_operation_failed' && !JSON.stringify(rpcErr).includes('secret_path'));
});

test('配对走独立反向管理方法，旧桥与 tools/call 都不能签发设备凭据', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cua-pair-bridge-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const ws = new FixtureSocket(), old = new FixtureSocket(), stop = serveConnection(ws as unknown as WebSocket, '/unused.sock', new PairingSlots(dir, 'wss://relay.example.test')), stopOld = serveConnection(old as unknown as WebSocket, '/unused.sock');
  try {
    assert.equal((await old.rpc(randomUUID(), pairMethod, { action: 'ready' })).error.code, -32601);
    assert.deepEqual((await ws.rpc(randomUUID(), pairMethod, { action: 'ready' })).result, { status: 'ready' });
    const invitation = randomUUID(), client = 'a'.repeat(64);
    assert.equal((await ws.rpc(randomUUID(), pairMethod, { action: 'claim', invitation, client })).result.machineId, 'paired-1');
    const session = randomUUID(); ws.frame(session, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: pairMethod, arguments: { action: 'claim', invitation, client } } });
    assert.deepEqual(JSON.parse(ws.frames.at(-1)!), { session, close: true });
  } finally { await stop(); await stopOld(); }
});
