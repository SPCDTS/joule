import { DirectoryBackup } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import type { GcReport } from "./workspace-gc";
import { scopePrefix, MediaRepository, type AssetRef } from "../media/repository";
import { ASSET_PREFIX, cleanFileName, imageMime } from "../media/model";
import type { DirEntry, ExecResult, ExportedOutput, FileEdit, ReadResult } from "./client";
import { nativeSandboxClient } from "./native";
import { ObjectFiles, temporaryFileRef } from "./object-files";
import { TokenVault } from "../mcp/crypto";
import { SkillStateManager, type SkillBashInput, type SkillRunOutcome, type SkillStateSummary } from "../skill-runtime/state";
import { classifyError, logDiag } from "../shared/diagnostics";
import { WorkspaceManager, type WorkspaceManifest, type WorkspaceOperation, type WorkspaceRunResult, type WorkspaceCompareResult } from "./workspace";
export type { WorkspaceManifest, WorkspaceOperation, WorkspaceRunResult, WorkspaceCompareResult } from "./workspace";
export type SandboxStatus = "running" | "stopped" | "unavailable";
export type SandboxTelemetry = {
  bootCount: number;
  lastBootMs: number | null;
  lastBootAt: number | null;
  exitCount: number;
  lastExitAt: number | null;
  lastExitCode: string | null;
  execCount: number;
  timeoutCount: number;
  scratchRestoreFailures?: number;
  lastScratchRestoreFailureAt?: number | null;
  outExportFailures?: number;
  lastOutExportFailureAt?: number | null;
};
const TELEMETRY_KEY = "sandbox:telemetry";
const EMPTY_TELEMETRY: SandboxTelemetry = {
  bootCount: 0, lastBootMs: null, lastBootAt: null, exitCount: 0, lastExitAt: null, lastExitCode: null,
  execCount: 0, timeoutCount: 0,
  scratchRestoreFailures: 0, lastScratchRestoreFailureAt: null,
  outExportFailures: 0, lastOutExportFailureAt: null,
};

/** 一个 DO 拥有一个持久工作区；容器只提供临时执行环境，空闲销毁不删除 R2 manifest。 */
export class SandboxDO extends DurableObject<Env> {
  static readonly IDLE_MS = 3 * 60 * 1000;
  private ready = false;
  private runtimeGeneration = 0;
  private readonly objects = new ObjectFiles(this.env.ASSETS, this.ctx.id.toString());
  private readonly client = nativeSandboxClient({
    container: () => this.startRuntime(),
    backup: async () => {
      const container = await this.startRuntime();
      return new DirectoryBackup(container, this.ctx.exports.DirectoryBackupGateway, {
        binding: "ASSETS", prefix: `${await scopePrefix("workspace:" + this.ctx.id)}/workspace/archives/`,
      });
    },
    scratchBackup: async () => {
      const container = await this.startRuntime();
      return new DirectoryBackup(container, this.ctx.exports.DirectoryBackupGateway, {
        binding: "ASSETS", prefix: `${await scopePrefix("workspace:" + this.ctx.id)}/scratch/`,
      });
    },
    dirCache: async () => {
      const prefix = `${ASSET_PREFIX}/dir-cache/`;
      return {
        bucket: this.env.ASSETS,
        prefix,
        backup: async () => new DirectoryBackup(await this.startRuntime(), this.ctx.exports.DirectoryBackupGateway, { binding: "ASSETS", prefix }),
      };
    },
  });
  private readonly workspace = new WorkspaceManager({
    workspace: `workspace:${this.ctx.id.toString()}`, bucket: this.env.ASSETS, storage: this.ctx.storage,
    runtime: this.client, runtimeReady: () => this.ready && Boolean(this.ctx.container?.running), resetRuntime: () => this.destroyRuntime(),
    exportOutput: async (relativePath, bytes): Promise<ExportedOutput> => {
      const filename = cleanFileName(relativePath.split("/").at(-1) ?? relativePath);
      const ref = temporaryFileRef(`out/${crypto.randomUUID()}-${filename}`);
      const written = await this.objects.write(ref, bytes);
      return { path: ref, name: relativePath, bytes: written.bytes };
    },
    discardOutput: ref => this.objects.delete(ref),
    onScratchChanged: () => this.reconcileAlarm(),
    onDiag: input => { logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: this.alertScope(), ...input }); },
    onTelemetryEvent: kind => {
      const at = Date.now();
      this.ctx.waitUntil(this.updateTelemetry(t => kind === "scratch_restore_failed"
        ? { ...t, scratchRestoreFailures: (t.scratchRestoreFailures ?? 0) + 1, lastScratchRestoreFailureAt: at }
        : { ...t, outExportFailures: (t.outExportFailures ?? 0) + 1, lastOutExportFailureAt: at }).catch(() => {}));
    },
  });
  private readonly skillState = new SkillStateManager({
    workspaceId: this.ctx.id.toString(),
    bucket: this.env.ASSETS,
    storage: this.ctx.storage,
    vault: new TokenVault(this.env.OAUTH_STORE_KEY),
    runtime: this.client,
    runtimeReady: () => this.ready && Boolean(this.ctx.container?.running),
    resetRuntime: () => this.destroyRuntime(),
    onDiag: input => { logDiag(this.env, this.ctx, { subsystem: "skill", actor: this.alertScope(), ...input }); },
  });
  private container(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("sandbox_unavailable");
    return container;
  }
  private async reconcileAlarm(explicitGcNextAt?: number | null, scratchFloorAt?: number | null): Promise<void> {
    const rawScratchAt = this.workspace.nextScratchExpiry();
    const scratchAt = rawScratchAt === null ? null : (scratchFloorAt != null ? Math.max(rawScratchAt, scratchFloorAt) : rawScratchAt);
    let gcAt: number | null;
    if (explicitGcNextAt !== undefined) {
      gcAt = explicitGcNextAt;
    } else {
      const activeGc = await this.ctx.storage.get("workspace:gc:apply") !== undefined;
      gcAt = activeGc ? (await this.ctx.storage.getAlarm()) ?? Date.now() + 30_000 : null;
    }
    const candidates = [gcAt, scratchAt].filter((t): t is number => t !== null);
    if (!candidates.length) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const nextAt = Math.min(...candidates);
    if (await this.ctx.storage.getAlarm() !== nextAt) await this.ctx.storage.setAlarm(nextAt);
  }
  override async alarm(): Promise<void> {
    // 清理旧版硬期限留下的闹钟数据，不再按累计运行时长停止容器。
    await this.ctx.storage.delete("container:deadline");
    let scratchBackoff: number | null = null;
    try {
      await this.workspace.cleanupExpiredScratch();
    } catch (error) {
      scratchBackoff = Date.now() + 300_000;
      logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: this.alertScope(), event: "workspace_scratch_cleanup_failed", error });
    }
    try {
      const report = await this.collectGc(() => this.workspace.resumeGc(), scratchBackoff);
      if (!report) await this.reconcileAlarm(null, scratchBackoff);
    } catch (error) {
      // 接住本轮失败再安排下一次，避免平台因未捕获异常立即退避重试。
      await this.reconcileAlarm(Date.now() + 300_000, scratchBackoff);
      logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: this.alertScope(), event: "workspace_gc_failed", error });
    }
  }
  private alertScope(): string {
    return "sandbox:" + this.ctx.id.toString().slice(0, 12);
  }
  private updateTelemetry(mutate: (current: SandboxTelemetry) => SandboxTelemetry): Promise<SandboxTelemetry> {
    return this.ctx.storage.transaction(async tx => {
      const current = (await tx.get<SandboxTelemetry>(TELEMETRY_KEY)) ?? EMPTY_TELEMETRY;
      const next = mutate({ ...EMPTY_TELEMETRY, ...current });
      await tx.put(TELEMETRY_KEY, next);
      return next;
    });
  }
  private async startRuntime(): Promise<Container> {
    const container = this.container();
    const booting = !container.running;
    const bootStarted = booting ? Date.now() : 0;
    const scope = this.alertScope();
    if (booting) {
      this.ready = false;
      const generation = ++this.runtimeGeneration;
      container.start({ image: container.images.sandbox, enableInternet: true, instance: "lite" });
      this.ctx.waitUntil(container.monitor().catch(async error => {
        if (this.runtimeGeneration !== generation) return;
        const info = classifyError(error);
        const exitCode = info.code ?? info.errorName ?? "exit";
        logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: scope, event: "sandbox_container_exit", code: exitCode, error });
        await this.updateTelemetry(t => ({ ...t, exitCount: t.exitCount + 1, lastExitAt: Date.now(), lastExitCode: exitCode })).catch(() => {});
        await this.env.REGISTRY.getByName("main").recordAlert({
          kind: "sandbox_error", scope, origin: "web", episode: `${this.ctx.id.toString()}:${generation}`,
          message: `沙箱容器异常退出（${exitCode}），后续调用将自动重建。`,
        }).catch(() => {});
      }).finally(() => { if (this.runtimeGeneration === generation) this.ready = false; }));
    }
    await container.setInactivityTimeout(SandboxDO.IDLE_MS);
    this.ready = true;
    if (booting) {
      const now = Date.now(), bootMs = Math.max(0, now - bootStarted);
      const legacyScope = "sandbox:" + this.ctx.id.toString();
      this.ctx.waitUntil(Promise.all([
        this.updateTelemetry(t => ({ ...t, bootCount: t.bootCount + 1, lastBootMs: bootMs, lastBootAt: now })),
        this.env.REGISTRY.getByName("main").resolveAlert("sandbox_error", scope, "web"),
        ...(legacyScope !== scope ? [this.env.REGISTRY.getByName("main").resolveAlert("sandbox_error", legacyScope, "web")] : []),
      ]).catch(() => {}));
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
  async exec(cmd: string, options: { cwd?: string; timeoutMs: number; operationId?: string }): Promise<ExecResult> {
    const result = await this.result({ kind: "exec", command: cmd, cwd: options.cwd, timeoutMs: options.timeoutMs }, options.operationId);
    if (!("stdout" in result)) throw new Error("sandbox_error");
    return result;
  }
  async readFile(path: string, options: { offset?: number; limit?: number } = {}): Promise<ReadResult> {
    const result = await this.result({ kind: "read", path, ...options });
    if (!("text" in result) && !("kind" in result)) throw new Error("sandbox_error");
    return result;
  }
  async writeFile(path: string, content: string | Uint8Array, operationId?: string, createOnly = false): Promise<{ bytes: number }> {
    const operation: WorkspaceOperation = typeof content === "string" && !createOnly
      ? { kind: "write", path, text: content }
      : { kind: "writeBytes", path, data: typeof content === "string" ? new TextEncoder().encode(content) : content, ...(createOnly ? { createOnly } : {}) };
    const result = await this.result(operation, operationId);
    if (!("bytes" in result)) throw new Error("sandbox_error");
    return result;
  }
  async readObject(key: string) { return this.objects.read(key); }
  async writeObject(key: string, content: string | Uint8Array) { return this.objects.write(key, content); }
  async createOutputPrefix(prefix = "output-"): Promise<string> {
    return this.objects.outputPrefix(prefix);
  }
  async retireAgentAttachments(messageId: string, count: number): Promise<void> {
    if (!/^agent:[0-9a-f]{64}$/.test(messageId) || !Number.isInteger(count) || count < 0 || count > 5) throw new Error("invalid_request");
    await this.workspace.retireAttachments(Array.from({ length: count }, (_, index) => "agent-import:" + messageId + ":" + index));
  }
  async editFile(path: string, edits: FileEdit[], operationId?: string): Promise<{ replaced: number }> {
    const result = await this.result({ kind: "edit", path, edits }, operationId);
    if (!("replaced" in result)) throw new Error("sandbox_error");
    return result;
  }
  list(path: string): Promise<DirEntry[]> { return this.workspace.list(path); }
  files(revision?: string): Promise<WorkspaceManifest> { return this.workspace.files(revision); }
  readBlob(path: string, revision?: string, maxBytes?: number): Promise<{ bytes: Uint8Array; mime: string; name: string }> { return this.workspace.readBlob(path, revision, maxBytes); }
  async exportAsset(path: string, scope: string, name?: string): Promise<AssetRef> {
    const file = path.startsWith("r2://") ? { bytes: await this.readObject(path), name: path.split("/").at(-1)! } : await this.readBlob(path);
    return new MediaRepository({ bucket: this.env.ASSETS, scope }).put({ ...file, name: name ?? file.name, kind: imageMime(file.bytes) ? "image" : "file" });
  }
  importSnapshot(input: { manifest: WorkspaceManifest; expectedRevision: string; paths?: string[] }): Promise<WorkspaceCompareResult> { return this.workspace.importSnapshot(input); }
  /** Cloudflare 提供方负责选择快照和幂等初始化；管理服务只传来源与操作标识。 */
  async prepareResource(input: { operationId: string; sourceName?: string }): Promise<void> {
    const key = "resource-prepare:" + input.operationId;
    type Preparation = { sourceName?: string; sourceRevision?: string };
    let prepared = await this.ctx.storage.get<Preparation>(key);
    if (!prepared) {
      const candidate: Preparation = input.sourceName
        ? { sourceName: input.sourceName, sourceRevision: (await this.env.SANDBOX.getByName(input.sourceName).files()).revision } : {};
      prepared = await this.ctx.storage.transaction(async tx => {
        const prior = await tx.get<Preparation>(key); if (prior) return prior;
        await tx.put(key, candidate); return candidate;
      });
    }
    if (prepared.sourceName !== input.sourceName) throw new Error("operation_conflict");
    if (prepared.sourceName) {
      const result = await this.cloneFrom({ sourceName: prepared.sourceName, sourceRevision: prepared.sourceRevision, expectedRevision: "0", operationId: input.operationId });
      if (!result.ok) throw new Error("workspace_conflict");
    }
  }
  async cloneFrom(input: { sourceName: string; expectedRevision: string; sourceRevision?: string; operationId?: string }): Promise<WorkspaceCompareResult> {
    const manifest = await this.env.SANDBOX.getByName(input.sourceName).files(input.sourceRevision);
    return this.workspace.importSnapshot({ manifest, expectedRevision: input.expectedRevision, ...(input.operationId ? { operationId: input.operationId } : {}) });
  }
  async mergeFrom(input: { sourceName: string; expectedRevision: string; paths: string[]; sourceRevision?: string }): Promise<WorkspaceCompareResult> {
    const manifest = await this.env.SANDBOX.getByName(input.sourceName).files(input.sourceRevision);
    return this.importSnapshot({ manifest, expectedRevision: input.expectedRevision, paths: input.paths });
  }
  async status(): Promise<SandboxStatus> { const container = this.ctx.container; return !container ? "unavailable" : container.running ? "running" : "stopped"; }
  async telemetry(): Promise<{ status: SandboxStatus } & SandboxTelemetry> {
    const saved = (await this.ctx.storage.get<SandboxTelemetry>(TELEMETRY_KEY)) ?? EMPTY_TELEMETRY;
    return { status: await this.status(), ...EMPTY_TELEMETRY, ...saved };
  }
  private async destroyRuntime(): Promise<boolean> {
    const container = this.container();
    this.ready = false;
    ++this.runtimeGeneration;
    if (!container.running) return false;
    await container.destroy("restore committed workspace");
    return true;
  }
  async gc(options?: Parameters<WorkspaceManager["gc"]>[0]): ReturnType<WorkspaceManager["gc"]> {
    try { return await this.collectGc(() => this.workspace.gc(options)); }
    catch (error) {
      if (options?.dryRun === false) await this.reconcileAlarm(Date.now() + 300_000);
      throw error;
    }
  }
  private async collectGc<T extends GcReport | undefined>(work: () => Promise<T>, scratchFloorAt?: number | null): Promise<T> {
    const report = await work();
    if (report && !report.dryRun) {
      await this.reconcileAlarm(report.phase === "done" ? null : Date.now() + 30_000, scratchFloorAt);
      console.info({ event: "workspace_gc_progress", ...report });
    }
    return report;
  }
  resetRuntime(): Promise<{ reset: boolean }> { return this.workspace.resetRuntime(); }
  skillBash(input: SkillBashInput): Promise<SkillRunOutcome> { return this.skillState.runBash(input); }
  skillStateList(skill: string): Promise<SkillStateSummary> { return this.skillState.list(skill); }
  skillStateImport(input: { skill: string; files: Array<{ path: string; bytes: Uint8Array }> }): Promise<SkillStateSummary> { return this.skillState.importFiles(input); }
  skillStateClear(skill: string): Promise<{ cleared: true }> { return this.skillState.clear(skill); }
}
