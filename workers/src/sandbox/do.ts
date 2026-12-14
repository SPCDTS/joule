import { DirectoryBackup } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { ASSET_PREFIX, cleanFileName, imageMime } from "../media/model";
import { sha256Hex } from "../shared/hash";
import { MediaRepository, scopePrefix, type AssetRef } from "../media/repository";
import { TokenVault } from "../shared/crypto";
import { publicOrigin } from "../mcp/config";
import { logDiag } from "../shared/diagnostics";
import { SkillStateManager, type SkillBashInput, type SkillRunOutcome, type SkillStateSummary } from "../skill-runtime/state";
import { classifyContainerExit, SandboxError, WORKSPACE_ROOT, workspaceRootFor, type ExecResult, type ExportedOutput, type FileEdit, type LayerfsBranchDiffResult, type LayerfsBranchForkResult, type LayerfsBranchMergeResult, type LayerfsBranchPublishResult, type LayerfsBranchRemoveResult, type LayerfsBranchStatus, type LayerfsSnapshotReadResult, type ReadResult, type SandboxClient, type SandboxDaemonStats, type SandboxResourceSnapshot, type WorkspaceCancelSummary, type WorkspaceOperationCancellation, type WorkspaceStorageKind } from "./client";
import { computeLayerfsUsage, deleteLayerfsObjectsWithStats, LAYERFS_STORE_KEY_PATTERN, layerfsConfigured, layerfsMaxBytes, layerfsStoreFetch, layerfsStoreKey, mintLayerfsCredentials, resolveLayerfsProjectStackId } from "./layerfs-gateway";
import { deriveLayerfsBranchId, isValidLayerfsBranchName, isValidLayerfsCommitOrBranchRef, isValidLayerfsCommitRef, LAYERFS_BRANCH_ID_RE, LAYERFS_STACK_ID_RE } from "./layerfs-identity";
import type { LayerfsLedgerStatus, LayerfsStoreMetrics } from "./layerfs-quota-ledger";
import {
  beginPrewarmEpisode,
  buildLifecycleSnapshot,
  cloneLifecycleState,
  defaultSandboxLifecyclePolicy,
  effectiveSandboxInlineCommit,
  effectiveSandboxScratchInstance,
  episodeIdleDeadline,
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
  type SandboxScratchInstance,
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
  storeEpoch?: number;
  borrowed?: boolean;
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
const POLICY_CACHE_MS = 2_000;
const EMPTY_TELEMETRY: SandboxTelemetry = { bootCount: 0, lastBootMs: null, lastBootAt: null, exitCount: 0, lastExitAt: null, lastExitCode: null, execCount: 0, timeoutCount: 0, oomCount: 0, lastOomAt: null, scratchRestoreFailures: 0, lastScratchRestoreFailureAt: null, outExportFailures: 0, lastOutExportFailureAt: null, contendedOps: 0, maxQueueMs: 0 };

export type WorkspaceInstanceInfo = {
  active: SandboxScratchInstance | null;
  configured: SandboxScratchInstance;
  configuredScratch: SandboxScratchInstance;
  inlineCommit: boolean;
  restartRequired: boolean;
};

export type WorkspaceSummary = {
  container: SandboxStatus;
  storage?: WorkspaceStorageKind;
  instance?: WorkspaceInstanceInfo;
  resources?: SandboxResourceSnapshot;
  daemonStats?: SandboxDaemonStats;
  layerfs?: LayerfsSummary | null;
  scratch: ScratchStatus & { lastColdStart?: ColdStart; warm?: LayerfsWarmSummary };
  timing?: WorkspaceTimingSummary;
  subMounts?: Array<{ mountKey: string; mountPath: string; branch: string; readOnly: boolean }>;
  subMountTimings?: Record<string, WorkspaceTimingSummary>;
  objects: { files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean };
  lifecycle?: SandboxLifecycleSnapshot;
};
type AdminSandboxHandle = Pick<SandboxDO, "status" | "storageMode" | "setStorageMode" | "layerfsSummary" | "scratchStatus" | "listObjects" | "readObject" | "writeObject" | "deleteObject" | "resetRuntime" | "clearScratch" | "resetLayerfs" | "purge" | "gc"> & {
  lifecycleStatus?: SandboxDO["lifecycleStatus"];
  instanceSummary?(): Promise<WorkspaceInstanceInfo>;
  scratchTimingSummary?(): Promise<{ lastColdStart?: ColdStart; warm?: LayerfsWarmSummary } | null>;
  workspaceResources?(): Promise<SandboxResourceSnapshot | null>;
  sandboxStats?(): Promise<{ stats?: SandboxDaemonStats; resources?: SandboxResourceSnapshot } | null>;
  timingSummary?(): Promise<WorkspaceTimingSummary>;
  subMountSummary?(): Array<{ mountKey: string; mountPath: string; branch: string; readOnly: boolean }> | Promise<Array<{ mountKey: string; mountPath: string; branch: string; readOnly: boolean }>>;
  subMountTimings?(): Record<string, WorkspaceTimingSummary> | Promise<Record<string, WorkspaceTimingSummary>>;
};
export function createWorkspaceAdminApi(deps: { sandbox(): AdminSandboxHandle | Promise<AdminSandboxHandle> }) {
  return {
    async summary(options?: { includeStats?: boolean }): Promise<WorkspaceSummary> {
      const sb = await deps.sandbox();
      const [container, storage, layerfs, scratch, objects, lifecycle, timing, subMounts, subMountTimings, instance, scratchTiming, resources, liveStats] = await Promise.all([
        sb.status(),
        typeof sb.storageMode === "function" ? sb.storageMode() : Promise.resolve("scratch" as WorkspaceStorageKind),
        typeof sb.layerfsSummary === "function" ? sb.layerfsSummary() : Promise.resolve(null),
        sb.scratchStatus(),
        sb.listObjects("", 500),
        typeof sb.lifecycleStatus === "function" ? sb.lifecycleStatus().catch(() => undefined) : Promise.resolve(undefined),
        typeof sb.timingSummary === "function" ? sb.timingSummary() : Promise.resolve(undefined),
        typeof sb.subMountSummary === "function" ? Promise.resolve(sb.subMountSummary()).catch(() => undefined) : Promise.resolve(undefined),
        typeof sb.subMountTimings === "function" ? Promise.resolve(sb.subMountTimings()).catch(() => undefined) : Promise.resolve(undefined),
        typeof sb.instanceSummary === "function" ? sb.instanceSummary().catch(() => undefined) : Promise.resolve(undefined),
        typeof sb.scratchTimingSummary === "function" ? sb.scratchTimingSummary().catch(() => null) : Promise.resolve(null),
        typeof sb.workspaceResources === "function" ? sb.workspaceResources().catch(() => null) : Promise.resolve(null),
        options?.includeStats && typeof sb.sandboxStats === "function" ? sb.sandboxStats().catch(() => null) : Promise.resolve(null),
      ]);
      const resolvedResources = liveStats?.resources ?? resources ?? undefined;
      return {
        container,
        storage,
        ...(instance ? { instance } : {}),
        ...(resolvedResources ? { resources: resolvedResources } : {}),
        ...(liveStats?.stats ? { daemonStats: liveStats.stats } : {}),
        layerfs,
        scratch: scratchTiming && storage === "scratch" ? { ...scratch, ...scratchTiming } : scratch,
        ...(timing ? { timing } : {}),
        ...(subMounts?.length ? { subMounts } : {}),
        ...(subMountTimings && Object.keys(subMountTimings).length ? { subMountTimings } : {}),
        objects,
        ...(lifecycle ? { lifecycle } : {}),
      };
    },
    async download(input: { key: string }): Promise<{ bytes: Uint8Array; name: string }> { const key = persistentFileKey(input.key); return { bytes: await (await deps.sandbox()).readObject(key), name: key.split("/").at(-1) ?? "file" }; },
    async write(input: { key: string; bytes: Uint8Array }): Promise<{ key: string; bytes: number }> { const key = persistentFileKey(input.key); const { bytes } = await (await deps.sandbox()).writeObject(key, input.bytes); return { key, bytes }; },
    async remove(input: { key: string }): Promise<{ deleted: true; key: string }> { const key = persistentFileKey(input.key); await (await deps.sandbox()).deleteObject(key); return { deleted: true, key }; },
    async setStorage(storage: WorkspaceStorageKind): Promise<{ storage: WorkspaceStorageKind; reset: boolean }> { return (await deps.sandbox()).setStorageMode(storage); },
    async gc(options?: { dryRun?: boolean; graceMs?: number }) { return (await deps.sandbox()).gc(options); },
    async resetRuntime(): Promise<{ reset: boolean }> { return (await deps.sandbox()).resetRuntime(); },
    async clearScratch(): Promise<{ cleared: boolean; reset: boolean }> { return (await deps.sandbox()).clearScratch(); },
    async resetLayerfs(): Promise<{ reset: true; previousStoreKey: string; storeKey: string; storeEpoch: number; deletedObjects: number }> {
      return (await deps.sandbox()).resetLayerfs();
    },
    async purge(): Promise<{ clearedScratch: boolean; reset: boolean; deletedObjects: number }> { return (await deps.sandbox()).purge(); },
  };
}
export type WorkspaceAdminApi = ReturnType<typeof createWorkspaceAdminApi>;

type StoreBinding = {
  storeKey: string;
  project: string;
  branch: string;
  branchId?: string;
  baselineCommit?: string;
  readOnly: boolean;
  role: "branch_rw" | "ro";
  parentSandboxId?: string;
  stackId?: string;
};
type SubMountRecord = {
  mountKey: string;
  mountName: string;
  mountPath: string;
  project: string;
  branch: string;
  forkFrom: string;
  baselineCommit?: string;
  readOnly: boolean;
  createdAt: number;
};
type SubMountEntry = SubMountRecord & { client: SandboxClient; workspace: WorkspaceManager };
type SubMountRow = {
  mount_key: string;
  mount_name: string;
  mount_path: string;
  project: string;
  branch: string;
  fork_from: string;
  baseline_commit: string | null;
  read_only: number;
  created_at: number;
};
type StoreBindingRow = {
  store_key: string;
  project: string;
  branch: string;
  branch_id: string | null;
  baseline_commit: string | null;
  read_only: number;
  role: string;
  parent_sandbox_id: string | null;
  stack_id: string | null;
};

function mergeCancelSummaries(items: WorkspaceCancelSummary[]): WorkspaceCancelSummary {
  if (items.length === 1) return items[0]!;
  const opById = new Map<string, WorkspaceOperationCancellation>();
  for (const item of items) {
    for (const op of item.operations) {
      const existing = opById.get(op.operationId);
      if (!existing || (existing.stage === "committed" && op.stage !== "committed")) {
        opById.set(op.operationId, op);
      }
    }
  }
  const operations = [...opById.values()];
  const committingIds = operations.filter(o => o.stage === "committing").map(o => o.operationId);
  const committedIds = operations.filter(o => o.stage === "committed").map(o => o.operationId);
  const preventedQueued = items.reduce((s, i) => s + i.preventedQueued, 0);
  const abortedInFlight = items.reduce((s, i) => s + i.abortedInFlight, 0);
  const hasUnknown = operations.some(o => o.status === "abort_requested_unknown");
  const hasConfirmed = operations.some(o => o.status === "aborted_confirmed");
  const status = hasUnknown
    ? "abort_requested_unknown"
    : committingIds.length > 0
      ? "committing"
      : hasConfirmed
        ? "aborted_confirmed"
        : committedIds.length > 0
          ? "already_committed"
          : "nothing_running";
  const confirmed = status === "abort_requested_unknown" || status === "committing" ? "unknown" : "confirmed";
  const mayHaveSideEffects = status === "abort_requested_unknown" || status === "committing" || status === "already_committed";
  return { matched: operations.length, preventedQueued, abortedInFlight, confirmed, status, mayHaveSideEffects, committingIds, committedIds, operations };
}

export class SandboxDO extends DurableObject<Env> {
  static readonly IDLE_MS = SANDBOX_BASE_IDLE_MS;
  private static readonly BUSY_ALARM_DEFER_MS = 5_000;
  private static readonly MIN_IDLE_TIMEOUT_MS = 1_000;
  private static readonly MAX_IDLE_TIMEOUT_MS = 21_600_000;
  private ready = false;
  private bootedInstance: SandboxScratchInstance | null = null;
  private runtimeGeneration = 0;
  private currentStorage: WorkspaceStorageKind = "scratch";
  private layerfsInitializedFlag = false;
  private storeEpoch = 0;
  private storeBinding: StoreBinding | null = null;
  private startInFlight: Promise<Container> | null = null;
  private mountQueue: Promise<void> = Promise.resolve();
  private readonly subMounts = new Map<string, SubMountEntry>();
  private readonly stackIdCache = new Map<string, string>();
  private activeOps = 0;
  private lastActivityAt = 0;
  private lastRealActivityAt = 0;
  private idleSweepInFlight: Promise<{ expired: boolean; settled: boolean }> | null = null;
  private alarmEarlySuppressedTarget: number | null = null;
  private lastEarlyAlarm: { target: number; observedAt: number } | null = null;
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
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS workspace_store_binding (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          store_key TEXT NOT NULL,
          project TEXT NOT NULL DEFAULT 'workspace',
          branch TEXT NOT NULL DEFAULT 'work',
          branch_id TEXT,
          baseline_commit TEXT,
          read_only INTEGER NOT NULL DEFAULT 0,
          role TEXT NOT NULL DEFAULT 'branch_rw',
          parent_sandbox_id TEXT,
          stack_id TEXT
        );
        CREATE TABLE IF NOT EXISTS workspace_submounts (
          mount_key TEXT PRIMARY KEY,
          mount_name TEXT NOT NULL,
          mount_path TEXT NOT NULL,
          project TEXT NOT NULL,
          branch TEXT NOT NULL,
          fork_from TEXT NOT NULL DEFAULT 'work',
          baseline_commit TEXT,
          read_only INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
      `);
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
      if (!cols.some(c => c.name === "store_epoch")) {
        this.ctx.storage.sql.exec("ALTER TABLE workspace_config ADD COLUMN store_epoch INTEGER NOT NULL DEFAULT 0");
      }
      const row = this.ctx.storage.sql.exec<{ storage: string; layerfs_initialized?: number; store_epoch?: number }>(
        "SELECT storage, layerfs_initialized, store_epoch FROM workspace_config WHERE id=1",
      ).toArray()[0];
      if (row?.storage === "layerfs") this.currentStorage = "layerfs";
      this.layerfsInitializedFlag = Boolean(row?.layerfs_initialized);
      this.storeEpoch = typeof row?.store_epoch === "number" && Number.isSafeInteger(row.store_epoch) && row.store_epoch >= 0 ? row.store_epoch : 0;
      const bindRow = this.ctx.storage.sql.exec<StoreBindingRow>("SELECT store_key, project, branch, branch_id, baseline_commit, read_only, role, parent_sandbox_id, stack_id FROM workspace_store_binding WHERE id=1").toArray()[0];
      if (bindRow) {
        this.storeBinding = {
          storeKey: bindRow.store_key,
          project: bindRow.project,
          branch: bindRow.branch,
          ...(bindRow.branch_id ? { branchId: bindRow.branch_id } : {}),
          ...(bindRow.baseline_commit ? { baselineCommit: bindRow.baseline_commit } : {}),
          readOnly: Boolean(bindRow.read_only),
          role: bindRow.role === "ro" ? "ro" : "branch_rw",
          ...(bindRow.parent_sandbox_id ? { parentSandboxId: bindRow.parent_sandbox_id } : {}),
          ...(bindRow.stack_id ? { stackId: bindRow.stack_id } : {}),
        };
        this.currentStorage = "layerfs";
      }
      for (const sm of this.ctx.storage.sql.exec<SubMountRow>("SELECT mount_key, mount_name, mount_path, project, branch, fork_from, baseline_commit, read_only, created_at FROM workspace_submounts").toArray()) {
        this.getOrCreateSubMountEntry({
          mountKey: sm.mount_key,
          mountName: sm.mount_name,
          mountPath: sm.mount_path,
          project: sm.project,
          branch: sm.branch,
          forkFrom: sm.fork_from,
          ...(sm.baseline_commit ? { baselineCommit: sm.baseline_commit } : {}),
          readOnly: Boolean(sm.read_only),
          createdAt: sm.created_at,
        });
      }
      const c = this.ctx.container;
      if (c?.running) {
        const now = Date.now();
        const state = await this.readLifecycleState().catch(() => cloneLifecycleState(undefined));
        let deadline = this.effectiveIdleDeadline(state, true);
        if (deadline === null) {
          this.lastRealActivityAt = now;
          deadline = now + SandboxDO.IDLE_MS;
        }
        const remainingMs = this.clampIdleTimeoutMs(deadline - now);
        if (typeof c.setInactivityTimeout === "function") {
          await c.setInactivityTimeout(remainingMs).catch(() => {});
        }
        if (typeof c.monitor === "function") {
          this.observeContainerMonitor(c, this.runtimeGeneration);
        }
        await this.reconcileAlarm().catch(() => {});
      }
    });
  }
  private readonly objects = new ObjectFiles(this.env.ASSETS, this.ctx.id.toString());
  // 仅管理台在测试环境创建测试资源时可设置，只影响首次挂载，不写入持久化状态。
  private mountProbeUntil = 0;
  private withMountLock<T>(work: () => Promise<T>): Promise<T> {
    const run = this.mountQueue.then(work, work);
    this.mountQueue = run.then(() => undefined, () => undefined);
    return run;
  }
  private wrapClientMountLock(raw: SandboxClient): SandboxClient {
    const origMount = raw.layerfsMount?.bind(raw);
    const origRemount = raw.layerfsRemount?.bind(raw);
    return {
      ...raw,
      ...(origMount ? { layerfsMount: (config, options) => this.withMountLock(() => origMount(config, options)) } : {}),
      ...(origRemount ? { layerfsRemount: config => this.withMountLock(() => origRemount(config)) } : {}),
    };
  }
  private readonly client = this.wrapClientMountLock(nativeSandboxClient({
    container: () => this.startRuntime(),
    workspaceRoot: () => workspaceRootFor(this.currentStorage),
    readOnly: () => Boolean(this.storeBinding?.readOnly),
    scratchBackup: async () => new DirectoryBackup(await this.startRuntime(), this.ctx.exports.DirectoryBackupGateway, { binding: "ASSETS", prefix: `${await scopePrefix("workspace:" + this.ctx.id)}/scratch/` }),
    dirCache: async () => { const prefix = `${ASSET_PREFIX}/dir-cache/`; return { bucket: this.env.ASSETS, prefix, backup: async () => new DirectoryBackup(await this.startRuntime(), this.ctx.exports.DirectoryBackupGateway, { binding: "ASSETS", prefix }) }; },
  }));
  private isContainerReady(): boolean {
    return this.ready && Boolean(this.ctx.container?.running);
  }
  private createSubClient(record: SubMountRecord): SandboxClient {
    return this.wrapClientMountLock(nativeSandboxClient({
      container: () => this.startRuntime(),
      workspaceRoot: () => record.mountPath,
      mountName: () => record.mountName,
      readOnly: () => record.readOnly,
    }));
  }
  private getOrCreateSubMountEntry(record: SubMountRecord): SubMountEntry {
    const existing = this.subMounts.get(record.mountKey);
    if (existing) return existing;
    const subClient = this.createSubClient(record);
    const workspace = new WorkspaceManager({
      workspace: `workspace:${this.ctx.id.toString()}`,
      bucket: this.env.ASSETS,
      storage: this.ctx.storage,
      runtime: subClient,
      opNamespace: record.mountKey,
      rootPath: () => record.mountPath,
      readOnly: () => record.readOnly,
      timingTableEnabled: false,
      storageMode: () => "layerfs",
      timingEnabled: () => layerfsTimingEnabled(this.env),
      inlineCommitEnabled: async () => effectiveSandboxInlineCommit(await this.loadSandboxPolicy(), this.env),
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
        return {
          ...creds,
          project: record.project,
          branch: record.branch,
          forkFrom: record.forkFrom,
          ...(record.baselineCommit ? { baselineCommit: record.baselineCommit } : {}),
          skipFork: true,
          existingOnly: true,
          mountName: record.mountName,
          mountPath: record.mountPath,
          readOnly: record.readOnly,
        };
      },
      warmContainerOnly: async () => { await this.startRuntime(this.nextIdleTimeoutMs ?? undefined); },
      runtimeReady: () => this.isContainerReady(),
      resetRuntime: async () => {
        const running = this.isContainerReady();
        if (running) await subClient.layerfsUnmount?.({ mountName: record.mountName, mountPath: record.mountPath, discard: true }).catch(() => {});
        return running;
      },
      exportOutput: async (rel, bytes): Promise<ExportedOutput> => {
        const ref = temporaryFileRef(`out/${crypto.randomUUID()}-${cleanFileName(rel.split("/").at(-1) ?? rel)}`);
        return { path: ref, name: rel, bytes: (await this.objects.write(ref, bytes)).bytes };
      },
      discardOutput: ref => this.objects.delete(ref),
      onDiag: input => { logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: `${this.alertScope()}:${record.mountName}`, ...input }); },
    });
    const entry: SubMountEntry = { ...record, client: subClient, workspace };
    this.subMounts.set(record.mountKey, entry);
    return entry;
  }
  private resolveManager(mountKey?: string): WorkspaceManager {
    if (!mountKey || mountKey === "default") return this.workspace;
    const entry = this.subMounts.get(mountKey);
    if (!entry) throw new Error("sandbox_not_assigned");
    return entry.workspace;
  }
  private readonly workspace = new WorkspaceManager({
    workspace: `workspace:${this.ctx.id.toString()}`, bucket: this.env.ASSETS, storage: this.ctx.storage, runtime: this.client,
    readOnly: () => Boolean(this.storeBinding?.readOnly),
    storageMode: () => this.currentStorage,
    timingEnabled: () => layerfsTimingEnabled(this.env),
    inlineCommitEnabled: async () => effectiveSandboxInlineCommit(await this.loadSandboxPolicy(), this.env),
    layerfsConfig: async opts => {
      if (!layerfsConfigured(this.env) || !this.env.LAYERFS_SIGNING_KEY?.trim()) throw new Error("layerfs_unconfigured");
      const origin = publicOrigin(this.env.PUBLIC_ORIGIN);
      if (!origin) throw new Error("layerfs_unconfigured");
      const binding = this.storeBinding;
      let scope: Parameters<typeof mintLayerfsCredentials>[0]["scope"];
      if (binding) {
        let branchId = binding.branchId;
        let stackId = binding.stackId;
        if (!branchId) {
          stackId ??= (await resolveLayerfsProjectStackId(this.env, binding.storeKey, binding.project)) ?? undefined;
          if (stackId) branchId = deriveLayerfsBranchId(stackId, binding.branch);
        }
        if (binding.readOnly || binding.role === "ro") {
          scope = {
            role: "ro",
            ...(stackId ? { stackId } : {}),
            ...(branchId ? { branchId } : {}),
            branch: binding.branch,
          };
        } else {
          if (!branchId) throw new Error("layerfs_unconfigured");
          scope = { role: "branch_rw", branchId, ...(stackId ? { stackId } : {}), branch: binding.branch };
        }
      }
      const creds = await mintLayerfsCredentials({
        signingKey: this.env.LAYERFS_SIGNING_KEY.trim(),
        storeKey: this.layerfsKey(),
        origin,
        nowMs: Date.now(),
        ...(opts?.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
        ...(scope ? { scope } : {}),
      });
      const probe = !binding && !opts?.existingOnly && this.mountProbeUntil > Date.now() && layerfsMountProbeEnabled(this.env);
      if (probe) this.mountProbeUntil = 0;
      return {
        ...creds,
        project: binding?.project ?? "workspace",
        branch: binding?.branch ?? "work",
        ...(binding ? { existingOnly: true, skipFork: true, readOnly: binding.readOnly } : {}),
        ...(probe ? { invalidMountBranch: true } : {}),
        ...(opts?.existingOnly ? { existingOnly: true } : {}),
      };
    },
    layerfsInitialized: () => this.layerfsInitializedFlag || Boolean(this.storeBinding),
    onLayerfsInitialized: () => this.markLayerfsInitialized(),
    warmContainerOnly: async () => { await this.startRuntime(this.nextIdleTimeoutMs ?? undefined); },
    purgeLayerfs: async () => {
      if (this.storeBinding) return; // 子工作区借用父 Store，严禁清空共享对象与状态。
      await this.purgeLayerfsStore(this.layerfsKey(), { runGc: true });
    },
    gcLayerfs: async ({ dryRun, graceMs }) => {
      if (this.storeBinding) return { scanned: 0, candidates: 0, deleted: 0 };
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
        this.lastRealActivityAt = Math.max(this.lastRealActivityAt, now);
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
        await this.reconcileAlarm().catch(() => {});
        return { transition };
      },
      finish: async (handle, outcome) => {
        this.nextIdleTimeoutMs = null;
        const { transition } = handle as { transition: WorkspaceOpTransition };
        const finishedAt = Date.now();
        if (this.ctx.container?.running) this.lastRealActivityAt = Math.max(this.lastRealActivityAt, finishedAt);
        else this.lastRealActivityAt = 0;
        let appliedIdleMs = SANDBOX_BASE_IDLE_MS;
        await this.mutateLifecycleState(s => {
          recordWorkspaceOpEnd(s, {
            finishedAt,
            durationMs: outcome.durationMs,
            isFirstOp: transition.isFirstOp,
            failed: outcome.failed,
          });
          if (outcome.failed && !this.ctx.container?.running) {
            settleEpisodeOnStop(s, finishedAt, "observed_stopped");
          } else if (s.episode) {
            appliedIdleMs = s.episode.appliedIdleMs;
          }
        }).catch(() => {});
        if (!outcome.failed && outcome.durationMs >= 5_000 && this.ctx.container?.running) {
          await this.ctx.container.setInactivityTimeout(appliedIdleMs).catch(() => {});
        }
        await this.reconcileAlarm().catch(() => {});
      },
    },
  });
  private readonly skillState = new SkillStateManager({
    workspaceId: this.ctx.id.toString(), bucket: this.env.ASSETS, storage: this.ctx.storage, vault: new TokenVault(this.env.OAUTH_STORE_KEY),
    runtime: this.client, runtimeReady: () => this.ready && Boolean(this.ctx.container?.running), resetRuntime: () => this.destroyRuntime(),
    onDiag: input => { logDiag(this.env, this.ctx, { subsystem: "skill", actor: this.alertScope(), ...input }); },
  });
  private container(): Container { const c = this.ctx.container; if (!c) throw new Error("sandbox_unavailable"); return c; }
  private layerfsKey(): string {
    if (this.storeBinding) return this.storeBinding.storeKey;
    const base = `workspace:${this.ctx.id.toString()}`;
    return layerfsStoreKey(this.storeEpoch > 0 ? `${base}:epoch:${this.storeEpoch}` : base);
  }
  private abortPendingPrewarm(reason: string): void {
    ++this.prewarmToken;
    this.prewarmAbort?.abort(reason);
    this.prewarmAbort = null;
    this.prewarmLease = null;
  }
  private async clearSubMounts(): Promise<void> {
    for (const sub of this.subMounts.values()) await sub.workspace.unmountOnly(true).catch(() => {});
    this.subMounts.clear();
    this.ctx.storage.sql.exec("DELETE FROM workspace_submounts");
    this.stackIdCache.clear();
    this.mountProbeUntil = 0;
  }
  private async purgeLayerfsStore(storeKey: string, options: { runGc: boolean }): Promise<number> {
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
    if (options.runGc && layerfsConfigured(this.env)) {
      await layerfsStoreFetch(this.env, storeKey, "/v1/gc/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grace_ms: 0 }),
      }).catch(() => {});
    }
    return del.deleted;
  }
  async storageMode(): Promise<WorkspaceStorageKind> { return this.currentStorage; }
  async setStorageMode(next: WorkspaceStorageKind, probe = false): Promise<{ storage: WorkspaceStorageKind; reset: boolean }> {
    if (next !== "scratch" && next !== "layerfs") throw new Error("invalid_request");
    if (this.storeBinding && next !== "layerfs") throw new Error("invalid_request");
    if (probe && (next !== "layerfs" || !layerfsMountProbeEnabled(this.env))) throw new Error("invalid_request");
    if (next === "layerfs" && !layerfsConfigured(this.env)) throw new Error("layerfs_unconfigured");
    if (next === this.currentStorage) return { storage: next, reset: false };
    this.abortPendingPrewarm("storage_mode_changed");
    const { reset } = await this.workspace.switchStorage(async () => {
      this.ctx.storage.sql.exec("INSERT INTO workspace_config(id, storage) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET storage=excluded.storage", next);
      this.currentStorage = next;
      this.mountProbeUntil = probe ? Date.now() + 120_000 : 0;
    });
    await this.reconcileAlarm();
    return { storage: next, reset };
  }
  async configureLayerfsBinding(input: {
    storeKey: string;
    project?: string;
    branch: string;
    branchId?: string;
    baselineCommit?: string;
    readOnly?: boolean;
    role?: "branch_rw" | "ro";
    parentSandboxId?: string;
    stackId?: string;
  }): Promise<{ configured: true; storage: "layerfs" }> {
    if (!layerfsConfigured(this.env)) throw new Error("layerfs_unconfigured");
    const project = input.project ?? "workspace";
    const role: "branch_rw" | "ro" = input.readOnly || input.role === "ro" ? "ro" : "branch_rw";
    const readOnly = Boolean(input.readOnly || role === "ro");
    if (!LAYERFS_STORE_KEY_PATTERN.test(input.storeKey) || !isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch)) {
      throw new Error("invalid_request");
    }
    if (input.branch === "main" && !readOnly) throw new Error("invalid_request");
    if (input.branchId !== undefined && !LAYERFS_BRANCH_ID_RE.test(input.branchId)) throw new Error("invalid_request");
    if (input.stackId !== undefined && !LAYERFS_STACK_ID_RE.test(input.stackId)) throw new Error("invalid_request");
    if (input.baselineCommit !== undefined && !isValidLayerfsCommitRef(input.baselineCommit)) throw new Error("invalid_request");
    let stackId = input.stackId?.toLowerCase();
    let branchId = input.branchId?.toLowerCase();
    if (!branchId) {
      stackId ??= (await resolveLayerfsProjectStackId(this.env, input.storeKey, project)) ?? undefined;
      if (stackId) branchId = deriveLayerfsBranchId(stackId, input.branch);
    }
    const nextBinding: StoreBinding = {
      storeKey: input.storeKey,
      project,
      branch: input.branch,
      ...(branchId ? { branchId } : {}),
      ...(input.baselineCommit ? { baselineCommit: input.baselineCommit } : {}),
      readOnly,
      role,
      ...(input.parentSandboxId ? { parentSandboxId: input.parentSandboxId } : {}),
      ...(stackId ? { stackId } : {}),
    };
    await this.workspace.switchStorage(async () => {
      this.ctx.storage.sql.exec(
        `INSERT INTO workspace_store_binding(id, store_key, project, branch, branch_id, baseline_commit, read_only, role, parent_sandbox_id, stack_id)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET store_key=excluded.store_key, project=excluded.project, branch=excluded.branch, branch_id=excluded.branch_id, baseline_commit=excluded.baseline_commit, read_only=excluded.read_only, role=excluded.role, parent_sandbox_id=excluded.parent_sandbox_id, stack_id=excluded.stack_id`,
        nextBinding.storeKey,
        nextBinding.project,
        nextBinding.branch,
        nextBinding.branchId ?? null,
        nextBinding.baselineCommit ?? null,
        nextBinding.readOnly ? 1 : 0,
        nextBinding.role,
        nextBinding.parentSandboxId ?? null,
        nextBinding.stackId ?? null,
      );
      this.ctx.storage.sql.exec("INSERT INTO workspace_config(id, storage, layerfs_initialized) VALUES (1, 'layerfs', 1) ON CONFLICT(id) DO UPDATE SET storage='layerfs', layerfs_initialized=1");
      this.storeBinding = nextBinding;
      this.currentStorage = "layerfs";
      this.layerfsInitializedFlag = true;
    });
    await this.reconcileAlarm();
    return { configured: true, storage: "layerfs" };
  }
  async layerfsStoreIdentity(): Promise<{ storeKey: string; configured: boolean; storage: WorkspaceStorageKind; project: string; branch: string; readOnly: boolean }> {
    return {
      storeKey: this.layerfsKey(),
      configured: layerfsConfigured(this.env),
      storage: this.currentStorage,
      project: this.storeBinding?.project ?? "workspace",
      branch: this.storeBinding?.branch ?? "work",
      readOnly: Boolean(this.storeBinding?.readOnly),
    };
  }
  async layerfsSummary(): Promise<LayerfsSummary | null> {
    if (this.currentStorage !== "layerfs") return null;
    const storeKey = this.layerfsKey();
    const maxBytes = layerfsMaxBytes(this.env);
    const timing = this.workspace.layerfsTiming();
    const scopeMeta = this.storeBinding ? { borrowed: true } : { storeEpoch: this.storeEpoch };
    if (this.env.LAYERFS_QUOTA) {
      const s = await this.env.LAYERFS_QUOTA.getByName(storeKey).summary({ storeKey, maxBytes });
      return {
        ...timing,
        configured: layerfsConfigured(this.env),
        storeKey,
        ...scopeMeta,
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
    return { ...timing, configured: layerfsConfigured(this.env), storeKey, ...scopeMeta, ...usage, maxBytes };
  }
  private clampIdleTimeoutMs(ms: number): number {
    return Math.min(SandboxDO.MAX_IDLE_TIMEOUT_MS, Math.max(SandboxDO.MIN_IDLE_TIMEOUT_MS, Math.round(ms)));
  }
  private effectiveIdleDeadline(state: SandboxLifecycleState, containerRunning: boolean): number | null {
    if (!containerRunning) return null;
    const epDeadline = episodeIdleDeadline(state.episode);
    const touchDeadline = this.lastRealActivityAt > 0 ? this.lastRealActivityAt + SandboxDO.IDLE_MS : null;
    if (epDeadline === null) return touchDeadline;
    if (touchDeadline === null) return epDeadline;
    return Math.max(epDeadline, touchDeadline);
  }
  private computeNextAlarmAt(state: SandboxLifecycleState, containerRunning: boolean, floor?: number | null): number | null {
    const scratchExpiry = this.workspace.nextScratchExpiry();
    const idleDeadline = this.effectiveIdleDeadline(state, containerRunning);
    const raw = scratchExpiry !== null && idleDeadline !== null
      ? Math.min(scratchExpiry, idleDeadline)
      : (scratchExpiry ?? idleDeadline);
    if (raw === null) return floor ?? null;
    return floor != null ? Math.max(raw, floor) : raw;
  }
  private async reconcileAlarm(floor?: number | null, options?: { fromAlarmEarlyCheck?: boolean }): Promise<void> {
    if (!options?.fromAlarmEarlyCheck) {
      this.alarmEarlySuppressedTarget = null;
      this.lastEarlyAlarm = null;
    }
    const state = await this.readLifecycleState();
    const next = this.computeNextAlarmAt(state, Boolean(this.ctx.container?.running), floor);
    if (next === null) {
      this.alarmEarlySuppressedTarget = null;
      this.lastEarlyAlarm = null;
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (this.alarmEarlySuppressedTarget === next) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (await this.ctx.storage.getAlarm() !== next) await this.ctx.storage.setAlarm(next);
  }
  private reconcileIdleIfExpired(): Promise<{ expired: boolean; settled: boolean }> {
    if (this.idleSweepInFlight) return this.idleSweepInFlight;
    const run = this.reconcileIdleIfExpiredImpl().finally(() => {
      if (this.idleSweepInFlight === run) this.idleSweepInFlight = null;
    });
    this.idleSweepInFlight = run;
    return run;
  }
  private async reconcileIdleIfExpiredImpl(): Promise<{ expired: boolean; settled: boolean }> {
    const c = this.ctx.container;
    if (!c) return { expired: false, settled: false };
    const now = Date.now();
    if (!c.running) {
      this.ready = false;
      this.bootedInstance = null;
      this.prewarmLease = null;
      this.lastRealActivityAt = 0;
      let settled = false;
      const state = await this.readLifecycleState();
      if (state.episode) {
        ({ result: settled } = await this.mutateLifecycleState(s => settleEpisodeOnStop(s, now, "observed_stopped")));
      }
      if (settled) await this.reconcileAlarm().catch(() => {});
      return { expired: false, settled };
    }
    if (this.activeOps > 0 || this.prewarmInFlightPromise || this.workspace.isPrewarmInFlight()) {
      return { expired: false, settled: false };
    }
    const state = await this.readLifecycleState();
    const deadline = this.effectiveIdleDeadline(state, true);
    if (deadline === null || now < deadline) {
      return { expired: false, settled: false };
    }
    const { stopped } = await this.workspace.stopIfIdle(
      async () => {
        if (this.activeOps > 0 || this.prewarmInFlightPromise || this.workspace.isPrewarmInFlight()) return false;
        if (!this.ctx.container?.running) return false;
        const latest = await this.readLifecycleState();
        const latestDeadline = this.effectiveIdleDeadline(latest, true);
        return latestDeadline !== null && Date.now() >= latestDeadline;
      },
      () => this.destroyRuntime("observed_stopped", "idle timeout reached"),
    );
    if (stopped) {
      this.prewarmLease = null;
      await this.reconcileAlarm().catch(() => {});
      return { expired: true, settled: true };
    }
    const after = await this.readLifecycleState();
    if (!this.ctx.container?.running && after.episode) {
      this.prewarmLease = null;
      this.lastRealActivityAt = 0;
      const { result: settled } = await this.mutateLifecycleState(s => settleEpisodeOnStop(s, Date.now(), "observed_stopped"));
      await this.reconcileAlarm().catch(() => {});
      return { expired: false, settled };
    }
    return { expired: false, settled: false };
  }
  override async alarm(): Promise<void> {
    const isBusy = () => Boolean(
      this.ctx.container?.running &&
      (this.activeOps > 0 || this.prewarmInFlightPromise || this.workspace.isPrewarmInFlight()),
    );
    let backoff: number | null = null;
    let madeProgress = false;
    const scratchBefore = this.workspace.nextScratchExpiry();
    if (!isBusy() && scratchBefore !== null && Date.now() >= scratchBefore) {
      try {
        await this.workspace.cleanupExpiredScratch();
        const scratchAfter = this.workspace.nextScratchExpiry();
        if (scratchAfter !== scratchBefore) madeProgress = true;
      } catch (error) {
        backoff = Date.now() + 300_000;
        logDiag(this.env, this.ctx, { subsystem: "sandbox", actor: this.alertScope(), event: "workspace_scratch_cleanup_failed", error });
      }
    }

    const sweep = await this.reconcileIdleIfExpired().catch(() => ({ expired: false, settled: false }));
    if (sweep.expired || sweep.settled) madeProgress = true;

    const busyFloor = isBusy() ? Date.now() + SandboxDO.BUSY_ALARM_DEFER_MS : null;
    const floor = backoff != null && busyFloor != null ? Math.max(backoff, busyFloor) : (backoff ?? busyFloor);
    const now = Date.now();
    const state = await this.readLifecycleState();
    const next = this.computeNextAlarmAt(state, Boolean(this.ctx.container?.running), floor);

    if (!madeProgress && next !== null && now < next) {
      if (this.lastEarlyAlarm && this.lastEarlyAlarm.target === next && now <= this.lastEarlyAlarm.observedAt) {
        this.alarmEarlySuppressedTarget = next;
        await this.ctx.storage.deleteAlarm();
        return;
      }
      this.lastEarlyAlarm = { target: next, observedAt: now };
      await this.reconcileAlarm(floor, { fromAlarmEarlyCheck: true });
      return;
    }
    await this.reconcileAlarm(floor);
  }
  private alertScope() { return "sandbox:" + this.ctx.id.toString().slice(0, 12); }
  private updateTelemetry(mutate: (current: SandboxTelemetry) => SandboxTelemetry): Promise<SandboxTelemetry> {
    return this.ctx.storage.transaction(async tx => {
      const next = mutate({ ...EMPTY_TELEMETRY, ...((await tx.get<SandboxTelemetry>(TELEMETRY_KEY)) ?? EMPTY_TELEMETRY) });
      await tx.put(TELEMETRY_KEY, next);
      return next;
    });
  }
  private async trackActivity<T>(work: () => Promise<T>, options?: { touchContainerIdle?: boolean }): Promise<T> {
    this.activeOps++;
    const startedAt = Date.now();
    this.lastActivityAt = startedAt;
    if (options?.touchContainerIdle) {
      this.lastRealActivityAt = Math.max(this.lastRealActivityAt, startedAt);
      this.alarmEarlySuppressedTarget = null;
      this.lastEarlyAlarm = null;
    }
    try { return await work(); }
    finally {
      this.activeOps = Math.max(0, this.activeOps - 1);
      const finishedAt = Date.now();
      this.lastActivityAt = finishedAt;
      if (options?.touchContainerIdle) {
        if (this.ctx.container?.running) this.lastRealActivityAt = Math.max(this.lastRealActivityAt, finishedAt);
        else this.lastRealActivityAt = 0;
        await this.reconcileAlarm().catch(() => {});
      }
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
  async invalidateLifecyclePolicy(options?: { cancelPrewarm?: boolean }): Promise<void> {
    this.cachedPolicy = null;
    if (options?.cancelPrewarm) await this.cancelPrewarm().catch(() => {});
  }
  async instanceSummary(): Promise<WorkspaceInstanceInfo> {
    const policy = await this.loadSandboxPolicy();
    const configuredScratch = effectiveSandboxScratchInstance(policy, this.env);
    const configured: SandboxScratchInstance = this.currentStorage === "layerfs" ? "basic" : configuredScratch;
    const running = Boolean(this.ctx.container?.running);
    const active = running ? this.bootedInstance : null;
    return {
      active,
      configured,
      configuredScratch,
      inlineCommit: effectiveSandboxInlineCommit(policy, this.env),
      restartRequired: Boolean(running && active && active !== configured),
    };
  }
  async scratchTimingSummary(): Promise<{ lastColdStart?: ColdStart; warm?: LayerfsWarmSummary } | null> {
    if (this.currentStorage !== "scratch") return null;
    const t = this.workspace.workspaceTiming();
    return t.lastColdStart || t.warm ? t : null;
  }
  async workspaceResources(): Promise<SandboxResourceSnapshot | null> {
    return this.workspace.latestResources() ?? null;
  }
  async sandboxStats(): Promise<{ stats?: SandboxDaemonStats; resources?: SandboxResourceSnapshot } | null> {
    if (!this.ctx.container?.running || !this.client.sandboxStats) return null;
    return this.client.sandboxStats();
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
  private startRuntime(idleTimeoutMsOverride?: number): Promise<Container> {
    if (this.startInFlight) return this.startInFlight;
    const container = this.container();
    if (!container.running) {
      const run = this.startRuntimeImpl(idleTimeoutMsOverride).finally(() => {
        if (this.startInFlight === run) this.startInFlight = null;
      });
      this.startInFlight = run;
      return run;
    }
    return this.startRuntimeImpl(idleTimeoutMsOverride);
  }
  private observeContainerMonitor(container: Container, generation: number): void {
    const scope = this.alertScope();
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
        this.bootedInstance = null;
        this.prewarmLease = null;
        this.lastRealActivityAt = 0;
        for (const sub of this.subMounts.values()) sub.workspace.clearHydrated();
        this.ctx.waitUntil(
          this.mutateLifecycleState(s => { settleEpisodeOnStop(s, Date.now(), "observed_stopped"); })
            .then(() => this.reconcileAlarm())
            .catch(() => {}),
        );
      }
    }));
  }
  private async startRuntimeImpl(idleTimeoutMsOverride?: number): Promise<Container> {
    const container = this.container(), booting = !container.running, bootStarted = booting ? Date.now() : 0, scope = this.alertScope();
    if (booting) {
      const policy = await this.loadSandboxPolicy(true);
      const instance: SandboxScratchInstance = this.currentStorage === "layerfs" ? "basic" : effectiveSandboxScratchInstance(policy, this.env);
      this.bootedInstance = instance;
      this.ready = false; const generation = ++this.runtimeGeneration; this.lastActivityAt = bootStarted;
      for (const sub of this.subMounts.values()) sub.workspace.clearHydrated();
      const images = container.images as Record<string, Container["images"]["sandbox"]>;
      const image = (this.currentStorage === "layerfs" ? images.sandbox_layerfs : images.sandbox) ?? container.images.sandbox;
      container.start({ image, enableInternet: true, instance });
      this.observeContainerMonitor(container, generation);
    }
    await container.setInactivityTimeout(idleTimeoutMsOverride ?? this.nextIdleTimeoutMs ?? SandboxDO.IDLE_MS);
    this.ready = true; this.lastActivityAt = Date.now();
    if (booting) {
      const now = Date.now();
      this.ctx.waitUntil(Promise.all([this.updateTelemetry(t => ({ ...t, bootCount: t.bootCount + 1, lastBootMs: Math.max(0, now - bootStarted), lastBootAt: now })), this.env.REGISTRY.getByName("main").resolveAlert("sandbox_error", scope, "web")]).catch(() => {}));
    }
    return container;
  }
  private runTracked(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean; mountKey?: string }): Promise<{ outcome: WorkspaceRunResult; timing: WorkspaceRunTiming }> {
    const manager = this.resolveManager(input.mountKey);
    const isSubMount = Boolean(input.mountKey && input.mountKey !== "default");
    return this.trackActivity(async () => {
      let run: { outcome: WorkspaceRunResult; timing: WorkspaceRunTiming };
      try {
        run = await manager.runWithTiming(input);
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
    }, { touchContainerIdle: isSubMount });
  }
  async run(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean; mountKey?: string }): Promise<WorkspaceRunResult> {
    return (await this.runTracked(input)).outcome;
  }
  async runWithTiming(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean; mountKey?: string }): Promise<SandboxRunWithTimingResult> {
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
  async timingSummary(mountKey?: string): Promise<WorkspaceTimingSummary> { return this.resolveManager(mountKey).timingSummary(); }
  async subMountSummary(): Promise<Array<{ mountKey: string; mountPath: string; branch: string; readOnly: boolean }>> {
    return [...this.subMounts.values()].map(entry => ({
      mountKey: entry.mountKey,
      mountPath: entry.mountPath,
      branch: entry.branch,
      readOnly: entry.readOnly,
    }));
  }
  async subMountTimings(): Promise<Record<string, WorkspaceTimingSummary>> {
    const out: Record<string, WorkspaceTimingSummary> = {};
    for (const [key, entry] of this.subMounts.entries()) out[key] = entry.workspace.timingSummary();
    return out;
  }
  async cancelOperations(input: WorkspaceCancelInput & { mountKey?: string }): Promise<WorkspaceCancelSummary> {
    if (input.mountKey && input.mountKey !== "default") {
      const entry = this.subMounts.get(input.mountKey);
      if (!entry) {
        return { matched: 0, preventedQueued: 0, abortedInFlight: 0, confirmed: "confirmed", status: "nothing_running", mayHaveSideEffects: false, committingIds: [], committedIds: [], operations: [] };
      }
      return entry.workspace.cancelOperations(input);
    }
    const targets: WorkspaceManager[] = [this.workspace, ...[...this.subMounts.values()].map(s => s.workspace)];
    const results = await Promise.all(targets.map(w => w.cancelOperations(input)));
    return mergeCancelSummaries(results);
  }
  private async result(operation: WorkspaceOperation, operationId?: string, turn?: { turnId?: string; turnFirst?: boolean; mountKey?: string }) {
    const run = await this.run({ operationId: operationId ?? crypto.randomUUID(), operation, ...turn });
    if (run.status !== "committed") {
      const code = run.status === "aborted" ? "operation_aborted" : run.status === "unknown" ? "operation_unknown" : run.error;
      throw new Error("issues" in run && run.issues !== undefined ? `${code}:${JSON.stringify(run.issues)}` : code);
    }
    return run.result;
  }
  async exec(cmd: string, options: { cwd?: string; timeoutMs: number; operationId?: string; turnId?: string; turnFirst?: boolean; mountKey?: string }): Promise<ExecResult> { const r = await this.result({ kind: "exec", command: cmd, cwd: options.cwd, timeoutMs: options.timeoutMs }, options.operationId, { turnId: options.turnId, turnFirst: options.turnFirst, mountKey: options.mountKey }); if (!("stdout" in r)) throw new Error("sandbox_error"); return r; }
  async readFile(path: string, options: { offset?: number; limit?: number; turnId?: string; turnFirst?: boolean; mountKey?: string } = {}): Promise<ReadResult> { const r = await this.result({ kind: "read", path, offset: options.offset, limit: options.limit }, undefined, { turnId: options.turnId, turnFirst: options.turnFirst, mountKey: options.mountKey }); if (!("text" in r) && !("kind" in r)) throw new Error("sandbox_error"); return r; }
  async writeFile(path: string, content: string | Uint8Array, operationId?: string, turn?: { turnId?: string; turnFirst?: boolean; mountKey?: string }): Promise<{ bytes: number }> { const r = await this.result(typeof content === "string" ? { kind: "write", path, text: content } : { kind: "writeBytes", path, data: content }, operationId, turn); if (!("bytes" in r)) throw new Error("sandbox_error"); return r; }
  readObject(key: string) { return this.objects.read(key); }
  writeObject(key: string, content: string | Uint8Array) { return this.objects.write(key, content); }
  deleteObject(key: string) { return this.objects.delete(key); }
  listObjects(prefix?: string, limit?: number) { return this.objects.list(prefix, limit); }
  createOutputPrefix(prefix = "output-") { return Promise.resolve(this.objects.outputPrefix(prefix)); }
  async editFile(path: string, edits: FileEdit[], operationId?: string, turn?: { turnId?: string; turnFirst?: boolean; mountKey?: string }): Promise<{ replaced: number }> { const r = await this.result({ kind: "edit", path, edits }, operationId, turn); if (!("replaced" in r)) throw new Error("sandbox_error"); return r; }
  readBlob(path: string, maxBytes?: number, turn?: { turnId?: string; turnFirst?: boolean; mountKey?: string }) {
    const isSubMount = Boolean(turn?.mountKey && turn.mountKey !== "default");
    return this.trackActivity(() => this.resolveManager(turn?.mountKey).readBlob(path, maxBytes, turn), { touchContainerIdle: isSubMount });
  }
  readSkillDir(path: string, turn?: { turnId?: string; turnFirst?: boolean }) { return this.trackActivity(() => this.workspace.readSkillDir(path, turn)); }
  async scratchStatus() { return this.workspace.scratchStatus(); }
  private assertLayerfsCapable(method: keyof Pick<SandboxClient, "layerfsBranchStatus" | "layerfsBranchFork" | "layerfsBranchDiff" | "layerfsBranchMerge" | "layerfsBranchPublish" | "layerfsBranchRemove" | "layerfsSnapshotRead">): void {
    if (this.currentStorage !== "layerfs" || !layerfsConfigured(this.env) || !this.client[method]) {
      throw new Error("layerfs_unconfigured");
    }
  }
  private async ensureDefaultLayerfsMounted(): Promise<void> {
    if (this.currentStorage !== "layerfs" || !layerfsConfigured(this.env)) throw new Error("layerfs_unconfigured");
    await this.workspace.serialReady(async () => {});
  }
  private async resolveProjectStack(project: string): Promise<string | undefined> {
    const storeKey = this.layerfsKey();
    const cacheKey = `${storeKey}:${project}`;
    const cached = this.stackIdCache.get(cacheKey);
    if (cached) return cached;
    const found = await resolveLayerfsProjectStackId(this.env, storeKey, project).catch(() => null);
    if (found) this.stackIdCache.set(cacheKey, found);
    return found ?? undefined;
  }
  async branchBaseline(options: { autoCommit?: boolean; commitMessage?: string; project?: string; branch?: string; mountKey?: string } = {}): Promise<{
    storeKey: string;
    project: string;
    branch: string;
    headCommit: string | null;
    baseLayer?: string | null;
    dirty: boolean;
    changesCount: number;
    stackId?: string;
    branchId?: string;
  }> {
    this.assertLayerfsCapable("layerfsBranchStatus");
    const runStatus = async (
      client: SandboxClient,
      mountName: string,
      mountPath: string | undefined,
      readOnly: boolean,
      project: string,
      branch: string,
    ) => {
      let status: LayerfsBranchStatus = await client.layerfsBranchStatus!({
        project,
        branch,
        mountName,
        ...(mountPath ? { mountPath } : {}),
      });
      if (status.dirty && options.autoCommit && !readOnly && client.layerfsCommit) {
        await client.layerfsCommit(options.commitMessage ?? "checkpoint before branch fork", { mountName });
        status = await client.layerfsBranchStatus!({
          project,
          branch,
          mountName,
          ...(mountPath ? { mountPath } : {}),
        });
      }
      const stackId = this.storeBinding?.stackId ?? await this.resolveProjectStack(project);
      const branchId = stackId ? deriveLayerfsBranchId(stackId, branch) : undefined;
      return {
        storeKey: this.layerfsKey(),
        project,
        branch,
        headCommit: status.headCommit,
        ...(status.baseLayer !== undefined ? { baseLayer: status.baseLayer } : {}),
        dirty: status.dirty,
        changesCount: status.changesCount,
        ...(stackId ? { stackId } : {}),
        ...(branchId ? { branchId } : {}),
      };
    };
    if (options.mountKey && options.mountKey !== "default") {
      const sub = this.subMounts.get(options.mountKey);
      if (!sub) throw new Error("not_found");
      const project = options.project ?? sub.project;
      const branch = options.branch ?? sub.branch;
      if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(branch)) throw new Error("invalid_request");
      return this.trackActivity(() => sub.workspace.serialReady(async () => {
        await this.ensureDefaultLayerfsMounted();
        return runStatus(sub.client, sub.mountName, sub.mountPath, Boolean(sub.readOnly || this.storeBinding?.readOnly), project, branch);
      }), { touchContainerIdle: true });
    }
    const project = options.project ?? this.storeBinding?.project ?? "workspace";
    const branch = options.branch ?? this.storeBinding?.branch ?? "work";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(branch)) throw new Error("invalid_request");
    return this.trackActivity(() => this.workspace.serialReady(() => runStatus(this.client, "ws", undefined, Boolean(this.storeBinding?.readOnly), project, branch)), { touchContainerIdle: true });
  }
  async forkChildBranch(input: {
    mountKey?: string;
    project?: string;
    branch: string;
    forkFrom?: string;
    baselineCommit?: string;
    readOnly?: boolean;
    registerSubMount?: boolean;
  }): Promise<LayerfsBranchForkResult & { storeKey: string; project: string; stackId?: string; branchId?: string; mountName?: string; mountPath?: string }> {
    const project = input.project ?? "workspace";
    const forkFrom = input.forkFrom ?? "work";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch) || !isValidLayerfsCommitOrBranchRef(forkFrom) || input.branch === "main") {
      throw new Error("invalid_request");
    }
    if (input.baselineCommit !== undefined && !isValidLayerfsCommitRef(input.baselineCommit)) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchFork");
    return this.trackActivity(() => this.workspace.serialReady(async () => {
      const res = await this.client.layerfsBranchFork!({
        project,
        branch: input.branch,
        forkFrom,
        ...(input.baselineCommit ? { baselineCommit: input.baselineCommit } : {}),
      });
      const stackId = await this.resolveProjectStack(project);
      const branchId = stackId ? deriveLayerfsBranchId(stackId, input.branch) : undefined;
      let mountName: string | undefined;
      let mountPath: string | undefined;
      if (input.registerSubMount && input.mountKey) {
        const short = sha256Hex(input.mountKey).slice(0, 12);
        mountName = `ws_${short}`;
        mountPath = `/workspaces/m/${short}`;
        const createdAt = Date.now();
        this.ctx.storage.sql.exec(
          `INSERT INTO workspace_submounts(mount_key, mount_name, mount_path, project, branch, fork_from, baseline_commit, read_only, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(mount_key) DO UPDATE SET branch=excluded.branch, fork_from=excluded.fork_from, baseline_commit=excluded.baseline_commit, read_only=excluded.read_only`,
          input.mountKey, mountName, mountPath, project, input.branch, forkFrom, input.baselineCommit ?? null, input.readOnly ? 1 : 0, createdAt,
        );
        this.getOrCreateSubMountEntry({
          mountKey: input.mountKey,
          mountName,
          mountPath,
          project,
          branch: input.branch,
          forkFrom,
          ...(input.baselineCommit ? { baselineCommit: input.baselineCommit } : {}),
          readOnly: Boolean(input.readOnly),
          createdAt,
        });
      }
      return {
        ...res,
        storeKey: this.layerfsKey(),
        project,
        ...(stackId ? { stackId } : {}),
        ...(branchId ? { branchId } : {}),
        ...(mountName ? { mountName } : {}),
        ...(mountPath ? { mountPath } : {}),
      };
    }), { touchContainerIdle: true });
  }
  async diffBranch(input: { project?: string; ref: string; from?: string; path?: string; withPatch?: boolean; limit?: number; cursor?: string }): Promise<LayerfsBranchDiffResult> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsCommitOrBranchRef(input.ref) || (input.from !== undefined && !isValidLayerfsCommitOrBranchRef(input.from))) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchDiff");
    return this.trackActivity(() => this.workspace.serialReady(async () => {
      return this.client.layerfsBranchDiff!({ ...input, project });
    }), { touchContainerIdle: true });
  }
  async mergeBranch(input: {
    fromBranch: string;
    intoBranch?: string;
    expectedHead?: string;
    message?: string;
    project?: string;
    remountParent?: boolean;
  }): Promise<LayerfsBranchMergeResult | { status: "parent_dirty"; branch: string; changesCount: number }> {
    const project = input.project ?? "workspace";
    const intoBranch = input.intoBranch ?? "work";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(intoBranch) || !isValidLayerfsBranchName(input.fromBranch) || intoBranch === "main") {
      throw new Error("invalid_request");
    }
    if (input.expectedHead !== undefined && !isValidLayerfsCommitRef(input.expectedHead)) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchMerge");
    this.assertLayerfsCapable("layerfsBranchStatus");
    return this.trackActivity(() => this.workspace.serialReady(async () => {
      const status = await this.client.layerfsBranchStatus!({ project, branch: intoBranch, mountName: "ws" });
      if (status.dirty) {
        return { status: "parent_dirty", branch: intoBranch, changesCount: status.changesCount };
      }
      const res = await this.client.layerfsBranchMerge!({
        project,
        into: intoBranch,
        from: input.fromBranch,
        ...(input.expectedHead ? { expected: input.expectedHead } : {}),
        ...(input.message ? { message: input.message } : {}),
      });
      if ((res.status === "merged" || res.status === "fast_forward") && input.remountParent !== false && this.client.layerfsRemount) {
        const origin = publicOrigin(this.env.PUBLIC_ORIGIN);
        if (origin && this.env.LAYERFS_SIGNING_KEY?.trim()) {
          const creds = await mintLayerfsCredentials({
            signingKey: this.env.LAYERFS_SIGNING_KEY.trim(),
            storeKey: this.layerfsKey(),
            origin,
            nowMs: Date.now(),
          });
          this.workspace.clearHydrated();
          try {
            await this.client.layerfsRemount({
              ...creds,
              project,
              branch: intoBranch,
              mountName: "ws",
              mountPath: WORKSPACE_ROOT,
            });
            this.workspace.markHydrated(creds.expiresAt);
          } catch (error) {
            this.workspace.clearHydrated();
            throw error;
          }
        }
      }
      return res;
    }), { touchContainerIdle: true });
  }
  async publishBranch(input: { branch?: string; expected?: string; at?: string; project?: string } = {}): Promise<LayerfsBranchPublishResult> {
    const project = input.project ?? "workspace";
    const branch = input.branch ?? "work";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(branch) || branch === "main") {
      throw new Error("invalid_request");
    }
    if ((input.expected !== undefined && !isValidLayerfsCommitRef(input.expected)) || (input.at !== undefined && !isValidLayerfsCommitRef(input.at))) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchPublish");
    return this.trackActivity(() => this.workspace.serialReady(async () => {
      return this.client.layerfsBranchPublish!({ project, branch, ...(input.expected ? { expected: input.expected } : {}), ...(input.at ? { at: input.at } : {}) });
    }), { touchContainerIdle: true });
  }
  async removeBranch(input: { branch: string; project?: string }): Promise<LayerfsBranchRemoveResult> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch) || input.branch === "main") {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchRemove");
    return this.trackActivity(() => this.workspace.serialReady(async () => {
      return this.client.layerfsBranchRemove!({ project, branch: input.branch });
    }), { touchContainerIdle: true });
  }
  async snapshotRead(input: { project?: string; branch: string; path: string; at?: string; mode?: "read" | "list" | "stat"; line?: number; limit?: number; cursor?: string }): Promise<LayerfsSnapshotReadResult> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch) || !input.path || (input.at !== undefined && !isValidLayerfsCommitRef(input.at))) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsSnapshotRead");
    return this.trackActivity(() => this.workspace.serialReady(async () => {
      return this.client.layerfsSnapshotRead!({ ...input, project });
    }), { touchContainerIdle: true });
  }
  async branchHead(input: { branch: string; project?: string; mountKey?: string }): Promise<LayerfsBranchStatus> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch)) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchStatus");
    if (input.mountKey && input.mountKey !== "default") {
      const sub = this.subMounts.get(input.mountKey);
      if (sub && sub.client.layerfsBranchStatus && this.isContainerReady() && sub.workspace.isHydratedReady()) {
        await this.ensureDefaultLayerfsMounted();
        return this.trackActivity(() => sub.workspace.serialReady(async () => {
          return sub.client.layerfsBranchStatus!({
            project,
            branch: input.branch,
            mountName: sub.mountName,
            mountPath: sub.mountPath,
          });
        }), { touchContainerIdle: true });
      }
    }
    const activeBranch = this.storeBinding?.branch ?? "work";
    const skipWorkspaceStatus = Boolean(
      (input.mountKey && input.mountKey !== "default")
      || input.branch !== activeBranch,
    );
    return this.trackActivity(() => this.workspace.serialReady(async () => {
      return this.client.layerfsBranchStatus!({
        project,
        branch: input.branch,
        mountName: "ws",
        ...(skipWorkspaceStatus ? { skipWorkspaceStatus: true } : {}),
      });
    }), { touchContainerIdle: true });
  }
  async reclaimChildMount(input: { mountKey?: string; branch?: string; project?: string; discard?: boolean }): Promise<{ unmounted: boolean; branchRemoved?: boolean; alreadyMissing?: boolean }> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project)) throw new Error("invalid_request");
    if (input.branch !== undefined && !isValidLayerfsBranchName(input.branch)) throw new Error("invalid_request");
    let unmounted = false;
    if (input.mountKey && input.mountKey !== "default") {
      const sub = this.subMounts.get(input.mountKey);
      if (sub) {
        await sub.workspace.unmountOnly(input.discard ?? true);
        this.subMounts.delete(input.mountKey);
        unmounted = true;
      }
      this.ctx.storage.sql.exec("DELETE FROM workspace_submounts WHERE mount_key=?", input.mountKey);
    }
    if (input.branch && input.branch !== "main" && input.branch !== "work") {
      const removed = await this.removeBranch({ branch: input.branch, project });
      return { unmounted, branchRemoved: removed.removed, ...(removed.alreadyMissing ? { alreadyMissing: true } : {}) };
    }
    return { unmounted };
  }
  async exportAsset(path: string, scope: string, name?: string): Promise<AssetRef> {
    const file = path.startsWith("r2://") ? { bytes: await this.readObject(path), name: path.split("/").at(-1)! } : await this.readBlob(path);
    return new MediaRepository({ bucket: this.env.ASSETS, scope }).put({ ...file, name: name ?? file.name, kind: imageMime(file.bytes) ? "image" : "file" });
  }
  async status(): Promise<SandboxStatus> {
    await this.reconcileIdleIfExpired().catch(() => {});
    const c = this.ctx.container;
    return !c ? "unavailable" : c.running ? "running" : "stopped";
  }
  private async snapshotLifecycle(now = Date.now()): Promise<SandboxLifecycleSnapshot> {
    await this.reconcileIdleIfExpired().catch(() => {});
    const c = this.ctx.container;
    const containerAvailable = Boolean(c);
    const containerRunning = Boolean(c?.running);
    const policy = await this.loadSandboxPolicy();
    let state = await this.readLifecycleState();
    if (!containerRunning && state.episode) {
      this.prewarmLease = null;
      this.lastRealActivityAt = 0;
      ({ state } = await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, now, "observed_stopped"); }));
    }
    return buildLifecycleSnapshot(state, policy, { containerAvailable, containerRunning, now });
  }
  async lifecycleStatus(): Promise<SandboxLifecycleSnapshot> {
    return this.snapshotLifecycle();
  }
  async telemetry(): Promise<{ status: SandboxStatus } & SandboxTelemetry & { lifecycle: SandboxLifecycleSnapshot; timing: WorkspaceTimingSummary; instance?: WorkspaceInstanceInfo; resources?: SandboxResourceSnapshot }> {
    await this.reconcileIdleIfExpired().catch(() => {});
    const [status, stored, lifecycle, instance, resources] = await Promise.all([
      this.status(),
      this.ctx.storage.get<SandboxTelemetry>(TELEMETRY_KEY),
      this.snapshotLifecycle(),
      this.instanceSummary(),
      this.workspaceResources(),
    ]);
    return {
      status,
      ...EMPTY_TELEMETRY,
      ...(stored ?? EMPTY_TELEMETRY),
      lifecycle,
      timing: this.workspace.timingSummary(),
      instance,
      ...(resources ? { resources } : {}),
    };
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
    await this.reconcileIdleIfExpired().catch(() => {});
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
            let remainingMs = elig.idleMs;
            await this.mutateLifecycleState(s => {
              if (s.episode?.origin === "prewarm" && s.episode.lastOpAt === null) {
                s.episode.lastTimeoutSetAt = nowDone;
                s.episode.appliedIdleMs = elig.idleMs;
                const deadline = episodeIdleDeadline(s.episode);
                if (deadline !== null) remainingMs = this.clampIdleTimeoutMs(deadline - nowDone);
              }
            }).catch(() => {});
            if (this.ctx.container?.running) {
              await this.ctx.container.setInactivityTimeout(remainingMs).catch(() => {});
            }
            await this.reconcileAlarm().catch(() => {});
            return;
          }
          if (res.status === "failed") {
            this.prewarmLease = null;
            this.lastRealActivityAt = 0;
            await this.mutateLifecycleState(s => { recordPrewarmFailure(s, Date.now()); }).catch(() => {});
            await this.reconcileAlarm().catch(() => {});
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
            this.lastRealActivityAt = 0;
            await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, Date.now(), "explicit_stop"); }).catch(() => {});
            await this.reconcileAlarm().catch(() => {});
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
    if (!this.prewarmInFlightPromise) {
      await this.reconcileIdleIfExpired().catch(() => {});
    }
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
    await this.reconcileAlarm().catch(() => {});
    return { cancelled, reset };
  }
  private async destroyRuntime(reason: "explicit_stop" | "observed_stopped" = "explicit_stop", destroyReason = "reset sandbox container"): Promise<boolean> {
    const c = this.ctx.container;
    this.ready = false;
    this.bootedInstance = null;
    this.prewarmLease = null;
    this.lastRealActivityAt = 0;
    ++this.runtimeGeneration;
    for (const sub of this.subMounts.values()) sub.workspace.clearHydrated();
    const running = Boolean(c?.running);
    if (running) await c!.destroy(destroyReason);
    await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, Date.now(), reason); }).catch(() => {});
    await this.reconcileAlarm().catch(() => {});
    return running;
  }
  gc(options?: Parameters<WorkspaceManager["gc"]>[0]) { return this.workspace.gc(options); }
  resetRuntime() {
    this.abortPendingPrewarm("runtime_reset");
    return this.workspace.resetRuntime();
  }
  clearScratch() {
    this.abortPendingPrewarm("clear_scratch");
    return this.workspace.clearScratch();
  }
  async resetLayerfs(): Promise<{
    reset: true;
    previousStoreKey: string;
    storeKey: string;
    storeEpoch: number;
    deletedObjects: number;
  }> {
    if (this.storeBinding) throw new Error("cannot_reset_borrowed_store");
    if (this.currentStorage !== "layerfs") throw new Error("invalid_request");
    this.abortPendingPrewarm("reset_layerfs");
    await this.clearSubMounts();
    return this.workspace.resetLayerfs(async () => {
      if (this.storeBinding) throw new Error("cannot_reset_borrowed_store");
      if (this.currentStorage !== "layerfs") throw new Error("invalid_request");
      await this.clearSubMounts();
      const previousStoreKey = this.layerfsKey();
      const deletedObjects = await this.purgeLayerfsStore(previousStoreKey, { runGc: false });
      const nextEpoch = this.storeEpoch + 1;
      this.ctx.storage.sql.exec(
        "INSERT INTO workspace_config(id, storage, layerfs_initialized, store_epoch) VALUES (1, 'layerfs', 0, ?) ON CONFLICT(id) DO UPDATE SET storage='layerfs', layerfs_initialized=0, store_epoch=excluded.store_epoch",
        nextEpoch,
      );
      this.storeEpoch = nextEpoch;
      this.layerfsInitializedFlag = false;
      const storeKey = this.layerfsKey();
      return { reset: true as const, previousStoreKey, storeKey, storeEpoch: nextEpoch, deletedObjects };
    });
  }
  async purge(): Promise<{ clearedScratch: boolean; reset: boolean; deletedObjects: number }> {
    this.abortPendingPrewarm("purge");
    await this.clearSubMounts();
    const hadStoreBinding = Boolean(this.storeBinding);
    if (hadStoreBinding) {
      await this.workspace.unmountOnly(true).catch(() => {});
    }
    const ws = await this.workspace.purge();
    this.ctx.storage.sql.exec("DELETE FROM workspace_store_binding");
    this.storeBinding = null;
    this.stackIdCache.clear();
    this.mountProbeUntil = 0;
    const nextEpoch = hadStoreBinding ? this.storeEpoch : this.storeEpoch + 1;
    this.ctx.storage.sql.exec(
      "INSERT INTO workspace_config(id, storage, layerfs_initialized, store_epoch) VALUES (1, ?, 0, ?) ON CONFLICT(id) DO UPDATE SET layerfs_initialized=0, store_epoch=excluded.store_epoch",
      this.currentStorage,
      nextEpoch,
    );
    this.layerfsInitializedFlag = false;
    this.storeEpoch = nextEpoch;
    const obj = await this.objects.deleteAll();
    return { ...ws, deletedObjects: obj.deleted };
  }
  skillBash(input: SkillBashInput): Promise<SkillRunOutcome> { return this.trackActivity(() => this.skillState.runBash(input), { touchContainerIdle: true }); }
  skillStateList(skill: string): Promise<SkillStateSummary> { return this.trackActivity(() => this.skillState.list(skill), { touchContainerIdle: true }); }
  skillStateImport(input: { skill: string; files: Array<{ path: string; bytes: Uint8Array }> }): Promise<SkillStateSummary> { return this.trackActivity(() => this.skillState.importFiles(input), { touchContainerIdle: true }); }
  skillStateClear(skill: string): Promise<{ cleared: true }> { return this.trackActivity(() => this.skillState.clear(skill), { touchContainerIdle: true }); }
}
