import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { Static } from "typebox";
import { canOrchestrateSubagents, canUseCoding, canUseSkillRuntime, type PolicyPrincipal } from "../auth/policy";
import { childAddress, fingerprint, importFiles, incomingText, sendAgent, verifyMessage, type AgentMessage, type AgentReceipt, type AgentSend } from "../communication/service";
import { recall, type RecallOptions } from "../context";
import type { Env } from "../env";
import type { McpAuthority, McpToolSelection } from "../mcp/policy";
import type { ThreadMcp } from "../mcp";
import type { SubagentCapabilityHost, SubagentCodingOperation } from "../mcp/delegated";
import type { memoryParameters } from "../memory/types";
import { MemoryStore } from "../memory/store";
import { searchMemory } from "../memory/tools";
import { ownerIds } from "../policy";
import { decodeFileRead, isUnexpectedSandboxFailure, sandboxFailure, sandboxPath, SCRATCH_ROOT, type ReadResult, type SandboxFailure } from "../sandbox/client";
import { fileKey } from "../sandbox/object-files";
import type { WorkspaceOperation, WorkspaceRunResult } from "../sandbox/workspace";
import { classifyError, logDiag } from "../shared/diagnostics";
import { executeResolvedSkillBash, jsonToolResult, skillRuntimeErrorCode } from "../skill-runtime/tools";
import type { SkillCatalog } from "../skills";
import { subagentName, type ParentSubagentStatus, type SubagentIdentity, type SubagentReport } from "../subagent/model";
import type { ParentSubagents, SubagentCaller } from "../subagent/parent";
import { isWebAdmin, targetOf, type InboundRow } from "./model";

export interface ThreadSubagentDeps {
  env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; subagents: ParentSubagents; skills: SkillCatalog;
  initialize(): Promise<void>; namespace(): Promise<string>; sessionGeneration(): Promise<number>; serial<T>(work: () => Promise<T>): Promise<T>; armPump(afterIdle?: boolean): Promise<void>; openMcp(): Promise<ThreadMcp>; audit(kind: string, detail: object): Promise<unknown>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>; codingAccess(principal: Parameters<typeof canUseCoding>[0]): Promise<true | string | undefined>;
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
    if (as.owner !== (as.admin ? scope === "owner" : ownerIds(this.deps.env).includes(as.userId))) return;
    const source = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", access.origin.sourceInputId);
    if (!source || source.revoked || source.session_generation !== generation || source.user_id !== as.userId || source.reply_channel !== replyChannel) return;
    return { access, as, generation, scope, replyChannel, source };
  }
  async subagentContext(id: string, options: RecallOptions): Promise<string> { const v = await this.verifiedChild(id); if (!v) throw new Error("subagent_unknown"); return recall(this.deps.database, v.access.scope, options); }
  async subagentMemory(id: string, args: Static<typeof memoryParameters.mem_search>): Promise<{ text: string; error?: true }> {
    const v = await this.verifiedChild(id);
    if (!v || !v.scope || v.scope === "owner" && !v.as.owner) return { text: "本轮身份未确证，不能访问记忆；本轮请勿重试。", error: true };
    try { return { text: await searchMemory(new MemoryStore(this.deps.database, v.scope), args) }; } catch (e) { return { text: e instanceof Error ? e.message : "记忆操作失败", error: true }; }
  }
  async cancelSubagent(id: string): Promise<ParentSubagentStatus | undefined> { await this.deps.initialize(); return this.deps.subagents.cancel(id); }
  validateSubagentAccess(id: string): ReturnType<SubagentCapabilityHost["validateSubagentAccess"]> { return this.subagentAccess(id); }
  async subagentAccess(id: string, completed = false) {
    const v = await this.verifiedChild(id, completed); if (!v) return;
    const { access, as, scope, replyChannel, source } = v, { sandboxId, coding, mcp, skillRuntime } = access.origin.capabilities ?? {};
    const sandbox = sandboxId === undefined ? null : await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, sandboxId);
    const accessGrant = coding && await this.deps.codingAccess({ scope, actor: as.userId, owner: as.owner, replyChannel, domain: "mission_subagent" });
    const pinnedEpoch = source.workspace_epoch ?? access.origin.workspaceEpoch, scopeCoding = accessGrant === true || typeof accessGrant === "string" && pinnedEpoch === accessGrant;
    return {
      sourceInputId: access.origin.sourceInputId!, ...(pinnedEpoch ? { workspaceEpoch: pinnedEpoch } : {}), ...(sandbox ? { sandbox } : {}), origin: access.origin, identity: access.identity,
      authority: { kind: "subagent" as const, scope, actor: as.userId, owner: as.owner, generation: access.origin.generation!, replyChannel, subagentId: id },
      capabilities: { ...(sandboxId === undefined ? {} : { sandboxId }), ...(mcp ? { mcp } : {}), ...(skillRuntime ? { skillRuntime } : {}), coding: !!coding && scopeCoding && (sandboxId === undefined || !!sandbox) },
    };
  }
  async subagentMcp(id: string, call: { name: string; args: unknown; operationId: string }): ReturnType<SubagentCapabilityHost["subagentMcp"]> {
    const access = await this.validateSubagentAccess(id), mcp = await this.deps.openMcp();
    return access?.capabilities.mcp ? mcp.invoke({ ...call, operationId: "sub:" + id + ":" + call.operationId, snapshot: access.capabilities.mcp }, async () => (await this.validateSubagentAccess(id))?.authority) : errOut("delegation_denied");
  }
  async subagentSkill(id: string, input: { name: string; path?: string }): ReturnType<SubagentCapabilityHost["subagentSkill"]> { return await this.validateSubagentAccess(id) ? { output: [{ type: "text", text: await this.deps.skills.read(input.name, input.path) }] } : errOut("delegation_denied"); }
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
      code = res.code; outcome = "ok"; return jsonToolResult(res);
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
    const logFailure = (tool: string, code: SandboxFailure, error?: unknown, extra?: Record<string, string | number | boolean | null>) => {
      if (!isUnexpectedSandboxFailure(code)) return;
      logDiag(this.deps.env, this.deps.ctx, {
        subsystem: "sandbox", thread: access.authority.scope, actor: id, event: "sandbox_tool_failed",
        code: (error !== undefined ? classifyError(error).code : undefined) ?? code,
        ...(error !== undefined ? { error } : {}),
        detail: { tool, sandboxCode: code, ...(access.capabilities.sandboxId ? { sandboxId: access.capabilities.sandboxId } : {}), ...(extra ?? {}) },
      });
    };
    const sandbox = this.deps.env.SANDBOX.getByName(access.sandbox?.name ?? subagentName(await this.deps.namespace(), id));
    if (operation.kind === "read" && operation.path.startsWith("r2://")) {
      try { return this.committedReadResult(decodeFileRead(await sandbox.readObject("r2://" + fileKey(operation.path)), operation)); }
      catch (e) { const code = sandboxFailure(e); logFailure("subagent_read", code, e); return errOut(code); }
    }
    let op: WorkspaceOperation;
    try { op = operation.kind === "write" ? { kind: "write", path: sandboxPath(operation.path), text: operation.content } : operation.kind === "exec" ? { kind: "exec", command: operation.command, cwd: sandboxPath(operation.cwd ?? SCRATCH_ROOT), timeoutMs: operation.timeoutMs } : { ...operation, path: sandboxPath(operation.path) }; }
    catch (e) { return errOut(sandboxFailure(e)); }
    let result: WorkspaceRunResult;
    try { result = await sandbox.run({ operationId: "sub:" + id + ":" + operation.operationId, operation: op }) as unknown as WorkspaceRunResult; }
    catch (e) { logFailure(`subagent_${operation.kind}`, sandboxFailure(e), e); throw e; }
    if (result.status !== "committed") {
      const code: SandboxFailure = result.status === "failed" ? sandboxFailure(new Error(result.error)) : "operation_unknown";
      logFailure(`subagent_${operation.kind}`, code, undefined, { status: result.status });
    }
    if (result.status === "committed" && "kind" in result.result && result.result.kind === "image") { const image = { type: "image" as const, data: result.result.data, mimeType: result.result.mimeType }; return { output: [image], structuredOutput: { kind: "image", image } }; }
    const value = JSON.stringify(result);
    return { ...(result.status === "committed" ? {} : { isError: true }), output: [{ type: "text", text: value }], ...(operation.kind === "read" && result.status === "committed" ? { structuredOutput: { kind: "text", text: value } } : {}) };
  }
  private async subagentWorkspaceFiles(id: string, completed = false) { const a = await this.subagentAccess(id, completed); if (!a?.capabilities.coding) throw new Error("delegation_denied"); return this.deps.env.SANDBOX.getByName(a.sandbox?.name ?? subagentName(await this.deps.namespace(), id)); }
  private async subagentAttachmentWorkspace(id: string) {
    const v = await this.verifiedChild(id, true); if (!v) throw new Error("delegation_denied");
    const resourceId = v.access.origin.capabilities?.sandboxId, resource = resourceId ? await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(v.scope, resourceId) : undefined;
    if (resourceId && !resource) throw new Error("delegation_denied"); return this.deps.env.SANDBOX.getByName(resource?.name ?? subagentName(v.scope, id));
  }
  async subagentImportFile(id: string, path: string, bytes: Uint8Array) { const n = "r2://" + fileKey(path); if (!/^r2:\/\/agent-files\/[0-9a-f]{64}\/[0-9]+-/.test(n)) throw new Error("agent_file_access_denied"); await (await this.subagentAttachmentWorkspace(id)).writeObject(n, bytes); }
  async subagentReadBlob(id: string, path: string) {
    if ((await this.subagentAccess(id))?.capabilities.coding) {
      const s = await this.subagentWorkspaceFiles(id);
      if (path.startsWith("r2://")) { const n = "r2://" + fileKey(path); return { bytes: await s.readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" }; }
      return s.readBlob(sandboxPath(path));
    }
    const n = "r2://" + fileKey(path);
    if (!await this.deps.env.SUBAGENT.getByName(subagentName(await this.deps.namespace(), id)).agentFileAllowed(n)) throw new Error("delegation_denied");
    return { bytes: await (await this.subagentAttachmentWorkspace(id)).readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" };
  }
  async subagentWriteFile(id: string, path: string, content: string | Uint8Array, operationId?: string) { return { bytes: (await (await this.subagentWorkspaceFiles(id)).writeFile(sandboxPath(path), content, operationId)).bytes }; }
  async subagentCreateOutputPrefix(id: string, prefix?: string) { return (await this.subagentWorkspaceFiles(id)).createOutputPrefix(prefix); }
  async subagentReadObject(id: string, key: string) { return (await this.subagentWorkspaceFiles(id)).readObject(key); }
  async subagentWriteObject(id: string, key: string, content: string | Uint8Array) { return { bytes: (await (await this.subagentWorkspaceFiles(id)).writeObject(key, content)).bytes }; }
  async subagentReportSource(input: InboundRow | undefined) {
    if (input?.kind !== "subagent" || input.revoked || !input.turn_id || input.user_id === input.self_id || input.session_generation !== await this.deps.sessionGeneration()) return;
    const sourceId = /^subagent-report:([0-9a-f-]{36}):/.exec(input.message_id)?.[1], sourceAccess = sourceId ? await this.subagentAccess(sourceId, true) : undefined;
    if (!sourceId || !sourceAccess) return;
    const owner = isWebAdmin(input) ? this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName("owner")) : ownerIds(this.deps.env).includes(input.user_id);
    if (sourceAccess.authority.actor === input.user_id && sourceAccess.authority.generation === input.session_generation && sourceAccess.authority.replyChannel === input.reply_channel && sourceAccess.authority.owner === owner) return { sourceId, sourceAccess, owner };
  }
  async subagentCaller(input: InboundRow | undefined, { spawn = false, sandboxId, mcpTools }: { spawn?: boolean; sandboxId?: string; mcpTools?: McpToolSelection }): Promise<SubagentCaller | undefined> {
    const principal = await this.deps.resolvePolicyPrincipal(input); if (!principal || !canOrchestrateSubagents(principal)) return;
    const sourceAccess = principal.sourceChildId ? await this.subagentAccess(principal.sourceChildId, true) : undefined;
    let capabilities: SubagentCaller["origin"]["capabilities"] = { coding: false }, workspaceEpoch = principal.workspaceEpoch;
    if (spawn) {
      const authority = await this.deps.mcpAuthority(input), mcp = await this.deps.openMcp(), codingPrincipal = await this.deps.codingPrincipalForInput(input), coding = !!codingPrincipal, scope = principal.scope;
      workspaceEpoch = codingPrincipal?.workspaceEpoch ?? workspaceEpoch; let resource;
      if (coding) { const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner"); resource = await resources.get(scope, sandboxId ?? sourceAccess?.capabilities.sandboxId ?? (await resources.list(scope)).assignedSandboxId); if (!resource) throw new Error("sandbox_not_assigned"); }
      else if (sandboxId) throw new Error("permission_denied");
      const freshMcp = authority && mcp ? await mcp.captureCapabilities(authority, mcpTools) : undefined, skillRuntime = canUseSkillRuntime(principal) ? await this.deps.env.REGISTRY.getByName("main").skillRuntimeSnapshot(scope) : undefined;
      capabilities = { coding, ...(resource ? { sandboxId: resource.id } : {}), ...(freshMcp && (freshMcp.tools.length || freshMcp.resourceAllow?.length) ? { mcp: freshMcp } : {}), ...(skillRuntime?.grants.length ? { skillRuntime } : {}) };
    }
    return {
      identity: { turn: principal.domain === "direct_human" ? "message" : "subagent", as: { userId: principal.actor, nickname: input?.nickname ?? "", owner: principal.owner, ...(principal.admin ? { admin: true as const } : {}) } },
      origin: { ...(principal.sourceInputId ? { sourceInputId: principal.sourceInputId } : {}), ...(workspaceEpoch ? { workspaceEpoch } : {}), capabilities, generation: principal.generation, target: targetOf(input!), selfId: input!.self_id, scopeName: input!.scope_name, ...(principal.replyChannel === "web" ? { replyChannel: "web" as const } : {}) },
    };
  }
  async subagentReport(report: SubagentReport): Promise<"accepted" | "duplicate" | "ignored"> { return await this.verifiedChild(report.subagentId, true) ? this.deps.subagents.report(report) : "ignored"; }
  async agentAuthority(input: InboundRow | undefined): Promise<InboundRow | undefined> {
    if (input?.kind !== "agent") return input;
    if (input.revoked || !input.agent_authority || input.session_generation !== await this.deps.sessionGeneration()) return;
    return this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=? AND kind='message' AND revoked=0 AND session_generation=?", input.agent_authority, input.session_generation);
  }
  async agentChildAllowed(id: string): Promise<boolean> { return Boolean(await this.verifiedChild(id, true)); }
  async agentChildWake(id: string) { if (!await this.agentChildAllowed(id)) throw new Error("agent_session_revoked"); await this.deps.subagents.refresh(id); }
  async agentGeneration() { await this.deps.initialize(); return this.deps.sessionGeneration(); }
  async agentChildNarrow(id: string) { if (!await this.agentChildAllowed(id)) throw new Error("agent_session_revoked"); await this.deps.subagents.narrow(id, { turn: "agent" }); }
  async narrowAgentRecipient(args: AgentSend, input?: InboundRow, caller?: SubagentIdentity) {
    const child = childAddress(args.to); if (child?.parent !== await this.deps.namespace()) return;
    let identity: SubagentIdentity | undefined = caller;
    if (!identity) { const p = await this.deps.resolvePolicyPrincipal(input); identity = p && canOrchestrateSubagents(p) ? { turn: p.domain === "direct_human" ? "message" : "subagent", as: { userId: p.actor, nickname: input?.nickname ?? "", owner: p.owner, ...(p.admin ? { admin: true as const } : {}) } } : { turn: "agent" }; }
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
        const coding = input && Boolean(await this.deps.codingPrincipalForInput(input));
        if (input?.kind === "agent" && !coding) return this.readAgentBlob(input, path);
        if (!coding) throw new Error("agent_file_access_denied");
        const sandbox = this.deps.env.SANDBOX.getByName(await this.deps.namespace());
        if (path.startsWith("r2://")) { const n = "r2://" + fileKey(path); return { bytes: await sandbox.readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" }; }
        return sandbox.readBlob(sandboxPath(path));
      },
    }, args, seed);
    await this.deps.audit("agent_send", { to: args.to, messageId: receipt.messageId, status: receipt.status, files: receipt.files.length }); return receipt;
  }
  async readAgentBlob(input: InboundRow, path: string) {
    if (input.kind !== "agent" || input.revoked || input.session_generation !== await this.deps.sessionGeneration()) throw new Error("agent_file_access_denied");
    const n = "r2://" + fileKey(path);
    if (!await this.deps.database.get("SELECT 1 FROM inbound,json_each(inbound.agent_files) WHERE inbound.kind='agent' AND inbound.revoked=0 AND inbound.session_generation=? AND json_each.value=? LIMIT 1", input.session_generation, n)) throw new Error("agent_file_access_denied");
    return { bytes: await this.deps.env.SANDBOX.getByName(await this.deps.namespace()).readObject(n), mime: "application/octet-stream", name: n.split("/").at(-1) ?? "file" };
  }
  async agentReceive(message: AgentMessage): Promise<AgentReceipt> {
    await this.deps.initialize(); const ns = await this.deps.namespace();
    if (!ns || !this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName(message.to))) throw new Error("agent_recipient_not_ready");
    await verifyMessage(this.deps.env, ns, message, await this.deps.sessionGeneration());
    if (message.report) {
      const source = /^sub:(.+):([0-9a-f-]{36})$/.exec(message.from);
      if (!source || source[1] !== ns || source[2] !== message.report.subagentId) throw new Error("agent_source_unverified");
      const result = await this.subagentReport(message.report); if (result === "ignored") throw new Error("agent_session_revoked");
      return { messageId: message.id, status: result, files: [] };
    }
    return this.deps.serial(async () => {
      const hash = fingerprint(message), generation = await this.deps.sessionGeneration();
      if (message.targetGeneration !== undefined && message.targetGeneration !== generation) throw new Error("agent_session_revoked");
      const existing = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", message.id);
      if (existing) { if (existing.session_generation !== generation) throw new Error("agent_session_revoked"); if (existing.agent_hash !== hash) throw new Error("agent_message_conflict"); return { messageId: message.id, status: "duplicate" as const, files: JSON.parse(existing.agent_files ?? "[]") as string[] }; }
      const ownChild = childAddress(message.from), isOwnChild = ownChild?.parent === ns, ownAccess = isOwnChild ? await this.subagentAccess(ownChild.id, true) : undefined;
      if (isOwnChild && !ownAccess) throw new Error("agent_session_revoked");
      const authority = ownAccess ? undefined : await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE kind='message' AND revoked=0 AND session_generation=? AND turn_id IS NOT NULL AND user_id<>self_id ORDER BY rowid DESC LIMIT 1", generation);
      if (!ownAccess && !authority) throw new Error("agent_recipient_not_ready");
      const replyChannel: "qq" | "web" = ownAccess ? (ownAccess.origin.replyChannel ?? "qq") : "qq", selfId = ownAccess ? ownAccess.origin.selfId : authority!.self_id;
      const chatKind = ownAccess ? ownAccess.origin.target.kind : authority!.chat_kind, chatId = ownAccess ? (ownAccess.origin.target.kind === "group" ? ownAccess.origin.target.groupId : ownAccess.origin.target.userId) : authority!.chat_id;
      const paths = await importFiles(this.deps.env, message, async (path, bytes) => { await this.deps.env.SANDBOX.getByName(ns).writeObject(path, bytes); });
      await this.deps.database.transaction(async tx => {
        await tx.run("INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,when_busy,agent_from,agent_hash,agent_files,agent_authority,workspace_epoch) VALUES(?,?,'',?,?,?,'queued',?,?,?,?,'agent',?,?,NULL,?,?,?,?,?)",
          message.id, message.id, selfId, incomingText(message, paths), Date.now(), chatKind, chatId, "", ownAccess ? ownAccess.origin.scopeName : authority!.scope_name, replyChannel, generation, message.from, hash, JSON.stringify(paths), ownAccess ? null : authority!.message_id, ownAccess?.workspaceEpoch ?? null);
        await this.deps.armPump();
      });
      if (isOwnChild && ownChild) await this.deps.subagents.recordChildProgress(ownChild.id, Date.now());
      return { messageId: message.id, status: "accepted" as const, files: paths };
    });
  }
}
