import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { atomicJson, logRunner, readJson, redactRunnerText, sha256, type Backend, type Execution, type ExecutionStatus, type Readiness, type SessionEvidence, type Target } from "./config.ts";

export const Uuid = Type.String({ pattern: "^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$" });
const StartResult = Type.Object({ Id: Uuid }), ListResult = Type.Object({ WindowsSandboxEnvironments: Type.Array(StartResult) }), ExecResult = Type.Object({ ExitCode: Type.Integer() }), Stamp = Type.Integer({ minimum: 0 });
export const MAX_WSB_RESULT_BYTES = 196608, MAX_SHELL_OUTPUT_CHARS = 65536;
export const SessionIntent = Type.Object({ nativeId: Uuid, deadline: Stamp, memoryMb: Type.Integer({ minimum: 2048, maximum: 65536 }) });
export const StartClaim = Type.Union([Type.Literal("helper"), Type.Literal("abandoned")]), StartReceipt = Type.Union([Type.Literal("started"), Type.Literal("not-started")]);
export const Marker = Type.Literal(true), Heartbeat = Stamp, JobRequest = Type.Object({ deadline: Stamp, preparedAt: Stamp });
export const GuestInput = Type.Object({ id: Uuid, script: Type.String(), cwd: Type.Optional(Type.String()), deadline: Stamp });
export const ShellResult = Type.Object({ exitCode: Type.Integer(), stdout: Type.String({ maxLength: MAX_SHELL_OUTPUT_CHARS }), stderr: Type.String({ maxLength: MAX_SHELL_OUTPUT_CHARS }), truncated: Type.Boolean() }, { additionalProperties: false });
export type ShellResult = Static<typeof ShellResult>;
export const GuestResult = Type.Object({ id: Uuid, result: ShellResult }, { additionalProperties: false });
export const JobReceipt = Type.Union([Type.Object({ state: Type.Literal("succeeded"), result: ShellResult }), Type.Object({ state: Type.Literal("failed"), error: Type.String({ maxLength: 256 }) }), Type.Object({ state: Type.Literal("cancelled") })]);
export type JobReceipt = Static<typeof JobReceipt>;
export interface NativeWsb { start(id: string, configuration: string): Promise<void>; list(): Promise<string[]>; stop(id: string): Promise<void>; share(id: string, host: string, guest: string, writable: boolean): Promise<void>; exec(id: string, input: string, output: string): Promise<void>; }
export class WsbLaunchError extends Error {}

const callWsb = (args: string[], timeoutMs: number): Promise<string> => new Promise((resolve, reject) => {
  const child = spawn("wsb.exe", [...args, "--raw"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }), chunks: Buffer[] = [], cmd = args[0] ?? "";
  let stderrTail: Buffer<ArrayBufferLike> = Buffer.alloc(0), size = 0, settled = false;
  const tail = () => stderrTail.toString("utf8").replace(/^\uFEFF/, "").trim();
  const timer = setTimeout(() => { if (settled) return; settled = true; child.kill(); const s = tail(); logRunner({ level: "error", event: "wsb_cli_timeout", code: "wsb_cli_timeout", detail: { cmd, ...(s ? { stderrTail: s } : {}) } }); reject(new Error("wsb_cli_timeout")); }, timeoutMs);
  child.stdout.on("data", (c: Buffer) => { size += c.length; if (size <= 262144) chunks.push(c); });
  child.stderr.on("data", (c: Buffer) => { const n = stderrTail.length ? Buffer.concat([stderrTail, c]) : c; stderrTail = n.length <= 4096 ? n : n.subarray(n.length - 4096); });
  child.once("error", e => { if (settled) return; settled = true; clearTimeout(timer); logRunner({ level: "error", event: "wsb_cli_unavailable", code: e instanceof Error && "code" in e ? String(e.code) : "wsb_cli_unavailable", detail: { cmd } }); reject(new WsbLaunchError("wsb_cli_unavailable")); });
  child.once("close", code => {
    clearTimeout(timer); if (settled) return; settled = true;
    if (code !== 0 || size > 262144) { const s = tail(); logRunner({ level: "error", event: "wsb_cli_failed", code: "wsb_cli_failed", detail: { cmd, ...(code !== null ? { exitCode: code } : {}), ...(s ? { stderrTail: s } : {}) } }); reject(new Error("wsb_cli_failed")); }
    else resolve(Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, ""));
  });
});

export const nativeWsb: NativeWsb = {
  async start(id, config) { const v: unknown = JSON.parse(await callWsb(["start", "--id", id, "--config", config], 300000)); if (!Check(StartResult, v) || v.Id.toLowerCase() !== id) throw new Error("wsb_start_unconfirmed"); },
  async list() { const v: unknown = JSON.parse(await callWsb(["list"], 15000)); if (!Check(ListResult, v)) throw new Error("wsb_list_unconfirmed"); return v.WindowsSandboxEnvironments.map(r => r.Id.toLowerCase()); },
  async stop(id) { await callWsb(["stop", "--id", id], 20000); },
  async share(id, host, guest, writable) { await callWsb(["share", "--id", id, "--host-path", host, "--sandbox-path", guest, ...(writable ? ["--allow-write"] : [])], 20000); },
  async exec(id, input, output) { const v: unknown = JSON.parse(await callWsb(["exec", "--id", id, "--run-as", "System", "--command", `"C:\\AgentRuntime\\node.exe" "C:\\AgentRuntime\\guest.mjs" "${input}" "${output}"`], 1260000)); if (!Check(ExecResult, v) || v.ExitCode !== 0) throw new Error("wsb_guest_launcher_failed"); },
};
const xml = (t: string) => t.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export const sandboxConfiguration = (runtime: string, memoryMb: number) =>
  `<Configuration><MemoryInMB>${memoryMb}</MemoryInMB><Networking>Enable</Networking><vGPU>Disable</vGPU><ClipboardRedirection>Disable</ClipboardRedirection><AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection><MappedFolders><MappedFolder><HostFolder>${xml(runtime)}</HostFolder><SandboxFolder>C:\\AgentRuntime</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder></MappedFolders></Configuration>`;

export const wsbSessionDir = (stateDir: string, sessionId: string) => path.join(stateDir, "wsb-v1", parse(Uuid, sessionId));
export const sessionFiles = (dir: string) => ({ runtime: path.join(dir, "runtime"), executions: path.join(dir, "executions"), intent: path.join(dir, "start.json"), startClaim: path.join(dir, "start.claim.json"), startReceipt: path.join(dir, "start.receipt.json"), guardianReady: path.join(dir, "guardian.ready.json"), closing: path.join(dir, "closing.json"), closed: path.join(dir, "closed.json") });
export function executionFiles(dir: string, executionId: string) {
  const root = path.join(sessionFiles(dir).executions, parse(Uuid, executionId)), inputDir = path.join(root, "input"), outputDir = path.join(root, "output");
  return { root, inputDir, outputDir, input: path.join(inputDir, "job.json"), output: path.join(outputDir, "result.json"), request: path.join(root, "request.json"), claim: path.join(root, "helper.claim.json"), heartbeat: path.join(root, "heartbeat.json"), issue: path.join(root, "uncertain.json"), execIntent: path.join(root, "exec.intent.json"), receipt: path.join(root, "receipt.json") };
}
export function parse<T extends TSchema>(schema: T, value: unknown): Static<T> { if (!Check(schema, value)) throw new Error("invalid_wsb_evidence"); return value; }
const hasCode = (e: unknown, code: string) => e instanceof Error && "code" in e && e.code === code;
export async function evidence<T extends TSchema>(file: string, schema: T): Promise<Static<T> | undefined> {
  try { return parse(schema, await readJson(file, MAX_WSB_RESULT_BYTES + 1024)); } catch (e) { if (hasCode(e, "ENOENT")) return undefined; throw e; }
}
export async function record(file: string, value: unknown): Promise<boolean> {
  const temp = file + "." + randomUUID() + ".tmp";
  try { await fs.writeFile(temp, JSON.stringify(value), { encoding: "utf8", flag: "wx", flush: true }); await fs.link(temp, file); return true; }
  catch (e) { if (hasCode(e, "EEXIST")) return false; throw e; } finally { await fs.unlink(temp).catch(() => undefined); }
}

export async function closeNativeSession(dir: string, native: NativeWsb): Promise<boolean> {
  const files = sessionFiles(dir); await fs.mkdir(dir, { recursive: true });
  if (await evidence(files.closed, Marker)) return true;
  await record(files.closing, true); await record(files.startClaim, "abandoned");
  const claim = await evidence(files.startClaim, StartClaim); if (!claim) return false;
  const receipt = await evidence(files.startReceipt, StartReceipt);
  if (claim === "helper" && receipt !== "not-started") {
    const intent = await evidence(files.intent, SessionIntent); if (!intent) return false;
    if ((await native.list()).includes(intent.nativeId)) await native.stop(intent.nativeId);
    if (receipt !== "started" || (await native.list()).includes(intent.nativeId)) return false;
  }
  await record(files.closed, true); return true;
}

export async function retireWsbScratch(dir: string): Promise<void> {
  const { runtime, executions } = sessionFiles(dir), abs = await fs.realpath(dir);
  const names = await fs.readdir(executions, { withFileTypes: true }).catch(() => []), parents = await fs.realpath(executions).catch(() => "");
  if (parents !== path.join(abs, "executions") && names.length) return;
  const targets = [runtime];
  for (const job of names) if (job.isDirectory() && !job.isSymbolicLink()) { const p = path.join(executions, job.name); if (await fs.realpath(p).catch(() => "") === path.join(parents, job.name)) targets.push(path.join(p, "input"), path.join(p, "output")); }
  for (const target of targets) { const exp = path.join(abs, path.relative(dir, target)); if (await fs.realpath(target).catch(() => "") === exp) await fs.rm(exp, { recursive: true, force: true }).catch(() => undefined); }
}

export async function pruneExpiredWsbSessions(stateDir: string, cutoffMs: number): Promise<number> {
  const realRoot = await fs.realpath(path.join(path.resolve(stateDir), "wsb-v1")).catch(() => undefined);
  if (!realRoot) return 0;
  let removed = 0;
  for (const entry of await fs.readdir(realRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const realChild = await fs.realpath(path.join(realRoot, entry.name)).catch(() => undefined);
    if (!realChild || path.dirname(realChild) !== realRoot) continue;
    const closedFile = path.join(realChild, "closed.json"), stat = await fs.lstat(closedFile).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.mtimeMs > cutoffMs) continue;
    if (await evidence(closedFile, Marker).catch(() => undefined)) { await fs.rm(realChild, { recursive: true, force: true }).catch(() => undefined); removed++; }
  }
  return removed;
}

export async function runWsbGuardian(dir: string, native: NativeWsb): Promise<void> {
  const files = sessionFiles(dir), intent = await evidence(files.intent, SessionIntent); if (!intent) throw new Error("wsb_start_intent_missing");
  await record(files.guardianReady, true);
  while (!await evidence(files.closed, Marker)) {
    if (Date.now() < intent.deadline && !await evidence(files.closing, Marker)) { await delay(Math.min(1000, Math.max(1, intent.deadline - Date.now()))); continue; }
    if (await closeNativeSession(dir, native).catch(() => false)) break; else await delay(2000);
  }
  await retireWsbScratch(dir);
}

async function acquire(dir: string, native: NativeWsb): Promise<string | undefined> {
  const files = sessionFiles(dir), intent = await evidence(files.intent, SessionIntent); if (!intent) throw new Error("wsb_start_intent_missing");
  if (await evidence(files.closing, Marker)) return undefined;
  if (await record(files.startClaim, "helper")) {
    if (await evidence(files.closing, Marker) || Date.now() >= intent.deadline) { await record(files.startReceipt, "not-started"); return undefined; }
    try { await native.start(intent.nativeId, sandboxConfiguration(files.runtime, intent.memoryMb)); }
    catch (error) {
      if (error instanceof WsbLaunchError) await record(files.startReceipt, "not-started");
      else {
        try {
          const up = (await native.list()).includes(intent.nativeId); await record(files.startReceipt, up ? "started" : "not-started");
          if (up) await native.stop(intent.nativeId).catch(() => undefined);
          logRunner({ level: "warn", event: up ? "wsb_start_failed_stopped" : "wsb_start_failed_not_started", sessionId: path.basename(dir), code: error instanceof Error ? error.message : "wsb_start_failed" });
        } catch (le) { logRunner({ level: "error", event: "wsb_start_recovery_list_failed", sessionId: path.basename(dir), code: le instanceof Error ? le.message : "wsb_list_failed" }); }
      }
      throw error;
    }
    await record(files.startReceipt, "started");
  } else {
    if (await evidence(files.startReceipt, StartReceipt) !== "started") throw new Error("wsb_start_unconfirmed");
    if (!(await native.list()).includes(intent.nativeId)) throw new Error("wsb_session_lost");
  }
  return intent.nativeId;
}

const trimChars = (t: string, limit: number) => {
  if (t.length <= limit) return t;
  let cut = Math.max(0, limit);
  if (cut > 0 && t.charCodeAt(cut - 1) >= 0xd800 && t.charCodeAt(cut - 1) <= 0xdbff) cut--;
  return t.slice(0, cut);
};

function sanitizeShellResult(result: ShellResult): { state: "succeeded"; result: ShellResult } {
  let stdout = redactRunnerText(result.stdout), stderr = redactRunnerText(result.stderr), truncated = result.truncated;
  if (stdout.length > MAX_SHELL_OUTPUT_CHARS) { stdout = trimChars(stdout, MAX_SHELL_OUTPUT_CHARS); truncated = true; }
  if (stderr.length > MAX_SHELL_OUTPUT_CHARS) { stderr = trimChars(stderr, MAX_SHELL_OUTPUT_CHARS); truncated = true; }
  const receipt: { state: "succeeded"; result: ShellResult } = { state: "succeeded", result: { ...result, stdout, stderr, truncated } };
  for (;;) {
    const bytes = Buffer.byteLength(JSON.stringify(receipt), "utf8"); if (bytes <= MAX_WSB_RESULT_BYTES) break;
    const key = receipt.result.stdout.length >= receipt.result.stderr.length ? "stdout" : "stderr", target = receipt.result[key];
    if (!target.length) break;
    receipt.result[key] = trimChars(target, Math.max(0, target.length - Math.max(1, Math.ceil(((bytes - MAX_WSB_RESULT_BYTES) / bytes) * target.length))));
    receipt.result.truncated = true;
  }
  return parse(JobReceipt, receipt) as { state: "succeeded"; result: ShellResult };
}

async function readResult(handle: FileHandle, id: string) {
  const { size } = await handle.stat(); if (size < 1 || size > MAX_WSB_RESULT_BYTES) throw new Error("invalid_wsb_result");
  const bytes = Buffer.alloc(size + 1), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0); if (bytesRead !== size) throw new Error("invalid_wsb_result");
  const envelope = parse(GuestResult, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))));
  if (envelope.id !== id) throw new Error("invalid_wsb_result");
  return envelope.result;
}

export async function runWsbExecution(dir: string, id: string, native: NativeWsb): Promise<void> {
  const session = sessionFiles(dir), job = executionFiles(dir, id), request = await evidence(job.request, JobRequest);
  if (!request || !await record(job.claim, true)) return;
  const closing = () => evidence(session.closing, Marker);
  let heartbeat = false, cleanup: Promise<boolean> | undefined, handle: FileHandle | undefined;
  const tick = () => { if (!heartbeat) { heartbeat = true; void atomicJson(job.heartbeat, Date.now()).catch(() => undefined).finally(() => { heartbeat = false; }); } };
  const close = () => (cleanup ??= closeNativeSession(dir, native).catch(() => false).finally(() => { cleanup = undefined; }));
  const timer = setInterval(() => { tick(); if (Date.now() >= request.deadline) void close(); }, 1000); tick();
  try {
    while (!await evidence(session.guardianReady, Marker)) { if (await closing() || Date.now() >= request.deadline) return; await delay(100); }
    if (await closing() || Date.now() >= request.deadline) return;
    await fs.mkdir(job.outputDir); handle = await fs.open(job.output, "wx+", 0o600);
    const nativeId = await acquire(dir, native); if (!nativeId || await closing() || Date.now() >= request.deadline) return;
    const input = "C:\\AgentInput-" + id, output = "C:\\AgentOutput-" + id;
    await native.share(nativeId, job.inputDir, input, false); if (await closing() || Date.now() >= request.deadline) return;
    await native.share(nativeId, job.outputDir, output, true); if (await closing() || Date.now() >= request.deadline) return;
    await record(job.execIntent, true); await native.exec(nativeId, input + "\\job.json", output + "\\result.json");
    await record(job.receipt, sanitizeShellResult(await readResult(handle, id)));
  } catch (error) {
    if (await closing()) return;
    if (error instanceof WsbLaunchError || (error instanceof Error && error.message === "wsb_session_lost")) await record(job.receipt, { state: "failed", error: error.message });
    else await record(job.issue, true);
    await close();
  } finally {
    clearInterval(timer); await handle?.close(); await fs.unlink(job.input).catch(() => undefined);
    if (Date.now() >= request.deadline || await closing()) if (await close()) await retireWsbScratch(dir);
  }
}

type Helper = { role: "guard"; dir: string } | { role: "execute"; dir: string; id: string };
interface WsbAdapters { native?: NativeWsb; helperVersion?: () => Promise<string>; launch?: (r: Helper) => Promise<void>; stage?: (runtime: string) => Promise<void> }
const bundle = fileURLToPath(new URL("../dist/", import.meta.url));
const runtimeVersion = async () => "sha256:" + sha256(Buffer.concat(await Promise.all(["guest.mjs", "wsb-start-helper.mjs"].map(n => fs.readFile(path.join(bundle, n))))));
async function launchHelper(r: Helper) {
  const helper = path.join(bundle, "wsb-start-helper.mjs"); await fs.access(helper);
  await new Promise<void>((resolve, reject) => { const c = spawn(process.execPath, [helper, r.role, r.dir, ...(r.role === "execute" ? [r.id] : [])], { detached: true, windowsHide: true, stdio: "ignore" }); c.once("error", reject); c.once("spawn", () => { c.unref(); resolve(); }); });
}
async function stageRuntime(runtime: string) { await fs.mkdir(runtime); await fs.copyFile(process.execPath, path.join(runtime, "node.exe")); await fs.copyFile(path.join(bundle, "guest.mjs"), path.join(runtime, "guest.mjs")); }

export class WsbBackend implements Backend {
  readonly #state: string; readonly #native: NativeWsb; readonly #helperVersion: () => Promise<string>;
  readonly #launch: NonNullable<WsbAdapters["launch"]>; readonly #stage: NonNullable<WsbAdapters["stage"]>; readonly #stops = new Map<string, Promise<boolean>>();
  constructor(stateDir: string, adapters: WsbAdapters = {}) {
    this.#state = path.resolve(stateDir); this.#native = adapters.native ?? nativeWsb;
    this.#helperVersion = adapters.helperVersion ?? runtimeVersion; this.#launch = adapters.launch ?? launchHelper; this.#stage = adapters.stage ?? stageRuntime;
  }
  async probe(target: Target): Promise<Readiness> {
    if (target.kind !== "wsb") return { state: "unavailable", error: "target_kind_mismatch" };
    let helperVersion: string;
    try { helperVersion = await this.#helperVersion(); } catch { return { state: "unavailable", error: "wsb_helper_bundle_unavailable" }; }
    try { await this.#native.list(); } catch { return { state: "unavailable", error: "wsb_cli_unavailable" }; }
    return { state: "ready", protocolVersion: 1, helperVersion };
  }
  async dispatch(execution: Execution): Promise<void> {
    const { command, target, id, sessionId, deadline } = execution;
    if (!sessionId || command.kind !== "powershell" || target.kind !== "wsb") throw new Error("invalid_wsb_execution");
    const dir = wsbSessionDir(this.#state, sessionId), session = sessionFiles(dir), job = executionFiles(dir, id);
    await fs.mkdir(job.root, { recursive: true }); if (!await record(job.request, { deadline, preparedAt: Date.now() })) return;
    try {
      if (await evidence(session.closing, Marker) || Date.now() >= deadline) return void await this.stop(execution);
      if (!await evidence(session.intent, SessionIntent)) { await this.#stage(session.runtime); if (await record(session.intent, { nativeId: randomUUID(), deadline: Date.now() + target.maxLifetimeMs, memoryMb: target.memoryMb })) await this.#launch({ role: "guard", dir }); }
      await fs.mkdir(job.inputDir); await record(job.input, { id, script: command.script, cwd: command.cwd, deadline });
      if (!await evidence(session.closing, Marker)) await this.#launch({ role: "execute", dir, id }); else await this.stop(execution);
    } catch { await record(job.receipt, { state: "failed", error: "wsb_helper_not_dispatched" }); await this.closeSession(sessionId); }
  }
  async inspect(execution: Execution): Promise<ExecutionStatus> {
    if (!execution.sessionId) throw new Error("invalid_wsb_execution");
    const dir = wsbSessionDir(this.#state, execution.sessionId), job = executionFiles(dir, execution.id);
    const receipt = await evidence(job.receipt, JobReceipt); if (receipt) return receipt;
    if (await evidence(job.issue, Marker)) return { state: "unknown", error: "wsb_execution_unconfirmed" };
    if (await evidence(sessionFiles(dir).closed, Marker)) return this.#confirmStopped(job);
    const request = await evidence(job.request, JobRequest); if (!request) return { state: "unknown", error: "wsb_dispatch_unconfirmed" };
    return Date.now() - (await evidence(job.heartbeat, Heartbeat) ?? request.preparedAt) < 5000 ? { state: "running" } : { state: "unknown", error: "wsb_helper_unreachable" };
  }
  async stop(execution: Execution): Promise<ExecutionStatus> {
    if (!execution.sessionId) throw new Error("invalid_wsb_execution");
    const job = executionFiles(wsbSessionDir(this.#state, execution.sessionId), execution.id), receipt = await evidence(job.receipt, JobReceipt);
    if (receipt) return receipt;
    return await this.closeSession(execution.sessionId) ? this.#confirmStopped(job) : { state: "unknown", error: "wsb_stop_unconfirmed" };
  }
  closeSession(sessionId: string): Promise<boolean> {
    const cur = this.#stops.get(sessionId); if (cur) return cur;
    const dir = wsbSessionDir(this.#state, sessionId);
    const res = closeNativeSession(dir, this.#native).then(async s => { if (s) await retireWsbScratch(dir).catch(() => undefined); return s; }).catch(() => false).finally(() => this.#stops.delete(sessionId));
    this.#stops.set(sessionId, res); return res;
  }
  async inspectSession(sessionId: string): Promise<SessionEvidence> {
    const files = sessionFiles(wsbSessionDir(this.#state, sessionId));
    const [claim, receipt, closingStat] = await Promise.all([evidence(files.startClaim, StartClaim).catch(() => undefined), evidence(files.startReceipt, StartReceipt).catch(() => undefined), fs.lstat(files.closing).catch(() => undefined)]);
    return { claim: claim ?? null, receipt: receipt ?? null, closingSinceMs: closingStat?.isFile() ? Math.round(closingStat.mtimeMs) : null };
  }
  pruneExpired(beforeMs: number) { return pruneExpiredWsbSessions(this.#state, beforeMs); }
  async #confirmStopped(job: ReturnType<typeof executionFiles>): Promise<JobReceipt> {
    await fs.mkdir(job.root, { recursive: true }); await record(job.receipt, { state: "cancelled" });
    const receipt = await evidence(job.receipt, JobReceipt); if (!receipt) throw new Error("wsb_terminal_evidence_missing");
    return receipt;
  }
}
export const createWsbBackend = (stateDir: string) => new WsbBackend(stateDir);
