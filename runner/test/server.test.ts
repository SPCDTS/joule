import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { Check } from 'typebox/value';
import { atomicJson, CALLER_META_KEY, EnvironmentStatusSchema, formatRunnerLog, parseConfig, readJson, redactRunnerText, type Backend, type Execution, type ServerConfig } from '../src/config.ts';
import { acquireServiceLock, Jobs } from '../src/jobs.ts';
import { createMcpHttpServer } from '../src/server.ts';

const call = async (client: Client, req: Parameters<Client['callTool']>[0]) => CallToolResultSchema.parse(await client.callTool(req));

test('真实官方 SDK HTTP：工具发现、结构化回执、断线续查、身份隔离、参数与认证拒绝', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'windows-mcp-http-')), calls: Execution[] = [];
  const backend: Backend = { async probe() { return { state: 'ready', protocolVersion: 1, helperVersion: 'test-build' }; }, async dispatch(e) { calls.push(e); }, async inspect() { return { state: 'succeeded', result: { exitCode: 0, stdout: '测试通过', stderr: '', truncated: false } }; }, async stop() { return { state: 'cancelled' }; }, async closeSession() { return true; } };
  const config: ServerConfig = { stateDir: dir, host: '127.0.0.1', port: 7791, principals: [{ id: 'worker', tokenEnv: 'TEST_TOKEN' }], targets: [{ kind: 'wsb', id: 'temp', memoryMb: 2048, idleTimeoutMs: 60000, maxLifetimeMs: 3600000 }] };
  const jobs = new Jobs(dir, backend); jobs.bindTargets(config.targets);
  const server = createMcpHttpServer(config, jobs, { TEST_TOKEN: 'x'.repeat(64) }); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`), clients: Client[] = [];
  t.after(async () => { await Promise.all(clients.map(c => c.close())); await new Promise<void>(r => server.close(() => r())); await jobs.shutdown(); await rm(dir, { recursive: true, force: true }); });
  async function connect() { const c = new Client({ name: 'test', version: '1' }); clients.push(c); await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + 'x'.repeat(64) } } })); return c; }
  const client = await connect(), catalog = await client.listTools();
  assert.ok(catalog.tools.some(t => t.name === 'env_close') && catalog.tools.length === 6 && catalog.tools.find(t => t.name === 'env_status')?.annotations?.readOnlyHint === true);
  assert.ok(!catalog.tools.some(t => /desktop|_screen|_input|^(vm_|wsb_)|acquire|register/.test(t.name)));
  assert.equal((await call(client, { name: 'vm_dev_screen', arguments: {} })).isError, true);
  assert.match(catalog.tools.find(t => t.name === 'env_submit')!.description!, /关闭或到期后清除/);
  assert.deepEqual(((await call(client, { name: 'env_list', arguments: {} })).structuredContent?.environments as { envId: string }[]).map(t => t.envId), ['temp']);
  const id = randomUUID(), meta = { [CALLER_META_KEY]: { scope: 'a'.repeat(64), environments: { kind: 'selected', envIds: ['temp'] } } }, unassigned = { [CALLER_META_KEY]: { scope: 'a'.repeat(64), environments: { kind: 'selected', envIds: [] } } };
  assert.deepEqual((await call(client, { name: 'env_list', arguments: {}, _meta: unassigned })).structuredContent?.environments, []);
  assert.deepEqual((await call(client, { name: 'env_list', arguments: {}, _meta: meta })).structuredContent?.environments, [{ envId: 'temp', kind: 'sandbox', workdir: 'C:\\AgentWork', instructions: '' }]);
  for (const name of ['env_status', 'env_submit', 'env_job_get', 'env_job_cancel', 'env_close']) {
    const args = name === 'env_status' ? { envId: 'temp' } : name === 'env_close' ? { envId: 'temp', sessionId: randomUUID() } : name === 'env_submit' ? { envId: 'temp', requestId: id, script: 'blocked' } : { envId: 'temp', requestId: id };
    assert.equal((await call(client, { name, arguments: args, _meta: unassigned })).isError, true);
  }
  assert.equal((await call(client, { name: 'env_status', arguments: { envId: 'temp' }, _meta: { [CALLER_META_KEY]: { scope: 'a'.repeat(64) } } })).isError, true); assert.equal(calls.length, 0);
  const submitted = await call(client, { name: 'env_submit', arguments: { envId: 'temp', requestId: id, script: 'Write-Output 测试' }, _meta: meta });
  assert.equal(submitted.isError, undefined); assert.equal(submitted.structuredContent?.state, 'queued');
  const envRes = await call(client, { name: 'env_status', arguments: { envId: 'temp' }, _meta: meta });
  assert.deepEqual(envRes.structuredContent?.readiness, { state: 'ready', protocolVersion: 1, helperVersion: 'test-build' });
  assert.ok(Check(EnvironmentStatusSchema, envRes.structuredContent) && envRes.structuredContent.queue.busy === true && envRes.structuredContent.queue.queued === 1 && envRes.structuredContent.queue.current === null);
  assert.equal(typeof submitted.structuredContent?.sessionId, 'string');
  await client.close(); await jobs.tick(); assert.equal(calls.length, 1);
  const second = await connect();
  assert.equal((await call(second, { name: 'env_job_get', arguments: { envId: 'temp', requestId: id }, _meta: meta })).structuredContent?.state, 'succeeded');
  assert.equal((await call(second, { name: 'env_submit', arguments: { envId: 'temp', requestId: id, script: 'Write-Output 测试' }, _meta: meta })).structuredContent?.jobId, submitted.structuredContent?.jobId);
  assert.equal(calls.length, 1);
  assert.equal((await call(second, { name: 'env_job_get', arguments: { envId: 'temp', requestId: id }, _meta: { [CALLER_META_KEY]: { scope: 'b'.repeat(64), environments: { kind: 'selected', envIds: ['temp'] } } } })).isError, true);
  assert.equal((await call(second, { name: 'env_job_get', arguments: { envId: 'temp', requestId: id, scope: 'a'.repeat(64) } })).isError, true);
  assert.equal((await call(second, { name: 'env_submit', arguments: { envId: 'temp', requestId: id, script: 'other' }, _meta: meta })).isError, true);
  assert.equal((await call(second, { name: 'env_job_get', arguments: { envId: 'temp', requestId: id }, _meta: { [CALLER_META_KEY]: { scope: '' } } })).isError, true);
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  const headers = { Authorization: 'Bearer ' + 'x'.repeat(64), 'Content-Type': 'application/json' };
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://attacker.example' }, body: '{}' })).status, 403);
  assert.equal(await new Promise<number>(r => { const req = request(url, { method: 'POST', headers: { ...headers, Host: 'attacker.example' } }, res => { res.resume(); r(res.statusCode!); }); req.end('{}'); }), 403);
  assert.equal((await fetch(url, { headers })).status, 405); assert.equal((await fetch(url, { method: 'POST', headers, body: '{' })).status, 400);
  const healthzUrl = new URL(`http://127.0.0.1:${address.port}/healthz`), hz = await fetch(healthzUrl);
  assert.equal(hz.status, 200); assert.match(hz.headers.get('cache-control') ?? '', /no-store/);
  const hzBody = await hz.json() as { ok: boolean; pid: number }; assert.ok(hzBody.ok === true && typeof hzBody.pid === 'number');
  assert.equal((await fetch(healthzUrl, { method: 'POST' })).status, 405); assert.equal((await fetch(healthzUrl, { headers: { Origin: 'https://attacker.example' } })).status, 403);
  assert.equal(await new Promise<number>(r => { const req = request(healthzUrl, { method: 'GET', headers: { Host: 'attacker.example' } }, res => { res.resume(); r(res.statusCode!); }); req.end(); }), 403);
});

test('Runner 结构化日志脱敏、原子 journal、配置校验与服务锁', async t => {
  const token = 'sk-proj-' + 'Z'.repeat(24), redacted = redactRunnerText(`Authorization: Bearer ${token} password=mysecret`);
  assert.ok(!redacted.includes(token) && !redacted.includes('mysecret'));
  const parsed = JSON.parse(formatRunnerLog({ level: 'error', event: 'wsb_cli_failed', sessionId: 's-1', code: 'wsb_cli_failed', detail: { stderrTail: `api_key="${token}"` } }, 12345));
  assert.ok(parsed.ts === 12345 && !parsed.detail.stderrTail.includes(token));
  const valid = { stateDir: path.resolve('state'), host: '127.0.0.1', port: 7791, principals: [{ id: 'owner', tokenEnv: 'TOKEN' }], targets: [{ kind: 'wsb', id: 'temp', memoryMb: 2048, idleTimeoutMs: 60000, maxLifetimeMs: 60000 }] };
  assert.equal(parseConfig(valid).targets[0]?.kind, 'wsb');
  for (const bad of [{ ...valid, dataDir: 'D:\\sandbox-data' }, { ...valid, host: '0.0.0.0' }, { ...valid, targets: [{ kind: 'hyperv', id: 'dev', vmId: randomUUID(), credentialPath: path.resolve('secret.xml'), guestWorkdir: 'C:\\AgentWork' }] }, { ...valid, targets: [{ ...valid.targets[0], drainOnly: true }] }]) assert.throws(() => parseConfig(bad), /invalid_windows_mcp_config/);
  assert.throws(() => parseConfig({ ...valid, targets: [...valid.targets, ...valid.targets] }), /duplicate_id/);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'windows-mcp-util-'));
  let child: ReturnType<typeof spawn> | undefined, closed: Promise<unknown[]> | undefined;
  t.after(async () => { if (child && child.exitCode === null) { child.kill(); await closed; } await rm(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'journal.json');
  await atomicJson(file, { text: '中文', state: 'started' }); await atomicJson(file, { text: '中文结果', state: 'finished' });
  assert.deepEqual(await readJson(file), { text: '中文结果', state: 'finished' }); assert.deepEqual(await readdir(dir), ['journal.json']);
  const moduleUrl = new URL('../src/jobs.ts', import.meta.url).href;
  child = spawn(process.execPath, ['--input-type=module', '-e', `import { acquireServiceLock } from ${JSON.stringify(moduleUrl)}; const hold = acquireServiceLock(process.argv[1]); console.log('ready'); setInterval(() => void hold, 1000);`, dir], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  closed = once(child, 'close');
  assert.match(String((await once(child.stdout!, 'data'))[0]), /ready/); assert.throws(() => { const r = acquireServiceLock(dir); r(); }, /service_lock_unavailable/);
  child.kill(); await closed;
  const release = acquireServiceLock(dir);
  try { assert.throws(() => { const r = acquireServiceLock(dir); r(); }, /service_lock_unavailable/); } finally { release(); release(); }
  acquireServiceLock(dir)();
});
