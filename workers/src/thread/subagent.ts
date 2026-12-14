import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canOrchestrateSubagents, canUseCoding, canUseSkillRuntime, isExternalIsolated, type PolicyPrincipal } from "../auth/policy";
import { isCapabilityEnabled, type ExecutionDomain, type ToolPolicyConfig } from "../auth/tool-policy";
import { childAddress, fingerprint, importFiles, incomingText, sendAgent, verifyMessage, type AgentMessage, type AgentReceipt, type AgentSend } from "../communication/service";
import { recall, turnInboundMessageIds, type RecallOptions } from "../context";
import type { Env } from "../env";
import type { McpAuthority, McpToolSelection } from "../mcp/policy";
import type { ThreadMcp } from "../mcp";
import type { SubagentCapabilityHost, SubagentCodingOperation } from "../mcp/delegated";
import type { MindDomain } from "../mind/types";
import { isOwnerActor } from "../identity";
import { ownerIds, scopeOf } from "../policy";
import { commitFailureDiagDetail, decodeFileRead, extractCommitFailure, extractWorkspaceSetupFailure, formatSandboxFailure, isLoggableSandboxFailure, normalizeToolPath, sandboxFailure, WORKSPACE_ROOT, workspaceRootFor, workspaceSetupDiagDetail, type ReadResult, type SandboxFailure, type WorkspaceCancelSummary } from "../sandbox/client";
import { layerfsConfigured } from "../sandbox/layerfs-gateway";
import { isValidLayerfsBranchName, isValidLayerfsCommitRef, snapshotBranchName, subagentBranchName } from "../sandbox/layerfs-identity";
import { fileKey } from "../sandbox/object-files";
import type { WorkspaceOperation, WorkspaceRunResult } from "../sandbox/workspace";
import { classifyError, logDiag } from "../shared/diagnostics";
import { sha256Hex } from "../shared/hash";
import { executeResolvedSkillBash, jsonToolResult, skillBashAuditOutcome, skillBashToolResult, skillRuntimeErrorCode } from "../skill-runtime/tools";
import type { SkillCatalog } from "../skills";
import { confirmedIdentity, subagentName, summarizeSubagentCancellation, type ParentSubagentStatus, type SubagentCancellation, type SubagentCapabilities, type SubagentIdentity, type SubagentReport, type SubagentWorkspacePlacement } from "../subagent/model";
import type { ParentSubagents, SubagentCaller, SubagentCallerSelection, SubagentOrigin, SubagentReply, SubagentWorkspaceInit } from "../subagent/parent";
import { notifyAdmin } from "../requests/live-hub";
import { isInboundMail, isWeb, isWebAdmin, subagentIdOfReport, targetOf, type InboundRow } from "./model";

export interface ThreadSubagentDeps {
  env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; subagents: ParentSubagents; skills: SkillCatalog;
  initialize(): Promise<void>; namespace(): Promise<string>; sessionGeneration(): Promise<number>; loadToolPolicy(fresh?: boolean): Promise<ToolPolicyConfig>;
  serial<T>(work: () => Promise<T>): Promise<T>; armPump(afterIdle?: boolean): Promise<void>; openMcp(): Promise<ThreadMcp>; audit(kind: string, detail: object): Promise<unknown>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>;
  codingPrincipalForInput(input: InboundRow | undefined): Promise<PolicyPrincipal | undefined>; mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined>;
}
const errOut = (text: string) => ({ isError: true as const, output: [{ type: "text" as const, text }] });

export class ThreadSubagentRuntime {
  constructor(private readonly deps: ThreadSubagentDeps) {}
  private async verifiedChild(id: string, completed = false) {
    await this.deps.initialize();
    const access = await this.deps.subagents.access(id, completed), as = access?.identity.as, generation = await this.deps.sessionGeneration();
    if (!access || access.revoked || !as || access.origin.generation === undefined || access.origin.generation !== generation || !access.origin.sourceInputId) return;
    const scope = await this.deps.namespace(), replyChannel: "qq" | "web" = access.origin.replyChannel === "web" ? "web" : "qq";
    const source = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", access.origin.sourceInputId);
    if (!source || source.revoked || source.session_generation !== generation || source.reply_channel !== replyChannel) return;
    if (source.kind === "schedule") {
      const expectedActor = source.user_id || "owner";
      if (scope !== "owner" || !as.owner || access.origin.inboundMail || as.userId !== expectedActor) return;
    } else if (as.owner) {
      if (scope !== "owner" || !isOwnerActor(this.deps.env, as.userId, replyChannel) || source.user_id !== as.userId) return;
    } else {
      if (access.origin.inboundMail || isInboundMail(source) || isWeb(source) || source.kind !== "message" || !as.userId || source.user_id !== as.userId) return;
      if (scopeOf(targetOf(source)) !== scopeOf(access.origin.target)) return;
      if (scope !== "owner" && scope !== scopeOf(access.origin.target)) return;
    }
    const domain: ExecutionDomain = access.origin.domain ?? (source.kind === "schedule" ? "autonomous" : as.owner ? "owner" : "external");
    if (domain === "external" && isInboundMail(source)) return;
    return { access, as, generation, scope, replyChannel, source, domain };
  }
  async subagentContext(id: string, options: RecallOptions): Promise<string> {
    const v = await this.verifiedChild(id); if (!v) throw new Error("subagent_unknown");
    if (v.domain !== "owner" && !isCapabilityEnabled(await this.deps.loadToolPolicy(), v.domain, "qq_read")) throw new Error("permission_denied");
    const scope = v.domain === "external" ? scopeOf(v.access.origin.target) : v.access.scope;
    const excludeMessageIds = v.source.kind === "message" && !isWeb(v.source) && !isInboundMail(v.source) && scope === scopeOf(targetOf(v.source))
      ? await turnInboundMessageIds(this.deps.database, v.source.turn_id, v.source.platform_message_id)
      : [];
    return recall(this.deps.database, scope, options, { excludeMessageIds });
  }
  async subagentMemory(id: string, args: { query?: string; domain?: MindDomain; limit?: number }): Promise<{ text: string; error?: true }> {
    const v = await this.verifiedChild(id);
    if (!v || v.scope !== "owner") return { text: "本轮身份未确证，不能访问记忆；本轮请勿重试。", error: true };
    const policy = await this.deps.loadToolPolicy();
    if (!isCapabilityEnabled(policy, v.domain, "mind_recall")) return { text: "当前执行域未启用大脑记忆检索。", error: true };
    try {
      if (v.domain === "external" || !v.as.owner) {
        return { text: JSON.stringify(await this.deps.env.MIND.getByName("main").searchExternalMemories({ channel: "qq", senderId: v.as.userId, query: args.query, domain: args.domain, limit: args.limit ?? 20 })) };
      }
      return { text: JSON.stringify(await this.deps.env.MIND.getByName("main").searchMemories({ query: args.query, domain: args.domain, limit: args.limit ?? 20 })) };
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
    const isExternal = origin.domain === "external" || !identity.as?.owner;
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
  async subagentAccess(id: string, completed = false) {
    const v = await this.verifiedChild(id, completed); if (!v) return;
    const policy = await this.deps.loadToolPolicy();
    if (!completed && !isCapabilityEnabled(policy, v.domain, "subagent")) return;
    const { access, as, scope, replyChannel, domain } = v;
    const caps = access.origin.capabilities ?? {};
    const {
      sandboxId, sandboxExplicit, sandboxMode, placement, storeKey, project, branch, branchId,
      mountKey, mountPath, baselineCommit, readOnly, coding, mcp, skillRuntime,
    } = caps;
    const isExternal = domain === "external" || !as.owner;
    const sandboxName = isExternal ? "ext:" + scopeOf(access.origin.target) : undefined;
    const sandbox = !isExternal && sandboxId !== undefined ? await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, sandboxId) : null;
    const ws = !isExternal && (sandboxMode === "branch" || sandboxMode === "snapshot")
      ? await this.deps.subagents.workspaceOf(id)
      : undefined;
    const reclaimed = ws?.reclaimStatus === "reclaimed";
    const scopeCoding = canUseCoding({ scope, owner: as.owner, domain, ...(access.origin.inboundMail ? { inboundMail: true as const } : {}) }, policy);
    const mcpAllowed = !isExternal && !!mcp && (domain === "owner" || isCapabilityEnabled(policy, "autonomous", "mcp_tools"));
    const skillAllowed = !isExternal && !!skillRuntime && canUseSkillRuntime({ scope, owner: as.owner, domain, delegated: true, generation: access.origin.generation!, replyChannel, actor: as.userId }, policy);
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
      authority: { kind: "subagent" as const, scope, actor: as.userId, owner: as.owner, generation: access.origin.generation!, replyChannel, subagentId: id },
      capabilities: resolvedCapabilities,
    };
  }
  async subagentMcp(id: string, call: { name: string; args: unknown; operationId: string }): ReturnType<SubagentCapabilityHost["subagentMcp"]> {
    const [v, access, mcp] = await Promise.all([this.verifiedChild(id), this.validateSubagentAccess(id), this.deps.openMcp()]);
    if (!v || v.domain === "external" || (v.domain === "autonomous" && mcp.isMutationTool(call.name))) return errOut("delegation_denied");
    return access?.capabilities.mcp ? mcp.invoke({ ...call, operationId: "sub:" + id + ":" + call.operationId, snapshot: access.capabilities.mcp }, async () => (await this.validateSubagentAccess(id))?.authority) : errOut("delegation_denied");
  }
  async subagentSkill(id: string, input: { name: string; path?: string }): ReturnType<SubagentCapabilityHost["subagentSkill"]> {
    const v = await this.verifiedChild(id);
    if (!v || !isCapabilityEnabled(await this.deps.loadToolPolicy(), v.domain, "read_skill")) return errOut("delegation_denied");
    return await this.validateSubagentAccess(id) ? this.deps.skills.read(input.name, input.path) : errOut("delegation_denied");
  }
  async subagentSkillList(id: string): ReturnType<SubagentCapabilityHost["subagentSkillList"]> {
    const access = await this.validateSubagentAccess(id), snapshot = access?.capabilities.skillRuntime;
    return access && snapshot && snapshot.scope === access.authority.scope ? jsonToolResult({ skills: await this.deps.env.REGISTRY.getByName("main").skillRuntimeListForSnapshot(access.authority.scope, snapshot) }) : errOut("delegation_denied");
  }
  async subagentSkillBash(id: string, call: { skill: string; command: string; timeoutSec?: number; operationId: string }): ReturnType<SubagentCapabilityHost["subagentSkillBash"]> {
    const started = Date.now(), access = await this.validateSubagentAccess(id), snapshot = access?.capabilities.skillRuntime;
    if (!access || !snapshot || snapshot.scope !== access.authority.scope) return errOut("delegation_denied");
    let outcome = "error", code: number | null | undefined;
    try {
      const res = await executeResolvedSkillBash({ scope: access.authority.scope, skill: call.skill, command: call.command, timeoutSec: call.timeoutSec, snapshot, registry: this.deps.env.REGISTRY.getByName("main"),
        stateSandbox: this.deps.env.SANDBOX.getByName("skill-state:" + call.skill), outputSandbox: this.deps.env.SANDBOX.getByName(access.sandbox?.name ?? access.authority.scope),
        recheckAccess: async () => { const a = await this.validateSubagentAccess(id); if (!a?.capabilities.skillRuntime || a.capabilities.skillRuntime.scope !== a.authority.scope) throw new Error("delegation_denied"); } });
      code = res.code; outcome = skillBashAuditOutcome(res); return skillBashToolResult(res);
    } catch (e) { outcome = skillRuntimeErrorCode(e); return errOut(outcome); }
    finally { await this.deps.audit("skill_runtime", { op: "subagent_bash", subagentId: id, skill: call.skill, scope: access.authority.scope, result: outcome, ...(code !== undefined ? { code } : {}), ms: Date.now() - started }).catch(() => {}); }
  }
  private committedReadResult(file: ReadResult): Awaited<ReturnType<SubagentCapabilityHost["subagentCoding"]>> {
    if ("kind" in file) { const image = { type: "image" as const, data: file.data, mimeType: file.mimeType }; return { output: [image], structuredOutput: { kind: "image", image } }; }
    const text = JSON.stringify({ status: "committed", result: file }); return { output: [{ type: "text", text }], structuredOutput: { kind: "text", text } };
  }
  async subagentCoding(id: string, operation: SubagentCodingOperation): ReturnType<SubagentCapabilityHost["subagentCoding"]> {
    const access = await this.validateSubagentAccess(id);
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
        subsystem: "sandbox", thread: access.authority.scope, actor: id, event: "sandbox_tool_failed",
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
    if (v.domain === "external" || !v.as.owner) return this.deps.env.SANDBOX.getByName("ext:" + scopeOf(v.access.origin.target));
    const resourceId = v.access.origin.capabilities?.sandboxId, resource = resourceId ? await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(v.scope, resourceId) : undefined;
    if (resourceId && !resource) throw new Error("delegation_denied"); return this.deps.env.SANDBOX.getByName(resource?.name ?? subagentName(v.scope, id));
  }
  async subagentImportFile(id: string, path: string, bytes: Uint8Array) { const n = "r2://" + fileKey(path); if (!/^r2:\/\/agent-files\/[0-9a-f]{64}\/[0-9]+-/.test(n)) throw new Error("agent_file_access_denied"); await (await this.subagentAttachmentWorkspace(id)).writeObject(n, bytes); }
  async subagentReadBlob(id: string, path: string) {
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
    const a = await this.subagentAccess(id);
    if (a?.capabilities.readOnly && !path.startsWith("r2://")) throw new Error("readonly_workspace");
    const scopedOpId = `sub:${id}:${operationId ?? crypto.randomUUID()}`;
    return { bytes: (await (await this.subagentWorkspaceFiles(id)).writeFile(normalizeToolPath(path), content, scopedOpId, a?.capabilities.mountKey ? { mountKey: a.capabilities.mountKey } : undefined)).bytes };
  }
  async subagentCreateOutputPrefix(id: string, prefix?: string) { return (await this.subagentWorkspaceFiles(id)).createOutputPrefix(prefix); }
  async subagentReadObject(id: string, key: string) { return (await this.subagentWorkspaceFiles(id)).readObject(key); }
  async subagentWriteObject(id: string, key: string, content: string | Uint8Array) { return { bytes: (await (await this.subagentWorkspaceFiles(id)).writeObject(key, content)).bytes }; }
  async subagentListObjects(id: string, prefix?: string, limit?: number) { return (await this.subagentWorkspaceFiles(id)).listObjects(prefix, limit); }
  async subagentReportSource(input: InboundRow | undefined) {
    if (input?.kind !== "subagent" || input.revoked || !input.turn_id || input.user_id === input.self_id || input.session_generation !== await this.deps.sessionGeneration()) return;
    const sourceId = subagentIdOfReport(input.message_id), sourceAccess = sourceId ? await this.subagentAccess(sourceId, true) : undefined;
    if (!sourceId || !sourceAccess) return;
    const owner = isWebAdmin(input) ? this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName("owner")) : ownerIds(this.deps.env).includes(input.user_id) || (input.user_id === "owner" && sourceAccess.authority.owner);
    if (sourceAccess.authority.actor === input.user_id && sourceAccess.authority.generation === input.session_generation && sourceAccess.authority.replyChannel === input.reply_channel && sourceAccess.authority.owner === owner) return { sourceId, sourceAccess, owner };
  }
  async subagentCaller(input: InboundRow | undefined, { spawn = false, subagentId, sandboxId, sandbox, sandboxPlacement, sandboxStorage, sandboxSeed, sandboxLabel, commit, autoCommit, mcpTools }: SubagentCallerSelection): Promise<SubagentCaller | undefined> {
    const policy = await this.deps.loadToolPolicy(true);
    const principal = await this.deps.resolvePolicyPrincipal(input); if (!principal || !canOrchestrateSubagents(principal, policy)) return;
    const isBranchMode = sandbox === "branch" || sandbox === "snapshot";
    if (sandboxId && sandbox === "isolated") throw new Error("invalid_request");
    if (sandboxStorage && sandbox !== "isolated") throw new Error("invalid_request");
    if ((sandboxPlacement || commit !== undefined || autoCommit !== undefined) && !isBranchMode) throw new Error("invalid_request");
    if (commit !== undefined && !isValidLayerfsCommitRef(commit)) throw new Error("invalid_request");
    const sourceAccess = principal.sourceChildId ? await this.subagentAccess(principal.sourceChildId, true) : undefined;
    const isExt = isExternalIsolated(principal);
    let capabilities: SubagentCaller["origin"]["capabilities"] = { coding: false };
    let workspaceInit: SubagentWorkspaceInit | undefined;
    if (spawn) {
      const authority = isExt ? undefined : await this.deps.mcpAuthority(input), mcp = isExt ? undefined : await this.deps.openMcp(), codingPrincipal = await this.deps.codingPrincipalForInput(input), coding = !!codingPrincipal, scope = principal.scope;
      const sandboxExplicit = Boolean(sandbox === "isolated" || isBranchMode || sandboxId || sourceAccess?.capabilities.sandboxExplicit);
      const placement: SubagentWorkspacePlacement = sandboxPlacement ?? "shared";
      if (sandbox === "isolated") {
        if (!coding || isExt || principal.domain !== "owner" || !principal.owner || !isCapabilityEnabled(policy, "owner", "sandbox_manage")) {
          throw new Error("permission_denied");
        }
        if (sandboxStorage === "layerfs" && !layerfsConfigured(this.deps.env)) throw new Error("layerfs_unconfigured");
      } else if (isBranchMode) {
        if (!coding || isExt) throw new Error("permission_denied");
        if (sourceAccess?.capabilities.readOnly && sandbox === "branch") throw new Error("readonly_workspace");
        if (placement === "isolated" && (principal.domain !== "owner" || !principal.owner || !isCapabilityEnabled(policy, "owner", "sandbox_manage"))) {
          throw new Error("permission_denied");
        }
        if (!layerfsConfigured(this.deps.env)) throw new Error("layerfs_unconfigured");
      } else if (!coding || isExt) {
        if (sandboxId || sandboxStorage) throw new Error("permission_denied");
      }
      const freshMcp = authority && mcp ? await mcp.captureCapabilities(authority, mcpTools, principal.domain === "autonomous" ? { readOnlyOnly: true } : undefined) : undefined, skillRuntime = !isExt && canUseSkillRuntime(principal, policy) ? await this.deps.env.REGISTRY.getByName("main").skillRuntimeSnapshot(scope) : undefined;
      const sharedCapExtras = {
        ...(freshMcp && (freshMcp.tools.length || freshMcp.resourceAllow?.length) ? { mcp: freshMcp } : {}),
        ...(skillRuntime?.grants.length ? { skillRuntime } : {}),
      };
      if (sandbox === "isolated") {
        const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
        const opId = "sub-" + sha256Hex(`${scope}:${sandboxSeed ?? crypto.randomUUID()}`).slice(0, 48);
        const trimmedLabel = sandboxLabel?.trim();
        const label = trimmedLabel ? trimmedLabel.slice(0, 80) : undefined;
        const expectedId = "sbx:" + sha256Hex(scope + ":create:" + opId);
        const existed = await resources.get(scope, expectedId);
        const resource = await resources.create(scope, opId, { ...(label ? { label } : {}), ...(sandboxStorage ? { storage: sandboxStorage } : {}) });
        if (resource.storage === "layerfs") {
          try {
            await this.deps.env.SANDBOX.getByName(resource.name).setStorageMode("layerfs");
          } catch (error) {
            if (!existed) {
              await this.deps.env.SANDBOX.getByName(resource.name).purge().catch(() => {});
              await resources.delete(scope, resource.id).catch(() => {});
            }
            throw error;
          }
        }
        const storageKind = resource.storage ?? "scratch";
        const mountPath = workspaceRootFor(storageKind);
        capabilities = { coding, sandboxId: resource.id, sandboxExplicit: true, sandboxMode: "isolated", placement: "isolated", mountPath, ...sharedCapExtras };
        workspaceInit = {
          parentSandboxId: resource.id,
          mode: "isolated",
          placement: "isolated",
          storageKind,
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
        if (parentResource.storage !== "layerfs") throw new Error("layerfs_required");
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
        const baselineCommit = commit ?? baseline.headCommit ?? undefined;
        const baselineDirtyParent = !commit && baseline.dirty;
        const mountKey = placement === "shared" ? `sub:${childId}` : undefined;
        const forkRes = await parentSbx.forkChildBranch({
          ...(mountKey ? { mountKey } : {}),
          project: baseline.project,
          branch: childBranch,
          forkFrom: baseline.branch,
          ...(baselineCommit ? { baselineCommit } : {}),
          readOnly,
          registerSubMount: placement === "shared",
        });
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
            parentSandboxId: parentResource.id,
            mode: sandbox,
            placement: "shared",
            storageKind: "layerfs",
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
          const expectedId = "sbx:" + sha256Hex(scope + ":create:" + opId);
          const existed = await resources.get(scope, expectedId);
          let childResource;
          try {
            childResource = await resources.create(scope, opId, {
              ...(label ? { label } : {}),
              storage: "layerfs",
              parentSandboxId: parentResource.id,
              branch: childBranch,
              readOnly,
            });
            await this.deps.env.SANDBOX.getByName(childResource.name).configureLayerfsBinding({
              storeKey: forkRes.storeKey,
              project: forkRes.project,
              branch: childBranch,
              ...(forkRes.branchId ? { branchId: forkRes.branchId } : {}),
              ...(baselineCommit ? { baselineCommit } : {}),
              readOnly,
              role: readOnly ? "ro" : "branch_rw",
              parentSandboxId: parentResource.id,
              ...(forkRes.stackId ? { stackId: forkRes.stackId } : {}),
            });
          } catch (error) {
            if (!existed) {
              if (childResource) {
                await this.deps.env.SANDBOX.getByName(childResource.name).purge().catch(() => {});
                await resources.delete(scope, childResource.id).catch(() => {});
              }
              await parentSbx.removeBranch({ branch: childBranch, project: forkRes.project }).catch(() => {});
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
            parentSandboxId: parentResource.id,
            mode: sandbox,
            placement: "isolated",
            storageKind: "layerfs",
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
          mountPath: (inheritCallerMount && sourceAccess.capabilities.mountPath) || workspaceRootFor(resource.storage ?? "scratch"),
          ...(inheritCallerMount && sourceAccess.capabilities.baselineCommit ? { baselineCommit: sourceAccess.capabilities.baselineCommit } : {}),
          ...(inheritCallerMount && sourceAccess.capabilities.readOnly ? { readOnly: true } : {}),
          ...sharedCapExtras,
        };
      } else {
        capabilities = { coding, ...sharedCapExtras };
      }
    }
    return {
      identity: { turn: !principal.delegated && (principal.domain === "owner" || principal.domain === "external") ? "message" : "subagent", as: { userId: principal.actor, nickname: input?.nickname ?? "", owner: principal.owner, ...(principal.admin ? { admin: true as const } : {}) } },
      origin: { ...(principal.sourceInputId ? { sourceInputId: principal.sourceInputId } : {}), domain: principal.domain, ...(principal.inboundMail ? { inboundMail: true as const } : {}), capabilities, generation: principal.generation, target: targetOf(input!), selfId: input!.self_id, scopeName: input!.scope_name, ...(principal.replyChannel === "web" ? { replyChannel: "web" as const } : {}) },
      ...(workspaceInit ? { workspaceInit } : {}),
    };
  }
  async cleanupWorkspaceOnFailedSpawn(_id: string, capabilities: SubagentCapabilities, workspaceInit?: SubagentWorkspaceInit): Promise<void> {
    await this.deps.initialize();
    const ns = await this.deps.namespace();
    const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const project = workspaceInit?.project ?? capabilities.project ?? "workspace";
    const branch = workspaceInit?.branch ?? capabilities.branch;
    const parentSandboxId = workspaceInit?.parentSandboxId ?? capabilities.sandboxId;
    if (capabilities.sandboxMode === "branch" || capabilities.sandboxMode === "snapshot") {
      if (capabilities.placement === "shared" && parentSandboxId) {
        const parent = await resources.get(ns, parentSandboxId).catch(() => null);
        if (parent) {
          await this.deps.env.SANDBOX.getByName(parent.name).reclaimChildMount({
            ...(capabilities.mountKey ? { mountKey: capabilities.mountKey } : {}),
            ...(branch ? { branch } : {}),
            project,
            discard: true,
          }).catch(() => {});
        }
        return;
      }
      if (capabilities.sandboxId) {
        const child = await resources.get(ns, capabilities.sandboxId).catch(() => null);
        if (child) {
          await this.deps.env.SANDBOX.getByName(child.name).purge().catch(() => {});
          await resources.delete(ns, child.id).catch(() => {});
        }
      }
      if (parentSandboxId && branch) {
        const parent = await resources.get(ns, parentSandboxId).catch(() => null);
        if (parent) {
          await this.deps.env.SANDBOX.getByName(parent.name).removeBranch({ branch, project }).catch(() => {});
        }
      }
      return;
    }
    if (capabilities.sandboxId) {
      const resource = await resources.get(ns, capabilities.sandboxId).catch(() => null);
      if (resource) {
        await this.deps.env.SANDBOX.getByName(resource.name).purge().catch(() => {});
        await resources.delete(ns, resource.id).catch(() => {});
      }
    }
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
      return { text: `diff 失败（${error instanceof Error ? error.message : "layerfs_error"}）。`, error: true };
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
        lines.push(`- [${e.change ?? e.kind ?? "changed"}] ${e.path}`);
      }
      if (diff.items.length > 30) lines.push(`- ... 其余 ${diff.items.length - 30} 项已省略`);
    }
    return { text: lines.join("\n") };
  }
  async mergeSubagentWorkspace(id: string, opts: { targetBranch?: string; expectedTargetCommit?: string; message?: string }): Promise<SubagentReply> {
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
    if (row.status === "running") return { text: `子 agent ${id} 仍在运行中，请等待完成或先 cancel 后再合并。`, error: true };
    if (await this.deps.subagents.hasSiblingWorkspaceReference(id, { branch: ws.branch, runningOnly: true })) {
      return { text: `分支 ${ws.branch} 仍有运行中的子任务或孙任务共享读写引用，请等待相关子任务完成或先 cancel 后再合并。`, error: true };
    }
    if (ws.reclaimStatus === "reclaimed") return { text: `子 agent ${id} 工作区已回收，无法合并。`, error: true };
    if (ws.reclaimStatus === "blocked_unknown") {
      return { text: `禁止自动合并：子 agent ${id} 存在未确认结果的在途/未知操作（blocked_unknown），请先 diff 核实分支状态后再决定。`, error: true };
    }
    const intoBranch = opts.targetBranch ?? ws.parentBranch ?? "work";
    if (!isValidLayerfsBranchName(intoBranch) || intoBranch === "main") {
      return { text: `目标父分支「${intoBranch}」非法，无法 merge。`, error: true };
    }
    if (opts.expectedTargetCommit !== undefined && !isValidLayerfsCommitRef(opts.expectedTargetCommit)) {
      return { text: "expectedTargetCommit 格式非法，须为 8–66 位无前缀小写十六进制提交或层 ID。", error: true };
    }
    if (ws.mergeStatus === "merged" || ws.mergeStatus === "fast_forward") {
      return { text: `分支 ${ws.branch} 已合并到 ${intoBranch}${ws.mergeCommit ? `（提交 ${ws.mergeCommit}）` : ""}（幂等跳过）。` };
    }
    const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resources.get(ns, ws.parentSandboxId);
    if (!parentResource) return { text: `找不到父工作区 ${ws.parentSandboxId}，无法执行合并。`, error: true };
    const parentSbx = this.deps.env.SANDBOX.getByName(parentResource.name);
    let res;
    try {
      res = await parentSbx.mergeBranch({
        fromBranch: ws.branch,
        intoBranch,
        project: ws.project,
        ...(opts.expectedTargetCommit ? { expectedHead: opts.expectedTargetCommit } : {}),
        message: opts.message ?? `merge ${ws.branch} into ${intoBranch}`,
        remountParent: true,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "layerfs_error";
      return { text: `合并失败（${msg}）；请检查分支与 expectedTargetCommit 后重试。`, error: true };
    }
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
    const now = Date.now();
    const headStatus = await parentSbx.branchHead({ project: ws.project, branch: ws.branch }).catch(() => null);
    const savedMergeStatus = res.status === "unchanged" ? "skipped" : res.status;
    await this.deps.subagents.updateWorkspace(id, {
      mergeStatus: savedMergeStatus,
      mergeCommit: res.commit ?? null,
      mergedAt: now,
      ...(headStatus?.headCommit !== undefined ? { headCommit: headStatus.headCommit } : {}),
    });
    await this.deps.audit("subagent_merge", { id, from: ws.branch, into: intoBranch, status: res.status, ...(res.commit ? { commit: res.commit } : {}) });
    notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["subagents", "chat"], thread: ns, actor: id });
    if (res.status === "unchanged") {
      return { text: `分支 ${ws.branch} 相对于 ${intoBranch} 无新增提交（unchanged），已标记为无需合并。` };
    }
    return { text: `已通过 ${res.status} 将分支 ${ws.branch} 合并到 ${intoBranch}${res.commit ? `（提交 ${res.commit}）` : ""}，并已刷新父工作区 /workspace。` };
  }
  async reclaimSubagentWorkspace(id: string, opts: { force?: boolean } = {}): Promise<SubagentReply> {
    await this.deps.initialize();
    const ns = await this.deps.namespace();
    const [row, ws] = await Promise.all([
      this.deps.database.get<{ status: ParentSubagentStatus }>("SELECT status FROM subagents WHERE id=?", id),
      this.deps.subagents.workspaceOf(id),
    ]);
    if (!row) return { text: `本会话没有子 agent ${id}`, error: true };
    if (row.status === "running") {
      return { text: `子 agent ${id} 仍在运行中，请先 cancel 再回收工作区。`, error: true };
    }
    if (!ws) {
      return { text: `子 agent ${id} 未使用独立分支、快照或隔离工作区，无需单独回收。` };
    }
    if (ws.reclaimStatus === "reclaimed") {
      return { text: `子 agent ${id} 工作区已回收（幂等跳过）。` };
    }
    if (ws.reclaimStatus === "blocked_unknown" && !opts.force) {
      return { text: `无法回收：子 agent ${id} 存在未确认结果的在途/未知操作（blocked_unknown），可能仍有未落盘或未合并状态；请先确认状态或传 force=true 强制回收。`, error: true };
    }
    const pinnedRef = await this.deps.subagents.hasSiblingWorkspaceReference(id, { branch: ws.branch, sandboxId: ws.sandboxId });
    if ((ws.reclaimStatus === "blocked_pinned" || pinnedRef) && !opts.force) {
      if (ws.reclaimStatus !== "blocked_pinned") {
        await this.deps.subagents.updateWorkspace(id, { reclaimStatus: "blocked_pinned" });
        notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["subagents"], thread: ns, actor: id });
      }
      return { text: `无法回收：分支或快照 ${ws.branch ?? ws.sandboxId ?? id} 仍被其他活跃子任务引用（blocked_pinned）；请等待相关子任务完成后重试，或传 force=true 强制回收。`, error: true };
    }
    const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resources.get(ns, ws.parentSandboxId).catch(() => null);
    if (ws.mode === "branch" && ws.mergeStatus !== "merged" && ws.mergeStatus !== "fast_forward" && ws.mergeStatus !== "skipped") {
      let emptyUnchanged = false;
      let diffCount: number | undefined;
      if (parentResource && ws.branch) {
        const parentSbx = this.deps.env.SANDBOX.getByName(parentResource.name);
        const [diff, status] = await Promise.all([
          parentSbx.diffBranch({ project: ws.project, ref: ws.branch, ...(ws.baselineCommit ? { from: ws.baselineCommit } : {}), limit: 1 }).catch(() => null),
          parentSbx.branchHead({ project: ws.project, branch: ws.branch, ...(ws.placement === "shared" && ws.mountKey ? { mountKey: ws.mountKey } : {}) }).catch(() => null),
        ]);
        if (diff) diffCount = diff.items.length;
        const headMatchesBaseline = !ws.baselineCommit
          ? !status?.headCommit || status.headCommit === status.baseLayer
          : status?.headCommit === ws.baselineCommit || (!status?.headCommit && status?.baseLayer === ws.baselineCommit);
        if (diff && diff.items.length === 0 && status && !status.dirty && headMatchesBaseline) {
          emptyUnchanged = true;
        }
      }
      if (emptyUnchanged) {
        await this.deps.subagents.updateWorkspace(id, { mergeStatus: "skipped" });
      } else if (!opts.force) {
        return {
          text: `分支 ${ws.branch ?? id} 尚有未合并状态（mergeStatus=${ws.mergeStatus}${diffCount !== undefined ? `，${diffCount} 项变更` : ""}）；请先 subagent(action="merge") 合并，或传 force=true 丢弃未合并变更后回收。`,
          error: true,
        };
      }
    }
    if (ws.mode === "branch" || ws.mode === "snapshot") {
      if (ws.placement === "shared") {
        if (parentResource) {
          await this.deps.env.SANDBOX.getByName(parentResource.name).reclaimChildMount({
            ...(ws.mountKey ? { mountKey: ws.mountKey } : {}),
            ...(ws.branch ? { branch: ws.branch } : {}),
            project: ws.project,
            discard: true,
          });
        }
      } else {
        if (ws.sandboxId) {
          const childRes = await resources.get(ns, ws.sandboxId).catch(() => null);
          if (childRes) {
            await this.deps.env.SANDBOX.getByName(childRes.name).purge();
            await resources.delete(ns, childRes.id);
          }
        }
        if (parentResource && ws.branch) {
          await this.deps.env.SANDBOX.getByName(parentResource.name).removeBranch({ branch: ws.branch, project: ws.project });
        }
      }
    } else if (ws.mode === "isolated" && ws.sandboxId) {
      const runningSibling = (await this.deps.subagents.list()).some(s => s.id !== id && s.status === "running" && s.sandboxId === ws.sandboxId);
      if (runningSibling && !opts.force) {
        return { text: `隔离工作区 ${ws.sandboxId} 仍有其他运行中子 agent 引用，禁止回收。`, error: true };
      }
      const childRes = await resources.get(ns, ws.sandboxId).catch(() => null);
      if (childRes) {
        await this.deps.env.SANDBOX.getByName(childRes.name).purge();
        await resources.delete(ns, childRes.id);
      }
    }
    await this.deps.subagents.updateWorkspace(id, { reclaimStatus: "reclaimed" });
    await this.deps.audit("subagent_reclaim", { id, mode: ws.mode, placement: ws.placement, ...(ws.branch ? { branch: ws.branch } : {}), ...(opts.force ? { force: true } : {}) });
    notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["subagents", "chat"], thread: ns, actor: id });
    return { text: `已回收子 agent ${id} 工作区${ws.branch ? `（分支 ${ws.branch}）` : ""}。` };
  }
  async subagentReport(report: SubagentReport): Promise<"accepted" | "duplicate" | "ignored"> { return await this.verifiedChild(report.subagentId, true) ? this.deps.subagents.report(report) : "ignored"; }
  async agentChildAllowed(id: string): Promise<boolean> { return Boolean(await this.verifiedChild(id, true)); }
  async agentChildWake(id: string) { if (!await this.agentChildAllowed(id)) throw new Error("agent_session_revoked"); await this.deps.subagents.refresh(id); }
  async agentGeneration() { await this.deps.initialize(); return this.deps.sessionGeneration(); }
  async narrowAgentRecipient(args: AgentSend, input?: InboundRow, caller?: SubagentIdentity) {
    const child = childAddress(args.to); if (child?.parent !== await this.deps.namespace()) return;
    let identity: SubagentIdentity | undefined = caller;
    if (!identity) {
      const p = await this.deps.resolvePolicyPrincipal(input), policy = await this.deps.loadToolPolicy();
      identity = p && canOrchestrateSubagents(p, policy) ? { turn: !p.delegated && (p.domain === "owner" || p.domain === "external") ? "message" : "subagent", as: { userId: p.actor, nickname: input?.nickname ?? "", owner: p.owner, ...(p.admin ? { admin: true as const } : {}) } } : { turn: "agent" };
    }
    await this.deps.subagents.narrow(child.id, identity);
  }
  async sendAgentMessage(args: AgentSend, seed: string, input?: InboundRow, caller?: SubagentIdentity): Promise<AgentReceipt> {
    await this.deps.initialize(); const generation = await this.deps.sessionGeneration();
    if (input && (input.revoked || input.session_generation !== generation)) throw new Error("agent_session_revoked");
    if (input && (input.kind === "schedule" || input.kind === "event")) throw new Error("agent_turn_denied");
    if (args.childModel && (caller?.turn !== "message" || !caller.as?.owner || childAddress(args.to)?.parent !== await this.deps.namespace())) throw new Error("agent_model_denied");
    if (args.childSteer && (!caller || args.childModel || childAddress(args.to)?.parent !== await this.deps.namespace())) throw new Error("agent_invalid_message");
    await this.narrowAgentRecipient(args, input, caller);
    const receipt = await sendAgent({
      env: this.deps.env, agentSessionId: await this.deps.namespace(), generation,
      readFile: async path => {
        const coding = input && await this.deps.codingPrincipalForInput(input);
        if (!coding) throw new Error("agent_file_access_denied");
        const sandbox = this.deps.env.SANDBOX.getByName(isExternalIsolated(coding) ? "ext:" + scopeOf(targetOf(input!)) : await this.deps.namespace());
        if (path.startsWith("r2://")) { const n = "r2://" + fileKey(path); return { bytes: await sandbox.readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" }; }
        return sandbox.readBlob(normalizeToolPath(path));
      },
    }, args, seed);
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
      const sandboxTarget = !ownAccess.authority.owner ? "ext:" + scopeOf(ownAccess.origin.target) : ns;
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
