import type { DirectoryBackupRecord } from "@cloudflare/sandbox";
import { Buffer } from "node:buffer";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { CliSteps, CommitHelperTiming, MountLockTiming, MountSpan, MountTiming, SandboxDaemonStats, SandboxResourceSnapshot } from "./mount-profile";
import { imageMime } from "../media/model";
import { classifyError } from "../shared/diagnostics";
import { containsSecret } from "../shared/redact";

export const SCRATCH_ROOT = "/scratch", WORKSPACE_ROOT = "/workspace", SUBMOUNT_ROOT_PREFIX = "/workspaces/m", OUT_ROOT = "/out", SKILL_STATE_ROOT = "/opt/skill-state", SKILL_OUT_ROOT = "/opt/skill-out", EXEC_MAX_TIMEOUT_MS = 120_000, BASH_OUTPUT_MAX_BYTES = 48 * 1024;
export const LAYERFS_MAX_SHARED_SUBMOUNTS = 16;
export const LAYERFS_HOST_MAX_WORKSPACES = 17;
export const LAYERFS_SUBMOUNT_ROOT_RE = /^\/workspaces\/m\/[a-z0-9][a-z0-9._-]{0,63}$/;
export const LAYERFS_SUBMOUNT_PATH_RE = /^\/workspaces\/m\/[a-z0-9][a-z0-9._-]{0,63}(?:\/|$)/;
export const isLayerfsWorkspaceRoot = (root: string): boolean => root === WORKSPACE_ROOT || LAYERFS_SUBMOUNT_ROOT_RE.test(root);
export type WorkspaceStorageKind = "scratch" | "layerfs";
export type LayerfsMountConfig = LayerfsStoreConfig & {
  timing?: boolean;
  invalidMountBranch?: boolean;
  existingOnly?: boolean;
  skipFork?: boolean;
  forkFrom?: string;
  baselineCommit?: string;
  mountName?: string;
  mountPath?: string;
  readOnly?: boolean;
  discard?: boolean;
  project?: string;
  branch?: string;
};
export type LayerfsStoreConfig = {
  storeBaseUrl: string;
  storeKey: string;
  r2Endpoint: string;
  r2Bucket: string;
  r2Prefix: string;
  storeToken: string;
  r2AccessKey: string;
  r2SecretKey: string;
};
export const LAYERFS_COMMIT_STATUSES = ["committed", "unchanged", "skipped", "failed", "unknown"] as const;
export type LayerfsCommitStatus = typeof LAYERFS_COMMIT_STATUSES[number];
export type { CliSteps, SandboxDaemonStats, SandboxResourceSnapshot } from "./mount-profile";
export type SandboxOpTiming = {
  containerMs?: number;
  execRequestMs?: number;
  ipcMs?: number;
  startupMs?: number;
  helperMs?: number;
  commandMs?: number;
  resolveMs?: number;
  ioMs?: number;
  resources?: SandboxResourceSnapshot;
};
export type LayerfsCommitTiming = CommitHelperTiming & {
  containerMs?: number;
  execRequestMs?: number;
  ipcMs?: number;
  cliSteps?: CliSteps;
  traceReadMs?: number;
  resources?: SandboxResourceSnapshot;
};
export type LayerfsCommitResult = {
  status?: Extract<LayerfsCommitStatus, "committed" | "unchanged" | "skipped" | "unknown">;
  committed: boolean;
  commit?: string | null;
  timing?: LayerfsCommitTiming;
  spans?: MountSpan[];
};
export type LayerfsBranchStatus = {
  project: string;
  branch: string;
  headCommit: string | null;
  baseLayer?: string | null;
  branchId?: string | null;
  forkedFrom?: string | null;
  root?: string | null;
  mounted: boolean;
  dirty: boolean;
  changesCount: number;
  branchMoved: boolean;
  mountName: string;
  state?: string | null;
  activity?: string | null;
  reason?: string | null;
  op?: { name: string; phase: string; started_at: string | null } | null;
  pendingMerge?: boolean;
  writeback?: boolean;
  drain?: string | null;
  partial?: boolean;
  unhealthy?: boolean;
  workspaceStatusChecked?: boolean;
};
export type LayerfsUnmountResult = {
  unmounted: boolean;
  stillMounted?: boolean;
  alreadyMissing?: boolean;
  cliCode?: LayerfsCliCode;
  cliDetailCode?: string;
  cliPhase?: string;
  exitCode?: number;
  errorClass?: WorkspaceSetupErrorClass;
  detail?: string;
};
export type LayerfsBranchInspectResult = {
  exists: boolean;
  project: string;
  branch: string;
  branchId?: string | null;
  headCommit?: string | null;
  baseLayer?: string | null;
  forkedFrom?: string | null;
  root?: string | null;
};
export type LayerfsCommitInBranchResult = {
  project: string;
  commit: string;
  branch: string;
  found: boolean;
  isAncestor: boolean;
  matchedCommit?: string | null;
  cliDetailCode?: string | null;
  branchHeadCommit?: string | null;
};
export type LayerfsMountHolderRecord = {
  operation: string;
  kind?: string | null;
  scopeKind?: string | null;
  scopeId?: string | null;
  projectId?: string | null;
  project?: string | null;
  branch?: string | null;
  workspace?: string | null;
  sandbox?: string | null;
  machine?: string | null;
  ownerRuntime?: string | null;
  ownerBoot?: string | null;
  liveness?: string | null;
  status?: string | null;
  uncertain?: boolean;
  safe?: boolean;
  legacy?: boolean;
  phase?: string | null;
  machineIncarnation?: string | null;
  sandboxGeneration?: string | null;
  reason?: string | null;
};
export type LayerfsRepairMountHoldersResult = {
  action: "preview" | "settle" | "release";
  project: string;
  branch: string | null;
  branchId?: string | null;
  total?: number;
  liveCount?: number;
  uncertainCount?: number;
  holders: LayerfsMountHolderRecord[];
  nextCursor: string | null;
  applied?: boolean;
  operation?: string | null;
  status?: string | null;
};
export type LayerfsBranchForkResult = {
  branch: string;
  branchId?: string | null;
  commit: string | null;
  base: string | null;
  forkedFrom?: string | null;
  outcome: "forked" | "exists";
};
export type LayerfsDiffHunk = {
  op: string;
  text: string;
};
export type LayerfsDiffItem = {
  path: string;
  change?: string;
  type?: string;
  content?: boolean;
  metadata?: boolean;
  metadata_fields?: string[] | null;
  identity?: boolean;
  hunks?: LayerfsDiffHunk[];
  hunks_omitted?: boolean;
  no_text?: "binary" | "too_large" | null;
};
export type LayerfsBranchDiffResult = {
  from: string | null;
  to: string | null;
  fromRoot?: string | null;
  toRoot?: string | null;
  items: LayerfsDiffItem[];
  nextCursor: string | null;
};
export type LayerfsMergeConflict = {
  path: string;
  kind?: string;
  detail?: string;
};
export type LayerfsBranchMergeResult =
  | {
      status: "merged" | "fast_forward" | "unchanged";
      branch: string;
      commit: string | null;
      parent?: string | null;
      secondParent?: string | null;
      sourceHead?: string;
      mergeBase?: string | null;
      overwritten: string[];
      overwrittenCount: number;
      remounted?: boolean;
      remountError?: string;
    }
  | {
      status: "conflict";
      branch: string;
      mergeBase?: string | null;
      paths: string[];
      total: number;
      conflicts: LayerfsMergeConflict[];
      truncated?: boolean;
    };
export type LayerfsBranchPublishResult = {
  branch: string;
  commit: string | null;
  previous: string | null;
  outcome: "published" | "unchanged";
};
export type LayerfsBranchRemoveResult = {
  removed: boolean;
  branch: string;
  alreadyMissing?: boolean;
};
export type LayerfsSnapshotEntry = string | { name?: string; path?: string; kind?: string; type?: string; size?: number; mode?: number };
export type LayerfsSnapshotReadResult =
  | { kind: "file"; path: string; text?: string; binary?: boolean; size?: number; nextLine?: number | null }
  | { kind: "list"; path: string; entries: LayerfsSnapshotEntry[]; nextCursor: string | null }
  | { kind: "stat"; path: string; type?: string; size?: number; mode?: number };
export type InlineLayerfsCommit =
  | { kind: "ok"; status: Extract<LayerfsCommitStatus, "committed" | "unchanged" | "unknown">; committed: boolean; commit: string | null; timing?: LayerfsCommitTiming }
  | { kind: "error"; status: Extract<LayerfsCommitStatus, "failed" | "unknown">; error: "persistence_failed" | "sandbox_unavailable" | "workspace_quota" | "operation_unknown"; issues?: CommitFailure; timing?: LayerfsCommitTiming };
export const workspaceRootFor = (storage: WorkspaceStorageKind): string => storage === "layerfs" ? WORKSPACE_ROOT : SCRATCH_ROOT;
export const SANDBOX_FAILURES = [
  "sandbox_unavailable", "path_denied", "not_found", "is_directory", "not_a_directory", "binary_file", "too_large", "output_limit",
  "skill_deps_install_failed", "skill_markdown_missing", "skill_too_many_files", "skill_too_large", "file_too_large", "files_too_large", "skill_binary_file",
  "workspace_quota", "workspace_setup_failed", "shared_submount_capacity", "persistence_failed", "operation_unknown", "operation_aborted", "operation_expired", "operation_conflict", "workspace_conflict", "blob_corrupt",
  "offset_out_of_range", "edit_not_found", "edit_ambiguous", "edit_overlap", "permission_denied", "readonly_workspace", "layerfs_unconfigured", "invalid_request", "sandbox_error",
] as const;
export type SandboxFailure = typeof SANDBOX_FAILURES[number];
export const sandboxFailure = (error: unknown): SandboxFailure => {
  const code = error instanceof Error ? error.message.split(":")[0] : undefined;
  return SANDBOX_FAILURES.find(item => item === code) ?? "sandbox_error";
};
const UNEXPECTED_SANDBOX_FAILURES = new Set<SandboxFailure>(["sandbox_error", "sandbox_unavailable", "workspace_setup_failed", "persistence_failed", "blob_corrupt", "operation_unknown"]);
export const isUnexpectedSandboxFailure = (code: SandboxFailure): boolean => UNEXPECTED_SANDBOX_FAILURES.has(code);

export const WORKSPACE_SETUP_STEPS = ["prepare", "home", "machine", "connect", "attach", "project", "branch", "mount", "verify"] as const;
export const WORKSPACE_SETUP_SUBSTEPS = ["branch_fork", "branch_get", "branch_baseline_get", "commit_get"] as const;
export const WORKSPACE_SETUP_ERROR_CLASSES = [
  "timeout", "signaled", "binary_missing", "fs_permission", "fs_not_found", "fs_io",
  "mount_not_present", "fuse_error", "network_error", "invalid_json", "nonzero_exit",
  "cli_unavailable", "cli_auth", "cli_not_found", "cli_conflict", "cli_busy",
  "cli_invalid_input", "cli_cancelled", "cli_quota", "cli_precondition", "cli_internal", "cli_other", "unknown",
] as const;
export const WORKSPACE_SETUP_CONNECTION_STEPS = ["store", "transport", "auth", "r2", "bucket", "bootstrap", "metadata", "probe", "other"] as const;
export const LAYERFS_CLI_CODES = [
  "Denied",
  "NotFound",
  "Exists",
  "InUse",
  "MountsActive",
  "Busy",
  "Unresolved",
  "Conflict",
  "Dirty",
  "Capacity",
  "InvalidInput",
  "Unsupported",
  "Unavailable",
  "Stopped",
  "Failed",
  "Unknown",
] as const;
export const WORKSPACE_SETUP_CLI_PHASES = [
  "admission",
  "binding",
  "bind_snapshot",
  "bind_root",
  "bind_open",
  "attach",
  "attach_writeback",
  "owner_submission",
  "history",
  "registry",
  "kernel",
  "kernel_teardown",
  "mount_ending",
  "other",
] as const;

export const WorkspaceSetupStepSchema = Type.Enum(WORKSPACE_SETUP_STEPS);
export const WorkspaceSetupSubStepSchema = Type.Enum(WORKSPACE_SETUP_SUBSTEPS);
export const WorkspaceSetupLastCompletedStepSchema = Type.Enum(["none", ...WORKSPACE_SETUP_STEPS] as const);
export const WorkspaceSetupErrorClassSchema = Type.Enum(WORKSPACE_SETUP_ERROR_CLASSES);
export const WorkspaceSetupConnectionStepSchema = Type.Enum(WORKSPACE_SETUP_CONNECTION_STEPS);
export const WorkspaceSetupCliPhaseSchema = Type.Enum(WORKSPACE_SETUP_CLI_PHASES);
export const WorkspaceSetupStepTimingSchema = Type.Object({
  step: WorkspaceSetupStepSchema,
  status: Type.Enum(["ok", "failed", "skipped"] as const),
  ms: Type.Integer({ minimum: 0, maximum: 3_600_000 }),
}, { additionalProperties: false });

export const SharedSubmountCapacitySchema = Type.Object({
  used: Type.Integer({ minimum: 0 }),
  limit: Type.Integer({ minimum: 1 }),
  submountsUsed: Type.Integer({ minimum: 0 }),
  submountsLimit: Type.Integer({ minimum: 1 }),
  parentMounts: Type.Literal(1),
}, { additionalProperties: false });
export type SharedSubmountCapacity = Static<typeof SharedSubmountCapacitySchema>;

export function assertSharedSubmountCapacity(count: number): void {
  if (count < LAYERFS_MAX_SHARED_SUBMOUNTS) return;
  const issue: SharedSubmountCapacity = {
    used: 1 + count, limit: LAYERFS_HOST_MAX_WORKSPACES,
    submountsUsed: count, submountsLimit: LAYERFS_MAX_SHARED_SUBMOUNTS, parentMounts: 1,
  };
  throw new Error("shared_submount_capacity:" + JSON.stringify(issue));
}

export const WorkspaceSetupFailureSchema = Type.Object({
  failedStep: WorkspaceSetupStepSchema,
  subStep: Type.Optional(WorkspaceSetupSubStepSchema),
  lastCompletedStep: WorkspaceSetupLastCompletedStepSchema,
  errorClass: WorkspaceSetupErrorClassSchema,
  cliCode: Type.Optional(Type.Enum(LAYERFS_CLI_CODES)),
  cliDetailCode: Type.Optional(Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$" })),
  cliPhase: Type.Optional(WorkspaceSetupCliPhaseSchema),
  cleanupFailed: Type.Optional(Type.Boolean()),
  stillMounted: Type.Optional(Type.Boolean()),
  cleanupCliCode: Type.Optional(Type.Enum(LAYERFS_CLI_CODES)),
  connectionStep: Type.Optional(WorkspaceSetupConnectionStepSchema),
  exitCode: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
  signal: Type.Optional(Type.String({ pattern: "^SIG[A-Z0-9]{1,12}$" })),
  ms: Type.Integer({ minimum: 0, maximum: 3_600_000 }),
  steps: Type.Array(WorkspaceSetupStepTimingSchema, { maxItems: 10 }),
}, { additionalProperties: false });

export type WorkspaceSetupStep = typeof WORKSPACE_SETUP_STEPS[number];
export type WorkspaceSetupSubStep = typeof WORKSPACE_SETUP_SUBSTEPS[number];
export type WorkspaceSetupErrorClass = typeof WORKSPACE_SETUP_ERROR_CLASSES[number];
export type WorkspaceSetupConnectionStep = typeof WORKSPACE_SETUP_CONNECTION_STEPS[number];
export type WorkspaceSetupCliPhase = typeof WORKSPACE_SETUP_CLI_PHASES[number];
export type WorkspaceSetupFailure = Static<typeof WorkspaceSetupFailureSchema>;

export const COMMIT_FAILURE_STAGES = [
  "commit_prepare",
  "commit_cli",
  "commit_parse",
  "commit_timeout",
  "persist_store",
  "persist_unknown",
] as const;
export const COMMIT_ERROR_CLASSES = [
  "quota_exceeded",
  "payload_too_large",
  "gateway_unavailable",
  "cli_busy",
  "cli_conflict",
  "cli_invalid_input",
  "cli_rejected",
  "cli_stopped",
  "cli_outcome_unknown",
  "cli_timeout",
  "oom_killed",
  "process_killed",
  "no_space",
  "spawn_failed",
  "nonzero_exit",
  "invalid_json",
  "container_unavailable",
  "unknown",
] as const;
export const COMMIT_CLI_PHASES = [
  "admission",
  "binding",
  "uptodate",
  "capture",
  "begin",
  "construct",
  "finish",
  "validate",
  "publish",
  "install",
  "drain",
  "history",
  "kernel",
  "teardown",
  "receive",
  "other",
] as const;

export const CommitFailureSchema = Type.Object({
  stage: Type.Enum(COMMIT_FAILURE_STAGES),
  errorClass: Type.Enum(COMMIT_ERROR_CLASSES),
  cliCode: Type.Optional(Type.Enum(LAYERFS_CLI_CODES)),
  cliDetailCode: Type.Optional(Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$" })),
  cliPhase: Type.Optional(Type.Enum(COMMIT_CLI_PHASES)),
  attempted: Type.Optional(Type.Boolean()),
  oomKilled: Type.Optional(Type.Boolean()),
  exitCode: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
  signal: Type.Optional(Type.String({ pattern: "^SIG[A-Z0-9]{1,12}$" })),
  quotaRejected: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
  ms: Type.Integer({ minimum: 0, maximum: 3_600_000 }),
}, { additionalProperties: false });

export type CommitFailureStage = typeof COMMIT_FAILURE_STAGES[number];
export type CommitErrorClass = typeof COMMIT_ERROR_CLASSES[number];
export type LayerfsCliCode = typeof LAYERFS_CLI_CODES[number];
export type CommitCliPhase = typeof COMMIT_CLI_PHASES[number];
export type CommitFailure = Static<typeof CommitFailureSchema>;

export const LayerfsMountHolderSummarySchema = Type.Object({
  operation: Type.Optional(Type.String()),
  op: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  entity: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  kind: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  scopeKind: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  scopeId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  project: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  projectId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  ownerRuntime: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  ownerBoot: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  machineIncarnation: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  sandboxGeneration: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  legacy: Type.Optional(Type.Boolean()),
  workspace: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  sandbox: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  machine: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  branch: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  liveness: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  status: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  uncertain: Type.Optional(Type.Boolean()),
  safe: Type.Optional(Type.Boolean()),
  phase: Type.Optional(Type.Union([Type.String(), Type.Null()])),
}, { additionalProperties: false });

export const LayerfsCliFailureSchema = Type.Object({
  command: Type.Optional(Type.String({ maxLength: 64 })),
  errorClass: Type.Enum(WORKSPACE_SETUP_ERROR_CLASSES),
  cliCode: Type.Optional(Type.Enum(LAYERFS_CLI_CODES)),
  cliDetailCode: Type.Optional(Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$" })),
  cliPhase: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  exitCode: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
  signal: Type.Optional(Type.String({ pattern: "^SIG[A-Z0-9]{1,12}$" })),
  stillMounted: Type.Optional(Type.Boolean()),
  detail: Type.Optional(Type.String({ maxLength: 1000 })),
  conflict: Type.Optional(Type.Object({
    kind: Type.Optional(Type.String()),
    target: Type.Optional(Type.String()),
    reason: Type.Optional(Type.String()),
  }, { additionalProperties: true })),
  holders: Type.Optional(Type.Array(LayerfsMountHolderSummarySchema, { maxItems: 50 })),
}, { additionalProperties: false });

export type LayerfsMountHolderSummary = Static<typeof LayerfsMountHolderSummarySchema>;
export type LayerfsCliFailure = Static<typeof LayerfsCliFailureSchema>;

function extractTaggedSandboxIssue<T>(
  prefixes: readonly string[],
  parse: (raw: unknown) => T | undefined,
  error: unknown,
  issues?: unknown,
): T | undefined {
  if (issues !== undefined) return parse(issues);
  if (error instanceof SandboxError && error.issues !== undefined) return parse(error.issues);
  if (!(error instanceof Error)) return undefined;
  const idx = error.message.indexOf(":");
  if (idx <= 0 || !prefixes.includes(error.message.slice(0, idx))) return undefined;
  const raw = error.message.slice(idx + 1).trim();
  if (!raw.startsWith("{")) return undefined;
  try { return parse(JSON.parse(raw)); } catch { return undefined; }
}

export const extractSharedSubmountCapacity = (error: unknown, issues?: unknown): SharedSubmountCapacity | undefined =>
  extractTaggedSandboxIssue(["shared_submount_capacity"], raw => Check(SharedSubmountCapacitySchema, raw) ? raw : undefined, error, issues);

export const parseWorkspaceSetupFailure = (raw: unknown): WorkspaceSetupFailure | undefined =>
  Check(WorkspaceSetupFailureSchema, raw) ? raw : undefined;

export const extractWorkspaceSetupFailure = (error: unknown, issues?: unknown): WorkspaceSetupFailure | undefined =>
  extractTaggedSandboxIssue(["workspace_setup_failed"], parseWorkspaceSetupFailure, error, issues);

export const parseCommitFailure = (raw: unknown): CommitFailure | undefined =>
  Check(CommitFailureSchema, raw) ? raw : undefined;

export const extractCommitFailure = (error: unknown, issues?: unknown): CommitFailure | undefined =>
  extractTaggedSandboxIssue(["persistence_failed", "workspace_quota", "operation_unknown"], parseCommitFailure, error, issues);

export const parseLayerfsCliFailure = (raw: unknown): LayerfsCliFailure | undefined =>
  Check(LayerfsCliFailureSchema, raw) ? raw : undefined;

export const extractLayerfsCliFailure = (error: unknown, issues?: unknown): LayerfsCliFailure | undefined =>
  extractTaggedSandboxIssue(["workspace_conflict", "persistence_failed", "not_found", "permission_denied", "operation_unknown"], parseLayerfsCliFailure, error, issues);

export const workspaceSetupDiagDetail = (setup: WorkspaceSetupFailure): Record<string, string | number> => ({
  failedStep: setup.failedStep,
  ...(setup.subStep ? { subStep: setup.subStep } : {}),
  lastCompletedStep: setup.lastCompletedStep,
  errorClass: setup.errorClass,
  mountMs: setup.ms,
  completedSteps: setup.steps.filter(s => s.status === "ok").map(s => s.step).join(",") || "none",
  ...(setup.cliCode ? { cliCode: setup.cliCode } : {}),
  ...(setup.cliDetailCode ? { cliDetailCode: setup.cliDetailCode } : {}),
  ...(setup.cliPhase ? { cliPhase: setup.cliPhase } : {}),
  ...(setup.connectionStep ? { connectionStep: setup.connectionStep } : {}),
  ...(setup.exitCode !== undefined ? { exitCode: setup.exitCode } : {}),
  ...(setup.signal ? { signal: setup.signal } : {}),
});

export const commitFailureDiagDetail = (commit: CommitFailure): Record<string, string | number | boolean> => ({
  commitStage: commit.stage,
  commitErrorClass: commit.errorClass,
  commitMs: commit.ms,
  ...(commit.cliCode ? { cliCode: commit.cliCode } : {}),
  ...(commit.cliDetailCode ? { cliDetailCode: commit.cliDetailCode } : {}),
  ...(commit.cliPhase ? { cliPhase: commit.cliPhase } : {}),
  ...(commit.attempted !== undefined ? { attempted: commit.attempted } : {}),
  ...(commit.oomKilled !== undefined ? { oomKilled: commit.oomKilled } : {}),
  ...(commit.exitCode !== undefined ? { exitCode: commit.exitCode } : {}),
  ...(commit.signal ? { signal: commit.signal } : {}),
  ...(commit.quotaRejected !== undefined ? { quotaRejected: commit.quotaRejected } : {}),
});

export const isLoggableSandboxFailure = (code: SandboxFailure, error?: unknown, issues?: unknown): boolean =>
  isUnexpectedSandboxFailure(code) || (code === "workspace_quota" && Boolean(extractCommitFailure(error, issues)));

function formatCommitTokens(commit: CommitFailure): string {
  const parts = [`阶段=${commit.stage}`, `分类=${commit.errorClass}`];
  if (commit.cliCode) parts.push(`CLI码=${commit.cliCode}`);
  if (commit.cliDetailCode) parts.push(`CLI详情码=${commit.cliDetailCode}`);
  if (commit.cliPhase) parts.push(`提交段=${commit.cliPhase}`);
  if (commit.attempted !== undefined) parts.push(`已投递=${commit.attempted ? "true" : "false"}`);
  if (commit.oomKilled) parts.push("OOM=true");
  if (commit.quotaRejected !== undefined) parts.push(`配额拒绝=${commit.quotaRejected}`);
  if (commit.exitCode !== undefined) parts.push(`退出码=${commit.exitCode}`);
  if (commit.signal) parts.push(`信号=${commit.signal}`);
  parts.push(`耗时=${commit.ms}ms`);
  return `（${parts.join("，")}）`;
}

const SHARED_SUBMOUNT_RECOVERY = '请用 subagent(action="reclaim", id="…") 回收已完成任务的共享分支或快照，或在派发时显式传入 sandboxPlacement="isolated" 使用独立容器。';

export const SANDBOX_FAILURE_MESSAGES: Record<SandboxFailure, string> = {
  shared_submount_capacity: `当前容器的 LayerFS 共享子挂载已达上限，未创建分支或子任务。${SHARED_SUBMOUNT_RECOVERY}`,
  workspace_quota: "操作被拒绝：/scratch 归档单次非缓存内容最多 32MiB / 5000 个文件且禁符号链接（写入单文件上限 10MiB）；临时大文件、下载或含软链目录请放 /tmp，大交付物放 /out 或 r2://；容器已重置，未提交变更已丢弃。",
  workspace_setup_failed: "工作区准备或挂载失败，命令尚未执行；未产生命令执行副作用，可稍后重试或检查工作区存储状态。",
  persistence_failed: "命令已执行，但持久化失败；文件变更未确认，不能当作成功，也不要盲目重跑有副作用的命令。",
  operation_unknown: "命令执行状态未知，系统不会自动重新运行；请先检查外部副作用与已提交文件，不要盲目重试有副作用的命令。",
  operation_aborted: "工作区操作已中止，未提交的容器改动已取消或丢弃。",
  operation_expired: "该操作早已执行，详细结果已过期；不会重新运行。",
  operation_conflict: "同一个操作ID不能执行不同参数。",
  workspace_conflict: "工作区状态冲突，请重试。",
  blob_corrupt: "文件校验失败，操作未提交。",
  sandbox_unavailable: "沙箱容器暂时起不来，请稍后再试；一直不行就告诉主人。",
  path_denied: `路径只能在 ${SCRATCH_ROOT}、${WORKSPACE_ROOT} 或 ${OUT_ROOT} 下，也不能经符号链接指到外面。`,
  not_found: "文件或目录不存在；若是目录或不确定文件名，请先用 r2_list（r2://）或 bash 的 ls（容器路径）列出目录，禁止反复猜测文件名。",
  is_directory: "这是目录；容器路径用 bash 的 ls 查看，r2:// 持久目录用 r2_list({prefix}) 列出内容。",
  not_a_directory: "工作目录不存在或不是目录。",
  binary_file: "这是非图片二进制文件；可以用 bash（file、xxd 等）查看。",
  too_large: "文件超过 10 MiB；用 bash 的 head、tail、grep 分段查看。",
  output_limit: "输出超出限制。",
  skill_deps_install_failed: "技能 npm 依赖安装失败。",
  skill_markdown_missing: "技能目录缺少 SKILL.md。",
  skill_too_many_files: "技能目录文件数超过上限。",
  skill_too_large: "SKILL.md 超过大小上限。",
  file_too_large: "技能附件超过单文件大小上限。",
  files_too_large: "技能附件总大小超过上限。",
  skill_binary_file: "技能目录仅允许 UTF-8 文本文件，禁止二进制或 NUL 字节。",
  offset_out_of_range: "offset 超过了文件总行数。",
  edit_not_found: "有一处 oldText 在文件里找不到；先 read 确认原文（含空白与缩进）。",
  edit_ambiguous: "有一处 oldText 在文件里出现不止一次；带上更多上下文让它唯一。",
  edit_overlap: "几处 edits 互相重叠；合并成一处。",
  permission_denied: "没有权限。",
  readonly_workspace: "当前工作区为只读快照，禁止写入或修改文件。",
  layerfs_unconfigured: "持久化 LayerFS 存储尚未完成绑定或密钥配置。",
  invalid_request: "参数无效。",
  sandbox_error: "沙箱返回了意外错误。",
};

function formatCliFailureTokens(cli: LayerfsCliFailure): string {
  const parts = [`分类=${cli.errorClass}`];
  if (cli.command) parts.unshift(`命令=${cli.command}`);
  if (cli.cliCode) parts.push(`CLI码=${cli.cliCode}`);
  if (cli.cliDetailCode) parts.push(`CLI详情码=${cli.cliDetailCode}`);
  if (cli.cliPhase) parts.push(`阶段=${cli.cliPhase}`);
  if (cli.stillMounted !== undefined) parts.push(`仍在挂载=${cli.stillMounted ? "true" : "false"}`);
  if (cli.conflict?.kind || cli.conflict?.reason) {
    parts.push(`冲突=${[cli.conflict.kind, cli.conflict.reason].filter(Boolean).join(":")}`);
  }
  if (cli.holders?.length) {
    parts.push(`持有者数=${cli.holders.length}`, `holders=${JSON.stringify(cli.holders)}`);
  }
  if (cli.exitCode !== undefined) parts.push(`退出码=${cli.exitCode}`);
  if (cli.signal) parts.push(`信号=${cli.signal}`);
  const summary = `（${parts.join("，")}）`;
  return cli.detail ? `${summary} ${cli.detail}` : summary;
}

export function formatSandboxFailure(code: SandboxFailure, error?: unknown, extraIssues?: unknown): string {
  const base = `${code}：${SANDBOX_FAILURE_MESSAGES[code]}`;
  if (code === "shared_submount_capacity") {
    const usage = extractSharedSubmountCapacity(error, extraIssues);
    if (!usage) return base;
    return `${base}（挂载总数 ${usage.used}/${usage.limit}，父挂载 ${usage.parentMounts}，未回收的共享分支和快照 ${usage.submountsUsed}/${usage.submountsLimit}）`;
  }
  if (code === "workspace_setup_failed") {
    const setup = extractWorkspaceSetupFailure(error, extraIssues);
    if (!setup) return base;
    const parts = [`步骤=${setup.failedStep}`];
    if (setup.subStep) parts.push(`子步骤=${setup.subStep}`);
    parts.push(`最后完成=${setup.lastCompletedStep}`, `分类=${setup.errorClass}`);
    if (setup.cliCode) parts.push(`CLI码=${setup.cliCode}`);
    if (setup.cliDetailCode) parts.push(`CLI详情码=${setup.cliDetailCode}`);
    if (setup.cliPhase) parts.push(`阶段=${setup.cliPhase}`);
    if (setup.connectionStep) parts.push(`连接阶段=${setup.connectionStep}`);
    if (setup.exitCode !== undefined) parts.push(`退出码=${setup.exitCode}`);
    if (setup.signal) parts.push(`信号=${setup.signal}`);
    parts.push(`耗时=${setup.ms}ms`);
    if (setup.cliCode === "Capacity" || setup.cliDetailCode === "Capacity" || setup.errorClass === "cli_quota") {
      const reason = setup.failedStep === "mount"
        ? `当前容器的 LayerFS 守护进程已用尽工作区挂载槽位。该限制与 R2 存储字节配额无关。${SHARED_SUBMOUNT_RECOVERY}`
        : "LayerFS 在准备工作区时触发配额限制，请按失败步骤核查具体限额。";
      return `${code}：命令尚未执行。${reason}（${parts.join("，")}）`;
    }
    return `${base}（${parts.join("，")}）`;
  }
  if (code === "workspace_quota") {
    const commit = extractCommitFailure(error, extraIssues);
    if (commit) {
      return `workspace_quota：命令已执行，但持久存储因配额或容量上限拒绝提交（文件变更未确认落盘）；请先清理无用文件、释放空间或触发回收，不要盲目重跑有副作用的命令。${formatCommitTokens(commit)}`;
    }
    const rawDetail = error instanceof Error && error.message.includes(":")
      ? error.message.slice(error.message.indexOf(":") + 1, 1800)
      : error instanceof SandboxError && error.issues !== undefined
        ? JSON.stringify(error.issues).slice(0, 1800)
        : extraIssues !== undefined
          ? JSON.stringify(extraIssues).slice(0, 1800)
          : "";
    return rawDetail ? `${base}\n${rawDetail}` : base;
  }
  if (code === "persistence_failed") {
    const commit = extractCommitFailure(error, extraIssues);
    if (commit) return `${base}${formatCommitTokens(commit)}`;
    const cli = extractLayerfsCliFailure(error, extraIssues);
    return cli ? `${base}${formatCliFailureTokens(cli)}` : base;
  }
  if (code === "workspace_conflict" || code === "not_found" || code === "permission_denied") {
    const cli = extractLayerfsCliFailure(error, extraIssues);
    return cli ? `${base}${formatCliFailureTokens(cli)}` : base;
  }
  if (code === "operation_unknown") {
    const commit = extractCommitFailure(error, extraIssues);
    if (commit) {
      return `operation_unknown：命令已执行，但工作区提交结果未知（提交请求可能已部分上传、中断或超时，系统不会自动重跑）；请先重启/核对已提交文件与外部副作用，严禁盲目重试有副作用的命令。${formatCommitTokens(commit)}`;
    }
    const cli = extractLayerfsCliFailure(error, extraIssues);
    if (cli) return `${base}${formatCliFailureTokens(cli)}`;
  }
  return base;
}

export type CancelConfirmation = "confirmed" | "unknown";
export type WorkspaceCancelStage = "queued" | "setup" | "executing" | "committing" | "committed" | "idle";
export type WorkspaceCancelStatus =
  | "aborted_confirmed"
  | "abort_requested_unknown"
  | "committing"
  | "already_committed"
  | "nothing_running";
export type WorkspaceOperationCancellation = {
  operationId: string;
  stage: WorkspaceCancelStage;
  status: WorkspaceCancelStatus;
  confirmation: CancelConfirmation;
  mayHaveSideEffects: boolean;
  resetPerformed?: boolean;
  detail?: string;
};
export type WorkspaceCancelSummary = {
  matched: number;
  preventedQueued: number;
  abortedInFlight: number;
  confirmed: CancelConfirmation;
  status: WorkspaceCancelStatus;
  mayHaveSideEffects: boolean;
  committingIds: string[];
  committedIds: string[];
  operations: WorkspaceOperationCancellation[];
};
export type AbortExecResult = { status: "killed" | "exited" | "not_started" | "not_found" | "still_running"; confirmed: boolean };
export type ExportedOutput = { path: string; name: string; bytes: number };
export type ScratchStamp = { empty: boolean; signature: string; totalBytes?: number; fileCount?: number; overLimit?: boolean };
export type ExecResult = { stdout: string; stderr: string; code: number | null; timedOut: boolean; aborted?: boolean; truncated: boolean; oomKilled?: boolean; outputs?: ExportedOutput[]; outFiles?: SkillOutputMeta[]; outError?: string; scratch?: ScratchStamp };
export type ReadResult = { text: string; startLine: number; endLine: number; totalLines: number } | { kind: "image"; data: string; mimeType: string };
type RuntimeFile = { path: string; sha256: string; bytes: number; mode: number };
export type RuntimeSnapshot = { files: RuntimeFile[]; directories: string[]; totalBytes: number };
export class SandboxError extends Error { constructor(code: string, readonly issues?: unknown) { super(code); } }
export type FileEdit = { oldText: string; newText: string };
type SkillOutputMeta = { path: string; bytes: number; sha256: string };
export type SkillExecResult = Omit<ExecResult, "outputs"> & { outputs: SkillOutputMeta[] };
export type SkillDirFile = { path: string; bytes: number; sha256: string; text: string };
export type SkillDirPackage = { files: SkillDirFile[]; packageHash: string };

export function submountRootOf(raw: string): string | undefined {
  if (!LAYERFS_SUBMOUNT_PATH_RE.test(raw)) return undefined;
  const thirdSlash = raw.indexOf("/", SUBMOUNT_ROOT_PREFIX.length + 1);
  return thirdSlash === -1 ? raw : raw.slice(0, thirdSlash);
}
export function relativeSandboxPath(raw: string): string {
  const subRoot = submountRootOf(raw);
  const relative = raw.startsWith(`${SCRATCH_ROOT}/`)
    ? raw.slice(SCRATCH_ROOT.length + 1)
    : raw.startsWith(`${WORKSPACE_ROOT}/`)
      ? raw.slice(WORKSPACE_ROOT.length + 1)
      : subRoot && raw.startsWith(`${subRoot}/`)
        ? raw.slice(subRoot.length + 1)
        : raw;
  if (!relative || relative.length > 1024 || relative.includes("\\") || relative.includes("\0") || relative.startsWith("/") || relative.split("/").some(p => !p || p === "." || p === "..")) throw new Error("path_denied");
  return relative;
}
export function sandboxPath(raw: string, root: string = SCRATCH_ROOT, allowedRoots: readonly string[] = [root, OUT_ROOT]): string {
  if (raw.includes("\0")) throw new Error("invalid_request");
  const parts: string[] = [];
  for (const part of (raw.startsWith("/") ? raw : `${root}/${raw}`).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.pop()) throw new Error("path_denied"); continue; }
    parts.push(part);
  }
  const normalized = "/" + parts.join("/");
  if (!allowedRoots.some(allowed => normalized === allowed || normalized.startsWith(allowed + "/"))) throw new Error("path_denied");
  return normalized;
}
export function tailUtf8Stream(text: string, maxBytes: number, streamLabel: "stdout" | "stderr"): string {
  if (!text || maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const maxMarkerBytes = Buffer.byteLength(`[${streamLabel} 前 ${buf.length} 字节已省略]\n`, "utf8");
  if (maxBytes <= maxMarkerBytes) {
    let start = Math.max(0, buf.length - maxBytes);
    while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
    return buf.subarray(start).toString("utf8");
  }
  const avail = maxBytes - maxMarkerBytes;
  let start = Math.max(1, buf.length - avail);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return `[${streamLabel} 前 ${start} 字节已省略]\n${buf.subarray(start).toString("utf8")}`;
}

export function formatBashOutput(input: { stdout: string; stderr: string; exported?: string; status?: string }, maxBytes = BASH_OUTPUT_MAX_BYTES): string {
  const tailText = [input.exported, input.status].filter(Boolean).join("\n");
  if (!input.stdout && !input.stderr && !tailText) return "(no output)";
  const hasOut = Boolean(input.stdout), hasErr = Boolean(input.stderr), hasTail = Boolean(tailText);
  const partCount = Number(hasOut) + Number(hasErr) + Number(hasTail);
  const overheadBytes = Buffer.byteLength(tailText, "utf8") + (hasErr ? Buffer.byteLength("[stderr]\n", "utf8") : 0) + Math.max(0, partCount - 1);
  const streamBudget = Math.max(0, maxBytes - overheadBytes);
  let outBudget = 0, errBudget = 0;
  if (hasOut && hasErr) {
    const outBytes = Buffer.byteLength(input.stdout, "utf8"), errBytes = Buffer.byteLength(input.stderr, "utf8");
    if (outBytes + errBytes <= streamBudget) { outBudget = outBytes; errBudget = errBytes; }
    else {
      const half = Math.floor(streamBudget / 2);
      if (outBytes <= half) { outBudget = outBytes; errBudget = streamBudget - outBytes; }
      else if (errBytes <= half) { errBudget = errBytes; outBudget = streamBudget - errBytes; }
      else { outBudget = half; errBudget = streamBudget - half; }
    }
  } else if (hasOut) outBudget = streamBudget;
  else if (hasErr) errBudget = streamBudget;
  const outText = tailUtf8Stream(input.stdout, outBudget, "stdout"), errText = tailUtf8Stream(input.stderr, errBudget, "stderr");
  return [outText, errText ? `[stderr]\n${errText}` : "", tailText].filter(Boolean).join("\n") || "(no output)";
}

export function applyTextEdits(content: string, edits: FileEdit[]): { content: string; replaced: number } {
  if (!edits.length || edits.some(e => !e.oldText)) throw new SandboxError("invalid_request");
  const spans = edits.map(({ oldText, newText }) => {
    const at = content.indexOf(oldText);
    if (at < 0) throw new SandboxError("edit_not_found");
    if (content.indexOf(oldText, at + 1) >= 0) throw new SandboxError("edit_ambiguous");
    return { at, end: at + oldText.length, newText };
  }).sort((a, b) => a.at - b.at);
  if (spans.some((s, i) => i > 0 && s.at < spans[i - 1]!.end)) throw new SandboxError("edit_overlap");
  let result = "", cursor = 0;
  for (const s of spans) { result += content.slice(cursor, s.at) + s.newText; cursor = s.end; }
  return { content: result + content.slice(cursor), replaced: spans.length };
}

export function normalizeGroupWorkspace(raw: string): string {
  const stripped = raw.startsWith("qq:") ? raw.slice(3) : raw;
  if (!/^group:[1-9][0-9]{0,19}$/.test(stripped)) throw new SandboxError("invalid_request");
  return stripped;
}

export function normalizeToolPath(raw: string): string {
  if (raw.includes("\0") || !raw.trim()) throw new Error("invalid_request");
  if (raw.startsWith("/")) {
    const subRoot = submountRootOf(raw);
    return sandboxPath(raw, SCRATCH_ROOT, [SCRATCH_ROOT, WORKSPACE_ROOT, OUT_ROOT, ...(subRoot ? [subRoot] : [])]);
  }
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.pop()) throw new Error("path_denied"); continue; }
    parts.push(part);
  }
  return parts.length ? parts.join("/") : ".";
}

export interface SandboxClient {
  readBlob(path: string): Promise<Uint8Array>;
  readSkillDir?(path: string): Promise<SkillDirPackage>;
  readSkillStateBlob?(relPath: string): Promise<Uint8Array>;
  backupScratch?(): Promise<DirectoryBackupRecord>;
  restoreScratch?(backup: DirectoryBackupRecord): Promise<void>;
  scratchFingerprint?(): Promise<ScratchStamp>;
  readOutBlob?(path: string): Promise<Uint8Array>;
  clearOut?(): Promise<void>;
  restoreCachedDir?(cacheKey: string, targetDir: string): Promise<boolean>;
  saveCachedDir?(cacheKey: string, sourceDir: string): Promise<void>;
  exec(cmd: string, options: { cwd?: string; timeoutMs: number; operationId?: string; signal?: AbortSignal; timing?: boolean; onTiming?: (timing: SandboxOpTiming) => void; layerfsCommitMessage?: string; onLayerfsCommit?: (commit: InlineLayerfsCommit) => void }): Promise<ExecResult>;
  abortExec?(input: { operationId: string; graceMs?: number; killWaitMs?: number }): Promise<AbortExecResult>;
  readFile(path: string, options?: { offset?: number; limit?: number; timing?: boolean; onTiming?: (timing: SandboxOpTiming) => void }): Promise<ReadResult>;
  writeFile(path: string, content: string | Uint8Array, options?: { timing?: boolean; onTiming?: (timing: SandboxOpTiming) => void }): Promise<{ bytes: number }>;
  editFile(path: string, edits: FileEdit[], options?: { timing?: boolean; onTiming?: (timing: SandboxOpTiming) => void }): Promise<{ replaced: number }>;
  materializeSkill?(input: { files: Record<string, string>; revision: string; installNpmDeps?: boolean; depsHash?: string }): Promise<void>;
  execSkillBash?(input: { command: string; timeoutMs: number }): Promise<SkillExecResult>;
  skillStateSnapshot?(): Promise<RuntimeSnapshot>;
  skillStateRestore?(snapshot: RuntimeSnapshot, readBlob: (file: RuntimeFile) => Promise<Uint8Array>): Promise<void>;
  readSkillOutBlob?(path: string): Promise<Uint8Array>;
  clearSkillOut?(): Promise<void>;
  layerfsRefreshStoreCredentials?(config: LayerfsStoreConfig): Promise<void>;
  layerfsMount?(config: LayerfsMountConfig, options?: { signal?: AbortSignal; onMountLockTiming?: (timing: MountLockTiming) => void }): Promise<{ mounted: boolean; path: string; timing?: MountTiming }>;
  layerfsCommit?(message: string, options?: { timing?: boolean; mountName?: string; readOnly?: boolean }): Promise<LayerfsCommitResult>;
  layerfsUnmount?(options?: { mountName?: string; mountPath?: string; discard?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<LayerfsUnmountResult>;
  layerfsBranchStatus?(options: { project?: string; branch: string; mountName?: string; mountPath?: string; skipWorkspaceStatus?: boolean }): Promise<LayerfsBranchStatus>;
  layerfsBranchInspect?(options: { project?: string; branch: string }): Promise<LayerfsBranchInspectResult>;
  layerfsCommitInBranch?(options: { project?: string; commit: string; branch: string }): Promise<LayerfsCommitInBranchResult>;
  layerfsBranchFork?(options: { project?: string; branch: string; forkFrom?: string; baselineCommit?: string; expectedBranchId?: string }): Promise<LayerfsBranchForkResult>;
  layerfsBranchDiff?(options: { project?: string; ref: string; from?: string; path?: string; withPatch?: boolean; compact?: boolean; limit?: number; cursor?: string }): Promise<LayerfsBranchDiffResult>;
  layerfsBranchMerge?(options: { project?: string; into: string; from: string; expected?: string; message?: string }): Promise<LayerfsBranchMergeResult>;
  layerfsBranchPublish?(options: { project?: string; branch: string; expected?: string; at?: string }): Promise<LayerfsBranchPublishResult>;
  layerfsBranchRemove?(options: { project?: string; branch: string }): Promise<LayerfsBranchRemoveResult>;
  layerfsRepairMountHolders?(options: { project?: string; branch?: string; action: "preview" | "settle" | "release"; cursor?: string; limit?: number; operation?: string; force?: boolean; operator?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<LayerfsRepairMountHoldersResult>;
  layerfsRemount?(config: LayerfsMountConfig): Promise<{ mounted: boolean; path: string; timing?: MountTiming }>;
  layerfsSnapshotRead?(options: { project?: string; branch: string; path: string; at?: string; mode?: "read" | "list" | "stat"; line?: number; limit?: number; cursor?: string }): Promise<LayerfsSnapshotReadResult>;
  sandboxStats?(options?: { timeoutMs?: number }): Promise<{ stats?: SandboxDaemonStats; resources?: SandboxResourceSnapshot } | null>;
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }), encoder = new TextEncoder();
export function decodeFileRead(content: Uint8Array, options: NonNullable<Parameters<SandboxClient["readFile"]>[1]> = {}): ReadResult {
  const start = (options.offset ?? 1) - 1;
  if (!Number.isInteger(start) || start < 0 || (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1))) throw new SandboxError("invalid_request");
  const mimeType = imageMime(content);
  if (mimeType) return { kind: "image", data: Buffer.from(content).toString("base64"), mimeType };
  if (content.includes(0)) throw new SandboxError("binary_file");
  const lines = decoder.decode(content).split("\n");
  if (start >= lines.length) throw new SandboxError("offset_out_of_range");
  const end = Math.min(lines.length, start + (options.limit ?? lines.length)), taken: string[] = [];
  for (let at = start, size = 0; at < end && taken.length < 2000; at++) {
    const line = lines[at]!, length = encoder.encode(line).byteLength + 1;
    if (size + length > 50 * 1024) { if (!taken.length) taken.push(decoder.decode(encoder.encode(line).subarray(0, 50 * 1024))); break; }
    taken.push(line); size += length;
  }
  return { text: taken.join("\n"), startLine: start + 1, endLine: start + taken.length, totalLines: lines.length };
}

export type ContainerExitReason =
  | "runtime_signalled"
  | "inactivity_timeout"
  | "oom_killed"
  | "unexpected_exit"
  | "no_container_instance"
  | "container_rate_limited"
  | "unknown";

export type ContainerExitInfo = {
  code: string;
  reason: ContainerExitReason;
  expected: boolean;
  exitCode: number | null;
  signal: string | null;
  summary: string;
  message?: string;
};

const RUNTIME_SIGNAL_RE = /runtime signalled the container to exit:\s*(-?\d+)/i;
const UNEXPECTED_EXIT_RE = /container exited with unexpected exit code:\s*(-?\d+)/i;
const STANDARD_SIGNALS: Record<number, string> = { 130: "SIGINT", 137: "SIGKILL", 139: "SIGSEGV", 143: "SIGTERM" };

function signalForExitCode(code: number): string | null {
  if (code in STANDARD_SIGNALS) return STANDARD_SIGNALS[code]!;
  return code > 128 && code <= 192 ? `SIG${code - 128}` : null;
}

function parseExitCode(error: unknown, rawMessage: string): number | null {
  const fromMessage = RUNTIME_SIGNAL_RE.exec(rawMessage)?.[1] ?? UNEXPECTED_EXIT_RE.exec(rawMessage)?.[1];
  if (fromMessage !== undefined) {
    const parsed = Number(fromMessage);
    if (Number.isInteger(parsed)) return parsed;
  }
  const rawCode = error && typeof error === "object" ? (error as { exitCode?: unknown }).exitCode : undefined;
  return typeof rawCode === "number" && Number.isInteger(rawCode) ? rawCode : null;
}

/** Classify Cloudflare Container monitor() rejections into safe machine codes and expected idle stops. */
export function classifyContainerExit(error: unknown, context: { active?: boolean } = {}): ContainerExitInfo {
  const rawMessage = (error instanceof Error ? error.message : typeof error === "string" ? error : "").trim();
  const message = rawMessage ? (containsSecret(rawMessage) ? "[redacted]" : rawMessage.slice(0, 160)) : undefined;
  const exitCode = parseExitCode(error, rawMessage);
  const signal = exitCode !== null ? signalForExitCode(exitCode) : null;
  const active = Boolean(context.active);
  const msgProp = message ? { message } : {};

  if (/inactivity|idle timeout/i.test(rawMessage)) {
    return { code: "inactivity_timeout", reason: "inactivity_timeout", expected: !active, exitCode, signal, summary: "inactivity_timeout", ...msgProp };
  }
  if (/runtime signalled the container to exit:/i.test(rawMessage)) {
    const code = exitCode !== null ? `runtime_signal_${exitCode}` : "runtime_signalled";
    return { code, reason: "runtime_signalled", expected: !active, exitCode, signal, summary: signal ? `${code} (${signal})` : code, ...msgProp };
  }
  if (/\boom\b|out of memory|exceeded memory/i.test(rawMessage)) {
    return { code: "oom_killed", reason: "oom_killed", expected: false, exitCode, signal: signal ?? "SIGKILL", summary: "oom_killed (OOM)", ...msgProp };
  }
  if (/there is no container instance/i.test(rawMessage)) {
    return { code: "no_container_instance", reason: "no_container_instance", expected: false, exitCode, signal, summary: "no_container_instance", ...msgProp };
  }
  if (/too many containers per second/i.test(rawMessage)) {
    return { code: "container_rate_limited", reason: "container_rate_limited", expected: false, exitCode, signal, summary: "container_rate_limited", ...msgProp };
  }
  if (/container exited with unexpected exit code:/i.test(rawMessage) || exitCode !== null) {
    const code = exitCode !== null ? `exit_${exitCode}` : "unexpected_exit";
    const summary = exitCode === 137 ? "exit_137 (SIGKILL/疑似 OOM)" : signal ? `${code} (${signal})` : code;
    return { code, reason: "unexpected_exit", expected: exitCode === 0, exitCode, signal, summary, ...msgProp };
  }
  const fallback = classifyError(error);
  const code = fallback.code ?? fallback.errorName ?? "exit";
  return { code, reason: "unknown", expected: false, exitCode: null, signal: null, summary: code, ...msgProp };
}

export const CLOUDFLARE_INSTRUCTIONS =
  `沙箱工具 read / write / edit / bash 仅经 Code Mode 的 await tools.<名称>(参数) 调用，默认作用于本会话轻量 Debian 沙箱（256MiB 内存，内置 python3/uv 及 httpx/bs4/lxml/pypdf/openpyxl/pillow/pyyaml、node、git、curl、中文字体；单命令最长 ${EXEC_MAX_TIMEOUT_MS / 1000} 秒，不起常驻服务或装大包；指定其他已授权工作区传 sandboxId）。` +
  `若已接入并在线自有 Cua 设备，大仓库克隆与完整开发、重型 pip/npm 依赖、大文件及长耗时任务优先派往 Cua 设备，不在云端沙箱硬跑。\n容器空闲 3 分钟停机；路径与存储契约（禁止经软链逃逸）：\n` +
  `- ${SCRATCH_ROOT}（默认 scratch 工作区 cwd）：停机后自动恢复，空闲 48 小时清空，遵循 .gitignore（不含 .git/node_modules/__pycache__/.venv 等缓存）；同 sandboxId 的容器读写与命令串行互斥，防止读取未提交半写入或受回滚波及。\n` +
  `- ${WORKSPACE_ROOT}（LayerFS 持久化工作区 cwd）：当工作区切换或创建为 storage="layerfs" 时挂载于此，每次写操作或 bash 后自动提交至持久化存储，无 48 小时过期限制；同 sandboxId 的容器读写与命令串行互斥。\n` +
  `- r2://：显式持久化存储（不进容器串行队列、不唤醒容器，可与同 sandboxId 长 bash 并发只读）。用 r2_list({prefix?,limit?,sandboxId?,workspace?}) 列出目录，直接用 read / write / edit 操作 r2://home/... 路径（写入与编辑拒绝保留前缀 r2://.tmp/），用 file_copy({from,to,fromSandboxId?,sandboxId?}) 在 r2:// 与容器路径之间无损复制二进制文件（主人私聊可用 r2_list({workspace:"qq:group:群号",prefix?}) 与 read({workspace:"qq:group:群号",path:"r2://..."}) 零唤醒只读群对象）。\n` +
  `- ${OUT_ROOT}：交付物出口；bash 正常退出后自动将其中文件转存 7 天 r2://.tmp/... 并清空，返回的 r2:// 引用可直接传 sendIM({attachments:[{path,sandboxId?}]}) 发送（最多 10 文件 / 总计 20MiB）。\n` +
  `- /tmp：纯临时缓存（默认 scratch 模式下 UV_CACHE_DIR 在此，LayerFS 模式下缓存保留在 ${WORKSPACE_ROOT}）。\n` +
  `Code Mode 无内置 fetch/fs，请写脚本经 bash 执行；bash / write / edit 直接返回纯文本字符串（非 {content:[...]}，直接 text(out) 输出），而 read 返回 {kind:"text",text} 或 {kind:"image",image}（分别用 text(result.text) / image(result.image) 输出）。清点工作区或只提供目录时，先用 r2_list（r2://）或 bash 的 ls（容器目录）列出有权读取的内容，严禁反复猜测不存在的文件名；若当前工具或路径仅支持按精确文件名读取而无法列目录，尽早说明并请用户提供文件清单。遇 workspace_setup_failed 时工作区准备未完成、命令尚未执行，可按返回步骤排查或重试；遇 workspace_quota / persistence_failed / operation_unknown 时容器已重置回滚，不得宣称成功，也不可盲目重跑有副作用命令。`;
export const CLOUDFLARE_RESOURCE_INSTRUCTIONS = " 用 sandbox_list 查看可用工作区；主人可用 sandbox_create({label?,storage?}) 创建新的独立工作区（scratch 为 48h 暂存 /scratch，layerfs 为持久化 /workspace），或在派发并行子任务时给 subagent.spawn 传 sandbox=\"branch\" / \"snapshot\"（同一 LayerFS 仓库多分支/只读快照并发，完成后用 diff/merge/reclaim 管理）或 sandbox=\"isolated\"（全新独立工作区，结束后用 sandbox_delete({sandboxId}) 回收释放配额）。";
export const CLOUDFLARE_DELEGATED_INSTRUCTIONS =
  `沙箱工具 read / write / edit / bash 仅经 Code Mode 调用，路由至父 agent 分配的工作区（轻量 Debian 沙箱，单条命令最长 ${EXEC_MAX_TIMEOUT_MS / 1000} 秒，勿安装大型工具链如 typescript/@types 或克隆整库；超时应拆步或改轻量检查，不反复重跑）：\n` +
  `- ${SCRATCH_ROOT} 或 ${WORKSPACE_ROOT}（默认 cwd）：取决于工作区存储模式（scratch 为停机恢复/48h 过期，layerfs 为永久持久化）；同 sandboxId 的 agent 共享此目录且容器读写/命令按工作区串行互斥（避免读到未提交半成品或受超时回滚影响）。\n` +
  `- ${OUT_ROOT}：交付物出口，bash 正常退出后自动转存 7 天 r2://.tmp/... 并清空。\n` +
  `- /tmp：临时缓存与大下载；r2://：长期文件，不进容器串行队列（可与同 sandboxId 长 bash 并发读取），用 r2_list({prefix?,limit?}) 列出目录，直接用 read / write / edit 读写 r2://home/...，用 file_copy({from,to}) 在 r2:// 与容器路径之间无损复制；清点或先列目录再读文件时可在同一次 codemode 脚本内顺序 await tools.r2_list 与 tools.read，严禁反复猜测不存在的文件名，若无法列目录则尽早汇报并请求清单。\n` +
  `- bash / write / edit 直接返回纯文本字符串（非 {content:[...]}），read 返回 {kind:"text",text} 或 {kind:"image",image}，分别用 text(result.text) / image(result.image) 输出；遇 workspace_setup_failed 时工作区准备未完成、命令尚未执行，遇 workspace_quota / persistence_failed / operation_unknown 时不得宣称成功，也不可盲目重跑有副作用命令；汇报产物时附上 sandboxId 与路径或 r2:// 引用。`;
