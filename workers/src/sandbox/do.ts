import { DirectoryBackup } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { ASSET_PREFIX, cleanFileName, imageMime } from "../media/model";
import { MediaRepository, scopePrefix, type AssetRef } from "../media/repository";
import { TokenVault } from "../shared/crypto";
import { publicOrigin } from "../mcp/config";
import { logDiag } from "../shared/diagnostics";
import { SkillStateManager, type SkillBashInput, type SkillRunOutcome, type SkillStateSummary } from "../skill-runtime/state";
import { classifyContainerExit, SandboxError, workspaceRootFor, type ExecResult, type ExportedOutput, type FileEdit, type ReadResult, type WorkspaceStorageKind } from "./client";
import { computeLayerfsUsage, deleteLayerfsObjectsWithStats, layerfsConfigured, layerfsMaxBytes, layerfsStoreFetch, layerfsStoreKey, mintLayerfsCredentials } from "./layerfs-gateway";
import type { LayerfsLedgerStatus, LayerfsStoreMetrics } from "./layerfs-quota-ledger";
import { nativeSandboxClient } from "./native";
import { ObjectFiles, persistentFileKey, temporaryFileRef } from "./object-files";
import { layerfsMountProbeEnabled, layerfsTimingEnabled, type ColdStart, type LayerfsWarmSummary } from "./startup";
import { WorkspaceManager, type ScratchStatus, type WorkspaceOperation, type WorkspaceRunResult } from "./workspace";

export type SandboxStatus = "running" | "stopped" | "unavailable";
export type LayerfsSummary = {
  lastColdStart?: ColdStart;
  warm?: LayerfsWarmSummary;
  configured: boolean;
  storeKey: string;
  objects: number;
  bytes: number;
  maxBytes: number;
  truncated: boolean;
  reservedBytes?: number;
  ledgerStatus?: LayerfsLedgerStatus;
  reconciledAt?: number | null;
  driftBytes?: number;
  metrics?: LayerfsStoreMetrics;
};
type SandboxTelemetry = { bootCount: number; lastBootMs: number | null; lastBootAt: number | null; exitCount: number; lastExitAt: number | null; lastExitCode: string | null; execCount: number; timeoutCount: number; oomCount?: number; lastOomAt?: number | null; scratchRestoreFailures?: number; lastScratchRestoreFailureAt?: number | null; outExportFailures?: number; lastOutExportFailureAt?: number | null };
const TELEMETRY_KEY = "sandbox:telemetry";
const EMPTY_TELEMETRY: SandboxTelemetry = { bootCount: 0, lastBootMs: null, lastBootAt: null, exitCount: 0, lastExitAt: null, lastExitCode: null, execCount: 0, timeoutCount: 0, oomCount: 0, lastOomAt: null, scratchRestoreFailures: 0, lastScratchRestoreFailureAt: null, outExportFailures: 0, lastOutExportFailureAt: null };

export type WorkspaceSummary = { container: SandboxStatus; storage?: WorkspaceStorageKind; layerfs?: LayerfsSummary | null; scratch: ScratchStatus; objects: { files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean } };
type AdminSandboxHandle = Pick<SandboxDO, "status" | "storageMode" | "setStorageMode" | "layerfsSummary" | "scratchStatus" | "listObjects" | "readObject" | "writeObject" | "deleteObject" | "resetRuntime" | "clearScratch" | "purge" | "gc">;
export function createWorkspaceAdminApi(deps: { sandbox(): AdminSandboxHandle | Promise<AdminSandboxHandle> }) {
  return {
    async summary(): Promise<WorkspaceSummary> {
      const sb = await deps.sandbox();
      const [container, storage, layerfs, scratch, objects] = await Promise.all([
        sb.status(),
        typeof sb.storageMode === "function" ? sb.storageMode() : Promise.resolve("scratch" as WorkspaceStorageKind),
        typeof sb.layerfsSummary === "function" ? sb.layerfsSummary() : Promise.resolve(null),
        sb.scratchStatus(),
        sb.listObjects("", 500),
      ]);
      return { container, storage, layerfs, scratch, objects };
    },
    async download(input: { key: string }): Promise<{ bytes: Uint8Array; name: string }> { const key = persistentFileKey(input.key); return { bytes: await (await deps.sandbox()).readObject(key), name: key.split("/").at(-1) ?? "file" }; },
    async write(input: { key: string; bytes: Uint8Array }): Promise<{ key: string; bytes: number }> { const key = persistentFileKey(input.key); const { bytes } = await (await deps.sandbox()).writeObject(key, input.bytes); return { key, bytes }; },
    async remove(input: { key: string }): Promise<{ deleted: true; key: string }> { const key = persistentFileKey(input.key); await (await deps.sandbox()).deleteObject(key); return { deleted: true, key }; },
    async setStorage(storage: WorkspaceStorageKind): Promise<{ storage: WorkspaceStorageKind; reset: boolean }> { return (await deps.sandbox()).setStorageMode(storage); },
    async gc(options?: { dryRun?: boolean; graceMs?: number }) { return (await deps.sandbox()).gc(options); },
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
  private currentStorage: WorkspaceStorageKind = "scratch";
  private activeOps = 0;
  private lastActivityAt = 0;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS workspace_config (id INTEGER PRIMARY KEY CHECK(id = 1), storage TEXT NOT NULL DEFAULT 'scratch')");
      const row = this.ctx.storage.sql.exec<{ storage: string }>("SELECT storage FROM workspace_config WHERE id=1").toArray()[0];
      if (row?.storage === "layerfs") this.currentStorage = "layerfs";
    });
  }
  private readonly objects = new ObjectFiles(this.env.ASSETS, this.ctx.id.toString());
  // 仅管理台在测试环境创建测试资源时可设置，只影响首次挂载，不写入持久化状态。
  private mountProbeUntil = 0;
  private readonly client = nativeSandboxClient({
    container: () => this.startRuntime(),
    workspaceRoot: () => workspaceRootFor(this.currentStorage),
    scratchBackup: async () => new DirectoryBackup(await this.startRuntime(), this.ctx.exports.DirectoryBackupGateway, { binding: "ASSETS", prefix: `${await scopePrefix("workspace:" + this.ctx.id)}/scratch/` }),
    dirCache: async () => { const prefix = `${ASSET_PREFIX}/dir-cache/`; return { bucket: this.env.ASSETS, prefix, backup: async () => new DirectoryBackup(await this.startRuntime(), this.ctx.exports.DirectoryBackupGateway, { binding: "ASSETS", prefix }) }; },
  });
  private readonly workspace = new WorkspaceManager({
    workspace: `workspace:${this.ctx.id.toString()}`, bucket: this.env.ASSETS, storage: this.ctx.storage, runtime: this.client,
    storageMode: () => this.currentStorage,
    timingEnabled: () => layerfsTimingEnabled(this.env),
    layerfsConfig: async () => {
      if (!layerfsConfigured(this.env) || !this.env.LAYERFS_SIGNING_KEY?.trim()) throw new Error("layerfs_unconfigured");
      const origin = publicOrigin(this.env.PUBLIC_ORIGIN);
      if (!origin) throw new Error("layerfs_unconfigured");
      const creds = await mintLayerfsCredentials({ signingKey: this.env.LAYERFS_SIGNING_KEY.trim(), storeKey: this.layerfsKey(), origin });
      const probe = this.mountProbeUntil > Date.now() && layerfsMountProbeEnabled(this.env);
      this.mountProbeUntil = 0;
      return { ...creds, project: "workspace", branch: "work", ...(probe ? { invalidMountBranch: true } : {}) };
    },
    purgeLayerfs: async () => {
      const storeKey = this.layerfsKey();
      const del = await deleteLayerfsObjectsWithStats(this.env.ASSETS, storeKey);
      if (this.env.LAYERFS_QUOTA) {
        await this.env.LAYERFS_QUOTA.getByName(storeKey).markPurged({
          storeKey,
          truncated: del.truncated,
          listCalls: del.listCalls,
          listPages: del.listPages,
          listMs: del.listMs,
          deleteCalls: del.deleteCalls,
          deleteMs: del.deleteMs,
        }).catch(() => {});
      }
      if (layerfsConfigured(this.env)) {
        await layerfsStoreFetch(this.env, storeKey, "/v1/gc/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ grace_ms: 0 }),
        }).catch(() => {});
      }
    },
    gcLayerfs: async ({ dryRun, graceMs }) => {
      const storeKey = this.layerfsKey();
      const maxBytes = layerfsMaxBytes(this.env);
      if (dryRun) {
        if (this.env.LAYERFS_QUOTA) {
          const summary = await this.env.LAYERFS_QUOTA.getByName(storeKey).summary({ storeKey, maxBytes });
          return { scanned: summary.objects, candidates: 0, deleted: 0 };
        }
        const usage = await computeLayerfsUsage(this.env.ASSETS, storeKey);
        return { scanned: usage.objects, candidates: 0, deleted: 0 };
      }
      const before = this.env.LAYERFS_QUOTA
        ? await this.env.LAYERFS_QUOTA.getByName(storeKey).summary({ storeKey, maxBytes })
        : await computeLayerfsUsage(this.env.ASSETS, storeKey);
      if (layerfsConfigured(this.env)) {
        await layerfsStoreFetch(this.env, storeKey, "/v1/gc/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ grace_ms: Math.max(0, graceMs) }),
        }).catch(() => {});
      }
      if (this.env.LAYERFS_QUOTA) {
        const after = await this.env.LAYERFS_QUOTA.getByName(storeKey).reconcile({ storeKey, force: true });
        const deleted = Math.max(0, before.objects - after.objects);
        return { scanned: after.objects, candidates: deleted, deleted };
      }
      const usage = await computeLayerfsUsage(this.env.ASSETS, storeKey);
      return { scanned: usage.objects, candidates: 0, deleted: Math.max(0, before.objects - usage.objects) };
    },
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
  private layerfsKey(): string { return layerfsStoreKey(`workspace:${this.ctx.id.toString()}`); }
  async storageMode(): Promise<WorkspaceStorageKind> { return this.currentStorage; }
  async setStorageMode(next: WorkspaceStorageKind, probe = false): Promise<{ storage: WorkspaceStorageKind; reset: boolean }> {
    if (next !== "scratch" && next !== "layerfs") throw new Error("invalid_request");
    if (probe && (next !== "layerfs" || !layerfsMountProbeEnabled(this.env))) throw new Error("invalid_request");
    if (next === "layerfs" && !layerfsConfigured(this.env)) throw new Error("layerfs_unconfigured");
    if (next === this.currentStorage) return { storage: next, reset: false };
    const { reset } = await this.workspace.switchStorage(async () => {
      this.ctx.storage.sql.exec("INSERT INTO workspace_config(id, storage) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET storage=excluded.storage", next);
      this.currentStorage = next;
      this.mountProbeUntil = probe ? Date.now() + 120_000 : 0;
    });
    await this.reconcileAlarm();
    return { storage: next, reset };
  }
  async layerfsSummary(): Promise<LayerfsSummary | null> {
    if (this.currentStorage !== "layerfs") return null;
    const storeKey = this.layerfsKey();
    const maxBytes = layerfsMaxBytes(this.env);
    const timing = this.workspace.layerfsTiming();
    if (this.env.LAYERFS_QUOTA) {
      const s = await this.env.LAYERFS_QUOTA.getByName(storeKey).summary({ storeKey, maxBytes });
      return {
        ...timing,
        configured: layerfsConfigured(this.env),
        storeKey,
        objects: s.objects,
        bytes: s.bytes,
        maxBytes: s.maxBytes,
        truncated: s.truncated,
        reservedBytes: s.reservedBytes,
        ledgerStatus: s.status,
        reconciledAt: s.reconciledAt,
        driftBytes: s.driftBytes,
        metrics: s.metrics,
      };
    }
    const usage = await computeLayerfsUsage(this.env.ASSETS, storeKey);
    return { ...timing, configured: layerfsConfigured(this.env), storeKey, ...usage, maxBytes };
  }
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
  private async trackActivity<T>(work: () => Promise<T>): Promise<T> {
    this.activeOps++;
    this.lastActivityAt = Date.now();
    try { return await work(); }
    finally {
      this.activeOps = Math.max(0, this.activeOps - 1);
      this.lastActivityAt = Date.now();
    }
  }
  private async startRuntime(): Promise<Container> {
    const container = this.container(), booting = !container.running, bootStarted = booting ? Date.now() : 0, scope = this.alertScope();
    if (booting) {
      this.ready = false; const generation = ++this.runtimeGeneration; this.lastActivityAt = bootStarted;
      const images = container.images as Record<string, Container["images"]["sandbox"]>;
      const image = (this.currentStorage === "layerfs" ? images.sandbox_layerfs : images.sandbox) ?? container.images.sandbox;
      container.start({ image, enableInternet: true, instance: this.currentStorage === "layerfs" ? "basic" : "lite" });
      this.ctx.waitUntil(container.monitor().catch(async error => {
        if (this.runtimeGeneration !== generation) return;
        const active = this.activeOps > 0;
        const idleMs = this.lastActivityAt > 0 ? Math.max(0, Date.now() - this.lastActivityAt) : undefined;
        const exit = classifyContainerExit(error, { active });
        logDiag(this.env, this.ctx, {
          level: exit.expected ? "warn" : "error",
          subsystem: "sandbox",
          actor: scope,
          event: "sandbox_container_exit",
          code: exit.code,
          error,
          detail: {
            reason: exit.reason,
            expected: exit.expected,
            active,
            ...(exit.exitCode !== null ? { exitCode: exit.exitCode } : {}),
            ...(exit.signal ? { signal: exit.signal } : {}),
            ...(idleMs !== undefined ? { idleMs } : {}),
            ...(exit.message ? { message: exit.message } : {}),
          },
        });
        if (exit.expected) return;
        await this.updateTelemetry(t => ({ ...t, exitCount: t.exitCount + 1, lastExitAt: Date.now(), lastExitCode: exit.code })).catch(() => {});
        await this.env.REGISTRY.getByName("main").recordAlert({
          kind: "sandbox_error",
          scope,
          origin: "web",
          episode: `${this.ctx.id.toString()}:${generation}`,
          message: `沙箱容器异常退出（${exit.summary}），后续调用将自动重建。`,
        }).catch(() => {});
      }).finally(() => { if (this.runtimeGeneration === generation) this.ready = false; }));
    }
    await container.setInactivityTimeout(SandboxDO.IDLE_MS);
    this.ready = true; this.lastActivityAt = Date.now();
    if (booting) {
      const now = Date.now();
      this.ctx.waitUntil(Promise.all([this.updateTelemetry(t => ({ ...t, bootCount: t.bootCount + 1, lastBootMs: Math.max(0, now - bootStarted), lastBootAt: now })), this.env.REGISTRY.getByName("main").resolveAlert("sandbox_error", scope, "web")]).catch(() => {}));
    }
    return container;
  }
  run(input: { operationId: string; operation: WorkspaceOperation }): Promise<WorkspaceRunResult> {
    return this.trackActivity(async () => {
      let out: WorkspaceRunResult;
      try {
        out = await this.workspace.run(input);
      } catch (error) {
        if (error instanceof SandboxError && error.issues !== undefined) {
          throw new Error(`${error.message}:${JSON.stringify(error.issues)}`);
        }
        throw error;
      }
      if (input.operation.kind === "exec" && out.status === "committed" && "stdout" in out.result) {
        const timedOut = Boolean(out.result.timedOut), oomKilled = Boolean(out.result.oomKilled), now = Date.now();
        this.ctx.waitUntil(this.updateTelemetry(t => ({
          ...t,
          execCount: t.execCount + 1,
          timeoutCount: t.timeoutCount + (timedOut ? 1 : 0),
          oomCount: (t.oomCount ?? 0) + (oomKilled ? 1 : 0),
          ...(oomKilled ? { lastOomAt: now } : {}),
        })).catch(() => {}));
        if (oomKilled) {
          logDiag(this.env, this.ctx, {
            level: "warn",
            subsystem: "sandbox",
            actor: this.alertScope(),
            event: "sandbox_exec_oom_killed",
            code: "oom_killed",
            detail: { timedOut, ...(out.result.code !== null ? { exitCode: out.result.code } : {}) },
          });
        }
      }
      return out;
    });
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
  readBlob(path: string, maxBytes?: number) { return this.trackActivity(() => this.workspace.readBlob(path, maxBytes)); }
  readSkillDir(path: string) { return this.trackActivity(() => this.workspace.readSkillDir(path)); }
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
    this.mountProbeUntil = 0;
    const obj = await this.objects.deleteAll();
    return { ...ws, deletedObjects: obj.deleted };
  }
  skillBash(input: SkillBashInput): Promise<SkillRunOutcome> { return this.trackActivity(() => this.skillState.runBash(input)); }
  skillStateList(skill: string): Promise<SkillStateSummary> { return this.trackActivity(() => this.skillState.list(skill)); }
  skillStateImport(input: { skill: string; files: Array<{ path: string; bytes: Uint8Array }> }): Promise<SkillStateSummary> { return this.trackActivity(() => this.skillState.importFiles(input)); }
  skillStateClear(skill: string): Promise<{ cleared: true }> { return this.trackActivity(() => this.skillState.clear(skill)); }
}
