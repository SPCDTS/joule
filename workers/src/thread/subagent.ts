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
import { commitFailureDiagDetail, decodeFileRead, extractCommitFailure, extractWorkspaceSetupFailure, formatSandboxFailure, isLoggableSandboxFailure, normalizeToolPath, sandboxFailure, workspaceSetupDiagDetail, type ReadResult, type SandboxFailure, type WorkspaceCancelSummary } from "../sandbox/client";
import { layerfsConfigured } from "../sandbox/layerfs-gateway";
import { fileKey } from "../sandbox/object-files";
import type { WorkspaceOperation, WorkspaceRunResult } from "../sandbox/workspace";
import { classifyError, logDiag } from "../shared/diagnostics";
import { sha256Hex } from "../shared/hash";
import { executeResolvedSkillBash, jsonToolResult, skillBashAuditOutcome, skillBashToolResult, skillRuntimeErrorCode } from "../skill-runtime/tools";
import type { SkillCatalog } from "../skills";
import { confirmedIdentity, subagentName, summarizeSubagentCancellation, type ParentSubagentStatus, type SubagentCancellation, type SubagentIdentity, type SubagentReport } from "../subagent/model";
import type { ParentSubagents, SubagentCaller, SubagentCallerSelection, SubagentOrigin } from "../subagent/parent";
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
    return this.deps.env.SANDBOX.getByName(sandboxName).cancelOperations({ operationPrefix: "sub:" + id + ":", ...(confirmTimeoutMs !== undefined ? { confirmTimeoutMs } : {}) });
  }
  validateSubagentAccess(id: string): ReturnType<SubagentCapabilityHost["validateSubagentAccess"]> { return this.subagentAccess(id); }
  async subagentAccess(id: string, completed = false) {
    const v = await this.verifiedChild(id, completed); if (!v) return;
    const policy = await this.deps.loadToolPolicy();
    if (!completed && !isCapabilityEnabled(policy, v.domain, "subagent")) return;
    const { access, as, scope, replyChannel, domain } = v, { sandboxId, sandboxExplicit, coding, mcp, skillRuntime } = access.origin.capabilities ?? {};
    const isExternal = domain === "external" || !as.owner;
    const sandboxName = isExternal ? "ext:" + scopeOf(access.origin.target) : undefined;
    const sandbox = !isExternal && sandboxId !== undefined ? await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, sandboxId) : null;
    const scopeCoding = canUseCoding({ scope, owner: as.owner, domain, ...(access.origin.inboundMail ? { inboundMail: true as const } : {}) }, policy);
    const mcpAllowed = !isExternal && !!mcp && (domain === "owner" || isCapabilityEnabled(policy, "autonomous", "mcp_tools"));
    const skillAllowed = !isExternal && !!skillRuntime && canUseSkillRuntime({ scope, owner: as.owner, domain, delegated: true, generation: access.origin.generation!, replyChannel, actor: as.userId }, policy);
    return {
      sourceInputId: access.origin.sourceInputId!, ...(sandbox ? { sandbox } : {}), ...(sandboxName ? { sandboxName } : {}), origin: access.origin, identity: access.identity,
      authority: { kind: "subagent" as const, scope, actor: as.userId, owner: as.owner, generation: access.origin.generation!, replyChannel, subagentId: id },
      capabilities: { ...(!isExternal && sandboxId !== undefined ? { sandboxId, ...(sandboxExplicit ? { sandboxExplicit: true } : {}) } : {}), ...(mcpAllowed ? { mcp } : {}), ...(skillAllowed ? { skillRuntime } : {}), coding: !!coding && scopeCoding && (isExternal || sandboxId === undefined || !!sandbox) },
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
    try { result = await sandbox.run({ operationId: "sub:" + id + ":" + operation.operationId, operation: op, turnId: `sub:${id}` }) as unknown as WorkspaceRunResult; }
    catch (e) {
      const code = sandboxFailure(e);
      logFailure(`subagent_${operation.kind}`, code, e);
      return errOut(formatSandboxFailure(code, e));
    }
    if (result.status !== "committed") {
      if (result.status === "aborted") {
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
    if ((await this.subagentAccess(id))?.capabilities.coding) {
      const s = await this.subagentWorkspaceFiles(id);
      if (path.startsWith("r2://")) { const n = "r2://" + fileKey(path); return { bytes: await s.readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" }; }
      return s.readBlob(normalizeToolPath(path));
    }
    const n = "r2://" + fileKey(path);
    if (!await this.deps.env.SUBAGENT.getByName(subagentName(await this.deps.namespace(), id)).agentFileAllowed(n)) throw new Error("delegation_denied");
    return { bytes: await (await this.subagentAttachmentWorkspace(id)).readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" };
  }
  async subagentWriteFile(id: string, path: string, content: string | Uint8Array, operationId?: string) {
    const scopedOpId = `sub:${id}:${operationId ?? crypto.randomUUID()}`;
    return { bytes: (await (await this.subagentWorkspaceFiles(id)).writeFile(normalizeToolPath(path), content, scopedOpId)).bytes };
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
  async subagentCaller(input: InboundRow | undefined, { spawn = false, sandboxId, sandbox, sandboxStorage, sandboxSeed, sandboxLabel, mcpTools }: SubagentCallerSelection): Promise<SubagentCaller | undefined> {
    const policy = await this.deps.loadToolPolicy(true);
    const principal = await this.deps.resolvePolicyPrincipal(input); if (!principal || !canOrchestrateSubagents(principal, policy)) return;
    if (sandboxId && sandbox === "isolated") throw new Error("invalid_request");
    if (sandboxStorage && sandbox !== "isolated") throw new Error("invalid_request");
    const sourceAccess = principal.sourceChildId ? await this.subagentAccess(principal.sourceChildId, true) : undefined;
    const isExt = isExternalIsolated(principal);
    let capabilities: SubagentCaller["origin"]["capabilities"] = { coding: false };
    if (spawn) {
      const authority = isExt ? undefined : await this.deps.mcpAuthority(input), mcp = isExt ? undefined : await this.deps.openMcp(), codingPrincipal = await this.deps.codingPrincipalForInput(input), coding = !!codingPrincipal, scope = principal.scope;
      let resource;
      const sandboxExplicit = Boolean(sandbox === "isolated" || sandboxId || sourceAccess?.capabilities.sandboxExplicit);
      if (sandbox === "isolated") {
        if (!coding || isExt || principal.domain !== "owner" || !principal.owner || !isCapabilityEnabled(policy, "owner", "sandbox_manage")) {
          throw new Error("permission_denied");
        }
        if (sandboxStorage === "layerfs" && !layerfsConfigured(this.deps.env)) throw new Error("layerfs_unconfigured");
      } else if (!coding || isExt) {
        if (sandboxId || sandboxStorage) throw new Error("permission_denied");
      }
      const freshMcp = authority && mcp ? await mcp.captureCapabilities(authority, mcpTools, principal.domain === "autonomous" ? { readOnlyOnly: true } : undefined) : undefined, skillRuntime = !isExt && canUseSkillRuntime(principal, policy) ? await this.deps.env.REGISTRY.getByName("main").skillRuntimeSnapshot(scope) : undefined;
      if (sandbox === "isolated") {
        const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
        const opId = "sub-" + sha256Hex(`${scope}:${sandboxSeed ?? crypto.randomUUID()}`).slice(0, 48);
        const trimmedLabel = sandboxLabel?.trim();
        const label = trimmedLabel ? trimmedLabel.slice(0, 80) : undefined;
        const expectedId = "sbx:" + sha256Hex(scope + ":create:" + opId);
        const existed = await resources.get(scope, expectedId);
        resource = await resources.create(scope, opId, { ...(label ? { label } : {}), ...(sandboxStorage ? { storage: sandboxStorage } : {}) });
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
      } else if (coding && !isExt) {
        const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
        resource = await resources.get(scope, sandboxId ?? sourceAccess?.capabilities.sandboxId ?? (await resources.list(scope)).assignedSandboxId);
        if (!resource) throw new Error("sandbox_not_assigned");
      }
      capabilities = { coding, ...(!isExt && resource ? { sandboxId: resource.id, ...(sandboxExplicit ? { sandboxExplicit: true } : {}) } : {}), ...(freshMcp && (freshMcp.tools.length || freshMcp.resourceAllow?.length) ? { mcp: freshMcp } : {}), ...(skillRuntime?.grants.length ? { skillRuntime } : {}) };
    }
    return {
      identity: { turn: !principal.delegated && (principal.domain === "owner" || principal.domain === "external") ? "message" : "subagent", as: { userId: principal.actor, nickname: input?.nickname ?? "", owner: principal.owner, ...(principal.admin ? { admin: true as const } : {}) } },
      origin: { ...(principal.sourceInputId ? { sourceInputId: principal.sourceInputId } : {}), domain: principal.domain, ...(principal.inboundMail ? { inboundMail: true as const } : {}), capabilities, generation: principal.generation, target: targetOf(input!), selfId: input!.self_id, scopeName: input!.scope_name, ...(principal.replyChannel === "web" ? { replyChannel: "web" as const } : {}) },
    };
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
