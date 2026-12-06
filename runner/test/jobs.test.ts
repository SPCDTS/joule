import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Backend, Execution, ExecutionStatus, Target } from '../src/config.ts';
import { COMPLETED_DETAILS_RETENTION_MS, Jobs } from '../src/jobs.ts';

const subject = { principal: 'test', scope: 'a'.repeat(64) }, wsb: Target = { kind: 'wsb', id: 'temp', memoryMb: 2048, idleTimeoutMs: 60000, maxLifetimeMs: 3600000 };
const command = { kind: 'powershell' as const, script: 'Get-Date', timeoutMs: 120000 }, success: ExecutionStatus = { state: 'succeeded', result: { exitCode: 0, stdout: 'ok', stderr: '', truncated: false } };

function fake() {
  const calls: Execution[] = [], stopped: string[] = [], closed: string[] = [], states = new Map<string, ExecutionStatus>(); let closeConfirmed = true;
  const backend: Backend = {
    async dispatch(e) { calls.push(e); states.set(e.id, { state: 'running' }); },
    async inspect(e) { return states.get(e.id) ?? { state: 'unknown', error: 'missing_evidence' }; },
    async stop(e) { stopped.push(e.id); return states.get(e.id)?.state === 'unknown' ? { state: 'unknown', error: 'stop_not_confirmed' } : { state: 'cancelled' }; },
    async closeSession(id) { closed.push(id); if (closeConfirmed) for (const e of calls) if (e.sessionId === id && ['unknown', 'running'].includes(states.get(e.id)?.state ?? 'unknown')) states.set(e.id, { state: 'cancelled' }); return closeConfirmed; },
  };
  return { backend, calls, stopped, closed, states, setClose(v: boolean) { closeConfirmed = v; } };
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'windows-mcp-jobs-')), f = fake(); let now = 1000, jobs = new Jobs(dir, f.backend, () => now);
  t.after(async () => { await jobs.shutdown(); await rm(dir, { recursive: true, force: true }); });
  return { f, dir, get jobs() { return jobs; }, time(v: number) { now = v; }, async restart() { await jobs.shutdown(); jobs = new Jobs(dir, f.backend, () => now); } };
}

test('持久请求去重、冲突与重启只查证据，不重新执行', async t => {
  const x = await fixture(t), id = randomUUID(), first = x.jobs.submit(subject, wsb, id, command); await x.jobs.tick();
  assert.equal(x.f.calls.length, 1); assert.equal(x.jobs.submit(subject, wsb, id, command).jobId, first.jobId);
  assert.throws(() => x.jobs.submit(subject, wsb, id, { ...command, script: 'Remove-Item x' }), /request_id_conflict/);
  await x.restart(); await x.jobs.tick(); assert.equal(x.f.calls.length, 1);
  x.f.states.set(first.jobId, success); await x.jobs.tick();
  assert.equal(x.jobs.get(subject, wsb, id).state, 'succeeded'); assert.equal(x.jobs.submit(subject, wsb, id, command).state, 'succeeded');
});

test('WSB 首提交丢回包可找回 session，去重先于容量检查，关闭后仍保留收据', async t => {
  const x = await fixture(t), id = randomUUID(), first = x.jobs.submit(subject, wsb, id, command);
  assert.ok(first.sessionId); assert.equal(x.jobs.submit(subject, wsb, id, command).sessionId, first.sessionId); assert.equal(x.jobs.get(subject, wsb, id).sessionId, first.sessionId);
  assert.throws(() => x.jobs.submit(subject, wsb, randomUUID(), command), /wsb_busy/);
  await x.jobs.tick(); x.f.states.set(first.jobId, success); await x.jobs.tick();
  const next = x.jobs.submit(subject, wsb, randomUUID(), command, first.sessionId); await x.jobs.tick();
  assert.equal(x.f.calls[1]?.sessionId, first.sessionId); assert.equal(x.jobs.close(subject, wsb, first.sessionId).state, 'closing');
  await x.jobs.tick(); assert.equal(x.jobs.close(subject, wsb, first.sessionId).state, 'closed');
  assert.equal(x.jobs.get(subject, wsb, next.requestId).state, 'cancelled'); assert.equal(x.jobs.submit(subject, wsb, id, command).sessionId, first.sessionId);
});

test('跨 principal/scope/target 不泄露或接管任务和 session', async t => {
  const x = await fixture(t), id = randomUUID(), first = x.jobs.submit(subject, wsb, id, command);
  for (const other of [{ ...subject, scope: 'b'.repeat(64) }, { ...subject, principal: 'other' }]) {
    assert.throws(() => x.jobs.get(other, wsb, id), /job_not_found/); assert.throws(() => x.jobs.cancel(other, wsb, id), /job_not_found/);
    assert.throws(() => x.jobs.close(other, wsb, first.sessionId!), /session_not_found/); assert.throws(() => x.jobs.submit(other, wsb, randomUUID(), command, first.sessionId), /session_unavailable/);
  }
  assert.throws(() => x.jobs.get(subject, { ...wsb, id: 'other' }, id), /job_not_found/);
});

test('unknown 保留执行槽位，取消必须得到真实停止证据', async t => {
  const x = await fixture(t), id = randomUUID(), first = x.jobs.submit(subject, wsb, id, command); await x.jobs.tick();
  x.f.states.set(first.jobId, { state: 'unknown', error: 'missing_receipt' }); await x.jobs.tick(); assert.equal(x.jobs.get(subject, wsb, id).state, 'unknown');
  const second = x.jobs.submit(subject, wsb, randomUUID(), command, first.sessionId); await x.jobs.tick();
  assert.equal(x.f.calls.length, 1); assert.equal(x.jobs.get(subject, wsb, second.requestId).state, 'queued');
  x.f.setClose(false); x.jobs.cancel(subject, wsb, id); await x.jobs.tick(); assert.equal(x.jobs.get(subject, wsb, id).state, 'cancelling');
  assert.throws(() => x.jobs.submit(subject, wsb, randomUUID(), command), /wsb_busy/); assert.throws(() => x.jobs.submit(subject, wsb, randomUUID(), command, first.sessionId), /session_unavailable/);
  x.f.setClose(true); await x.jobs.tick(); assert.equal(x.jobs.get(subject, wsb, id).state, 'cancelled'); assert.equal(x.f.calls.length, 1);
});

test('WSB 队列过期、截止关闭、空闲 TTL、派发异常与独立排队期限', async t => {
  const x = await fixture(t), first = x.jobs.submit(subject, wsb, randomUUID(), command), second = x.jobs.submit(subject, wsb, randomUUID(), { ...command, timeoutMs: 1000 }, first.sessionId);
  await x.jobs.tick(); assert.equal(x.f.calls.length, 1); x.time(5000); await x.jobs.tick();
  assert.equal(x.jobs.get(subject, wsb, first.requestId).state, 'running'); assert.equal(x.jobs.get(subject, wsb, second.requestId).state, 'cancelled');
  x.time(122000); await x.jobs.tick(); await x.jobs.tick();
  assert.equal(x.jobs.get(subject, wsb, first.requestId).state, 'cancelled'); assert.deepEqual(x.f.stopped, [first.jobId]); assert.deepEqual(x.f.closed, [first.sessionId]);

  const x2 = await fixture(t), f2 = x2.jobs.submit(subject, wsb, randomUUID(), command); await x2.jobs.tick();
  x2.f.states.set(f2.jobId, success); await x2.jobs.tick(); await x2.restart();
  x2.time(62000); await x2.jobs.tick(); assert.deepEqual(x2.f.closed, [f2.sessionId]); assert.equal(x2.jobs.close(subject, wsb, f2.sessionId!).state, 'closed');

  const x3 = await fixture(t); x3.f.backend.dispatch = async e => { x3.f.calls.push(e); throw new Error('connection_lost'); };
  const f3 = x3.jobs.submit(subject, wsb, randomUUID(), command); await x3.jobs.tick();
  assert.equal(x3.jobs.get(subject, wsb, f3.requestId).state, 'unknown'); await x3.restart(); await x3.jobs.tick(); assert.equal(x3.f.calls.length, 1);
});

test('终态正文在线归档后保留去重和退出摘要，超过旧总量限制仍接收新任务', async t => {
  const x = await fixture(t), id = randomUUID(), first = x.jobs.submit(subject, wsb, id, command);
  await x.jobs.tick(); x.f.states.set(first.jobId, success); await x.jobs.tick();
  assert.equal(x.jobs.get(subject, wsb, id).result?.stdout, 'ok');
  const before = (await x.jobs.status(subject, wsb)).ledger;
  assert.ok(before.jobs === 1 && before.retainedPayloads === 1 && before.databaseBytes > 0 && before.allocatedBytes > 0 && before.reusableBytes >= 0 && before.reusableBytes <= before.allocatedBytes && before.walBytes >= 0);
  x.time(COMPLETED_DETAILS_RETENTION_MS + 2000); await x.jobs.tick();
  const archived = x.jobs.get(subject, wsb, id), after = (await x.jobs.status(subject, wsb)).ledger;
  assert.ok(archived.details === 'archived' && after.jobs === 1 && after.retainedPayloads === 0 && archived.result === undefined);
  assert.deepEqual(archived.resultSummary, { exitCode: 0, truncated: false });
  assert.equal(x.jobs.submit(subject, wsb, id, command).jobId, first.jobId);
  assert.throws(() => x.jobs.submit(subject, wsb, id, { ...command, script: 'changed' }), /request_id_conflict/);
  const db = new DatabaseSync(path.join(x.dir, 'jobs.sqlite'));
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_payloads').get()?.n, 0);
    db.exec(`WITH RECURSIVE counter(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM counter WHERE n<4096) INSERT INTO jobs(id,principal,scope,target,request_id,fingerprint,execution,phase,status,created,finished) SELECT printf('00000000-0000-0000-0001-%012d',n),principal,scope,target,printf('00000000-0000-0000-0002-%012d',n),fingerprint,execution,phase,status,created,finished FROM counter CROSS JOIN (SELECT * FROM jobs LIMIT 1)`);
  } finally { db.close(); }
  await x.restart(); assert.equal(x.jobs.get(subject, wsb, id).details, 'archived');
  const next = x.jobs.submit(subject, wsb, randomUUID(), command); await x.jobs.tick();
  assert.equal(x.jobs.get(subject, wsb, next.requestId).state, 'running'); assert.equal(x.f.calls.length, 2);
});

test('执行桥阻塞时状态不排队，暴露 session 收口证据与 archiveCompleted 触发 pruneExpired', { timeout: 3000 }, async t => {
  const x = await fixture(t), gate = Promise.withResolvers<void>(), pruned: number[] = [];
  x.f.backend.dispatch = async e => { x.f.calls.push(e); await gate.promise; };
  x.f.backend.probe = async () => ({ state: 'ready', protocolVersion: 1, helperVersion: 'test-build' });
  x.f.backend.inspectSession = async () => ({ claim: 'helper', receipt: 'started', closingSinceMs: null });
  x.f.backend.pruneExpired = async c => { pruned.push(c); return 1; };
  const first = x.jobs.submit(subject, wsb, randomUUID(), command), pending = x.jobs.tick(), second = x.jobs.submit(subject, wsb, randomUUID(), command, first.sessionId);
  try {
    const status = await x.jobs.status(subject, wsb), foreign = await x.jobs.status({ ...subject, scope: 'other' }, wsb);
    assert.ok(status.readiness.state === 'ready' && status.queue.busy === true && status.queue.current?.jobId === first.jobId && status.queue.queued === 1 && status.queue.oldestQueuedAt === 1000);
    assert.deepEqual(status.session, { state: 'open', closingSinceMs: null, claim: 'helper', receipt: 'started' });
    assert.deepEqual(foreign.queue, { busy: true, current: null, queued: 0, oldestQueuedAt: null }); assert.equal(foreign.lastError, null);
    assert.ok(status.ledger.jobs === 2 && status.ledger.retainedPayloads === 2 && foreign.ledger.jobs === 0 && foreign.ledger.databaseBytes === status.ledger.databaseBytes && !JSON.stringify(foreign).includes(first.jobId));
    assert.equal(x.jobs.get(subject, wsb, second.requestId).state, 'queued');
  } finally { gate.resolve(); await pending; }
  x.f.backend.probe = async () => ({ state: 'unavailable', error: 'probe_offline' });
  const offline = await x.jobs.status(subject, wsb);
  assert.ok(offline.readiness.state === 'unavailable' && offline.queue.current?.error === 'missing_evidence' && offline.lastError?.jobId === first.jobId);
  assert.equal((await x.jobs.status({ principal: 'other', scope: subject.scope }, wsb)).lastError, null);
  assert.equal(x.jobs.close(subject, wsb, first.sessionId!).state, 'closing'); await x.jobs.tick();
  assert.equal((await x.jobs.status(subject, wsb)).session, null);
  x.time(1000 + COMPLETED_DETAILS_RETENTION_MS + 1); x.jobs.archiveCompleted(); assert.equal(pruned.at(-1), 1001);
});
