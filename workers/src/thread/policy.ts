import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseCoding, type PolicyPrincipal } from "../auth/policy";
import { childAddress } from "../communication/service";
import type { Env } from "../env";
import type { McpAuthority, McpCapabilitySnapshot } from "../mcp/policy";
import { isOwnerActor } from "../identity";
import { isInboundMail, isWebAdmin, type InboundRow } from "./model";

export interface PolicySubagentAccess {
  sourceInputId: string; origin: { replyChannel?: "qq" | "web"; sourceInputId?: string; generation?: number };
  identity: { as?: { userId: string; owner: boolean; admin?: boolean } }; authority: McpAuthority; capabilities: { coding: boolean; mcp?: McpCapabilitySnapshot };
}
export interface PolicyReportSource { sourceId: string; sourceAccess: PolicySubagentAccess; owner: boolean }
export interface ThreadPolicyDeps {
  env: Env; database: DurableObjectSqliteDatabase; namespace(): Promise<string>; sessionGeneration(): Promise<number>;
  subagentAccess(id: string, completed?: boolean): Promise<PolicySubagentAccess | undefined>;
  subagentReportSource(input: InboundRow | undefined): Promise<PolicyReportSource | undefined>;
}
export class ThreadPolicy {
  constructor(private readonly deps: ThreadPolicyDeps) {}
  async resolvePolicyPrincipal(input: InboundRow | undefined, { readOnly = false }: { readOnly?: boolean } = {}): Promise<PolicyPrincipal | undefined> {
    if (!input || input.revoked) return;
    const generation = await this.deps.sessionGeneration(), scope = await this.deps.namespace();
    if (input.session_generation !== generation || !scope) return;
    if (input.kind === "agent") {
      if (!input.turn_id || !input.agent_from) return;
      const ownChild = childAddress(input.agent_from);
      if (!ownChild || ownChild.parent !== scope) return;
      const sa = await this.deps.subagentAccess(ownChild.id, true);
      if (!sa) return;
      return { domain: "mission_continuation", scope, actor: sa.authority.actor, owner: sa.identity.as?.owner === true, ...(sa.identity.as?.admin ? { admin: true as const } : {}), generation, replyChannel: sa.authority.replyChannel, sourceInputId: sa.sourceInputId, sourceChildId: ownChild.id, turnId: input.turn_id, inputId: input.message_id };
    }
    if (!input.turn_id) return;
    if (isInboundMail(input)) {
      return { domain: "external_untrusted", scope, actor: input.user_id || "email", owner: false, generation, replyChannel: "web", turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.self_id && input.user_id === input.self_id) return;
    if (input.kind === "message") {
      const liveOwner = scope === "owner" && (isWebAdmin(input) || (input.reply_channel === "qq" && input.chat_kind === "private" && isOwnerActor(this.deps.env, input.user_id, "qq")));
      if (liveOwner) {
        return { domain: "direct_human", scope, actor: input.user_id, owner: true, ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: input.reply_channel, sourceInputId: input.message_id, turnId: input.turn_id, inputId: input.message_id };
      }
      return { domain: "external_untrusted", scope, actor: input.user_id, owner: false, generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.kind === "subagent") {
      const report = await this.deps.subagentReportSource(input); if (!report) return; const sa = report.sourceAccess;
      return { domain: "mission_continuation", scope, actor: sa.authority.actor, owner: report.owner, ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: sa.authority.replyChannel, sourceInputId: sa.sourceInputId, sourceChildId: report.sourceId, turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.kind === "schedule") {
      const owner = scope === "owner" && (input.user_id === "owner" || isOwnerActor(this.deps.env, input.user_id, input.reply_channel));
      return { domain: "schedule_run", scope, actor: input.user_id || "owner", owner, generation, replyChannel: input.reply_channel, sourceInputId: input.message_id, turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.kind === "event") return { domain: "external_untrusted", scope, actor: input.user_id || "event", owner: false, generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id };
    void readOnly;
  }
  async codingPrincipalForInput(input: InboundRow | undefined): Promise<PolicyPrincipal | undefined> {
    const p = await this.resolvePolicyPrincipal(input);
    if (!p || !canUseCoding(p) || !p.sourceInputId) return;
    if (p.domain === "mission_continuation" && p.sourceChildId && !(await this.deps.subagentAccess(p.sourceChildId, true))?.capabilities.coding) return;
    return p;
  }
  async mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined> {
    if (input?.kind === "event" && !input.revoked && input.turn_id && input.session_generation === await this.deps.sessionGeneration()) {
      return { kind: "event", scope: await this.deps.namespace(), actor: input.user_id, owner: false, generation: input.session_generation, replyChannel: input.reply_channel };
    }
    const p = await this.resolvePolicyPrincipal(input); if (!p) return;
    if (p.domain === "external_untrusted") return;
    return { kind: p.domain === "mission_continuation" ? "subagent" : p.domain === "schedule_run" ? "schedule" : "message", scope: p.scope, actor: p.actor, owner: p.owner, generation: p.generation, replyChannel: p.replyChannel, ...(p.sourceChildId ? { subagentId: p.sourceChildId, continuationInputId: p.inputId } : {}) };
  }
}
