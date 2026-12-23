import { AsyncLocalStorage } from "node:async_hooks";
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
import { assertSharedSubmountCapacity, classifyContainerExit, extractLayerfsCliFailure, formatSandboxFailure, SandboxError, sandboxFailure, WORKSPACE_ROOT, workspaceRootFor, type ExecResult, type ExportedOutput, type FileEdit, type LayerfsBranchDiffResult, type LayerfsBranchForkResult, type LayerfsBranchInspectResult, type LayerfsBranchMergeResult, type LayerfsBranchPublishResult, type LayerfsBranchStatus, type LayerfsCommitInBranchResult, type LayerfsMountHolderRecord, type LayerfsSnapshotReadResult, type ReadResult, type SandboxClient, type SandboxDaemonStats, type SandboxResourceSnapshot, type WorkspaceCancelSummary, type WorkspaceOperationCancellation, type WorkspaceStorageKind } from "./client";
import { computeLayerfsUsage, deleteLayerfsObjectsWithStats, inspectLayerfsStoreState, LAYERFS_STORE_KEY_PATTERN, layerfsConfigured, layerfsMaxBytes, layerfsStoreFetch, layerfsStoreKey, mintLayerfsCredentials, resolveLayerfsProjectStack, type LayerfsStoreGcIntentRecord } from "./layerfs-gateway";
import { deriveLayerfsBranchId, isValidLayerfsBranchName, isValidLayerfsCommitOrBranchRef, isValidLayerfsCommitRef, LAYERFS_BRANCH_ID_RE, LAYERFS_INODE_SCOPE_RE, LAYERFS_STACK_ID_RE } from "./layerfs-identity";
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
  recordContainerStart,
  recordDemandActivity,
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
import type { MountLockTiming, MountTiming } from "./mount-profile";
import { nativeSandboxClient } from "./native";
import { ObjectFiles, persistentFileKey, temporaryFileRef } from "./object-files";
import { layerfsMountProbeEnabled, layerfsTimingEnabled, type ColdStart, type LayerfsWarmSummary } from "./startup";
import { isWorkspaceRunContended, MountTimingTracker, workspaceQueueWaitMs, type WorkspaceRunTiming, type WorkspaceTimingSummary } from "./timing";
import { isRetainedClose, isRetainedCommit, isRetainedDetach, sandboxIssueDiagDetail, WorkspaceManager, type RuntimeResetOptions, type ScratchStatus, type WorkspaceCancelInput, type WorkspaceOperation, type WorkspaceOperationResult, type WorkspacePrewarmOutcome, type WorkspaceQueueMeta, type WorkspaceRunResult } from "./workspace";

export type SandboxRunWithTimingResult =
  | { outcome: { status: "committed"; result: WorkspaceOperationResult }; timing: WorkspaceRunTiming }
  | { outcome: { status: "unknown"; operationId: string; issuesJson?: string }; timing: WorkspaceRunTiming }
  | { outcome: Extract<WorkspaceRunResult, { status: "aborted" }>; timing: WorkspaceRunTiming }
  | { outcome: { status: "failed"; error: string; issuesJson?: string }; timing: WorkspaceRunTiming };

export type SandboxStatus = "running" | "stopped" | "unavailable";
type IdleSweep = { expired: boolean; settled: boolean; failed?: boolean };
export type { SandboxLifecycleSnapshot };
export type LayerfsSummary = {
  lastColdStart?: ColdStart;
  lastColdStartFailure?: ColdStart;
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
  scratch: ScratchStatus & { lastColdStart?: ColdStart; lastColdStartFailure?: ColdStart; warm?: LayerfsWarmSummary };
  timing?: WorkspaceTimingSummary;
  subMounts?: Array<{ mountKey: string; mountPath: string; branch: string; readOnly: boolean }>;
  subMountTimings?: Record<string, WorkspaceTimingSummary>;
  objects: { files: Array<{ key: string; bytes: number; uploadedAt: number }>; totalBytes: number; truncated: boolean };
  lifecycle?: SandboxLifecycleSnapshot;
};
type AdminSandboxHandle = Pick<SandboxDO, "status" | "storageMode" | "setStorageMode" | "layerfsSummary" | "scratchStatus" | "listObjects" | "readObject" | "writeObject" | "deleteObject" | "resetRuntime" | "clearScratch" | "resetLayerfs" | "purge" | "gc"> & {
  lifecycleStatus?: SandboxDO["lifecycleStatus"];
  instanceSummary?(): Promise<WorkspaceInstanceInfo>;
  scratchTimingSummary?(): Promise<{ lastColdStart?: ColdStart; lastColdStartFailure?: ColdStart; warm?: LayerfsWarmSummary } | null>;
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
  scopeId?: string;
};
type Retirement = { storeKey: string; incarnation: number; project: string; branch: string; branchId: string; forkedFrom: string | null };
type RemovalCheck =
  | { mode: "merged_into"; intoBranch: string; expectedHead: string }
  | { mode: "unmodified"; baselineCommit: string }
  | { mode: "absent_verified" }
  | { mode: "force" };
type VerifiedReclaimProof =
  | {
    mode: "merged_into"; storeKey: string; project: string; branch: string; branchId: string;
    forkedFrom: string | null; headCommit: string; baseLayer: string | null; root: string | null;
    intoBranch: string; intoBranchId: string; intoHead: string; verifiedAt: number;
  }
  | {
    mode: "unmodified"; storeKey: string; project: string; branch: string; branchId: string;
    forkedFrom: string | null; headCommit: string | null; baseLayer: string | null; root: string | null;
    baselineCommit: string; verifiedAt: number;
  };
type SubMountRecord = {
  detached?: boolean;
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
  detached: number;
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
  scope_id?: string | null;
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
  private static readonly MAX_IDLE_STOP_FAILURES = 7;
  private static readonly MIN_IDLE_TIMEOUT_MS = 1_000;
  private static readonly MAX_IDLE_TIMEOUT_MS = 21_600_000;
  private ready = false;
  private bootedInstance: SandboxScratchInstance | null = null;
  private runtimeGeneration = 0;
  private currentStorage: WorkspaceStorageKind = "scratch";
  private layerfsInitializedFlag = false;
  private storeEpoch = 0;
  private storeCredsExpiresAt: number | null = null;
  private daemonCredsExpiresAt: number | null = null;
  private mountActivitySeq = 0;
  private storeBinding: StoreBinding | null = null;
  private startInFlight: Promise<Container> | null = null;
  private stopInFlight: Promise<boolean> | null = null;
  private stopping = false;
  private mountQueue: Promise<void> = Promise.resolve();
  private mountPending = 0;
  private readonly mountStats = { mount: new MountTimingTracker(), remount: new MountTimingTracker(), unmount: new MountTimingTracker() };
  private readonly branchQueues = new Map<string, Promise<void>>();
  private readonly subMounts = new Map<string, SubMountEntry>();
  private readonly verifiedReclaimProofs = new Map<string, VerifiedReclaimProof>();
  private readonly stackInfoCache = new Map<string, { stackId: string; scopeId: string | null }>();
  private activeOps = 0;
  private lastActivityAt = 0;
  private lastRealActivityAt = 0;
  private idleSweepInFlight: Promise<IdleSweep> | null = null;
  private idleStopFailures = 0;
  private idleStopExhausted = false;
  private idleStopBackoffUntil: number | null = null;
  private alarmEarlySuppressedTarget: number | null = null;
  private lastEarlyAlarm: { target: number; observedAt: number } | null = null;
  private lifecycleCache: SandboxLifecycleState | null = null;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private cachedPolicy: { policy: SandboxLifecyclePolicy; at: number } | null = null;
  private readonly destroyUnmountContext = new AsyncLocalStorage<boolean>();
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
          stack_id TEXT,
          scope_id TEXT
        );
        CREATE TABLE IF NOT EXISTS layerfs_fences (
          store_key TEXT NOT NULL, project TEXT NOT NULL, branch TEXT NOT NULL,
          proof TEXT, retired INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(store_key, project, branch)
        );
        CREATE TABLE IF NOT EXISTS workspace_submounts (
          detached INTEGER NOT NULL DEFAULT 0,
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
      if (!this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(workspace_submounts)").toArray().some(c => c.name === "detached")) {
        this.ctx.storage.sql.exec("ALTER TABLE workspace_submounts ADD COLUMN detached INTEGER NOT NULL DEFAULT 0");
      }
      const bindCols = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(workspace_store_binding)").toArray();
      if (!bindCols.some(c => c.name === "scope_id")) {
        this.ctx.storage.sql.exec("ALTER TABLE workspace_store_binding ADD COLUMN scope_id TEXT");
      }
      const row = this.ctx.storage.sql.exec<{ storage: string; layerfs_initialized?: number; store_epoch?: number }>(
        "SELECT storage, layerfs_initialized, store_epoch FROM workspace_config WHERE id=1",
      ).toArray()[0];
      if (row?.storage === "layerfs") this.currentStorage = "layerfs";
      this.layerfsInitializedFlag = Boolean(row?.layerfs_initialized);
      this.storeEpoch = typeof row?.store_epoch === "number" && Number.isSafeInteger(row.store_epoch) && row.store_epoch >= 0 ? row.store_epoch : 0;
      const bindRow = this.ctx.storage.sql.exec<StoreBindingRow>("SELECT store_key, project, branch, branch_id, baseline_commit, read_only, role, parent_sandbox_id, stack_id, scope_id FROM workspace_store_binding WHERE id=1").toArray()[0];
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
          ...(bindRow.scope_id ? { scopeId: bindRow.scope_id } : {}),
        };
        this.currentStorage = "layerfs";
      }
      for (const sm of this.ctx.storage.sql.exec<SubMountRow>("SELECT detached, mount_key, mount_name, mount_path, project, branch, fork_from, baseline_commit, read_only, created_at FROM workspace_submounts").toArray()) {
        this.getOrCreateSubMountEntry({
          detached: Boolean(sm.detached),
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
  private withMountLock<T>(work: () => Promise<T>, finish?: (lock: MountLockTiming, result?: T) => void): Promise<T> {
    const mountLockQueuedAhead = this.mountPending++;
    const enqueued = Date.now();
    const run = this.mountQueue.then(async () => {
      const acquired = Date.now();
      let result: T | undefined;
      try {
        result = await work();
        return result;
      } finally {
        this.mountPending--;
        finish?.({
          mountLockQueuedAhead,
          mountLockWaitMs: workspaceQueueWaitMs(mountLockQueuedAhead, acquired - enqueued),
          mountLockHoldMs: Math.max(0, Date.now() - acquired),
        }, result);
      }
    });
    this.mountQueue = run.then(() => undefined, () => undefined);
    return run;
  }
  private withBranchLock<T>(project: string, branch: string, work: () => Promise<T>): Promise<T> {
    const key = `${project}:${branch}`;
    const prev = this.branchQueues.get(key) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(() => undefined, () => undefined);
    this.branchQueues.set(key, tail);
    void tail.finally(() => {
      if (this.branchQueues.get(key) === tail) {
        this.branchQueues.delete(key);
      }
    });
    return run;
  }
  private withBranchesLock<T>(project: string, branches: string[], work: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(branches)].sort();
    const runAt = (idx: number): Promise<T> => idx >= ordered.length
      ? work()
      : this.withBranchLock(project, ordered[idx]!, () => runAt(idx + 1));
    return runAt(0);
  }
  private assertAccessible(project: string, branch: string, storeKey = this.layerfsKey()): void {
    if (this.ctx.storage.sql.exec("SELECT 1 FROM layerfs_fences WHERE store_key=? AND project=? AND branch=?", storeKey, project, branch).toArray().length) {
      throw new Error("operation_conflict");
    }
  }
  private fenceBranch(project: string, branch: string, storeKey = this.layerfsKey()): void {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO layerfs_fences(store_key,project,branch) VALUES (?,?,?)", storeKey, project, branch);
  }
  private reclaimProofKey(storeKey: string, project: string, branch: string): string {
    return `${storeKey}\0${project}\0${branch}`;
  }
  private storeVerifiedReclaimProof(proof: VerifiedReclaimProof): void {
    const key = this.reclaimProofKey(proof.storeKey, proof.project, proof.branch);
    this.verifiedReclaimProofs.delete(key);
    while (this.verifiedReclaimProofs.size >= 128) {
      const oldest = this.verifiedReclaimProofs.keys().next().value;
      if (oldest === undefined) break;
      this.verifiedReclaimProofs.delete(oldest);
    }
    this.verifiedReclaimProofs.set(key, proof);
  }
  private takeVerifiedReclaimProof(storeKey: string, project: string, branch: string): VerifiedReclaimProof | undefined {
    const key = this.reclaimProofKey(storeKey, project, branch);
    const proof = this.verifiedReclaimProofs.get(key);
    this.verifiedReclaimProofs.delete(key);
    return proof;
  }
  private clearVerifiedReclaimProof(storeKey: string, project: string, branch: string): void {
    this.verifiedReclaimProofs.delete(this.reclaimProofKey(storeKey, project, branch));
  }
  async beginBranchReclaim(input: { storeKey: string; project: string; branch: string; isolated?: boolean }): Promise<boolean> {
    const { storeKey, project, branch } = input;
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(branch) || branch === "main" || branch === "work") throw new Error("invalid_request");
    return this.withBranchLock(project, branch, async () => {
      const binding = this.storeBinding;
      if (input.isolated) {
        if (binding && (binding.storeKey !== storeKey || binding.project !== project || binding.branch !== branch)) throw new Error("operation_conflict");
        if (!binding && await this.isContainerRunning()) throw new Error("operation_conflict");
        this.abortPendingPrewarm("reclaim");
      } else if (storeKey !== this.layerfsKey() || binding?.branch === branch) throw new Error("operation_conflict");
      this.clearVerifiedReclaimProof(storeKey, project, branch);
      return this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO layerfs_fences(store_key,project,branch) VALUES (?,?,?) RETURNING branch", storeKey, project, branch,
      ).toArray().length === 1;
    });
  }
  async cancelBranchPreflight(input: { storeKey: string; project: string; branch: string }): Promise<void> {
    const { storeKey, project, branch } = input;
    await this.withBranchLock(project, branch, async () => {
      this.clearVerifiedReclaimProof(storeKey, project, branch);
      if (!this.ctx.storage.sql.exec(
        "DELETE FROM layerfs_fences WHERE store_key=? AND project=? AND branch=? AND proof IS NULL AND retired=0 RETURNING branch",
        storeKey, project, branch,
      ).toArray().length) throw new Error("operation_conflict");
    });
  }
  private wrapClientMountLock(raw: SandboxClient): SandboxClient {
    const origMount = raw.layerfsMount?.bind(raw);
    const origRemount = raw.layerfsRemount?.bind(raw);
    const origUnmount = raw.layerfsUnmount?.bind(raw);
    const mount = <T extends { timing?: MountTiming }>(
      kind: "mount" | "remount", config: Parameters<NonNullable<SandboxClient["layerfsMount"]>>[0],
      run: () => Promise<T>, onTiming?: (lock: MountLockTiming) => void,
    ) =>
      this.withMountLock(() => {
        this.assertAccessible(config.project ?? "workspace", config.branch ?? "work", config.storeKey);
        if (this.stopping) throw new Error("operation_conflict");
        ++this.mountActivitySeq;
        return run();
      }, (lock, result) => {
        this.mountStats[kind].record({ ...lock, helperMs: result?.timing?.ms, steps: result?.timing?.steps });
        if (result?.timing) result.timing = { ...result.timing, ...lock };
        onTiming?.(lock);
      });
    const read = <T, R>(fn: (input: T) => Promise<R>) => (input: T) => this.readStore(() => fn.call(raw, input));
    return {
      ...raw,
      layerfsBranchStatus: raw.layerfsBranchStatus && read(raw.layerfsBranchStatus),
      layerfsBranchInspect: raw.layerfsBranchInspect && read(raw.layerfsBranchInspect),
      layerfsCommitInBranch: raw.layerfsCommitInBranch && read(raw.layerfsCommitInBranch),
      layerfsBranchDiff: raw.layerfsBranchDiff && read(raw.layerfsBranchDiff),
      layerfsSnapshotRead: raw.layerfsSnapshotRead && read(raw.layerfsSnapshotRead),
      ...(origMount ? { layerfsMount: (config, options) => mount("mount", config, () => origMount(config, options), options?.onMountLockTiming) } : {}),
      ...(origRemount ? { layerfsRemount: config => mount("remount", config, () => origRemount({ timing: layerfsTimingEnabled(this.env), ...config })) } : {}),
      ...(origUnmount ? { layerfsUnmount: options => this.withMountLock(() => {
        if (options?.signal?.aborted || (this.stopping && !this.destroyUnmountContext.getStore())) throw new Error("operation_conflict");
        return origUnmount(options);
      }, lock => this.mountStats.unmount.record(lock)) } : {}),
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
    return !this.stopping && this.ready && Boolean(this.ctx.container?.running);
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
      onStoreConnected: (expiresAt, info) => {
        if (!this.storeBinding) this.storeCredsExpiresAt = expiresAt;
        if (info.freshDaemon) this.daemonCredsExpiresAt = expiresAt;
        return this.daemonCredsExpiresAt;
      },
      daemonCredsExpiringSoon: now => this.isDaemonCredsExpiring(now),
      warmContainerOnly: async () => { await this.startRuntime(this.nextIdleTimeoutMs ?? undefined); },
      runtimeReady: () => this.isContainerReady(),
      runtimeRunning: () => this.isContainerReady() || Boolean(this.ctx.container?.running),
      resetRuntime: async options => {
        const running = this.isContainerReady() || Boolean(this.ctx.container?.running);
        if (running && options?.duringSetup && this.isDaemonCredsExpiring()) {
          if (this.activeOps > 1) throw new Error("operation_conflict");
          return this.destroyRuntime("explicit_stop", "refresh expired layerfs daemon", { duringSetup: true });
        }
        if (running && !options?.defaultAlreadyUnmounted) {
          const res = await subClient.layerfsUnmount?.({ mountName: record.mountName, mountPath: record.mountPath, discard: record.readOnly });
          if (!res?.unmounted || res.stillMounted) {
            const error = new SandboxError("workspace_conflict", {
              command: "workspace unmount", errorClass: res?.errorClass ?? "cli_other", cliCode: res?.cliCode,
              cliDetailCode: res?.cliDetailCode, detail: res?.detail, stillMounted: res?.stillMounted,
            });
            if (!options?.duringSetup || this.activeOps > 1 || !isRetainedDetach(error)) throw error;
            logDiag(this.env, this.ctx, {
              level: "warn", subsystem: "sandbox", actor: this.alertScope(), event: "workspace_detach_custody_recovered", code: "detach_retained",
              detail: { label: record.mountName, ...sandboxIssueDiagDetail(error) },
            });
            return this.destroyRuntime("explicit_stop", "reset sandbox container", { duringSetup: true, retainedSubMount: record.mountName });
          }
        }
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
    if (!mountKey || mountKey === "default") {
      if (this.storeBinding) this.assertAccessible(this.storeBinding.project, this.storeBinding.branch);
      return this.workspace;
    }
    const entry = this.subMounts.get(mountKey);
    if (!entry) throw new Error("sandbox_not_assigned");
    this.assertAccessible(entry.project, entry.branch);
    if (entry.detached) throw new Error("operation_conflict");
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
        let scopeId = binding.scopeId;
        if (!branchId || !scopeId || !stackId) {
          const stackInfo = await this.resolveProjectStackInfo(binding.project, binding.storeKey);
          stackId ??= stackInfo?.stackId;
          scopeId ??= stackInfo?.scopeId ?? undefined;
          if (!branchId && stackId) branchId = deriveLayerfsBranchId(stackId, binding.branch);
          if (stackId && !binding.stackId) binding.stackId = stackId;
          if (branchId && !binding.branchId) binding.branchId = branchId;
          if (scopeId && !binding.scopeId) {
            binding.scopeId = scopeId;
            this.ctx.storage.sql.exec("UPDATE workspace_store_binding SET stack_id=COALESCE(stack_id, ?), branch_id=COALESCE(branch_id, ?), scope_id=COALESCE(scope_id, ?) WHERE id=1", stackId ?? null, branchId ?? null, scopeId);
          }
        }
        if (binding.readOnly || binding.role === "ro") {
          if (!branchId || !scopeId) throw new Error("layerfs_unconfigured");
          scope = {
            role: "ro",
            ...(stackId ? { stackId } : {}),
            branchId,
            scopeId,
            branch: binding.branch,
          };
        } else {
          if (!branchId) throw new Error("layerfs_unconfigured");
          scope = {
            role: "branch_rw",
            branchId,
            ...(stackId ? { stackId } : {}),
            ...(scopeId ? { scopeId } : {}),
            branch: binding.branch,
          };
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
    onStoreConnected: (expiresAt, info) => {
      this.storeCredsExpiresAt = expiresAt;
      if (info.freshDaemon) this.daemonCredsExpiresAt = expiresAt;
      return this.daemonCredsExpiresAt;
    },
    daemonCredsExpiringSoon: now => this.isDaemonCredsExpiring(now),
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
    runtimeRunning: () => this.isContainerReady() || Boolean(this.ctx.container?.running),
    canRecoverDetach: () => this.activeOps === 0,
    beforeDestroy: opts => this.prepareSubMountsBeforeDestroy(opts),
    runtimeReady: () => this.isContainerReady(), resetRuntime: opts => this.destroyRuntime("explicit_stop", "reset sandbox container", opts),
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
        this.touchContainerIdle(now);
        if (!boot.coldBoot && this.ctx.container?.running) {
          await this.ctx.container.setInactivityTimeout(keepalive.idleMs).catch(() => {});
        }
        const { result: transition } = await this.mutateLifecycleState(s => recordWorkspaceOpBegin(s, {
          now,
          coldBoot: boot.coldBoot,
          containerRunning: Boolean(this.ctx.container?.running),
          keepalive,
          turnId: boot.turnId,
          turnFirst: boot.turnFirst,
        }));
        if (transition.wasPrewarmHit || transition.wasColdStart) this.prewarmLease = null;
        await this.reconcileAlarm().catch(() => {});
        return { transition, turnId: boot.turnId };
      },
      finish: async (handle, outcome) => {
        this.nextIdleTimeoutMs = null;
        const { transition, turnId } = handle as { transition: WorkspaceOpTransition; turnId?: string };
        const finishedAt = Date.now();
        this.touchContainerIdle(finishedAt);
        let appliedIdleMs = SANDBOX_BASE_IDLE_MS;
        await this.mutateLifecycleState(s => {
          recordWorkspaceOpEnd(s, {
            finishedAt,
            turnId,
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
    runtime: this.client, runtimeReady: () => this.isContainerReady(), resetRuntime: () => this.destroyRuntime(),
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
  private clearSubMounts(): void {
    this.subMounts.clear();
    this.ctx.storage.sql.exec("DELETE FROM workspace_submounts");
    this.stackInfoCache.clear();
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
  setStorageMode(next: WorkspaceStorageKind, probe = false): Promise<{ storage: WorkspaceStorageKind; reset: boolean }> {
    return this.wrapTaggedRpc(async () => {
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
    });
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
    scopeId?: string;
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
    if (input.scopeId !== undefined && !LAYERFS_INODE_SCOPE_RE.test(input.scopeId)) throw new Error("invalid_request");
    if (input.baselineCommit !== undefined && !isValidLayerfsCommitRef(input.baselineCommit)) throw new Error("invalid_request");
    this.assertAccessible(project, input.branch, input.storeKey);
    let stackId = input.stackId?.toLowerCase();
    let branchId = input.branchId?.toLowerCase();
    let scopeId = input.scopeId?.toLowerCase();
    if (!branchId || !scopeId || !stackId) {
      const stackInfo = await this.resolveProjectStackInfo(project, input.storeKey);
      stackId ??= stackInfo?.stackId;
      scopeId ??= stackInfo?.scopeId ?? undefined;
      if (!branchId && stackId) branchId = deriveLayerfsBranchId(stackId, input.branch);
    }
    if (stackId && branchId !== deriveLayerfsBranchId(stackId, input.branch)) throw new Error("operation_conflict");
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
      ...(scopeId ? { scopeId } : {}),
    };
    await this.workspace.switchStorage(async () => {
      this.assertAccessible(project, input.branch, input.storeKey);
      this.ctx.storage.sql.exec(
        `INSERT INTO workspace_store_binding(id, store_key, project, branch, branch_id, baseline_commit, read_only, role, parent_sandbox_id, stack_id, scope_id)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET store_key=excluded.store_key, project=excluded.project, branch=excluded.branch, branch_id=excluded.branch_id, baseline_commit=excluded.baseline_commit, read_only=excluded.read_only, role=excluded.role, parent_sandbox_id=excluded.parent_sandbox_id, stack_id=excluded.stack_id, scope_id=excluded.scope_id`,
        nextBinding.storeKey,
        nextBinding.project,
        nextBinding.branch,
        nextBinding.branchId ?? null,
        nextBinding.baselineCommit ?? null,
        nextBinding.readOnly ? 1 : 0,
        nextBinding.role,
        nextBinding.parentSandboxId ?? null,
        nextBinding.stackId ?? null,
        nextBinding.scopeId ?? null,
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
  private resetIdleStopBackoff(): void {
    this.idleStopFailures = 0;
    this.idleStopBackoffUntil = null;
    this.idleStopExhausted = false;
  }
  private async deferIdleStop(): Promise<IdleSweep> {
    const state = await this.readLifecycleState();
    const deadline = this.effectiveIdleDeadline(state, Boolean(this.ctx.container?.running));
    const now = Date.now();
    if (deadline !== null && deadline <= now) {
      this.idleStopFailures++;
      if (this.idleStopFailures >= SandboxDO.MAX_IDLE_STOP_FAILURES) {
        this.idleStopExhausted = true;
        this.idleStopBackoffUntil = null;
        logDiag(this.env, this.ctx, {
          level: "error", subsystem: "sandbox", actor: this.alertScope(), event: "sandbox_idle_stop_exhausted", code: "idle_stop_exhausted",
          detail: { failures: this.idleStopFailures, hasUnknownOp: this.workspace.hasUnknownOp() },
        });
        await this.reconcileAlarm().catch(() => {});
      } else {
        this.idleStopBackoffUntil = now + Math.min(300_000, 30_000 * 2 ** (this.idleStopFailures - 1));
        await this.reconcileAlarm().catch(() => {});
      }
    }
    return { expired: false, settled: false, failed: true };
  }
  private touchContainerIdle(at: number): void {
    this.resetIdleStopBackoff();
    this.lastRealActivityAt = this.ctx.container?.running ? Math.max(this.lastRealActivityAt, at) : 0;
  }
  private daemonRecycleDeadline(): number | null {
    return this.daemonCredsExpiresAt === null ? null : this.daemonCredsExpiresAt - 60_000;
  }
  private effectiveIdleDeadline(state: SandboxLifecycleState, containerRunning: boolean): number | null {
    if (this.idleStopExhausted) return null;
    if (!containerRunning) return null;
    const epDeadline = episodeIdleDeadline(state.episode);
    const touchDeadline = this.lastRealActivityAt > 0 ? this.lastRealActivityAt + SandboxDO.IDLE_MS : null;
    const idle = Math.max(epDeadline ?? 0, touchDeadline ?? 0) || null;
    const recycle = this.currentStorage === "layerfs" ? this.daemonRecycleDeadline() : null;
    const deadline = recycle === null ? idle : Math.min(idle ?? recycle, recycle);
    return Math.max(deadline ?? 0, this.idleStopBackoffUntil ?? 0) || null;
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
    const current = await this.ctx.storage.getAlarm();
    const now = Date.now();
    const target = next > now ? next : now + SandboxDO.MIN_IDLE_TIMEOUT_MS;
    if (current !== target) await this.ctx.storage.setAlarm(target);
  }
  private reconcileIdleIfExpired(): Promise<IdleSweep> {
    if (this.idleSweepInFlight) return this.idleSweepInFlight;
    const run = this.reconcileIdleIfExpiredImpl().finally(() => {
      if (this.idleSweepInFlight === run) this.idleSweepInFlight = null;
    });
    this.idleSweepInFlight = run;
    return run;
  }
  private async reconcileIdleIfExpiredImpl(): Promise<IdleSweep> {
    const c = this.ctx.container;
    if (!c) return { expired: false, settled: false };
    const now = Date.now();
    if (!c.running) {
      this.resetIdleStopBackoff();
      this.ready = false;
      this.bootedInstance = null;
      this.storeCredsExpiresAt = null;
      this.daemonCredsExpiresAt = null;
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
    const recycle = this.currentStorage === "layerfs" ? this.daemonRecycleDeadline() : null;
    const destroyReason = recycle !== null && deadline >= recycle ? "daemon credentials expiring" : "idle timeout reached";
    const { stopped, failed } = await this.workspace.stopIfIdle(
      async () => {
        if (this.activeOps > 0 || this.prewarmInFlightPromise || this.workspace.isPrewarmInFlight()) return false;
        if (!this.ctx.container?.running) return false;
        const latest = await this.readLifecycleState();
        const latestDeadline = this.effectiveIdleDeadline(latest, true);
        return latestDeadline !== null && Date.now() >= latestDeadline;
      },
      opts => this.destroyRuntime("observed_stopped", destroyReason, opts),
    ).catch(() => ({ stopped: false, failed: true }));
    if (stopped || !this.ctx.container?.running) this.resetIdleStopBackoff();
    if (stopped) {
      this.prewarmLease = null;
      await this.reconcileAlarm().catch(() => {});
      return { expired: true, settled: true };
    }
    if (failed && this.ctx.container?.running) return this.deferIdleStop();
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

    const sweep = await this.reconcileIdleIfExpired().catch(() => this.deferIdleStop());
    if (sweep.expired || sweep.settled) madeProgress = true;

    const busyFloor = isBusy() ? Date.now() + SandboxDO.BUSY_ALARM_DEFER_MS : null;
    const floor = backoff != null && busyFloor != null ? Math.max(backoff, busyFloor) : (backoff ?? busyFloor);
    const now = Date.now();
    const state = await this.readLifecycleState();
    const next = this.computeNextAlarmAt(state, Boolean(this.ctx.container?.running), floor);

    if (!madeProgress && !sweep.failed && next !== null && now < next) {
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
    ++this.mountActivitySeq;
    const startedAt = Date.now();
    this.lastActivityAt = startedAt;
    if (options?.touchContainerIdle) {
      this.touchContainerIdle(startedAt);
      this.alarmEarlySuppressedTarget = null;
      this.lastEarlyAlarm = null;
    }
    try { return await work(); }
    finally {
      this.activeOps = Math.max(0, this.activeOps - 1);
      const finishedAt = Date.now();
      this.lastActivityAt = finishedAt;
      if (options?.touchContainerIdle) {
        this.touchContainerIdle(finishedAt);
        if (this.ctx.container?.running && (!this.lifecycleCache || this.lifecycleCache.episode?.origin === "demand")) {
          await this.mutateLifecycleState(s => recordDemandActivity(s, finishedAt), changed => changed).catch(() => {});
        }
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
  private mutateLifecycleState<T>(
    mutate: (state: SandboxLifecycleState) => T,
    shouldPersist: (result: T) => boolean = () => true,
  ): Promise<{ state: SandboxLifecycleState; result: T }> {
    const run = this.lifecycleQueue.then(async () => {
      const state = await this.readLifecycleState();
      const result = mutate(state);
      if (shouldPersist(result)) {
        await this.ctx.storage.put(LIFECYCLE_KEY, state);
        this.lifecycleCache = cloneLifecycleState(state);
      }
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
  async scratchTimingSummary(): Promise<{ lastColdStart?: ColdStart; lastColdStartFailure?: ColdStart; warm?: LayerfsWarmSummary } | null> {
    if (this.currentStorage !== "scratch") return null;
    const t = this.workspace.workspaceTiming();
    return t.lastColdStart || t.lastColdStartFailure || t.warm ? t : null;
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
  private async startRuntime(idleTimeoutMsOverride?: number): Promise<Container> {
    if (this.destroyUnmountContext.getStore()) {
      const container = this.ctx.container;
      if (!container?.running) throw new Error("container_not_running");
      return container;
    }
    if (this.storeBinding) this.assertAccessible(this.storeBinding.project, this.storeBinding.branch);
    while (this.stopInFlight || this.stopping) {
      if (this.stopInFlight) await this.stopInFlight.catch(() => false);
      else break;
    }
    if (this.storeBinding) this.assertAccessible(this.storeBinding.project, this.storeBinding.branch);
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
        this.storeCredsExpiresAt = null;
        this.daemonCredsExpiresAt = null;
        this.prewarmLease = null;
        this.lastRealActivityAt = 0;
        this.resetIdleStopBackoff();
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
    const idleMs = idleTimeoutMsOverride ?? this.nextIdleTimeoutMs ?? SandboxDO.IDLE_MS;
    if (booting) {
      this.storeCredsExpiresAt = null;
      this.daemonCredsExpiresAt = null;
      const policy = await this.loadSandboxPolicy(true);
      const instance: SandboxScratchInstance = this.currentStorage === "layerfs" ? "basic" : effectiveSandboxScratchInstance(policy, this.env);
      this.bootedInstance = instance;
      this.ready = false; const generation = ++this.runtimeGeneration; this.lastActivityAt = bootStarted;
      for (const sub of this.subMounts.values()) sub.workspace.clearHydrated();
      const images = container.images as Record<string, Container["images"]["sandbox"]>;
      const image = (this.currentStorage === "layerfs" ? images.sandbox_layerfs : images.sandbox) ?? container.images.sandbox;
      const bootedAt = Date.now();
      const preservePrewarm = this.workspace.isPrewarmInFlight();
      container.start({ image, enableInternet: true, instance });
      this.observeContainerMonitor(container, generation);
      await Promise.all([
        this.mutateLifecycleState(s => recordContainerStart(s, idleMs, bootedAt, preservePrewarm)),
        container.setInactivityTimeout(idleMs),
      ]);
    } else {
      await container.setInactivityTimeout(idleMs);
    }
    this.ready = true; this.lastActivityAt = Date.now();
    if (booting) {
      const now = Date.now();
      this.ctx.waitUntil(Promise.all([this.updateTelemetry(t => ({ ...t, bootCount: t.bootCount + 1, lastBootMs: Math.max(0, now - bootStarted), lastBootAt: now })), this.env.REGISTRY.getByName("main").resolveAlert("sandbox_error", scope, "web")]).catch(() => {}));
    }
    return container;
  }
  private runTracked(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean; mountKey?: string }): Promise<{ outcome: WorkspaceRunResult; timing: WorkspaceRunTiming }> {
    const isSubMount = Boolean(input.mountKey && input.mountKey !== "default");
    return this.trackActivity(async () => {
      let run: { outcome: WorkspaceRunResult; timing: WorkspaceRunTiming };
      try {
        run = await this.resolveManager(input.mountKey).runWithTiming(input);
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
  private containerMountLockSummary() {
    const { mount, remount, unmount } = this.mountStats;
    return { mount: mount.summary(), remount: remount.summary(), unmount: unmount.summary() };
  }
  async timingSummary(mountKey?: string): Promise<WorkspaceTimingSummary> {
    const timing = this.resolveManager(mountKey).timingSummary();
    if (!mountKey || mountKey === "default") timing.containerMountLock = this.containerMountLockSummary();
    return timing;
  }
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
  editObject(key: string, edits: FileEdit[]) { return this.objects.edit(key, edits); }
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
  private assertLayerfsCapable(method: keyof Pick<SandboxClient, "layerfsBranchStatus" | "layerfsBranchInspect" | "layerfsCommitInBranch" | "layerfsBranchFork" | "layerfsBranchDiff" | "layerfsBranchMerge" | "layerfsBranchPublish" | "layerfsBranchRemove" | "layerfsRepairMountHolders" | "layerfsSnapshotRead">): void {
    if (this.currentStorage !== "layerfs" || !layerfsConfigured(this.env) || !this.client[method]) {
      throw new Error("layerfs_unconfigured");
    }
  }
  private async ensureDefaultLayerfsMounted(): Promise<void> {
    if (this.currentStorage !== "layerfs" || !layerfsConfigured(this.env)) throw new Error("layerfs_unconfigured");
    await this.workspace.serialReady(async () => {});
  }
  private async resolveProjectStackInfo(project: string, storeKey = this.layerfsKey()): Promise<{ stackId: string; scopeId: string | null } | undefined> {
    const cacheKey = `${storeKey}:${project}`;
    const cached = this.stackInfoCache.get(cacheKey);
    if (cached) return cached;
    const found = await resolveLayerfsProjectStack(this.env, storeKey, project).catch(() => null);
    if (found) {
      this.stackInfoCache.set(cacheKey, found);
      return found;
    }
    return undefined;
  }
  private async resolveProjectStack(project: string): Promise<string | undefined> {
    return (await this.resolveProjectStackInfo(project))?.stackId;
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
    scopeId?: string;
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
      this.assertAccessible(project, branch);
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
      const stackInfo = await this.resolveProjectStackInfo(project);
      const stackId = this.storeBinding?.stackId ?? stackInfo?.stackId;
      const scopeId = this.storeBinding?.scopeId ?? stackInfo?.scopeId ?? undefined;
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
        ...(scopeId ? { scopeId } : {}),
        ...(branchId ? { branchId } : {}),
      };
    };
    if (options.mountKey && options.mountKey !== "default") {
      const sub = this.subMounts.get(options.mountKey);
      if (!sub) throw new Error("not_found");
      const project = options.project ?? sub.project;
      const branch = options.branch ?? sub.branch;
      if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(branch)) throw new Error("invalid_request");
      return this.trackActivity(async () => {
        await this.ensureDefaultLayerfsMounted();
        this.resolveManager(sub.mountKey);
        return sub.workspace.serialReady(() => runStatus(sub.client, sub.mountName, sub.mountPath, Boolean(sub.readOnly || this.storeBinding?.readOnly), project, branch));
      }, { touchContainerIdle: true });
    }
    const project = options.project ?? this.storeBinding?.project ?? "workspace";
    const branch = options.branch ?? this.storeBinding?.branch ?? "work";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(branch)) throw new Error("invalid_request");
    return this.trackActivity(() => this.workspace.serialReady(() => runStatus(this.client, "ws", undefined, Boolean(this.storeBinding?.readOnly), project, branch)), { touchContainerIdle: true });
  }
  private async wrapTaggedRpc<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof SandboxError && error.issues !== undefined) {
        throw new Error(`${error.message}:${JSON.stringify(error.issues)}`);
      }
      throw error;
    }
  }
  private ensureRecoveryTable(): void {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS layerfs_reclaim_recovery (branch_key TEXT PRIMARY KEY, settled_ops_json TEXT NOT NULL, settle_requested_ops_json TEXT, updated_at INTEGER NOT NULL)",
    );
    const cols = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(layerfs_reclaim_recovery)").toArray();
    if (!cols.some(c => c.name === "settle_requested_ops_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE layerfs_reclaim_recovery ADD COLUMN settle_requested_ops_json TEXT");
    }
  }
  private loadPersistedRecoveryOps(branchKey: string): { settled: Set<string>; settleRequested: Set<string> } {
    this.ensureRecoveryTable();
    const row = this.ctx.storage.sql
      .exec<{ settled_ops_json: string; settle_requested_ops_json?: string | null }>(
        "SELECT settled_ops_json, settle_requested_ops_json FROM layerfs_reclaim_recovery WHERE branch_key=?",
        branchKey,
      )
      .toArray()[0];
    const parseSet = (raw?: string | null) => {
      if (!raw) return new Set<string>();
      try {
        const arr = JSON.parse(raw) as unknown;
        return Array.isArray(arr) ? new Set(arr.filter((v): v is string => typeof v === "string").map(v => v.toLowerCase())) : new Set<string>();
      } catch {
        return new Set<string>();
      }
    };
    return {
      settled: parseSet(row?.settled_ops_json),
      settleRequested: parseSet(row?.settle_requested_ops_json),
    };
  }
  private persistRecoveryOps(branchKey: string, add: { settled?: string[]; settleRequested?: string[] }): void {
    const existing = this.loadPersistedRecoveryOps(branchKey);
    for (const op of add.settled ?? []) existing.settled.add(op.toLowerCase());
    for (const op of add.settleRequested ?? []) existing.settleRequested.add(op.toLowerCase());
    this.ctx.storage.sql.exec(
      `INSERT INTO layerfs_reclaim_recovery(branch_key, settled_ops_json, settle_requested_ops_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(branch_key) DO UPDATE SET
         settled_ops_json=excluded.settled_ops_json,
         settle_requested_ops_json=excluded.settle_requested_ops_json,
         updated_at=excluded.updated_at`,
      branchKey,
      JSON.stringify([...existing.settled]),
      JSON.stringify([...existing.settleRequested]),
      Date.now(),
    );
  }
  async isContainerRunning(): Promise<boolean> {
    const running = this.ctx.container?.running;
    if (typeof running !== "boolean") throw new Error("sandbox_unavailable");
    return running;
  }

  async detachIsolatedBranch(input: { storeKey: string; project: string; branch: string; branchId?: string; discard: boolean }): Promise<void> {
    return this.wrapTaggedRpc(() => this.withBranchLock(input.project, input.branch, async () => {
      const binding = this.storeBinding;
      if (binding && (binding.storeKey !== input.storeKey || binding.branch !== input.branch || binding.project !== input.project
          || (input.branchId && binding.branchId !== input.branchId))) throw new Error("operation_conflict");
      if (!binding && await this.isContainerRunning()) throw new Error("operation_conflict");
      this.fenceBranch(input.project, input.branch, input.storeKey);
      this.abortPendingPrewarm("reclaim");
      if (binding) {
        const options = await this.destroyUnmountContext.run(true, () => this.workspace.unmountForDestroy(input.discard));
        await this.destroyRuntime("explicit_stop", "detach isolated branch", options);
      }
      if (await this.isContainerRunning()) throw new Error("operation_conflict");
    }));
  }

  private async unmountSubMountsForBranch(project: string, branch: string, mountKey: string | undefined, discard: boolean): Promise<boolean> {
    let unmounted = false;
    const targetSubMounts = new Map<string, SubMountEntry>();
    if (mountKey && mountKey !== "default") {
      const exact = this.subMounts.get(mountKey);
      if (exact) targetSubMounts.set(mountKey, exact);
    }
    if (branch) {
      for (const [k, s] of this.subMounts.entries()) {
        if (s.branch === branch && s.project === project) targetSubMounts.set(k, s);
      }
    }
    for (const [k, sub] of targetSubMounts) {
      if (branch && (sub.branch !== branch || sub.project !== project)) throw new Error("operation_conflict");
      if (!sub.detached) {
        await sub.workspace.unmountOnly(discard);
        this.ctx.storage.sql.exec("UPDATE workspace_submounts SET detached=1 WHERE mount_key=?", k);
        sub.detached = true;
      }
      unmounted = true;
    }
    if (mountKey && mountKey !== "default" && !targetSubMounts.has(mountKey) && (this.isContainerReady() || this.ctx.container?.running)) {
      const short = sha256Hex(mountKey).slice(0, 12);
      const res = await this.client.layerfsUnmount?.({ mountName: `ws_${short}`, mountPath: `/workspaces/m/${short}`, discard });
      if (!res?.unmounted || res.stillMounted) {
        const { unmounted: _, alreadyMissing: __, ...issues } = res ?? {};
        throw new SandboxError("workspace_conflict", { command: "workspace unmount", errorClass: "cli_busy", ...issues });
      }
      unmounted = !res.alreadyMissing;
    }
    return unmounted;
  }
  private forgetDetachedBranch(project: string, branch: string): void {
    const storeKey = this.layerfsKey();
    if (storeKey) this.clearVerifiedReclaimProof(storeKey, project, branch);
    this.ctx.storage.sql.exec("DELETE FROM workspace_submounts WHERE detached=1 AND project=? AND branch=?", project, branch);
    for (const [key, sub] of this.subMounts) {
      if (sub.detached && sub.project === project && sub.branch === branch) this.subMounts.delete(key);
    }
  }
  async forkChildBranch(input: {
    mountKey?: string;
    project?: string;
    branch: string;
    forkFrom?: string;
    baselineCommit?: string;
    readOnly?: boolean;
    registerSubMount?: boolean;
  }): Promise<LayerfsBranchForkResult & { storeKey: string; project: string; stackId?: string; scopeId?: string; branchId?: string; mountName?: string; mountPath?: string; resolvedBaseline?: string }> {
    const project = input.project ?? "workspace";
    const forkFrom = input.forkFrom ?? "work";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch) || !isValidLayerfsCommitOrBranchRef(forkFrom) || input.branch === "main") {
      throw new Error("invalid_request");
    }
    if (input.baselineCommit !== undefined && !isValidLayerfsCommitRef(input.baselineCommit)) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchFork");
    const checkCapacity = () => {
      if (input.registerSubMount && input.mountKey && !this.subMounts.has(input.mountKey)) {
        assertSharedSubmountCapacity(this.subMounts.size);
      }
    };
    checkCapacity();
    return this.withBranchesLock(project, [input.branch, forkFrom], () =>
      this.trackActivity(() => this.workspace.serialReady(async () => {
        checkCapacity();
        this.assertAccessible(project, input.branch);
        this.assertAccessible(project, forkFrom);
        if (input.mountKey) {
          const prior = this.subMounts.get(input.mountKey);
          if (prior && (prior.detached || prior.branch !== input.branch || prior.project !== project || prior.readOnly !== Boolean(input.readOnly))) throw new Error("operation_conflict");
        }
        const stackInfo = await this.resolveProjectStackInfo(project);
        if (!stackInfo) throw new Error("persistence_failed");
        const { stackId } = stackInfo;
        const scopeId = stackInfo.scopeId ?? undefined;
        const branchId = deriveLayerfsBranchId(stackId, input.branch);
        const res = await this.client.layerfsBranchFork!({
          expectedBranchId: branchId,
          project,
          branch: input.branch,
          forkFrom,
          ...(input.baselineCommit ? { baselineCommit: input.baselineCommit } : {}),
        });
        if (res.branch !== input.branch || res.branchId !== branchId || !res.forkedFrom
          || (input.baselineCommit?.length === 66 && res.forkedFrom !== input.baselineCommit.toLowerCase())) {
          throw new Error("workspace_conflict");
        }
        const resolvedBaseline = res.forkedFrom;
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
            input.mountKey, mountName, mountPath, project, input.branch, forkFrom, resolvedBaseline ?? null, input.readOnly ? 1 : 0, createdAt,
          );
          this.getOrCreateSubMountEntry({
            mountKey: input.mountKey,
            mountName,
            mountPath,
            project,
            branch: input.branch,
            forkFrom,
            ...(resolvedBaseline ? { baselineCommit: resolvedBaseline } : {}),
            readOnly: Boolean(input.readOnly),
            createdAt,
          });
        }
        const { branchId: _forkBid, ...resRest } = res;
        return {
          ...resRest,
          storeKey: this.layerfsKey(),
          project,
          ...(stackId ? { stackId } : {}),
          ...(scopeId ? { scopeId } : {}),
          ...(branchId ? { branchId } : {}),
          ...(resolvedBaseline ? { resolvedBaseline } : {}),
          ...(mountName ? { mountName } : {}),
          ...(mountPath ? { mountPath } : {}),
        };
      }), { touchContainerIdle: true }),
    );
  }
  async diffBranch(input: { project?: string; ref: string; from?: string; path?: string; withPatch?: boolean; compact?: boolean; limit?: number; cursor?: string }): Promise<LayerfsBranchDiffResult> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsCommitOrBranchRef(input.ref) || (input.from !== undefined && !isValidLayerfsCommitOrBranchRef(input.from))) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchDiff");
    return this.trackActivity(() => this.serialHistory(async () => {
      return this.client.layerfsBranchDiff!({ ...input, project });
    }), { touchContainerIdle: true });
  }
  private async mintRuntimeCredentialsForBinding(ttlMs?: number) {
    if (!layerfsConfigured(this.env) || !this.env.LAYERFS_SIGNING_KEY?.trim()) throw new Error("layerfs_unconfigured");
    const origin = publicOrigin(this.env.PUBLIC_ORIGIN);
    if (!origin) throw new Error("layerfs_unconfigured");
    const binding = this.storeBinding;
    let scope: Parameters<typeof mintLayerfsCredentials>[0]["scope"];
    if (binding) {
      let branchId = binding.branchId;
      let stackId = binding.stackId;
      let scopeId = binding.scopeId;
      if (!branchId || !scopeId || !stackId) {
        const stackInfo = await this.resolveProjectStackInfo(binding.project, binding.storeKey);
        stackId ??= stackInfo?.stackId;
        scopeId ??= stackInfo?.scopeId ?? undefined;
        if (!branchId && stackId) branchId = deriveLayerfsBranchId(stackId, binding.branch);
      }
      if (binding.readOnly || binding.role === "ro") {
        if (!branchId || !scopeId) throw new Error("layerfs_unconfigured");
        scope = { role: "ro", ...(stackId ? { stackId } : {}), branchId, scopeId, branch: binding.branch };
      } else {
        if (!branchId) throw new Error("layerfs_unconfigured");
        scope = { role: "branch_rw", branchId, ...(stackId ? { stackId } : {}), ...(scopeId ? { scopeId } : {}), branch: binding.branch };
      }
    }
    return mintLayerfsCredentials({
      signingKey: this.env.LAYERFS_SIGNING_KEY.trim(),
      storeKey: this.layerfsKey(),
      origin,
      nowMs: Date.now(),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(scope ? { scope } : {}),
    });
  }
  private isDaemonCredsExpiring(now = Date.now()): boolean {
    const deadline = this.daemonRecycleDeadline();
    return deadline === null || now >= deadline;
  }
  private async refreshStoreCredentials(): Promise<void> {
    const needed = () => !this.storeCredsExpiresAt || this.storeCredsExpiresAt <= Date.now() + 60_000;
    if (!this.ctx.container?.running || !needed()) return;
    await this.withMountLock(async () => {
      if (!needed()) return;
      if (this.stopping || !this.ctx.container?.running) throw new Error("operation_conflict");
      const creds = await this.mintRuntimeCredentialsForBinding();
      if (this.stopping || !this.ctx.container?.running) throw new Error("operation_conflict");
      if (!this.client.layerfsRefreshStoreCredentials) throw new Error("layerfs_unconfigured");
      await this.destroyUnmountContext.run(true, () => this.client.layerfsRefreshStoreCredentials!(creds));
      this.storeCredsExpiresAt = this.ctx.container?.running ? creds.expiresAt : null;
    });
  }
  private async readStore<T>(read: () => Promise<T>): Promise<T> {
    await this.refreshStoreCredentials();
    try {
      return await read();
    } catch (error) {
      if (!this.ctx.container?.running) throw error;
      const { errorClass, cliCode, cliDetailCode, detail } = sandboxIssueDiagDetail(error);
      const message = error instanceof Error ? error.message : "";
      if (![errorClass, cliCode, cliDetailCode, detail, message].some(value =>
        typeof value === "string" && /^Denied$|\b(?:401|cli_auth|token_expired|token_store_mismatch|token_invalid|unauthorized)\b/i.test(value))) throw error;
      this.storeCredsExpiresAt = null;
      await this.refreshStoreCredentials();
      return read();
    }
  }
  private async refreshBranchMountsUnsafe(project: string, branch: string): Promise<{
    status: "remounted" | "skipped_not_mounted" | "failed";
    branch: string;
    remountedCount: number;
    error?: string;
  }> {
    this.assertAccessible(project, branch);
    let remountedCount = 0;
    const errors: string[] = [];
    const activeBranch = this.storeBinding?.branch ?? "work";
    const activeProject = this.storeBinding?.project ?? "workspace";
    const matchesDefault = this.currentStorage === "layerfs"
      && (this.layerfsInitializedFlag || Boolean(this.storeBinding))
      && activeProject === project
      && activeBranch === branch;

    if (matchesDefault) {
      let mounted = false;
      if ((this.isContainerReady() || this.ctx.container?.running) && this.client.layerfsBranchStatus) {
        try {
          const st = await this.client.layerfsBranchStatus({ project, branch, mountName: "ws" });
          mounted = st.mounted;
        } catch (err) {
          errors.push(formatSandboxFailure(sandboxFailure(err), err));
        }
      }
      if (mounted && !this.client.layerfsRemount) errors.push("layerfs_remount_unavailable");
      if (mounted && this.client.layerfsRemount) {
        const prevExpiry = this.workspace.mountedCredsExpiry();
        this.workspace.clearHydrated();
        try {
          const creds = await this.mintRuntimeCredentialsForBinding();
          await this.client.layerfsRemount({
            ...creds,
            project,
            branch,
            mountName: "ws",
            mountPath: WORKSPACE_ROOT,
            discard: Boolean(this.storeBinding?.readOnly),
            existingOnly: true,
            skipFork: true,
            readOnly: Boolean(this.storeBinding?.readOnly),
          });
          this.storeCredsExpiresAt = creds.expiresAt;
          if (prevExpiry !== null && !this.isDaemonCredsExpiring()) {
            const effectiveExpiry = Math.min(prevExpiry, this.daemonCredsExpiresAt!);
            if (effectiveExpiry > Date.now() + 60_000) this.workspace.markHydrated(effectiveExpiry);
          }
          remountedCount += 1;
        } catch (error) {
          this.workspace.clearHydrated();
          const code = sandboxFailure(error);
          const msg = code === "sandbox_error" && error instanceof Error && error.message
            ? error.message
            : formatSandboxFailure(code, error);
          errors.push(msg);
          logDiag(this.env, this.ctx, {
            level: "warn",
            subsystem: "sandbox",
            actor: this.alertScope(),
            event: "layerfs_merge_remount_failed",
            code,
            error,
            detail: { project, branch, mountName: "ws" },
          });
        }
      } else {
        this.workspace.clearHydrated();
      }
    }

    for (const sub of this.subMounts.values()) {
      if (sub.project !== project || sub.branch !== branch) continue;
      await sub.workspace.serial(async () => {
        let mounted = false;
        if ((this.isContainerReady() || this.ctx.container?.running) && sub.client.layerfsBranchStatus) {
          try {
            const st = await sub.client.layerfsBranchStatus({
              project: sub.project,
              branch: sub.branch,
              mountName: sub.mountName,
              mountPath: sub.mountPath,
            });
            mounted = st.mounted;
          } catch (error) {
            errors.push(formatSandboxFailure(sandboxFailure(error), error));
          }
        }
        if (mounted && !sub.client.layerfsRemount) errors.push("layerfs_remount_unavailable");
        if (mounted && sub.client.layerfsRemount) {
          const prevSubExpiry = sub.workspace.mountedCredsExpiry();
          sub.workspace.clearHydrated();
          try {
            const origin = publicOrigin(this.env.PUBLIC_ORIGIN);
            if (!origin || !this.env.LAYERFS_SIGNING_KEY?.trim()) throw new Error("layerfs_unconfigured");
            const creds = await mintLayerfsCredentials({
              signingKey: this.env.LAYERFS_SIGNING_KEY.trim(),
              storeKey: this.layerfsKey(),
              origin,
              nowMs: Date.now(),
            });
            await sub.client.layerfsRemount({
              ...creds,
              project: sub.project,
              branch: sub.branch,
              forkFrom: sub.forkFrom,
              ...(sub.baselineCommit ? { baselineCommit: sub.baselineCommit } : {}),
              mountName: sub.mountName,
              mountPath: sub.mountPath,
              discard: sub.readOnly,
              existingOnly: true,
              skipFork: true,
              readOnly: sub.readOnly,
            });
            if (!this.storeBinding) this.storeCredsExpiresAt = creds.expiresAt;
            if (prevSubExpiry !== null && !this.isDaemonCredsExpiring()) {
              const effectiveSubExpiry = Math.min(prevSubExpiry, this.daemonCredsExpiresAt!);
              if (effectiveSubExpiry > Date.now() + 60_000) sub.workspace.markHydrated(effectiveSubExpiry);
            }
            remountedCount += 1;
          } catch (error) {
            sub.workspace.clearHydrated();
            const code = sandboxFailure(error);
            const msg = code === "sandbox_error" && error instanceof Error && error.message
              ? error.message
              : formatSandboxFailure(code, error);
            errors.push(msg);
            logDiag(this.env, this.ctx, {
              level: "warn",
              subsystem: "sandbox",
              actor: this.alertScope(),
              event: "layerfs_merge_remount_failed",
              code,
              error,
              detail: { project, branch, mountName: sub.mountName },
            });
          }
        } else {
          sub.workspace.clearHydrated();
        }
      });
    }

    if (errors.length > 0) {
      return { status: "failed", branch, remountedCount, error: errors.join("; ") };
    }
    return remountedCount > 0
      ? { status: "remounted", branch, remountedCount }
      : { status: "skipped_not_mounted", branch, remountedCount: 0 };
  }
  async refreshBranchMount(input: { project?: string; branch?: string } = {}): Promise<{
    status: "remounted" | "skipped_not_mounted" | "failed";
    branch: string;
    remountedCount: number;
    error?: string;
  }> {
    const project = input.project ?? this.storeBinding?.project ?? "workspace";
    const branch = input.branch ?? this.storeBinding?.branch ?? "work";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(branch)) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchStatus");
    return this.wrapTaggedRpc(() => this.withBranchLock(project, branch, () =>
      this.trackActivity(() => this.serialHistory(() => this.refreshBranchMountsUnsafe(project, branch)), { touchContainerIdle: true }),
    ));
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
    return this.wrapTaggedRpc(() => this.withBranchesLock(project, [input.fromBranch, intoBranch], () =>
      this.trackActivity(() => this.serialHistory(async () => {
        this.assertAccessible(project, input.fromBranch);
        this.assertAccessible(project, intoBranch);
        if (intoBranch.startsWith("sn-") || intoBranch === input.fromBranch || this.storeBinding?.readOnly) throw new Error("readonly_workspace");
        const isDefault = intoBranch === (this.storeBinding?.branch ?? "work") && project === (this.storeBinding?.project ?? "workspace");
        const target = isDefault ? undefined : [...this.subMounts.values()].find(s => s.project === project && s.branch === intoBranch);
        if (!isDefault && (!target || target.detached || target.readOnly)) throw new Error("workspace_conflict");
        const source = [...this.subMounts.values()].find(s => s.project === project && s.branch === input.fromBranch);
        const merge = async (): Promise<LayerfsBranchMergeResult | { status: "parent_dirty"; branch: string; changesCount: number }> => {
          const st = await (target?.client ?? this.client).layerfsBranchStatus!({
            project, branch: intoBranch, mountName: target?.mountName ?? "ws",
            ...(target ? { mountPath: target.mountPath } : {}),
          });
          if (st.branch !== intoBranch || st.project !== project || st.workspaceStatusChecked === false) throw new Error("workspace_conflict");
          if (st.dirty || st.unhealthy || st.changesCount > 0 || st.branchMoved) {
            return { status: "parent_dirty", branch: intoBranch, changesCount: st.changesCount };
          }
          const before = await this.client.layerfsBranchStatus!({ project, branch: input.fromBranch, skipWorkspaceStatus: true });
          const sourceHead = before.headCommit ?? before.baseLayer;
          if (!sourceHead || before.branch !== input.fromBranch || before.project !== project) throw new Error("persistence_failed");
          const result = await this.client.layerfsBranchMerge!({
            project, into: intoBranch, from: input.fromBranch,
            ...(input.expectedHead ? { expected: input.expectedHead } : {}),
            ...(input.message ? { message: input.message } : {}),
          });
          if (result.branch !== intoBranch) throw new Error("persistence_failed");
          if (result.status === "conflict") return result;
          if (result.status !== "unchanged" && !result.commit) throw new Error("persistence_failed");
          return { ...result, sourceHead: result.secondParent ?? sourceHead };
        };
        const mergeTarget = () => target ? target.workspace.serial(merge) : merge();
        const res = await (source ? source.workspace.serial(mergeTarget) : mergeTarget());
        if (res.status === "parent_dirty" || res.status === "conflict" || res.status === "unchanged") return res;
        if (input.remountParent === false) return { ...res, remounted: false };
        const refresh = await this.refreshBranchMountsUnsafe(project, intoBranch);
        return {
          ...res,
          remounted: refresh.status === "remounted" || refresh.status === "skipped_not_mounted",
          ...(refresh.error !== undefined ? { remountError: refresh.error } : {}),
        };
      }), { touchContainerIdle: true }),
    ));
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
      this.assertAccessible(project, branch);
      return this.client.layerfsBranchPublish!({ project, branch, ...(input.expected ? { expected: input.expected } : {}), ...(input.at ? { at: input.at } : {}) });
    }), { touchContainerIdle: true });
  }
  async snapshotRead(input: { project?: string; branch: string; path: string; at?: string; mode?: "read" | "list" | "stat"; line?: number; limit?: number; cursor?: string }): Promise<LayerfsSnapshotReadResult> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch) || !input.path || (input.at !== undefined && !isValidLayerfsCommitRef(input.at))) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsSnapshotRead");
    return this.trackActivity(() => this.serialHistory(async () => {
      return this.client.layerfsSnapshotRead!({ ...input, project });
    }), { touchContainerIdle: true });
  }
  async branchHead(input: { branch: string; project?: string; mountKey?: string }): Promise<LayerfsBranchStatus & { historyQueueWaitMs?: number }> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch)) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchStatus");
    const sub = input.mountKey && input.mountKey !== "default"
      ? this.subMounts.get(input.mountKey)
      : [...this.subMounts.values()].find(s => s.project === project && s.branch === input.branch);
    if (sub && (sub.project !== project || sub.branch !== input.branch)) throw new Error("workspace_conflict");
    if (sub && !sub.detached && sub.client.layerfsBranchStatus && (this.isContainerReady() || this.ctx.container?.running)) {
      return this.wrapTaggedRpc(() => this.trackActivity(() => sub.workspace.serial(async () => {
        return sub.client.layerfsBranchStatus!({
          project,
          branch: input.branch,
          mountName: sub.mountName,
          mountPath: sub.mountPath,
        });
      }), { touchContainerIdle: true }));
    }
    const active = this.ctx.container?.running || this.isContainerReady();
    const short = active && !sub && input.mountKey && input.mountKey !== "default" ? sha256Hex(input.mountKey).slice(0, 12) : null;
    const probe = () => this.client.layerfsBranchStatus!({
      project, branch: input.branch,
      ...(short ? { mountName: `ws_${short}`, mountPath: `/workspaces/m/${short}` } : {
        mountName: "ws", skipWorkspaceStatus: Boolean(sub || input.branch !== (this.storeBinding?.branch ?? "work")),
      }),
    });
    const queuedProbe = async ({ queueMs }: WorkspaceQueueMeta) => ({
      ...await (active && this.ctx.container?.running ? this.destroyUnmountContext.run(true, probe) : probe()),
      historyQueueWaitMs: queueMs,
    });
    return this.wrapTaggedRpc(() => this.trackActivity(() =>
      active ? this.workspace.serial(queuedProbe) : this.workspace.serialReady(queuedProbe), { touchContainerIdle: true }));
  }
  async inspectBranch(input: { branch: string; project?: string }): Promise<LayerfsBranchInspectResult> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch)) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchInspect");
    return this.trackActivity(() => this.serialHistory(async () => {
      return this.client.layerfsBranchInspect!({ project, branch: input.branch });
    }), { touchContainerIdle: true });
  }
  private serialHistory<T>(work: (meta: WorkspaceQueueMeta) => Promise<T>): Promise<T> {
    const hasRunningContainer = Boolean(this.ctx.container?.running);
    return hasRunningContainer ? this.workspace.serial(async meta => {
      await this.refreshStoreCredentials();
      return work(meta);
    }) : this.workspace.serialReady(work);
  }
  private timedSerialHistory<T extends object>(work: () => Promise<T>) {
    return this.serialHistory(async ({ queueMs }) => ({ ...await work(), historyQueueWaitMs: queueMs }));
  }
  async isolatedBranchHeadIfRunning(input: { project: string; branch: string }) {
    return await this.isContainerRunning() ? this.branchHead(input) : null;
  }
  async verifyBranchForReclaim(input: {
    project: string; branch: string; mountKey?: string; shared: boolean; mountOnly: boolean; intoBranch?: string; baselineCommit?: string;
  }) {
    const { project, branch, intoBranch, baselineCommit } = input;
    const storeKey = this.layerfsKey();
    if (storeKey) this.clearVerifiedReclaimProof(storeKey, project, branch);
    let historyQueueWaitMs = 0;
    let liveHead: string | undefined;
    let prefetchedFrom: LayerfsBranchInspectResult | undefined;
    if (input.shared) {
      try {
        const live = await this.branchHead({ project, branch, mountKey: input.mountKey });
        historyQueueWaitMs = live.historyQueueWaitMs ?? 0;
        if (live.branch !== branch || live.project !== project) throw new Error("workspace_conflict");
        liveHead = live.headCommit ?? undefined;
        if (live.dirty || live.unhealthy || live.changesCount > 0 || live.branchMoved) {
          return { kind: "dirty" as const, changesCount: live.changesCount, historyQueueWaitMs };
        }
        if (live.branchId !== undefined && live.forkedFrom !== undefined && live.root !== undefined) {
          prefetchedFrom = {
            exists: true,
            project,
            branch,
            branchId: live.branchId ? live.branchId.toLowerCase() : null,
            headCommit: live.headCommit ? live.headCommit.toLowerCase() : null,
            baseLayer: live.baseLayer ? live.baseLayer.toLowerCase() : null,
            forkedFrom: live.forkedFrom ? live.forkedFrom.toLowerCase() : null,
            root: live.root ? live.root.toLowerCase() : null,
          };
        }
      } catch (error) {
        const failure = extractLayerfsCliFailure(error);
        if (failure?.cliDetailCode !== "NoSuchBranch") throw error;
        if (!input.mountOnly && failure.command === "branch get" && failure.errorClass === "cli_not_found") {
          return { kind: "absent" as const, historyQueueWaitMs };
        }
      }
    }
    if (input.mountOnly) return { kind: "mount" as const, historyQueueWaitMs };
    let baselineDiffCount: number | undefined;
    if (baselineCommit && liveHead === baselineCommit && this.client.layerfsBranchDiff && this.client.layerfsBranchInspect
      && (intoBranch === undefined || this.client.layerfsCommitInBranch)) {
      if (!isValidLayerfsCommitRef(baselineCommit) || (intoBranch !== undefined && !isValidLayerfsBranchName(intoBranch))) throw new Error("invalid_request");
      const result = await this.wrapTaggedRpc(() => this.withBranchesLock(project, intoBranch ? [branch, intoBranch] : [branch], () =>
        this.trackActivity(() => this.timedSerialHistory(async () => {
          if (intoBranch) {
            const target = await this.client.layerfsBranchInspect!({ project, branch: intoBranch });
            if (!target.exists || target.branch !== intoBranch || target.project !== project) return { kind: "unavailable" as const };
          }
          const diff = await this.probeBaselineDiff(project, branch, baselineCommit);
          const after = await this.client.layerfsBranchInspect!({ project, branch });
          if (after.branch !== branch || after.project !== project) return { kind: "unavailable" as const };
          if (after.exists === false) return { kind: "absent" as const };
          if (!after.exists || after.headCommit !== liveHead) return { kind: "unavailable" as const };
          if (prefetchedFrom && (
            (after.branchId?.toLowerCase() ?? null) !== (prefetchedFrom.branchId ?? null)
            || (after.forkedFrom?.toLowerCase() ?? null) !== (prefetchedFrom.forkedFrom ?? null)
            || (after.baseLayer?.toLowerCase() ?? null) !== (prefetchedFrom.baseLayer ?? null)
            || (after.root?.toLowerCase() ?? null) !== (prefetchedFrom.root ?? null)
          )) {
            return { kind: "unavailable" as const };
          }
          if (diff.clean && storeKey && after.branchId) {
            this.storeVerifiedReclaimProof({
              mode: "unmodified",
              storeKey,
              project,
              branch,
              branchId: after.branchId.toLowerCase(),
              forkedFrom: after.forkedFrom?.toLowerCase() ?? null,
              headCommit: after.headCommit ?? null,
              baseLayer: after.baseLayer ?? null,
              root: after.root ?? null,
              baselineCommit: baselineCommit.toLowerCase(),
              verifiedAt: Date.now(),
            });
          }
          return { kind: "baseline" as const, clean: diff.clean, diffCount: diff.count };
        }), { touchContainerIdle: true }),
      ));
      historyQueueWaitMs += result.historyQueueWaitMs;
      if (result.kind !== "baseline" || result.clean || !intoBranch) return { ...result, historyQueueWaitMs };
      baselineDiffCount = result.diffCount;
    }
    if (intoBranch !== undefined) {
      const result = await this.verifyBranchMergedInto({
        project, fromBranch: branch, intoBranch, baselineCommit: baselineDiffCount === undefined ? baselineCommit : undefined, reclaim: true,
        ...(prefetchedFrom ? { prefetchedFrom } : {}),
      });
      historyQueueWaitMs += result.historyQueueWaitMs;
      if (result.probeUnavailable || result.movedConcurrently || result.intoMissing) return { kind: "unavailable" as const, historyQueueWaitMs };
      if (result.branchMissing) return { kind: "absent" as const, historyQueueWaitMs };
      if (liveHead && result.childHead !== liveHead) return { kind: "unavailable" as const, historyQueueWaitMs };
      if (result.merged) {
        if (storeKey && result.childBranchId && result.intoBranchId && result.childHead && result.intoHead) {
          this.storeVerifiedReclaimProof({
            mode: "merged_into",
            storeKey,
            project,
            branch,
            branchId: result.childBranchId.toLowerCase(),
            forkedFrom: result.forkedFrom?.toLowerCase() ?? null,
            headCommit: result.childHead,
            baseLayer: result.childBaseLayer ?? null,
            root: result.childRoot ?? null,
            intoBranch,
            intoBranchId: result.intoBranchId,
            intoHead: result.intoHead,
            verifiedAt: Date.now(),
          });
        }
        return { kind: "merged" as const, ...result, historyQueueWaitMs };
      }
      if (result.childHead) {
        if (result.unchangedAtBaseline && storeKey && baselineCommit && result.childBranchId) {
          this.storeVerifiedReclaimProof({
            mode: "unmodified",
            storeKey,
            project,
            branch,
            branchId: result.childBranchId.toLowerCase(),
            forkedFrom: result.forkedFrom?.toLowerCase() ?? null,
            headCommit: result.childHead,
            baseLayer: result.childBaseLayer ?? null,
            root: result.childRoot ?? null,
            baselineCommit: baselineCommit.toLowerCase(),
            verifiedAt: Date.now(),
          });
        }
        return { kind: "baseline" as const, clean: result.unchangedAtBaseline === true, diffCount: baselineDiffCount ?? result.diffCount, historyQueueWaitMs };
      }
    }
    const result = await this.verifyBranchUnmodifiedFromBaseline({ project, branch, baselineCommit });
    historyQueueWaitMs += result.historyQueueWaitMs;
    if (!result.exists) return { kind: "absent" as const, historyQueueWaitMs };
    return { kind: "baseline" as const, clean: result.clean, diffCount: result.diffCount, historyQueueWaitMs };
  }
  async verifyBranchMergedInto(input: {
    fromBranch: string;
    intoBranch?: string;
    reclaim?: boolean;
    baselineCommit?: string;
    project?: string;
    prefetchedFrom?: LayerfsBranchInspectResult;
  }): Promise<{
    historyQueueWaitMs: number;
    merged: boolean;
    probeUnavailable?: boolean;
    branchMissing?: boolean;
    intoMissing?: boolean;
    unchangedAtBaseline?: boolean;
    movedConcurrently?: boolean;
    childHead: string | null;
    intoHead: string | null;
    intoBranchId?: string | null;
    childBranchId?: string | null;
    childBaseLayer?: string | null;
    childRoot?: string | null;
    forkedFrom?: string | null;
    diffCount?: number;
  }> {
    const project = input.project ?? "workspace";
    const intoBranch = input.intoBranch ?? "work";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.fromBranch) || !isValidLayerfsBranchName(intoBranch)) {
      throw new Error("invalid_request");
    }
    if (input.baselineCommit !== undefined && !isValidLayerfsCommitRef(input.baselineCommit)) {
      throw new Error("invalid_request");
    }
    if (!this.client.layerfsBranchInspect || !this.client.layerfsCommitInBranch) {
      return { merged: false, probeUnavailable: true, childHead: null, intoHead: null, historyQueueWaitMs: 0 };
    }
    return this.wrapTaggedRpc(() => this.withBranchesLock(project, [input.fromBranch, intoBranch], () =>
      this.trackActivity(() => this.timedSerialHistory(async () => {
        const from1 = input.reclaim && input.prefetchedFrom && input.prefetchedFrom.exists
          && input.prefetchedFrom.branch === input.fromBranch && input.prefetchedFrom.project === project
          ? input.prefetchedFrom
          : await this.client.layerfsBranchInspect!({ project, branch: input.fromBranch });
        const into1 = await this.client.layerfsBranchInspect!({ project, branch: intoBranch });
        if (from1.exists === false) {
          return { merged: false, branchMissing: true, childHead: null, intoHead: into1.headCommit ?? null };
        }
        if (!into1.exists) {
          return { merged: false, intoMissing: true, childHead: from1.headCommit ?? null, intoHead: null };
        }
        const fromHead1 = from1.headCommit ?? null;
        const intoHead1 = into1.headCommit ?? null;
        if (!fromHead1) {
          return { merged: false, childHead: null, intoHead: intoHead1, childBranchId: from1.branchId ?? null, childBaseLayer: from1.baseLayer ?? null, childRoot: from1.root ?? null, forkedFrom: from1.forkedFrom ?? null };
        }
        let diffCount: number | undefined;
        if (input.baselineCommit && fromHead1 === input.baselineCommit && this.client.layerfsBranchDiff) {
          const diff = await this.probeBaselineDiff(project, input.fromBranch, input.baselineCommit);
          diffCount = diff.count;
          if (diff.clean) {
            if (input.reclaim) {
              const after = await this.client.layerfsBranchInspect!({ project, branch: input.fromBranch });
              if (!after.exists || after.headCommit !== fromHead1
                || (after.branchId ?? null) !== (from1.branchId ?? null)
                || (after.forkedFrom ?? null) !== (from1.forkedFrom ?? null)
                || (after.baseLayer ?? null) !== (from1.baseLayer ?? null)
                || (after.root ?? null) !== (from1.root ?? null)) {
                return { merged: false, movedConcurrently: true, childHead: after.headCommit ?? null, intoHead: intoHead1 };
              }
            }
            return {
              merged: false,
              unchangedAtBaseline: true,
              childHead: fromHead1,
              intoHead: intoHead1,
              intoBranchId: into1.branchId ?? null,
              childBranchId: from1.branchId ?? null,
              childBaseLayer: from1.baseLayer ?? null,
              childRoot: from1.root ?? null,
              forkedFrom: from1.forkedFrom ?? null,
              diffCount: 0,
            };
          }
        }
        const check: LayerfsCommitInBranchResult = await this.client.layerfsCommitInBranch!({
          project,
          commit: fromHead1,
          branch: intoBranch,
        });
        const from2 = await this.client.layerfsBranchInspect!({ project, branch: input.fromBranch });
        const into2 = await this.client.layerfsBranchInspect!({ project, branch: intoBranch });
        if (from2.exists === false) {
          return { merged: false, branchMissing: true, childHead: null, intoHead: into2.headCommit ?? intoHead1 };
        }
        if (!into2.exists) {
          return { merged: false, intoMissing: true, childHead: from2.headCommit ?? fromHead1, intoHead: null };
        }
        if (from2.headCommit !== fromHead1 || into2.headCommit !== intoHead1
            || (from2.branchId ?? null) !== (from1.branchId ?? null)
            || (into2.branchId ?? null) !== (into1.branchId ?? null)
            || (from2.forkedFrom ?? null) !== (from1.forkedFrom ?? null)
            || (from2.baseLayer ?? null) !== (from1.baseLayer ?? null)
            || (from2.root ?? null) !== (from1.root ?? null)) {
          return {
            merged: false,
            movedConcurrently: true,
            childHead: from2.headCommit ?? null,
            intoHead: into2.headCommit ?? null,
            childBranchId: from2.branchId ?? from1.branchId ?? null,
          };
        }
        return {
          merged: Boolean(check.found && check.isAncestor),
          childHead: fromHead1,
          intoHead: intoHead1,
          intoBranchId: into1.branchId ?? null,
          childBranchId: from1.branchId ?? null,
          childBaseLayer: from1.baseLayer ?? null,
          childRoot: from1.root ?? null,
          forkedFrom: from1.forkedFrom ?? null,
          ...(diffCount !== undefined ? { diffCount } : {}),
        };
      }), { touchContainerIdle: true }),
    ));
  }
  private async probeBaselineDiff(project: string, branch: string, baselineCommit: string) {
    let cursor: string | undefined;
    for (let page = 0; page < 16; page++) {
      const diff = await this.client.layerfsBranchDiff!({
        project, ref: branch, from: baselineCommit, limit: 100, ...(cursor ? { cursor } : {}),
      });
      if (diff.items.length || !diff.nextCursor) return { count: diff.items.length, clean: !diff.items.length };
      cursor = diff.nextCursor;
    }
    throw new Error("persistence_failed");
  }
  async verifyBranchUnmodifiedFromBaseline(input: {
    branch: string;
    baselineCommit?: string | null;
    project?: string;
  }): Promise<{
    historyQueueWaitMs: number;
    exists: boolean;
    clean: boolean;
    baselineMissing?: boolean;
    headCommit: string | null;
    branchId: string | null;
    baseLayer: string | null;
    forkedFrom: string | null;
    diffCount: number;
  }> {
    const project = input.project ?? "workspace";
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(input.branch)) {
      throw new Error("invalid_request");
    }
    if (input.baselineCommit && !isValidLayerfsCommitRef(input.baselineCommit)) {
      throw new Error("invalid_request");
    }
    this.assertLayerfsCapable("layerfsBranchDiff");
    this.assertLayerfsCapable("layerfsBranchInspect");
    return this.wrapTaggedRpc(() => this.withBranchLock(project, input.branch, () =>
      this.trackActivity(() => this.timedSerialHistory(async () => {
        const inspect = await this.client.layerfsBranchInspect!({ project, branch: input.branch });
        if (inspect.exists === false) {
          return { exists: false, clean: true, headCommit: null, branchId: null, baseLayer: null, forkedFrom: null, diffCount: 0 };
        }
        if (!input.baselineCommit) {
          return {
            exists: true,
            clean: false,
            baselineMissing: true,
            headCommit: inspect.headCommit ?? null,
            branchId: inspect.branchId ?? null,
            baseLayer: inspect.baseLayer ?? null,
            forkedFrom: inspect.forkedFrom ?? null,
            diffCount: 0,
          };
        }
        const diff = await this.probeBaselineDiff(project, input.branch, input.baselineCommit);
        const inspectAfter = await this.client.layerfsBranchInspect!({ project, branch: input.branch });
        const headAfter = inspectAfter.headCommit ?? null;
        const baseAfter = inspectAfter.baseLayer ?? inspect.baseLayer ?? null;
        const headMatches = inspectAfter.exists && headAfter === (inspect.headCommit ?? null);
        const baselineLower = input.baselineCommit.toLowerCase();
        const baselineMatched = Boolean(
          (headAfter && headAfter.toLowerCase() === baselineLower)
          || (!headAfter && baseAfter && baseAfter.toLowerCase() === baselineLower),
        );
        return {
          exists: inspectAfter.exists,
          clean: headMatches && baselineMatched && diff.clean,
          headCommit: headAfter,
          branchId: inspectAfter.branchId ?? inspect.branchId ?? null,
          baseLayer: baseAfter,
          forkedFrom: inspectAfter.forkedFrom ?? inspect.forkedFrom ?? null,
          diffCount: diff.count,
        };
      }), { touchContainerIdle: true }),
    ));
  }
  private validateMatchedMountHolder(
    holder: LayerfsMountHolderRecord, intent: LayerfsStoreGcIntentRecord | undefined,
    proof: Retirement, status: "live" | "uncertain",
  ): string | null {
    if (!/^[0-9a-f]{32}$/.test(holder.operation) || (intent && holder.operation !== intent.opId)) return "operation mismatch";
    if (!intent || holder.kind !== "mount" || intent.kind !== "mount"
      || intent.scopeKind !== "branch" || intent.scopeId !== proof.branchId
      || (holder.scopeKind != null && holder.scopeKind !== "branch")
      || (holder.scopeId != null && holder.scopeId !== proof.branchId)
      || holder.project !== proof.project || intent.project !== proof.project
      || holder.branch !== proof.branch || intent.branch !== proof.branch) return "missing or mismatched mount scope";
    for (const key of ["workspace", "sandbox", "machine", "ownerRuntime", "ownerBoot"] as const) {
      if (!holder[key]?.trim() || holder[key] !== intent[key]) return `missing or mismatched ${key}`;
    }
    if (holder.legacy || (!intent.machineIncarnation && !intent.sandboxGeneration)
      || (holder.machineIncarnation ?? null) !== intent.machineIncarnation
      || (holder.sandboxGeneration ?? null) !== intent.sandboxGeneration) return "missing or mismatched place evidence";
    if (holder.liveness !== "dead") return "owner death not proven";
    if (intent.status !== status || holder.status !== status || status === "live" && holder.uncertain) return "unexpected holder status";
    return null;
  }

  private async repairDeadHolders(
    proof: Retirement, ownerStopped: () => Promise<boolean>, cause: SandboxError,
  ): Promise<string[]> {
    const { project, branch, branchId, storeKey, incarnation } = proof;
    const deadline = Date.now() + 25_000;
    const controller = new AbortController();
    const signal = controller.signal;
    const original = cause.issues as { cliCode?: string; cliDetailCode?: string; holders?: unknown[] };
    let diagnostics: unknown[] = original.holders ?? [];
    const refused = (detail: string) => new SandboxError("workspace_conflict", {
      ...original, command: "store repair-mount-holders", errorClass: "cli_conflict", detail, holders: diagnostics,
    });
    const remaining = () => {
      const ms = deadline - Date.now();
      if (signal.aborted || ms <= 0) throw refused("holder recovery deadline exceeded");
      return ms;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(refused("holder recovery deadline exceeded"));
      }, 25_000);
    });
    const repair = async (action: "preview" | "settle" | "release", operation?: string) =>
      Promise.race([timeout, this.client.layerfsRepairMountHolders!({
        project, branch, action, timeoutMs: remaining(), signal,
        ...(operation ? { operation, force: false, operator: "joule-reclaim" } : { limit: 50 }),
      })]);
    const inspect = async (settledOp?: string) => {
      const page = await repair("preview");
      if (page.holders?.length) diagnostics = page.holders.slice(0, 50);
      if (page.action !== "preview" || page.nextCursor != null || (page.total !== undefined && page.total !== page.holders?.length) || !page.holders?.length || page.holders.length > 4
        || page.branch !== branch || page.project !== project) throw refused("incomplete or oversized holder preview");
      remaining();
      const state = await Promise.race([timeout, inspectLayerfsStoreState(this.env, storeKey, { project, branchId, signal })]);
      if (!state?.projectStack || state.incarnation !== incarnation || deriveLayerfsBranchId(state.projectStack.stackId, branch) !== branchId) {
        throw refused("Store replay or incarnation mismatch");
      }
      const byOp = new Map(state.activeIntents.map(i => [i.opId, i]));
      diagnostics = page.holders.map(holder => {
        const intent = byOp.get(holder.operation);
        return intent ? {
          ...holder,
          scopeKind: holder.scopeKind ?? intent.scopeKind,
          scopeId: holder.scopeId ?? intent.scopeId,
          projectId: holder.projectId ?? intent.projectId,
        } : holder;
      });
      const result = new Map<string, string>();
      for (const holder of page.holders) {
        const op = holder.operation;
        const intent = byOp.get(op);
        const reason = this.validateMatchedMountHolder(holder, intent, proof, op === settledOp ? "uncertain" : "live");
        if (reason || !intent || result.has(op)) throw refused(reason ?? "invalid or duplicate operation");
        result.set(op, JSON.stringify([intent.workspace, intent.sandbox, intent.machine, intent.ownerRuntime, intent.ownerBoot,
          intent.machineIncarnation, intent.sandboxGeneration]));
      }
      if (result.size !== byOp.size) throw refused("additional Store holders block recovery");
      if (!(await Promise.race([timeout, ownerStopped()]))) throw refused("original container death not proven");
      remaining();
      return result;
    };
    try {
      const pending = await inspect();
      const released: string[] = [];
      const confirm = (current: Map<string, string>) => {
        if (pending.size !== current.size || [...pending].some(([op, identity]) => current.get(op) !== identity)) {
          throw refused("holder set or owner changed");
        }
      };
      for (const [op, identity] of pending) {
        if (released.length) confirm(await inspect());
        const key = JSON.stringify([storeKey, incarnation, project, branch, branchId, op, identity]);
        this.persistRecoveryOps(key, { settleRequested: [op] });
        const settled = await repair("settle", op);
        if (settled.action !== "settle" || settled.operation !== op || settled.status !== "uncertain") throw refused("invalid settle reply");
        this.persistRecoveryOps(key, { settled: [op] });
        confirm(await inspect(op));
        const done = await repair("release", op);
        if (done.action !== "release" || done.operation !== op || done.status !== "done") throw refused("invalid release reply");
        pending.delete(op);
        released.push(op);
      }
      return released;
    } catch (error) {
      if (error instanceof SandboxError && error.issues && "holders" in Object(error.issues)) throw error;
      throw refused(formatSandboxFailure(sandboxFailure(error), error).slice(0, 900));
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async verifyRemoval(proof: Retirement, check: RemovalCheck, reused?: VerifiedReclaimProof): Promise<boolean> {
    const { branch, branchId, project, forkedFrom } = proof;
    const conflict = (kind: string): never => {
      throw new SandboxError("workspace_conflict", { command: "branch remove", errorClass: "cli_conflict", conflict: { kind, target: branch } });
    };
    const inspect = async () => {
      const value = await this.client.layerfsBranchInspect!({ project, branch });
      if (value.branch !== branch || value.project !== project) return conflict("branch_mismatch");
      if (typeof value.exists !== "boolean") return conflict("invalid_inspection");
      if (value.exists) {
        if (check.mode === "absent_verified") return conflict("branch_reappeared");
        if (value.branchId?.toLowerCase() !== branchId) return conflict("branch_id_mismatch");
        if (forkedFrom && value.forkedFrom?.toLowerCase() !== forkedFrom) return conflict("fork_mismatch");
      }
      return value;
    };
    const before = await inspect();
    if (!before.exists) return false;
    const head = before.headCommit ?? before.baseLayer;
    const now = Date.now();
    const proofFresh = Boolean(
      reused
      && reused.storeKey === proof.storeKey
      && reused.project === project
      && reused.branch === branch
      && reused.branchId === branchId
      && reused.forkedFrom === forkedFrom
      && reused.mode === check.mode
      && now >= reused.verifiedAt
      && now - reused.verifiedAt <= 60_000,
    );
    const matchesBefore = proofFresh && reused !== undefined
      && (before.headCommit ?? null) === reused.headCommit
      && (before.baseLayer ?? null) === reused.baseLayer
      && (before.root ?? null) === reused.root
      && before.branchId?.toLowerCase() === reused.branchId
      && (reused.forkedFrom === null || before.forkedFrom?.toLowerCase() === reused.forkedFrom);
    if (check.mode === "merged_into") {
      if (!head || head !== check.expectedHead || check.intoBranch === branch) return conflict("head_moved");
      const target = () => this.client.layerfsBranchInspect!({ project, branch: check.intoBranch });
      const first = await target();
      if (!first.exists || !first.headCommit || !first.branchId || first.branch !== check.intoBranch || first.project !== project) return conflict("target_missing");
      if (matchesBefore && reused?.mode === "merged_into"
        && reused.intoBranch === check.intoBranch
        && reused.headCommit === check.expectedHead
        && first.branchId === reused.intoBranchId
        && first.headCommit === reused.intoHead) {
        return true;
      }
      const ancestor = await this.client.layerfsCommitInBranch!({ project, commit: head, branch: check.intoBranch });
      const last = await target();
      if (!ancestor.found || !ancestor.isAncestor || ancestor.branch !== check.intoBranch || ancestor.commit !== head
        || last.branch !== first.branch || last.project !== project || !last.exists || last.headCommit !== first.headCommit || last.branchId !== first.branchId) {
        return conflict("not_merged");
      }
    } else if (check.mode === "unmodified") {
      if (!head || head !== check.baselineCommit || forkedFrom !== check.baselineCommit) return conflict("baseline_mismatch");
      if (matchesBefore && reused?.mode === "unmodified" && reused.baselineCommit === check.baselineCommit) {
        return true;
      }
      const diff = await this.client.layerfsBranchDiff!({ project, ref: branch, from: check.baselineCommit, limit: 100 });
      if (diff.items.length || diff.nextCursor) return conflict("unmerged_changes");
    } else if (check.mode !== "force") {
      return conflict("invalid_verification");
    }
    const after = await inspect();
    if (!after.exists || after.headCommit !== before.headCommit || after.baseLayer !== before.baseLayer || after.root !== before.root) return conflict("head_moved");
    return true;
  }

  async recoverDeadMountHoldersAndRemoveBranch(input: {
    mountKey?: string; branch: string; project?: string; expectedStoreKey: string; expectedBranchId?: string;
    expectedForkedFrom?: string; verifyPreRemove: RemovalCheck; retirement?: Retirement;
    discard?: boolean; ownerKind: "shared" | "isolated"; childSandboxName?: string;
    ownerDeadProof: { taskNotRunning: boolean; noSiblingRefs: boolean };
  }) {
    const { project = "workspace", branch, expectedStoreKey: storeKey, verifyPreRemove: check } = input;
    if (!isValidLayerfsBranchName(project) || !isValidLayerfsBranchName(branch) || branch === "main" || branch === "work"
      || !check || !["merged_into", "unmodified", "absent_verified", "force"].includes(check.mode)
      || (input.discard === true && check.mode !== "force" && !branch.startsWith("sn-") && check.mode !== "absent_verified")
      || input.ownerDeadProof?.taskNotRunning !== true || input.ownerDeadProof.noSiblingRefs !== true
      || (input.ownerKind !== "shared" && input.ownerKind !== "isolated")
      || (input.expectedForkedFrom !== undefined && !isValidLayerfsCommitRef(input.expectedForkedFrom))) throw new Error("invalid_request");
    this.assertLayerfsCapable("layerfsBranchRemove");
    this.assertLayerfsCapable("layerfsBranchInspect");
    const branches = check.mode === "merged_into" ? [branch, check.intoBranch] : [branch];
    return this.wrapTaggedRpc(() => this.withBranchesLock(project, branches, async () => {
      if (storeKey !== this.layerfsKey() || this.storeBinding?.branch === branch) throw new Error("workspace_conflict");
      const sub = input.mountKey ? this.subMounts.get(input.mountKey) : undefined;
      if (sub && (sub.branch !== branch || sub.project !== project)) throw new Error("workspace_conflict");
      this.fenceBranch(project, branch);
      const stoppedBeforeStart = this.ctx.container?.running === false;
      return this.trackActivity(() => this.timedSerialHistory(async () => {
        const identity = async (): Promise<Retirement> => {
          if (storeKey !== this.layerfsKey()) throw new Error("workspace_conflict");
          const state = await inspectLayerfsStoreState(this.env, storeKey, { project });
          if (!state?.projectStack || state.incarnation === null) throw new Error("persistence_failed");
          if (storeKey !== this.layerfsKey()) throw new Error("workspace_conflict");
          const branchId = deriveLayerfsBranchId(state.projectStack.stackId, branch);
          if (input.expectedBranchId !== undefined && branchId !== input.expectedBranchId.toLowerCase()) throw new Error("workspace_conflict");
          return { storeKey, incarnation: state.incarnation, project, branch, branchId, forkedFrom: input.expectedForkedFrom?.toLowerCase() ?? null };
        };
        const retirement = await identity();
        const bound = this.ctx.storage.sql.exec<{ proof: string | null; retired: number }>(
          "SELECT proof, retired FROM layerfs_fences WHERE store_key=? AND project=? AND branch=?", storeKey, project, branch,
        ).one();
        const serialized = JSON.stringify(retirement);
        if ((bound.proof && bound.proof !== serialized) || (input.retirement && Object.entries(retirement).some(
          ([key, value]) => input.retirement![key as keyof Retirement] !== value,
        ))) throw new Error("workspace_conflict");
        this.ctx.storage.sql.exec("UPDATE layerfs_fences SET proof=? WHERE store_key=? AND project=? AND branch=?", serialized, storeKey, project, branch);
        const verification: RemovalCheck = bound.retired || input.retirement ? { mode: "absent_verified" } : check;
        const absent = verification.mode === "absent_verified";
        if (absent) await this.verifyRemoval(retirement, verification);
        const current = input.mountKey ? this.subMounts.get(input.mountKey) : undefined;
        if (current && (current.branch !== branch || current.project !== project)) throw new Error("workspace_conflict");
        const mounts = [...this.subMounts.values()].filter(entry => entry.project === project && entry.branch === branch);
        const orphanProbe = input.mountKey && input.mountKey !== "default" && !current
          && (this.isContainerReady() || this.ctx.container?.running);
        const needsUnmount = !bound.retired && (orphanProbe || mounts.some(entry => !entry.detached));
        const unmountStart = Date.now();
        const unmounted = needsUnmount
          ? await this.unmountSubMountsForBranch(project, branch, input.mountKey, input.discard === true)
          : !bound.retired && mounts.length > 0;
        const unmountMs = needsUnmount ? Math.max(0, Date.now() - unmountStart) : 0;
        const ownerStopped = async () => {
          if (input.ownerKind === "isolated") {
            if (!input.childSandboxName) return false;
            return await this.env.SANDBOX.getByName(input.childSandboxName).isContainerRunning() === false;
          }
          if (!stoppedBeforeStart || !input.mountKey) return false;
          if (this.ctx.container?.running === false) return true;
          const short = sha256Hex(input.mountKey).slice(0, 12);
          const st = await this.client.layerfsBranchStatus!({ project, branch, mountName: `ws_${short}`, mountPath: `/workspaces/m/${short}` });
          return st.mounted === false;
        };
        const verifyIdentity = async () => {
          if (JSON.stringify(await identity()) !== serialized) throw new Error("workspace_conflict");
        };
        const reusedProof = this.takeVerifiedReclaimProof(storeKey, project, branch);
        const remove = async (afterRepair: boolean) => {
          if (afterRepair || needsUnmount) await verifyIdentity();
          if (input.ownerKind === "isolated" && !await ownerStopped()) throw new Error("workspace_conflict");
          if (absent || !await this.verifyRemoval(retirement, verification, afterRepair ? undefined : reusedProof)) return true;
          if (storeKey !== this.layerfsKey()) throw new Error("workspace_conflict");
          const result = await this.client.layerfsBranchRemove!({ project, branch });
          if (result.removed !== true || result.branch !== branch) throw new Error("persistence_failed");
          return Boolean(result.alreadyMissing);
        };
        let releasedOps: string[] = [];
        let alreadyMissing: boolean;
        try {
          alreadyMissing = await remove(false);
        } catch (error) {
          const issues = error instanceof SandboxError ? error.issues as { cliCode?: string; cliDetailCode?: string; command?: string } | undefined : undefined;
          if (!(error instanceof SandboxError) || sandboxFailure(error) !== "workspace_conflict" || issues?.command !== "branch remove"
            || ![issues.cliCode, issues.cliDetailCode].some(code => code === "InUse" || code === "MountsActive" || code === "Unresolved")
            || !this.client.layerfsRepairMountHolders) throw error;
          releasedOps = await this.repairDeadHolders(retirement, ownerStopped, error);
          alreadyMissing = await remove(true);
        }
        await verifyIdentity();
        await this.verifyRemoval(retirement, { mode: "absent_verified" });
        this.ctx.storage.sql.exec("UPDATE layerfs_fences SET retired=1 WHERE store_key=? AND project=? AND branch=?", storeKey, project, branch);
        this.forgetDetachedBranch(project, branch);
        return { unmounted, unmountMs, branchRemoved: true, retirement, alreadyMissing, newlySettleRequestedOps: releasedOps, newlySettledOps: releasedOps, releasedOps };
      }), { touchContainerIdle: true });
    }));
  }
  async exportAsset(path: string, scope: string, name?: string, as: "auto" | "image" | "file" = "auto"): Promise<AssetRef> {
    const file = path.startsWith("r2://") ? { bytes: await this.readObject(path), name: path.split("/").at(-1)! } : await this.readBlob(path);
    const detectedImage = Boolean(imageMime(file.bytes));
    if (as === "image" && !detectedImage) throw new Error("unsupported_image");
    const kind = as === "file" ? "file" : as === "image" ? "image" : detectedImage ? "image" : "file";
    return new MediaRepository({ bucket: this.env.ASSETS, scope }).put({ ...file, name: name ?? file.name, kind });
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
      timing: { ...this.workspace.timingSummary(), containerMountLock: this.containerMountLockSummary() },
      instance,
      ...(resources ? { resources } : {}),
    };
  }
  async prewarm(input: { threadId?: string; turnId?: string; reason?: string } = {}): Promise<
    | WorkspacePrewarmOutcome
    | { status: "skipped"; reason: "disabled" | "storage_scope" | "cooldown" | "budget" | "sandbox_unavailable" }
  > {
    if (this.storeBinding) this.assertAccessible(this.storeBinding.project, this.storeBinding.branch);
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
  private async unmountTargetBeforeDestroy(
    label: string,
    client: SandboxClient,
    opts: { mountName: string; mountPath: string; discard: boolean },
    deadline: number,
    onSuccess: () => void,
    duringSetup = false,
  ): Promise<boolean> {
    const rem = deadline - Date.now();
    if (rem <= 250 || !client.layerfsUnmount) {
      throw new SandboxError("persistence_failed", { command: "workspace unmount", errorClass: "timeout", detail: label });
    }
    const stepBudget = Math.min(5_000, rem);
    const controller = new AbortController();
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        client.layerfsUnmount({ ...opts, timeoutMs: stepBudget, signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timerId = setTimeout(() => {
            const err = new Error(`unmount_timeout:${label}`);
            controller.abort(err);
            reject(err);
          }, stepBudget);
        }),
      ]);
      if (!res) throw new SandboxError("persistence_failed");
      if (res.unmounted !== true || res.stillMounted) {
        throw new SandboxError("workspace_conflict", {
          command: "workspace unmount",
          errorClass: res.errorClass ?? "cli_other",
          ...(res.cliCode ? { cliCode: res.cliCode } : {}),
          ...(res.cliDetailCode ? { cliDetailCode: res.cliDetailCode } : {}),
          ...(res.cliPhase ? { cliPhase: res.cliPhase } : {}),
          ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
          ...(res.stillMounted !== undefined ? { stillMounted: res.stillMounted } : {}),
          ...(res.detail ? { detail: res.detail } : {}),
        });
      }
      onSuccess();
      return false;
    } catch (error) {
      if (!duringSetup && this.activeOps === 0 && opts.discard === true && isRetainedCommit(error)) {
        onSuccess();
        logDiag(this.env, this.ctx, {
          level: "warn", subsystem: "sandbox", actor: this.alertScope(), event: "workspace_commit_custody_recovered", code: "commit_retained",
          detail: { label, command: "workspace unmount", ...sandboxIssueDiagDetail(error), discard: true },
        });
        return true;
      }
      if (!duringSetup && this.activeOps === 0 && opts.discard === true && isRetainedClose(error)) {
        onSuccess();
        logDiag(this.env, this.ctx, {
          level: "warn", subsystem: "sandbox", actor: this.alertScope(), event: "workspace_close_custody_recovered", code: "close_retained",
          detail: { label, command: "workspace unmount", ...sandboxIssueDiagDetail(error), discard: true },
        });
        return true;
      }
      const retained = this.activeOps <= (duringSetup ? 1 : 0) && isRetainedDetach(error);
      logDiag(this.env, this.ctx, {
        level: "warn",
        subsystem: "sandbox",
        actor: this.alertScope(),
        event: retained ? "workspace_detach_custody_recovered" : "sandbox_destroy_unmount_failed",
        ...(retained ? { code: "detach_retained" } : { error }),
        detail: { label, ...sandboxIssueDiagDetail(error) },
      });
      if (!retained) throw error;
      return true;
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
    }
  }
  private async prepareSubMountsBeforeDestroy(options: { discardSubMounts?: boolean } = {}): Promise<RuntimeResetOptions> {
    if (this.activeOps > 0) throw new Error("operation_conflict");
    if (!this.ctx.container?.running) return {};
    if (this.currentStorage !== "layerfs") return {};
    let recoveredSubMounts = false;
    const deadline = Date.now() + 18_000;
    for (const sub of this.subMounts.values()) {
      if (this.activeOps > 0) throw new Error("operation_conflict");
      if (!sub.detached) {
        const retained = await sub.workspace.serial(async () => {
          if (this.activeOps > 0) throw new Error("operation_conflict");
          return this.destroyUnmountContext.run(true, () => this.unmountTargetBeforeDestroy(
            sub.mountName,
            sub.client,
            { mountName: sub.mountName, mountPath: sub.mountPath, discard: options.discardSubMounts ?? sub.readOnly },
            deadline,
            () => sub.workspace.clearHydrated(),
          ));
        });
        if (retained) recoveredSubMounts = true;
      }
    }
    if (this.activeOps > 0) throw new Error("operation_conflict");
    return {
      subMountsAlreadyUnmounted: true,
      subMountActivitySeq: this.mountActivitySeq,
      ...(recoveredSubMounts ? { recoveredSubMounts: true } : {}),
    };
  }
  private async unmountAllBeforeDestroy(options: RuntimeResetOptions = {}): Promise<void> {
    if (this.currentStorage !== "layerfs" || !this.ctx.container?.running) return;
    const canRecover = () => this.activeOps <= (options.duringSetup ? 1 : 0);
    let recovered = Boolean(options.forceDestroy || options.retainedSubMount || options.recoveredSubMounts);
    const guardActiveOps = Boolean(recovered || options.discardSubMounts !== undefined || options.subMountsAlreadyUnmounted);
    if (guardActiveOps && !canRecover()) throw new Error("operation_conflict");
    const skipSubMounts = Boolean(options.subMountsAlreadyUnmounted && options.subMountActivitySeq === this.mountActivitySeq);
    await this.destroyUnmountContext.run(true, async () => {
      const deadline = Date.now() + 18_000;
      if (!skipSubMounts) {
        for (const sub of this.subMounts.values()) {
          if (!sub.detached && sub.mountName !== options.retainedSubMount) {
            const retained = await this.unmountTargetBeforeDestroy(
              sub.mountName,
              sub.client,
              { mountName: sub.mountName, mountPath: sub.mountPath, discard: options.discardSubMounts ?? sub.readOnly },
              deadline,
              () => sub.workspace.clearHydrated(),
              options.duringSetup,
            );
            if (retained) recovered = true;
          }
        }
      }
      if (!options.defaultAlreadyUnmounted && !options.forceDestroy) {
        const retained = await this.unmountTargetBeforeDestroy(
          "ws",
          this.client,
          { mountName: "ws", mountPath: WORKSPACE_ROOT, discard: Boolean(this.storeBinding?.readOnly) },
          deadline,
          () => this.workspace.clearHydrated(),
          options.duringSetup,
        );
        if (retained) recovered = true;
      }
    });
    if ((recovered || options.discardSubMounts !== undefined || options.subMountsAlreadyUnmounted) && !canRecover()) {
      throw new Error("operation_conflict");
    }
  }
  private async destroyRuntime(
    reason: "explicit_stop" | "observed_stopped" = "explicit_stop",
    destroyReason = "reset sandbox container",
    options?: RuntimeResetOptions,
  ): Promise<boolean> {
    if (this.stopInFlight) return this.stopInFlight;
    let run!: Promise<boolean>;
    run = (async () => {
      this.stopping = true;
      try {
        await this.startInFlight?.catch(() => {});
        const c = this.ctx.container;
        await this.unmountAllBeforeDestroy(options);
        this.ready = false;
        this.bootedInstance = null;
        this.storeCredsExpiresAt = null;
        this.prewarmLease = null;
        ++this.runtimeGeneration;
        const running = Boolean(c?.running);
        if (running) await c!.destroy(destroyReason);
        this.daemonCredsExpiresAt = null;
        this.lastRealActivityAt = 0;
        this.resetIdleStopBackoff();
        this.workspace.clearHydrated();
        for (const sub of this.subMounts.values()) sub.workspace.clearHydrated();
        await this.mutateLifecycleState(s => { settleEpisodeOnStop(s, Date.now(), reason); }).catch(() => {});
        await this.reconcileAlarm().catch(() => {});
        return running;
      } finally {
        this.stopping = false;
        if (this.stopInFlight === run) this.stopInFlight = null;
      }
    })();
    this.stopInFlight = run;
    return run;
  }
  gc(options?: Parameters<WorkspaceManager["gc"]>[0]) { return this.workspace.gc(options); }
  resetRuntime() {
    this.abortPendingPrewarm("runtime_reset");
    return this.wrapTaggedRpc(() => this.workspace.resetRuntime());
  }
  clearScratch() {
    this.abortPendingPrewarm("clear_scratch");
    return this.workspace.clearScratch();
  }
  resetLayerfs(): Promise<{
    reset: true;
    previousStoreKey: string;
    storeKey: string;
    storeEpoch: number;
    deletedObjects: number;
  }> {
    return this.wrapTaggedRpc(async () => {
      if (this.storeBinding) throw new Error("cannot_reset_borrowed_store");
      if (this.currentStorage !== "layerfs") throw new Error("invalid_request");
      this.abortPendingPrewarm("reset_layerfs");
      return this.workspace.resetLayerfs(async () => {
        if (this.storeBinding) throw new Error("cannot_reset_borrowed_store");
        if (this.currentStorage !== "layerfs") throw new Error("invalid_request");
        this.clearSubMounts();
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
    });
  }
  purge(options: { discard?: boolean } = {}): Promise<{ clearedScratch: boolean; reset: boolean; deletedObjects: number }> {
    return this.wrapTaggedRpc(async () => {
      const discard = options.discard ?? true;
      this.abortPendingPrewarm("purge");
      const hadStoreBinding = Boolean(this.storeBinding);
      const ws = await this.workspace.purge({ discard });
      this.clearSubMounts();
      this.ctx.storage.sql.exec("DELETE FROM workspace_store_binding");
      this.storeBinding = null;
      this.stackInfoCache.clear();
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
    });
  }
  skillBash(input: SkillBashInput): Promise<SkillRunOutcome> { return this.trackActivity(() => this.skillState.runBash(input), { touchContainerIdle: true }); }
  skillStateList(skill: string): Promise<SkillStateSummary> { return this.trackActivity(() => this.skillState.list(skill), { touchContainerIdle: true }); }
  skillStateImport(input: { skill: string; files: Array<{ path: string; bytes: Uint8Array }> }): Promise<SkillStateSummary> { return this.trackActivity(() => this.skillState.importFiles(input), { touchContainerIdle: true }); }
  skillStateClear(skill: string): Promise<{ cleared: true }> { return this.trackActivity(() => this.skillState.clear(skill), { touchContainerIdle: true }); }
}
