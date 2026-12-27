import type { Context } from "@earendil-works/chord/context";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { Type } from "typebox";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { AgentReceipt } from "../communication/service";
import type { PrincipalTrust } from "../auth/policy";
import { sanitizeCodemodeWeights, type CodemodeWeights } from "../codemode-rank";
import type { Env } from "../env";
import { McpToolSelectionSchema, type McpToolSelection } from "../mcp/policy";
import { LAYERFS_BRANCH_NAME_RE, LAYERFS_COMMIT_REF_RE } from "../sandbox/layerfs-identity";
import { ResourceIdSchema, WorkspaceStorageSchema, type WorkspaceStorageKind } from "../sandbox/resources";
import { ownerIds, scopeOf, type InboundInput, type Target } from "../policy";
import { ModelSelectionSchema, type ModelSelection } from "../settings";
import { formatBeijingTime } from "../memory/types";
import { formatSandboxFailure, sandboxFailure, type WorkspaceCancelSummary } from "../sandbox/client";
import { notifyAdmin } from "../requests/live-hub";
import { logDiag } from "../shared/diagnostics";
import {
  MAX_RECLAIM_IDS,
  MIN_TIMEOUT_MS,
  ReclaimTimer,
  SUBAGENT_ID,
  WATCH_INTERVAL_MS,
  clip,
  confirmedIdentity,
  evaluateSubagentWatch,
  formatDurationBrief,
  formatSubagentLiveSummary,
  mergeValidationError,
  narrowIdentity,
  reportKey,
  reportText,
  shortSummary,
  stableId,
  subagentName,
  summarizeSubagentCancellation,
  validReclaimIds,
  watchReportText,
  type ParentSubagentStatus,
  type ReclaimTiming,
  type SubagentCancellation,
  type SubagentCapabilities,
  type SubagentIdentity,
  type SubagentMergeStatus,
  type SubagentReclaimPhase,
  type SubagentReclaimStatus,
  type SubagentReport,
  type SubagentState,
  type SubagentWatchChild,
  type SubagentWatchConfig,
  type SubagentWorkspaceInfo,
  type SubagentWorkspaceMode,
  type SubagentWorkspacePlacement,
} from "./model";

export const SUBAGENT_SCHEMA = `CREATE TABLE IF NOT EXISTS subagents (id TEXT PRIMARY KEY, task TEXT NOT NULL, summary TEXT, created_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed', 'cancelled', 'timeout')), ended_at INTEGER, identity_json TEXT NOT NULL, last_report_at INTEGER, origin_json TEXT NOT NULL, timeout_ms INTEGER NOT NULL, deadline INTEGER NOT NULL, child_version INTEGER NOT NULL DEFAULT 0, last_watch_at INTEGER, last_progress_at INTEGER, watch_alert_at INTEGER, watch_seq INTEGER NOT NULL DEFAULT 0, cancel_detail_json TEXT); CREATE INDEX IF NOT EXISTS subagents_deadline ON subagents(status, deadline); CREATE TABLE IF NOT EXISTS subagent_workspaces (subagent_id TEXT PRIMARY KEY, parent_sandbox_id TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('shared', 'isolated', 'branch', 'snapshot')), placement TEXT NOT NULL CHECK (placement IN ('shared', 'isolated')), storage_kind TEXT NOT NULL CHECK (storage_kind IN ('scratch', 'layerfs')), store_key TEXT, project TEXT NOT NULL, parent_branch TEXT, branch TEXT, branch_id TEXT, sandbox_id TEXT, mount_key TEXT, mount_path TEXT, baseline_commit TEXT, baseline_dirty_parent INTEGER NOT NULL DEFAULT 0, head_commit TEXT, diff_summary_json TEXT, merge_status TEXT NOT NULL DEFAULT 'none' CHECK (merge_status IN ('none', 'pending', 'merged', 'fast_forward', 'conflict', 'skipped')), merge_commit TEXT, merge_target_branch TEXT, merged_at INTEGER, reclaim_status TEXT NOT NULL DEFAULT 'active' CHECK (reclaim_status IN ('active', 'reclaimed', 'blocked_unknown', 'blocked_pinned', 'failed')), reclaim_phase TEXT DEFAULT 'none', recovery_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS subagent_workspaces_parent ON subagent_workspaces(parent_sandbox_id, reclaim_status);`;

export type SubagentMergedRecoveryProof = {
  sourceHead: string;
  targetBranch: string;
  targetHead: string;
  storeKey: string;
  branchId: string;
  verifiedAt: number;
};

export type SubagentWorkspaceRecovery = {
  mergedProof?: SubagentMergedRecoveryProof;
  childSandboxName?: string;
  childPurged?: boolean;
  detached?: boolean;
  childResDeleted?: boolean;
  settleRequestedOps?: string[];
  settledOps?: string[];
  releasedOps?: string[];
  verifiedEmpty?: boolean;
  branchRemoved?: boolean;
  retirement?: { storeKey: string; incarnation: number; project: string; branch: string; branchId: string; forkedFrom: string | null };
  updatedAt?: number;
};
export type SubagentWorkspaceInit = {
  allocated?: { branch: boolean; resource: boolean };
  parentSandboxId: string;
  mode: SubagentWorkspaceMode;
  placement: SubagentWorkspacePlacement;
  storageKind: WorkspaceStorageKind;
  storeKey?: string;
  project: string;
  parentBranch?: string;
  branch?: string;
  branchId?: string;
  sandboxId?: string;
  mountKey?: string;
  mountPath?: string;
  baselineCommit?: string | null;
  baselineDirtyParent?: boolean;
  headCommit?: string | null;
  mergeStatus?: SubagentMergeStatus;
  reclaimStatus?: SubagentReclaimStatus;
  recovery?: SubagentWorkspaceRecovery;
};
export type SubagentOrigin = { sourceInputId?: string; workspaceEpoch?: string; trust?: Exclude<PrincipalTrust, "readonly">; mode?: "direct" | "schedule" | "peer"; channel?: "qq" | "peer"; externalScope?: string; domain?: "owner" | "autonomous" | "external"; inboundMail?: true; capabilities?: SubagentCapabilities; model?: ModelSelection; generation?: number; target: Target; selfId: string; scopeName: string; replyChannel?: "web" };
export type SubagentCaller = { identity: SubagentIdentity; origin: SubagentOrigin; workspaceInit?: SubagentWorkspaceInit };
export type SubagentCallerSelection = {
  spawn?: boolean;
  subagentId?: string;
  sandboxId?: string;
  sandbox?: SubagentWorkspaceMode;
  sandboxPlacement?: SubagentWorkspacePlacement;
  sandboxStorage?: WorkspaceStorageKind;
  sandboxSeed?: string;
  sandboxLabel?: string;
  commit?: string;
  autoCommit?: boolean;
  mcpTools?: McpToolSelection;
};
export type SubagentView = { id: string; task: string; summary: string; status: ParentSubagentStatus; createdAt: number; deadline: number | null; endedAt?: number; lastReportAt?: number; spawner?: string; sandboxId?: string; model?: ModelSelection; workspace?: SubagentWorkspaceInfo };
type Row = { id: string; task: string; summary: string | null; created_at: number; status: ParentSubagentStatus; ended_at: number | null; identity_json: string; last_report_at: number | null; origin_json: string; timeout_ms: number; deadline: number; child_version: number; revoked?: number | null; last_watch_at: number | null; last_progress_at: number | null; watch_alert_at: number | null; watch_seq: number | null; cancel_detail_json?: string | null };
type WorkspaceRow = {
  subagent_id: string;
  parent_sandbox_id: string;
  mode: SubagentWorkspaceMode;
  placement: SubagentWorkspacePlacement;
  storage_kind: WorkspaceStorageKind;
  store_key: string | null;
  project: string;
  parent_branch: string | null;
  branch: string | null;
  branch_id: string | null;
  sandbox_id: string | null;
  mount_key: string | null;
  mount_path: string | null;
  baseline_commit: string | null;
  baseline_dirty_parent: number;
  head_commit: string | null;
  diff_summary_json: string | null;
  merge_status: SubagentMergeStatus;
  merge_commit: string | null;
  merge_target_branch?: string | null;
  merged_at: number | null;
  reclaim_status: SubagentReclaimStatus;
  reclaim_phase?: SubagentReclaimPhase | null;
  recovery_json?: string | null;
  created_at: number;
  updated_at: number;
};
type Dispatch = { actor: string; inputId: string };
export type SubagentReply = { text: string; error?: true; dispatch?: Dispatch };
export type MergeOptions = { targetBranch?: string; expectedTargetCommit?: string; message?: string };
export type BatchMergeItem = {
  id: string;
  ok: boolean;
  error: boolean;
  status: "merged" | "fast_forward" | "unchanged" | "already_merged" | "conflict" | "parent_dirty" | "failed" | "not_run";
  text: string;
  from?: string;
  into?: string;
  commit?: string;
  remountStatus?: "remounted" | "skipped_not_mounted" | "failed";
  remountError?: string;
};
export type BatchMergeReply = SubagentReply & {
  details: { total: number; succeeded: number; failed: number; notRun: number; totalMs: number; items: BatchMergeItem[] };
};
export type ReclaimReply = SubagentReply & { status: "reclaimed" | "already_reclaimed" | "skipped" | "failed"; timing: ReclaimTiming };
type Reply = SubagentReply;
type Host = {
  db: DurableObjectSqliteDatabase;
  env: Env;
  ctx?: { waitUntil(promise: Promise<unknown>): void };
  thread(): Promise<string>;
  communicate(to: string, text: string, seed: string, identity: SubagentIdentity, nextModel?: ModelSelection, childSteer?: boolean): Promise<AgentReceipt>;
  wake(input: InboundInput): Promise<"accepted" | "duplicate">;
  wakeBy(at: number): Promise<void>;
  audit(kind: string, detail: object): Promise<unknown>;
  cancelWorkspace?(id: string, confirmTimeoutMs?: number): Promise<WorkspaceCancelSummary | "no_sandbox">;
  cleanupWorkspaceOnFailedSpawn?(id: string, capabilities: SubagentCapabilities, workspaceInit?: SubagentWorkspaceInit): Promise<boolean>;
  diffWorkspace?(id: string): Promise<SubagentReply>;
  mergeWorkspace?(id: string, opts: { targetBranch?: string; expectedTargetCommit?: string; message?: string }): Promise<SubagentReply>;
  mergeWorkspaces?(ids: string[], opts: MergeOptions): Promise<BatchMergeReply>;
  reclaimWorkspace?(id: string, opts: { force?: boolean }): Promise<ReclaimReply>;
  codemodeWeights?(): Promise<CodemodeWeights>;
};

const STATUS_TEXT: Record<ParentSubagentStatus, string> = { running: "运行中", done: "已完成", failed: "失败", cancelled: "已取消", timeout: "已超时" };
const ENDED = "('cancelled', 'timeout')", span = (ms: number) => ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`;
const reply = (text: string, error = false, dispatch?: Dispatch) => ({ ...(dispatch ? { details: { dispatch } } : {}), ...(error ? { isError: true } : {}), output: [{ type: "text" as const, text }] });
const reclaimText = ({ text, timing: t }: ReclaimReply) =>
  `${text} 耗时 ${t.totalMs} ms（预检 ${t.preflightMs}，父工作区历史队列等待 ${t.historyQueueWaitMs}，核验 ${t.verifyMs}，卸载 ${t.detachMs}，移除分支 ${t.removeBranchMs}，清理资源 ${t.cleanupResourceMs}）。`;
const validSpawnTimeout = (timeoutMs: number | undefined, now = Date.now()) =>
  timeoutMs === undefined || (Number.isSafeInteger(timeoutMs) && timeoutMs >= MIN_TIMEOUT_MS && Number.isSafeInteger(now + timeoutMs));
const stripSandboxCapability = (origin: SubagentOrigin): SubagentOrigin => {
  if (!origin.capabilities) return origin;
  const {
    sandboxId: _id,
    sandboxExplicit: _ex,
    sandboxMode: _sm,
    placement: _pl,
    storeKey: _sk,
    project: _pr,
    branch: _br,
    branchId: _bi,
    mountKey: _mk,
    mountPath: _mp,
    baselineCommit: _bc,
    readOnly: _ro,
    ...rest
  } = origin.capabilities;
  return { ...origin, capabilities: rest };
};
const workspaceInfoFromRow = (row: WorkspaceRow): SubagentWorkspaceInfo => {
  let diffSummary: { files: number; paths: string[] } | undefined;
  if (row.diff_summary_json) {
    try { diffSummary = JSON.parse(row.diff_summary_json) as { files: number; paths: string[] }; } catch {}
  }
  return {
    parentSandboxId: row.parent_sandbox_id,
    mode: row.mode,
    placement: row.placement,
    storageKind: row.storage_kind,
    ...(row.store_key ? { storeKey: row.store_key } : {}),
    project: row.project,
    ...(row.parent_branch ? { parentBranch: row.parent_branch } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.branch_id ? { branchId: row.branch_id } : {}),
    ...(row.sandbox_id ? { sandboxId: row.sandbox_id } : {}),
    ...(row.mount_key ? { mountKey: row.mount_key } : {}),
    ...(row.mount_path ? { mountPath: row.mount_path } : {}),
    ...(row.baseline_commit !== null ? { baselineCommit: row.baseline_commit } : { baselineCommit: null }),
    ...(row.baseline_dirty_parent ? { baselineDirtyParent: true } : {}),
    ...(row.head_commit !== null ? { headCommit: row.head_commit } : {}),
    ...(diffSummary ? { diffSummary } : {}),
    mergeStatus: row.merge_status,
    ...(row.merge_commit !== null ? { mergeCommit: row.merge_commit } : {}),
    ...(row.merge_target_branch ? { mergeTargetBranch: row.merge_target_branch } : {}),
    ...(row.merged_at !== null ? { mergedAt: row.merged_at } : {}),
    reclaimStatus: row.reclaim_status,
    ...(row.reclaim_phase && row.reclaim_phase !== "none" ? { reclaimPhase: row.reclaim_phase } : {}),
  };
};
const COMMIT_REF_SCHEMA = Type.String({ pattern: LAYERFS_COMMIT_REF_RE.source, description: "可选：LayerFS Commit/Layer ID（66 位无前缀小写十六进制，或 8–66 位前缀）" });
const BRANCH_REF_SCHEMA = Type.String({ pattern: LAYERFS_BRANCH_NAME_RE.source, description: "merge 的目标父分支，整批生效。默认使用各自的父分支，禁止 main 和 sn-*。" });
const PARAMETERS = Type.Object({
  action: Type.Union([
    Type.Literal("spawn"),
    Type.Literal("message"),
    Type.Literal("set_model"),
    Type.Literal("list"),
    Type.Literal("cancel"),
    Type.Literal("diff"),
    Type.Literal("merge"),
    Type.Literal("reclaim"),
  ]),
  sandboxId: Type.Optional(ResourceIdSchema),
  sandbox: Type.Optional(Type.Union([
    Type.Literal("shared"),
    Type.Literal("isolated"),
    Type.Literal("branch"),
    Type.Literal("snapshot"),
  ], {
    description: "spawn 可选：shared（默认，沿用当前或指定 sandboxId 工作区）；isolated（新建全新独立隔离工作区）；branch（基于当前 LayerFS Store 派生独立可写子分支）；snapshot（基于当前或指定提交挂载只读固定快照）",
  })),
  sandboxPlacement: Type.Optional(Type.Union([Type.Literal("shared"), Type.Literal("isolated")], {
    description: 'branch 和 snapshot 默认用 shared。每容器保留 1 个父挂载，未回收的共享分支和快照合计最多 16 个。满额请先 reclaim，或传 sandboxPlacement="isolated" 在独立容器中使用同一 Store。',
  })),
  sandboxStorage: Type.Optional(Type.Union([WorkspaceStorageSchema.anyOf[0], WorkspaceStorageSchema.anyOf[1]], { description: "spawn 且 sandbox='isolated' 时可选：scratch（默认，48h 暂存 /scratch）或 layerfs（持久化 /workspace）" })),
  commit: Type.Optional(COMMIT_REF_SCHEMA),
  autoCommit: Type.Optional(Type.Boolean({ description: "spawn 且 sandbox 为 branch 或 snapshot 时可选：父分支有未提交更改时是否先自动提交再派生（默认 false）" })),
  mcpTools: Type.Optional(McpToolSelectionSchema),
  model: Type.Optional(Type.Object({ ...ModelSelectionSchema.properties }, { additionalProperties: false, description: "仅主人交互会话可用：为 spawn / message / set_model 显式指定或切换该子 agent 的模型（省略时沿用子任务默认模型或主模型）" })),
  task: Type.Optional(Type.String({ minLength: 1, maxLength: 20000, description: "spawn 必填：自包含的任务目标、上下文与验收标准；若涉及已启用技能须写明技能名，便于子 agent 用 read_skill 读取" })),
  summary: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "spawn 必填：15–30 字中文任务简介（供管理台展示，不含凭据或原始参数）" })),
  id: Type.Optional(Type.String({ pattern: `^${SUBAGENT_ID}$`, description: "spawn 或 list 返回的子 agent ID。message / set_model / cancel / diff 必填。merge / reclaim 与 ids 二选一。" })),
  ids: Type.Optional(Type.Array(Type.String({ pattern: `^${SUBAGENT_ID}$` }), {
    minItems: 1, maxItems: MAX_RECLAIM_IDS, uniqueItems: true, description: "merge / reclaim 按输入顺序处理 1 至 16 个不重复的小写 UUID。merge 遇错即停。reclaim 单项失败仍继续，force 对整批生效。",
  })),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 20000, description: "message 必填：追加给该子 agent 的说明" })),
  mode: Type.Optional(Type.Union([Type.Literal("followUp"), Type.Literal("steer")], { description: "message 可选：followUp（默认，当前步骤完成后再处理）或 steer（若子 agent 正在运行，在下一工具边界立即注入纠偏；不可与 model 同用）" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: MIN_TIMEOUT_MS, description: "spawn 可选：明确截止时长（毫秒）；无硬期限请省略" })),
  targetBranch: Type.Optional(BRANCH_REF_SCHEMA),
  expectedTargetCommit: Type.Optional(Type.String({
    pattern: LAYERFS_COMMIT_REF_RE.source,
    description: "merge 时各目标首项的预期提交或层 ID（8 至 66 位小写十六进制）。同一目标后续项自动沿用最新合并提交。",
  })),
  force: Type.Optional(Type.Boolean({ description: "reclaim 可选：强制回收未合并分支或 blocked_unknown / blocked_pinned 工作区（运行中子 agent 仍需先 cancel）" })),
}, { additionalProperties: false });
const DESCRIPTION = "管理后台独立上下文子 agent（spawn 派出 / message 追问 / set_model 切换模型 / list 查看 / cancel 取消 / diff 查看分支变更 / merge 合并到父分支 / reclaim 卸载并回收分支或快照）。适合多任务同轮并行 spawn，也适合首轮隔离单任务高噪声多步探索（如设备 GUI 翻找与截图核验）。spawn 立即返回，结果以“[子 agent 完成]”自动唤醒父回合，勿轮询 list，本轮无后续工具时用 sendIM(final:true) 或空输出等待；运行中纠偏用 message(mode=\"steer\")。工作区模式（shared/isolated/branch/snapshot）、placement、批量 ids 与配额见参数说明；跨子任务共享只读定稿产物可用 r2://（不进容器队列）。子 agent 不能发 QQ、改权限/模型或发布技能。";

export class ParentSubagents {
  private readonly cancellingTools = new Set<string>();
  constructor(private readonly host: Host) {}
  private child(thread: string, id: string) { return this.host.env.SUBAGENT.getByName(subagentName(thread, id)); }
  private row(id: string) { return this.host.db.get<Row>("SELECT * FROM subagents WHERE id=?", id); }
  private apply(id: string, state: SubagentState) {
    return this.host.db.run(`UPDATE subagents SET status=?,child_version=?,ended_at=CASE WHEN ?='running' THEN NULL ELSE COALESCE(ended_at,?) END WHERE id=? AND child_version<? AND status NOT IN ${ENDED}`, state.status, state.version, state.status, Date.now(), id, state.version);
  }
  private input(row: Row, identity: SubagentIdentity, key: string, text: string): InboundInput {
    const origin = JSON.parse(row.origin_json) as SubagentOrigin, as = confirmedIdentity(identity, ownerIds(this.host.env)).as;
    return { messageId: key, selfId: origin.selfId, userId: as?.userId ?? "", nickname: as?.nickname ?? "", target: origin.target, text, routeText: text, time: Date.now() / 1000, mentionedSelf: false, replyToId: null, imageCount: 0, scopeName: origin.scopeName, replyChannel: origin.replyChannel, kind: "subagent" };
  }
  private async cleanupIsolatedSandbox(scope: string, sandboxId: string): Promise<void> {
    const resources = this.host.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const resource = await resources.get(scope, sandboxId);
    if (!resource || resource.parentSandboxId || await this.hasActiveWorkspaceReference({ sandboxId })) return;
    await this.host.env.SANDBOX.getByName(resource.name).purge({ discard: false });
    await resources.delete(scope, sandboxId);
  }
  async workspaceOf(id: string): Promise<SubagentWorkspaceInfo | undefined> {
    const row = await this.host.db.get<WorkspaceRow>("SELECT * FROM subagent_workspaces WHERE subagent_id=?", id);
    return row ? workspaceInfoFromRow(row) : undefined;
  }
  async updateWorkspace(
    id: string,
    patch: {
      headCommit?: string | null;
      diffSummary?: { files: number; paths: string[] };
      mergeStatus?: SubagentMergeStatus;
      mergeCommit?: string | null;
      mergeTargetBranch?: string | null;
      mergedAt?: number;
      reclaimStatus?: SubagentReclaimStatus;
      reclaimPhase?: SubagentReclaimPhase;
    },
  ): Promise<void> {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.headCommit !== undefined) { sets.push("head_commit=?"); params.push(patch.headCommit); }
    if (patch.diffSummary !== undefined) { sets.push("diff_summary_json=?"); params.push(JSON.stringify(patch.diffSummary)); }
    if (patch.mergeStatus !== undefined) { sets.push("merge_status=?"); params.push(patch.mergeStatus); }
    if (patch.mergeCommit !== undefined) { sets.push("merge_commit=?"); params.push(patch.mergeCommit); }
    if (patch.mergeTargetBranch !== undefined) { sets.push("merge_target_branch=?"); params.push(patch.mergeTargetBranch); }
    if (patch.mergedAt !== undefined) { sets.push("merged_at=?"); params.push(patch.mergedAt); }
    if (patch.reclaimStatus !== undefined) { sets.push("reclaim_status=?"); params.push(patch.reclaimStatus); }
    if (patch.reclaimPhase !== undefined) { sets.push("reclaim_phase=?"); params.push(patch.reclaimPhase); }
    if (!sets.length) return;
    sets.push("updated_at=?");
    params.push(Date.now(), id);
    await this.host.db.run(`UPDATE subagent_workspaces SET ${sets.join(",")} WHERE subagent_id=?`, ...params);
  }
  async markWorkspaceUnknown(id: string): Promise<void> {
    await this.host.db.run(
      "UPDATE subagent_workspaces SET reclaim_status='blocked_unknown', updated_at=? WHERE subagent_id=? AND reclaim_status IN ('active', 'blocked_pinned')",
      Date.now(),
      id,
    ).catch(() => {});
  }
  async markSandboxReclaimed(sandboxId: string): Promise<void> {
    await this.host.db.run(
      "UPDATE subagent_workspaces SET reclaim_status='reclaimed', reclaim_phase='reclaimed', updated_at=? WHERE sandbox_id=? AND reclaim_status!='reclaimed'",
      Date.now(),
      sandboxId,
    ).catch(() => {});
  }
  async workspaceRecoveryOf(id: string): Promise<SubagentWorkspaceRecovery> {
    const row = await this.host.db.get<{ recovery_json?: string | null }>(
      "SELECT recovery_json FROM subagent_workspaces WHERE subagent_id=?",
      id,
    );
    if (!row?.recovery_json) return {};
    const parsed = JSON.parse(row.recovery_json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("persistence_failed");
    return parsed as SubagentWorkspaceRecovery;
  }
  async updateWorkspaceRecovery(id: string, patch: Partial<SubagentWorkspaceRecovery>): Promise<SubagentWorkspaceRecovery> {
    const prev = await this.workspaceRecoveryOf(id);
    const mergeUniqueOps = (a?: string[], b?: string[]) => {
      const set = new Set([...(a ?? []), ...(b ?? [])].map(v => v.toLowerCase()));
      return set.size > 0 ? [...set] : undefined;
    };
    const nextSettleRequested = mergeUniqueOps(prev.settleRequestedOps, patch.settleRequestedOps);
    const nextSettled = mergeUniqueOps(prev.settledOps, patch.settledOps);
    const nextReleased = mergeUniqueOps(prev.releasedOps, patch.releasedOps);
    const next: SubagentWorkspaceRecovery = {
      ...prev,
      ...patch,
      ...(nextSettleRequested ? { settleRequestedOps: nextSettleRequested } : {}),
      ...(nextSettled ? { settledOps: nextSettled } : {}),
      ...(nextReleased ? { releasedOps: nextReleased } : {}),
      updatedAt: Date.now(),
    };
    if ("mergedProof" in patch && patch.mergedProof === undefined) {
      delete next.mergedProof;
    }
    await this.host.db.run(
      "UPDATE subagent_workspaces SET recovery_json=?, updated_at=? WHERE subagent_id=?",
      JSON.stringify(next),
      next.updatedAt!,
      id,
    );
    return next;
  }
  async hasActiveWorkspaceReference(target: { sandboxId?: string; branch?: string; mountKey?: string; exclude?: string; runningOnly?: boolean }): Promise<boolean> {
    const { sandboxId = null, branch = null, mountKey = null, exclude = "" } = target;
    return Boolean(await this.host.db.get(
      `SELECT 1 FROM subagents s LEFT JOIN subagent_workspaces w ON w.subagent_id=s.id
       WHERE s.id!=? AND s.status='running' AND (
         json_extract(s.origin_json,'$.capabilities.sandboxId')=? OR w.sandbox_id=? OR w.parent_sandbox_id=?
         OR json_extract(s.origin_json,'$.capabilities.branch')=? OR w.branch=?
         OR json_extract(s.origin_json,'$.capabilities.mountKey')=? OR w.mount_key=?)
       UNION ALL
       SELECT 1 FROM subagent_workspaces WHERE subagent_id!=? AND ?=0 AND reclaim_status!='reclaimed'
         AND mode IN ('branch','snapshot') AND (sandbox_id=? OR parent_sandbox_id=? OR branch=? OR mount_key=?)
       LIMIT 1`,
      exclude, sandboxId, sandboxId, sandboxId, branch, branch, mountKey, mountKey,
      exclude, target.runningOnly ? 1 : 0, sandboxId, sandboxId, branch, mountKey,
    ));
  }
  async hasSiblingWorkspaceReference(id: string, target: { branch?: string; sandboxId?: string; mountKey?: string; runningOnly?: boolean }): Promise<boolean> {
    return this.hasActiveWorkspaceReference({ ...target, exclude: id });
  }
  async workspaceFenced(id: string, caps?: SubagentCapabilities, db: SqliteExecutor = this.host.db): Promise<boolean> {
    return Boolean(await db.get(
      `SELECT 1 FROM subagent_workspaces WHERE (subagent_id=? OR branch=? OR mount_key=? OR (placement='isolated' AND sandbox_id=?))
       AND (reclaim_status='reclaimed' OR COALESCE(reclaim_phase,'none')!='none') LIMIT 1`,
      id, caps?.branch ?? null, caps?.mountKey ?? null, caps?.sandboxId ?? null,
    ));
  }
  async spawn(caller: SubagentCaller, task: string, timeoutMs: number | undefined, model: ModelSelection, seed: string, summary?: string, isolated = false, cleanupNewIsolated = false): Promise<Reply> {
    const thread = await this.host.thread(), id = await stableId(`${thread}:${seed}`), now = Date.now();
    const allocatedSbxId = caller.origin.capabilities?.sandboxId;
    const allocation = caller.workspaceInit?.allocated;
    const allocatedFresh = allocation?.branch || allocation?.resource;
    const cleanupIfFresh = async () => {
      if (!allocatedFresh) return false;
      if (this.host.cleanupWorkspaceOnFailedSpawn && caller.origin.capabilities) {
        return this.host.cleanupWorkspaceOnFailedSpawn(id, caller.origin.capabilities, caller.workspaceInit).catch(() => false);
      }
      if (allocation?.resource && cleanupNewIsolated && allocatedSbxId) await this.cleanupIsolatedSandbox(thread, allocatedSbxId);
      return false;
    };
    if (!validSpawnTimeout(timeoutMs, now)) {
      await cleanupIfFresh();
      return { text: "timeoutMs 必须为至少 1000 的安全整数，且截止时间不能溢出。", error: true };
    }
    const existing = await this.row(id);
    if (await this.workspaceFenced(id, (existing ? JSON.parse(existing.origin_json) as SubagentOrigin : caller.origin).capabilities)) {
      return { text: "工作区正在回收或已回收，不能启动子任务。", error: true };
    }
    if (existing?.status === "failed") {
      await cleanupIfFresh();
      return { text: "子 agent 启动失败，请稍后再试。", error: true };
    }
    const timeout = timeoutMs ?? 0, origin: SubagentOrigin = { ...caller.origin, model };
    let row: Row;
    try {
      await this.host.db.transaction(async tx => {
        if (await this.workspaceFenced(id, origin.capabilities, tx)) throw new Error("operation_conflict");
        await tx.run(`INSERT OR IGNORE INTO subagents (id,task,summary,created_at,status,identity_json,origin_json,timeout_ms,deadline,last_progress_at) VALUES (?,?,?,?,'running',?,?,?,?,?)`, id, task, shortSummary(summary || task), now, JSON.stringify(caller.identity), JSON.stringify(origin), timeout, timeout ? now + timeout : 0, now);
        if (!existing && caller.workspaceInit) {
          const w = caller.workspaceInit;
          await tx.run(
            `INSERT OR IGNORE INTO subagent_workspaces (subagent_id,parent_sandbox_id,mode,placement,storage_kind,store_key,project,parent_branch,branch,branch_id,sandbox_id,mount_key,mount_path,baseline_commit,baseline_dirty_parent,head_commit,merge_status,reclaim_status,reclaim_phase,recovery_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            id, w.parentSandboxId, w.mode, w.placement, w.storageKind, w.storeKey ?? null, w.project, w.parentBranch ?? null, w.branch ?? null, w.branchId ?? null, w.sandboxId ?? null, w.mountKey ?? null, w.mountPath ?? null, w.baselineCommit ?? null, w.baselineDirtyParent ? 1 : 0, w.headCommit ?? w.baselineCommit ?? null, w.mergeStatus ?? (w.mode === "branch" ? "pending" : "none"), w.reclaimStatus ?? "active", "none", w.recovery ? JSON.stringify(w.recovery) : null, now, now,
          );
        }
      });
      row = (await this.row(id))!;
    } catch (error) {
      await cleanupIfFresh();
      throw error;
    }
    let started: SubagentState;
    try {
      const spawnIdentity = JSON.parse(row.identity_json) as SubagentIdentity;
      const spawnOrigin = JSON.parse(row.origin_json) as SubagentOrigin;
      const inheritWeights =
        thread === "owner" &&
        spawnIdentity.as?.owner === true &&
        spawnOrigin.trust !== "sandboxed" &&
        spawnOrigin.domain !== "external";
      const codemodeWeights =
        inheritWeights && this.host.codemodeWeights
          ? sanitizeCodemodeWeights(await this.host.codemodeWeights())
          : undefined;
      started = await this.child(thread, id).start({ parent: thread, id, task: row.task, summary: row.summary ?? shortSummary(row.task), ...(origin.trust ? { trust: origin.trust } : {}), ...(origin.mode ? { mode: origin.mode } : {}), ...(origin.domain ? { domain: origin.domain } : {}), identity: spawnIdentity, model, capabilities: spawnOrigin.capabilities, ...(codemodeWeights ? { codemodeWeights } : {}) });
    } catch (error) {
      logDiag(this.host.env, this.host.ctx, { event: "subagent_start_failed", thread, actor: id, error });
      let nextOrigin = origin;
      if (allocatedFresh && !existing) {
        const cleaned = await cleanupIfFresh();
        nextOrigin = stripSandboxCapability(origin);
        await this.host.db.run("UPDATE subagent_workspaces SET reclaim_status=?,updated_at=? WHERE subagent_id=?", cleaned ? "reclaimed" : "failed", Date.now(), id);
      }
      await this.host.db.run("UPDATE subagents SET status='failed',ended_at=?,origin_json=? WHERE id=? AND status='running'", Date.now(), JSON.stringify(nextOrigin), id);
      notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id });
      return { text: "子 agent 启动失败，请稍后再试。", error: true };
    }
    await this.apply(id, started);
    const nextWatch = now + WATCH_INTERVAL_MS;
    await this.host.wakeBy(row.deadline ? Math.min(row.deadline, nextWatch) : nextWatch);
    const effectiveCaps = (JSON.parse(row.origin_json) as SubagentOrigin).capabilities;
    await this.host.audit("subagent_spawn", {
      id,
      model: `${model.provider}/${model.id}`,
      timeoutMs: row.timeout_ms,
      chars: row.task.length,
      ...(isolated ? { isolated: true } : {}),
      ...(effectiveCaps?.sandboxId ? { sandboxId: effectiveCaps.sandboxId } : {}),
      ...(effectiveCaps?.sandboxMode ? { sandboxMode: effectiveCaps.sandboxMode } : {}),
      ...(effectiveCaps?.placement ? { placement: effectiveCaps.placement } : {}),
      ...(effectiveCaps?.branch ? { branch: effectiveCaps.branch } : {}),
    });
    notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id });
    const sbxId = effectiveCaps?.sandboxId;
    const dirtyWarning = caller.workspaceInit?.baselineDirtyParent ? "（提示：父工作区存在未提交改动，未纳入此次基线）" : "";
    const sandboxNote = effectiveCaps?.sandboxMode === "branch"
      ? `分支 ${effectiveCaps.branch ?? ""}（挂载 ${effectiveCaps.mountPath ?? "/workspace"}，布局 ${effectiveCaps.placement ?? "shared"}${effectiveCaps.baselineCommit ? `，基线 ${effectiveCaps.baselineCommit}` : ""}）${dirtyWarning}，完成后请用 subagent(action="diff"/"merge"/"reclaim") 检查合并与回收，`
      : effectiveCaps?.sandboxMode === "snapshot"
        ? `只读快照 ${effectiveCaps.branch ?? ""}（挂载 ${effectiveCaps.mountPath ?? "/workspace"}，布局 ${effectiveCaps.placement ?? "shared"}${effectiveCaps.baselineCommit ? `，提交 ${effectiveCaps.baselineCommit}` : ""}；只读不可写）${dirtyWarning}，完成后请用 subagent(action="reclaim") 解除固定并回收，`
        : isolated && sbxId
          ? `独立工作区 ${sbxId}（完成后按需用 sandbox_delete 或 reclaim 回收），`
          : sbxId && !isolated ? `工作区 ${sbxId}，` : "";
    return { dispatch: { actor: id, inputId: "task" }, text: `已派出子 agent ${id}（模型 ${model.provider}/${model.id}，${sandboxNote}${row.timeout_ms ? "限时 " + span(row.timeout_ms) : "不设自动超时"}），完成后结果会作为「[子 agent 完成]」输入交回给你。` };
  }
  private async sourceActive(origin: SubagentOrigin, tx: SqliteExecutor = this.host.db): Promise<boolean> {
    if (!origin.sourceInputId || origin.generation === undefined) return false;
    const src = await tx.get<{ revoked: number | null; session_generation: number }>("SELECT revoked, session_generation FROM inbound WHERE message_id=?", origin.sourceInputId);
    return !!src && !src.revoked && src.session_generation === origin.generation;
  }
  async narrow(id: string, next: SubagentIdentity): Promise<void> {
    await this.host.db.transaction(async tx => {
      const row = await tx.get<Row>("SELECT * FROM subagents WHERE id=?", id);
      if (!row || row.revoked || !await this.sourceActive(JSON.parse(row.origin_json) as SubagentOrigin, tx)) throw new Error("agent_session_revoked");
      const current = JSON.parse(row.identity_json) as SubagentIdentity, identity = narrowIdentity(current, next);
      if (!identity.as || identity.as.owner !== current.as?.owner) throw new Error("agent_child_identity_denied");
      await tx.run("UPDATE subagents SET identity_json=? WHERE id=?", JSON.stringify(identity), id);
    });
  }
  async message(caller: SubagentCaller, id: string, text: string, seed: string, nextModel?: ModelSelection, steer = false): Promise<Reply> {
    if (nextModel && steer) return { text: "mode='steer' 不能与 model 切换同用；需要切换模型请省略 mode。", error: true };
    const directOwner = caller.origin.trust ? caller.origin.trust === "trusted" && caller.origin.mode === "direct" : (caller.origin.domain ?? "owner") === "owner";
    if (nextModel && (caller.identity.turn !== "message" || !caller.identity.as?.owner || !directOwner)) return { text: "只有 owner 权限的非子任务交互回合可以切换子 agent 的模型。", error: true };
    const row = await this.row(id); if (!row) return { text: `本会话没有子 agent ${id}`, error: true };
    if (row.status === "cancelled" || row.status === "timeout") return { text: `子 agent ${id} ${STATUS_TEXT[row.status]}，不能再发消息；需要的话重新 spawn。`, error: true };
    if (await this.workspaceFenced(id, (JSON.parse(row.origin_json) as SubagentOrigin).capabilities)) {
      return { text: `子 agent ${id} 工作区已进入回收流程或已回收，不能继续发送执行消息；需要的话重新 spawn。`, error: true };
    }
    const savedOrigin = JSON.parse(row.origin_json) as SubagentOrigin;
    if (row.revoked || savedOrigin.generation !== caller.origin.generation || !await this.sourceActive(savedOrigin)) return { text: "该子任务属于已归档或已中止会话，请重新 spawn。", error: true };
    if (savedOrigin.replyChannel !== caller.origin.replyChannel) return { text: "这个子任务属于另一个回复入口，请在当前入口新建子任务。", error: true };
    try { await this.narrow(id, caller.identity); } catch (error) {
      if (error instanceof Error && (error.message === "agent_child_identity_denied" || error.message === "agent_session_revoked")) return { text: error.message === "agent_child_identity_denied" ? error.message : "该子任务属于已归档或已中止会话，请重新 spawn。", error: true };
      throw error;
    }
    const thread = await this.host.thread();
    let receipt: AgentReceipt;
    if (await this.workspaceFenced(id, savedOrigin.capabilities)) return { text: "工作区正在回收或已回收，不能恢复执行。", error: true };
    try { receipt = await this.host.communicate(subagentName(thread, id), text, seed, caller.identity, nextModel, steer); } catch (error) {
      const current = await this.child(thread, id).status().catch(() => undefined);
      const missing = error instanceof Error && /subagent_missing|no such table: meta|agent_session_ended/.test(error.message) && !current;
      if (nextModel) await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: missing ? "expired" : "rpc_failed" });
      if (current?.meta.status === "cancelled") { await this.apply(id, { status: current.meta.status, version: current.meta.version }); return { text: `子 agent ${id} 已取消，不能再发消息。`, error: true }; }
      if (missing) return { text: `子 agent ${id} 已过期清理，不能再发消息；需要的话重新 spawn。`, error: true };
      throw error;
    }
    const current = await this.child(thread, id).status();
    if (current) await this.apply(id, { status: current.meta.status, version: current.meta.version });
    if (receipt.status === "accepted" || nextModel) notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id });
    if (nextModel) {
      await this.host.db.run("UPDATE subagents SET origin_json=? WHERE id=?", JSON.stringify({ ...savedOrigin, model: current?.meta.model ?? nextModel }), id);
      if (receipt.status === "accepted") await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: "ok" });
    }
    const now = Date.now(), deadline = row.timeout_ms ? now + row.timeout_ms : 0, nextWatch = now + WATCH_INTERVAL_MS;
    await this.host.db.run("UPDATE subagents SET deadline=?,last_watch_at=?,last_progress_at=?,watch_alert_at=NULL WHERE id=? AND status='running'", deadline, now, now, id);
    await this.host.wakeBy(deadline ? Math.min(deadline, nextWatch) : nextWatch);
    const modelNote = !nextModel ? "" : receipt.status === "duplicate" ? "（原消息已处理，未重复切换模型）" : `（模型已切换为 ${nextModel.provider}/${nextModel.id}）`;
    const steerNote = !steer ? "" : receipt.status === "duplicate" ? "（原纠偏消息已处理）" : "（已设为即时纠偏，若正在运行将在下一工具边界立即注入）";
    return { dispatch: { actor: id, inputId: receipt.messageId }, text: `已把消息交给子 agent ${id}${modelNote}${steerNote}，回答会作为「[子 agent 完成]」输入交回给你。` };
  }
  async setModel(caller: SubagentCaller, id: string, nextModel: ModelSelection, seed: string): Promise<Reply> {
    const thread = await this.host.thread();
    const directOwner = caller.origin.trust ? caller.origin.trust === "trusted" && caller.origin.mode === "direct" : (caller.origin.domain ?? "owner") === "owner";
    if (caller.identity.turn !== "message" || !caller.identity.as?.owner || !directOwner) return { text: "只有 owner 权限的非子任务交互回合可以切换子 agent 的模型。", error: true };
    const check = await this.host.env.REGISTRY.getByName("main").validateModel(nextModel);
    if (!check.ok) { await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: "invalid_model" }); return { text: `目标模型不可用（${check.reason}），请先经 codemode 调用 model_manage 查看已就绪模型。`, error: true }; }
    const row = await this.row(id);
    if (row && await this.workspaceFenced(id, (JSON.parse(row.origin_json) as SubagentOrigin).capabilities)) {
      return { text: "工作区正在回收或已回收，不能切换模型。", error: true };
    }
    if (!row) return { text: `本会话没有子 agent ${id}`, error: true };
    if (row.status === "cancelled" || row.status === "timeout") return { text: `子 agent ${id} ${STATUS_TEXT[row.status]}，不能切换模型。`, error: true };
    const savedOrigin = JSON.parse(row.origin_json) as SubagentOrigin;
    if (row.revoked || savedOrigin.generation !== caller.origin.generation || !await this.sourceActive(savedOrigin)) return { text: "该子任务属于已归档或已中止会话，不能切换模型。", error: true };
    if (savedOrigin.replyChannel !== caller.origin.replyChannel) return { text: "这个子任务属于另一个回复入口，不能跨入口切换模型。", error: true };
    let rpcResult: { result: "updated" | "duplicate" | "ended"; state: SubagentState };
    try { rpcResult = await this.child(thread, id).setModel(`mm-${(await stableId(seed)).slice(0, 22)}`, nextModel); } catch (error) {
      const missing = error instanceof Error && /subagent_missing|no such table: meta/.test(error.message);
      await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: missing ? "expired" : "rpc_failed" });
      return { text: missing ? `子 agent ${id} 已过期清理，不能切换模型；需要的话重新 spawn。` : `子 agent ${id} 模型切换失败，请稍后再试。`, error: true };
    }
    await this.apply(id, rpcResult.state);
    if (rpcResult.result === "ended") return { text: `子 agent ${id} 已取消，不能切换模型。`, error: true };
    await this.host.db.run("UPDATE subagents SET origin_json=? WHERE id=?", JSON.stringify({ ...savedOrigin, model: nextModel }), id);
    if (rpcResult.result === "updated") await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: "ok" });
    return { text: `已将子 agent ${id} 的模型切换为 ${nextModel.provider}/${nextModel.id}${nextModel.reasoningEffort ? `（推理 ${nextModel.reasoningEffort}）` : ""}，自下一条子任务输入起生效。` };
  }
  private parseCancelDetail(raw: string | null | undefined): SubagentCancellation | undefined {
    if (!raw) return undefined;
    try { return JSON.parse(raw) as SubagentCancellation; } catch { return undefined; }
  }
  async cancelWithDetails(id: string, confirmTimeoutMs?: number): Promise<{ id: string; status: ParentSubagentStatus; cancellation: SubagentCancellation } | undefined> {
    const row = await this.row(id); if (!row) return undefined;
    const thread = await this.host.thread();
    if (row.status !== "running") {
      if (row.status === "cancelled" || row.status === "timeout") {
        let cancellation = this.parseCancelDetail(row.cancel_detail_json);
        if ((!cancellation || cancellation.confirmation === "unknown") && this.host.cancelWorkspace) {
          const wsRes = await this.host.cancelWorkspace(id, confirmTimeoutMs).catch(() => "unreachable" as const);
          const next = summarizeSubagentCancellation("cancelled", wsRes, true);
          if (!cancellation || next.confirmation === "confirmed") {
            cancellation = next;
            await this.host.db.run("UPDATE subagents SET cancel_detail_json=? WHERE id=?", JSON.stringify(cancellation), id);
            if (next.confirmation === "confirmed") {
              await this.host.db.run("UPDATE subagent_workspaces SET reclaim_status='active', updated_at=? WHERE subagent_id=? AND reclaim_status='blocked_unknown'", Date.now(), id).catch(() => {});
            } else if (next.confirmation === "unknown") {
              await this.markWorkspaceUnknown(id);
            }
            await this.host.env.REQUESTS.getByName("main").updateCancelledTools(thread, id, (row.ended_at ?? row.created_at) - 5_000, cancellation).catch(() => {});
          }
        }
        return {
          id,
          status: row.status,
          cancellation: cancellation ?? { cancelScheduling: true, abortRequested: false, confirmation: "confirmed", stage: "idle", status: "nothing_running", mayHaveSideEffects: false, message: "已取消子任务后续调度；当前无在途操作。" },
        };
      }
      const wsRes = this.host.cancelWorkspace ? await this.host.cancelWorkspace(id, confirmTimeoutMs).catch(() => "no_sandbox" as const) : "no_sandbox" as const;
      return { id, status: row.status, cancellation: summarizeSubagentCancellation(row.status, wsRes, false) };
    }
    const cancelStartedAt = Date.now();
    this.cancellingTools.add(id);
    try {
      await this.host.db.run("UPDATE subagents SET revoked=1 WHERE id=? AND status='running'", id);
      const wsPromise = this.host.cancelWorkspace
        ? this.host.cancelWorkspace(id, confirmTimeoutMs).catch(() => "unreachable" as const)
        : Promise.resolve("no_sandbox" as const);
      const childPromise = this.child(thread, id).cancel({ propagateWorkspace: false, ...(confirmTimeoutMs !== undefined ? { confirmTimeoutMs } : {}) }).catch(error => {
        logDiag(this.host.env, this.host.ctx, { event: "subagent_cancel_failed", thread, actor: id, error });
        return undefined;
      });
      const [wsRes, childState] = await Promise.all([wsPromise, childPromise]);
      const finishedBeforeCancel = childState && (childState.status === "done" || childState.status === "failed")
        && (wsRes === "no_sandbox" || (typeof wsRes === "object" && wsRes.preventedQueued === 0 && wsRes.abortedInFlight === 0 && wsRes.committingIds.length === 0));
      if (finishedBeforeCancel) {
        await this.apply(id, childState);
        const finalRow = await this.row(id);
        const status = finalRow?.status ?? childState.status;
        return { id, status, cancellation: summarizeSubagentCancellation(status, wsRes, false) };
      }
      if (childState) await this.apply(id, childState);
      const cancellation = summarizeSubagentCancellation("cancelled", wsRes, true);
      if (cancellation.confirmation === "unknown") await this.markWorkspaceUnknown(id);
      await this.host.db.run("UPDATE subagents SET status='cancelled',ended_at=COALESCE(ended_at,?),cancel_detail_json=? WHERE id=? AND status='running'", Date.now(), JSON.stringify(cancellation), id);
      await this.host.env.REQUESTS.getByName("main").updateCancelledTools(thread, id, cancelStartedAt - 1_000, cancellation).catch(() => {});
      notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id });
      return { id, status: (await this.row(id))?.status ?? "cancelled", cancellation };
    } finally {
      this.cancellingTools.delete(id);
    }
  }
  async cancel(id: string): Promise<ParentSubagentStatus | undefined> {
    return (await this.cancelWithDetails(id))?.status;
  }
  async report(report: SubagentReport): Promise<"accepted" | "duplicate" | "ignored"> {
    const row = await this.row(report.subagentId);
    if (!row || row.revoked || row.status === "cancelled" || row.status === "timeout" || !await this.sourceActive(JSON.parse(row.origin_json) as SubagentOrigin)) return "ignored";
    await this.apply(row.id, report.state);
    await this.host.db.run("UPDATE subagents SET last_report_at=? WHERE id=?", Date.now(), row.id);
    notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread: await this.host.thread(), actor: row.id });
    const result = await this.host.wake(this.input(row, narrowIdentity(JSON.parse(row.identity_json) as SubagentIdentity, report.identity), reportKey(row.id, report.requestId), reportText(report.outcome, row.id, row.task, report.text)));
    if (result === "accepted") await this.host.audit("subagent_report", { id: row.id, outcome: report.outcome, ms: Date.now() - row.created_at, chars: report.text.length });
    return result;
  }
  async expire(now: number): Promise<void> {
    const thread = await this.host.thread();
    for (const row of await this.host.db.all<Row>("SELECT * FROM subagents WHERE status='running' AND revoked=0 AND deadline>0 AND deadline<=?", now)) {
      const cancelStartedAt = Date.now();
      this.cancellingTools.add(row.id);
      try {
        const [wsRes, childState] = await Promise.all([
          this.host.cancelWorkspace ? this.host.cancelWorkspace(row.id).catch(() => "unreachable" as const) : Promise.resolve("no_sandbox" as const),
          this.child(thread, row.id).cancel({ propagateWorkspace: false }).catch(error => {
            logDiag(this.host.env, this.host.ctx, { event: "subagent_cancel_failed", thread, actor: row.id, error });
            return undefined;
          }),
        ]);
        const finishedBeforeCancel = childState && (childState.status === "done" || childState.status === "failed")
          && (wsRes === "no_sandbox" || (typeof wsRes === "object" && wsRes.preventedQueued === 0 && wsRes.abortedInFlight === 0 && wsRes.committingIds.length === 0));
        if (finishedBeforeCancel) { await this.apply(row.id, childState); continue; }
        const cancellation = summarizeSubagentCancellation("cancelled", wsRes, true);
        if (cancellation.confirmation === "unknown") await this.markWorkspaceUnknown(row.id);
        const timeoutNote = cancellation.mayHaveSideEffects
          ? `超过限时 ${span(row.timeout_ms)} 仍未完成，已取消（${cancellation.message}）。`
          : `超过限时 ${span(row.timeout_ms)} 仍未完成，已取消。`;
        await this.host.wake(this.input(row, JSON.parse(row.identity_json) as SubagentIdentity, reportKey(row.id, `timeout@${row.deadline}`), reportText("timeout", row.id, row.task, timeoutNote)));
        await this.host.db.run("UPDATE subagents SET status='timeout',ended_at=?,cancel_detail_json=? WHERE id=? AND status='running'", now, JSON.stringify(cancellation), row.id);
        await this.host.env.REQUESTS.getByName("main").updateCancelledTools(thread, row.id, cancelStartedAt - 1_000, cancellation).catch(() => {});
        await this.host.audit("subagent_report", { id: row.id, outcome: "timeout", ms: now - row.created_at, chars: 0 });
        notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: row.id });
      } finally {
        this.cancellingTools.delete(row.id);
      }
    }
  }
  async recordChildProgress(id: string, now = Date.now()): Promise<void> {
    await this.host.db.run("UPDATE subagents SET last_progress_at=? WHERE id=? AND status='running'", now, id);
  }
  private async childStatus(thread: string, id: string, timeoutMs = 5_000): Promise<SubagentWatchChild> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const current = await Promise.race([
        this.child(thread, id).status(),
        new Promise<undefined>((_, reject) => { timer = setTimeout(() => reject(new Error("subagent_status_timeout")), timeoutMs); }),
      ]);
      if (!current) return "unreachable";
      return { status: current.meta.status, version: current.meta.version, progress: current.meta.progress, activityAt: current.meta.activityAt, live: current.live };
    } catch {
      return "unreachable";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  async checkWatch(now = Date.now(), config?: SubagentWatchConfig & { intervalMs?: number; statusTimeoutMs?: number }): Promise<void> {
    const intervalMs = config?.intervalMs ?? WATCH_INTERVAL_MS, statusTimeoutMs = config?.statusTimeoutMs ?? 5_000;
    const candidates = await this.host.db.all<Row>("SELECT * FROM subagents WHERE status='running' AND revoked=0 AND COALESCE(last_watch_at, created_at)+?<=? ORDER BY created_at ASC LIMIT 20", intervalMs, now);
    if (!candidates.length) return;
    const thread = await this.host.thread();
    for (const row of candidates) {
      const origin = JSON.parse(row.origin_json) as SubagentOrigin;
      if (!await this.sourceActive(origin)) {
        await this.host.db.run("UPDATE subagents SET revoked=1 WHERE id=? AND status='running'", row.id);
        continue;
      }
      const child = await this.childStatus(thread, row.id, statusTimeoutMs);
      await this.host.db.run("UPDATE subagents SET last_watch_at=? WHERE id=? AND status='running'", now, row.id);
      const decision = evaluateSubagentWatch({
        now, createdAt: row.created_at,
        lastUpdateAt: Math.max(row.created_at, row.last_progress_at ?? 0, row.last_report_at ?? 0, row.watch_alert_at ?? 0),
        watchAlertAt: row.watch_alert_at, child, config,
      });
      if (decision.action === "noop") continue;
      const identity = JSON.parse(row.identity_json) as SubagentIdentity;
      if (decision.action === "sync_ended") {
        await this.apply(row.id, { status: decision.status, version: decision.version });
        await this.host.db.run("UPDATE subagents SET status=?,ended_at=COALESCE(ended_at,?) WHERE id=? AND status='running'", decision.status, now, row.id);
        notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: row.id });
        if (decision.status !== "cancelled" && (!row.last_report_at || row.last_report_at < Math.max(row.created_at, row.last_progress_at ?? 0))) {
          const seq = (row.watch_seq ?? 0) + 1;
          const detail = `子任务已变为 ${STATUS_TEXT[decision.status]}${decision.progress?.text ? `（最近结果：${decision.progress.text}）` : ""}，已自动同步状态。`;
          await this.host.wake(this.input(row, identity, reportKey(row.id, `watch-sync@${seq}`), watchReportText("sync", row.id, row.task, detail)));
          await this.host.db.run("UPDATE subagents SET watch_seq=?,last_progress_at=?,watch_alert_at=? WHERE id=?", seq, now, now, row.id);
          await this.host.audit("subagent_watch", { id: row.id, action: "sync_ended", status: decision.status, seq });
        }
        continue;
      }
      const seq = (row.watch_seq ?? 0) + 1;
      const liveSummary = child === "unreachable" ? "" : formatSubagentLiveSummary(now, { createdAt: row.created_at, progress: child.progress, activityAt: child.activityAt, live: child.live });
      if (decision.action === "progress") {
        const detail = `${liveSummary}。\n子任务仍在正常推进中。请用 sendIM(final:false) 简短同步一句当前进展给用户，勿重复前面已说明过的限制，发完继续等待子任务完成（不要取消或宣告结束）。`;
        await this.host.wake(this.input(row, identity, reportKey(row.id, `watch-progress@${seq}`), watchReportText("progress", row.id, row.task, detail)));
        await this.host.db.run("UPDATE subagents SET watch_seq=?,last_progress_at=?,watch_alert_at=? WHERE id=?", seq, now, now, row.id);
        await this.host.audit("subagent_watch", { id: row.id, action: "progress", idleMs: decision.idleMs, seq });
        continue;
      }
      const detail = decision.reason === "unreachable"
        ? `已运行 ${formatDurationBrief(Math.max(1, now - row.created_at))}，但连续巡检无法获取子 agent 运行状态（可能异常或失联）。\n请简短告知用户可能遇到异常，并检查状态后决定是否用 subagent(action="message", mode="steer") 挽救或 cancel 重试。`
        : `已运行 ${formatDurationBrief(Math.max(1, now - row.created_at))}，已超过 ${formatDurationBrief(decision.idleMs ?? 0)} 无任何模型或工具活动（${liveSummary}）。\n请向用户说明当前可能卡住的位置，并用 subagent(action="message", mode="steer") 纠偏或 cancel 后换方案重试。`;
      await this.host.wake(this.input(row, identity, reportKey(row.id, `watch-stall@${seq}`), watchReportText("stall", row.id, row.task, detail)));
      await this.host.db.run("UPDATE subagents SET watch_seq=?,last_progress_at=?,watch_alert_at=? WHERE id=?", seq, now, now, row.id);
      await this.host.audit("subagent_watch", { id: row.id, action: "stall", reason: decision.reason, ...(decision.idleMs !== undefined ? { idleMs: decision.idleMs } : {}), seq });
    }
  }
  nextDeadline(db: SqliteExecutor = this.host.db): Promise<number | undefined> { return db.get<{ at: number | null }>("SELECT MIN(deadline) AS at FROM subagents WHERE status='running' AND deadline>0").then(r => r?.at ?? undefined); }
  nextWatch(db: SqliteExecutor = this.host.db, intervalMs = WATCH_INTERVAL_MS): Promise<number | undefined> {
    return db.get<{ at: number | null }>("SELECT MIN(COALESCE(last_watch_at, created_at)+?) AS at FROM subagents WHERE status='running' AND revoked=0", intervalMs).then(r => r?.at ?? undefined);
  }
  async list(): Promise<SubagentView[]> {
    const rows = await this.host.db.all<Row>("SELECT * FROM subagents ORDER BY created_at DESC LIMIT 50");
    const wsMap = new Map<string, SubagentWorkspaceInfo>();
    if (rows.length > 0) {
      const placeholders = rows.map(() => "?").join(",");
      const wsRows = await this.host.db.all<WorkspaceRow>(
        `SELECT * FROM subagent_workspaces WHERE subagent_id IN (${placeholders})`,
        ...rows.map(r => r.id),
      );
      for (const ws of wsRows) wsMap.set(ws.subagent_id, workspaceInfoFromRow(ws));
    }
    return rows.map(row => {
      const as = (JSON.parse(row.identity_json) as SubagentIdentity).as, origin = JSON.parse(row.origin_json) as SubagentOrigin, sandboxId = origin.capabilities?.sandboxId;
      const workspace = wsMap.get(row.id);
      return {
        ...(sandboxId ? { sandboxId } : {}),
        ...(origin.model ? { model: origin.model } : {}),
        ...(workspace ? { workspace } : {}),
        id: row.id,
        task: clip(row.task, 200),
        summary: row.summary ?? shortSummary(row.task),
        status: row.status,
        createdAt: row.created_at,
        deadline: row.deadline || null,
        ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
        ...(row.last_report_at === null ? {} : { lastReportAt: row.last_report_at }),
        ...(as ? { spawner: `${as.owner ? "owner" : "成员"} ${as.userId}` } : {}),
      };
    });
  }
  async access(id: string, completed = false, includeLifecycle = false): Promise<{ scope: string; identity: SubagentIdentity; origin: SubagentOrigin; revoked: boolean } | undefined> {
    if (!completed && this.cancellingTools.has(id)) return;
    const row = await this.row(id);
    if (!row || row.status !== "running" && !(completed && (row.status === "done" || row.status === "failed" || (includeLifecycle && (row.status === "timeout" || row.status === "cancelled"))))) return;
    const origin = JSON.parse(row.origin_json) as SubagentOrigin;
    const active = await this.sourceActive(origin);
    const revoked = !active || (Boolean(row.revoked) && !(includeLifecycle && completed));
    const fenced = await this.workspaceFenced(id, origin.capabilities);
    if (fenced && !includeLifecycle) return;
    const safeOrigin = fenced ? { ...origin, capabilities: { coding: false } } : origin;
    return { scope: scopeOf(safeOrigin.target), origin: safeOrigin, revoked, identity: confirmedIdentity(JSON.parse(row.identity_json) as SubagentIdentity, ownerIds(this.host.env)) };
  }
  async refresh(id: string): Promise<void> {
    const thread = await this.host.thread(), c = await this.child(thread, id).status();
    if (c) { await this.apply(id, { status: c.meta.status, version: c.meta.version }); notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id }); }
  }
  private async reclaim(target: string | string[], force?: boolean) {
    const start = Date.now();
    const items = [];
    const lines = [];
    for (const id of typeof target === "string" ? [target] : target) {
      const timer = new ReclaimTimer();
      let result: ReclaimReply;
      try {
        result = this.host.reclaimWorkspace
          ? await this.host.reclaimWorkspace(id, { force })
          : { text: "当前运行环境不支持工作区 reclaim。", error: true, status: "failed", timing: timer.finish() };
      } catch {
        result = { text: "回收工作区异常，请核实当前状态。", error: true, status: "failed", timing: timer.finish() };
      }
      const item = { id, ok: !result.error, status: result.status, text: result.text, error: Boolean(result.error), timing: result.timing };
      const text = reclaimText(result);
      if (typeof target === "string") return { ...reply(text, item.error), details: item };
      items.push(item);
      lines.push(`${item.ok ? "成功" : "失败"} · ${text.includes(id) ? text : `${id} ${text}`}`);
    }
    const total = items.length;
    const succeeded = items.filter(item => item.ok).length;
    const failed = total - succeeded;
    const totalMs = Math.max(0, Date.now() - start);
    const summary = `批量回收 ${total} 项，成功 ${succeeded} 项，失败 ${failed} 项，耗时 ${totalMs} ms。`;
    return { ...reply([summary, ...lines].join("\n"), failed > 0), details: { total, succeeded, failed, totalMs, items } };
  }
  tool(caller: (api: ToolExecutionApi, context: Context, selection: SubagentCallerSelection) => Promise<SubagentCaller | undefined>, model: () => Promise<ModelSelection>) {
    return defineTool({
      name: "subagent", description: DESCRIPTION, parameters: PARAMETERS, replay: "safe",
      execute: async (args, api, context) => {
        if ((args.sandboxId || args.sandbox || args.sandboxStorage || args.sandboxPlacement || args.commit !== undefined || args.autoCommit !== undefined || args.mcpTools) && args.action !== "spawn") {
          return reply("sandboxId、sandbox、sandboxPlacement、sandboxStorage、commit、autoCommit 与 mcpTools 只用于 spawn；已有子任务不能改绑。", true);
        }
        if (args.sandboxId && args.sandbox === "isolated") return reply("sandboxId 与 sandbox='isolated' 不能同时传入；绑定已有工作区请只传 sandboxId，新建隔离工作区请传 sandbox='isolated'。", true);
        if (args.sandboxStorage && args.sandbox !== "isolated") return reply("sandboxStorage 仅可与 sandbox='isolated' 同用。", true);
        if ((args.sandboxPlacement || args.commit !== undefined || args.autoCommit !== undefined) && args.sandbox !== "branch" && args.sandbox !== "snapshot") {
          return reply("sandboxPlacement、commit 与 autoCommit 仅可与 sandbox='branch' 或 'snapshot' 同用。", true);
        }
        if ((args.targetBranch !== undefined || args.expectedTargetCommit !== undefined) && args.action !== "merge") {
          return reply("targetBranch 与 expectedTargetCommit 仅可与 action='merge' 同用。", true);
        }
        if (args.force !== undefined && args.action !== "reclaim") {
          return reply("force 仅可与 action='reclaim' 同用。", true);
        }
        if (args.ids !== undefined && args.action !== "reclaim" && args.action !== "merge") return reply("ids 仅可用于 merge 或 reclaim。", true);
        if (args.action === "merge") {
          if ((args.id === undefined) === (args.ids === undefined)) return reply("merge 必须且只能传 id 或 ids 之一。", true);
          const invalid = mergeValidationError(args.ids ?? [args.id], args);
          if (invalid) return reply(invalid, true);
        }
        if (args.action === "reclaim") {
          if ((args.id === undefined) === (args.ids === undefined)) return reply("reclaim 必须且只能传 id 或 ids 之一。", true);
          if (!validReclaimIds(args.ids ?? [args.id])) return reply(`reclaim 需要 1 至 ${MAX_RECLAIM_IDS} 个有效且不重复的子 agent ID。`, true);
        }
        if (args.model && !["spawn", "message", "set_model"].includes(args.action)) return reply("model 只用于 spawn、message 或 set_model。", true);
        if (args.mode && args.action !== "message") return reply("mode 只用于 message。", true);
        if (args.mode === "steer" && args.model) return reply("mode='steer' 不能与 model 切换同用；需要切换模型请省略 mode。", true);
        if (args.action === "spawn" && (!args.task || args.id || args.text)) return reply("spawn 需要 task 与任务短简介 summary（可选 timeoutMs、model、sandbox）", true);
        if (args.action === "spawn" && !validSpawnTimeout(args.timeoutMs)) return reply("timeoutMs 必须为至少 1000 的安全整数，且截止时间不能溢出。", true);
        if (args.action === "set_model" && (!args.id || !args.model)) return reply("set_model 需要 id 与 model", true);
        if (args.action === "message" && (!args.id || !args.text)) return reply("message 需要 id 与 text", true);
        if ((args.action === "cancel" || args.action === "diff") && !args.id) {
          return reply(`${args.action} 需要 id`, true);
        }
        const seed = `${api.conversationId}:${api.taskId}`;
        const allocatesNewWorkspace = args.action === "spawn"
          && (args.sandbox === "isolated" || args.sandbox === "branch" || args.sandbox === "snapshot");
        let preResolvedModel: ModelSelection | undefined;
        let existingRow: Row | undefined;
        let expectedSubagentId: string | undefined;
        let replaySandboxId: string | undefined;
        if (args.action === "spawn") {
          expectedSubagentId = await stableId(`${await this.host.thread()}:${seed}`);
        }
        if (allocatesNewWorkspace) {
          const preWho = await caller(api, context, { spawn: false });
          if (!preWho) return reply("子 agent 只能在有效任务回合使用（用户消息、已确证的子 agent 汇报或自有子 agent 阶段通信）；本轮请勿重试。", true);
          if (args.model) {
            if (preWho.identity.turn !== "message" || !preWho.identity.as?.owner) return reply("只有 owner 权限的非子任务交互回合可以指定或切换子 agent 的模型。", true);
            const check = await this.host.env.REGISTRY.getByName("main").validateModel(args.model);
            if (!check.ok) return reply(`目标模型不可用（${check.reason}），请先经 codemode 调用 model_manage 查看已就绪模型。`, true);
            preResolvedModel = args.model;
          } else {
            preResolvedModel = await model();
          }
          existingRow = await this.row(expectedSubagentId!);
          if (existingRow?.status === "failed") {
            return reply("子 agent 启动失败，请稍后再试。", true);
          }
          if (existingRow) {
            replaySandboxId = (JSON.parse(existingRow.origin_json) as SubagentOrigin).capabilities?.sandboxId;
          }
        }
        const allocatingNew = allocatesNewWorkspace && !existingRow;
        let who: SubagentCaller | undefined;
        try {
          who = await caller(api, context, {
            spawn: args.action === "spawn",
            ...(expectedSubagentId ? { subagentId: expectedSubagentId } : {}),
            sandboxId: replaySandboxId ?? args.sandboxId,
            sandbox: existingRow ? undefined : args.sandbox,
            sandboxPlacement: existingRow ? undefined : args.sandboxPlacement,
            sandboxStorage: existingRow ? undefined : args.sandboxStorage,
            sandboxSeed: seed,
            sandboxLabel: args.summary,
            commit: existingRow ? undefined : args.commit,
            autoCommit: existingRow ? undefined : args.autoCommit,
            mcpTools: args.mcpTools,
          });
        } catch (error) {
          if (sandboxFailure(error) === "shared_submount_capacity") return reply(formatSandboxFailure("shared_submount_capacity", error), true);
          const code = error instanceof Error ? error.message : "sandbox_error";
          if (code === "permission_denied") return reply("当前回合无权新建或指定该工作区。", true);
          if (code === "sandbox_not_assigned") return reply("指定的 sandboxId 不存在或无权访问；请先用 sandbox_list 查看可用工作区。", true);
          if (code === "sandbox_limit") return reply("隔离工作区已达 256 个上限，请先用 sandbox_delete 回收已完成的隔离工作区。", true);
          if (code === "layerfs_unconfigured") return reply("LayerFS 存储未配置，无法创建 layerfs 工作区或分支；请改用 scratch 或省略相关参数。", true);
          if (code === "layerfs_required") return reply("sandbox='branch' / 'snapshot' 需要基于 layerfs 持久化工作区（当前父工作区为 scratch）；请先切换到 layerfs 工作区，或改用 sandbox='isolated'。", true);
          if (code === "readonly_workspace") return reply("当前只读快照工作区不能派生可写子分支。", true);
          if (code === "not_found" || code === "commit_not_found") return reply("指定的分支或提交不存在，请检查 commit 或父工作区状态。", true);
          if (code === "layerfs_conflict" || code === "operation_conflict" || code === "invalid_request") return reply(`工作区分配参数无效或冲突（${code}）。`, true);
          throw error;
        }
        if (!who) return reply("子 agent 只能在有效任务回合使用（用户消息、已确证的子 agent 汇报或自有子 agent 阶段通信）；本轮请勿重试。", true);
        if (args.action === "set_model") { const res = await this.setModel(who, args.id!, args.model!, seed); return reply(res.text, res.error); }
        if (args.model && !allocatesNewWorkspace) {
          if (who.identity.turn !== "message" || !who.identity.as?.owner) return reply("只有 owner 权限的非子任务交互回合可以指定或切换子 agent 的模型。", true);
          const check = await this.host.env.REGISTRY.getByName("main").validateModel(args.model);
          if (!check.ok) return reply(`目标模型不可用（${check.reason}），请先经 codemode 调用 model_manage 查看已就绪模型。`, true);
        }
        if (args.action === "spawn") {
          const allocatedId = allocatingNew ? who.origin.capabilities?.sandboxId : undefined;
          let spawnEntered = false;
          try {
            const selectedModel = preResolvedModel ?? args.model ?? await model();
            spawnEntered = true;
            const isolatedPlacement = args.sandbox === "isolated" || who.origin.capabilities?.placement === "isolated";
            const res = await this.spawn(who, args.task!, args.timeoutMs, selectedModel, seed, args.summary, isolatedPlacement, allocatingNew);
            return reply(res.text, res.error, res.dispatch);
          } catch (error) {
            if (!spawnEntered && allocatingNew && who.origin.capabilities) {
              if (this.host.cleanupWorkspaceOnFailedSpawn) {
                await this.host.cleanupWorkspaceOnFailedSpawn(expectedSubagentId!, who.origin.capabilities, who.workspaceInit).catch(() => {});
              } else if (allocatedId && who.workspaceInit?.allocated?.resource) {
                await this.cleanupIsolatedSandbox(await this.host.thread(), allocatedId);
              }
            }
            throw error;
          }
        }
        if (args.action === "message") { const res = await this.message(who, args.id!, args.text!, seed, args.model, args.mode === "steer"); return reply(res.text, res.error, res.dispatch); }
        if (args.action === "cancel") { const res = await this.cancelWithDetails(args.id!); return res ? reply(`子 agent ${args.id}：${STATUS_TEXT[res.status]}（${res.cancellation.message}）`) : reply(`本会话没有子 agent ${args.id}`, true); }
        if (args.action === "diff" || args.action === "merge" || args.action === "reclaim") {
          const trusted = who.origin.trust ? who.origin.trust === "trusted" : who.origin.domain !== "external";
          if (!who.identity.as?.owner || !trusted) return reply("只有 owner 会话可以操作子任务分支 diff / merge / reclaim。", true);
          if (args.action === "diff") {
            const res = this.host.diffWorkspace ? await this.host.diffWorkspace(args.id!) : { text: "当前运行环境不支持分支 diff。", error: true as const };
            return reply(res.text, res.error);
          }
          if (args.action === "merge") {
            const opts = {
              ...(args.targetBranch ? { targetBranch: args.targetBranch } : {}),
              ...(args.expectedTargetCommit ? { expectedTargetCommit: args.expectedTargetCommit } : {}),
              ...(args.summary ? { message: args.summary } : {}),
            };
            if (args.ids) {
              if (!this.host.mergeWorkspaces) return reply("当前运行环境不支持批量合并。", true);
              const res = await this.host.mergeWorkspaces(args.ids, opts);
              return { ...reply(res.text, res.error), details: res.details };
            }
            if (!this.host.mergeWorkspace) return reply("当前运行环境不支持分支 merge。", true);
            const res = await this.host.mergeWorkspace(args.id!, opts);
            return reply(res.text, res.error);
          }
          return this.reclaim(args.ids ?? args.id!, args.force);
        }
        const items = await this.list(), running = items.filter(v => v.status === "running");
        const liveMap = new Map<string, SubagentWatchChild>();
        if (running.length) {
          const thread = await this.host.thread();
          await Promise.all(running.map(async v => liveMap.set(v.id, await this.childStatus(thread, v.id, 3_000))));
        }
        const now = Date.now();
        return reply(items.map(v => {
          const live = liveMap.get(v.id);
          const liveText = !live ? "" : live === "unreachable" ? " · 实时状态暂不可达" : ` · ${formatSubagentLiveSummary(now, { createdAt: v.createdAt, progress: live.progress, activityAt: live.activityAt, live: live.live })}`;
          const wsText = v.workspace
            ? ` · 模式 ${v.workspace.mode}(${v.workspace.placement})${v.workspace.branch ? ` · 分支 ${v.workspace.branch}` : ""} · 合并 ${v.workspace.mergeStatus} · 回收 ${v.workspace.reclaimStatus}`
            : "";
          return `${v.id} · ${STATUS_TEXT[v.status]}${v.model ? ` · 模型 ${v.model.provider}/${v.model.id}` : ""}${v.sandboxId ? " · 沙箱 " + v.sandboxId : ""}${wsText} · 派出 ${formatBeijingTime(v.createdAt)}（北京时间）${liveText} · 任务：${clip(v.task.replace(/\s+/g, " "), 80)}`;
        }).join("\n") || "本会话没有子 agent。");
      },
    });
  }
}
