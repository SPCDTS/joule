import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { atomicJson, readJson, type Execution, type ExecutionStatus, type Target } from "../src/config.ts";
import { evidence, executionFiles, GuestInput, Marker, MAX_SHELL_OUTPUT_CHARS, MAX_WSB_RESULT_BYTES, parse, pruneExpiredWsbSessions, runWsbExecution, runWsbGuardian, SessionIntent, sessionFiles, StartReceipt, WsbBackend, wsbSessionDir, type NativeWsb } from "../src/wsb.ts";

const unowned = randomUUID(), defer = () => Promise.withResolvers<void>();
const target: Target = { kind: "wsb", id: "wsb", memoryMb: 4096, idleTimeoutMs: 60000, maxLifetimeMs: 60000 };
const task = (sessionId: string, script = "Get-Location", timeoutMs = 20000): Execution => ({ id: randomUUID(), requestId: randomUUID(), subject: { principal: "owner", scope: "test" }, target, sessionId, command: { kind: "powershell", script, timeoutMs }, deadline: Date.now() + timeoutMs });

class Sandbox implements NativeWsb {
  readonly running = new Set<string>([unowned]); readonly starts: Array<{ id: string; xml: string }> = [];
  readonly stops: string[] = []; readonly shares = new Map<string, { id: string; host: string; writable: boolean }>(); readonly executions: string[] = [];
  startGate?: Promise<void>; runGate?: Promise<void>; failList = false; failStop = false;
  mode: "normal" | "replace" | "oversize" | "wrong-id" = "normal";
  customResult?: { stdout: string; stderr: string; truncated?: boolean };
  async start(id: string, xml: string) { this.starts.push({ id, xml }); await this.startGate; this.running.add(id); }
  async list() { if (this.failList) throw new Error("list unavailable"); return [...this.running]; }
  async stop(id: string) { this.stops.push(id); if (this.failStop) throw new Error("stop unavailable"); this.running.delete(id); }
  async share(id: string, host: string, guest: string, writable: boolean) { assert.ok(this.running.has(id)); this.shares.set(guest, { id, host, writable }); }
  async exec(id: string, input: string, output: string) {
    assert.ok(this.running.has(id)); this.executions.push(id); await this.runGate;
    if (!this.running.has(id)) throw new Error("sandbox was stopped");
    const mapped = (f: string, w: boolean) => { const s = this.shares.get(path.win32.dirname(f)); assert.ok(s?.id === id && s.writable === w); return path.join(s.host, path.win32.basename(f)); };
    const job = parse(GuestInput, await readJson(mapped(input, false))), result = mapped(output, true);
    if (this.mode === "replace") await fs.rename(result, result + ".preopened");
    if (this.mode === "oversize") return void await fs.writeFile(result, "X".repeat(200000));
    await fs.writeFile(result, JSON.stringify({ id: this.mode === "wrong-id" ? randomUUID() : job.id, result: { exitCode: 7, stdout: this.customResult?.stdout ?? job.script, stderr: this.customResult?.stderr ?? "", truncated: this.customResult?.truncated ?? false } }), "utf8");
  }
}

async function until<T>(probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (const deadline = Date.now() + 8000; Date.now() < deadline; await delay(20)) { const v = await probe(); if (v !== undefined) return v; }
  throw new Error("wsb test observation deadline");
}

async function fixture(t: TestContext, { beforeExecute, dropExecution = false }: { beforeExecute?: Promise<void>; dropExecution?: boolean } = {}) {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "wsb-mcp-test-")), native = new Sandbox(), sessions = new Set<string>(), helpers: Promise<void>[] = [];
  const create = () => new WsbBackend(state, { native, stage: async r => { await fs.mkdir(r); }, launch: async req => { if (req.role === "execute" && dropExecution) return; helpers.push((async () => { if (req.role === "guard") await runWsbGuardian(req.dir, native); else { await beforeExecute; await runWsbExecution(req.dir, req.id, native); } })()); } });
  const backend = create(), session = () => { const id = randomUUID(); sessions.add(id); return id; };
  t.after(async () => { for (const id of sessions) assert.equal(await backend.closeSession(id), true); await Promise.all(helpers); assert.deepEqual([...native.running], [unowned]); const abs = await fs.realpath(state); assert.equal(abs, path.join(await fs.realpath(os.tmpdir()), path.basename(state))); await fs.rm(abs, { recursive: true, force: true }); });
  return { backend, create, dir: (id: string) => wsbSessionDir(state, id), native, session };
}

const succeeded = async (backend: WsbBackend, execution: Execution): Promise<ExecutionStatus> => { await backend.dispatch(execution); return until(async () => { const r = await backend.inspect(execution); return r.state === "running" ? undefined : r; }); };

test("同一会话复用原生 UUID，重建后读取收据，重复派发只执行一次", async t => {
  const f = await fixture(t), session = f.session(), first = task(session, "中文 $env:HOST_SECRET");
  assert.deepEqual(await succeeded(f.backend, first), { state: "succeeded", result: { exitCode: 7, stdout: "中文 $env:HOST_SECRET", stderr: "", truncated: false } });
  const restarted = f.create(); await restarted.dispatch(first);
  assert.equal((await restarted.inspect(first)).state, "succeeded"); assert.equal((await succeeded(restarted, task(session))).state, "succeeded");
  assert.equal(f.native.starts.length, 1); assert.deepEqual(f.native.executions, [f.native.starts[0].id, f.native.starts[0].id]);
  assert.match(f.native.starts[0].xml, /<SandboxFolder>C:\\AgentRuntime<\/SandboxFolder><ReadOnly>true/); assert.match(f.native.starts[0].xml, /<ClipboardRedirection>Disable/);
  assert.doesNotMatch(f.native.starts[0].xml, /AgentWork|AgentCache|sandbox-data|HOST_SECRET/); assert.deepEqual([...f.native.shares.values()].map(r => r.writable), [false, true, false, true]);
  assert.equal(await restarted.closeSession(session), true); assert.equal(await restarted.closeSession(session), true);
  assert.equal((await succeeded(restarted, task(f.session()))).state, "succeeded"); assert.notEqual(f.native.starts[1].id, f.native.starts[0].id); assert.ok(!f.native.stops.includes(unowned));
});

test("启动尚未返回时空 list 不确认取消，迟到实例仍会按原生 UUID 回收", async t => {
  const f = await fixture(t), gate = defer(); f.native.startGate = gate.promise;
  const execution = task(f.session()); await f.backend.dispatch(execution);
  try { await until(() => f.native.starts[0]); assert.deepEqual(await f.create().stop(execution), { state: "unknown", error: "wsb_stop_unconfirmed" }); assert.deepEqual(f.native.stops, []); } finally { gate.resolve(); }
  assert.deepEqual(await until(async () => { const s = await f.create().stop(execution); return s.state === "unknown" ? undefined : s; }), { state: "cancelled" });
  assert.deepEqual(f.native.executions, []); assert.deepEqual([...f.native.running], [unowned]);
});

test("启动助手拿到原生启动权前取消，迟到助手无法启动实例", async t => {
  const gate = defer(), f = await fixture(t, { beforeExecute: gate.promise }), execution = task(f.session());
  await f.backend.dispatch(execution); try { assert.deepEqual(await f.backend.stop(execution), { state: "cancelled" }); } finally { gate.resolve(); }
  await delay(50); assert.deepEqual(f.native.starts, []);
});

test("list 和 stop 出错时保留清理状态，确认实例停止后才能取消", async t => {
  const f = await fixture(t), gate = defer(); f.native.runGate = gate.promise;
  const execution = task(f.session()); await f.backend.dispatch(execution);
  try {
    const owned = await until(() => f.native.executions[0]);
    f.native.failList = true; assert.equal((await f.backend.stop(execution)).state, "unknown"); assert.ok(f.native.running.has(owned));
    f.native.failList = false; f.native.failStop = true; assert.equal((await f.backend.stop(execution)).state, "unknown"); assert.ok(f.native.running.has(owned));
    f.native.failStop = false; assert.deepEqual(await f.backend.stop(execution), { state: "cancelled" }); assert.ok(!f.native.running.has(owned));
  } finally { f.native.failList = f.native.failStop = false; gate.resolve(); }
});

test("缺少独立助手心跳时恢复报告未知，重复派发不会重放", async t => {
  const f = await fixture(t, { dropExecution: true }), session = f.session(), execution = task(session);
  await f.backend.dispatch(execution);
  await atomicJson(executionFiles(f.dir(session), execution.id).request, { deadline: execution.deadline, preparedAt: Date.now() - 6000 });
  const recovered = f.create(); assert.deepEqual(await recovered.inspect(execution), { state: "unknown", error: "wsb_helper_unreachable" });
  await recovered.dispatch(execution); assert.deepEqual(f.native.starts, []); assert.deepEqual(await recovered.stop(execution), { state: "cancelled" });
});

test("拒绝结果替换、超限和不匹配的执行 ID", async t => {
  const f = await fixture(t);
  for (const mode of ["replace", "oversize", "wrong-id"] satisfies Sandbox["mode"][]) {
    const session = f.session(); f.native.mode = mode;
    assert.deepEqual(await succeeded(f.backend, task(session)), { state: "unknown", error: "wsb_execution_unconfirmed" });
    assert.equal(await f.backend.closeSession(session), true);
  }
});

test("会话硬期限由独立 guardian 执行，已完成结果仍可恢复；截止时间销毁 guest", async t => {
  const f = await fixture(t), session = f.session(), execution = { ...task(session), target: { ...target, maxLifetimeMs: 1500 } };
  assert.equal((await succeeded(f.backend, execution)).state, "succeeded");
  const files = sessionFiles(f.dir(session)), intent = await evidence(files.intent, SessionIntent);
  assert.ok(intent && f.native.running.has(intent.nativeId)); await until(() => evidence(files.closed, Marker));
  assert.ok(!f.native.running.has(intent.nativeId)); assert.equal((await f.create().inspect(execution)).state, "succeeded");

  const gate = defer(); f.native.runGate = gate.promise;
  const s2 = f.session(), ex2 = task(s2, "Start-Sleep 90", 1500); await f.backend.dispatch(ex2);
  try {
    const id = await until(() => f.native.executions[1]); await until(() => evidence(sessionFiles(f.dir(s2)).closed, Marker));
    assert.ok(!f.native.running.has(id)); assert.deepEqual(await f.create().inspect(ex2), { state: "cancelled" });
  } finally { gate.resolve(); }
});

test("WSB 就绪查询只检查程序和 list；native.start 非 WsbLaunchError 失败按 list 状态收口", async t => {
  const native = new Sandbox(), helperVersion = "sha256:" + "b".repeat(64);
  assert.deepEqual(await new WsbBackend("unused", { native, helperVersion: async () => helperVersion }).probe(target), { state: "ready", protocolVersion: 1, helperVersion });
  native.failList = true; assert.deepEqual(await new WsbBackend("unused", { native, helperVersion: async () => helperVersion }).probe(target), { state: "unavailable", error: "wsb_cli_unavailable" });
  assert.deepEqual(await new WsbBackend("unused", { native, helperVersion: async () => { throw new Error("missing"); } }).probe(target), { state: "unavailable", error: "wsb_helper_bundle_unavailable" });
  assert.deepEqual([native.starts, native.stops, native.executions], [[], [], []]);

  const f = await fixture(t), s1 = f.session(); f.native.start = async () => { throw new Error("wsb_cli_timeout"); };
  assert.equal((await succeeded(f.backend, task(s1))).state, "unknown");
  assert.equal(await evidence(sessionFiles(f.dir(s1)).startReceipt, StartReceipt), "not-started");
  assert.equal(await f.backend.closeSession(s1), true); assert.deepEqual(f.native.stops, []);

  const f2 = await fixture(t), s2 = f2.session(); f2.native.start = async id => { f2.native.running.add(id); throw new Error("wsb_start_unconfirmed"); };
  assert.equal((await succeeded(f2.backend, task(s2))).state, "unknown");
  assert.equal(await evidence(sessionFiles(f2.dir(s2)).startReceipt, StartReceipt), "started");
  assert.equal(f2.native.stops.length, 1); assert.equal(await f2.backend.closeSession(s2), true); assert.deepEqual([...f2.native.running], [unowned]);
});

test("receipt 脱敏与自动截断；pruneExpiredWsbSessions 仅清理超期已关闭会话", async t => {
  const f = await fixture(t), s1 = f.session(), token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1L2";
  const res = await succeeded(f.backend, task(s1, `Write-Output "Bearer ${token}"`));
  assert.equal(res.state, "succeeded"); assert.ok(!res.result.stdout.includes(token) && res.result.stdout.includes("[令牌已隐藏]"));
  assert.equal(await f.backend.closeSession(s1), true);
  const sOpen = f.session(); await fs.mkdir(f.dir(sOpen), { recursive: true });
  const now = Date.now(), root = path.dirname(path.dirname(f.dir(s1))), old = new Date(now - 8 * 86400_000);
  assert.equal(await pruneExpiredWsbSessions(root, now - 7 * 86400_000), 0);
  await fs.utimes(sessionFiles(f.dir(s1)).closed, old, old);
  assert.equal(await pruneExpiredWsbSessions(root, now - 7 * 86400_000), 1);
  await assert.rejects(() => fs.access(f.dir(s1))); await fs.access(f.dir(sOpen));

  const packed = "token=abcd ".repeat(Math.floor(MAX_SHELL_OUTPUT_CHARS / 11)).padEnd(MAX_SHELL_OUTPUT_CHARS, "x");
  const s2 = f.session(); f.native.customResult = { stdout: packed, stderr: "", truncated: false };
  const r1 = await succeeded(f.backend, task(s2));
  assert.ok(r1.state === "succeeded" && r1.result.truncated && r1.result.stdout.length <= MAX_SHELL_OUTPUT_CHARS && !r1.result.stdout.includes("abcd") && r1.result.stdout.includes("[已隐藏]"));
  assert.equal(await f.backend.closeSession(s2), true);
  const s3 = f.session(); f.native.customResult = { stdout: packed, stderr: packed, truncated: false };
  const exec3 = task(s3), r2 = await succeeded(f.backend, exec3);
  assert.ok(r2.state === "succeeded" && r2.result.truncated && r2.result.stdout.length <= MAX_SHELL_OUTPUT_CHARS && r2.result.stderr.length <= MAX_SHELL_OUTPUT_CHARS);
  assert.ok((await fs.stat(executionFiles(f.dir(s3), exec3.id).receipt)).size <= MAX_WSB_RESULT_BYTES);
  assert.equal(await f.backend.closeSession(s3), true);
});
