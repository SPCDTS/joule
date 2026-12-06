import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
async function call(client: Client, request: Parameters<Client['callTool']>[0]) { return CallToolResultSchema.parse(await client.callTool(request)); }
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Check } from 'typebox/value';
import { EnvironmentStatusSchema } from '../src/environment-status.ts';
import { Jobs } from '../src/jobs.ts';
import { createMcpHttpServer } from '../src/server.ts';
import { formatRunnerLog, redactRunnerText } from '../src/logger.ts';
import { parseConfig } from '../src/config.ts';
import { CALLER_META_KEY, type Backend, type Execution, type ServerConfig } from '../src/domain.ts';
test('真实官方 SDK HTTP：工具发现、结构化回执、断线续查、身份隔离、参数与认证拒绝', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'windows-mcp-http-')), calls: Execution[] = [];
  const backend: Backend = {
    async probe() { return { state: 'ready', protocolVersion: 1, helperVersion: 'test-build' }; },
    async dispatch(e) { calls.push(e); },
    async inspect() { return { state: 'succeeded', result: { exitCode: 0, stdout: '测试通过', stderr: '', truncated: false } }; },
    async stop() { return { state: 'cancelled' }; }, async closeSession() { return true; },
  };
  const config: ServerConfig = { stateDir: dir, host: '127.0.0.1', port: 7791, principals: [{ id: 'worker', tokenEnv: 'TEST_TOKEN' }], targets: [
    { kind: 'wsb', id: 'temp', memoryMb: 2048, idleTimeoutMs: 60000, maxLifetimeMs: 3600000 },
  ] };
  const jobs = new Jobs(dir, backend);
  jobs.bindTargets(config.targets);
  const server = createMcpHttpServer(config, jobs, { TEST_TOKEN: 'x'.repeat(64) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const clients: Client[] = [];
  t.after(async () => { await Promise.all(clients.map(c => c.close())); await new Promise<void>(resolve => server.close(() => resolve())); await jobs.shutdown(); await rm(dir, { recursive: true, force: true }); });
  async function connect() {
    const client = new Client({ name: 'test', version: '1' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + 'x'.repeat(64) } } })); return client;
  }
  const client = await connect();
  const catalog = await client.listTools();
  assert.ok(catalog.tools.some(tool => tool.name === 'env_close'));
  assert.equal(catalog.tools.length, 6);
  assert.equal(catalog.tools.find(tool => tool.name === 'env_status')?.annotations?.readOnlyHint, true);
  assert.ok(!catalog.tools.some(tool => /desktop|_screen|_input/.test(tool.name)));
  assert.equal((await call(client, { name: 'vm_dev_screen', arguments: {} })).isError, true);
  assert.match(catalog.tools.find(tool => tool.name === 'env_submit')!.description!, /关闭或到期后清除/);
  assert.ok(!catalog.tools.some(tool => /^(vm_|wsb_)|acquire|register/.test(tool.name)));
  const directList = await call(client, { name:'env_list', arguments:{} });
  const environments = directList.structuredContent?.environments;
  assert.ok(Array.isArray(environments));
  assert.deepEqual(environments.map(target => target.envId), ['temp']);
  const id = randomUUID(), meta = { [CALLER_META_KEY]: { scope: 'a'.repeat(64), environments: { kind: 'selected', envIds: ['temp'] } } };
  const unassigned = { [CALLER_META_KEY]: { scope: 'a'.repeat(64), environments: { kind: 'selected', envIds: [] } } };
  const hidden = await call(client, { name: 'env_list', arguments: {}, _meta: unassigned });
  assert.deepEqual(hidden.structuredContent?.environments, []);
  const listed = await call(client, { name: 'env_list', arguments: {}, _meta: meta });
  assert.deepEqual(listed.structuredContent?.environments, [{ envId: 'temp', kind: 'sandbox', workdir: 'C:\\AgentWork', instructions: '' }]);
  for (const name of ['env_status', 'env_submit', 'env_job_get', 'env_job_cancel', 'env_close']) {
    const args = name === 'env_status' ? {envId:'temp'} : name === 'env_close' ? {envId:'temp',sessionId:randomUUID()} : name === 'env_submit' ? {envId:'temp',requestId:id,script:'blocked'} : {envId:'temp',requestId:id};
    assert.equal((await call(client, {name,arguments:args,_meta:unassigned})).isError,true);
  }
  assert.equal((await call(client, {name:'env_status',arguments:{envId:'temp'},_meta:{[CALLER_META_KEY]:{scope:'a'.repeat(64)}}})).isError,true);
  assert.equal(calls.length, 0);
  const submitted = await call(client, { name: 'env_submit', arguments: { envId: 'temp', requestId: id, script: 'Write-Output 测试' }, _meta: meta });
  assert.equal(submitted.isError, undefined); assert.equal(submitted.structuredContent?.state, 'queued');
  const environment = await call(client, { name: 'env_status', arguments: { envId: 'temp' }, _meta: meta });
  assert.equal(environment.isError, undefined);
  assert.deepEqual(environment.structuredContent?.readiness, { state: 'ready', protocolVersion: 1, helperVersion: 'test-build' });
  const snapshot = environment.structuredContent;
  assert.ok(Check(EnvironmentStatusSchema, snapshot));
  assert.equal(snapshot.queue.busy, true); assert.equal(snapshot.queue.queued, 1);
  assert.equal(typeof snapshot.queue.oldestQueuedAt, 'number'); assert.equal(snapshot.queue.current, null);
  assert.equal(calls.length, 0);
  const session = submitted.structuredContent?.sessionId; assert.equal(typeof session, 'string');
  await client.close(); await jobs.tick(); assert.equal(calls.length, 1);
  const second = await connect();
  const queried = await call(second, { name: 'env_job_get', arguments: { envId: 'temp', requestId: id }, _meta: meta });
  assert.equal(queried.structuredContent?.state, 'succeeded'); assert.equal(queried.structuredContent?.sessionId, session);
  const replay = await call(second, { name: 'env_submit', arguments: { envId: 'temp', requestId: id, script: 'Write-Output 测试' }, _meta: meta });
  assert.equal(replay.structuredContent?.jobId, submitted.structuredContent?.jobId); assert.equal(calls.length, 1);
  const foreign = await call(second, { name: 'env_job_get', arguments: { envId: 'temp', requestId: id }, _meta: { [CALLER_META_KEY]: { scope: 'b'.repeat(64), environments: { kind: 'selected', envIds: ['temp'] } } } });
  assert.equal(foreign.isError, true);
  const forged = await call(second, { name: 'env_job_get', arguments: { envId: 'temp', requestId: id, scope: 'a'.repeat(64) } });
  assert.equal(forged.isError, true);
  const changed = await call(second, { name: 'env_submit', arguments: { envId: 'temp', requestId: id, script: 'other' }, _meta: meta });
  assert.equal(changed.isError, true);
  const invalidMeta = await call(second, { name: 'env_job_get', arguments: { envId: 'temp', requestId: id }, _meta: { [CALLER_META_KEY]: { scope: '' } } });
  assert.equal(invalidMeta.isError, true);
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  const headers = { Authorization: 'Bearer ' + 'x'.repeat(64), 'Content-Type': 'application/json' };
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://attacker.example' }, body: '{}' })).status, 403);
  const badHost = await new Promise<number>(resolve => { const req = request(url, { method: 'POST', headers: { ...headers, Host: 'attacker.example' } }, res => { res.resume(); resolve(res.statusCode!); }); req.end('{}'); });
  assert.equal(badHost, 403);
  assert.equal((await fetch(url, { headers })).status, 405);
  assert.equal((await fetch(url, { method: 'POST', headers, body: '{' })).status, 400);
  const healthzUrl = new URL(`http://127.0.0.1:${address.port}/healthz`);
  const hz = await fetch(healthzUrl);
  assert.equal(hz.status, 200);
  assert.match(hz.headers.get('cache-control') ?? '', /no-store/);
  const hzBody = await hz.json() as { ok: boolean; pid: number; sessions: { open: number }; queue: { queued: number } };
  assert.equal(hzBody.ok, true);
  assert.equal(typeof hzBody.pid, 'number');
  assert.equal((await fetch(healthzUrl, { method: 'POST' })).status, 405);
  assert.equal((await fetch(healthzUrl, { headers: { Origin: 'https://attacker.example' } })).status, 403);
  const badHealthHost = await new Promise<number>(resolve => { const req = request(healthzUrl, { method: 'GET', headers: { Host: 'attacker.example' } }, res => { res.resume(); resolve(res.statusCode!); }); req.end(); });
  assert.equal(badHealthHost, 403);
});
test('Runner 结构化日志输出单行 JSONL 并脱敏高危凭据', () => {
  const token = 'sk-proj-' + 'Z'.repeat(24);
  const redacted = redactRunnerText(`Authorization: Bearer ${token} password=mysecret`);
  assert.ok(!redacted.includes(token));
  assert.ok(!redacted.includes('mysecret'));
  const line = formatRunnerLog({ level: 'error', event: 'wsb_cli_failed', sessionId: 's-1', code: 'wsb_cli_failed', detail: { stderrTail: `api_key="${token}"` } }, 12345);
  const parsed = JSON.parse(line) as { ts: number; level: string; event: string; detail: { stderrTail: string } };
  assert.equal(parsed.ts, 12345);
  assert.equal(parsed.level, 'error');
  assert.ok(!parsed.detail.stderrTail.includes(token));
});
test('配置只启用临时 WSB，拒绝退役目标或未声明字段', () => {
  const valid = { stateDir: path.resolve('state'), host: '127.0.0.1', port: 7791, principals: [{ id: 'owner', tokenEnv: 'TOKEN' }], targets: [{ kind: 'wsb', id: 'temp', memoryMb: 2048, idleTimeoutMs: 60000, maxLifetimeMs: 60000 }] };
  assert.equal(parseConfig(valid).targets[0]?.kind, 'wsb');
  assert.throws(() => parseConfig({ ...valid, dataDir: 'D:\\sandbox-data' }), /invalid_windows_mcp_config/);
  assert.throws(() => parseConfig({ ...valid, host: '0.0.0.0' }), /invalid_windows_mcp_config/);
  assert.throws(() => parseConfig({ ...valid, targets: [...valid.targets, ...valid.targets] }), /duplicate_id/);
  const vm = { kind: 'hyperv', id: 'dev', vmId: randomUUID(), credentialPath: path.resolve('secret.xml'), guestWorkdir: 'C:\\AgentWork' };
  assert.throws(() => parseConfig({ ...valid, targets: [vm, ...valid.targets] }), /invalid_windows_mcp_config/);
  assert.throws(() => parseConfig({ ...valid, targets: [vm] }), /invalid_windows_mcp_config/);
  assert.throws(() => parseConfig({ ...valid, targets: [{ ...valid.targets[0], drainOnly: true }] }), /invalid_windows_mcp_config/);
});
