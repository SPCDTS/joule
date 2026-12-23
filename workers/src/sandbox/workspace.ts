import type { DirectoryBackupRecord } from "@cloudflare/sandbox";
import { FILE_MAX_BYTES } from "../media/model";
import { scopePrefix } from "../media/repository";
import { classifyError, type DiagDetailValue } from "../shared/diagnostics";
import { sha256Hex } from "../shared/hash";
import { safeClip } from "../shared/redact";
import { commitFailureDiagDetail, extractCommitFailure, extractLayerfsCliFailure, extractWorkspaceSetupFailure, isLoggableSandboxFailure, isUnexpectedSandboxFailure, OUT_ROOT, relativeSandboxPath, SandboxError, sandboxFailure, sandboxPath, SCRATCH_ROOT, WORKSPACE_ROOT, workspaceRootFor, workspaceSetupDiagDetail, type AbortExecResult, type CancelConfirmation, type CommitFailure, type ExecResult, type ExportedOutput, type FileEdit, type InlineLayerfsCommit, type LayerfsMountConfig, type ReadResult, type SandboxClient, type SandboxFailure, type SandboxResourceSnapshot, type ScratchStamp, type SkillDirPackage, type WorkspaceCancelStage, type WorkspaceCancelStatus, type WorkspaceCancelSummary, type WorkspaceOperationCancellation, type WorkspaceStorageKind } from "./client";
import { LayerfsOpTimer, parseLayerfsTimingState, recordColdSample, recordWarmSample, summarizeWarmTiming, type ColdStart, type LayerfsTimingState, type LayerfsWarmSummary, type WarmOperationSample } from "./startup";
import { workspaceQueueWaitMs, WorkspaceTimingTracker, type WorkspaceMountTiming, type WorkspaceRunTiming, type WorkspaceTimingSummary } from "./timing";

export const SCRATCH_TTL_MS = 48 * 3600_000;
const SCRATCH_MAX_BYTES = 32 * 1024 * 1024, SCRATCH_MAX_FILES = 5000, OUT_MAX_FILES = 10, OUT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const OP_RESULT_RETENTION = 32, OP_HISTORY_RETENTION_MS = 30 * 86400_000, OP_HISTORY_MAX_ROWS = 500, EPOCH = "workspace:epoch", QUOTA_REJECTED_KEY = "workspace:layerfs_quota_rejected", DEFAULT_QUEUE_WARN_MS = 1000;

export type WorkspaceOperation =
  | { kind: "exec"; command: string; cwd?: string; timeoutMs?: number }
  | { kind: "read"; path: string; offset?: number; limit?: number }
  | { kind: "write"; path: string; text: string }
  | { kind: "writeBytes"; path: string; data: Uint8Array }
  | { kind: "edit"; path: string; edits: FileEdit[] };
export type WorkspaceOperationResult = ExecResult | ReadResult | { bytes: number } | { replaced: number };
export type WorkspaceRunResult =
  | { status: "committed"; result: WorkspaceOperationResult }
  | { status: "unknown"; operationId: string; issues?: unknown }
  | { status: "aborted"; operationId: string; stage: "queued" | "setup" | "executing"; confirmation: CancelConfirmation; mayHaveSideEffects: boolean }
  | { status: "failed"; error: string; issues?: unknown };
export type WorkspaceCancelInput = { operationId?: string; operationPrefix?: string; confirmTimeoutMs?: number };
export type WorkspaceQueueMeta = { enqueuedAt: number; dequeuedAt: number; queueMs: number; queuedAhead: number };
export type WorkspacePrewarmOutcome =
  | { status: "warmed"; mode: "mounted" | "container_only" | "scratch"; expiresAt?: number }
  | { status: "already_warm" | "coalesced" | "cancelled" | "skipped_uninitialized" }
  | { status: "failed"; reason: string; error: unknown };
export type WorkspaceRuntimeHooks = {
  prepare?(ctx: { op: WorkspaceOperation["kind"] | "readBlob" | "readSkillDir"; turnId?: string; turnFirst?: boolean }): Promise<unknown> | unknown;
  ready?(prep: unknown, info: { coldBoot: boolean; containerOnlyReused: boolean; turnId?: string; turnFirst?: boolean }): Promise<unknown> | unknown;
  finish?(handle: unknown, outcome: { failed: boolean; durationMs: number }): Promise<void> | void;
};
type WorkspaceStorage = Pick<DurableObjectStorage, "get" | "put" | "delete" | "sql" | "transaction">;
export type ScratchStatus = { hasBackup: boolean; sizeBytes: number; updatedAt: number | null; expiresAt: number | null };
type OperationResultRef = { kind: "inline"; value: WorkspaceOperationResult } | { kind: "r2"; key: string };
type OperationRecord =
  | { fingerprint: string; state: "executing" | "unknown"; issues?: unknown }
  | { fingerprint: string; state: "committed"; result: OperationResultRef }
  | { fingerprint: string; state: "aborted"; stage: "queued" | "setup" | "executing"; confirmation: CancelConfirmation; mayHaveSideEffects: boolean }
  | { fingerprint: string; state: "expired" }
  | { fingerprint: string; state: "failed"; error: string; issues?: unknown };
type OpRow = { op_key: string; op_id?: string | null; fingerprint: string; state: string; result_json: string | null; error: string | null; issues_json: string | null; updated_at: number };
type PendingOp = {
  operationId: string;
  cancelled: boolean;
  settledEarly: boolean;
  resolveEarly: (res: WorkspaceRunResult) => void;
};
type ActiveOp = {
  operationId: string;
  kind: WorkspaceOperation["kind"];
  stage: "setup" | "executing" | "committing" | "read";
  abortRequested: boolean;
  abortController: AbortController;
  settledPromise: Promise<WorkspaceRunResult>;
  abortExecPromise?: Promise<AbortExecResult | undefined>;
  executionAbortConfirmed?: boolean;
  abortExecStatus?: AbortExecResult["status"];
  activeCancelPromise?: Promise<WorkspaceOperationCancellation[]>;
};
type ScratchRow = { record_json: string; signature: string; updated_at: number; expires_at: number };
type ScratchSyncPlan = { kind: "noop" } | { kind: "delete"; oldRecordJson: string } | { kind: "touch"; expiresAt: number } | { kind: "replace"; record: DirectoryBackupRecord; signature: string; updatedAt: number; expiresAt: number; oldRecordJson?: string };

const isScratchPath = (p: string) => p === SCRATCH_ROOT || p.startsWith(SCRATCH_ROOT + "/");
const isUnderRoot = (p: string, root: string) => p === root || p.startsWith(root + "/");

export function sandboxIssueDiagDetail(error: unknown): Record<string, DiagDetailValue> {
  const raw = error && typeof error === "object" && "issues" in error ? error.issues : undefined;
  let issues: unknown = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : extractLayerfsCliFailure(error);
  if ((!issues || typeof issues !== "object" || Array.isArray(issues)) && error instanceof Error && sandboxFailure(error) !== "sandbox_error") {
    const idx = error.message.indexOf(":");
    const body = idx > 0 ? error.message.slice(idx + 1).trim() : "";
    if (body.startsWith("{")) {
      try { issues = JSON.parse(body); } catch {}
    }
  }
  if (!issues || typeof issues !== "object" || Array.isArray(issues)) return {};
  const fields = issues as Record<string, unknown>;
  const detail: Record<string, DiagDetailValue> = {};
  for (const key of ["command", "errorClass", "cliCode", "cliDetailCode", "cliPhase", "detail"]) {
    const value = fields[key];
    if (typeof value === "string") detail[key] = safeClip(value, key === "detail" ? 900 : 64).text;
  }
  const { exitCode, stillMounted } = fields;
  if (typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255) detail.exitCode = exitCode;
  if (typeof stillMounted === "boolean") detail.stillMounted = stillMounted;
  return detail;
}

export type RuntimeResetOptions = {
  defaultAlreadyUnmounted?: boolean;
  subMountsAlreadyUnmounted?: boolean;
  subMountActivitySeq?: number;
  recoveredSubMounts?: boolean;
  forceDestroy?: boolean;
  retainedSubMount?: string;
  duringSetup?: boolean;
  discardSubMounts?: boolean;
};

function isRetainedTeardown(error: unknown, stage: "Detach" | "Close"): boolean {
  const issues = extractLayerfsCliFailure(error);
  return issues?.cliCode === "Failed"
    && (!issues.command || issues.command === "workspace unmount")
    && !issues.signal && !issues.conflict && !issues.holders?.length
    && (stage !== "Close" || issues.stillMounted === false)
    && (!issues.cliDetailCode || issues.cliDetailCode === stage)
    && ["cli_internal", "cli_other", "fuse_error", "nonzero_exit"].includes(issues.errorClass)
    && /^teardown custody retained at (Detach|Close); do not resend(?:; .*LAYERFS_FUSERMOUNT_UNMOUNT\b.*)?$/.exec(issues.detail ?? "")?.[1] === stage
    && !/busy|inuse|mountsactive|dirty|conflict|time(?:d? out|out)|aborted|still holds the mount/i.test(issues.detail ?? "");
}

export function isRetainedDetach(error: unknown): boolean {
  return isRetainedTeardown(error, "Detach");
}

export function isRetainedClose(error: unknown): boolean {
  return isRetainedTeardown(error, "Close");
}

export function isRetainedCommit(error: unknown): boolean {
  const issues = extractLayerfsCliFailure(error);
  return issues?.cliCode === "Unknown"
    && issues.cliPhase === "admission"
    && (!issues.command || issues.command === "workspace unmount")
    && !issues.signal && !issues.conflict && !issues.holders?.length
    && ["cli_internal", "cli_other", "fuse_error", "nonzero_exit"].includes(issues.errorClass)
    && (issues.detail?.includes("original Commit custody retained") ?? false)
    && !/busy|inuse|mountsactive|dirty|conflict|time(?:d? out|out)|aborted|still holds the mount/i.test(issues.detail ?? "");
}

export class WorkspaceManager {
  private queue: Promise<unknown> = Promise.resolve();
  private serialPending = 0;
  private hydrated = false;
  private cleanContainerOnly = false;
  private mountedCredsExpiresAt: number | null = null;
  private prewarmInFlight: Promise<WorkspacePrewarmOutcome> | null = null;
  private tablesReady = false;
  private timingState?: LayerfsTimingState;
  private lastTimingOverheadMs = 0;
  private readonly timingTracker = new WorkspaceTimingTracker();
  private readonly pendingOps = new Set<PendingOp>();
  private activeOp: ActiveOp | null = null;
  constructor(private readonly deps: {
    workspace: string; bucket: R2Bucket; storage: WorkspaceStorage; runtime: SandboxClient;
    opNamespace?: string;
    rootPath?(): string;
    readOnly?(): boolean;
    timingTableEnabled?: boolean;
    storageMode?(): WorkspaceStorageKind;
    timingEnabled?(): boolean;
    inlineCommitEnabled?(): boolean | Promise<boolean>;
    onColdStart?(sample: ColdStart): void;
    onWarmSample?(sample: WarmOperationSample): void;
    queueWarnMs?: number;
    layerfsConfig?(options?: { ttlMs?: number; existingOnly?: boolean }): Promise<LayerfsMountConfig & { expiresAt?: number }>;
    layerfsInitialized?(): boolean | Promise<boolean>;
    onStoreConnected?(expiresAt: number, info: { freshDaemon: boolean }): number | null | void;
    daemonCredsExpiringSoon?(now: number): boolean;
    onLayerfsInitialized?(): void | Promise<void>;
    warmContainerOnly?(): Promise<void>;
    purgeLayerfs?(): Promise<void>;
    gcLayerfs?(options: { dryRun: boolean; graceMs: number }): Promise<{ scanned: number; candidates: number; deleted: number }>;
    layerfsQuotaSummary?(): Promise<{ metrics: { putRejectedQuota: number } } | null>;
    canRecoverDetach?(): boolean;
    beforeDestroy?(options?: { discardSubMounts?: boolean }): Promise<RuntimeResetOptions | void>;
    resetRuntime(options?: RuntimeResetOptions): Promise<unknown>; runtimeReady(): boolean; runtimeRunning?(): boolean;
    exportOutput?(relativePath: string, bytes: Uint8Array): Promise<ExportedOutput>; discardOutput?(ref: string): Promise<void>;
    onScratchChanged?(): Promise<void>; onDiag?(input: { level?: "warn" | "error"; event: string; stage?: string; error?: unknown; code?: string; detail?: Record<string, string | number | boolean | null> }): void;
    onTelemetryEvent?(kind: "scratch_restore_failed" | "out_export_failed"): void;
    runtimeHooks?: WorkspaceRuntimeHooks;
    onRunTiming?(timing: WorkspaceRunTiming): void;
  }) {}

  private mountKey(): string { return this.deps.opNamespace || "default"; }
  private epochKey(): string { return this.deps.opNamespace ? `${EPOCH}:${this.deps.opNamespace}` : EPOCH; }
  private quotaRejectedKey(): string { return this.deps.opNamespace ? `${QUOTA_REJECTED_KEY}:${this.deps.opNamespace}` : QUOTA_REJECTED_KEY; }
  private opKey(operationId: string): string {
    return `workspace:op:${sha256Hex(this.deps.opNamespace ? `${this.deps.opNamespace}:${operationId}` : operationId)}`;
  }
  private mode(): WorkspaceStorageKind { return this.deps.storageMode ? this.deps.storageMode() : "scratch"; }
  private rootPath(): string { return this.deps.rootPath ? this.deps.rootPath() : workspaceRootFor(this.mode()); }
  private resolvePath(raw: string): string { const root = this.rootPath(); return sandboxPath(raw, root, [root, OUT_ROOT]); }

  private diag(input: { level?: "warn" | "error"; event: string; stage?: string; error?: unknown; code?: string; detail?: Record<string, string | number | boolean | null> }) {
    if (this.deps.onDiag) { this.deps.onDiag(input); return; }
    const payload = { event: input.event, ...(input.stage ? { stage: input.stage } : {}), ...(input.code ? { code: input.code } : {}), ...(input.error !== undefined ? classifyError(input.error) : {}), ...(input.detail ?? {}) };
    if (input.level === "error") console.error(payload); else console.warn(payload);
  }
  private diagUnexpected(stage: "setup" | "read" | "execute" | "persist", op: WorkspaceOperation["kind"] | "readBlob", error: unknown, reportedCode?: SandboxFailure) {
    const effective = reportedCode ?? sandboxFailure(error);
    if (!isLoggableSandboxFailure(effective, error)) return;
    // Prefer classified platform/SQLite code (e.g. sqlite_constraint, r2_error) so "sandbox_error" / "persistence_failed" never shadows the real cause.
    const code = classifyError(error).code ?? effective;
    const setup = effective === "workspace_setup_failed" ? extractWorkspaceSetupFailure(error) : undefined;
    const commit = effective === "persistence_failed" || effective === "workspace_quota" || effective === "operation_unknown" ? extractCommitFailure(error) : undefined;
    this.diag({
      level: effective === "workspace_quota" ? "warn" : "error", event: "workspace_op_failed", stage, error, code,
      detail: { op, sandboxCode: effective, ...(setup ? workspaceSetupDiagDetail(setup) : {}), ...(commit ? commitFailureDiagDetail(commit) : {}) },
    });
  }
  private async normalizeLayerfsCommitError(
    commitError: unknown,
    commitStartedAt: number,
  ): Promise<{ code: "workspace_quota" | "persistence_failed" | "operation_unknown"; error: Error; commitFailure?: CommitFailure }> {
    const rawCode = sandboxFailure(commitError);
    const parsed = extractCommitFailure(commitError);
    const elapsedMs = Math.min(3_600_000, Math.max(0, Date.now() - commitStartedAt));
    let quotaRejectedDelta = 0;
    if (this.deps.layerfsQuotaSummary) {
      const summary = await this.deps.layerfsQuotaSummary().catch(() => null);
      if (summary) {
        const after = summary.metrics.putRejectedQuota;
        const prev = await this.deps.storage.get<number>(this.quotaRejectedKey()) ?? 0;
        const baseline = after < prev ? 0 : prev;
        quotaRejectedDelta = Math.max(0, after - baseline);
        await this.deps.storage.put(this.quotaRejectedKey(), after).catch(() => {});
      }
    }
    if (quotaRejectedDelta > 0 || rawCode === "workspace_quota") {
      const base = parsed ?? { stage: "persist_store" as const, errorClass: "quota_exceeded" as const, ms: elapsedMs };
      const enriched: CommitFailure = {
        ...base,
        errorClass: base.errorClass === "no_space" || base.errorClass === "payload_too_large" ? base.errorClass : "quota_exceeded",
        ...(quotaRejectedDelta > 0 ? { quotaRejected: quotaRejectedDelta } : {}),
      };
      return { code: "workspace_quota", error: new SandboxError("workspace_quota", enriched), commitFailure: enriched };
    }
    if (rawCode === "operation_unknown" || rawCode === "sandbox_unavailable") {
      const commitFailure: CommitFailure = parsed ?? { stage: "persist_unknown", errorClass: "container_unavailable", ms: elapsedMs };
      return { code: "operation_unknown", error: new SandboxError("operation_unknown", commitFailure), commitFailure };
    }
    if (parsed) {
      return { code: "persistence_failed", error: new SandboxError("persistence_failed", parsed), commitFailure: parsed };
    }
    return { code: "persistence_failed", error: commitError instanceof Error ? commitError : new Error("persistence_failed") };
  }
  private serialQueued<T>(work: (meta: WorkspaceQueueMeta) => Promise<T>): Promise<T> {
    const enqueuedAt = Date.now();
    const queuedAhead = this.serialPending;
    this.serialPending += 1;
    const runSlot = async () => {
      const dequeuedAt = Date.now();
      const queueMs = workspaceQueueWaitMs(queuedAhead, dequeuedAt - enqueuedAt);
      try {
        return await work({ enqueuedAt, dequeuedAt, queueMs, queuedAhead });
      } finally {
        this.serialPending = Math.max(0, this.serialPending - 1);
      }
    };
    const p = this.queue.then(runSlot, runSlot);
    this.queue = p.catch(() => undefined);
    return p;
  }
  serial<T>(work: (meta: WorkspaceQueueMeta) => Promise<T>): Promise<T> { return this.serialQueued(work); }
  timingSummary(): WorkspaceTimingSummary { return this.timingTracker.summary(); }
  private warnQueueWait(op: WorkspaceOperation["kind"] | "readBlob" | "readSkillDir", mode: WorkspaceStorageKind, detail: { queuedAhead: number; queueMs: number; setupMs?: number; executeMs?: number; commitMs?: number; totalMs?: number }) {
    const warnMs = this.deps.queueWarnMs ?? DEFAULT_QUEUE_WARN_MS;
    if (detail.queueMs < warnMs) return;
    this.diag({
      level: "warn",
      event: "workspace_queue_wait",
      code: "queue_wait",
      detail: { op, mode, ...detail },
    });
  }
  private recordRunTiming(timing: WorkspaceRunTiming) {
    this.timingTracker.record(timing);
    this.warnQueueWait(timing.op, timing.mode, {
      queuedAhead: timing.queuedAhead,
      queueMs: timing.queueMs,
      setupMs: timing.setupMs,
      executeMs: timing.executeMs,
      commitMs: timing.commitMs,
      totalMs: timing.totalMs,
    });
    try { this.deps.onRunTiming?.(timing); } catch {}
  }
  private ensureTables() {
    if (this.tablesReady) return;
    this.deps.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS workspace_ops (op_key TEXT PRIMARY KEY, op_id TEXT, fingerprint TEXT NOT NULL, state TEXT NOT NULL, revision TEXT NOT NULL DEFAULT '0', result_json TEXT, error TEXT, issues_json TEXT, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS workspace_ops_state_idx ON workspace_ops(state, updated_at);
      CREATE TABLE IF NOT EXISTS workspace_cancelled_ops (match_key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('exact', 'prefix')), pattern TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_scratch (id INTEGER PRIMARY KEY CHECK(id = 1), record_json TEXT NOT NULL, signature TEXT NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_layerfs_timing (id INTEGER PRIMARY KEY CHECK(id = 1), state_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `);
    const cols = this.deps.storage.sql.exec<{ name: string }>("PRAGMA table_info(workspace_ops)").toArray();
    if (!cols.some(c => c.name === "op_id")) this.deps.storage.sql.exec("ALTER TABLE workspace_ops ADD COLUMN op_id TEXT");
    if (!cols.some(c => c.name === "mount_key")) this.deps.storage.sql.exec("ALTER TABLE workspace_ops ADD COLUMN mount_key TEXT");
    this.deps.storage.sql.exec("CREATE INDEX IF NOT EXISTS workspace_ops_op_id_idx ON workspace_ops(op_id)");
    this.tablesReady = true;
  }
  private loadTimingState(): LayerfsTimingState {
    if (this.timingState) return this.timingState;
    if (this.deps.timingTableEnabled === false) {
      this.timingState = parseLayerfsTimingState(undefined);
      return this.timingState;
    }
    this.ensureTables();
    const row = this.deps.storage.sql.exec<{ state_json: string }>("SELECT state_json FROM workspace_layerfs_timing WHERE id=1").toArray()[0];
    this.timingState = parseLayerfsTimingState(row?.state_json);
    return this.timingState;
  }
  private saveTimingState(state: LayerfsTimingState, now = Date.now()) {
    this.timingState = state;
    if (this.deps.timingTableEnabled === false) return;
    this.ensureTables();
    this.deps.storage.sql.exec(
      "INSERT INTO workspace_layerfs_timing(id, state_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at",
      JSON.stringify(state), now,
    );
  }
  private clearTimingState() {
    this.timingState = undefined;
    this.lastTimingOverheadMs = 0;
    if (this.deps.timingTableEnabled === false) return;
    this.ensureTables();
    this.deps.storage.sql.exec("DELETE FROM workspace_layerfs_timing WHERE id=1");
  }
  workspaceTiming(): { lastColdStart?: ColdStart; lastColdStartFailure?: ColdStart; warm?: LayerfsWarmSummary } {
    const state = this.loadTimingState();
    const warm = summarizeWarmTiming(state);
    return {
      ...(state.lastColdStart ? { lastColdStart: state.lastColdStart } : {}),
      ...(state.lastColdStartFailure ? { lastColdStartFailure: state.lastColdStartFailure } : {}),
      ...(warm ? { warm } : {}),
    };
  }
  layerfsTiming(): { lastColdStart?: ColdStart; lastColdStartFailure?: ColdStart; warm?: LayerfsWarmSummary } {
    return this.mode() === "layerfs" ? this.workspaceTiming() : {};
  }
  latestResources(): SandboxResourceSnapshot | undefined {
    return this.loadTimingState().lastResources;
  }
  private parseAbortedMeta(raw: string | null): { stage: "queued" | "setup" | "executing"; confirmation: CancelConfirmation; mayHaveSideEffects: boolean } {
    if (!raw) return { stage: "executing", confirmation: "confirmed", mayHaveSideEffects: false };
    try {
      const p = JSON.parse(raw) as { stage?: unknown; confirmation?: unknown; mayHaveSideEffects?: unknown };
      const stage = p.stage === "queued" || p.stage === "setup" || p.stage === "executing" ? p.stage : "executing";
      const confirmation: CancelConfirmation = p.confirmation === "unknown" ? "unknown" : "confirmed";
      const mayHaveSideEffects = typeof p.mayHaveSideEffects === "boolean" ? p.mayHaveSideEffects : confirmation === "unknown";
      return { stage, confirmation, mayHaveSideEffects };
    } catch {
      return { stage: "executing", confirmation: "unknown", mayHaveSideEffects: true };
    }
  }
  private loadOp(opKey: string): OperationRecord | undefined {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<OpRow>("SELECT op_key, op_id, fingerprint, state, result_json, error, issues_json, updated_at FROM workspace_ops WHERE op_key = ?", opKey).toArray()[0];
    if (!row) return undefined;
    if (row.state === "committed" && row.result_json) return { fingerprint: row.fingerprint, state: "committed", result: JSON.parse(row.result_json) as OperationResultRef };
    if (row.state === "aborted") return { fingerprint: row.fingerprint, state: "aborted", ...this.parseAbortedMeta(row.result_json) };
    if (row.state === "failed") return { fingerprint: row.fingerprint, state: "failed", error: row.error ?? "sandbox_error", ...(row.issues_json ? { issues: JSON.parse(row.issues_json) as unknown } : {}) };
    if (row.state === "expired") return { fingerprint: row.fingerprint, state: "expired" };
    return { fingerprint: row.fingerprint, state: row.state === "unknown" ? "unknown" : "executing", ...(row.state === "unknown" && row.issues_json ? { issues: JSON.parse(row.issues_json) as unknown } : {}) };
  }
  private saveOp(opKey: string, record: OperationRecord, now = Date.now(), opId?: string) {
    this.ensureTables();
    const issuesJson = (record.state === "failed" || record.state === "unknown") && record.issues !== undefined ? JSON.stringify(record.issues) : null;
    const resultJson = record.state === "committed"
      ? JSON.stringify(record.result)
      : record.state === "aborted"
        ? JSON.stringify({ stage: record.stage, confirmation: record.confirmation, mayHaveSideEffects: record.mayHaveSideEffects })
        : null;
    this.deps.storage.sql.exec(
      `INSERT INTO workspace_ops(op_key, op_id, mount_key, fingerprint, state, revision, result_json, error, issues_json, updated_at) VALUES (?, ?, ?, ?, ?, '0', ?, ?, ?, ?)
       ON CONFLICT(op_key) DO UPDATE SET op_id=COALESCE(excluded.op_id, workspace_ops.op_id), mount_key=COALESCE(excluded.mount_key, workspace_ops.mount_key), fingerprint=excluded.fingerprint, state=excluded.state, revision=excluded.revision, result_json=excluded.result_json, error=excluded.error, issues_json=excluded.issues_json, updated_at=excluded.updated_at`,
      opKey, opId ?? null, this.mountKey(), record.fingerprint, record.state, resultJson,
      record.state === "failed" ? record.error : null, issuesJson, now,
    );
  }
  private isCancelledOp(operationId: string): boolean {
    this.ensureTables();
    return Boolean(this.deps.storage.sql.exec(
      "SELECT 1 FROM workspace_cancelled_ops WHERE (kind='exact' AND pattern=?) OR (kind='prefix' AND length(pattern)>0 AND substr(?, 1, length(pattern))=pattern) LIMIT 1",
      operationId, operationId,
    ).toArray()[0]);
  }
  private async expireOldOps(now = Date.now()) {
    this.ensureTables();
    const stale = this.deps.storage.sql.exec<{ op_key: string; result_json: string }>("SELECT op_key, result_json FROM workspace_ops WHERE state='committed' AND result_json IS NOT NULL ORDER BY rowid DESC LIMIT -1 OFFSET ?", OP_RESULT_RETENTION).toArray();
    const r2Keys: string[] = [];
    for (const row of stale) {
      this.deps.storage.sql.exec("UPDATE workspace_ops SET state='expired', result_json=NULL WHERE op_key=?", row.op_key);
      try { const p = JSON.parse(row.result_json) as OperationResultRef; if (p.kind === "r2") r2Keys.push(p.key); } catch {}
    }
    if (r2Keys.length) await this.deps.bucket.delete(r2Keys).catch(error => this.diag({ level: "error", event: "workspace_result_cleanup_failed", error, detail: { count: r2Keys.length } }));
    this.deps.storage.sql.exec("DELETE FROM workspace_ops WHERE state IN ('expired', 'failed', 'aborted') AND updated_at < ?", now - OP_HISTORY_RETENTION_MS);
    this.deps.storage.sql.exec("DELETE FROM workspace_ops WHERE state IN ('expired', 'failed', 'aborted') AND op_key IN (SELECT op_key FROM workspace_ops ORDER BY rowid DESC LIMIT -1 OFFSET ?)", OP_HISTORY_MAX_ROWS);
    this.deps.storage.sql.exec("DELETE FROM workspace_cancelled_ops WHERE created_at < ?", now - OP_HISTORY_RETENTION_MS);
  }
  private async resultsPrefix() { return `${await scopePrefix(this.deps.workspace)}/sandbox/results`; }
  private async scratchPrefix() { return `${await scopePrefix(this.deps.workspace)}/scratch`; }
  private parseScratchRecord(json: string): DirectoryBackupRecord | undefined { try { return JSON.parse(json) as DirectoryBackupRecord; } catch { return undefined; } }
  private async deleteScratchObjectById(id: string, strict = false) {
    try { await this.deps.bucket.delete(`${await this.scratchPrefix()}/${id}.tar.zst`); }
    catch (error) { if (strict) throw error; this.diag({ level: "warn", event: "workspace_scratch_cleanup_failed", error }); }
  }
  private async deleteScratchObject(json: string, strict = false) { const p = this.parseScratchRecord(json); if (p?.id) await this.deleteScratchObjectById(p.id, strict); }
  private async notifyScratchChanged() { try { await this.deps.onScratchChanged?.(); } catch (error) { this.diag({ level: "warn", event: "workspace_scratch_alarm_failed", error }); } }

  nextScratchExpiry(): number | null { if (this.mode() === "layerfs") return null; this.ensureTables(); return this.deps.storage.sql.exec<{ expires_at: number }>("SELECT expires_at FROM workspace_scratch WHERE id=1").toArray()[0]?.expires_at ?? null; }
  scratchStatus(): ScratchStatus {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, signature, updated_at, expires_at FROM workspace_scratch WHERE id=1").toArray()[0];
    return row ? { hasBackup: true, sizeBytes: this.parseScratchRecord(row.record_json)?.size ?? 0, updatedAt: row.updated_at, expiresAt: row.expires_at } : { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null };
  }
  private async restoreScratchOnBoot() {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, signature, updated_at, expires_at FROM workspace_scratch WHERE id=1").toArray()[0];
    if (!row) return;
    if (Date.now() >= row.expires_at) { await this.deleteScratchObject(row.record_json); this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id=1"); await this.notifyScratchChanged(); return; }
    if (!this.deps.runtime.restoreScratch) return;
    try { await this.deps.runtime.restoreScratch(JSON.parse(row.record_json) as DirectoryBackupRecord); }
    catch (error) {
      this.diag({ level: "warn", event: "workspace_scratch_restore_failed", error });
      this.deps.onTelemetryEvent?.("scratch_restore_failed");
      this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id=1");
      await this.notifyScratchChanged();
    }
  }
  private async prepareScratchSync(inlineFp?: ScratchStamp): Promise<ScratchSyncPlan> {
    if (!this.deps.runtime.backupScratch) return { kind: "noop" };
    const fp = inlineFp ?? (this.deps.runtime.scratchFingerprint ? await this.deps.runtime.scratchFingerprint() : undefined);
    if (!fp) return { kind: "noop" };
    if (fp.overLimit || (fp.totalBytes ?? 0) > SCRATCH_MAX_BYTES || (fp.fileCount ?? 0) > SCRATCH_MAX_FILES) {
      throw new SandboxError("workspace_quota", [{ path: SCRATCH_ROOT, code: "scratch_too_large", bytes: fp.totalBytes ?? 0, limit: SCRATCH_MAX_BYTES, files: fp.fileCount ?? 0, fileLimit: SCRATCH_MAX_FILES }]);
    }
    this.ensureTables();
    const existing = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, signature, updated_at, expires_at FROM workspace_scratch WHERE id=1").toArray()[0];
    if (fp.empty) return existing ? { kind: "delete", oldRecordJson: existing.record_json } : { kind: "noop" };
    const now = Date.now();
    if (existing && existing.signature === fp.signature) return { kind: "touch", expiresAt: now + SCRATCH_TTL_MS };
    return { kind: "replace", record: await this.deps.runtime.backupScratch(), signature: fp.signature, updatedAt: now, expiresAt: now + SCRATCH_TTL_MS, ...(existing ? { oldRecordJson: existing.record_json } : {}) };
  }
  private applyScratchPlan(plan: ScratchSyncPlan) {
    if (plan.kind === "noop") return;
    this.ensureTables();
    if (plan.kind === "delete") this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id=1");
    else if (plan.kind === "touch") this.deps.storage.sql.exec("UPDATE workspace_scratch SET expires_at=? WHERE id=1", plan.expiresAt);
    else this.deps.storage.sql.exec("INSERT INTO workspace_scratch(id, record_json, signature, updated_at, expires_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET record_json=excluded.record_json, signature=excluded.signature, updated_at=excluded.updated_at, expires_at=excluded.expires_at", JSON.stringify(plan.record), plan.signature, plan.updatedAt, plan.expiresAt);
  }
  private credsExpiringSoon(now = Date.now()): boolean {
    if (this.mode() !== "layerfs") return false;
    if (this.deps.daemonCredsExpiringSoon?.(now)) return true;
    return this.mountedCredsExpiresAt !== null && now >= this.mountedCredsExpiresAt - 60_000;
  }
  isPrewarmInFlight(): boolean {
    return this.prewarmInFlight !== null;
  }
  isHydratedReady(): boolean {
    return this.hydrated && this.deps.runtimeReady() && !this.credsExpiringSoon();
  }
  isPrewarmReady(): boolean {
    return this.isHydratedReady() || (this.cleanContainerOnly && this.deps.runtimeReady());
  }
  hasPriorCommittedOps(): boolean {
    this.ensureTables();
    return Boolean(this.deps.storage.sql.exec("SELECT 1 FROM workspace_ops WHERE state='committed' LIMIT 1").toArray()[0]);
  }
  hasUnknownOp(): boolean {
    this.ensureTables();
    return Boolean(this.deps.storage.sql.exec("SELECT 1 FROM workspace_ops WHERE state='unknown' LIMIT 1").toArray()[0]);
  }
  mountedCredsExpiry(): number | null {
    return this.mountedCredsExpiresAt;
  }
  clearHydrated(): void {
    this.clearRuntimeState();
  }
  markHydrated(expiresAt?: number | null): void {
    this.hydrated = true;
    this.cleanContainerOnly = false;
    if (expiresAt !== undefined) this.mountedCredsExpiresAt = expiresAt;
  }
  serialReady<T>(work: (meta: WorkspaceQueueMeta) => Promise<T>): Promise<T> {
    return this.serial(async meta => {
      await this.ensureRuntime();
      return work(meta);
    });
  }
  private async runUnmountStrict(discard?: boolean, timeoutMs?: number, forDestroy = false): Promise<{ unmounted: boolean; forceDestroy?: boolean }> {
    try {
      const running = this.deps.runtimeReady() || this.deps.runtimeRunning?.() === true;
      if (this.mode() !== "layerfs" || !running) {
        this.clearRuntimeState();
        return { unmounted: false };
      }
      if (!this.deps.runtime.layerfsUnmount) throw new SandboxError("persistence_failed", { command: "workspace unmount", errorClass: "cli_unavailable" });
      const controller = timeoutMs !== undefined && timeoutMs > 0 ? new AbortController() : undefined;
      const invoke = this.deps.runtime.layerfsUnmount({ discard, ...(timeoutMs ? { timeoutMs, ...(controller ? { signal: controller.signal } : {}) } : {}) });
      const res = timeoutMs !== undefined && timeoutMs > 0
        ? await (async () => {
            let timerId: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                invoke,
                new Promise<never>((_, reject) => {
                  timerId = setTimeout(() => {
                    const err = new SandboxError("persistence_failed", {
                      command: "workspace unmount",
                      errorClass: "timeout",
                      stillMounted: true,
                      detail: `layerfs unmount timed out after ${timeoutMs}ms`,
                    });
                    controller?.abort(err);
                    reject(err);
                  }, timeoutMs);
                }),
              ]);
            } finally {
              if (timerId !== undefined) clearTimeout(timerId);
            }
          })()
        : await invoke;
      if (!res) throw new SandboxError("persistence_failed", { command: "workspace unmount", errorClass: "invalid_json", detail: "missing unmount result" });
      if (res.unmounted !== true || res.stillMounted) {
        const conflictOrBusy = Boolean(
          res.stillMounted
          || res.cliCode === "Busy"
          || res.cliCode === "InUse"
          || res.cliCode === "MountsActive"
          || res.cliCode === "Dirty"
          || res.cliCode === "Conflict"
          || res.errorClass === "cli_busy"
          || res.errorClass === "cli_conflict",
        );
        throw new SandboxError(conflictOrBusy ? "workspace_conflict" : "persistence_failed", {
          command: "workspace unmount",
          errorClass: res.errorClass ?? (res.stillMounted ? "fuse_error" : "cli_other"),
          ...(res.cliCode ? { cliCode: res.cliCode } : {}),
          ...(res.cliDetailCode ? { cliDetailCode: res.cliDetailCode } : {}),
          ...(res.cliPhase ? { cliPhase: res.cliPhase } : {}),
          ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
          ...(res.stillMounted !== undefined ? { stillMounted: res.stillMounted } : {}),
          ...(res.detail ? { detail: res.detail } : {}),
        });
      }
    } catch (error) {
      const detail = { command: "workspace unmount", ...sandboxIssueDiagDetail(error) };
      const canRecover = forDestroy && !this.activeOp && (this.deps.canRecoverDetach?.() ?? true);
      if (canRecover && discard === true && isRetainedCommit(error)) {
        this.clearRuntimeState();
        this.diag({ level: "warn", event: "workspace_commit_custody_recovered", stage: "unmount", code: "commit_retained", detail: { ...detail, discard: true } });
        return { unmounted: false, forceDestroy: true };
      }
      if (canRecover && discard === true && isRetainedClose(error)) {
        this.clearRuntimeState();
        this.diag({ level: "warn", event: "workspace_close_custody_recovered", stage: "unmount", code: "close_retained", detail: { ...detail, discard: true } });
        return { unmounted: false, forceDestroy: true };
      }
      if (canRecover && isRetainedDetach(error)) {
        this.clearRuntimeState();
        this.diag({ level: "warn", event: "workspace_detach_custody_recovered", stage: "unmount", code: "detach_retained", detail });
        return { unmounted: false, forceDestroy: true };
      }
      this.diag({ level: "error", event: "workspace_unmount_failed", stage: "unmount", code: sandboxFailure(error), error, detail });
      throw error;
    }
    this.clearRuntimeState();
    return { unmounted: true };
  }
  private async prepareDestroy(discard: boolean, timeoutMs: number, discardSubMounts?: boolean): Promise<RuntimeResetOptions> {
    const pre = await this.deps.beforeDestroy?.({ discardSubMounts });
    const result = await this.runUnmountStrict(discard, timeoutMs, true);
    const base = pre ? { ...pre } : {};
    if (result.forceDestroy) return { ...base, forceDestroy: true };
    return result.unmounted ? { ...base, defaultAlreadyUnmounted: true } : base;
  }
  unmountForDestroy(discard: boolean): Promise<RuntimeResetOptions> {
    return this.serial(() => this.prepareDestroy(discard, 18_000));
  }
  unmountOnly(discard = false): Promise<{ unmounted: boolean }> {
    return this.serial(() => this.runUnmountStrict(discard));
  }
  private clearRuntimeState() {
    this.hydrated = false;
    this.cleanContainerOnly = false;
    this.mountedCredsExpiresAt = null;
  }
  private async ensureRuntime(timer?: LayerfsOpTimer, mount?: WorkspaceMountTiming): Promise<{ coldBoot: boolean; containerOnlyReused: boolean }> {
    if (this.hydrated && this.deps.runtimeReady() && !this.credsExpiringSoon()) {
      return { coldBoot: false, containerOnlyReused: false };
    }
    const reuseCleanContainer = !this.hydrated && this.cleanContainerOnly && this.deps.runtimeReady();
    this.clearRuntimeState();
    if (!reuseCleanContainer) {
      const reset = () => this.deps.resetRuntime({ duringSetup: true });
      if (timer) await timer.measure("reset", reset);
      else await reset();
    }
    try {
      if (this.mode() === "layerfs") {
        if (!this.deps.layerfsConfig || !this.deps.runtime.layerfsMount) throw new Error("layerfs_unconfigured");
        const freshDaemon = reuseCleanContainer || !this.deps.runtimeRunning?.();
        const { expiresAt, ...mountConfig } = timer
          ? await timer.measure("credentials", () => this.deps.layerfsConfig!())
          : await this.deps.layerfsConfig();
        const runMount = () => this.deps.runtime.layerfsMount!(timer ? { ...mountConfig, timing: true } : mountConfig, {
          onMountLockTiming: lock => {
            if (timer) timer.mountLock = lock;
            if (mount) Object.assign(mount, lock);
          },
        });
        const result = timer ? await timer.measure("mount", runMount) : await runMount();
        if (timer && result.timing) {
          timer.helper = result.timing;
          if (mount) {
            mount.helperMs = result.timing.ms;
            mount.steps = result.timing.steps;
          }
        }
        const mountedExpiry = typeof expiresAt === "number" ? expiresAt : null;
        if (mountedExpiry !== null) {
          const resolved = this.deps.onStoreConnected?.(mountedExpiry, { freshDaemon });
          this.mountedCredsExpiresAt = resolved === undefined ? mountedExpiry : resolved;
        } else {
          this.mountedCredsExpiresAt = null;
        }
        await this.deps.onLayerfsInitialized?.();
      } else if (timer) {
        await timer.measure("mount", () => this.restoreScratchOnBoot());
      } else {
        await this.restoreScratchOnBoot();
      }
    } catch (error) {
      if (timer?.failedAt === "mount") {
        const failure = extractWorkspaceSetupFailure(error);
        if (failure) timer.setupFailure = failure;
      }
      if (this.mode() === "layerfs") await this.deps.resetRuntime().catch(() => {});
      throw error;
    }
    this.hydrated = true;
    return { coldBoot: !reuseCleanContainer, containerOnlyReused: reuseCleanContainer };
  }
  prewarm(opts: {
    credentialTtlMs: number;
    signal?: AbortSignal;
    isCancelled?: () => boolean;
    hooks?: {
      onStart?: () => Promise<void> | void;
      onFinish?: (outcome: WorkspacePrewarmOutcome) => Promise<void> | void;
    };
  }): Promise<WorkspacePrewarmOutcome> {
    if (this.prewarmInFlight) {
      return this.prewarmInFlight.then(() => ({ status: "coalesced" as const }), () => ({ status: "coalesced" as const }));
    }
    const cancelled = () => Boolean(opts.isCancelled?.() || opts.signal?.aborted);
    const finishOutcome = async (outcome: WorkspacePrewarmOutcome): Promise<WorkspacePrewarmOutcome> => {
      await opts.hooks?.onFinish?.(outcome);
      return outcome;
    };
    const run = this.serial(async (): Promise<WorkspacePrewarmOutcome> => {
      if (cancelled()) return { status: "cancelled" };
      if (this.isPrewarmReady()) return { status: "already_warm" };
      let started = false;
      try {
        if (this.mode() === "layerfs") {
          const initialized = (await this.deps.layerfsInitialized?.()) ?? this.hasPriorCommittedOps();
          if (!initialized) {
            if (!this.deps.warmContainerOnly) return { status: "skipped_uninitialized" };
            this.clearRuntimeState();
            await this.deps.resetRuntime();
            if (cancelled()) return { status: "cancelled" };
            await opts.hooks?.onStart?.();
            started = true;
            await this.deps.warmContainerOnly();
            if (cancelled()) {
              await finishOutcome({ status: "cancelled" });
              await this.deps.resetRuntime().catch(() => {});
              return { status: "cancelled" };
            }
            this.cleanContainerOnly = true;
            return await finishOutcome({ status: "warmed", mode: "container_only" });
          }
          if (!this.deps.layerfsConfig || !this.deps.runtime.layerfsMount) throw new Error("layerfs_unconfigured");
          this.clearRuntimeState();
          await this.deps.resetRuntime();
          if (cancelled()) return { status: "cancelled" };
          await opts.hooks?.onStart?.();
          started = true;
          const { expiresAt, ...mountConfig } = await this.deps.layerfsConfig({ ttlMs: opts.credentialTtlMs, existingOnly: true });
          if (cancelled()) {
            await finishOutcome({ status: "cancelled" });
            await this.deps.resetRuntime().catch(() => {});
            return { status: "cancelled" };
          }
          await this.deps.runtime.layerfsMount({ ...mountConfig, existingOnly: true }, { signal: opts.signal });
          if (cancelled()) {
            await finishOutcome({ status: "cancelled" });
            if (this.deps.runtimeReady()) await this.deps.runtime.layerfsUnmount?.().catch(() => {});
            await this.deps.resetRuntime().catch(() => {});
            return { status: "cancelled" };
          }
          const resolvedExpiry = typeof expiresAt === "number" ? this.deps.onStoreConnected?.(expiresAt, { freshDaemon: true }) : undefined;
          this.markHydrated(resolvedExpiry === undefined ? (expiresAt ?? null) : resolvedExpiry);
          return await finishOutcome({ status: "warmed", mode: "mounted", ...(this.mountedCredsExpiresAt !== null ? { expiresAt: this.mountedCredsExpiresAt } : {}) });
        }
        this.clearRuntimeState();
        await this.deps.resetRuntime();
        if (cancelled()) return { status: "cancelled" };
        await opts.hooks?.onStart?.();
        started = true;
        this.ensureTables();
        const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, signature, updated_at, expires_at FROM workspace_scratch WHERE id=1").toArray()[0];
        if (row && Date.now() < row.expires_at && this.deps.runtime.restoreScratch) {
          await this.restoreScratchOnBoot();
        } else {
          await this.deps.warmContainerOnly?.();
        }
        if (cancelled()) {
          await finishOutcome({ status: "cancelled" });
          await this.deps.resetRuntime().catch(() => {});
          return { status: "cancelled" };
        }
        this.hydrated = true;
        return await finishOutcome({ status: "warmed", mode: "scratch" });
      } catch (error) {
        const wasReady = this.deps.runtimeReady();
        this.clearRuntimeState();
        const outcome: WorkspacePrewarmOutcome = cancelled()
          ? { status: "cancelled" }
          : { status: "failed", reason: sandboxFailure(error), error };
        if (started) await opts.hooks?.onFinish?.(outcome);
        if (this.mode() === "layerfs" && wasReady) await this.deps.runtime.layerfsUnmount?.().catch(() => {});
        await this.deps.resetRuntime().catch(() => {});
        return outcome;
      }
    }).finally(() => {
      if (this.prewarmInFlight === run) this.prewarmInFlight = null;
    });
    this.prewarmInFlight = run;
    return run;
  }
  cancelUnusedPrewarm(shouldReset: () => boolean | Promise<boolean>): Promise<{ reset: boolean }> {
    return this.serial(async () => {
      if (!(await shouldReset())) return { reset: false };
      const result = await this.runUnmountStrict().catch(() => null);
      if (!result) return { reset: false };
      try {
        return { reset: Boolean(await this.deps.resetRuntime(result.unmounted ? { defaultAlreadyUnmounted: true } : undefined)) };
      } catch (error) {
        this.diag({ level: "warn", event: "workspace_unmount_failed", error });
        return { reset: false };
      }
    });
  }
  stopIfIdle(
    shouldStop: () => boolean | Promise<boolean>,
    stopRuntime: (options?: RuntimeResetOptions) => Promise<boolean>,
  ): Promise<{ stopped: boolean; failed?: boolean }> {
    return this.serial(async () => {
      if (!(await shouldStop())) return { stopped: false };
      const result = await this.prepareDestroy(Boolean(this.deps.readOnly?.()), 12_000).catch(() => null);
      if (!result) return { stopped: false, failed: true };
      try {
        return { stopped: await stopRuntime(result) };
      } catch (error) {
        this.diag({ level: "warn", event: "workspace_unmount_failed", error });
        return { stopped: false, failed: true };
      }
    });
  }
  private async collectExecOutputs(exec: ExecResult): Promise<ExecResult> {
    if (exec.timedOut || exec.code === null) return exec;
    if (exec.outError) { if (exec.outError !== "output_limit") this.deps.onTelemetryEvent?.("out_export_failed"); this.diag({ level: "warn", event: "workspace_out_export_failed", code: exec.outError }); throw new Error(exec.outError); }
    const items = exec.outFiles ?? [];
    if (!items.length || !this.deps.runtime.readOutBlob || !this.deps.runtime.clearOut || !this.deps.exportOutput) { const { outFiles: _f, outError: _e, scratch: _s, ...clean } = exec; return clean; }
    if (items.length > OUT_MAX_FILES) { this.diag({ level: "warn", event: "workspace_out_export_failed", code: "output_limit" }); throw new Error("output_limit"); }
    let totalBytes = 0;
    for (const item of items) {
      relativeSandboxPath(item.path); totalBytes += item.bytes;
      if (item.bytes > FILE_MAX_BYTES || totalBytes > OUT_MAX_TOTAL_BYTES) { this.diag({ level: "warn", event: "workspace_out_export_failed", code: "output_limit" }); throw new Error("output_limit"); }
    }
    const outputs: ExportedOutput[] = [];
    try {
      for (const item of items) {
        const rel = relativeSandboxPath(item.path), bytes = await this.deps.runtime.readOutBlob(rel);
        if (bytes.byteLength !== item.bytes || sha256Hex(bytes) !== item.sha256) throw new Error("blob_corrupt");
        outputs.push(await this.deps.exportOutput(rel, bytes));
      }
      await this.deps.runtime.clearOut();
    } catch (error) {
      this.deps.onTelemetryEvent?.("out_export_failed");
      this.diag({ level: "warn", event: "workspace_out_export_failed", error });
      if (outputs.length && this.deps.discardOutput) await Promise.all(outputs.map(o => this.deps.discardOutput!(o.path).catch(() => {})));
      throw error;
    }
    const { outFiles: _f, outError: _e, scratch: _s, ...clean } = exec;
    return { ...clean, outputs };
  }
  private execute(
    op: WorkspaceOperation,
    timer?: LayerfsOpTimer,
    operationId?: string,
    signal?: AbortSignal,
    execCommit?: { layerfsCommitMessage: string; onLayerfsCommit: (commit: InlineLayerfsCommit) => void },
  ): Promise<WorkspaceOperationResult> {
    const timingOpts = timer ? { timing: true as const, onTiming: (detail: NonNullable<LayerfsOpTimer["executeDetail"]>) => { timer.executeDetail = detail; } } : {};
    switch (op.kind) {
      case "exec": return this.deps.runtime.exec(op.command, { cwd: op.cwd ? this.resolvePath(op.cwd) : this.rootPath(), timeoutMs: op.timeoutMs ?? 60000, ...(operationId ? { operationId } : {}), ...(signal ? { signal } : {}), ...timingOpts, ...(execCommit ?? {}) });
      case "read": return this.deps.runtime.readFile(this.resolvePath(op.path), { offset: op.offset, limit: op.limit, ...timingOpts });
      case "write": return this.deps.runtime.writeFile(this.resolvePath(op.path), op.text, timingOpts);
      case "writeBytes": return this.deps.runtime.writeFile(this.resolvePath(op.path), op.data, timingOpts);
      case "edit": return this.deps.runtime.editFile(this.resolvePath(op.path), op.edits, timingOpts);
    }
  }
  async run(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean }): Promise<WorkspaceRunResult> {
    return (await this.runWithTiming(input)).outcome;
  }
  runWithTiming(input: { operationId: string; operation: WorkspaceOperation; turnId?: string; turnFirst?: boolean }): Promise<{ outcome: WorkspaceRunResult; timing: WorkspaceRunTiming }> {
    if (!input.operationId || input.operationId.length > 240) return Promise.reject(new Error("invalid_request"));
    if (this.deps.readOnly?.() && (input.operation.kind === "write" || input.operation.kind === "writeBytes" || input.operation.kind === "edit")) {
      return Promise.reject(new SandboxError("readonly_workspace"));
    }
    if (input.operation.kind === "writeBytes" && (!(input.operation.data instanceof Uint8Array) || input.operation.data.byteLength > FILE_MAX_BYTES)) return Promise.reject(new Error("too_large"));
    const key = this.opKey(input.operationId);
    const fingerprint = input.operation.kind === "read"
      ? ""
      : sha256Hex(JSON.stringify(input.operation.kind === "writeBytes" ? { ...input.operation, data: sha256Hex(input.operation.data) } : input.operation));
    const mode = this.mode();
    const makeEarlyTiming = (enqueuedAt: number, queuedAhead: number, confirmation: CancelConfirmation, isReplay = false): WorkspaceRunTiming => {
      const totalMs = Math.max(0, Date.now() - enqueuedAt);
      return {
        mode,
        op: input.operation.kind,
        status: confirmation === "confirmed" ? "failed" : "unknown",
        cold: false,
        replayed: isReplay,
        queuedAhead,
        queueMs: workspaceQueueWaitMs(queuedAhead, totalMs),
        setupMs: 0,
        executeMs: 0,
        commitMs: 0,
        totalMs,
      };
    };
    if (this.isCancelledOp(input.operationId)) {
      const now = Date.now();
      if (input.operation.kind === "read") {
        return Promise.resolve({ outcome: { status: "aborted", operationId: input.operationId, stage: "queued", confirmation: "confirmed", mayHaveSideEffects: false }, timing: makeEarlyTiming(now, 0, "confirmed") });
      }
      if (this.activeOp?.operationId !== input.operationId) {
        const prev = this.loadOp(key);
        if (!prev) {
          this.saveOp(key, { fingerprint, state: "aborted", stage: "queued", confirmation: "confirmed", mayHaveSideEffects: false }, now, input.operationId);
          return Promise.resolve({ outcome: { status: "aborted", operationId: input.operationId, stage: "queued", confirmation: "confirmed", mayHaveSideEffects: false }, timing: makeEarlyTiming(now, 0, "confirmed") });
        }
        if (prev.fingerprint !== fingerprint) return Promise.reject(new Error("operation_conflict"));
        if (prev.state === "aborted") {
          return Promise.resolve({ outcome: { status: "aborted", operationId: input.operationId, stage: prev.stage, confirmation: prev.confirmation, mayHaveSideEffects: prev.mayHaveSideEffects }, timing: makeEarlyTiming(now, 0, prev.confirmation, true) });
        }
      }
    }
    const timingEnabled = this.deps.timingEnabled ? this.deps.timingEnabled() : true;
    const queuedAheadSnapshot = this.serialPending;
    const enqueuedAtSnapshot = Date.now();
    let resolveOuter!: (res: { outcome: WorkspaceRunResult; timing: WorkspaceRunTiming }) => void;
    let rejectOuter!: (err: unknown) => void;
    const outer = new Promise<{ outcome: WorkspaceRunResult; timing: WorkspaceRunTiming }>((resolve, reject) => { resolveOuter = resolve; rejectOuter = reject; });
    const pending: PendingOp = {
      operationId: input.operationId,
      cancelled: false,
      settledEarly: false,
      resolveEarly: res => {
        if (pending.settledEarly) return;
        pending.settledEarly = true;
        resolveOuter({ outcome: res, timing: makeEarlyTiming(enqueuedAtSnapshot, queuedAheadSnapshot, res.status === "aborted" ? res.confirmation : "confirmed") });
      },
    };
    this.pendingOps.add(pending);

    void this.serialQueued(async ({ enqueuedAt, queueMs, queuedAhead }) => {
      this.pendingOps.delete(pending);
      let timer: LayerfsOpTimer | undefined;
      const startTimer = () => timingEnabled
        ? new LayerfsOpTimer(enqueuedAt, input.operation.kind, !(this.hydrated && this.deps.runtimeReady()))
        : undefined;
      let stage: "setup" | "read" | "execute" | "persist" = "setup";
      let diagnosedError: unknown;
      const hooks = this.deps.runtimeHooks;
      let opStartedAt = 0;
      let opHandle: unknown;
      let opFailed = false;
      let cold = false;
      let replayed = false;
      let setupMs = 0;
      const mount: WorkspaceMountTiming = {};
      let executeMs = 0;
      let commitMs = 0;
      let status: WorkspaceRunTiming["status"] = "error";
      const runSetup = async (activeTimer?: LayerfsOpTimer) => {
        cold = !(this.hydrated && this.deps.runtimeReady());
        const started = Date.now();
        opStartedAt = started;
        const prep = hooks?.prepare ? await hooks.prepare({ op: input.operation.kind, turnId: input.turnId, turnFirst: input.turnFirst }) : undefined;
        try {
          const boot = await this.ensureRuntime(activeTimer, mount);
          opHandle = hooks?.ready ? await hooks.ready(prep, { ...boot, turnId: input.turnId, turnFirst: input.turnFirst }) : undefined;
        } catch (err) {
          opHandle = hooks?.ready ? await hooks.ready(prep, { coldBoot: true, containerOnlyReused: false, turnId: input.turnId, turnFirst: input.turnFirst }) : undefined;
          opFailed = isUnexpectedSandboxFailure(sandboxFailure(err));
          throw err;
        } finally {
          setupMs = Math.max(0, Date.now() - started);
        }
      };
      const runExecute = async (
        opTimer?: LayerfsOpTimer,
        operationId?: string,
        signal?: AbortSignal,
        execCommit?: { layerfsCommitMessage: string; onLayerfsCommit: (commit: InlineLayerfsCommit) => void },
      ) => {
        const started = Date.now();
        try {
          return opTimer
            ? await opTimer.measure("execute", () => this.execute(input.operation, opTimer, operationId, signal, execCommit))
            : await this.execute(input.operation, undefined, operationId, signal, execCommit);
        } finally {
          executeMs = Math.max(0, Date.now() - started);
        }
      };
      let active: ActiveOp | null = null;
      let resolveSettled: ((res: WorkspaceRunResult) => void) | undefined;
      let settledResult: WorkspaceRunResult | undefined;
      const finishRun = (res: WorkspaceRunResult): WorkspaceRunResult => { settledResult = res; return res; };
      const finalize = (outcome: WorkspaceRunResult): { outcome: WorkspaceRunResult; timing: WorkspaceRunTiming } => {
        finishRun(outcome);
        status = outcome.status === "aborted" ? (outcome.confirmation === "confirmed" ? "failed" : "unknown") : outcome.status;
        const timing: WorkspaceRunTiming = {
          mode,
          op: input.operation.kind,
          status,
          cold,
          replayed,
          queuedAhead,
          queueMs,
          setupMs,
          ...mount,
          executeMs,
          commitMs,
          totalMs: Math.max(0, Date.now() - enqueuedAt),
        };
        this.recordRunTiming(timing);
        return { outcome, timing };
      };
      try {
        const previous = input.operation.kind === "read" ? undefined : this.loadOp(key);
        if (previous) {
          replayed = true;
          if (previous.fingerprint !== fingerprint) throw new Error("operation_conflict");
          if (previous.state === "aborted") {
            return finalize({ status: "aborted", operationId: input.operationId, stage: previous.stage, confirmation: previous.confirmation, mayHaveSideEffects: previous.mayHaveSideEffects });
          }
          if (previous.state === "executing" || previous.state === "unknown") {
            const unknownIssues = previous.issues;
            const commitStart = Date.now();
            this.clearRuntimeState();
            this.saveOp(key, { ...previous, state: "unknown", ...(unknownIssues !== undefined ? { issues: unknownIssues } : {}) }, Date.now(), input.operationId);
            await this.deps.storage.put(this.epochKey(), (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1); await this.deps.resetRuntime();
            commitMs = Math.max(0, Date.now() - commitStart);
            return finalize({ status: "unknown", operationId: input.operationId, ...(unknownIssues !== undefined ? { issues: unknownIssues } : {}) });
          }
          if (previous.state === "expired") return finalize({ status: "failed", error: "operation_expired" });
          if (previous.state === "failed") return finalize({ status: "failed", error: previous.error, issues: previous.issues });
          if (previous.state !== "committed") return finalize({ status: "unknown", operationId: input.operationId });
          if (previous.result.kind === "inline") return finalize({ status: "committed", result: previous.result.value });
          const obj = await this.deps.bucket.get(previous.result.key);
          if (!obj) throw new Error("workspace_result_missing");
          return finalize({ status: "committed", result: await obj.json<WorkspaceOperationResult>() });
        }
        if (pending.cancelled || this.isCancelledOp(input.operationId)) {
          if (input.operation.kind !== "read") {
            this.saveOp(key, { fingerprint, state: "aborted", stage: "queued", confirmation: "confirmed", mayHaveSideEffects: false }, Date.now(), input.operationId);
          }
          const earlyRes: WorkspaceRunResult = { status: "aborted", operationId: input.operationId, stage: "queued", confirmation: "confirmed", mayHaveSideEffects: false };
          return pending.settledEarly
            ? { outcome: finishRun(earlyRes), timing: makeEarlyTiming(enqueuedAtSnapshot, queuedAheadSnapshot, "confirmed") }
            : finalize(earlyRes);
        }

        const settledPromise = new Promise<WorkspaceRunResult>(r => { resolveSettled = r; });
        active = {
          operationId: input.operationId,
          kind: input.operation.kind,
          stage: "setup",
          abortRequested: false,
          abortController: new AbortController(),
          settledPromise,
        };
        this.activeOp = active;

        if (input.operation.kind === "read") {
          timer = startTimer();
          await runSetup(timer);
          if (active.abortRequested || this.isCancelledOp(input.operationId)) {
            if (timer) { timer.outcome = "failed"; timer.commitStatus = "skipped"; }
            return finalize({ status: "aborted", operationId: input.operationId, stage: "setup", confirmation: "confirmed", mayHaveSideEffects: false });
          }
          active.stage = "read";
          stage = "read";
          try {
            const result = await runExecute(timer, input.operationId, active.abortController.signal);
            if (active.abortRequested || this.isCancelledOp(input.operationId)) {
              if (timer) { timer.outcome = "failed"; timer.commitStatus = "skipped"; timer.commitMode = "skipped"; }
              return finalize({ status: "aborted", operationId: input.operationId, stage: "executing", confirmation: "confirmed", mayHaveSideEffects: false });
            }
            if (timer) timer.commitMode = "skipped";
            return finalize({ status: "committed", result });
          } catch (error) {
            if (active.abortRequested || this.isCancelledOp(input.operationId)) {
              if (timer) { timer.outcome = "failed"; timer.commitStatus = "skipped"; timer.commitMode = "skipped"; }
              return finalize({ status: "aborted", operationId: input.operationId, stage: "executing", confirmation: "confirmed", mayHaveSideEffects: false });
            }
            if (timer) { timer.outcome = "failed"; timer.commitMode = "skipped"; }
            opFailed = isUnexpectedSandboxFailure(sandboxFailure(error));
            throw error;
          }
        }
        timer = startTimer();
        await runSetup(timer);
        if (active.abortRequested || this.isCancelledOp(input.operationId)) {
          if (timer) { timer.outcome = "failed"; timer.commitStatus = "skipped"; }
          this.saveOp(key, { fingerprint, state: "aborted", stage: "setup", confirmation: "confirmed", mayHaveSideEffects: false }, Date.now(), input.operationId);
          return finalize({ status: "aborted", operationId: input.operationId, stage: "setup", confirmation: "confirmed", mayHaveSideEffects: false });
        }
        const epoch = (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1;
        await this.deps.storage.put(this.epochKey(), epoch); this.saveOp(key, { fingerprint, state: "executing" }, Date.now(), input.operationId);
        let executed = false, pendingScratch: ScratchSyncPlan = { kind: "noop" }, exportedOutputs: ExportedOutput[] = [];
        let inlineCommit: InlineLayerfsCommit | undefined;
        let inlineCommitMs = 0;
        const isReadOnly = Boolean(this.deps.readOnly?.());
        const commitMsg = `op:${input.operationId.slice(0, 64)}`;
        const useInlineCommit = !isReadOnly && input.operation.kind === "exec" && mode === "layerfs"
          && (this.deps.inlineCommitEnabled ? await this.deps.inlineCommitEnabled() : true);
        const execCommit = useInlineCommit
          ? { layerfsCommitMessage: commitMsg, onLayerfsCommit: (commit: InlineLayerfsCommit) => { inlineCommit = commit; } }
          : undefined;
        let commitStartedAt = 0;
        const abortCleanupAfterExecute = async (rawAborted: boolean, failedInExecute: boolean) => {
          const cleanupStart = Date.now();
          if (active?.abortExecPromise) {
            await Promise.race([active.abortExecPromise, new Promise(r => setTimeout(r, 200))]).catch(() => {});
          }
          this.clearRuntimeState();
          let resetOk = true;
          try { await this.deps.resetRuntime(); } catch { resetOk = false; }
          await this.deps.storage.put(this.epochKey(), (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1).catch(() => {});
          commitMs = Math.max(0, Date.now() - cleanupStart);
          const safeAgainstInlineCommit = !(failedInExecute && Boolean(execCommit) && active?.abortExecStatus === "exited");
          const execConfirmed = failedInExecute
            ? active?.executionAbortConfirmed === true && safeAgainstInlineCommit
            : rawAborted || active?.executionAbortConfirmed === true || (active?.executionAbortConfirmed !== false && (input.operation.kind !== "exec" || !this.deps.runtime.abortExec));
          const confirmed = execConfirmed && resetOk;
          if (!confirmed) opFailed = true;
          const confirmation: CancelConfirmation = confirmed ? "confirmed" : "unknown";
          if (timer) { timer.outcome = confirmed ? "failed" : "unknown"; timer.commitStatus = "skipped"; }
          this.saveOp(key, { fingerprint, state: "aborted", stage: "executing", confirmation, mayHaveSideEffects: !confirmed }, Date.now(), input.operationId);
          return finalize({ status: "aborted", operationId: input.operationId, stage: "executing", confirmation, mayHaveSideEffects: !confirmed });
        };
        try {
          active.stage = "executing";
          stage = "execute";
          const rawResult = await runExecute(timer, input.operationId, active.abortController.signal, execCommit);
          executed = true;
          const rawAborted = input.operation.kind === "exec" && "stdout" in rawResult && Boolean(rawResult.aborted);
          if (!inlineCommit && (active.abortRequested || rawAborted || this.isCancelledOp(input.operationId))) {
            stage = "persist";
            return await abortCleanupAfterExecute(rawAborted, false);
          }
          stage = "persist";
          commitStartedAt = Date.now();
          const execAborted = input.operation.kind === "exec" && "stdout" in rawResult && (rawResult.timedOut || rawResult.aborted || rawResult.code === null);
          const inlineScratch = input.operation.kind === "exec" && "stdout" in rawResult ? rawResult.scratch : undefined;
          if (execAborted) {
            if (timer) timer.commitMode = "skipped";
            this.clearRuntimeState();
            await this.deps.resetRuntime().catch(() => {});
          } else {
            active.stage = "committing";
            if (this.mode() === "layerfs") {
              if (inlineCommit) {
                inlineCommitMs = Math.min(executeMs, Math.max(0, Math.round(inlineCommit.timing?.helperMs ?? 0)));
                if (inlineCommitMs > 0) executeMs = Math.max(0, executeMs - inlineCommitMs);
                if (timer) {
                  const combinedMs = timer.phases.execute ?? 0;
                  const phaseCommitMs = Math.max(0, Math.round((inlineCommit.timing?.helperMs ?? 0) * 100) / 100);
                  timer.phases.execute = Math.max(0, Math.round((combinedMs - phaseCommitMs) * 100) / 100);
                  timer.phases.commit = phaseCommitMs;
                  timer.commitStatus = inlineCommit.status;
                  timer.commitMode = "inline";
                  if (inlineCommit.timing) timer.commitDetail = inlineCommit.timing;
                  if (inlineCommit.kind === "error") timer.failedAt = "commit";
                }
                if (inlineCommit.kind === "error") {
                  const commitErr = inlineCommit.issues !== undefined
                    ? new SandboxError(inlineCommit.error, inlineCommit.issues)
                    : new Error(inlineCommit.error);
                  const commitStarted = Date.now() - Math.round(inlineCommit.timing?.helperMs ?? 0);
                  const normalized = await this.normalizeLayerfsCommitError(commitErr, commitStarted);
                  if (timer) {
                    timer.commitStatus = normalized.code === "operation_unknown" ? "unknown" : "failed";
                    if (normalized.commitFailure) timer.commitFailure = normalized.commitFailure;
                  }
                  throw normalized.error;
                }
              } else if (isReadOnly) {
                if (timer) { timer.commitStatus = "skipped"; timer.commitMode = "skipped"; }
              } else if (input.operation.kind === "exec" || isUnderRoot(this.resolvePath(input.operation.path), this.rootPath())) {
                if (this.deps.runtime.layerfsCommit) {
                  const commitStarted = Date.now();
                  try {
                    if (timer) {
                      timer.commitMode = "separate";
                      const commitRes = await timer.measure("commit", () => this.deps.runtime.layerfsCommit!(commitMsg, { timing: true }));
                      timer.commitStatus = commitRes.status ?? (commitRes.committed ? "committed" : "unchanged");
                      if (commitRes.timing) timer.commitDetail = commitRes.timing;
                    } else {
                      await this.deps.runtime.layerfsCommit(commitMsg);
                    }
                  } catch (commitError) {
                    const normalized = await this.normalizeLayerfsCommitError(commitError, commitStarted);
                    if (timer) {
                      timer.commitStatus = normalized.code === "operation_unknown" ? "unknown" : "failed";
                      if (normalized.commitFailure) timer.commitFailure = normalized.commitFailure;
                    }
                    throw normalized.error;
                  }
                }
              } else if (timer) {
                timer.commitMode = "skipped";
              }
            } else if ((input.operation.kind === "exec" && inlineScratch) || (input.operation.kind !== "exec" && isScratchPath(this.resolvePath(input.operation.path)))) {
              pendingScratch = timer
                ? await timer.measure("commit", () => this.prepareScratchSync(inlineScratch))
                : await this.prepareScratchSync(inlineScratch);
              if (timer) {
                if (pendingScratch.kind === "replace" || pendingScratch.kind === "delete") {
                  timer.commitStatus = "committed";
                  timer.commitMode = "separate";
                } else if (pendingScratch.kind === "touch" || (pendingScratch.kind === "noop" && this.deps.runtime.backupScratch)) {
                  timer.commitStatus = "unchanged";
                  timer.commitMode = inlineScratch ? "inline" : "separate";
                } else {
                  timer.commitStatus = "skipped";
                  timer.commitMode = "skipped";
                }
              }
            } else if (timer) {
              timer.commitMode = "skipped";
            }
          }
          if (await this.deps.storage.get<number>(this.epochKey()) !== epoch) throw new Error("workspace_conflict");
          const result = input.operation.kind === "exec" && "stdout" in rawResult ? await this.collectExecOutputs(rawResult) : rawResult;
          if (input.operation.kind === "exec" && "outputs" in result && result.outputs?.length) exportedOutputs = result.outputs;
          const resultKey = `${await this.resultsPrefix()}/${sha256Hex(input.operationId)}`, encoded = JSON.stringify(result);
          const stored: OperationResultRef = new TextEncoder().encode(encoded).length <= 32768 ? { kind: "inline", value: result } : { kind: "r2", key: resultKey };
          if (stored.kind === "r2") await this.deps.bucket.put(resultKey, encoded, { httpMetadata: { contentType: "application/json" } });
          await this.deps.storage.transaction(async tx => { if (await tx.get<number>(this.epochKey()) !== epoch) throw new Error("workspace_conflict"); });
          this.applyScratchPlan(pendingScratch); this.saveOp(key, { fingerprint, state: "committed", result: stored }, Date.now(), input.operationId);
          const committed = pendingScratch; pendingScratch = { kind: "noop" }; exportedOutputs = [];
          if (committed.kind !== "noop") {
            if (committed.kind === "delete") await this.deleteScratchObject(committed.oldRecordJson);
            else if (committed.kind === "replace" && committed.oldRecordJson && this.parseScratchRecord(committed.oldRecordJson)?.id !== committed.record.id) await this.deleteScratchObject(committed.oldRecordJson);
            await this.notifyScratchChanged();
          }
          await this.expireOldOps();
          commitMs = Math.max(0, Date.now() - commitStartedAt) + inlineCommitMs;
          return finalize({ status: "committed", result });
        } catch (error) {
          if (pendingScratch.kind === "replace") await this.deleteScratchObjectById(pendingScratch.record.id);
          if (exportedOutputs.length && this.deps.discardOutput) await Promise.all(exportedOutputs.map(i => this.deps.discardOutput!(i.path).catch(() => {})));
          if (active.abortRequested && active.stage === "executing") {
            stage = "persist";
            diagnosedError = error;
            return await abortCleanupAfterExecute(false, true);
          }
          this.clearRuntimeState();
          const code = error instanceof Error ? error.message : "sandbox_error";
          if ((!executed && code === "sandbox_unavailable" && input.operation.kind === "exec") || (executed && code === "operation_unknown")) {
            if (timer) {
              timer.outcome = "unknown";
              if (executed && stage === "persist" && timer.commitStatus === "skipped") timer.commitStatus = "unknown";
            }
            this.diagUnexpected(executed ? "persist" : "execute", input.operation.kind, error, "operation_unknown");
            diagnosedError = error;
            stage = "persist";
            opFailed = true;
            const unknownIssues = executed && error instanceof SandboxError && error.issues !== undefined ? error.issues : undefined;
            this.saveOp(key, { fingerprint, state: "unknown", ...(unknownIssues !== undefined ? { issues: unknownIssues } : {}) }, Date.now(), input.operationId);
            await this.deps.resetRuntime();
            if (executed && commitStartedAt > 0) commitMs = Math.max(0, Date.now() - commitStartedAt) + inlineCommitMs;
            return finalize({ status: "unknown", operationId: input.operationId, ...(unknownIssues !== undefined ? { issues: unknownIssues } : {}) });
          }
          if (timer) {
            timer.outcome = "failed";
            if (executed && stage === "persist" && timer.commitStatus === "skipped") timer.commitStatus = "failed";
          }
          const passthrough = ["workspace_quota", "blob_corrupt", "workspace_conflict", "output_limit", "path_denied"];
          const failure = { fingerprint, state: "failed", error: executed && !passthrough.includes(code) ? "persistence_failed" : code, ...(error instanceof SandboxError && error.issues !== undefined ? { issues: error.issues } : {}) } satisfies OperationRecord;
          const failureCode = sandboxFailure(new Error(failure.error));
          if (isUnexpectedSandboxFailure(failureCode)) opFailed = true;
          this.diagUnexpected(executed ? "persist" : "execute", input.operation.kind, error, failureCode);
          diagnosedError = error;
          stage = "persist";
          this.saveOp(key, failure, Date.now(), input.operationId); await this.deps.resetRuntime();
          if (executed && commitStartedAt > 0) commitMs = Math.max(0, Date.now() - commitStartedAt) + inlineCommitMs;
          return finalize({ status: "failed", error: failure.error, ...("issues" in failure ? { issues: failure.issues } : {}) });
        }
      } catch (error) {
        if (isUnexpectedSandboxFailure(sandboxFailure(error))) opFailed = true;
        if (error !== diagnosedError) this.diagUnexpected(stage, input.operation.kind, error);
        settledResult = { status: "failed", error: error instanceof Error ? error.message : "sandbox_error" };
        this.recordRunTiming({
          mode,
          op: input.operation.kind,
          status: "error",
          cold,
          replayed,
          queuedAhead,
          queueMs,
          setupMs,
          ...mount,
          executeMs,
          commitMs,
          totalMs: Math.max(0, Date.now() - enqueuedAt),
        });
        throw error;
      } finally {
        if (active) {
          if (this.activeOp === active) this.activeOp = null;
          resolveSettled?.(settledResult ?? { status: "failed", error: "sandbox_error" });
        }
        if (timer) {
          try {
            const overheadStart = Date.now();
            const state = this.loadTimingState();
            if (timer.cold) {
              const sample = timer.finishCold(this.lastTimingOverheadMs);
              recordColdSample(state, sample);
              this.saveTimingState(state);
              this.lastTimingOverheadMs = Math.max(0, Date.now() - overheadStart);
              this.deps.onColdStart?.(sample);
            } else {
              const sample = timer.finishWarm(this.lastTimingOverheadMs);
              recordWarmSample(state, sample);
              this.saveTimingState(state);
              this.lastTimingOverheadMs = Math.max(0, Date.now() - overheadStart);
              this.deps.onWarmSample?.(sample);
            }
          } catch {}
        }
        if (opHandle !== undefined && hooks?.finish) {
          await hooks.finish(opHandle, { failed: opFailed, durationMs: Math.max(0, Date.now() - opStartedAt) });
        }
      }
    }).then(
      res => { if (!pending.settledEarly) resolveOuter(res); },
      err => { if (!pending.settledEarly) rejectOuter(err); },
    );

    return outer;
  }
  async cancelOperations(input: WorkspaceCancelInput): Promise<WorkspaceCancelSummary> {
    const operationId = typeof input.operationId === "string" && input.operationId.length > 0 && input.operationId.length <= 240 ? input.operationId : undefined;
    const operationPrefix = typeof input.operationPrefix === "string" && input.operationPrefix.length > 0 && input.operationPrefix.length <= 240 ? input.operationPrefix : undefined;
    if ((input.operationId !== undefined && !operationId) || (input.operationPrefix !== undefined && !operationPrefix) || (!operationId && !operationPrefix)) {
      throw new SandboxError("invalid_request");
    }
    const confirmTimeoutMs = Math.max(20, Math.min(10_000, Math.trunc(input.confirmTimeoutMs ?? 3_000)));
    this.ensureTables();
    const now = Date.now();
    if (operationId) {
      this.deps.storage.sql.exec("INSERT INTO workspace_cancelled_ops(match_key, kind, pattern, created_at) VALUES (?, 'exact', ?, ?) ON CONFLICT(match_key) DO UPDATE SET created_at=excluded.created_at", `exact:${operationId}`, operationId, now);
    }
    if (operationPrefix) {
      this.deps.storage.sql.exec("INSERT INTO workspace_cancelled_ops(match_key, kind, pattern, created_at) VALUES (?, 'prefix', ?, ?) ON CONFLICT(match_key) DO UPDATE SET created_at=excluded.created_at", `prefix:${operationPrefix}`, operationPrefix, now);
    }

    const matches = (id: string) => (operationId !== undefined && id === operationId) || (operationPrefix !== undefined && id.startsWith(operationPrefix));
    const operations: WorkspaceOperationCancellation[] = [];
    const seenIds = new Set<string>();
    const committingIds: string[] = [];
    const committedIds: string[] = [];
    let preventedQueued = 0, abortedInFlight = 0;

    for (const pending of [...this.pendingOps]) {
      if (!matches(pending.operationId)) continue;
      seenIds.add(pending.operationId);
      pending.cancelled = true;
      pending.resolveEarly({ status: "aborted", operationId: pending.operationId, stage: "queued", confirmation: "confirmed", mayHaveSideEffects: false });
      preventedQueued++;
      operations.push({ operationId: pending.operationId, stage: "queued", status: "aborted_confirmed", confirmation: "confirmed", mayHaveSideEffects: false });
    }

    const active = this.activeOp;
    if (active && matches(active.operationId)) {
      seenIds.add(active.operationId);
      const cancelActive = active.activeCancelPromise ??= (async (): Promise<WorkspaceOperationCancellation[]> => {
        const waitSettled = (ms: number) => Promise.race([
          active.settledPromise.then(res => ({ settled: true as const, res })),
          new Promise<{ settled: false }>(r => setTimeout(() => r({ settled: false }), ms)),
        ]);

        if (active.stage === "committing") {
          const outcome = await waitSettled(confirmTimeoutMs);
          if (!outcome.settled) {
            return [{ operationId: active.operationId, stage: "committing", status: "committing", confirmation: "unknown", mayHaveSideEffects: true }];
          }
          if (outcome.res.status === "committed") {
            return [{ operationId: active.operationId, stage: "committed", status: "already_committed", confirmation: "confirmed", mayHaveSideEffects: true }];
          }
          return [{ operationId: active.operationId, stage: "committing", status: "abort_requested_unknown", confirmation: "unknown", mayHaveSideEffects: true, detail: outcome.res.status }];
        }

        active.abortRequested = true;
        if (active.stage === "setup" || active.stage === "read") {
          const wasRead = active.stage === "read";
          const outcome = await waitSettled(confirmTimeoutMs);
          if (outcome.settled) {
            if (outcome.res.status === "aborted") {
              return [{ operationId: active.operationId, stage: outcome.res.stage, status: outcome.res.confirmation === "confirmed" ? "aborted_confirmed" : "abort_requested_unknown", confirmation: outcome.res.confirmation, mayHaveSideEffects: outcome.res.mayHaveSideEffects }];
            }
            if (outcome.res.status === "committed") {
              return [{ operationId: active.operationId, stage: wasRead ? "executing" : "committed", status: wasRead ? "aborted_confirmed" : "already_committed", confirmation: "confirmed", mayHaveSideEffects: !wasRead }];
            }
            return [{ operationId: active.operationId, stage: wasRead ? "executing" : "setup", status: "abort_requested_unknown", confirmation: "unknown", mayHaveSideEffects: !wasRead }];
          }
          active.abortController.abort();
          this.clearRuntimeState();
          await this.deps.storage.put(this.epochKey(), (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1).catch(() => {});
          await this.deps.resetRuntime().catch(() => {});
          return [{ operationId: active.operationId, stage: wasRead ? "executing" : "setup", status: wasRead ? "aborted_confirmed" : "abort_requested_unknown", confirmation: wasRead ? "confirmed" : "unknown", mayHaveSideEffects: !wasRead }];
        }

        const deadline = Date.now() + confirmTimeoutMs;
        if (active.kind === "exec" && this.deps.runtime.abortExec) {
          active.abortExecPromise ??= this.deps.runtime.abortExec({ operationId: active.operationId })
            .then(res => { active.abortExecStatus = res?.status; active.executionAbortConfirmed = res?.confirmed === true; return res; })
            .catch(() => { active.executionAbortConfirmed = false; return undefined; });
          const execRes = await Promise.race([
            active.abortExecPromise,
            new Promise<undefined>(r => setTimeout(() => r(undefined), Math.max(20, deadline - Date.now()))),
          ]);
          if (execRes === undefined && active.executionAbortConfirmed === undefined) {
            active.executionAbortConfirmed = false;
          }
        }
        const remaining = Math.max(20, deadline - Date.now());
        const outcome = await waitSettled(remaining);
        if (outcome.settled) {
          if (outcome.res.status === "aborted") {
            return [{ operationId: active.operationId, stage: outcome.res.stage, status: outcome.res.confirmation === "confirmed" ? "aborted_confirmed" : "abort_requested_unknown", confirmation: outcome.res.confirmation, mayHaveSideEffects: outcome.res.mayHaveSideEffects, resetPerformed: outcome.res.confirmation === "confirmed" }];
          }
          if (outcome.res.status === "committed") {
            return [{ operationId: active.operationId, stage: "committed", status: "already_committed", confirmation: "confirmed", mayHaveSideEffects: true }];
          }
          return [{ operationId: active.operationId, stage: "executing", status: "abort_requested_unknown", confirmation: "unknown", mayHaveSideEffects: true, detail: outcome.res.status }];
        }
        active.abortController.abort();
        this.clearRuntimeState();
        await this.deps.storage.put(this.epochKey(), (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1).catch(() => {});
        await this.deps.resetRuntime().catch(() => false);
        return [{ operationId: active.operationId, stage: "executing", status: "abort_requested_unknown", confirmation: "unknown", mayHaveSideEffects: true, detail: "confirm_timeout" }];
      })();

      for (const item of await cancelActive) {
        operations.push(item);
        if (item.stage === "committing") committingIds.push(item.operationId);
        else if (item.stage === "committed") committedIds.push(item.operationId);
        else abortedInFlight++;
      }
    }

    const histRows = operationId && operationPrefix
      ? this.deps.storage.sql.exec<OpRow>("SELECT op_key, op_id, fingerprint, state, result_json, error, issues_json, updated_at FROM workspace_ops WHERE COALESCE(mount_key,'default')=? AND op_id IS NOT NULL AND (op_key=? OR substr(op_id, 1, length(?))=?) ORDER BY rowid DESC LIMIT 100", this.mountKey(), this.opKey(operationId), operationPrefix, operationPrefix).toArray()
      : operationId
        ? this.deps.storage.sql.exec<OpRow>("SELECT op_key, op_id, fingerprint, state, result_json, error, issues_json, updated_at FROM workspace_ops WHERE COALESCE(mount_key,'default')=? AND op_key=?", this.mountKey(), this.opKey(operationId)).toArray()
        : this.deps.storage.sql.exec<OpRow>("SELECT op_key, op_id, fingerprint, state, result_json, error, issues_json, updated_at FROM workspace_ops WHERE COALESCE(mount_key,'default')=? AND op_id IS NOT NULL AND substr(op_id, 1, length(?))=? ORDER BY rowid DESC LIMIT 100", this.mountKey(), operationPrefix!, operationPrefix!).toArray();

    for (const row of histRows) {
      const id = row.op_id ?? operationId ?? row.op_key;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      if (row.state === "committed") {
        committedIds.push(id);
        operations.push({ operationId: id, stage: "committed", status: "already_committed", confirmation: "confirmed", mayHaveSideEffects: true });
      } else if (row.state === "aborted") {
        const meta = this.parseAbortedMeta(row.result_json);
        operations.push({ operationId: id, stage: meta.stage, status: meta.confirmation === "confirmed" ? "aborted_confirmed" : "abort_requested_unknown", confirmation: meta.confirmation, mayHaveSideEffects: meta.mayHaveSideEffects });
      } else if (row.state === "executing" || row.state === "unknown") {
        this.saveOp(row.op_key, { fingerprint: row.fingerprint, state: "unknown" }, Date.now(), row.op_id ?? undefined);
        operations.push({ operationId: id, stage: "executing", status: "abort_requested_unknown", confirmation: "unknown", mayHaveSideEffects: true, detail: row.state === "executing" ? "evicted_while_executing" : "unknown" });
      }
    }

    const hasUnknownAbort = operations.some(o => o.status === "abort_requested_unknown");
    const hasConfirmedAbort = operations.some(o => o.status === "aborted_confirmed");
    const status: WorkspaceCancelStatus = hasUnknownAbort
      ? "abort_requested_unknown"
      : committingIds.length > 0
        ? "committing"
        : hasConfirmedAbort
          ? "aborted_confirmed"
          : committedIds.length > 0
            ? "already_committed"
            : "nothing_running";
    const confirmed: CancelConfirmation = status === "abort_requested_unknown" || status === "committing" ? "unknown" : "confirmed";
    const mayHaveSideEffects = status === "abort_requested_unknown" || status === "committing" || status === "already_committed";
    return { matched: operations.length, preventedQueued, abortedInFlight, confirmed, status, mayHaveSideEffects, committingIds, committedIds, operations };
  }
  readBlob(path: string, maxBytes = FILE_MAX_BYTES, opts?: { turnId?: string; turnFirst?: boolean }): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
    return this.serialQueued(async ({ queuedAhead, queueMs }) => {
      this.warnQueueWait("readBlob", this.mode(), { queuedAhead, queueMs });
      const hooks = this.deps.runtimeHooks, opStartedAt = Date.now();
      let opHandle: unknown, opFailed = false;
      try {
        const prep = hooks?.prepare ? await hooks.prepare({ op: "readBlob", turnId: opts?.turnId, turnFirst: opts?.turnFirst }) : undefined;
        try {
          const boot = await this.ensureRuntime();
          opHandle = hooks?.ready ? await hooks.ready(prep, { ...boot, turnId: opts?.turnId, turnFirst: opts?.turnFirst }) : undefined;
        } catch (err) {
          opHandle = hooks?.ready ? await hooks.ready(prep, { coldBoot: true, containerOnlyReused: false, turnId: opts?.turnId, turnFirst: opts?.turnFirst }) : undefined;
          opFailed = isUnexpectedSandboxFailure(sandboxFailure(err));
          throw err;
        }
        const norm = this.resolvePath(path), bytes = await this.deps.runtime.readBlob(norm);
        if (bytes.byteLength > maxBytes) throw new Error("file_too_large");
        return { bytes, mime: "application/octet-stream", name: norm.split("/").at(-1) ?? "file" };
      } catch (error) {
        if (isUnexpectedSandboxFailure(sandboxFailure(error))) opFailed = true;
        this.diagUnexpected("read", "readBlob", error);
        throw error;
      } finally {
        if (opHandle !== undefined && hooks?.finish) {
          await hooks.finish(opHandle, { failed: opFailed, durationMs: Math.max(0, Date.now() - opStartedAt) });
        }
      }
    });
  }
  readSkillDir(path: string, opts?: { turnId?: string; turnFirst?: boolean }): Promise<SkillDirPackage> {
    return this.serialQueued(async ({ queuedAhead, queueMs }) => {
      this.warnQueueWait("readSkillDir", this.mode(), { queuedAhead, queueMs });
      const hooks = this.deps.runtimeHooks, opStartedAt = Date.now();
      let opHandle: unknown, opFailed = false;
      try {
        const prep = hooks?.prepare ? await hooks.prepare({ op: "readSkillDir", turnId: opts?.turnId, turnFirst: opts?.turnFirst }) : undefined;
        try {
          const boot = await this.ensureRuntime();
          opHandle = hooks?.ready ? await hooks.ready(prep, { ...boot, turnId: opts?.turnId, turnFirst: opts?.turnFirst }) : undefined;
        } catch (err) {
          opHandle = hooks?.ready ? await hooks.ready(prep, { coldBoot: true, containerOnlyReused: false, turnId: opts?.turnId, turnFirst: opts?.turnFirst }) : undefined;
          opFailed = isUnexpectedSandboxFailure(sandboxFailure(err));
          throw err;
        }
        if (!this.deps.runtime.readSkillDir) throw new Error("sandbox_unavailable");
        return await this.deps.runtime.readSkillDir(this.resolvePath(path));
      } catch (error) {
        if (isUnexpectedSandboxFailure(sandboxFailure(error))) opFailed = true;
        throw error;
      } finally {
        if (opHandle !== undefined && hooks?.finish) {
          await hooks.finish(opHandle, { failed: opFailed, durationMs: Math.max(0, Date.now() - opStartedAt) });
        }
      }
    });
  }
  resetRuntime(): Promise<{ reset: boolean }> {
    return this.serial(async () => {
      const options = await this.prepareDestroy(true, 12_000);
      await this.deps.storage.put(this.epochKey(), (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1);
      return { reset: Boolean(await this.deps.resetRuntime(options)) };
    });
  }
  switchStorage(apply: () => Promise<void>): Promise<{ reset: boolean }> {
    return this.serial(async () => {
      const { unmounted } = await this.runUnmountStrict(true, 12_000);
      await apply();
      this.clearTimingState();
      this.timingTracker.reset();
      this.clearRuntimeState();
      await this.deps.storage.put(this.epochKey(), (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1);
      return { reset: Boolean(await this.deps.resetRuntime(unmounted ? { defaultAlreadyUnmounted: true } : undefined)) };
    });
  }
  clearScratch(): Promise<{ cleared: boolean; reset: boolean }> {
    return this.serial(async () => {
      if (this.mode() === "layerfs") return { cleared: false, reset: false };
      this.ensureTables();
      const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, expires_at FROM workspace_scratch WHERE id=1").toArray()[0];
      if (row) await this.deleteScratchObject(row.record_json, true);
      await this.sweepPrefix(`${await this.scratchPrefix()}/`, 200, false, () => false);
      this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id=1");
      await this.notifyScratchChanged();
      this.timingTracker.reset();
      this.clearRuntimeState();
      await this.deps.storage.put(this.epochKey(), (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1);
      const reset = Boolean(await this.deps.resetRuntime());
      return { cleared: Boolean(row), reset };
    });
  }
  private async clearOpsTimingAndEpoch(): Promise<void> {
    this.deps.storage.sql.exec("DELETE FROM workspace_ops");
    this.deps.storage.sql.exec("DELETE FROM workspace_cancelled_ops");
    this.clearTimingState();
    this.timingTracker.reset();
    this.clearRuntimeState();
    await this.deps.storage.delete(this.quotaRejectedKey()).catch(() => {});
    await this.deps.storage.put(this.epochKey(), (await this.deps.storage.get<number>(this.epochKey()) ?? 0) + 1);
  }
  resetLayerfs<T>(onReset: () => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const options = await this.prepareDestroy(true, 15_000, true);
      this.ensureTables();
      await this.deps.resetRuntime({ ...options, discardSubMounts: true });
      const result = await onReset();
      await this.clearOpsTimingAndEpoch();
      return result;
    });
  }
  purge(options: { discard?: boolean } = {}): Promise<{ clearedScratch: boolean; reset: boolean }> {
    return this.serial(async () => {
      const discard = options.discard ?? true;
      const teardown = await this.prepareDestroy(discard, 18_000, discard);
      const reset = this.mode() === "layerfs" ? Boolean(await this.deps.resetRuntime({ ...teardown, discardSubMounts: discard })) : undefined;
      this.ensureTables();
      const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, expires_at FROM workspace_scratch WHERE id=1").toArray()[0];
      if (row) await this.deleteScratchObject(row.record_json, true);
      await this.sweepPrefix(`${await this.scratchPrefix()}/`, 200, false, () => false);
      await this.sweepPrefix(`${await this.resultsPrefix()}/`, 200, false, () => false);
      await this.deps.purgeLayerfs?.();
      this.deps.storage.sql.exec("DELETE FROM workspace_scratch");
      await this.notifyScratchChanged();
      await this.clearOpsTimingAndEpoch();
      return { clearedScratch: Boolean(row), reset: reset ?? Boolean(await this.deps.resetRuntime()) };
    });
  }
  cleanupExpiredScratch(): Promise<{ cleared: boolean }> {
    if (this.mode() === "layerfs") return Promise.resolve({ cleared: false });
    return this.serial(() => this.cleanupExpiredScratchImpl());
  }
  private async cleanupExpiredScratchImpl() {
    if (this.mode() === "layerfs") return { cleared: false };
    this.ensureTables();
    const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, expires_at FROM workspace_scratch WHERE id=1").toArray()[0];
    if (!row || Date.now() < row.expires_at) return { cleared: false };
    await this.deleteScratchObject(row.record_json, true); this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id=1"); await this.notifyScratchChanged();
    return { cleared: true };
  }
  private async sweepPrefix(prefix: string, batch: number, dryRun: boolean, keep: (key: string, uploadedMs: number) => boolean) {
    let scanned = 0, candidates = 0, deleted = 0, cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await this.deps.bucket.list({ prefix, limit: batch, ...(cursor ? { cursor } : {}) });
      scanned += page.objects.length;
      const keys = page.objects.filter(o => !keep(o.key, o.uploaded.getTime())).map(o => o.key);
      candidates += keys.length;
      if (!dryRun && keys.length) { await this.deps.bucket.delete(keys); deleted += keys.length; }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    return { scanned, candidates, deleted };
  }
  gc(options: { dryRun?: boolean; graceMs?: number; batchSize?: number } = {}) {
    return this.serial(async () => {
      const dryRun = options.dryRun ?? true, now = Date.now(), grace = Math.max(3600_000, options.graceMs ?? 86400_000), batch = Math.max(1, Math.min(500, options.batchSize ?? 100));
      this.ensureTables();
      if (!dryRun) await this.cleanupExpiredScratchImpl();
      const scratchRoot = await this.scratchPrefix(), row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, expires_at FROM workspace_scratch WHERE id=1").toArray()[0];
      const activeId = row && row.expires_at > now ? this.parseScratchRecord(row.record_json)?.id : undefined, activeScratch = activeId ? `${scratchRoot}/${activeId}.tar.zst` : undefined;
      const s = await this.sweepPrefix(`${scratchRoot}/`, batch, dryRun, (k, u) => k === activeScratch || u > now - grace);
      const resultsRoot = await this.resultsPrefix();
      const recent = new Set(this.deps.storage.sql.exec<{ op_key: string }>("SELECT op_key FROM workspace_ops WHERE state='committed' AND result_json IS NOT NULL").toArray().map(r => `${resultsRoot}/${r.op_key.slice("workspace:op:".length)}`));
      const r = await this.sweepPrefix(`${resultsRoot}/`, batch, dryRun, (k, u) => recent.has(k) || u > now - OP_HISTORY_RETENTION_MS);
      const l = this.mode() === "layerfs" && this.deps.gcLayerfs
        ? await this.deps.gcLayerfs({ dryRun, graceMs: options.graceMs ?? 86400_000 })
        : { scanned: 0, candidates: 0, deleted: 0 };
      return { scanned: s.scanned + r.scanned + l.scanned, candidates: s.candidates + r.candidates + l.candidates, deleted: s.deleted + r.deleted + l.deleted, dryRun };
    });
  }
}
