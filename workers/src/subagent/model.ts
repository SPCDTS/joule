import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { PrincipalTrust } from "../auth/policy";
import type { CodemodeUsageDelta } from "../codemode-rank";
import type { McpCapabilitySnapshot } from "../mcp/policy";
import type { SkillRuntimeSnapshot } from "../skills";
import type { ModelSelection } from "../settings";
import type { TurnKind } from "../policy";
import type { CancelConfirmation, WorkspaceCancelStage, WorkspaceCancelStatus, WorkspaceCancelSummary } from "../sandbox/client";
import { isValidLayerfsBranchName, isValidLayerfsCommitRef } from "../sandbox/layerfs-identity";
import { sha256Hex } from "../shared/hash";
import { containsSecret, redactInPlace } from "../shared/redact";
import { stripProviderMarkup } from "../send-clean";

export type AgentDescription = { kind: "task" | "progress" | "result"; text: string; updatedAt: number };
type SubagentPerson = { userId: string; nickname: string; owner: boolean; admin?: true };
export type SubagentIdentity = { turn: TurnKind; as?: SubagentPerson };
export type SubagentStatus = "running" | "done" | "failed" | "cancelled";
export type ParentSubagentStatus = SubagentStatus | "timeout";
export type SubagentCancellation = {
  cancelScheduling: boolean;
  abortRequested: boolean;
  confirmation: CancelConfirmation;
  stage: WorkspaceCancelStage;
  status: WorkspaceCancelStatus;
  mayHaveSideEffects: boolean;
  message: string;
  committingIds?: string[];
  committedIds?: string[];
};
export type SubagentState = { status: SubagentStatus; version: number; cancellation?: SubagentCancellation };
export function summarizeSubagentCancellation(
  childStatus: ParentSubagentStatus,
  workspace: WorkspaceCancelSummary | "unreachable" | "no_sandbox",
  cancelScheduling = true,
): SubagentCancellation {
  if (
    (childStatus === "done" || childStatus === "failed")
    && (workspace === "no_sandbox" || (typeof workspace === "object" && workspace.preventedQueued === 0 && workspace.abortedInFlight === 0 && workspace.committingIds.length === 0))
  ) {
    const committedIds = typeof workspace === "object" ? workspace.committedIds : [];
    return {
      cancelScheduling: false,
      abortRequested: false,
      confirmation: "confirmed",
      stage: committedIds.length ? "committed" : "idle",
      status: committedIds.length ? "already_committed" : "nothing_running",
      mayHaveSideEffects: false,
      message: "子任务已结束，无需取消后续调度，当前无在途工作区操作。",
      ...(committedIds.length ? { committedIds } : {}),
    };
  }
  if (workspace === "unreachable") {
    return {
      cancelScheduling,
      abortRequested: true,
      confirmation: "unknown",
      stage: "executing",
      status: "abort_requested_unknown",
      mayHaveSideEffects: true,
      message: "已取消子任务后续调度；已请求中止在途操作，但未收到执行端终止确认，结果未知，仍可能有副作用。",
    };
  }
  if (workspace === "no_sandbox") {
    return {
      cancelScheduling,
      abortRequested: false,
      confirmation: "confirmed",
      stage: "idle",
      status: "nothing_running",
      mayHaveSideEffects: false,
      message: "已取消子任务后续调度；当前无关联工作区在途操作。",
    };
  }
  const priorNote = workspace.committedIds.length > 0 && workspace.status !== "already_committed"
    ? `（此前同子任务另有 ${workspace.committedIds.length} 次已提交工作区操作予以保留）`
    : "";
  const extraIds = {
    ...(workspace.committingIds.length ? { committingIds: workspace.committingIds } : {}),
    ...(workspace.committedIds.length ? { committedIds: workspace.committedIds } : {}),
  };
  if (workspace.status === "abort_requested_unknown") {
    return {
      cancelScheduling,
      abortRequested: true,
      confirmation: "unknown",
      stage: workspace.operations.find(o => o.status === "abort_requested_unknown")?.stage ?? "executing",
      status: "abort_requested_unknown",
      mayHaveSideEffects: true,
      message: `已取消子任务后续调度；已请求中止在途操作，但未收到执行端终止确认，结果未知，仍可能有副作用。${priorNote}`,
      ...extraIds,
    };
  }
  if (workspace.status === "committing") {
    return {
      cancelScheduling,
      abortRequested: true,
      confirmation: "unknown",
      stage: "committing",
      status: "committing",
      mayHaveSideEffects: true,
      message: `已取消子任务后续调度；已请求中止在途操作，但当前操作已进入提交阶段（未中止提交），结果尚未确认，仍可能有副作用。${priorNote}`,
      ...extraIds,
    };
  }
  if (workspace.status === "already_committed") {
    return {
      cancelScheduling,
      abortRequested: true,
      confirmation: "confirmed",
      stage: "committed",
      status: "already_committed",
      mayHaveSideEffects: true,
      message: "已取消子任务后续调度；已请求中止在途操作，但目标工作区操作已完成提交并保留结果（已有持久化副作用）。",
      ...extraIds,
    };
  }
  if (workspace.status === "aborted_confirmed") {
    const abortedOps = workspace.operations.filter(o => o.status === "aborted_confirmed");
    const stage: WorkspaceCancelStage = abortedOps.some(o => o.stage === "executing")
      ? "executing"
      : abortedOps.some(o => o.stage === "setup")
        ? "setup"
        : "queued";
    const message = stage === "executing"
      ? `已取消子任务后续调度；已请求中止在途操作；已确认执行端终止且未提交写入已丢弃。${priorNote}`
      : stage === "setup"
        ? `已取消子任务后续调度；已拦截准备阶段的工作区操作（未执行命令，无副作用）。${priorNote}`
        : `已取消子任务后续调度；已阻止排队中的工作区操作启动（无副作用）。${priorNote}`;
    return {
      cancelScheduling,
      abortRequested: true,
      confirmation: "confirmed",
      stage,
      status: "aborted_confirmed",
      mayHaveSideEffects: false,
      message,
      ...extraIds,
    };
  }
  return {
    cancelScheduling,
    abortRequested: true,
    confirmation: "confirmed",
    stage: "idle",
    status: "nothing_running",
    mayHaveSideEffects: false,
    message: `已取消子任务后续调度；已请求检查工作区，当前无在途操作。${priorNote}`,
    ...extraIds,
  };
}
export type SubagentWorkspaceMode = "shared" | "isolated" | "branch" | "snapshot";
export type SubagentWorkspacePlacement = "shared" | "isolated";
export type SubagentMergeStatus = "none" | "pending" | "merged" | "fast_forward" | "conflict" | "skipped";
export type SubagentReclaimStatus = "active" | "reclaimed" | "blocked_unknown" | "blocked_pinned" | "failed";
export type SubagentReclaimPhase = "none" | "fencing" | "detached" | "removing_branch" | "cleaning_resource" | "reclaimed";
export type ReclaimTiming = {
  preflightMs: number;
  historyQueueWaitMs: number;
  verifyMs: number;
  detachMs: number;
  removeBranchMs: number;
  cleanupResourceMs: number;
  totalMs: number;
};
type ReclaimStep = Exclude<keyof ReclaimTiming, "totalMs" | "historyQueueWaitMs">;

export class ReclaimTimer {
  unmountMs = 0;
  private phase: ReclaimStep = "preflightMs";
  private phaseQueueWaitMs = 0;
  private readonly timing: ReclaimTiming = { preflightMs: 0, historyQueueWaitMs: 0, verifyMs: 0, detachMs: 0, removeBranchMs: 0, cleanupResourceMs: 0, totalMs: 0 };
  private since = Date.now();

  addHistoryQueueWait(ms = 0): void {
    if (Number.isFinite(ms) && ms > 0) this.phaseQueueWaitMs += ms;
  }

  enter(next: ReclaimStep): void {
    const now = Date.now();
    const elapsed = Math.max(0, now - this.since);
    const wait = Math.min(elapsed, this.phaseQueueWaitMs);
    this.timing.historyQueueWaitMs += wait;
    this.phaseQueueWaitMs = 0;
    this.timing[this.phase] += elapsed - wait;
    this.timing.totalMs += elapsed;
    this.since = now;
    this.phase = next;
  }

  finish(): ReclaimTiming {
    this.enter(this.phase);
    const { detachMs, removeBranchMs } = this.timing;
    const unmount = Number.isFinite(this.unmountMs) ? Math.max(0, Math.min(removeBranchMs, this.unmountMs)) : 0;
    return { ...this.timing, detachMs: detachMs + unmount, removeBranchMs: removeBranchMs - unmount };
  }
}

export type SubagentWorkspaceInfo = {
  parentSandboxId: string;
  mode: SubagentWorkspaceMode;
  placement: SubagentWorkspacePlacement;
  storageKind: "scratch" | "layerfs";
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
  diffSummary?: { files: number; paths: string[] };
  mergeStatus: SubagentMergeStatus;
  mergeCommit?: string | null;
  mergeTargetBranch?: string | null;
  mergedAt?: number;
  reclaimStatus: SubagentReclaimStatus;
  reclaimPhase?: SubagentReclaimPhase;
};
export type SubagentCapabilities = {
  sandboxId?: string;
  sandboxExplicit?: boolean;
  sandboxMode?: SubagentWorkspaceMode;
  placement?: SubagentWorkspacePlacement;
  storeKey?: string;
  project?: string;
  branch?: string;
  branchId?: string;
  mountKey?: string;
  mountPath?: string;
  baselineCommit?: string;
  readOnly?: boolean;
  mcp?: McpCapabilitySnapshot;
  skillRuntime?: SkillRuntimeSnapshot;
  coding?: boolean;
};
export type SubagentMeta = { parent: string; id: string; task: string; createdAt: number; trust?: Exclude<PrincipalTrust, "readonly">; mode?: "direct" | "schedule" | "peer"; domain?: "owner" | "autonomous" | "external"; identity: SubagentIdentity; model: ModelSelection; lastModelOp?: string; summary?: string; progress?: AgentDescription; activityAt?: number; capabilities?: SubagentCapabilities; status: SubagentStatus; endedAt?: number; reportCount: number; version: number; cancellation?: SubagentCancellation };
export type SubagentStart = Pick<SubagentMeta, "parent" | "id" | "task" | "summary" | "trust" | "mode" | "domain" | "identity" | "model" | "capabilities"> & {
  codemodeWeights?: Record<string, number>;
};
export type SubagentReport = { subagentId: string; requestId: string; text: string; identity: SubagentIdentity; outcome: "done" | "failed"; state: SubagentState; codemodeUsage?: CodemodeUsageDelta[] };

export function isOwnerTrustedSubagent(
  meta: Pick<SubagentMeta, "parent" | "identity" | "trust" | "domain">,
): boolean {
  return (
    meta.parent === "owner" &&
    meta.identity.as?.owner === true &&
    meta.trust !== "sandboxed" &&
    meta.domain !== "external"
  );
}

export type SubagentLiveActivity = {
  phase: "idle" | "model" | "tool";
  toolName?: string;
  toolStartedAt?: number;
  lastEventAt: number;
  modelCalls?: number;
  toolCalls?: number;
  lastToolName?: string;
  lastToolAt?: number;
};
export type SubagentWatchChild = { status: SubagentStatus; version: number; progress?: AgentDescription; activityAt?: number; live?: SubagentLiveActivity } | "unreachable";
export type SubagentWatchConfig = { stallMs?: number; progressNudgeMs?: number; cooldownMs?: number };
export type SubagentWatchDecision =
  | { action: "noop" }
  | { action: "sync_ended"; status: Exclude<SubagentStatus, "running">; version: number; progress?: AgentDescription }
  | { action: "stall"; reason: "unreachable" | "inactive"; idleMs?: number; lastEventAt?: number }
  | { action: "progress"; idleMs: number; lastEventAt: number };

export const MIN_TIMEOUT_MS = 1000, RETENTION_MS = 14 * 86400_000, SUBAGENT_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const MAX_RECLAIM_IDS = 16;
const subagentIdPattern = new RegExp(`^${SUBAGENT_ID}$`);
export function validReclaimIds(ids: unknown): ids is string[] {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_RECLAIM_IDS) return false;
  for (const id of ids) if (typeof id !== "string" || !subagentIdPattern.test(id)) return false;
  return new Set(ids).size === ids.length;
}

export function isValidMergeTargetBranch(branch: string): boolean {
  return typeof branch === "string" && isValidLayerfsBranchName(branch) && branch !== "main" && !branch.startsWith("sn-");
}

export function mergeValidationError(ids: unknown, opts: { targetBranch?: string; expectedTargetCommit?: string }): string | undefined {
  const { targetBranch, expectedTargetCommit } = opts;
  if (!validReclaimIds(ids)) return `merge 需要 1 至 ${MAX_RECLAIM_IDS} 个有效且不重复的子 agent ID。`;
  if (targetBranch !== undefined && !isValidMergeTargetBranch(targetBranch)) {
    return "targetBranch 必须为有效的父分支名，不能是 main 或以 sn- 开头。";
  }
  if (expectedTargetCommit !== undefined && (typeof expectedTargetCommit !== "string" || !isValidLayerfsCommitRef(expectedTargetCommit))) {
    return "expectedTargetCommit 格式非法，须为 8–66 位无前缀小写十六进制提交或层 ID。";
  }
}

export const WATCH_INTERVAL_MS = 3 * 60_000, STALL_THRESHOLD_MS = 5 * 60_000, PROGRESS_NUDGE_MS = 6 * 60_000, WATCH_ALERT_COOLDOWN_MS = 10 * 60_000, PROGRESS_STALE_MS = 3 * 60_000;
export const subagentName = (parent: string, id: string) => `sub:${parent}:${id}`, reportKey = (id: string, requestId: string) => `subagent-report:${id}:${requestId}`;
export const clip = (text: string, max: number) => text.length > max ? text.slice(0, max) + `…（截断，共 ${text.length} 字）` : text;
const cleanTaskTitle = (task: string) => clip(redactInPlace(task.replace(/\s+/g, " ")).text, 80);
export function formatDurationBrief(ms: number): string {
  if (ms <= 0) return "刚刚";
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`;
}
export function formatSubagentLiveSummary(now: number, input: { createdAt: number; progress?: AgentDescription; activityAt?: number; live?: SubagentLiveActivity }): string {
  const ran = formatDurationBrief(Math.max(1, now - input.createdAt));
  const phase = input.live?.phase === "tool"
    ? `执行工具 ${input.live.toolName || "未知工具"}${input.live.toolStartedAt ? `（已 ${formatDurationBrief(Math.max(1, now - input.live.toolStartedAt))}）` : ""}`
    : input.live?.phase === "model" ? "模型思考中" : "处理中";
  const lastEventAt = Math.max(input.live?.lastEventAt ?? 0, input.activityAt ?? 0, input.createdAt);
  const idle = now <= lastEventAt ? "刚刚" : `${formatDurationBrief(now - lastEventAt)}前`;
  const parts = [`已运行 ${ran}`, `当前阶段：${phase}`];
  const modelCalls = input.live?.modelCalls ?? 0;
  const toolCalls = input.live?.toolCalls ?? 0;
  if (modelCalls > 0 || toolCalls > 0) {
    const counts: string[] = [];
    if (modelCalls > 0) counts.push(`模型 ${modelCalls} 次`);
    if (toolCalls > 0) counts.push(`工具 ${toolCalls} 次`);
    const lastToolAt = input.live?.lastToolAt;
    const lastToolText = input.live?.lastToolName
      ? `（最近工具：${input.live.lastToolName}${lastToolAt ? `，${now <= lastToolAt ? "刚刚" : `${formatDurationBrief(now - lastToolAt)}前`}` : ""}）`
      : "";
    parts.push(`累计活动：${counts.join("、")}${lastToolText}`);
  }
  if (input.progress?.text) {
    const progressAgeMs = Math.max(0, now - input.progress.updatedAt);
    if (progressAgeMs >= PROGRESS_STALE_MS) {
      const stillMoving = lastEventAt - input.progress.updatedAt >= 60_000;
      const tag = stillMoving
        ? `${formatDurationBrief(progressAgeMs)}前上报，此后仍有工具/模型推进`
        : `${formatDurationBrief(progressAgeMs)}前上报`;
      parts.push(`最近进度（${tag}）：${input.progress.text}`);
    } else {
      parts.push(`最近进度：${input.progress.text}`);
    }
  }
  parts.push(`最近活动：${idle}`);
  return parts.join("；");
}
export function watchReportText(kind: "progress" | "stall" | "sync", id: string, task: string, detail: string): string {
  const label = kind === "progress" ? "[子 agent 进度巡检]" : kind === "stall" ? "[子 agent 疑似停滞]" : "[子 agent 状态同步]";
  return `${label} id=${id} 任务：${cleanTaskTitle(task)}\n${detail}`;
}
export function evaluateSubagentWatch(input: {
  now: number; createdAt: number; lastUpdateAt: number; watchAlertAt: number | null; child: SubagentWatchChild; config?: SubagentWatchConfig;
}): SubagentWatchDecision {
  const stallMs = input.config?.stallMs ?? STALL_THRESHOLD_MS;
  const progressNudgeMs = input.config?.progressNudgeMs ?? PROGRESS_NUDGE_MS;
  const cooldownMs = input.config?.cooldownMs ?? WATCH_ALERT_COOLDOWN_MS;
  const canAlert = input.watchAlertAt === null || input.now - input.watchAlertAt >= cooldownMs;
  if (input.child === "unreachable") return canAlert ? { action: "stall", reason: "unreachable" } : { action: "noop" };
  if (input.child.status !== "running") {
    return { action: "sync_ended", status: input.child.status, version: input.child.version, ...(input.child.progress ? { progress: input.child.progress } : {}) };
  }
  const lastEventAt = Math.max(input.child.live?.lastEventAt ?? 0, input.child.activityAt ?? 0, input.createdAt);
  const idleMs = Math.max(0, input.now - lastEventAt);
  if (idleMs >= stallMs) return canAlert ? { action: "stall", reason: "inactive", idleMs, lastEventAt } : { action: "noop" };
  const dueProgress = input.watchAlertAt === null
    ? input.now - input.lastUpdateAt >= progressNudgeMs
    : input.now - input.watchAlertAt >= cooldownMs && input.now - input.lastUpdateAt >= cooldownMs;
  return dueProgress ? { action: "progress", idleMs, lastEventAt } : { action: "noop" };
}
export function narrowIdentity(current: SubagentIdentity, next: SubagentIdentity): SubagentIdentity {
  const a = current.as, b = next.as, as = !a || !b ? undefined : a.userId === b.userId ? { ...a, owner: a.owner && b.owner } : a.owner && b.owner ? a : undefined;
  return { turn: next.turn, ...(as ? { as } : {}) };
}
export function confirmedIdentity(identity: SubagentIdentity, owners: readonly string[]): SubagentIdentity {
  const as = identity.as;
  return as && ((as.userId === "owner" && as.owner) || (as.admin === true && (as.userId === "admin:web" || as.userId === "owner")) || /^peer:[a-z][a-z0-9_-]{0,47}$/.test(as.userId) || as.owner === owners.includes(as.userId)) ? identity : { turn: identity.turn };
}
export function reportText(kind: "done" | "failed" | "timeout", id: string, task: string, text: string): string {
  const label = kind === "done" ? "[子 agent 完成]" : kind === "failed" ? "[子 agent 失败]" : "[子 agent 超时]";
  return `${label} id=${id} 任务：${clip(redactInPlace(task.replace(/\s+/g, " ")).text, 80)}\n${text}`;
}
export async function stableId(seed: string): Promise<string> {
  const h = sha256Hex(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
export function shortSummary(text: string): string {
  const clean = stripProviderMarkup(text);
  if (containsSecret(clean)) return "任务简介含敏感信息，已隐藏";
  const chars = Array.from(clean.trim().split(/[\r\n。！？]/u, 1)[0]?.replace(/\s+/gu, " ").trim() ?? "");
  return chars.length > 60 ? chars.slice(0, 59).join("") + "…" : chars.join("") || "暂无任务简介";
}
export function responseDescription(message: AssistantMessage, now: number): AgentDescription | undefined {
  if (message.stopReason === "error" || message.stopReason === "aborted") return;
  const text = message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n").trim(), match = /^【(进度|结果)】\s*([^\r\n]+)/u.exec(text);
  if (!match) return;
  const hasTools = message.content.some(b => b.type === "toolCall");
  if (match[1] === "进度" && !hasTools || match[1] === "结果" && hasTools) return;
  return { kind: match[1] === "进度" ? "progress" : "result", text: shortSummary(match[2]!), updatedAt: now };
}
export const SUBAGENT_PROGRESS_RULE = "管理页需要简短任务进度：阶段变化时，在正常的工具调用前，正文第一行写‘【进度】’加一句 15–30 字中文动作简介；最终回答第一行写‘【结果】’加一句简短结果，之后正常给出完整回答。只描述实际完成或正在做的事，不写凭据或工具原始参数。不要为更新进度单独增加回合或工具调用，同一阶段无需重复。";
