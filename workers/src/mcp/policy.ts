import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { mcpApprovalRequired } from "../auth/policy";
import { isQqConversationScope } from "../shared/qq-scope";
import { digest, EnvIdsSchema, isEnvironmentTool, MCP_CONFIG, noEnvironments, type EnvironmentAccess, type McpConfig, type McpLimits, type McpServerConfig } from "./config";
import { boundedJson, mcpFailure, validateTool, type Catalog } from "./schema";

export const McpAuthoritySchema = Type.Object({
  kind: Type.Union([Type.Literal("message"), Type.Literal("schedule"), Type.Literal("event"), Type.Literal("subagent"), Type.Literal("agent")]),
  scope: Type.String(), actor: Type.String(), owner: Type.Boolean(), generation: Type.Integer({ minimum: 0 }),
  replyChannel: Type.Union([Type.Literal("web"), Type.Literal("qq")]), subagentId: Type.Optional(Type.String()), continuationInputId: Type.Optional(Type.String()),
});
export type McpAuthority = Static<typeof McpAuthoritySchema>;
export type McpCapabilitySnapshot = {
  grantRevisions?: Record<string, string>; cua?: { revision: string; spaces: string[]; grants?: Record<string, string>; native?: 1; caps?: Record<string, Record<string, string>> };
  scope: string; actor: string; generation: number; replyChannel: "web" | "qq"; catalogJson: string; tools: string[];
  resourceAllow?: { server: string; prefixes: string[] }[]; environments?: { server: string; access: EnvironmentAccess }[];
};
export type McpReviewOrigin = McpAuthority | { authority: McpAuthority; snapshot: McpCapabilitySnapshot };
export const McpToolSelectionSchema = Type.Array(Type.Object({ server: Type.String({ minLength: 1, maxLength: 64 }), tools: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { minItems: 1, maxItems: 200, uniqueItems: true }) }, { additionalProperties: false }), { maxItems: 100 });
export type McpToolSelection = Static<typeof McpToolSelectionSchema>;
export const mcpCallerScope = (a: McpAuthority, thread: string): string => digest(["cs-agent/caller:v1", thread, a.scope, a.actor, a.generation, a.replyChannel, a.subagentId ?? null]);
export const sameMcpOrigin = (a: McpAuthority, s: Pick<McpCapabilitySnapshot, "scope" | "actor" | "generation" | "replyChannel">): boolean =>
  a.scope === s.scope && a.actor === s.actor && a.generation === s.generation && a.replyChannel === s.replyChannel;

export function snapshotCatalogs(snapshot: McpCapabilitySnapshot): Catalog[] {
  if (Buffer.byteLength(snapshot.catalogJson) > MCP_CONFIG.limits.catalogBytes) throw new Error("catalog_limit");
  const value: unknown = JSON.parse(snapshot.catalogJson);
  const tool = Type.Object({ name: Type.String(), description: Type.String(), inputSchema: Type.Record(Type.String(), Type.Unknown()), outputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())) });
  if (!Check(Type.Array(Type.Object({ serverId: Type.String(), configDigest: Type.String(), scopeDigest: Type.String(), digest: Type.String(), tools: Type.Array(tool) })), value)) throw new Error("catalog_invalid");
  return value.map(c => { if (c.tools.length > MCP_CONFIG.limits.visibleTools) throw new Error("catalog_limit"); return { ...c, tools: c.tools.map(t => validateTool(t, MCP_CONFIG.limits)) }; });
}
export const MCP_POLICY_SCHEMA = `
CREATE TABLE IF NOT EXISTS mcp_access(scope TEXT NOT NULL,server_id TEXT NOT NULL,value_json TEXT NOT NULL,revision TEXT NOT NULL,PRIMARY KEY(scope,server_id));
CREATE TABLE IF NOT EXISTS mcp_approvals(id TEXT PRIMARY KEY,scope TEXT NOT NULL,actor TEXT NOT NULL,generation INTEGER NOT NULL,reply_channel TEXT NOT NULL,server_id TEXT NOT NULL,tool_name TEXT NOT NULL,contract TEXT NOT NULL,args_json TEXT NOT NULL,authority_json TEXT NOT NULL,operation_id TEXT NOT NULL,payload_digest TEXT NOT NULL,expires_at INTEGER NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,decided_by TEXT,decided_at INTEGER,result_json TEXT);
CREATE INDEX IF NOT EXISTS mcp_approvals_scope ON mcp_approvals(scope,created_at);
CREATE TABLE IF NOT EXISTS mcp_invocations(id TEXT PRIMARY KEY,payload_digest TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT,approval_id TEXT);`;
export type McpGrant = McpGrantInput & { scope: string; server: string; revision: string; serverRevision?: string };
export type McpGrantInput = Static<typeof GrantInput>;
export type McpApproval = {
  id: string; scope: string; actor: string; generation: number; reply_channel: "web" | "qq"; server_id: string; tool_name: string; contract: string;
  args_json: string; authority_json: string; operation_id: string; payload_digest: string; expires_at: number;
  status: "pending" | "approved" | "executing" | "succeeded" | "rejected" | "expired" | "unknown"; created_at: number; decided_by: string | null; decided_at: number | null; result_json: string | null;
};
export function reviewableScopeRow(row: Pick<McpApproval, "scope" | "server_id" | "args_json" | "tool_name">) {
  if (!row.scope.startsWith("private:") || row.server_id !== "cua") return true;
  if (!/^mcp_cua_call_tool_[0-9a-f]{12}$/.test(row.tool_name)) return false;
  try { const a = JSON.parse(row.args_json); return typeof a?.space === "string" && /^android:[a-z0-9-]{1,48}$/.test(a.space) && a.service === "driver"; } catch { return false; }
}
export class McpPolicyError extends Error { constructor(readonly code: "invalid" | "not_found" | "conflict" | "denied") { super(`mcp_policy:${code}`); } }
export const GrantInput = Type.Object({
  environments: Type.Optional(EnvIdsSchema),
  environmentApproval: Type.Optional(Type.Union([Type.Literal("required"), Type.Literal("none")])),
  toolApproval: Type.Optional(Type.Union([Type.Literal("required"), Type.Literal("none")])),
  tools: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 200, uniqueItems: true }),
  resourceAllow: Type.Array(Type.String({ minLength: 1, maxLength: 2048 }), { maxItems: 100, uniqueItems: true }),
  actors: Type.Array(Type.String({ pattern: "^(?:[1-9][0-9]{0,19}|admin:web|agent:group:[1-9][0-9]{0,19}|\\*)$" }), { minItems: 1, maxItems: 100, uniqueItems: true }),
  expiresAt: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
}, { additionalProperties: false });

const ResultSchema = Type.Object({ isError: Type.Optional(Type.Boolean()), structuredOutput: Type.Optional(Type.Unknown()), output: Type.Optional(Type.Array(Type.Object({ type: Type.Literal("text"), text: Type.String() }))) }, { additionalProperties: false });
const actorAllowed = (g: McpGrant, a: McpAuthority) => !(a.scope.startsWith("private:") && (a.scope !== `private:${a.actor}` || a.replyChannel !== "qq" || (a.kind !== "message" && a.kind !== "subagent"))) && (g.actors.includes(a.actor) || (a.kind !== "agent" && g.actors.includes("*")));
const receiptOutput = (v: unknown, limits: McpLimits) => { if (v === undefined) return {}; try { return { structuredOutput: boundedJson(v, limits.structuredBytes, limits.schemaDepth * 3 + 3) }; } catch { return {}; } };
const parseResult = (raw: string, limits: McpLimits): ToolExecutionResult => { const v: unknown = JSON.parse(raw); if (!Check(ResultSchema, v)) throw new McpPolicyError("invalid"); const { structuredOutput, ...rest } = v; return { ...rest, ...receiptOutput(structuredOutput, limits) }; };
const receipt = (r: ToolExecutionResult, limits: McpLimits) => JSON.stringify({ ...(r.isError ? { isError: true } : {}), ...receiptOutput(r.structuredOutput, limits), output: (r.output ?? []).map(c => c.type === "text" ? c : { type: "text", text: "[原调用的图片保留在原结果中；回执不重复保存图片数据]" }) });

export class McpPolicyStore {
  private ready?: Promise<void>;
  constructor(readonly db: SqliteDatabase, private config: McpConfig = MCP_CONFIG, private readonly now = Date.now) {}
  setConfig(config: McpConfig) { this.config = config; }
  matches(s: McpServerConfig, g: McpGrant) { return s.access.revision === g.serverRevision; }
  initialize() { return this.ready ??= (async () => { await this.db.exec(MCP_POLICY_SCHEMA); })(); }
  async recoverInterrupted() { await this.initialize(); await this.db.run("UPDATE mcp_invocations SET status='unknown' WHERE status='executing'"); await this.db.run("UPDATE mcp_approvals SET status='unknown' WHERE status='executing'"); }
  async grant(scope: string, server: string): Promise<McpGrant | undefined> {
    await this.initialize(); const row = await this.db.get<{ value_json: string }>("SELECT value_json FROM mcp_access WHERE scope=? AND server_id=?", scope, server);
    if (!row) return; const value: unknown = JSON.parse(row.value_json);
    if (!Check(Type.Object({ ...GrantInput.properties, scope: Type.Literal(scope), server: Type.Literal(server), revision: Type.String(), serverRevision: Type.Optional(Type.String()) }), value)) throw new McpPolicyError("invalid");
    return value;
  }
  private async activeGrant(a: McpAuthority, s: McpServerConfig) { const g = await this.grant(a.scope, s.id); return g && this.matches(s, g) && (g.expiresAt === null || g.expiresAt > this.now()) && actorAllowed(g, a) ? g : undefined; }
  async setGrant(scope: string, serverId: string, input: unknown, expected: string) {
    await this.initialize();
    const server = this.config.servers.find(s => s.enabled && s.id === serverId);
    if (!isQqConversationScope(scope) || !server || !Check(GrantInput, input) || input.tools.some(n => !server.tools.allow.includes(n)) || input.resourceAllow.some(p => !server.resourceAllow.some(a => p.startsWith(a)))) throw new McpPolicyError("invalid");
    return this.db.transaction(async tx => {
      const prev = await tx.get<{ revision: string }>("SELECT revision FROM mcp_access WHERE scope=? AND server_id=?", scope, serverId);
      if ((prev?.revision ?? "none") !== expected) throw new McpPolicyError("conflict");
      const payload = {
        scope, server: serverId, tools: [...input.tools].sort(), resourceAllow: [...input.resourceAllow].sort(), actors: [...input.actors].sort(), expiresAt: input.expiresAt,
        ...(input.environments ? { environments: [...input.environments].sort() } : {}), ...(input.environmentApproval ? { environmentApproval: input.environmentApproval } : {}),
        ...(input.toolApproval ? { toolApproval: input.toolApproval } : {}), ...(server.access.revision ? { serverRevision: server.access.revision } : {}),
      };
      const grant = { ...payload, revision: scope.startsWith("private:") ? crypto.randomUUID() : digest(payload).slice(0, 16) };
      await tx.run("UPDATE mcp_approvals SET status='rejected',decided_by='grant_changed',decided_at=? WHERE scope=? AND server_id=? AND status IN ('pending','approved')", this.now(), scope, serverId);
      await tx.run("INSERT INTO mcp_access(scope,server_id,value_json,revision) VALUES (?,?,?,?) ON CONFLICT(scope,server_id) DO UPDATE SET value_json=excluded.value_json,revision=excluded.revision", scope, serverId, JSON.stringify(grant), grant.revision);
      return grant;
    });
  }
  async allows(a: McpAuthority, s: McpServerConfig, tool?: string, uri?: string) {
    if (a.scope === "owner") return a.owner && a.kind !== "agent" && a.kind !== "event";
    if (a.kind === "event" || !isQqConversationScope(a.scope)) return false;
    const g = await this.activeGrant(a, s);
    return !!g && (tool !== undefined ? g.tools.includes(tool) : uri !== undefined ? g.resourceAllow.some(p => uri.startsWith(p)) : g.resourceAllow.length > 0);
  }
  async environments(a: McpAuthority, s: McpServerConfig): Promise<EnvironmentAccess> {
    if (a.scope === "owner") return a.owner && a.kind !== "agent" && a.kind !== "event" ? { kind: "all" } : noEnvironments();
    if (a.kind === "event" || !isQqConversationScope(a.scope)) return noEnvironments();
    const g = await this.activeGrant(a, s); return g ? { kind: "selected", envIds: g.environments ?? [] } : noEnvironments();
  }
  async requiresApproval(a: McpAuthority, s: McpServerConfig, tool: string): Promise<boolean> {
    const grant = a.kind === "agent" || a.kind === "event" || a.owner ? undefined : await this.grant(a.scope, s.id);
    const domain = a.kind === "agent" || a.kind === "event" ? "external_untrusted" : a.kind === "schedule" ? "schedule_run" : a.kind === "subagent" ? (a.subagentId ? "mission_subagent" : "mission_continuation") : "direct_human";
    return mcpApprovalRequired({ domain, owner: a.owner }, grant, isEnvironmentTool(tool));
  }
  async resourcePrefixes(a: McpAuthority, s: McpServerConfig): Promise<string[]> {
    if (a.scope === "owner") return a.owner && a.kind !== "event" && a.kind !== "agent" ? s.resourceAllow : [];
    if (a.kind === "event" || !isQqConversationScope(a.scope)) return [];
    const g = await this.activeGrant(a, s); return g ? g.resourceAllow.filter(p => s.resourceAllow.some(x => p.startsWith(x))) : [];
  }
  async approval(id: string, scope: string) { await this.initialize(); const r = await this.db.get<McpApproval>("SELECT * FROM mcp_approvals WHERE id=? AND scope=?", id, scope); if (!r) throw new McpPolicyError("not_found"); return r; }
  async claim(call: { authority: McpAuthority; server: string; name: string; contract: string; args: unknown; operationId: string }, approvalRequired: boolean):
    Promise<{ kind: "execute"; id: string } | { kind: "result"; result: ToolExecutionResult } | { kind: "pending"; approval: McpApproval }> {
    await this.initialize(); const a = call.authority;
    if (!call.operationId || call.operationId.length > 256) throw new McpPolicyError("invalid");
    const id = digest(["mcp-operation", a.scope, a.actor, a.generation, a.replyChannel, a.subagentId ?? null, call.operationId]);
    const payload = digest([a.scope, a.actor, a.generation, a.replyChannel, a.subagentId ?? null, call.server, call.name, call.contract, call.args]);
    const now = this.now();
    return this.db.transaction(async tx => {
      const inv = await tx.get<{ payload_digest: string; status: string; result_json: string | null }>("SELECT * FROM mcp_invocations WHERE id=?", id);
      if (inv) { if (inv.payload_digest !== payload) throw new McpPolicyError("conflict"); return { kind: "result", result: inv.status === "succeeded" && inv.result_json ? parseResult(inv.result_json, this.config.limits) : mcpFailure("outcome_unknown") }; }
      let approval = await tx.get<McpApproval>("SELECT * FROM mcp_approvals WHERE id=?", id);
      if (approval && approval.payload_digest !== payload) throw new McpPolicyError("conflict");
      if (approvalRequired && !approval) {
        approval = await tx.get<McpApproval>(`INSERT INTO mcp_approvals(id,scope,actor,generation,reply_channel,server_id,tool_name,contract,args_json,authority_json,operation_id,payload_digest,expires_at,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?) RETURNING *`,
          id, a.scope, a.actor, a.generation, a.replyChannel, call.server, call.name, call.contract, JSON.stringify(call.args), JSON.stringify(a), call.operationId, payload, now + 10 * 60_000, now);
        if (!approval) throw new McpPolicyError("invalid");
      }
      if (approval) {
        if (approval.expires_at <= now && ["pending", "approved"].includes(approval.status)) { await tx.run("UPDATE mcp_approvals SET status='expired' WHERE id=?", id); return { kind: "result", result: mcpFailure("approval_expired") }; }
        if (approval.status === "pending") return { kind: "pending", approval };
        if (approval.status !== "approved") return { kind: "result", result: mcpFailure(approval.status === "unknown" ? "outcome_unknown" : "approval_" + approval.status) };
        await tx.run("UPDATE mcp_approvals SET status='executing' WHERE id=?", id);
      }
      await tx.run("INSERT INTO mcp_invocations(id,payload_digest,status,approval_id) VALUES (?,?,'executing',?)", id, payload, approval?.id ?? null);
      return { kind: "execute", id };
    });
  }
  async finish(id: string, result: ToolExecutionResult, unknown = false, safeReceipt?: ToolExecutionResult, executingOnly = false) {
    await this.initialize(); const guard = executingOnly ? " AND status='executing'" : "", json = unknown ? null : receipt(safeReceipt ?? result, this.config.limits);
    await this.db.transaction(async tx => {
      await tx.run("UPDATE mcp_invocations SET status=?,result_json=? WHERE id=?" + guard, unknown ? "unknown" : "succeeded", json, id);
      await tx.run("UPDATE mcp_approvals SET status=?,result_json=? WHERE id=?" + guard, unknown ? "unknown" : result.isError ? "rejected" : "succeeded", json, id);
    });
  }
  async rejectUnclaimedApproval(scope: string, id: string, result: ToolExecutionResult) { await this.initialize(); await this.db.run("UPDATE mcp_approvals SET status='rejected',result_json=? WHERE id=? AND scope=? AND status='approved'", receipt(result, this.config.limits), id, scope); }
  async decide(scope: string, id: string, decision: "approve" | "reject", reviewer: McpAuthority) {
    if (!reviewer.owner || reviewer.kind === "event" || reviewer.kind === "agent" || reviewer.kind === "subagent" || reviewer.subagentId) throw new McpPolicyError("denied");
    await this.initialize();
    return this.db.transaction(async tx => {
      const row = await tx.get<McpApproval>("SELECT * FROM mcp_approvals WHERE id=? AND scope=?", id, scope);
      if (!row || !reviewableScopeRow(row)) throw new McpPolicyError("not_found");
      if (row.status !== "pending" || row.expires_at <= this.now()) throw new McpPolicyError("conflict");
      await tx.run("UPDATE mcp_approvals SET status=?,decided_by=?,decided_at=? WHERE id=?", decision === "approve" ? "approved" : "rejected", reviewer.actor, this.now(), id);
      return { ...row, status: decision === "approve" ? "approved" as const : "rejected" as const };
    });
  }
}
