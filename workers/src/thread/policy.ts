import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseCoding, type PolicyPrincipal } from "../auth/policy";
import { childAddress } from "../communication/service";
import type { Env } from "../env";
import type { McpAuthority, McpCapabilitySnapshot, McpReviewOrigin } from "../mcp/policy";
import { ownerIds, scopeOf } from "../policy";
import { isWebAdmin, targetOf, type InboundRow } from "./model";

export interface PolicySubagentAccess {
  sourceInputId: string; workspaceEpoch?: string; origin: { replyChannel?: "qq" | "web"; sourceInputId?: string; workspaceEpoch?: string; generation?: number };
  identity: { as?: { userId: string; owner: boolean; admin?: boolean } }; authority: McpAuthority; capabilities: { coding: boolean; mcp?: McpCapabilitySnapshot };
}
export interface PolicyReportSource { sourceId: string; sourceAccess: PolicySubagentAccess; owner: boolean }
export interface ThreadPolicyDeps {
  env: Env; database: DurableObjectSqliteDatabase; namespace(): Promise<string>; sessionGeneration(): Promise<number>;
  subagentAccess(id: string, completed?: boolean): Promise<PolicySubagentAccess | undefined>;
  agentAuthority(input: InboundRow | undefined): Promise<InboundRow | undefined>;
  subagentReportSource(input: InboundRow | undefined): Promise<PolicyReportSource | undefined>;
}
export class ThreadPolicy {
  constructor(private readonly deps: ThreadPolicyDeps) {}
  async resolvePolicyPrincipal(input: InboundRow | undefined, { readOnly = false }: { readOnly?: boolean } = {}): Promise<PolicyPrincipal | undefined> {
    if (!input || input.revoked) return;
    const generation = await this.deps.sessionGeneration(), scope = await this.deps.namespace();
    if (input.session_generation !== generation || !scope) return;
    if (input.kind === "agent") {
      const child = input.agent_from ? childAddress(input.agent_from) : undefined;
      if (child?.parent === scope && !input.agent_authority) {
        if (!input.turn_id) return;
        const access = await this.deps.subagentAccess(child.id, true), ch: "qq" | "web" = access?.origin.replyChannel ?? "qq", as = access?.identity.as;
        if (!access || !as || input.reply_channel !== ch) return;
        return { domain: "mission_continuation", scope, actor: as.userId, owner: as.owner, ...(as.admin ? { admin: true as const } : {}), generation, replyChannel: ch, sourceInputId: access.sourceInputId, ...(access.workspaceEpoch ? { workspaceEpoch: access.workspaceEpoch } : {}), sourceChildId: child.id, turnId: input.turn_id, inputId: input.message_id };
      }
      if (!await this.deps.agentAuthority(input)) return;
      return { domain: "external_untrusted", scope, actor: "agent:" + scope, owner: false, generation, replyChannel: "qq", ...(input.turn_id ? { turnId: input.turn_id } : {}), inputId: input.message_id };
    }
    if (!input.turn_id || input.user_id === input.self_id) return;
    if (input.kind === "message") {
      const liveOwner = isWebAdmin(input) ? scope === "owner" : ownerIds(this.deps.env).includes(input.user_id);
      if ((scope === "owner" && !liveOwner) || (!isWebAdmin(input) && !scope.startsWith("private:") && scope !== "owner" && scopeOf(targetOf(input)) !== scope) || (scope.startsWith("private:") && !isWebAdmin(input) && scope !== `private:${input.user_id}`)) return;
      return { domain: "direct_human", scope, actor: input.user_id, owner: liveOwner, ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: input.reply_channel, sourceInputId: input.message_id, ...(input.workspace_epoch ? { workspaceEpoch: input.workspace_epoch } : {}), turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.kind === "subagent") {
      const report = await this.deps.subagentReportSource(input); if (!report) return; const sa = report.sourceAccess;
      return { domain: "mission_continuation", scope, actor: sa.authority.actor, owner: report.owner, ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: sa.authority.replyChannel, sourceInputId: sa.sourceInputId, ...(sa.workspaceEpoch ? { workspaceEpoch: sa.workspaceEpoch } : {}), sourceChildId: report.sourceId, turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.kind === "schedule") return { domain: "schedule_run", scope, actor: input.user_id, owner: isWebAdmin(input) ? scope === "owner" : ownerIds(this.deps.env).includes(input.user_id), generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id };
    if (input.kind === "event") return { domain: "external_untrusted", scope, actor: input.user_id || "event", owner: false, generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id };
    void readOnly;
  }
  async codingAccess(principal: Parameters<typeof canUseCoding>[0]): Promise<true | string | undefined> {
    return canUseCoding(principal) ? true : canUseCoding(principal, true) ? this.deps.env.REGISTRY.getByName("main").privateWorkspaceEpoch("qq:" + principal.actor, principal.scope) : undefined;
  }
  async codingPrincipalForInput(input: InboundRow | undefined): Promise<PolicyPrincipal | undefined> {
    const p = await this.resolvePolicyPrincipal(input);
    if (!p || (p.domain !== "direct_human" && p.domain !== "mission_continuation") || !p.sourceInputId) return;
    const access = await this.codingAccess(p); if (!access) return;
    if (p.domain === "mission_continuation" && p.sourceChildId && !(await this.deps.subagentAccess(p.sourceChildId, true))?.capabilities.coding) return;
    if (access === true) return p;
    if (p.domain !== "direct_human") return p.workspaceEpoch === access ? p : undefined;
    await this.deps.database.run("UPDATE inbound SET workspace_epoch=? WHERE message_id=? AND revoked=0 AND workspace_epoch IS NULL", access, p.sourceInputId);
    const row = await this.deps.database.get<{ workspace_epoch: string | null; revoked: number | null }>("SELECT workspace_epoch, revoked FROM inbound WHERE message_id=?", p.sourceInputId);
    return !row?.revoked && row?.workspace_epoch === access ? { ...p, workspaceEpoch: row.workspace_epoch } : undefined;
  }
  async mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined> {
    if (input?.kind === "event" && !input.revoked && input.turn_id && input.session_generation === await this.deps.sessionGeneration()) {
      return { kind: "event", scope: await this.deps.namespace(), actor: input.user_id, owner: false, generation: input.session_generation, replyChannel: input.reply_channel };
    }
    const p = await this.resolvePolicyPrincipal(input); if (!p) return;
    if (p.domain === "external_untrusted") return { kind: input?.kind === "event" ? "event" : "agent", scope: p.scope, actor: p.actor, owner: false, generation: p.generation, replyChannel: p.replyChannel };
    return { kind: p.domain === "mission_continuation" ? "subagent" : p.domain === "schedule_run" ? "schedule" : "message", scope: p.scope, actor: p.actor, owner: p.owner, generation: p.generation, replyChannel: p.replyChannel, ...(p.sourceChildId ? { subagentId: p.sourceChildId, continuationInputId: p.inputId } : {}) };
  }
  async currentMcpAuthority(original: McpAuthority): Promise<McpReviewOrigin | undefined> {
    if (original.continuationInputId) return this.mcpAuthority(await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", original.continuationInputId));
    if (original.kind === "agent") {
      const scope = await this.deps.namespace();
      if (original.scope !== scope || original.actor !== "agent:" + scope || original.replyChannel !== "qq" || original.generation !== await this.deps.sessionGeneration()) return;
      return this.mcpAuthority(await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE kind='agent' AND session_generation=? ORDER BY rowid DESC LIMIT 1", original.generation));
    }
    if (original.subagentId) {
      const access = await this.deps.subagentAccess(original.subagentId, true), snapshot = access?.capabilities.mcp;
      return access && snapshot && snapshot.scope === original.scope && snapshot.actor === original.actor && snapshot.generation === original.generation && snapshot.replyChannel === original.replyChannel ? { authority: access.authority, snapshot } : undefined;
    }
    return this.mcpAuthority(await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE user_id=? AND reply_channel=? AND session_generation=? AND kind=? ORDER BY rowid DESC LIMIT 1", original.actor, original.replyChannel, original.generation, original.kind));
  }
}
