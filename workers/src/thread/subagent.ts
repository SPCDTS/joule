import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canOrchestrateSubagents, canUseCapability, canUseCoding, canUseMcp, canUseSkillRuntime, isTrustedBackground, isTrustedDirect, type TurnPrincipal } from "../auth/policy";
import { isCapabilityEnabled, type ToolPolicyConfig } from "../auth/tool-policy";
import { recordCodemodeToolUsageBatch, sanitizeCodemodeWeights, type CodemodeWeights } from "../codemode-rank";
import { childAddress, fingerprint, importFiles, incomingText, sendAgent, verifyMessage, type AgentMessage, type AgentReceipt, type AgentSend } from "../communication/service";
import { recall, turnInboundMessageIds, type RecallOptions } from "../context";
import type { Env } from "../env";
import type { McpAuthority, McpToolSelection } from "../mcp/policy";
import type { ThreadMcp } from "../mcp";
import type { SubagentCapabilityHost, SubagentCodingOperation } from "../mcp/delegated";
import type { MindDomain } from "../mind/types";
import { isOwnerActor } from "../identity";
import { ownerIds, scopeOf } from "../policy";
import { assertSharedSubmountCapacity, commitFailureDiagDetail, decodeFileRead, extractCommitFailure, extractLayerfsCliFailure, extractWorkspaceSetupFailure, formatSandboxFailure, isLoggableSandboxFailure, normalizeToolPath, sandboxFailure, WORKSPACE_ROOT, workspaceSetupDiagDetail, type ReadResult, type SandboxFailure, type WorkspaceCancelSummary } from "../sandbox/client";
import { layerfsConfigured } from "../sandbox/layerfs-gateway";
import { isValidLayerfsCommitRef, snapshotBranchName, subagentBranchName } from "../sandbox/layerfs-identity";
import { resourceSandboxName } from "../sandbox/resources";
import { fileKey, persistentFileKey } from "../sandbox/object-files";
import { issueR2TransferLink, type R2TransferDirection } from "../sandbox/r2-transfer";
import type { WorkspaceOperation, WorkspaceRunResult } from "../sandbox/workspace";
import { classifyError, logDiag } from "../shared/diagnostics";
import { sha256Hex } from "../shared/hash";
import { executeResolvedSkillBash, jsonToolResult, skillBashAuditOutcome, skillBashToolResult, skillRuntimeErrorCode } from "../skill-runtime/tools";
import type { SkillCatalog } from "../skills";
import { confirmedIdentity, isValidMergeTargetBranch, mergeValidationError, ReclaimTimer, subagentName, summarizeSubagentCancellation, type ParentSubagentStatus, type SubagentCancellation, type SubagentCapabilities, type SubagentIdentity, type SubagentReport, type SubagentWorkspacePlacement } from "../subagent/model";
import type { BatchMergeItem, BatchMergeReply, MergeOptions, ParentSubagents, ReclaimReply, SubagentCaller, SubagentCallerSelection, SubagentOrigin, SubagentReply, SubagentWorkspaceInit } from "../subagent/parent";
import { notifyAdmin } from "../requests/live-hub";
import { isInboundMail, isLifecycleSubagentReport, isWeb, isWebAdmin, parsePeerMeta, subagentIdOfReport, targetOf, type InboundRow } from "./model";

export interface ThreadSubagentDeps {
  env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; subagents: ParentSubagents; skills: SkillCatalog;
  initialize(): Promise<void>; namespace(): Promise<string>; sessionGeneration(): Promise<number>; loadToolPolicy(fresh?: boolean): Promise<ToolPolicyConfig>;
  serial<T>(work: () => Promise<T>): Promise<T>; armPump(): Promise<void>; openMcp(): Promise<ThreadMcp>; audit(kind: string, detail: object): Promise<unknown>;
  resolvePrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<TurnPrincipal | undefined>;
  codingPrincipalForInput(input: InboundRow | undefined): Promise<TurnPrincipal | undefined>; mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined>;
  codemodeWeights?(): Promise<CodemodeWeights>;
}
const errOut = (text: string) => ({ isError: true as const, output: [{ type: "text" as const, text }] });
type MergeAudit = Pick<BatchMergeItem, "id" | "from" | "into" | "status" | "commit" | "remountStatus" | "remountError">;
type MergeRefresh = { status: NonNullable<BatchMergeItem["remountStatus"]>; error?: string };
type MergeTarget = {
  expectedHead?: string;
  refresh: () => Promise<MergeRefresh>;
  pending: BatchMergeItem[];
};
type MergeBatch = { targets: Map<string, MergeTarget>; item: BatchMergeItem };
type ReclaimOutcome = SubagentReply & { status?: ReclaimReply["status"]; audit?: object };

function describeLayerfsRpcError(error: unknown): string {
  const code = sandboxFailure(error);
  const cli = extractLayerfsCliFailure(error);
  if (cli) return formatSandboxFailure(code, error, cli);
  if (code !== "sandbox_error") return formatSandboxFailure(code, error);
  return error instanceof Error ? error.message : "layerfs_error";
}

function advancesMergeTarget(status: BatchMergeItem["status"]): boolean {
  return status === "merged" || status === "fast_forward";
}

function batchMergeReply(items: BatchMergeItem[], start: number, invalid?: string): BatchMergeReply {
  const total = items.length;
  const succeeded = items.filter(item => item.ok).length;
  const failed = items.filter(item => item.error).length;
  const notRun = total - succeeded - failed;
  const totalMs = Math.max(0, Date.now() - start);
  const summary = `批量合并 ${total} 项，成功 ${succeeded} 项，失败 ${failed} 项，未执行 ${notRun} 项，耗时 ${totalMs} ms。`;
  const lines = items.map(item => `${item.id} [${item.status}] ${item.text}`);
  return {
    text: [invalid ?? summary, ...lines].join("\n"),
    ...(invalid || failed ? { error: true } : {}),
    details: { total, succeeded, failed, notRun, totalMs, items },
  };
}

export class ThreadSubagentRuntime {
  constructor(private readonly deps: ThreadSubagentDeps) {}
  private async verifiedChild(id: string, completed = false, includeLifecycle = false) {
    await this.deps.initialize();
    const access = await this.deps.subagents.access(id, completed, includeLifecycle), as = access?.identity.as, generation = await this.deps.sessionGeneration();
    if (!access || access.revoked || !as || access.origin.generation === undefined || access.origin.generation !== generation || !access.origin.sourceInputId) return;
    const scope = await this.deps.namespace(), replyChannel: "qq" | "web" = access.origin.replyChannel === "web" ? "web" : "qq";
    const source = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", access.origin.sourceInputId);
    if (!source || source.revoked || source.session_generation !== generation || source.reply_channel !== replyChannel) return;
    const peer = parsePeerMeta(source);
    if (peer) {
      if (scope !== "owner" || source.user_id !== `peer:${peer.peerId}` || as.userId !== source.user_id) return;
      if (as.owner !== (peer.trust === "trusted")) return;
      if (peer.trust === "sandboxed" && scopeOf(targetOf(source)) !== scopeOf(access.origin.target)) return;
    } else if (source.kind === "schedule") {
      const expectedActor = source.user_id || "owner";
      if (scope !== "owner" || !as.owner || access.origin.inboundMail || as.userId !== expectedActor) return;
    } else if (as.owner) {
      if (scope !== "owner" || !isOwnerActor(this.deps.env, as.userId, replyChannel) || source.user_id !== as.userId) return;
    } else {
      if (access.origin.inboundMail || isInboundMail(source) || isWeb(source) || source.kind !== "message" || !as.userId || source.user_id !== as.userId) return;
      if (scopeOf(targetOf(source)) !== scopeOf(access.origin.target)) return;
      if (scope !== "owner" && scope !== scopeOf(access.origin.target)) return;
    }
    if (access.origin.trust === "trusted" && !as.owner) return;
    const isTrusted = as.owner === true && (access.origin.trust === "trusted"
      || (access.origin.trust === undefined && (access.origin.domain === "owner" || access.origin.domain === "autonomous" || (access.origin.domain === undefined && (peer ? peer.trust === "trusted" : true)))));
    if (!isTrusted && isInboundMail(source)) return;
    const principal: TurnPrincipal = isTrusted && scope === "owner"
      ? {
          trust: "trusted",
          mode: access.origin.mode ?? (access.origin.domain === "autonomous" ? "schedule" : peer ? "peer" : source.kind === "schedule" ? "schedule" : "direct"),
          scope: "owner",
          actor: as.userId,
          ...(as.admin ? { admin: true as const } : {}),
          delegated: true,
          generation,
          replyChannel,
          sourceInputId: access.origin.sourceInputId,
          sourceChildId: id,
        }
      : {
          trust: "sandboxed",
          channel: access.origin.channel ?? (peer ? "peer" : "qq"),
          scope,
          externalScope: scopeOf(access.origin.target),
          actor: as.userId,
          delegated: true,
          generation,
          replyChannel,
          sourceInputId: access.origin.sourceInputId,
          sourceChildId: id,
        };
    return { access, as, generation, scope, replyChannel, source, principal };
  }
  async subagentContext(id: string, options: RecallOptions): Promise<string> {
    const v = await this.verifiedChild(id); if (!v) throw new Error("subagent_unknown");
    if (!canUseCapability(v.principal, "readIM", await this.deps.loadToolPolicy())) throw new Error("permission_denied");
    const scope = v.principal.trust === "sandboxed" ? scopeOf(v.access.origin.target) : v.access.scope;
    const excludeMessageIds = v.source.kind === "message" && !isWeb(v.source) && !isInboundMail(v.source) && scope === scopeOf(targetOf(v.source))
      ? await turnInboundMessageIds(this.deps.database, v.source.turn_id, v.source.platform_message_id)
      : [];
    return recall(this.deps.database, scope, options, { excludeMessageIds });
  }
  async subagentMemory(id: string, args: { query?: string; domain?: MindDomain; subject?: string; limit?: number }): Promise<{ text: string; error?: true }> {
    const v = await this.verifiedChild(id);
    if (!v || v.scope !== "owner") return { text: "本轮身份未确证，不能访问记忆；本轮请勿重试。", error: true };
    const policy = await this.deps.loadToolPolicy();
    if (!canUseCapability(v.principal, "mind_recall", policy)) return { text: "当前执行域未启用大脑记忆检索。", error: true };
    try {
      if (v.principal.trust !== "trusted") {
        return { text: JSON.stringify(await this.deps.env.MIND.getByName("main").searchExternalMemories({ channel: "qq", senderId: v.as.userId, query: args.query, domain: args.domain, subject: args.subject, limit: args.limit ?? 20 })) };
      }
      return { text: JSON.stringify(await this.deps.env.MIND.getByName("main").searchMemories({ query: args.query, domain: args.domain, subject: args.subject, limit: args.limit ?? 20 })) };
    }
    catch (e) { return { text: e instanceof Error ? e.message : "记忆操作失败", error: true }; }
  }
  async cancelSubagent(id: string, confirmTimeoutMs?: number): Promise<{ id: string; status: ParentSubagentStatus; cancellation: SubagentCancellation } | undefined> {
    await this.deps.initialize();
    return this.deps.subagents.cancelWithDetails(id, confirmTimeoutMs);
  }
  async cancelSubagentOperations(id: string, confirmTimeoutMs?: number): Promise<WorkspaceCancelSummary | "no_sandbox"> {
    await this.deps.initialize();
    const row = await this.deps.database.get<{ identity_json: string; origin_json: string }>("SELECT identity_json, origin_json FROM subagents WHERE id=?", id);
    if (!row) return "no_sandbox";
    const origin = JSON.parse(row.origin_json) as SubagentOrigin;
    if (!origin.capabilities?.coding) return "no_sandbox";
    const identity = confirmedIdentity(JSON.parse(row.identity_json) as SubagentIdentity, ownerIds(this.deps.env));
    const ns = await this.deps.namespace();
    const isExternal = !identity.as?.owner || origin.trust === "sandboxed" || (origin.trust === undefined && origin.domain === "external");
    const scope = isExternal ? scopeOf(origin.target) : ns;
    let sandboxName: string | undefined;
    if (isExternal) sandboxName = "ext:" + scope;
    else if (origin.capabilities.sandboxId !== undefined) {
      sandboxName = (await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, origin.capabilities.sandboxId))?.name;
    } else sandboxName = subagentName(ns, id);
    if (!sandboxName) return "no_sandbox";
    const mountKey = origin.capabilities.mountKey;
    const summary = await this.deps.env.SANDBOX.getByName(sandboxName).cancelOperations({
      operationPrefix: "sub:" + id + ":",
      ...(mountKey ? { mountKey } : {}),
      ...(confirmTimeoutMs !== undefined ? { confirmTimeoutMs } : {}),
    });
    if (summary.confirmed === "unknown") {
      await this.deps.subagents.markWorkspaceUnknown(id);
    }
    return summary;
  }
  validateSubagentAccess(id: string): ReturnType<SubagentCapabilityHost["validateSubagentAccess"]> { return this.subagentAccess(id); }
  async subagentAccess(id: string, completed = false, includeLifecycle = false) {
    const v = await this.verifiedChild(id, completed, includeLifecycle); if (!v) return;
    const policy = await this.deps.loadToolPolicy();
    if (!completed && !canUseCapability(v.principal, "subagent", policy)) return;
    const { access, as, scope, replyChannel, principal } = v;
    const caps = access.origin.capabilities ?? {};
    const {
      sandboxId, sandboxExplicit, sandboxMode, placement, storeKey, project, branch, branchId,
      mountKey, mountPath, baselineCommit, readOnly, coding, mcp, skillRuntime,
    } = caps;
    const isExternal = principal.trust !== "trusted";
    const sandboxName = isExternal ? "ext:" + scopeOf(access.origin.target) : undefined;
    const sandbox = !isExternal && sandboxId !== undefined ? await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, sandboxId) : null;
    const ws = !isExternal && (sandboxMode === "branch" || sandboxMode === "snapshot")
      ? await this.deps.subagents.workspaceOf(id)
      : undefined;
    const reclaimed = ws?.reclaimStatus === "reclaimed" || Boolean(ws?.reclaimPhase && ws.reclaimPhase !== "none");
    const scopeCoding = canUseCoding(principal, policy);
    const mcpAllowed = !!mcp && canUseMcp(principal, policy);
    const skillAllowed = !!skillRuntime && canUseSkillRuntime(principal, policy);
    const branchCaps: Partial<SubagentCapabilities> = !isExternal && sandboxId !== undefined ? {
      sandboxId,
      ...(sandboxExplicit ? { sandboxExplicit: true } : {}),
      ...(sandboxMode ? { sandboxMode } : {}),
      ...(placement ? { placement } : {}),
      ...(storeKey ? { storeKey } : {}),
      ...(project ? { project } : {}),
      ...(branch ? { branch } : {}),
      ...(branchId ? { branchId } : {}),
      ...(mountKey ? { mountKey } : {}),
      ...(mountPath ? { mountPath } : {}),
      ...(baselineCommit ? { baselineCommit } : {}),
      ...(readOnly ? { readOnly: true } : {}),
    } : {};
    const resolvedCapabilities: SubagentCapabilities & { coding: boolean } = {
      ...branchCaps,
      ...(mcpAllowed ? { mcp } : {}),
      ...(skillAllowed ? { skillRuntime } : {}),
      coding: !reclaimed && !!coding && scopeCoding && (isExternal || sandboxId === undefined || !!sandbox),
    };
    return {
      sourceInputId: access.origin.sourceInputId!, ...(sandbox ? { sandbox } : {}), ...(sandboxName ? { sandboxName } : {}), origin: access.origin, identity: access.identity,
      principal,
      ...(principal.trust === "trusted" ? { authority: { trust: "trusted" as const, scope: "owner" as const, actor: as.userId, generation: access.origin.generation!, replyChannel, subagentId: id } } : {}),
      capabilities: resolvedCapabilities,
    };
  }
  async subagentMcp(id: string, call: { name: string; args: unknown; operationId: string }): ReturnType<SubagentCapabilityHost["subagentMcp"]> {
    const [v, access, mcp] = await Promise.all([this.verifiedChild(id), this.validateSubagentAccess(id), this.deps.openMcp()]);
    if (!v || v.principal.trust !== "trusted" || !canUseMcp(v.principal, await this.deps.loadToolPolicy())) return errOut("delegation_denied");
    return access?.capabilities.mcp && access.authority ? mcp.invoke({ ...call, operationId: "sub:" + id + ":" + call.operationId, snapshot: access.capabilities.mcp }, async () => { const a = await this.validateSubagentAccess(id); return a?.capabilities.mcp && a.authority ? a.authority : undefined; }) : errOut("delegation_denied");
  }
  async subagentSkill(id: string, input: { name: string; path?: string }): ReturnType<SubagentCapabilityHost["subagentSkill"]> {
    const v = await this.verifiedChild(id);
    if (!v || !canUseCapability(v.principal, "read_skill", await this.deps.loadToolPolicy())) return errOut("delegation_denied");
    return await this.validateSubagentAccess(id) ? this.deps.skills.read(input.name, input.path) : errOut("delegation_denied");
  }
  async subagentSkillList(id: string): ReturnType<SubagentCapabilityHost["subagentSkillList"]> {
    const access = await this.subagentAccess(id), snapshot = access?.capabilities.skillRuntime;
    return access && access.principal.trust === "trusted" && snapshot && snapshot.scope === access.principal.scope ? jsonToolResult({ skills: await this.deps.env.REGISTRY.getByName("main").skillRuntimeListForSnapshot(access.principal.scope, snapshot) }) : errOut("delegation_denied");
  }
  async subagentSkillBash(id: string, call: { skill: string; command: string; timeoutSec?: number; operationId: string }): ReturnType<SubagentCapabilityHost["subagentSkillBash"]> {
    const started = Date.now(), access = await this.subagentAccess(id), snapshot = access?.capabilities.skillRuntime;
    if (!access || access.principal.trust !== "trusted" || !snapshot || snapshot.scope !== access.principal.scope) return errOut("delegation_denied");
    const targetScope = access.principal.scope;
    let outcome = "error", code: number | null | undefined;
    try {
      const res = await executeResolvedSkillBash({ scope: targetScope, skill: call.skill, command: call.command, timeoutSec: call.timeoutSec, snapshot, registry: this.deps.env.REGISTRY.getByName("main"),
        stateSandbox: this.deps.env.SANDBOX.getByName("skill-state:" + call.skill), outputSandbox: this.deps.env.SANDBOX.getByName(access.sandbox?.name ?? targetScope),
        recheckAccess: async () => { const a = await this.subagentAccess(id); if (!a || a.principal.trust !== "trusted" || !a.capabilities.skillRuntime || a.capabilities.skillRuntime.scope !== a.principal.scope) throw new Error("delegation_denied"); } });
      code = res.code; outcome = skillBashAuditOutcome(res); return skillBashToolResult(res);
    } catch (e) { outcome = skillRuntimeErrorCode(e); return errOut(outcome); }
    finally { await this.deps.audit("skill_runtime", { op: "subagent_bash", subagentId: id, skill: call.skill, scope: targetScope, result: outcome, ...(code !== undefined ? { code } : {}), ms: Date.now() - started }).catch(() => {}); }
  }
  private committedReadResult(file: ReadResult): Awaited<ReturnType<SubagentCapabilityHost["subagentCoding"]>> {
    if ("kind" in file) { const image = { type: "image" as const, data: file.data, mimeType: file.mimeType }; return { output: [image], structuredOutput: { kind: "image", image } }; }
    const text = JSON.stringify({ status: "committed", result: file }); return { output: [{ type: "text", text }], structuredOutput: { kind: "text", text } };
  }
  async subagentCoding(id: string, operation: SubagentCodingOperation): ReturnType<SubagentCapabilityHost["subagentCoding"]> {
    const [access, ws] = await Promise.all([
      this.subagentAccess(id),
      this.deps.subagents.workspaceOf(id),
    ]);
    if (ws && (ws.reclaimStatus === "reclaimed" || (ws.reclaimPhase && ws.reclaimPhase !== "none"))) {
      return errOut("operation_conflict：子 agent 工作区已进入回收或已回收，禁止继续读写。");
    }
    if (operation.kind === "read" && access && !access.capabilities.coding) { try { return this.committedReadResult(decodeFileRead((await this.subagentReadBlob(id, operation.path)).bytes, operation)); } catch { return errOut("delegation_denied"); } }
    if (!access?.capabilities.coding) return errOut("delegation_denied");
    if (access.capabilities.readOnly && (operation.kind === "write" || operation.kind === "edit")) {
      return errOut(formatSandboxFailure("readonly_workspace"));
    }
    const logFailure = (tool: string, code: SandboxFailure, error?: unknown, extra?: Record<string, string | number | boolean | null>, issues?: unknown) => {
      if (!isLoggableSandboxFailure(code, error, issues)) return;
      const setup = code === "workspace_setup_failed" ? extractWorkspaceSetupFailure(error, issues) : undefined;
      const commit = code === "persistence_failed" || code === "workspace_quota" || code === "operation_unknown"
        ? extractCommitFailure(error, issues)
        : undefined;
      logDiag(this.deps.env, this.deps.ctx, {
        level: code === "workspace_quota" ? "warn" : "error",
        subsystem: "sandbox", thread: access.principal.scope, actor: id, event: "sandbox_tool_failed",
        code: (error !== undefined ? classifyError(error).code : undefined) ?? code,
        ...(error !== undefined ? { error } : {}),
        detail: {
          tool, sandboxCode: code,
          ...(access.capabilities.sandboxId ? { sandboxId: access.capabilities.sandboxId } : {}),
          ...(access.capabilities.mountKey ? { mountKey: access.capabilities.mountKey } : {}),
          ...(access.capabilities.branch ? { branch: access.capabilities.branch } : {}),
          ...(setup ? workspaceSetupDiagDetail(setup) : {}),
          ...(commit ? commitFailureDiagDetail(commit) : {}),
          ...(extra ?? {}),
        },
      });
    };
    const sandbox = this.deps.env.SANDBOX.getByName(access.sandboxName ?? access.sandbox?.name ?? subagentName(await this.deps.namespace(), id));
    if (operation.kind === "read" && operation.path.startsWith("r2://")) {
      if (operation.path.endsWith("/")) return errOut("is_directory：这是 r2:// 目录前缀；请改用 r2_list({prefix}) 列出目录内容。");
      try { return this.committedReadResult(decodeFileRead(await sandbox.readObject("r2://" + fileKey(operation.path)), operation)); }
      catch (e) { const code = sandboxFailure(e); logFailure("subagent_read", code, e); return errOut(code); }
    }
    if (operation.kind === "write" && operation.path.startsWith("r2://")) {
      if (operation.path.endsWith("/")) return errOut("is_directory：这是 r2:// 目录前缀。");
      try {
        const key = persistentFileKey(operation.path);
        const { bytes } = await sandbox.writeObject(key, operation.content);
        return { output: [{ type: "text", text: `Successfully wrote ${bytes} bytes to r2://${key}` }] };
      } catch (e) { const code = sandboxFailure(e); logFailure("subagent_write", code, e); return errOut(code); }
    }
    if (operation.kind === "edit" && operation.path.startsWith("r2://")) {
      if (operation.path.endsWith("/")) return errOut("is_directory：这是 r2:// 目录前缀。");
      try {
        const key = persistentFileKey(operation.path);
        const { replaced } = await sandbox.editObject(key, operation.edits);
        return { output: [{ type: "text", text: `Successfully replaced ${replaced} block(s) in r2://${key}.` }] };
      } catch (e) { const code = sandboxFailure(e); logFailure("subagent_edit", code, e); return errOut(code); }
    }
    let op: WorkspaceOperation;
    try { op = operation.kind === "write" ? { kind: "write", path: normalizeToolPath(operation.path), text: operation.content } : operation.kind === "exec" ? { kind: "exec", command: operation.command, ...(operation.cwd !== undefined ? { cwd: normalizeToolPath(operation.cwd) } : {}), timeoutMs: operation.timeoutMs } : { ...operation, path: normalizeToolPath(operation.path) }; }
    catch (e) { return errOut(sandboxFailure(e)); }
    let result: WorkspaceRunResult;
    try {
      result = await sandbox.run({
        operationId: "sub:" + id + ":" + operation.operationId,
        operation: op,
        turnId: `sub:${id}`,
        ...(access.capabilities.mountKey ? { mountKey: access.capabilities.mountKey } : {}),
      }) as unknown as WorkspaceRunResult;
    } catch (e) {
      const code = sandboxFailure(e);
      if (code === "operation_unknown") await this.deps.subagents.markWorkspaceUnknown(id);
      logFailure(`subagent_${operation.kind}`, code, e);
      return errOut(formatSandboxFailure(code, e));
    }
    if (result.status !== "committed") {
      if (result.status === "aborted") {
        if (result.confirmation === "unknown") await this.deps.subagents.markWorkspaceUnknown(id);
        const cancellation = summarizeSubagentCancellation("cancelled", {
          matched: 1,
          preventedQueued: result.stage === "queued" || result.stage === "setup" ? 1 : 0,
          abortedInFlight: result.stage === "executing" ? 1 : 0,
          confirmed: result.confirmation,
          status: result.confirmation === "confirmed" ? "aborted_confirmed" : "abort_requested_unknown",
          mayHaveSideEffects: result.mayHaveSideEffects,
          committingIds: [],
          committedIds: [],
          operations: [{ operationId: result.operationId, stage: result.stage, status: result.confirmation === "confirmed" ? "aborted_confirmed" : "abort_requested_unknown", confirmation: result.confirmation, mayHaveSideEffects: result.mayHaveSideEffects }],
        }, true);
        logFailure(`subagent_${operation.kind}`, "operation_aborted", undefined, { stage: result.stage, confirmation: result.confirmation, mayHaveSideEffects: result.mayHaveSideEffects });
        return {
          isError: true as const,
          output: [{ type: "text" as const, text: `operation_aborted：${cancellation.message}` }],
          details: { cancellation },
          diagnostics: [{ severity: result.mayHaveSideEffects ? "warn" : "info", code: "operation_aborted", message: cancellation.message }],
        };
      }
      const code: SandboxFailure = result.status === "failed" ? sandboxFailure(new Error(result.error)) : "operation_unknown";
      if (code === "operation_unknown") await this.deps.subagents.markWorkspaceUnknown(id);
      const issues = "issues" in result ? result.issues : undefined;
      logFailure(`subagent_${operation.kind}`, code, undefined, { status: result.status }, issues);
      return errOut(formatSandboxFailure(code, result.status === "failed" ? new Error(result.error) : undefined, issues));
    }
    if ("kind" in result.result && result.result.kind === "image") { const image = { type: "image" as const, data: result.result.data, mimeType: result.result.mimeType }; return { output: [image], structuredOutput: { kind: "image", image } }; }
    const value = JSON.stringify(result);
    return { output: [{ type: "text", text: value }], ...(operation.kind === "read" ? { structuredOutput: { kind: "text", text: value } } : {}) };
  }
  private async subagentWorkspaceFiles(id: string, completed = false) { const a = await this.subagentAccess(id, completed); if (!a?.capabilities.coding) throw new Error("delegation_denied"); return this.deps.env.SANDBOX.getByName(a.sandboxName ?? a.sandbox?.name ?? subagentName(await this.deps.namespace(), id)); }
  private async subagentAttachmentWorkspace(id: string) {
    const v = await this.verifiedChild(id, true); if (!v) throw new Error("delegation_denied");
    if (v.principal.trust !== "trusted") return this.deps.env.SANDBOX.getByName("ext:" + scopeOf(v.access.origin.target));
    const resourceId = v.access.origin.capabilities?.sandboxId, resource = resourceId ? await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(v.scope, resourceId) : undefined;
    if (resourceId && !resource) throw new Error("delegation_denied"); return this.deps.env.SANDBOX.getByName(resource?.name ?? subagentName(v.scope, id));
  }
  async subagentImportFile(id: string, path: string, bytes: Uint8Array) { const n = "r2://" + fileKey(path); if (!/^r2:\/\/agent-files\/[0-9a-f]{64}\/[0-9]+-/.test(n)) throw new Error("agent_file_access_denied"); await (await this.subagentAttachmentWorkspace(id)).writeObject(n, bytes); }
  async subagentReadBlob(id: string, path: string) {
    const ws = await this.deps.subagents.workspaceOf(id);
    if (ws && (ws.reclaimStatus === "reclaimed" || (ws.reclaimPhase && ws.reclaimPhase !== "none"))) {
      throw new Error("operation_conflict");
    }
    const a = await this.subagentAccess(id);
    if (a?.capabilities.coding) {
      const s = await this.subagentWorkspaceFiles(id);
      if (path.startsWith("r2://")) { const n = "r2://" + fileKey(path); return { bytes: await s.readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" }; }
      return s.readBlob(normalizeToolPath(path), undefined, a.capabilities.mountKey ? { mountKey: a.capabilities.mountKey } : undefined);
    }
    const n = "r2://" + fileKey(path);
    if (!await this.deps.env.SUBAGENT.getByName(subagentName(await this.deps.namespace(), id)).agentFileAllowed(n)) throw new Error("delegation_denied");
    return { bytes: await (await this.subagentAttachmentWorkspace(id)).readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" };
  }
  async subagentWriteFile(id: string, path: string, content: string | Uint8Array, operationId?: string) {
    const ws = await this.deps.subagents.workspaceOf(id);
    if (ws && (ws.reclaimStatus === "reclaimed" || (ws.reclaimPhase && ws.reclaimPhase !== "none")) && !path.startsWith("r2://")) {
      throw new Error("operation_conflict");
    }
    const a = await this.subagentAccess(id);
    if (a?.capabilities.readOnly) throw new Error("readonly_workspace");
    const scopedOpId = `sub:${id}:${operationId ?? crypto.randomUUID()}`;
    return { bytes: (await (await this.subagentWorkspaceFiles(id)).writeFile(normalizeToolPath(path), content, scopedOpId, a?.capabilities.mountKey ? { mountKey: a.capabilities.mountKey } : undefined)).bytes };
  }
  async subagentCreateOutputPrefix(id: string, prefix?: string) { return (await this.subagentWorkspaceFiles(id)).createOutputPrefix(prefix); }
  async subagentReadObject(id: string, key: string) { return (await this.subagentWorkspaceFiles(id)).readObject(key); }
  async subagentWriteObject(id: string, key: string, content: string | Uint8Array) {
    const a = await this.subagentAccess(id);
    if (a?.capabilities.readOnly && !key.startsWith(".tmp/") && !key.startsWith("r2://.tmp/")) throw new Error("readonly_workspace");
    return { bytes: (await (await this.subagentWorkspaceFiles(id)).writeObject(key, content)).bytes };
  }
  async subagentListObjects(id: string, prefix?: string, limit?: number) { return (await this.subagentWorkspaceFiles(id)).listObjects(prefix, limit); }
  async subagentTransferLink(
    id: string,
    input: { direction: R2TransferDirection; path?: string; filename?: string; ttlSeconds?: number; maxBytes?: number; oneTime?: boolean; sandboxId?: string; workspace?: string },
  ) {
    if (input.sandboxId !== undefined || input.workspace !== undefined) throw new Error("permission_denied");
    const verified = await this.verifiedChild(id);
    if (!verified || verified.principal.trust !== "trusted") throw new Error("permission_denied");
    const access = await this.subagentAccess(id);
    if (!access?.capabilities.coding) throw new Error("permission_denied");
    if (isTrustedBackground(verified.principal) && !isCapabilityEnabled(await this.deps.loadToolPolicy(true), "background", "r2_transfer")) {
      throw new Error("permission_denied");
    }
    if (input.direction === "upload" && access.capabilities.readOnly) throw new Error("readonly_workspace");
    const targetSandboxName = access.sandboxName ?? access.sandbox?.name ?? subagentName(verified.scope, id);
    const sandboxScope = this.deps.env.SANDBOX.idFromName(targetSandboxName).toString();
    const result = await issueR2TransferLink({
      bucket: this.deps.env.ASSETS,
      origin: this.deps.env.PUBLIC_ORIGIN,
      issueToken: req => this.deps.env.REGISTRY.getByName("main").r2TransferIssue(req),
    }, {
      direction: input.direction,
      sandboxScope,
      ...(input.path !== undefined ? { path: input.path } : {}),
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.oneTime !== undefined ? { oneTime: input.oneTime } : {}),
    });
    await this.deps.audit("r2_transfer_link", { direction: result.direction, path: result.path, sandbox: targetSandboxName, expiresAt: result.expiresAt, oneTime: result.oneTime, subagentId: id });
    return result;
  }
  async subagentReportSource(input: InboundRow | undefined) {
    if (input?.kind !== "subagent" || input.revoked || !input.turn_id || (Boolean(input.self_id) && input.user_id === input.self_id) || input.session_generation !== await this.deps.sessionGeneration()) return;
    const sourceId = subagentIdOfReport(input.message_id), sourceAccess = sourceId ? await this.subagentAccess(sourceId, true, isLifecycleSubagentReport(input.message_id)) : undefined;
    if (!sourceId || !sourceAccess) return;
    const peerReport = sourceAccess.origin.replyChannel === "web" && sourceAccess.principal.actor.startsWith("peer:");
    const isTrustedOrigin = sourceAccess.principal.trust === "trusted";
    const owner = peerReport
      ? isTrustedOrigin && input.reply_channel === "web" && input.user_id === sourceAccess.principal.actor && this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName("owner"))
      : isWebAdmin(input) ? this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName("owner")) : ownerIds(this.deps.env).includes(input.user_id) || (input.user_id === "owner" && isTrustedOrigin);
    if (sourceAccess.principal.actor === input.user_id && sourceAccess.principal.generation === input.session_generation && sourceAccess.principal.replyChannel === input.reply_channel && sourceAccess.identity.as?.owner === owner) return { sourceId, sourceAccess, owner };
  }
  async subagentCaller(input: InboundRow | undefined, { spawn = false, subagentId, sandboxId, sandbox, sandboxPlacement, sandboxSeed, sandboxLabel, commit, autoCommit, mcpTools }: SubagentCallerSelection): Promise<SubagentCaller | undefined> {
    const policy = await this.deps.loadToolPolicy(true);
    const principal = await this.deps.resolvePrincipal(input); if (!principal || principal.trust === "readonly" || !canOrchestrateSubagents(principal, policy)) return;
    const isBranchMode = sandbox === "branch" || sandbox === "snapshot";
    if (sandboxId && sandbox === "isolated") throw new Error("invalid_request");
    if ((sandboxPlacement || commit !== undefined || autoCommit !== undefined) && !isBranchMode) throw new Error("invalid_request");
    if (commit !== undefined && !isValidLayerfsCommitRef(commit)) throw new Error("invalid_request");
    const includeLifecycle = input?.kind === "subagent" && isLifecycleSubagentReport(input.message_id);
    const sourceAccess = principal.sourceChildId ? await this.subagentAccess(principal.sourceChildId, true, includeLifecycle) : undefined;
    const isExt = principal.trust === "sandboxed";
    let capabilities: SubagentCaller["origin"]["capabilities"] = { coding: false };
    let workspaceInit: SubagentWorkspaceInit | undefined;
    if (spawn) {
      if (principal.sourceChildId && !sourceAccess) throw new Error("permission_denied");
      const authority = isExt ? undefined : await this.deps.mcpAuthority(input), mcp = isExt ? undefined : await this.deps.openMcp(), codingPrincipal = await this.deps.codingPrincipalForInput(input), coding = !!codingPrincipal, scope = principal.scope;
      const sandboxExplicit = Boolean(sandbox === "isolated" || isBranchMode || sandboxId || sourceAccess?.capabilities.sandboxExplicit);
      const placement: SubagentWorkspacePlacement = sandboxPlacement ?? "shared";
      if (sandbox === "isolated") {
        if (!coding || !isTrustedDirect(principal)) {
          throw new Error("permission_denied");
        }
        if (!layerfsConfigured(this.deps.env)) throw new Error("layerfs_unconfigured");
      } else if (isBranchMode) {
        if (!coding || isExt) throw new Error("permission_denied");
        if (sourceAccess?.capabilities.readOnly && sandbox === "branch") throw new Error("readonly_workspace");
        if (placement === "isolated" && !isTrustedDirect(principal)) {
          throw new Error("permission_denied");
        }
        if (!layerfsConfigured(this.deps.env)) throw new Error("layerfs_unconfigured");
      } else if (!coding || isExt) {
        if (sandboxId) throw new Error("permission_denied");
      }
      const freshMcp = authority && mcp ? await mcp.captureCapabilities(authority, mcpTools) : undefined, skillRuntime = !isExt && canUseSkillRuntime(principal, policy) ? await this.deps.env.REGISTRY.getByName("main").skillRuntimeSnapshot(scope) : undefined;
      const sharedCapExtras = {
        ...(freshMcp && (freshMcp.tools.length || freshMcp.resourceAllow?.length) ? { mcp: freshMcp } : {}),
        ...(skillRuntime?.grants.length ? { skillRuntime } : {}),
      };
      if (sandbox === "isolated") {
        const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
        const opId = "sub-" + sha256Hex(`${scope}:${sandboxSeed ?? crypto.randomUUID()}`).slice(0, 48);
        const trimmedLabel = sandboxLabel?.trim();
        const label = trimmedLabel ? trimmedLabel.slice(0, 80) : undefined;
        const { resource, created } = await resources.allocate(scope, opId, { ...(label ? { label } : {}) });
        const mountPath = WORKSPACE_ROOT;
        capabilities = { coding, sandboxId: resource.id, sandboxExplicit: true, sandboxMode: "isolated", placement: "isolated", mountPath, ...sharedCapExtras };
        workspaceInit = {
          allocated: { branch: false, resource: created },
          parentSandboxId: resource.id,
          mode: "isolated",
          placement: "isolated",
          project: "workspace",
          sandboxId: resource.id,
          mountPath,
          mergeStatus: "none",
          reclaimStatus: "active",
        };
      } else if (isBranchMode) {
        const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
        const parentSandboxId = sandboxId ?? sourceAccess?.capabilities.sandboxId ?? (await resources.list(scope)).assignedSandboxId;
        const parentResource = await resources.get(scope, parentSandboxId);
        if (!parentResource) throw new Error("sandbox_not_assigned");
        if (placement === "shared") {
          const usage = await this.deps.database.get<{ count: number }>(
            `SELECT COUNT(*) AS count FROM subagent_workspaces
             WHERE parent_sandbox_id=? AND subagent_id!=? AND placement='shared'
               AND mode IN ('branch','snapshot') AND reclaim_status!='reclaimed'`,
            parentResource.id, subagentId ?? "",
          );
          assertSharedSubmountCapacity(usage?.count ?? 0);
        }
        const parentSbx = this.deps.env.SANDBOX.getByName(parentResource.name);
        const sameParentSource = sourceAccess?.capabilities.sandboxId === parentResource.id;
        const baseline = await parentSbx.branchBaseline({
          ...(autoCommit ? { autoCommit: true, commitMessage: `checkpoint before ${sandbox} spawn` } : {}),
          ...(sameParentSource && sourceAccess.capabilities.project ? { project: sourceAccess.capabilities.project } : {}),
          ...(sameParentSource && sourceAccess.capabilities.branch ? { branch: sourceAccess.capabilities.branch } : {}),
          ...(sameParentSource && sourceAccess.capabilities.mountKey ? { mountKey: sourceAccess.capabilities.mountKey } : {}),
        });
        const childId = subagentId ?? crypto.randomUUID();
        const readOnly = sandbox === "snapshot";
        const childBranch = readOnly ? snapshotBranchName(childId) : subagentBranchName(childId);
        const requestedBaseline = commit ?? baseline.headCommit ?? baseline.baseLayer ?? undefined;
        const baselineDirtyParent = !commit && baseline.dirty;
        const mountKey = placement === "shared" ? `sub:${childId}` : undefined;
        const forkRes = await parentSbx.forkChildBranch({
          ...(mountKey ? { mountKey } : {}),
          project: baseline.project,
          branch: childBranch,
          forkFrom: baseline.branch,
          ...(requestedBaseline ? { baselineCommit: requestedBaseline } : {}),
          readOnly,
          registerSubMount: placement === "shared",
        });
        const baselineCommit = forkRes.forkedFrom ?? forkRes.resolvedBaseline ?? forkRes.commit ?? forkRes.base ?? requestedBaseline;
        if (placement === "shared") {
          const mountPath = forkRes.mountPath ?? WORKSPACE_ROOT;
          capabilities = {
            coding: true,
            sandboxId: parentResource.id,
            sandboxExplicit: true,
            sandboxMode: sandbox,
            placement: "shared",
            storeKey: forkRes.storeKey,
            project: forkRes.project,
            branch: childBranch,
            ...(forkRes.branchId ? { branchId: forkRes.branchId } : {}),
            mountKey,
            mountPath,
            ...(baselineCommit ? { baselineCommit } : {}),
            ...(readOnly ? { readOnly: true } : {}),
            ...sharedCapExtras,
          };
          workspaceInit = {
            allocated: { branch: forkRes.outcome === "forked", resource: false },
            parentSandboxId: parentResource.id,
            mode: sandbox,
            placement: "shared",
            storeKey: forkRes.storeKey,
            project: forkRes.project,
            parentBranch: baseline.branch,
            branch: childBranch,
            ...(forkRes.branchId ? { branchId: forkRes.branchId } : {}),
            sandboxId: parentResource.id,
            mountKey,
            mountPath,
            baselineCommit: baselineCommit ?? null,
            baselineDirtyParent,
            headCommit: baselineCommit ?? null,
            mergeStatus: readOnly ? "none" : "pending",
            reclaimStatus: "active",
          };
        } else {
          const opId = "sub-" + sha256Hex(`${scope}:${sandboxSeed ?? childId}`).slice(0, 48);
          const trimmedLabel = sandboxLabel?.trim();
          const label = trimmedLabel ? trimmedLabel.slice(0, 80) : undefined;
          let childResource;
          let created = false;
          try {
            const allocation = await resources.allocate(scope, opId, {
              ...(label ? { label } : {}),
              parentSandboxId: parentResource.id,
              branch: childBranch,
              readOnly,
            });
            childResource = allocation.resource;
            created = allocation.created;
            if (created) await this.deps.env.SANDBOX.getByName(childResource.name).configureLayerfsBinding({
              storeKey: forkRes.storeKey,
              project: forkRes.project,
              branch: childBranch,
              ...(forkRes.branchId ? { branchId: forkRes.branchId } : {}),
              ...(baselineCommit ? { baselineCommit } : {}),
              readOnly,
              role: readOnly ? "ro" : "branch_rw",
              parentSandboxId: parentResource.id,
              ...(forkRes.stackId ?? baseline.stackId ? { stackId: forkRes.stackId ?? baseline.stackId } : {}),
              ...(forkRes.scopeId ?? baseline.scopeId ? { scopeId: forkRes.scopeId ?? baseline.scopeId } : {}),
            });
          } catch (error) {
            if (forkRes.outcome === "forked" && baselineCommit && (!childResource || created)) {
              const childSandboxName = childResource?.name ?? resourceSandboxName("sbx:" + sha256Hex(scope + ":create:" + opId));
              if (await this.deps.subagents.hasSiblingWorkspaceReference(childId, { branch: childBranch, sandboxId: childResource?.id })) throw error;
              const child = this.deps.env.SANDBOX.getByName(childSandboxName);
              if (created) await child.detachIsolatedBranch({
                storeKey: forkRes.storeKey, project: forkRes.project, branch: childBranch, branchId: forkRes.branchId, discard: false,
              });
              if (await child.isContainerRunning() !== false) throw error;
              await parentSbx.recoverDeadMountHoldersAndRemoveBranch({
                branch: childBranch, project: forkRes.project, expectedStoreKey: forkRes.storeKey,
                expectedBranchId: forkRes.branchId, expectedForkedFrom: baselineCommit,
                verifyPreRemove: { mode: "unmodified", baselineCommit },
                ownerKind: "isolated", childSandboxName, ownerDeadProof: { taskNotRunning: true, noSiblingRefs: true },
              });
            }
            if (created && childResource) {
              await this.deps.env.SANDBOX.getByName(childResource.name).purge({ discard: false });
              await resources.delete(scope, childResource.id);
            }
            throw error;
          }
          capabilities = {
            coding: true,
            sandboxId: childResource.id,
            sandboxExplicit: true,
            sandboxMode: sandbox,
            placement: "isolated",
            storeKey: forkRes.storeKey,
            project: forkRes.project,
            branch: childBranch,
            ...(forkRes.branchId ? { branchId: forkRes.branchId } : {}),
            mountPath: WORKSPACE_ROOT,
            ...(baselineCommit ? { baselineCommit } : {}),
            ...(readOnly ? { readOnly: true } : {}),
            ...sharedCapExtras,
          };
          workspaceInit = {
            allocated: { branch: forkRes.outcome === "forked", resource: created },
            parentSandboxId: parentResource.id,
            mode: sandbox,
            placement: "isolated",
            storeKey: forkRes.storeKey,
            project: forkRes.project,
            parentBranch: baseline.branch,
            branch: childBranch,
            ...(forkRes.branchId ? { branchId: forkRes.branchId } : {}),
            sandboxId: childResource.id,
            mountPath: WORKSPACE_ROOT,
            baselineCommit: baselineCommit ?? null,
            baselineDirtyParent,
            headCommit: baselineCommit ?? null,
            mergeStatus: readOnly ? "none" : "pending",
            reclaimStatus: "active",
            recovery: { childSandboxName: childResource.name },
          };
        }
      } else if (coding && !isExt) {
        const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
        const resource = await resources.get(scope, sandboxId ?? sourceAccess?.capabilities.sandboxId ?? (await resources.list(scope)).assignedSandboxId);
        if (!resource) throw new Error("sandbox_not_assigned");
        const inheritCallerMount = !sandboxId && sourceAccess?.capabilities.sandboxId === resource.id;
        capabilities = {
          coding,
          sandboxId: resource.id,
          ...(sandboxExplicit ? { sandboxExplicit: true } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.sandboxMode ? { sandboxMode: sourceAccess.capabilities.sandboxMode } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.placement ? { placement: sourceAccess.capabilities.placement } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.storeKey ? { storeKey: sourceAccess.capabilities.storeKey } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.project ? { project: sourceAccess.capabilities.project } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.branch ? { branch: sourceAccess.capabilities.branch } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.branchId ? { branchId: sourceAccess.capabilities.branchId } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.mountKey ? { mountKey: sourceAccess.capabilities.mountKey } : {}),
          mountPath: (inheritCallerMount && sourceAccess.capabilities.mountPath) || WORKSPACE_ROOT,
          ...(inheritCallerMount && sourceAccess.capabilities.baselineCommit ? { baselineCommit: sourceAccess.capabilities.baselineCommit } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.readOnly ? { readOnly: true } : {}),
          ...sharedCapExtras,
        };
      } else {
        capabilities = { coding, ...sharedCapExtras };
      }
    }
    return {
      identity: {
        turn: !principal.delegated && (isTrustedDirect(principal) || principal.trust === "sandboxed") ? "message" : "subagent",
        as: {
          userId: principal.actor,
          nickname: input?.nickname ?? "",
          owner: principal.trust === "trusted",
          ...(principal.trust === "trusted" && principal.admin ? { admin: true as const } : {}),
        },
      },
      origin: {
        ...(principal.sourceInputId ? { sourceInputId: principal.sourceInputId } : {}),
        trust: principal.trust,
        ...(principal.trust === "trusted" ? { mode: principal.mode } : { channel: principal.channel, externalScope: principal.externalScope }),
        capabilities,
        generation: principal.generation,
        target: targetOf(input!),
        selfId: input!.self_id,
        scopeName: input!.scope_name,
        ...(principal.replyChannel === "web" ? { replyChannel: "web" as const } : {}),
      },
      ...(workspaceInit ? { workspaceInit } : {}),
    };
  }
  async cleanupWorkspaceOnFailedSpawn(id: string, _capabilities: SubagentCapabilities, ws?: SubagentWorkspaceInit): Promise<boolean> {
    if (!ws?.allocated || (!ws.allocated.resource && !ws.allocated.branch)) return false;
    await this.deps.initialize();
    const ns = await this.deps.namespace();
    const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    if (await this.deps.subagents.hasSiblingWorkspaceReference(id, {
      branch: ws.branch, mountKey: ws.mountKey, sandboxId: ws.placement === "isolated" ? ws.sandboxId : undefined,
    })) return false;
    const resource = ws.allocated.resource && ws.sandboxId ? await resources.get(ns, ws.sandboxId) : null;
    if (ws.allocated.resource && (!resource || !ws.sandboxId || resource.name !== resourceSandboxName(ws.sandboxId))) return false;
    const child = resource ? this.deps.env.SANDBOX.getByName(resource.name) : null;
    if (ws.allocated.branch) {
      if (!ws.branch || !ws.storeKey || !ws.baselineCommit || (ws.placement === "isolated" && !child)) return false;
      const parent = await resources.get(ns, ws.parentSandboxId);
      if (!parent) return false;
      if (child) await child.detachIsolatedBranch({ storeKey: ws.storeKey, project: ws.project, branch: ws.branch, branchId: ws.branchId, discard: false });
      const removed = await this.deps.env.SANDBOX.getByName(parent.name).recoverDeadMountHoldersAndRemoveBranch({
        branch: ws.branch, project: ws.project, mountKey: ws.mountKey, expectedStoreKey: ws.storeKey,
        expectedBranchId: ws.branchId, expectedForkedFrom: ws.baselineCommit,
        verifyPreRemove: { mode: "unmodified", baselineCommit: ws.baselineCommit },
        ownerKind: ws.placement, childSandboxName: resource?.name, ownerDeadProof: { taskNotRunning: true, noSiblingRefs: true },
      });
      if (!removed.branchRemoved || !removed.retirement) return false;
    }
    if (child && resource) {
      await child.purge({ discard: false });
      await resources.delete(ns, resource.id);
    }
    return ws.allocated.branch || ws.mode === "isolated";
  }
  async diffSubagentWorkspace(id: string): Promise<SubagentReply> {
    await this.deps.initialize();
    const ns = await this.deps.namespace();
    const [row, ws] = await Promise.all([
      this.deps.database.get<{ status: ParentSubagentStatus }>("SELECT status FROM subagents WHERE id=?", id),
      this.deps.subagents.workspaceOf(id),
    ]);
    if (!row) return { text: `本会话没有子 agent ${id}`, error: true };
    if (!ws || (ws.mode !== "branch" && ws.mode !== "snapshot") || !ws.branch) {
      return { text: `子 agent ${id} 未使用 LayerFS 分支或快照模式，无法 diff。`, error: true };
    }
    if (ws.reclaimStatus === "reclaimed") {
      return { text: `子 agent ${id} 工作区已回收（分支 ${ws.branch} 已卸载/清理）。`, error: true };
    }
    const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resources.get(ns, ws.parentSandboxId);
    if (!parentResource) return { text: `找不到父工作区 ${ws.parentSandboxId}，无法执行 diff。`, error: true };
    const parentSbx = this.deps.env.SANDBOX.getByName(parentResource.name);
    let headCommit = ws.headCommit ?? null;
    try {
      const status = await parentSbx.branchHead({
        project: ws.project,
        branch: ws.branch,
        ...(ws.placement === "shared" && ws.mountKey ? { mountKey: ws.mountKey } : {}),
      });
      headCommit = status.headCommit;
    } catch {}
    let diff;
    try {
      diff = await parentSbx.diffBranch({
        project: ws.project,
        ref: ws.branch,
        ...(ws.baselineCommit ? { from: ws.baselineCommit } : {}),
        limit: 100,
      });
    } catch (error) {
      return { text: `diff 失败（${describeLayerfsRpcError(error)}）。`, error: true };
    }
    const paths = diff.items.slice(0, 20).map(e => e.path);
    await this.deps.subagents.updateWorkspace(id, {
      ...(headCommit !== null ? { headCommit } : {}),
      diffSummary: { files: diff.items.length, paths },
    });
    notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["subagents"], thread: ns, actor: id });
    const lines = [
      `分支 ${ws.branch}（目标父分支 ${ws.parentBranch ?? "work"}，模式 ${ws.mode}/${ws.placement}）`,
      `基线提交：${ws.baselineCommit ?? "(empty)"} · 当前提交：${headCommit ?? "(none)"} · 合并状态：${ws.mergeStatus} · 回收状态：${ws.reclaimStatus}`,
    ];
    if (row.status === "running") lines.push("提示：该子 agent 仍在运行中，diff 仅反映目前已提交变更。");
    if (ws.reclaimStatus === "blocked_unknown") lines.push("警告：存在结果未知操作（blocked_unknown），合并前请核实工作区实际状态。");
    if (diff.items.length === 0) {
      lines.push("变更文件：0 项。");
    } else {
      lines.push(`变更文件（${diff.items.length}${diff.nextCursor ? "+" : ""} 项）：`);
      for (const e of diff.items.slice(0, 30)) {
        lines.push(`- [${e.change ?? e.type ?? "changed"}] ${e.path}`);
      }
      if (diff.items.length > 30) lines.push(`- ... 其余 ${diff.items.length - 30} 项已省略`);
    }
    return { text: lines.join("\n") };
  }
  async mergeSubagentWorkspace(id: string, opts: MergeOptions): Promise<SubagentReply> {
    return this.mergeOne(id, opts);
  }
  async mergeSubagentWorkspaces(ids: string[], opts: MergeOptions): Promise<BatchMergeReply> {
    const start = Date.now();
    const invalid = mergeValidationError(ids, opts);
    const items: BatchMergeItem[] = ids.map(id => ({ id, ok: false, error: false, status: "not_run", text: "未执行" }));
    if (invalid) return batchMergeReply(items, start, invalid);
    const targets = new Map<string, MergeTarget>();
    try {
      for (const item of items) {
        item.status = "failed";
        try {
          const result = await this.mergeOne(item.id, opts, { targets, item });
          item.text = result.text;
          item.error = !!result.error;
          item.ok = !result.error;
        } catch (error) {
          item.error = true;
          item.text = item.commit && advancesMergeTarget(item.status)
            ? `目标分支已推进至 ${item.commit}，但处理合并结果失败（${sandboxFailure(error)}）。`
            : `合并处理失败（${sandboxFailure(error)}）。`;
        }
        if (item.error) break;
      }
    } finally {
      for (const target of targets.values()) {
        if (!target.pending.length) continue;
        const refresh = await target.refresh();
        for (const item of target.pending) {
          item.remountStatus = refresh.status;
          if (refresh.error) item.remountError = refresh.error;
          if (refresh.status === "failed") {
            item.text += ` 警告：合并已成功持久化，但目标分支挂载刷新失败（${refresh.error ?? "remount_failed"}），下次访问将尝试重新挂载。`;
          }
        }
      }
    }
    for (const item of items) {
      if (item.status === "not_run") continue;
      if (item.status === "unchanged") item.remountStatus ??= "skipped_not_mounted";
      try {
        await this.auditMerge(item);
      } catch (error) {
        item.ok = false;
        item.error = true;
        item.text += ` 合并审计写入失败（${sandboxFailure(error)}）。`;
      }
    }
    return batchMergeReply(items, start);
  }
  private auditMerge({ id, from, into, status, commit, remountStatus, remountError }: MergeAudit) {
    return this.deps.audit("subagent_merge", {
      id, from, into, status, ...(commit ? { commit } : {}), ...(remountStatus ? { remountStatus } : {}), ...(remountError ? { remountError } : {}),
    });
  }
  private async mergeOne(id: string, opts: MergeOptions, batch?: MergeBatch): Promise<SubagentReply> {
    await this.deps.initialize();
    const ns = await this.deps.namespace();
    const [row, ws] = await Promise.all([
      this.deps.database.get<{ status: ParentSubagentStatus }>("SELECT status FROM subagents WHERE id=?", id),
      this.deps.subagents.workspaceOf(id),
    ]);
    if (!row) return { text: `本会话没有子 agent ${id}`, error: true };
    if (!ws || ws.mode !== "branch" || !ws.branch) {
      return { text: `子 agent ${id} 不是可写分支工作区，无法 merge。`, error: true };
    }
    const intoBranch = opts.targetBranch ?? ws.parentBranch ?? "work";
    if (batch) {
      batch.item.from = ws.branch;
      batch.item.into = intoBranch;
    }
    if (row.status === "running") return { text: `子 agent ${id} 仍在运行中，请等待完成或先 cancel 后再合并。`, error: true };
    if (await this.deps.subagents.hasSiblingWorkspaceReference(id, { branch: ws.branch, runningOnly: true })) {
      return { text: `分支 ${ws.branch} 仍有运行中的子任务或孙任务共享读写引用，请等待相关子任务完成或先 cancel 后再合并。`, error: true };
    }
    if (ws.reclaimStatus === "reclaimed" || (ws.reclaimPhase && ws.reclaimPhase !== "none")) {
      return { text: `子 agent ${id} 工作区已进入回收或已回收，无法合并。`, error: true };
    }
    if (ws.reclaimStatus === "blocked_unknown") {
      return { text: `禁止自动合并：子 agent ${id} 存在未确认结果的在途/未知操作（blocked_unknown），请先 diff 核实分支状态后再决定。`, error: true };
    }
    if (!isValidMergeTargetBranch(intoBranch) || intoBranch === ws.branch) {
      return { text: `目标父分支「${intoBranch}」非法，无法 merge。`, error: true };
    }
    const fencedTarget = await this.deps.database.get<{ subagent_id: string }>(
      "SELECT subagent_id FROM subagent_workspaces WHERE branch=? AND subagent_id!=? AND (mode='snapshot' OR reclaim_status='reclaimed' OR (reclaim_phase IS NOT NULL AND reclaim_phase!='none')) LIMIT 1",
      intoBranch,
      id,
    );
    if (fencedTarget) {
      return { text: `目标分支 ${intoBranch} 为快照、正在回收或已回收，禁止作为 merge 目标。`, error: true };
    }
    if (opts.expectedTargetCommit !== undefined && !isValidLayerfsCommitRef(opts.expectedTargetCommit)) {
      return { text: "expectedTargetCommit 格式非法，须为 8–66 位无前缀小写十六进制提交或层 ID。", error: true };
    }
    const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resources.get(ns, ws.parentSandboxId);
    if (!parentResource) return { text: `找不到父工作区 ${ws.parentSandboxId}，无法执行合并。`, error: true };
    const parentSbx = this.deps.env.SANDBOX.getByName(parentResource.name);

    const key = JSON.stringify([ws.parentSandboxId, ws.project, intoBranch]);
    const target: MergeTarget = batch?.targets.get(key) ?? {
      expectedHead: opts.expectedTargetCommit,
      pending: [],
      refresh: async () => {
        try {
          return await parentSbx.refreshBranchMount({ project: ws.project, branch: intoBranch });
        } catch (error) {
          return { status: "failed", error: describeLayerfsRpcError(error) };
        }
      },
    };
    batch?.targets.set(key, target);
    const { expectedHead } = target;

    if (ws.mergeStatus === "merged" || ws.mergeStatus === "fast_forward") {
      let verify;
      try {
        verify = await parentSbx.verifyBranchMergedInto({
          project: ws.project,
          fromBranch: ws.branch,
          intoBranch,
          ...(ws.baselineCommit ? { baselineCommit: ws.baselineCommit } : {}),
        });
      } catch (error) {
        return { text: `核验分支 ${ws.branch} 是否已合入 ${intoBranch} 失败（${describeLayerfsRpcError(error)}），无法幂等跳过。`, error: true };
      }
      if (verify.probeUnavailable || verify.movedConcurrently || verify.intoMissing) {
        return { text: `核验分支 ${ws.branch} 历史状态未就绪或并发移动，请重试 merge。`, error: true };
      }
      if (
        !verify.branchMissing
        && verify.merged
        && verify.childHead
        && ws.headCommit
        && verify.childHead === ws.headCommit
        && (!ws.mergeTargetBranch || ws.mergeTargetBranch === intoBranch)
      ) {
        if (batch) {
          const matchesHead = verify.intoHead === expectedHead || (expectedHead && expectedHead.length < 66 && verify.intoHead?.startsWith(expectedHead));
          if (expectedHead && !matchesHead) {
            return { text: `目标分支 ${intoBranch} 的当前提交缺失或与预期提交不符，无法幂等跳过。`, error: true };
          }
          if (!expectedHead && verify.intoHead) target.expectedHead = verify.intoHead;
          batch.item.status = "already_merged";
          if (ws.mergeCommit) batch.item.commit = ws.mergeCommit;
        }
        return { text: `分支 ${ws.branch} 已合并到 ${intoBranch}${ws.mergeCommit ? `（提交 ${ws.mergeCommit}）` : ""}（幂等跳过）。` };
      }
    }

    let res;
    try {
      res = await parentSbx.mergeBranch({
        fromBranch: ws.branch,
        intoBranch,
        project: ws.project,
        ...(expectedHead ? { expectedHead } : {}),
        message: opts.message ?? `merge ${ws.branch} into ${intoBranch}`,
        remountParent: false,
      });
    } catch (error) {
      return { text: `合并失败（${describeLayerfsRpcError(error)}）；请检查分支与 expectedTargetCommit 后重试。`, error: true };
    }
    if (batch) batch.item.status = res.status;
    if (res.status === "parent_dirty") {
      return { text: `目标分支「${res.branch}」当前有 ${res.changesCount} 项未提交修改，已阻止合并；请先提交或清理父工作区后再 merge。`, error: true };
    }
    if (res.status === "conflict") {
      await this.deps.subagents.updateWorkspace(id, { mergeStatus: "conflict" });
      notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["subagents", "chat"], thread: ns, actor: id });
      const paths = res.paths.slice(0, 10).join(", ") || "见冲突详情";
      return {
        text: `合并冲突：分支 ${ws.branch} 与 ${intoBranch} 存在 ${res.total ?? res.paths.length} 处冲突（${paths}${res.mergeBase ? `；mergeBase=${res.mergeBase}` : ""}），目标分支未被修改。请手工或派子任务解决冲突后再合并，或传 reclaim(force=true) 放弃该分支。`,
        error: true,
      };
    }

    if (batch) {
      if (res.commit) batch.item.commit = res.commit;
      if (advancesMergeTarget(res.status)) {
        target.pending.push(batch.item);
        if (!res.commit) return { text: "合并未返回目标提交，无法继续校验后续合并。", error: true };
        target.expectedHead = res.commit;
      }
    }
    const now = Date.now();
    const mergedSourceHead = res.sourceHead ?? res.secondParent ?? null;
    const savedMergeStatus = res.status === "unchanged" ? "skipped" : res.status;
    await this.deps.subagents.updateWorkspace(id, {
      mergeStatus: savedMergeStatus,
      mergeCommit: res.commit ?? null,
      mergeTargetBranch: intoBranch,
      mergedAt: now,
      headCommit: mergedSourceHead,
    });

    const notify = () => notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["subagents", "chat"], thread: ns, actor: id });
    if (batch) {
      notify();
      const text = res.status === "unchanged"
        ? `分支 ${ws.branch} 相对于 ${intoBranch} 无新增提交。`
        : `${ws.branch} 已合并到 ${intoBranch}（提交 ${res.commit}）。`;
      return { text };
    }

    const refreshResult: MergeRefresh = res.status === "unchanged" ? { status: "skipped_not_mounted" } : await target.refresh();
    await this.auditMerge({
      id, from: ws.branch, into: intoBranch, status: res.status, commit: res.commit ?? undefined,
      remountStatus: refreshResult.status, remountError: refreshResult.error,
    });
    notify();
    if (res.status === "unchanged") {
      return { text: `分支 ${ws.branch} 相对于 ${intoBranch} 无新增提交（unchanged），已标记为无需合并。` };
    }
    if (refreshResult.status === "failed") {
      return {
        text: `已通过 ${res.status} 将分支 ${ws.branch} 合并到 ${intoBranch}${res.commit ? `（提交 ${res.commit}）` : ""} 并持久化 merge 状态；但目标分支挂载刷新失败（${refreshResult.error ?? "remount_failed"}），已清除缓存挂载，下次访问将尝试重新挂载；若原挂载仍残留并报冲突，请重置沙箱后再访问。`,
      };
    }
    if (refreshResult.status === "skipped_not_mounted") {
      return {
        text: `已通过 ${res.status} 将分支 ${ws.branch} 合并到 ${intoBranch}${res.commit ? `（提交 ${res.commit}）` : ""} 并持久化 merge 状态（目标分支当前未在父容器挂载，跳过重挂）。`,
      };
    }
    return { text: `已通过 ${res.status} 将分支 ${ws.branch} 合并到 ${intoBranch}${res.commit ? `（提交 ${res.commit}）` : ""}，并已刷新目标分支挂载。` };
  }
  private readonly reclaiming = new Set<string>();
  async reclaimSubagentWorkspace(id: string, opts: { force?: boolean } = {}): Promise<ReclaimReply> {
    const timer = new ReclaimTimer();
    const busy = this.reclaiming.has(id);
    if (!busy) this.reclaiming.add(id);
    try {
      const { audit, ...reply }: ReclaimOutcome = busy
        ? { text: "该工作区正在回收，请等待当前操作完成。", error: true }
        : await this.reclaimWorkspace(id, { force: opts.force === true }, timer).catch((error): ReclaimOutcome =>
          ({ text: `回收工作区失败（${sandboxFailure(error)}）。`, error: true }));
      const status = reply.status ?? (reply.error ? "failed" : "skipped");
      const timing = timer.finish();
      await this.deps.audit("subagent_reclaim", { id, ...audit, ...(opts.force ? { force: true } : {}), status, timing });
      return { ...reply, status, timing };
    } finally {
      if (!busy) this.reclaiming.delete(id);
    }
  }
  private async reclaimWorkspace(id: string, opts: { force: boolean }, timer: ReclaimTimer): Promise<ReclaimOutcome> {
    await this.deps.initialize();
    const ns = await this.deps.namespace();
    const [row, ws, recovery] = await Promise.all([
      this.deps.database.get<{ status: ParentSubagentStatus }>("SELECT status FROM subagents WHERE id=?", id),
      this.deps.subagents.workspaceOf(id),
      this.deps.subagents.workspaceRecoveryOf(id),
    ]);
    if (!row) return { text: `本会话没有子 agent ${id}`, error: true };
    if (row.status === "running") {
      return { text: `子 agent ${id} 仍在运行中，请先 cancel 再回收工作区。`, error: true };
    }
    if (!ws) {
      return { text: `子 agent ${id} 未使用独立分支、快照或隔离工作区，无需单独回收。` };
    }
    if (ws.reclaimStatus === "reclaimed") {
      return { text: `子 agent ${id} 工作区已回收（幂等跳过）。`, status: "already_reclaimed" };
    }
    if (ws.reclaimStatus === "blocked_unknown" && !opts.force) {
      return { text: `无法回收：子 agent ${id} 存在未确认结果的在途/未知操作（blocked_unknown），可能仍有未落盘或未合并状态；请先确认状态或传 force=true 强制回收。`, error: true };
    }
    const target = { branch: ws.branch, mountKey: ws.mountKey, sandboxId: ws.placement === "isolated" ? ws.sandboxId : undefined };
    const pinnedRef = await this.deps.subagents.hasSiblingWorkspaceReference(id, target);
    if (pinnedRef || (ws.reclaimStatus === "blocked_pinned" && !opts.force)) {
      if (ws.reclaimStatus !== "blocked_pinned") {
        await this.deps.subagents.updateWorkspace(id, { reclaimStatus: "blocked_pinned" });
        notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["subagents"], thread: ns, actor: id });
      }
      return { text: `无法回收：分支或快照 ${ws.branch ?? ws.sandboxId ?? id} 仍被其他活跃子任务引用（blocked_pinned）；请等待相关子任务结束并解除引用后重试。`, error: true };
    }
    const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resources.get(ns, ws.parentSandboxId);
    const parentSbx = parentResource ? this.deps.env.SANDBOX.getByName(parentResource.name) : null;
    if ((ws.mode === "branch" || ws.mode === "snapshot") && (!parentResource || !parentSbx)) {
      return { text: `无法回收：找不到父工作区 ${ws.parentSandboxId}，无法安全核验或清理子分支。`, error: true };
    }
    let containerLifecycle: { totalContainerSeconds: number; extraContainerSeconds: number; coldStartCount: number } | undefined;
    const captureChildLifecycle = async (child: { lifecycleStatus?: () => Promise<{ totalContainerSeconds: number; extraContainerSeconds: number; coldStartCount: number }> }) => {
      if (typeof child.lifecycleStatus !== "function") return undefined;
      const snap = await child.lifecycleStatus().catch(() => null);
      if (!snap) return undefined;
      return {
        totalContainerSeconds: snap.totalContainerSeconds,
        extraContainerSeconds: snap.extraContainerSeconds,
        coldStartCount: snap.coldStartCount,
      };
    };
    const newFence = !ws.reclaimPhase || ws.reclaimPhase === "none";
    const rollbackFences: Array<() => Promise<void>> = [];
    const rejectPreflight = async (text: string): Promise<SubagentReply> => {
      if (newFence && ws.reclaimPhase === "fencing") {
        try {
          for (const undo of rollbackFences.splice(0).reverse()) await undo();
          await this.deps.subagents.updateWorkspace(id, { reclaimPhase: "none" });
          ws.reclaimPhase = "none";
        } catch (error) {
          return { text: `${text}（回滚预检围栏失败：${describeLayerfsRpcError(error)}）`, error: true };
        }
      }
      return { text, error: true };
    };
    const advanceReclaimPhase = async (nextPhase: NonNullable<typeof ws.reclaimPhase>) => {
      const rank = { none: 0, fencing: 1, detached: 2, removing_branch: 3, cleaning_resource: 4, reclaimed: 5 } as const;
      const curRank = rank[ws.reclaimPhase ?? "none"] ?? 0;
      if (rank[nextPhase] > curRank) {
        await this.deps.subagents.updateWorkspace(id, { reclaimPhase: nextPhase });
        ws.reclaimPhase = nextPhase;
      }
    };

    await advanceReclaimPhase("fencing");
    const current = await this.deps.database.get<{ status: ParentSubagentStatus }>("SELECT status FROM subagents WHERE id=?", id);
    if (!current || current.status === "running" || await this.deps.subagents.hasSiblingWorkspaceReference(id, target)) {
      return rejectPreflight("工作区存在运行中任务或新引用，已停止回收。");
    }
    let reconciledMergedThisRun = false;
    let recoveredHoldersCount = 0;

    if (ws.mode === "branch" || ws.mode === "snapshot") {
      if (!ws.branch || !ws.storeKey) {
        return { text: `无法回收：子 agent ${id} 缺少分支或 Store 身份标识（branch/storeKey）。`, error: true };
      }
      const isolatedChildResource = ws.placement === "isolated" && ws.sandboxId
        ? await resources.get(ns, ws.sandboxId)
        : null;
      if (ws.placement === "isolated" && (!ws.sandboxId || ws.sandboxId === ws.parentSandboxId)) {
        return { text: "无法核验独立子容器身份，已停止回收。", error: true };
      }
      const childSandboxName = ws.placement === "isolated" ? resourceSandboxName(ws.sandboxId!) : undefined;
      if (childSandboxName && ((isolatedChildResource && (isolatedChildResource.name !== childSandboxName
        || isolatedChildResource.branch !== ws.branch || isolatedChildResource.parentSandboxId !== ws.parentSandboxId))
        || recovery.childSandboxName && recovery.childSandboxName !== childSandboxName)) {
        return { text: "独立子容器与工作区登记不一致，已停止回收。", error: true };
      }
      const childSbx = childSandboxName ? this.deps.env.SANDBOX.getByName(childSandboxName) : null;
      const identity = { storeKey: ws.storeKey, project: ws.project, branch: ws.branch };
      try {
        if (await parentSbx!.beginBranchReclaim(identity)) rollbackFences.push(() => parentSbx!.cancelBranchPreflight(identity));
        if (childSbx && await childSbx.beginBranchReclaim({ ...identity, isolated: true })) {
          rollbackFences.push(() => childSbx.cancelBranchPreflight(identity));
        }
      } catch (error) {
        return rejectPreflight(`无法核验分支或容器身份（${describeLayerfsRpcError(error)}）。`);
      }

      timer.enter("verifyMs");
      if (!opts.force && childSbx) {
        let liveChild;
        try {
          liveChild = await childSbx.isolatedBranchHeadIfRunning({ project: ws.project, branch: ws.branch });
        } catch (error) {
          return rejectPreflight(`无法回收：检查独立子工作区状态失败（${describeLayerfsRpcError(error)}）。`);
        }
        if (liveChild && (liveChild.dirty || liveChild.unhealthy || liveChild.changesCount > 0 || liveChild.branchMoved)) {
          return rejectPreflight(`无法回收：独立子工作区仍有未提交修改（${liveChild.changesCount} 项）或异常挂载状态，请先提交/合并或传 force=true。`);
        }
      }

      let verifyPreRemove:
        | { mode: "merged_into"; intoBranch: string; expectedHead: string }
        | { mode: "unmodified"; baselineCommit: string }
        | { mode: "absent_verified" }
        | { mode: "force" };

      const replay = recovery.retirement || recovery.branchRemoved;
      if (opts.force || (childSbx && replay)) {
        verifyPreRemove = replay ? { mode: "absent_verified" } : { mode: "force" };
      } else {
        const conflict = ws.mode === "branch" && ws.mergeStatus === "conflict";
        const missingSnapshotBase = ws.mode === "snapshot" && !ws.baselineCommit;
        const intoBranch = ws.mergeTargetBranch ?? ws.parentBranch ?? "work";
        let verify;
        try {
          verify = await parentSbx!.verifyBranchForReclaim({
            project: ws.project, branch: ws.branch, shared: ws.placement === "shared", mountKey: ws.mountKey,
            intoBranch: ws.mode === "branch" ? intoBranch : undefined, baselineCommit: ws.baselineCommit ?? undefined,
            mountOnly: Boolean(replay || conflict || missingSnapshotBase),
          });
          timer.addHistoryQueueWait(verify.historyQueueWaitMs);
        } catch (error) {
          return rejectPreflight(`无法回收：核验分支 ${ws.branch} 挂载状态或历史失败（${describeLayerfsRpcError(error)}）。`);
        }
        if (verify.kind === "dirty") {
          return rejectPreflight(`无法回收：子工作区仍有未提交修改（${verify.changesCount} 项）或异常挂载状态，请先提交/合并或传 force=true。`);
        }
        if (verify.kind === "unavailable") {
          return rejectPreflight(`无法回收：分支 ${ws.branch} 与目标分支 ${intoBranch} 的历史状态不可核验或发生并发变更，请重试。`);
        }
        if (replay || verify.kind === "absent") {
          verifyPreRemove = { mode: "absent_verified" };
        } else if (conflict) {
          return rejectPreflight(`分支 ${ws.branch} 存在未解决合并冲突（mergeStatus=conflict），请先解决冲突并合并。`);
        } else if (missingSnapshotBase) {
          return { text: `无法回收：只读快照分支 ${ws.branch} 缺失基线提交记录，无法核验未修改；请核实或传 force=true 强制回收。`, error: true };
        } else if (verify.kind === "merged") {
          if (!verify.childHead || !verify.intoHead) {
            return { text: `无法回收：分支 ${ws.branch} 合并校验缺少完整提交证明（childHead/intoHead）。`, error: true };
          }
          if (ws.branchId && verify.childBranchId?.toLowerCase() !== ws.branchId.toLowerCase()) {
            return { text: `无法回收：分支 ${ws.branch} 真实 branchId（${verify.childBranchId}）与记录（${ws.branchId}）不一致。`, error: true };
          }
          const boundBranchId = verify.childBranchId ?? ws.branchId ?? "";
          if (!boundBranchId) {
            return { text: `无法回收：分支 ${ws.branch} 缺少 branchId，无法绑定合并恢复证明。`, error: true };
          }
          await this.deps.subagents.updateWorkspaceRecovery(id, {
            mergedProof: {
              sourceHead: verify.childHead,
              targetBranch: intoBranch,
              targetHead: verify.intoHead,
              storeKey: ws.storeKey,
              branchId: boundBranchId,
              verifiedAt: Date.now(),
            },
          });
          if (ws.mergeStatus === "pending" || ws.mergeStatus === "none") {
            await this.deps.subagents.updateWorkspace(id, {
              mergeStatus: "skipped",
              mergeTargetBranch: intoBranch,
              headCommit: verify.childHead,
            });
            await this.deps.audit("subagent_merge_reconciled", {
              id,
              branch: ws.branch,
              into: intoBranch,
              childHead: verify.childHead,
              intoHead: verify.intoHead,
            });
            reconciledMergedThisRun = true;
          }
          verifyPreRemove = { mode: "merged_into", intoBranch, expectedHead: verify.childHead };
        } else {
          if (verify.kind !== "baseline" || !ws.baselineCommit) {
            return { text: `分支 ${ws.branch} 缺失基线提交记录，无法核验未合并状态。`, error: true };
          }
          if (!verify.clean) {
            const count = verify.diffCount ? `（${verify.diffCount} 项差异）` : "";
            return rejectPreflight(ws.mode === "snapshot"
              ? `只读快照分支 ${ws.branch} 发现基线偏移或变更${count}，请先核查。`
              : `分支 ${ws.branch} 有未合并改动${count}。请先合并，或传 force=true 丢弃改动后回收。`);
          }
          if (ws.mode === "branch" && (ws.mergeStatus === "pending" || ws.mergeStatus === "none")) {
            await this.deps.subagents.updateWorkspace(id, { mergeStatus: "skipped" });
            await this.deps.subagents.updateWorkspaceRecovery(id, { verifiedEmpty: true });
          }
          verifyPreRemove = { mode: "unmodified", baselineCommit: ws.baselineCommit };
        }
      }

      const discard = opts.force === true || (ws.mode === "snapshot" && ws.branch.startsWith("sn-"));
      try {
        if (childSbx) {
          timer.enter("detachMs");
          await childSbx.detachIsolatedBranch({ storeKey: ws.storeKey, project: ws.project, branch: ws.branch, branchId: ws.branchId, discard });
          if (await childSbx.isContainerRunning() !== false) throw new Error("isolated_container_not_stopped");
          containerLifecycle = await captureChildLifecycle(childSbx);
          await this.deps.subagents.updateWorkspaceRecovery(id, { childSandboxName, detached: true });
          await advanceReclaimPhase("detached");
        }
        timer.enter("preflightMs");
        if (await this.deps.subagents.hasSiblingWorkspaceReference(id, target)) throw new Error("sandbox_in_use");
        timer.enter("removeBranchMs");
        await advanceReclaimPhase("removing_branch");
        const rec = await parentSbx!.recoverDeadMountHoldersAndRemoveBranch({
          mountKey: ws.mountKey, branch: ws.branch, project: ws.project, expectedStoreKey: ws.storeKey,
          expectedBranchId: ws.branchId, expectedForkedFrom: ws.baselineCommit ?? undefined,
          verifyPreRemove, retirement: recovery.retirement, discard, ownerKind: ws.placement, childSandboxName,
          ownerDeadProof: { taskNotRunning: true, noSiblingRefs: true },
        });
        timer.addHistoryQueueWait(rec.historyQueueWaitMs);
        timer.unmountMs = rec.unmountMs ?? 0;
        if (!rec.branchRemoved || !rec.retirement || rec.retirement.storeKey !== ws.storeKey || rec.retirement.project !== ws.project
          || rec.retirement.branch !== ws.branch || !rec.retirement.branchId || !Number.isSafeInteger(rec.retirement.incarnation)
          || (ws.branchId && rec.retirement.branchId !== ws.branchId.toLowerCase())
          || rec.retirement.forkedFrom !== (ws.baselineCommit ?? null)) throw new Error("retirement_unverified");
        recoveredHoldersCount = rec.releasedOps.length;
        await this.deps.subagents.updateWorkspaceRecovery(id, {
          settleRequestedOps: rec.newlySettleRequestedOps, settledOps: rec.newlySettledOps, releasedOps: rec.releasedOps,
          detached: true, branchRemoved: true, retirement: rec.retirement,
        });
        if (childSbx && isolatedChildResource) {
          timer.enter("cleanupResourceMs");
          await advanceReclaimPhase("cleaning_resource");
          if (!recovery.childPurged) {
            await childSbx.purge({ discard });
            await this.deps.subagents.updateWorkspaceRecovery(id, { childPurged: true });
          }
          await resources.delete(ns, isolatedChildResource.id);
          await this.deps.subagents.updateWorkspaceRecovery(id, { childResDeleted: true });
        }
      } catch (error) {
        return { text: `回收分支 ${ws.branch} 失败（${describeLayerfsRpcError(error)}）。`, error: true };
      }
    } else if (ws.mode === "isolated" && ws.sandboxId) {
      const childRes = await resources.get(ns, ws.sandboxId);
      const name = resourceSandboxName(ws.sandboxId);
      const childSbx = this.deps.env.SANDBOX.getByName(name);
      if (!childRes) {
        if (await childSbx.isContainerRunning() !== false) return { text: "资源登记缺失，隔离容器仍在运行。", error: true };
        containerLifecycle = await captureChildLifecycle(childSbx);
      } else {
        if (childRes.name !== name) throw new Error("operation_conflict");
        timer.enter("cleanupResourceMs");
        await childSbx.purge({ discard: opts.force });
        if (await childSbx.isContainerRunning() !== false) return { text: "隔离工作区容器仍在运行，无法删除资源登记。", error: true };
        containerLifecycle = await captureChildLifecycle(childSbx);
        await this.deps.subagents.updateWorkspaceRecovery(id, { childPurged: true, detached: true });
        await advanceReclaimPhase("cleaning_resource");
        await resources.delete(ns, childRes.id);
        await this.deps.subagents.updateWorkspaceRecovery(id, { childResDeleted: true });
      }
    }
    await this.deps.subagents.updateWorkspace(id, { reclaimStatus: "reclaimed", reclaimPhase: "reclaimed" });
    const audit = {
      mode: ws.mode,
      placement: ws.placement,
      ...(ws.branch ? { branch: ws.branch } : {}),
      ...(reconciledMergedThisRun ? { reconciledMerged: true } : {}),
      ...(recoveredHoldersCount > 0 ? { recoveredHoldersCount } : {}),
      ...(containerLifecycle ? { containerLifecycle } : {}),
    };
    notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["subagents", "chat"], thread: ns, actor: id });
    const suffix = [
      ws.branch ? `分支 ${ws.branch}` : "",
      reconciledMergedThisRun ? "已核实祖先提交并修正 merge 状态" : "",
      recoveredHoldersCount > 0 ? `已两阶段安全释放 ${recoveredHoldersCount} 个遗留死亡挂载占用` : "",
    ].filter(Boolean).join("；");
    return { text: `已回收子 agent ${id} 工作区${suffix ? `（${suffix}）` : ""}。`, status: "reclaimed", audit };
  }
  async subagentReport(report: SubagentReport): Promise<"accepted" | "duplicate" | "ignored"> {
    const verified = await this.verifiedChild(report.subagentId, true);
    if (!verified) return "ignored";
    const result = await this.deps.subagents.report(report);
    if (
      result === "accepted" &&
      verified.scope === "owner" &&
      verified.principal.trust === "trusted" &&
      report.codemodeUsage?.length
    ) {
      await recordCodemodeToolUsageBatch(this.deps.database, report.codemodeUsage, Date.now()).catch(() => {});
    }
    return result;
  }
  async agentChildAllowed(id: string): Promise<boolean> { return Boolean(await this.verifiedChild(id, true)); }
  async agentChildWake(id: string) { if (!await this.agentChildAllowed(id)) throw new Error("agent_session_revoked"); await this.deps.subagents.refresh(id); }
  async agentGeneration() { await this.deps.initialize(); return this.deps.sessionGeneration(); }
  async narrowAgentRecipient(args: AgentSend, input?: InboundRow, caller?: SubagentIdentity) {
    const child = childAddress(args.to); if (child?.parent !== await this.deps.namespace()) return;
    let identity: SubagentIdentity | undefined = caller;
    if (!identity) {
      const p = await this.deps.resolvePrincipal(input), policy = await this.deps.loadToolPolicy();
      identity = p && p.trust !== "readonly" && canOrchestrateSubagents(p, policy)
        ? {
            turn: !p.delegated && (isTrustedDirect(p) || p.trust === "sandboxed") ? "message" : "subagent",
            as: {
              userId: p.actor,
              nickname: input?.nickname ?? "",
              owner: p.trust === "trusted",
              ...(p.trust === "trusted" && p.admin ? { admin: true as const } : {}),
            },
          }
        : { turn: "agent" };
    }
    await this.deps.subagents.narrow(child.id, identity);
  }
  async sendAgentMessage(args: AgentSend, seed: string, input?: InboundRow, caller?: SubagentIdentity): Promise<AgentReceipt> {
    await this.deps.initialize(); const generation = await this.deps.sessionGeneration();
    const ns = await this.deps.namespace();
    if (input && (input.revoked || input.session_generation !== generation)) throw new Error("agent_session_revoked");
    if (input && (input.kind === "schedule" || input.kind === "event")) throw new Error("agent_turn_denied");
    if (args.childModel && (caller?.turn !== "message" || !caller.as?.owner || childAddress(args.to)?.parent !== ns)) throw new Error("agent_model_denied");
    if (args.childSteer && (!caller || args.childModel || childAddress(args.to)?.parent !== ns)) throw new Error("agent_invalid_message");
    await this.narrowAgentRecipient(args, input, caller);
    const recipientChild = childAddress(args.to);
    let childWeights: Record<string, number> | undefined;
    if (ns === "owner" && recipientChild?.parent === "owner" && this.deps.codemodeWeights) {
      const childAccess = await this.subagentAccess(recipientChild.id, true);
      if (childAccess?.principal.trust === "trusted" && childAccess.principal.scope === "owner") {
        childWeights = sanitizeCodemodeWeights(await this.deps.codemodeWeights());
      }
    }
    const outboundArgs: AgentSend = childWeights ? { ...args, codemodeWeights: childWeights } : args;
    const receipt = await sendAgent({
      env: this.deps.env, agentSessionId: ns, generation,
      readFile: async path => {
        const coding = input && await this.deps.codingPrincipalForInput(input);
        if (!coding) throw new Error("agent_file_access_denied");
        const sandbox = this.deps.env.SANDBOX.getByName(coding.trust === "sandboxed" ? "ext:" + coding.externalScope : ns);
        if (path.startsWith("r2://")) { const n = "r2://" + fileKey(path); return { bytes: await sandbox.readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" }; }
        return sandbox.readBlob(normalizeToolPath(path));
      },
    }, outboundArgs, seed);
    await this.deps.audit("agent_send", { to: args.to, messageId: receipt.messageId, status: receipt.status, files: receipt.files.length }); return receipt;
  }
  async agentReceive(message: AgentMessage): Promise<AgentReceipt> {
    await this.deps.initialize(); const ns = await this.deps.namespace();
    if (!ns || !this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName(message.to))) throw new Error("agent_recipient_not_ready");
    await verifyMessage(this.deps.env, ns, message, await this.deps.sessionGeneration());
    if (message.report) {
      const source = /^sub:(.+):([0-9a-f-]{36})$/.exec(message.from);
      if (!source || source[1] !== ns || source[2] !== message.report.subagentId) throw new Error("agent_session_denied");
      const result = await this.subagentReport(message.report); if (result === "ignored") throw new Error("agent_session_revoked");
      return { messageId: message.id, status: result, files: [] };
    }
    const ownChild = childAddress(message.from);
    if (!ownChild || ownChild.parent !== ns) throw new Error("agent_session_denied");
    return this.deps.serial(async () => {
      const hash = fingerprint(message), generation = await this.deps.sessionGeneration();
      if (message.targetGeneration !== undefined && message.targetGeneration !== generation) throw new Error("agent_session_revoked");
      const existing = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", message.id);
      if (existing) { if (existing.session_generation !== generation) throw new Error("agent_session_revoked"); if (existing.agent_hash !== hash) throw new Error("agent_message_conflict"); return { messageId: message.id, status: "duplicate" as const, files: JSON.parse(existing.agent_files ?? "[]") as string[] }; }
      const ownAccess = await this.subagentAccess(ownChild.id, true);
      if (!ownAccess) throw new Error("agent_session_revoked");
      const replyChannel: "qq" | "web" = ownAccess.origin.replyChannel ?? "qq", selfId = ownAccess.origin.selfId;
      const chatKind = ownAccess.origin.target.kind, chatId = ownAccess.origin.target.kind === "group" ? ownAccess.origin.target.groupId : ownAccess.origin.target.userId;
      const ownTrusted = ownAccess.principal.trust === "trusted";
      const sandboxTarget = !ownTrusted ? "ext:" + scopeOf(ownAccess.origin.target) : ns;
      const paths = await importFiles(this.deps.env, message, async (path, bytes) => { await this.deps.env.SANDBOX.getByName(sandboxTarget).writeObject(path, bytes); });
      await this.deps.database.transaction(async tx => {
        await tx.run("INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,when_busy,agent_from,agent_hash,agent_files,agent_authority,workspace_epoch) VALUES(?,?,'',?,?,?,'queued',?,?,?,?,'agent',?,?,NULL,?,?,?,?,?)",
          message.id, message.id, selfId, incomingText(message, paths), Date.now(), chatKind, chatId, "", ownAccess.origin.scopeName, replyChannel, generation, message.from, hash, JSON.stringify(paths), null, null);
        await this.deps.armPump();
      });
      await this.deps.subagents.recordChildProgress(ownChild.id, Date.now());
      return { messageId: message.id, status: "accepted" as const, files: paths };
    });
  }
}
