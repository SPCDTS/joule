import { DirectoryBackup } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { ASSET_PREFIX, cleanFileName, imageMime } from "../media/model";
import { MediaRepository, scopePrefix, type AssetRef } from "../media/repository";
import { TokenVault } from "../shared/crypto";
import { classifyError, logDiag } from "../shared/diagnostics";
import { SkillStateManager, type SkillBashInput, type SkillRunOutcome, type SkillStateSummary } from "../skill-runtime/state";
import type { ExecResult, ExportedOutput, FileEdit, ReadResult } from "./client";
import { nativeSandboxClient } from "./native";
import { ObjectFiles, persistentFileKey, temporaryFileRef } from "./object-files";
import { WorkspaceManager, type ScratchStatus, type WorkspaceOperation, type WorkspaceRunResult } from "./workspace";

export type SandboxStatus = "running" | "stopped" | "unavailable";
type SandboxTelemetry = { bootCount: number; lastBootMs: number | null; lastBootAt: number | null; exitCount: number; lastExitAt: number | null; lastExitCode: string | null; execCount: number; timeoutCount: number; scratchRestoreFailures?: number; lastScratchRestoreFailureAt?: number | null; outExportFailures?: number; lastOutExportFailureAt?: number | null };
const TELEMETRY_KEY = "sandbox:telemetry";
const EMPTY_TELEMETRY: SandboxTelemetry = { bootCount: 0, lastBootMs: null, lastBootAt: null, exitCount: 0, lastExitAt: null, lastExitCode: null, execCount: 0, timeoutCount: 0, scratchRestoreFailures: 0, lastScratchRestoreFailureAt: null, outExportFailures: 0, lastOutExportFailureAt: null };

export type WorkspaceSummary = { container: SandboxStatus; scratch: ScratchStatus; objects: { files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean } };
export function createWorkspaceAdminApi(deps: { sandbox(): Pick<SandboxDO, "status" | "scratchStatus" | "listObjects" | "readObject" | "writeObject" | "deleteObject" | "resetRuntime" | "clearScratch" | "purge"> | Promise<Pick<SandboxDO, "status" | "scratchStatus" | "listObjects" | "readObject" | "writeObject" | "deleteObject" | "resetRuntime" | "clearScratch" | "purge">> }) {
  return {
    async summary(): Promise<WorkspaceSummary> { const sb = await deps.sandbox(); return { container: await sb.status(), scratch: await sb.scratchStatus(), objects: await sb.listObjects("", 500) }; },
    async download(input: { key: string }): Promise<{ bytes: Uint8Array; name: string }> { const key = persistentFileKey(input.key); return { bytes: await (await deps.sandbox()).readObject(key), name: key.split("/").at(-1) ?? "file" }; },
    async write(input: { key: string; bytes: Uint8Array }): Promise<{ key: string; bytes: number }> { const key = persistentFileKey(input.key); const { bytes } = await (await deps.sandbox()).writeObject(key, input.bytes); return { key, bytes }; },
    async remove(input: { key: string }): Promise<{ deleted: true; key: string }> { const key = persistentFileKey(input.key); await (await deps.sandbox()).deleteObject(key); return { deleted: true, key }; },
    async resetRuntime(): Promise<{ reset: boolean }> { return (await deps.sandbox()).resetRuntime(); },
    async clearScratch(): Promise<{ cleared: boolean; reset: boolean }> { return (await deps.sandbox()).clearScratch(); },
    async purge(): Promise<{ clearedScratch: boolean; reset: boolean; deletedObjects: number }> { return (await deps.sandbox()).purge(); },
  };
}
export type WorkspaceAdminApi = ReturnType<typeof createWorkspaceAdminApi>;

export class SandboxDO extends DurableObject<Env> {
  static readonly IDLE_MS = 3 * 60 * 1000;
  private ready = false;
  private runtimeGeneration = 0;
  private readonly objects = new ObjectFiles(this.env.ASSETS, this.ctx.id.toString());
  private readonly client = nativeSandboxClient({
    container: () => this.startRuntime(),
    scratchBackup: async () => new DirectoryBackup(await this.startRuntime(), this.ctx.exports.DirectoryBackupGateway, { binding: "ASSETS", prefix: `${await scopePrefix("workspace:" + this.ctx.id)}/scratch/` }),
    dirCache: async () => { const prefix = `${ASSET_PREFIX}/dir-cache/`; return { bucket: this.env.ASSETS, prefix, backup: async () => new DirectoryBackup(await this.startRuntime(), this.ctx.exports.DirectoryBackupGateway, { binding: "ASSETS", prefix }) }; },
  });
  private readonly workspace = new WorkspaceManager({
    workspace: `workspace:${this.ctx.id.toString()}`, bucket: this.env.ASSETS, storage: this.ctx.storage, runtime: this.client,
    runtimeReady: () => this.ready && Boolean(this.ctx.container?.running), resetRuntime: () => this.destroyRuntime(),
    exportOutput: async (rel, bytes): Promise<ExportedOutput> => {
      const ref = temporaryFileRef(`out/${crypto.randomUUID()}-${cleanFileName(rel.split("/").at(-1) ?? rel)}`);
      return { path: ref, name: rel, bytes: (await this.objects.write(ref, bytes)).bytes };
    },
    discardOutput: ref => this.objects.delete(ref), onScratchChanged: () => this.reconcileAlarm(),
    onDiag: input => { logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: this.alertScope(), ...input }); },
    onTelemetryEvent: kind => {
      const at = Date.now();
      this.ctx.waitUntil(this.updateTelemetry(t => kind === "scratch_restore_failed" ? { ...t, scratchRestoreFailures: (t.scratchRestoreFailures ?? 0) + 1, lastScratchRestoreFailureAt: at } : { ...t, outExportFailures: (t.outExportFailures ?? 0) + 1, lastOutExportFailureAt: at }).catch(() => {}));
    },
  });
  private readonly skillState = new SkillStateManager({
    workspaceId: this.ctx.id.toString(), bucket: this.env.ASSETS, storage: this.ctx.storage, vault: new TokenVault(this.env.OAUTH_STORE_KEY),
    runtime: this.client, runtimeReady: () => this.ready && Boolean(this.ctx.container?.running), resetRuntime: () => this.destroyRuntime(),
    onDiag: input => { logDiag(this.env, this.ctx, { subsystem: "skill", actor: this.alertScope(), ...input }); },
  });
  private container(): Container { const c = this.ctx.container; if (!c) throw new Error("sandbox_unavailable"); return c; }
  private async reconcileAlarm(floor?: number | null): Promise<void> {
    const raw = this.workspace.nextScratchExpiry(), next = raw === null ? null : (floor != null ? Math.max(raw, floor) : raw);
    if (next === null) { await this.ctx.storage.deleteAlarm(); return; }
    if (await this.ctx.storage.getAlarm() !== next) await this.ctx.storage.setAlarm(next);
  }
  override async alarm(): Promise<void> {
    let backoff: number | null = null;
    try { await this.workspace.cleanupExpiredScratch(); }
    catch (error) { backoff = Date.now() + 300_000; logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: this.alertScope(), event: "workspace_scratch_cleanup_failed", error }); }
    await this.reconcileAlarm(backoff);
  }
  private alertScope() { return "sandbox:" + this.ctx.id.toString().slice(0, 12); }
  private updateTelemetry(mutate: (current: SandboxTelemetry) => SandboxTelemetry): Promise<SandboxTelemetry> {
    return this.ctx.storage.transaction(async tx => {
      const next = mutate({ ...EMPTY_TELEMETRY, ...((await tx.get<SandboxTelemetry>(TELEMETRY_KEY)) ?? EMPTY_TELEMETRY) });
      await tx.put(TELEMETRY_KEY, next);
      return next;
    });
  }
  private async startRuntime(): Promise<Container> {
    const container = this.container(), booting = !container.running, bootStarted = booting ? Date.now() : 0, scope = this.alertScope();
    if (booting) {
      this.ready = false; const generation = ++this.runtimeGeneration;
      container.start({ image: container.images.sandbox, enableInternet: true, instance: "lite" });
      this.ctx.waitUntil(container.monitor().catch(async error => {
        if (this.runtimeGeneration !== generation) return;
        const info = classifyError(error), exitCode = info.code ?? info.errorName ?? "exit";
        logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: scope, event: "sandbox_container_exit", code: exitCode, error });
        await this.updateTelemetry(t => ({ ...t, exitCount: t.exitCount + 1, lastExitAt: Date.now(), lastExitCode: exitCode })).catch(() => {});
        await this.env.REGISTRY.getByName("main").recordAlert({ kind: "sandbox_error", scope, origin: "web", episode: `${this.ctx.id.toString()}:${generation}`, message: `沙箱容器异常退出（${exitCode}），后续调用将自动重建。` }).catch(() => {});
      }).finally(() => { if (this.runtimeGeneration === generation) this.ready = false; }));
    }
    await container.setInactivityTimeout(SandboxDO.IDLE_MS);
    this.ready = true;
    if (booting) {
      const now = Date.now();
      this.ctx.waitUntil(Promise.all([this.updateTelemetry(t => ({ ...t, bootCount: t.bootCount + 1, lastBootMs: Math.max(0, now - bootStarted), lastBootAt: now })), this.env.REGISTRY.getByName("main").resolveAlert("sandbox_error", scope, "web")]).catch(() => {}));
    }
    return container;
  }
  async run(input: { operationId: string; operation: WorkspaceOperation }): Promise<WorkspaceRunResult> {
    const out = await this.workspace.run(input);
    if (input.operation.kind === "exec" && out.status === "committed" && "stdout" in out.result) {
      const timedOut = Boolean(out.result.timedOut);
      this.ctx.waitUntil(this.updateTelemetry(t => ({ ...t, execCount: t.execCount + 1, timeoutCount: t.timeoutCount + (timedOut ? 1 : 0) })).catch(() => {}));
    }
    return out;
  }
  private async result(operation: WorkspaceOperation, operationId?: string) {
    const run = await this.run({ operationId: operationId ?? crypto.randomUUID(), operation });
    if (run.status !== "committed") throw new Error(run.status === "unknown" ? "operation_unknown" : run.error + (run.issues ? `:${JSON.stringify(run.issues)}` : ""));
    return run.result;
  }
  async exec(cmd: string, options: { cwd?: string; timeoutMs: number; operationId?: string }): Promise<ExecResult> { const r = await this.result({ kind: "exec", command: cmd, cwd: options.cwd, timeoutMs: options.timeoutMs }, options.operationId); if (!("stdout" in r)) throw new Error("sandbox_error"); return r; }
  async readFile(path: string, options: { offset?: number; limit?: number } = {}): Promise<ReadResult> { const r = await this.result({ kind: "read", path, ...options }); if (!("text" in r) && !("kind" in r)) throw new Error("sandbox_error"); return r; }
  async writeFile(path: string, content: string | Uint8Array, operationId?: string): Promise<{ bytes: number }> { const r = await this.result(typeof content === "string" ? { kind: "write", path, text: content } : { kind: "writeBytes", path, data: content }, operationId); if (!("bytes" in r)) throw new Error("sandbox_error"); return r; }
  readObject(key: string) { return this.objects.read(key); }
  writeObject(key: string, content: string | Uint8Array) { return this.objects.write(key, content); }
  deleteObject(key: string) { return this.objects.delete(key); }
  listObjects(prefix?: string, limit?: number) { return this.objects.list(prefix, limit); }
  createOutputPrefix(prefix = "output-") { return Promise.resolve(this.objects.outputPrefix(prefix)); }
  async editFile(path: string, edits: FileEdit[], operationId?: string): Promise<{ replaced: number }> { const r = await this.result({ kind: "edit", path, edits }, operationId); if (!("replaced" in r)) throw new Error("sandbox_error"); return r; }
  readBlob(path: string, maxBytes?: number) { return this.workspace.readBlob(path, maxBytes); }
  readSkillDir(path: string) { return this.workspace.readSkillDir(path); }
  async scratchStatus() { return this.workspace.scratchStatus(); }
  async exportAsset(path: string, scope: string, name?: string): Promise<AssetRef> {
    const file = path.startsWith("r2://") ? { bytes: await this.readObject(path), name: path.split("/").at(-1)! } : await this.readBlob(path);
    return new MediaRepository({ bucket: this.env.ASSETS, scope }).put({ ...file, name: name ?? file.name, kind: imageMime(file.bytes) ? "image" : "file" });
  }
  async status(): Promise<SandboxStatus> { const c = this.ctx.container; return !c ? "unavailable" : c.running ? "running" : "stopped"; }
  async telemetry(): Promise<{ status: SandboxStatus } & SandboxTelemetry> { return { status: await this.status(), ...EMPTY_TELEMETRY, ...((await this.ctx.storage.get<SandboxTelemetry>(TELEMETRY_KEY)) ?? EMPTY_TELEMETRY) }; }
  private async destroyRuntime(): Promise<boolean> {
    const c = this.ctx.container; this.ready = false; ++this.runtimeGeneration;
    if (!c?.running) return false;
    await c.destroy("reset sandbox container"); return true;
  }
  gc(options?: Parameters<WorkspaceManager["gc"]>[0]) { return this.workspace.gc(options); }
  resetRuntime() { return this.workspace.resetRuntime(); }
  clearScratch() { return this.workspace.clearScratch(); }
  async purge(): Promise<{ clearedScratch: boolean; reset: boolean; deletedObjects: number }> {
    const ws = await this.workspace.purge();
    const obj = await this.objects.deleteAll();
    return { ...ws, deletedObjects: obj.deleted };
  }
  skillBash(input: SkillBashInput): Promise<SkillRunOutcome> { return this.skillState.runBash(input); }
  skillStateList(skill: string): Promise<SkillStateSummary> { return this.skillState.list(skill); }
  skillStateImport(input: { skill: string; files: Array<{ path: string; bytes: Uint8Array }> }): Promise<SkillStateSummary> { return this.skillState.importFiles(input); }
  skillStateClear(skill: string): Promise<{ cleared: true }> { return this.skillState.clear(skill); }
}
