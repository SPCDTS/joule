import { DirectoryBackup } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { ASSET_PREFIX, cleanFileName, imageMime } from "../media/model";
import { MediaRepository, scopePrefix, type AssetRef } from "../media/repository";
import { TokenVault } from "../shared/crypto";
import { publicOrigin } from "../mcp/config";
import { logDiag } from "../shared/diagnostics";
import { SkillStateManager, type SkillBashInput, type SkillRunOutcome, type SkillStateSummary } from "../skill-runtime/state";
import { classifyContainerExit, SandboxError, workspaceRootFor, type ExecResult, type ExportedOutput, type FileEdit, type ReadResult, type WorkspaceCancelSummary, type WorkspaceStorageKind } from "./client";
import { computeLayerfsUsage, deleteLayerfsObjectsWithStats, layerfsConfigured, layerfsMaxBytes, layerfsStoreFetch, layerfsStoreKey, mintLayerfsCredentials } from "./layerfs-gateway";
import type { LayerfsLedgerStatus, LayerfsStoreMetrics } from "./layerfs-quota-ledger";
import {
  beginPrewarmEpisode,
  buildLifecycleSnapshot,
  cloneLifecycleState,
  defaultSandboxLifecyclePolicy,
  evaluateKeepalive,
  evaluatePrewarmEligibility,
  recordPrewarmFailure,
  recordWorkspaceOpBegin,
  recordWorkspaceOpEnd,
  SANDBOX_BASE_IDLE_MS,
  settleEpisodeOnStop,
  type KeepaliveDecision,
  type SandboxLifecyclePolicy,
  type SandboxLifecycleSnapshot,
  type SandboxLifecycleState,
  type WorkspaceOpTransition,
} from "./lifecycle";
import { nativeSandboxClient } from "./native";
import { ObjectFiles, persistentFileKey, temporaryFileRef } from "./object-files";
import { layerfsMountProbeEnabled, layerfsTimingEnabled, type ColdStart, type LayerfsWarmSummary } from "./startup";
import { isWorkspaceRunContended, type WorkspaceRunTiming, type WorkspaceTimingSummary } from "./timing";
import { WorkspaceManager, type ScratchStatus, type WorkspaceCancelInput, type WorkspaceOperation, type WorkspaceOperationResult, type WorkspacePrewarmOutcome, type WorkspaceRunResult } from "./workspace";

export type SandboxRunWithTimingResult =
  | { outcome: { status: "committed"; result: WorkspaceOperationResult }; timing: WorkspaceRunTiming }
  | { outcome: { status: "unknown"; operationId: string; issuesJson?: string }; timing: WorkspaceRunTiming }
  | { outcome: Extract<WorkspaceRunResult, { status: "aborted" }>; timing: WorkspaceRunTiming }
  | { outcome: { status: "failed"; error: string; issuesJson?: string }; timing: WorkspaceRunTiming };

export type SandboxStatus = "running" | "stopped" | "unavailable";
export type { SandboxLifecycleSnapshot };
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
type SandboxTelemetry = { bootCount: number; lastBootMs: number | null; lastBootAt: number | null; exitCount: number; lastExitAt: number | null; lastExitCode: string | null; execCount: number; timeoutCount: number; oomCount?: number; lastOomAt?: number | null; scratchRestoreFailures?: number; lastScratchRestoreFailureAt?: number | null; outExportFailures?: number; lastOutExportFailureAt?: number | null; contendedOps?: number; maxQueueMs?: number; lastQueueMs?: number; lastTiming?: WorkspaceRunTiming };
const TELEMETRY_KEY = "sandbox:telemetry";
const LIFECYCLE_KEY = "sandbox:lifecycle";
const POLICY_CACHE_MS = 5_000;
const EMPTY_TELEMETRY: SandboxTelemetry = { bootCount: 0, lastBootMs: null, lastBootAt: null, exitCount: 0, lastExitAt: null, lastExitCode: null, execCount: 0, timeoutCount: 0, oomCount: 0, lastOomAt: null, scratchRestoreFailures: 0, lastScratchRestoreFailureAt: null, outExportFailures: 0, lastOutExportFailureAt: null, contendedOps: 0, maxQueueMs: 0 };

export type WorkspaceSummary = { container: SandboxStatus; storage?: WorkspaceStorageKind; layerfs?: LayerfsSummary | null; scratch: ScratchStatus; timing?: WorkspaceTimingSummary; objects: { files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean }; lifecycle?: SandboxLifecycleSnapshot };
type AdminSandboxHandle = Pick<SandboxDO, "status" | "storageMode" | "setStorageMode" | "layerfsSummary" | "scratchStatus" | "listObjects" | "readObject" | "writeObject" | "deleteObject" | "resetRuntime" | "clearScratch" | "purge" | "gc"> & { lifecycleStatus?: SandboxDO["lifecycleStatus"]; timingSummary?(): Promise<WorkspaceTimingSummary> };
export function createWorkspaceAdminApi(deps: { sandbox(): AdminSandboxHandle | Promise<AdminSandboxHandle> }) {
  return {
    async summary(): Promise<WorkspaceSummary> {
      const sb = await deps.sandbox();
      const [container, storage, layerfs, scratch, objects, lifecycle, timing] = await Promise.all([
        sb.status(),
        typeof sb.storageMode === "function" ? sb.storageMode() : Promise.resolve("scratch" as WorkspaceStorageKind),
        typeof sb.layerfsSummary === "function" ? sb.layerfsSummary() : Promise.resolve(null),
        sb.scratchStatus(),
        sb.listObjects("", 500),
        typeof sb.lifecycleStatus === "function" ? sb.lifecycleStatus().catch(() => undefined) : Promise.resolve(undefined),
        typeof sb.timingSummary === "function" ? sb.timingSummary() : Promise.resolve(undefined),
      ]);
      return { container, storage, layerfs, scratch, ...(timing ? { timing } : {}), objects, ...(lifecycle ? { lifecycle } : {}) };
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
  static readonly IDLE_MS = SANDBOX_BASE_IDLE_MS;
  private ready = false;
  private runtimeGeneration = 0;
  private currentStorage: WorkspaceStorageKind = "scratch";
  private layerfsInitializedFlag = false;
  private activeOps = 0;
  private lastActivityAt = 0;
  private lifecycleCache: SandboxLifecycleState | null = null;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private cachedPolicy: { policy: SandboxLifecyclePolicy; at: number } | null = null;
  private nextIdleTimeoutMs: number | null = null;
  private prewarmToken = 0;
  private prewarmAbort: AbortController | null = null;
  private prewarmInFlightPromise: Promise<
    | WorkspacePrewarmOutcome
    | { status: "skipped"; reason: "disabled" | "storage_scope" | "cooldown" | "budget" | "sandbox_unavailable" }
  > | null = null;
  private prewarmLease: { threadId?: string; turnId?: string; reason?: string; expiresAt: number } | null = null;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS workspace_config (id INTEGER PRIMARY KEY CHECK(id = 1), storage TEXT NOT NULL DEFAULT 'scratch')");
      const cols = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(workspace_config)").toArray();
      if (!cols.some(c => c.name === "layerfs_initialized")) {
        this.ctx.storage.sql.exec("ALTER TABLE workspace_config ADD COLUMN layerfs_initialized INTEGER NOT NULL DEFAULT 0");
        const existing = this.ctx.storage.sql.exec<{ storage: string }>("SELECT storage FROM workspace_config WHERE id=1").toArray()[0];
        if (existing?.storage === "layerfs") {
          const opsTable = this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_ops'").toArray();
          if (opsTable.length && this.ctx.storage.sql.exec("SELECT 1 FROM workspace_ops WHERE state='committed' LIMIT 1").toArray()[0]) {
            this.ctx.storage.sql.exec("UPDATE workspace_config SET layerfs_initialized=1 WHERE id=1");
          }
        }
      }
      const row = this.ctx.storage.sql.exec<{ storage: string; layerfs_initialized?: number }>("SELECT storage, layerfs_initialized FROM workspace_config WHERE id=1").toArray()[0];
      if (row?.storage === "layerfs") this.currentStorage = "layerfs";
      this.layerfsInitializedFlag = Boolean(row?.layerfs_initialized);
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
    layerfsConfig: async opts => {
      if (!layerfsConfigured(this.env) || !this.env.LAYERFS_SIGNING_KEY?.trim()) throw new Error("layerfs_unconfigured");
      const origin = publicOrigin(this.env.PUBLIC_ORIGIN);
      if (!origin) throw new Error("layerfs_unconfigured");
      const creds = await mintLayerfsCredentials({
        signingKey: this.env.LAYERFS_SIGNING_KEY.trim(),
        storeKey: this.layerfsKey(),
        origin,
        nowMs: Date.now(),
        ...(opts?.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
      });
      const probe = !opts?.existingOnly && this.mountProbeUntil > Date.now() && layerfsMountProbeEnabled(this.env);
      if (probe) this.mountProbeUntil = 0;
      return { ...creds, project: "workspace", branch: "work", ...(probe ? { invalidMountBranch: true } : {}), ...(opts?.existingOnly ? { existingOnly: true } : {}) };
    },
    layerfsInitialized: () => this.layerfsInitializedFlag,
    onLayerfsInitialized: () => this.markLayerfsInitialized(),
    warmContainerOnly: async () => { await this.startRuntime(this.nextIdleTimeoutMs ?? undefined); },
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
    layerfsQuotaSummary: this.env.LAYERFS_QUOTA
      ? async () => {
          const storeKey = this.layerfsKey();
          return this.env.LAYERFS_QUOTA!.getByName(storeKey).summary({ storeKey, maxBytes: layerfsMaxBytes(this.env), skipAutoReconcile: true });
        }
      : undefined,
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
    runtimeHooks: {
      prepare: async () => {
        const now = Date.now();
        const policy = await this.loadSandboxPolicy();
        const containerRunning = Boolean(this.ctx.container?.running);
        let state = await this.readLifecycleState();
        if (!containerRunning && state.episode) {
          this.prewarmLease = null;
          ({ state } = await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, now, "observed_stopped"); }));
        }
        const keepalive = evaluateKeepalive(state, policy, this.currentStorage, now);
        this.nextIdleTimeoutMs = keepalive.idleMs;
        return { keepalive };
      },
      ready: async (prep, boot) => {
        const { keepalive } = prep as { keepalive: KeepaliveDecision };
        const now = Date.now();
        if (!boot.coldBoot && this.ctx.container?.running) {
          await this.ctx.container.setInactivityTimeout(keepalive.idleMs).catch(() => {});
        }
        const { result: transition } = await this.mutateLifecycleState(s => recordWorkspaceOpBegin(s, {
          now,
          coldBoot: boot.coldBoot,
          keepalive,
          turnId: boot.turnId,
          turnFirst: boot.turnFirst,
        }));
        if (transition.wasPrewarmHit || transition.wasColdStart) this.prewarmLease = null;
        return { transition };
      },
      finish: async (handle, outcome) => {
        this.nextIdleTimeoutMs = null;
        const { transition } = handle as { transition: WorkspaceOpTransition };
        await this.mutateLifecycleState(s => {
          const finishedAt = Date.now();
          recordWorkspaceOpEnd(s, {
            finishedAt,
            durationMs: outcome.durationMs,
            isFirstOp: transition.isFirstOp,
            failed: outcome.failed,
          });
          if (outcome.failed && !this.ctx.container?.running) {
            settleEpisodeOnStop(s, finishedAt, "observed_stopped");
          }
        }).catch(() => {});
      },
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
    ++this.prewarmToken;
    this.prewarmAbort?.abort("storage_mode_changed");
    this.prewarmAbort = null;
    this.prewarmLease = null;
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
  private markLayerfsInitialized(): void {
    if (this.layerfsInitializedFlag) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO workspace_config(id, storage, layerfs_initialized) VALUES (1, ?, 1) ON CONFLICT(id) DO UPDATE SET layerfs_initialized=1",
      this.currentStorage,
    );
    this.layerfsInitializedFlag = true;
  }
  private async readLifecycleState(): Promise<SandboxLifecycleState> {
    if (this.lifecycleCache) return cloneLifecycleState(this.lifecycleCache);
    const stored = await this.ctx.storage.get<SandboxLifecycleState>(LIFECYCLE_KEY);
    const cloned = cloneLifecycleState(stored);
    this.lifecycleCache = cloned;
    return cloneLifecycleState(cloned);
  }
  private mutateLifecycleState<T>(mutate: (state: SandboxLifecycleState) => T): Promise<{ state: SandboxLifecycleState; result: T }> {
    const run = this.lifecycleQueue.then(async () => {
      const state = await this.readLifecycleState();
      const result = mutate(state);
      await this.ctx.storage.put(LIFECYCLE_KEY, state);
      this.lifecycleCache = cloneLifecycleState(state);
      return { state, result };
    });
    this.lifecycleQueue = run.then(() => undefined, () => undefined);
    return run;
  }
  async invalidateLifecyclePolicy(): Promise<void> {
    this.cachedPolicy = null;
  }
  private async loadSandboxPolicy(fresh = false): Promise<SandboxLifecyclePolicy> {
    const now = Date.now();
    if (!fresh && this.cachedPolicy && now - this.cachedPolicy.at < POLICY_CACHE_MS) {
      return this.cachedPolicy.policy;
    }
    let policy: SandboxLifecyclePolicy | undefined;
    try {
      const ops = await this.env.REGISTRY.getByName("main").opsSettings();
      policy = ops?.value?.sandbox;
    } catch {
      // Fallback to env defaults when RegistryDO is unavailable in isolated tests.
    }
    const resolved = policy ?? defaultSandboxLifecyclePolicy(this.env);
    this.cachedPolicy = { policy: resolved, at: now };
    return resolved;
  }
  private async startRuntime(idleTimeoutMsOverride?: number): Promise<Container> {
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
      }).finally(() => {
        if (this.runtimeGeneration === generation) {
          this.ready = false;
          this.prewarmLease = null;
          this.ctx.waitUntil(this.mutateLifecycleState(s => { settleEpisodeOnStop(s, Date.now(), "observed_stopped"); }).catch(() => {}));
        }
      }));
    }
    await container.setInactivityTimeout(idleTimeoutMsOverride ?? this.nextIdleTimeoutMs ?? SandboxDO.IDLE_MS);
    this.ready = true; this.lastActivityAt = Date.now();
    if (booting) {
      const now = Date.now();
      this.ctx.waitUntil(Promise.all([this.updateTelemetry(t => ({ ...t, bootCount: t.bootCount + 1, lastBootMs: Math.max(0, now - bootStarted), lastBootAt: now })), this.env.REGISTRY.getByName("main").resolveAlert("sandbox_error", scope, "web")]).catch(() => {}));
    }
    return container;
  }
  private runTracked(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean }): Promise<{ outcome: WorkspaceRunResult; timing: WorkspaceRunTiming }> {
    return this.trackActivity(async () => {
      let run: { outcome: WorkspaceRunResult; timing: WorkspaceRunTiming };
      try {
        run = await this.workspace.runWithTiming(input);
      } catch (error) {
        if (error instanceof SandboxError && error.issues !== undefined) {
          throw new Error(`${error.message}:${JSON.stringify(error.issues)}`);
        }
        throw error;
      }
      const { outcome: out, timing } = run;
      const isCommittedExec = input.operation.kind === "exec" && out.status === "committed" && "stdout" in out.result;
      const contended = isWorkspaceRunContended(timing) && (timing.queuedAhead > 0 || timing.queueMs >= 50);
      if (isCommittedExec || contended) {
        const timedOut = isCommittedExec && Boolean((out.result as ExecResult).timedOut);
        const oomKilled = isCommittedExec && Boolean((out.result as ExecResult).oomKilled);
        const now = Date.now();
        this.ctx.waitUntil(this.updateTelemetry(t => ({
          ...t,
          ...(isCommittedExec ? {
            execCount: t.execCount + 1,
            timeoutCount: t.timeoutCount + (timedOut ? 1 : 0),
            oomCount: (t.oomCount ?? 0) + (oomKilled ? 1 : 0),
            ...(oomKilled ? { lastOomAt: now } : {}),
          } : {}),
          ...(contended ? { contendedOps: (t.contendedOps ?? 0) + 1 } : {}),
          maxQueueMs: Math.max(t.maxQueueMs ?? 0, timing.queueMs),
          lastQueueMs: timing.queueMs,
          lastTiming: timing,
        })).catch(() => {}));
        if (isCommittedExec && oomKilled) {
          const execOut = out.result as ExecResult;
          logDiag(this.env, this.ctx, {
            level: "warn",
            subsystem: "sandbox",
            actor: this.alertScope(),
            event: "sandbox_exec_oom_killed",
            code: "oom_killed",
            detail: { timedOut, ...(execOut.code !== null ? { exitCode: execOut.code } : {}) },
          });
        }
      }
      return run;
    });
  }
  async run(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean }): Promise<WorkspaceRunResult> {
    return (await this.runTracked(input)).outcome;
  }
  async runWithTiming(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean }): Promise<SandboxRunWithTimingResult> {
    const { outcome, timing } = await this.runTracked(input);
    if (outcome.status === "failed") {
      return {
        outcome: {
          status: "failed",
          error: outcome.error,
          ...(outcome.issues !== undefined ? { issuesJson: JSON.stringify(outcome.issues) } : {}),
        },
        timing,
      };
    }
    if (outcome.status === "unknown") {
      return {
        outcome: {
          status: "unknown",
          operationId: outcome.operationId,
          ...(outcome.issues !== undefined ? { issuesJson: JSON.stringify(outcome.issues) } : {}),
        },
        timing,
      };
    }
    if (outcome.status === "aborted") {
      return { outcome, timing };
    }
    return { outcome, timing };
  }
  async timingSummary(): Promise<WorkspaceTimingSummary> { return this.workspace.timingSummary(); }
  cancelOperations(input: WorkspaceCancelInput): Promise<WorkspaceCancelSummary> {
    return this.workspace.cancelOperations(input);
  }
  private async result(operation: WorkspaceOperation, operationId?: string, turn?: { turnId?: string; turnFirst?: boolean }) {
    const run = await this.run({ operationId: operationId ?? crypto.randomUUID(), operation, ...turn });
    if (run.status !== "committed") {
      const code = run.status === "aborted" ? "operation_aborted" : run.status === "unknown" ? "operation_unknown" : run.error;
      throw new Error("issues" in run && run.issues !== undefined ? `${code}:${JSON.stringify(run.issues)}` : code);
    }
    return run.result;
  }
  async exec(cmd: string, options: { cwd?: string; timeoutMs: number; operationId?: string; turnId?: string; turnFirst?: boolean }): Promise<ExecResult> { const r = await this.result({ kind: "exec", command: cmd, cwd: options.cwd, timeoutMs: options.timeoutMs }, options.operationId, { turnId: options.turnId, turnFirst: options.turnFirst }); if (!("stdout" in r)) throw new Error("sandbox_error"); return r; }
  async readFile(path: string, options: { offset?: number; limit?: number; turnId?: string; turnFirst?: boolean } = {}): Promise<ReadResult> { const r = await this.result({ kind: "read", path, offset: options.offset, limit: options.limit }, undefined, { turnId: options.turnId, turnFirst: options.turnFirst }); if (!("text" in r) && !("kind" in r)) throw new Error("sandbox_error"); return r; }
  async writeFile(path: string, content: string | Uint8Array, operationId?: string, turn?: { turnId?: string; turnFirst?: boolean }): Promise<{ bytes: number }> { const r = await this.result(typeof content === "string" ? { kind: "write", path, text: content } : { kind: "writeBytes", path, data: content }, operationId, turn); if (!("bytes" in r)) throw new Error("sandbox_error"); return r; }
  readObject(key: string) { return this.objects.read(key); }
  writeObject(key: string, content: string | Uint8Array) { return this.objects.write(key, content); }
  deleteObject(key: string) { return this.objects.delete(key); }
  listObjects(prefix?: string, limit?: number) { return this.objects.list(prefix, limit); }
  createOutputPrefix(prefix = "output-") { return Promise.resolve(this.objects.outputPrefix(prefix)); }
  async editFile(path: string, edits: FileEdit[], operationId?: string, turn?: { turnId?: string; turnFirst?: boolean }): Promise<{ replaced: number }> { const r = await this.result({ kind: "edit", path, edits }, operationId, turn); if (!("replaced" in r)) throw new Error("sandbox_error"); return r; }
  readBlob(path: string, maxBytes?: number, turn?: { turnId?: string; turnFirst?: boolean }) { return this.trackActivity(() => this.workspace.readBlob(path, maxBytes, turn)); }
  readSkillDir(path: string, turn?: { turnId?: string; turnFirst?: boolean }) { return this.trackActivity(() => this.workspace.readSkillDir(path, turn)); }
  async scratchStatus() { return this.workspace.scratchStatus(); }
  async exportAsset(path: string, scope: string, name?: string): Promise<AssetRef> {
    const file = path.startsWith("r2://") ? { bytes: await this.readObject(path), name: path.split("/").at(-1)! } : await this.readBlob(path);
    return new MediaRepository({ bucket: this.env.ASSETS, scope }).put({ ...file, name: name ?? file.name, kind: imageMime(file.bytes) ? "image" : "file" });
  }
  async status(): Promise<SandboxStatus> { const c = this.ctx.container; return !c ? "unavailable" : c.running ? "running" : "stopped"; }
  private async snapshotLifecycle(now = Date.now()): Promise<SandboxLifecycleSnapshot> {
    const c = this.ctx.container;
    const containerAvailable = Boolean(c);
    const containerRunning = Boolean(c?.running);
    const policy = await this.loadSandboxPolicy();
    let state = await this.readLifecycleState();
    if (!containerRunning && state.episode) {
      this.prewarmLease = null;
      ({ state } = await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, now, "observed_stopped"); }));
    }
    return buildLifecycleSnapshot(state, policy, { containerAvailable, containerRunning, now });
  }
  async lifecycleStatus(): Promise<SandboxLifecycleSnapshot> {
    return this.snapshotLifecycle();
  }
  async telemetry(): Promise<{ status: SandboxStatus } & SandboxTelemetry & { lifecycle: SandboxLifecycleSnapshot; timing: WorkspaceTimingSummary }> {
    const [status, stored, lifecycle] = await Promise.all([
      this.status(),
      this.ctx.storage.get<SandboxTelemetry>(TELEMETRY_KEY),
      this.snapshotLifecycle(),
    ]);
    return { status, ...EMPTY_TELEMETRY, ...(stored ?? EMPTY_TELEMETRY), lifecycle, timing: this.workspace.timingSummary() };
  }
  async prewarm(input: { threadId?: string; turnId?: string; reason?: string } = {}): Promise<
    | WorkspacePrewarmOutcome
    | { status: "skipped"; reason: "disabled" | "storage_scope" | "cooldown" | "budget" | "sandbox_unavailable" }
  > {
    if (this.prewarmInFlightPromise) {
      const outcome = await this.prewarmInFlightPromise;
      if (outcome.status === "skipped") return outcome;
      if (outcome.status === "already_warm") return { status: "already_warm" };
      await this.mutateLifecycleState(s => { s.metrics.prewarmCoalesced += 1; }).catch(() => {});
      return { status: "coalesced" };
    }
    const run = this.executePrewarm(input).finally(() => {
      if (this.prewarmInFlightPromise === run) this.prewarmInFlightPromise = null;
    });
    this.prewarmInFlightPromise = run;
    return run;
  }
  private async executePrewarm(input: { threadId?: string; turnId?: string; reason?: string }): Promise<
    | WorkspacePrewarmOutcome
    | { status: "skipped"; reason: "disabled" | "storage_scope" | "cooldown" | "budget" | "sandbox_unavailable" }
  > {
    if (!this.ctx.container) return { status: "skipped", reason: "sandbox_unavailable" };
    if (this.workspace.isPrewarmInFlight()) {
      const outcome = await this.workspace.prewarm({ credentialTtlMs: 180_000 });
      if (outcome.status === "coalesced") {
        await this.mutateLifecycleState(s => { s.metrics.prewarmCoalesced += 1; }).catch(() => {});
      }
      return outcome;
    }
    if (this.activeOps > 0 || this.ctx.container.running || this.workspace.isPrewarmReady()) {
      return { status: "already_warm" };
    }
    const token = this.prewarmToken;
    const now = Date.now();
    const policy = await this.loadSandboxPolicy();
    if (token !== this.prewarmToken) return { status: "cancelled" };
    let state = await this.readLifecycleState();
    if (token !== this.prewarmToken) return { status: "cancelled" };
    if (!this.ctx.container.running && state.episode) {
      this.prewarmLease = null;
      ({ state } = await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, now, "observed_stopped"); }));
      if (token !== this.prewarmToken) return { status: "cancelled" };
    }
    const elig = evaluatePrewarmEligibility(state, policy, this.currentStorage, now);
    if (!elig.allowed) {
      if (elig.reason === "cooldown" || elig.reason === "budget") {
        await this.mutateLifecycleState(s => {
          if (elig.reason === "cooldown") s.metrics.prewarmSkippedCooldown += 1;
          else s.metrics.prewarmSkippedBudget += 1;
        }).catch(() => {});
      }
      return { status: "skipped", reason: elig.reason };
    }

    const ac = new AbortController();
    this.prewarmAbort = ac;
    this.prewarmLease = {
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      expiresAt: now + elig.credentialTtlMs,
    };

    const outcome = await this.workspace.prewarm({
      credentialTtlMs: elig.credentialTtlMs,
      signal: ac.signal,
      isCancelled: () => token !== this.prewarmToken,
      hooks: {
        onStart: async () => {
          this.nextIdleTimeoutMs = elig.idleMs;
          await this.mutateLifecycleState(s => { beginPrewarmEpisode(s, elig.idleMs, Date.now()); });
        },
        onFinish: async res => {
          this.nextIdleTimeoutMs = null;
          if (res.status === "warmed") {
            if (token !== this.prewarmToken) {
              this.prewarmLease = null;
              await this.destroyRuntime("explicit_stop").catch(() => {});
              return;
            }
            const nowDone = Date.now();
            if (this.ctx.container?.running) {
              await this.ctx.container.setInactivityTimeout(elig.idleMs).catch(() => {});
            }
            await this.mutateLifecycleState(s => {
              if (s.episode?.origin === "prewarm" && s.episode.lastOpAt === null) {
                s.episode.lastTimeoutSetAt = nowDone;
                s.episode.appliedIdleMs = elig.idleMs;
              }
            }).catch(() => {});
            return;
          }
          if (res.status === "failed") {
            this.prewarmLease = null;
            await this.mutateLifecycleState(s => { recordPrewarmFailure(s, Date.now()); }).catch(() => {});
            logDiag(this.env, this.ctx, {
              level: "warn",
              subsystem: "sandbox",
              actor: this.alertScope(),
              event: "sandbox_prewarm_failed",
              code: res.reason,
              error: res.error,
              detail: { storage: this.currentStorage, reason: input.reason ?? "targeted" },
            });
            return;
          }
          if (res.status === "cancelled") {
            this.prewarmLease = null;
            await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, Date.now(), "explicit_stop"); }).catch(() => {});
          }
        },
      },
    });
    if (this.prewarmAbort === ac) this.prewarmAbort = null;
    if (outcome.status === "coalesced") {
      await this.mutateLifecycleState(s => { s.metrics.prewarmCoalesced += 1; }).catch(() => {});
    }
    return outcome;
  }
  async cancelPrewarm(opts: { threadId?: string; turnId?: string } = {}): Promise<{ cancelled: boolean; reset: boolean }> {
    const lease = this.prewarmLease;
    if (opts.threadId && lease && lease.threadId && lease.threadId !== opts.threadId) {
      return { cancelled: false, reset: false };
    }
    if (opts.turnId && lease?.turnId && lease.turnId !== opts.turnId) {
      return { cancelled: false, reset: false };
    }
    let cancelled = false;
    if (this.prewarmAbort || this.prewarmInFlightPromise || this.workspace.isPrewarmInFlight()) {
      ++this.prewarmToken;
      this.prewarmAbort?.abort("prewarm_cancelled");
      this.prewarmAbort = null;
      cancelled = true;
    }
    this.prewarmLease = null;
    const { reset } = await this.workspace.cancelUnusedPrewarm(async () => {
      const state = await this.readLifecycleState();
      if (!state.episode || state.episode.origin !== "prewarm" || state.episode.lastOpAt !== null) return false;
      if (opts.threadId && lease?.threadId && lease.threadId !== opts.threadId) return false;
      return true;
    });
    if (reset) {
      cancelled = true;
      await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, Date.now(), "explicit_stop"); }).catch(() => {});
    }
    return { cancelled, reset };
  }
  private async destroyRuntime(reason: "explicit_stop" | "observed_stopped" = "explicit_stop"): Promise<boolean> {
    const c = this.ctx.container;
    this.ready = false;
    ++this.runtimeGeneration;
    const running = Boolean(c?.running);
    if (running) await c!.destroy("reset sandbox container");
    await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, Date.now(), reason); }).catch(() => {});
    return running;
  }
  gc(options?: Parameters<WorkspaceManager["gc"]>[0]) { return this.workspace.gc(options); }
  resetRuntime() {
    ++this.prewarmToken;
    this.prewarmAbort?.abort("runtime_reset");
    this.prewarmAbort = null;
    this.prewarmLease = null;
    return this.workspace.resetRuntime();
  }
  clearScratch() {
    ++this.prewarmToken;
    this.prewarmAbort?.abort("clear_scratch");
    this.prewarmAbort = null;
    this.prewarmLease = null;
    return this.workspace.clearScratch();
  }
  async purge(): Promise<{ clearedScratch: boolean; reset: boolean; deletedObjects: number }> {
    ++this.prewarmToken;
    this.prewarmAbort?.abort("purge");
    this.prewarmAbort = null;
    this.prewarmLease = null;
    const ws = await this.workspace.purge();
    this.mountProbeUntil = 0;
    this.ctx.storage.sql.exec("UPDATE workspace_config SET layerfs_initialized=0 WHERE id=1");
    this.layerfsInitializedFlag = false;
    const obj = await this.objects.deleteAll();
    return { ...ws, deletedObjects: obj.deleted };
  }
  skillBash(input: SkillBashInput): Promise<SkillRunOutcome> { return this.trackActivity(() => this.skillState.runBash(input)); }
  skillStateList(skill: string): Promise<SkillStateSummary> { return this.trackActivity(() => this.skillState.list(skill)); }
  skillStateImport(input: { skill: string; files: Array<{ path: string; bytes: Uint8Array }> }): Promise<SkillStateSummary> { return this.trackActivity(() => this.skillState.importFiles(input)); }
  skillStateClear(skill: string): Promise<{ cleared: true }> { return this.trackActivity(() => this.skillState.clear(skill)); }
}
