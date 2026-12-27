import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseCoding, canUseMcp, type SandboxedPrincipal, type TrustedPrincipal, type TurnPrincipal } from "../auth/policy";
import type { ToolPolicyConfig } from "../auth/tool-policy";
import { childAddress } from "../communication/service";
import type { Env } from "../env";
import { isOwnerActor } from "../identity";
import type { McpAuthority, McpCapabilitySnapshot } from "../mcp/policy";
import { scopeOf, type Target } from "../policy";
import { isInboundMail, isLifecycleSubagentReport, isWebAdmin, parsePeerMeta, targetOf, type InboundRow } from "./model";

export interface PolicySubagentAccess {
  sourceInputId: string;
  origin: {
    replyChannel?: "qq" | "web";
    trust?: "trusted" | "sandboxed";
    mode?: "direct" | "schedule" | "peer";
    channel?: "qq" | "peer";
    externalScope?: string;
    domain?: "owner" | "autonomous" | "external";
    inboundMail?: true;
    sourceInputId?: string;
    generation?: number;
    target: Target;
  };
  identity: { as?: { userId: string; owner: boolean; admin?: boolean } };
  principal: TrustedPrincipal | SandboxedPrincipal;
  authority?: McpAuthority;
  capabilities: { coding: boolean; mcp?: McpCapabilitySnapshot };
}
export interface PolicyReportSource { sourceId: string; sourceAccess: PolicySubagentAccess; owner: boolean }
export interface ThreadPolicyDeps {
  env: Env; database: DurableObjectSqliteDatabase; namespace(): Promise<string>; sessionGeneration(): Promise<number>; loadToolPolicy(fresh?: boolean): Promise<ToolPolicyConfig>;
  subagentAccess(id: string, completed?: boolean, includeLifecycle?: boolean): Promise<PolicySubagentAccess | undefined>;
  subagentReportSource(input: InboundRow | undefined): Promise<PolicyReportSource | undefined>;
}

function delegatedPrincipal(
  sa: PolicySubagentAccess,
  childId: string,
  scope: string,
  generation: number,
  input: InboundRow,
  isAdmin: boolean,
): TurnPrincipal {
  if (sa.principal.trust === "trusted" && scope === "owner") {
    return {
      ...sa.principal,
      ...(isAdmin ? { admin: true as const } : {}),
      delegated: true,
      generation,
      sourceInputId: sa.sourceInputId,
      sourceChildId: childId,
      turnId: input.turn_id!,
      inputId: input.message_id,
    };
  }
  return {
    trust: "sandboxed",
    channel: sa.principal.trust === "sandboxed" ? sa.principal.channel : "qq",
    scope,
    externalScope: sa.principal.trust === "sandboxed" ? sa.principal.externalScope : scopeOf(sa.origin.target),
    actor: sa.principal.actor,
    delegated: true,
    generation,
    replyChannel: sa.principal.replyChannel,
    sourceInputId: sa.sourceInputId,
    sourceChildId: childId,
    turnId: input.turn_id!,
    inputId: input.message_id,
  };
}

export class ThreadPolicy {
  constructor(private readonly deps: ThreadPolicyDeps) {}
  async resolvePrincipal(input: InboundRow | undefined, { readOnly = false }: { readOnly?: boolean } = {}): Promise<TurnPrincipal | undefined> {
    if (!input || input.revoked) return;
    const generation = await this.deps.sessionGeneration(), scope = await this.deps.namespace();
    if (input.session_generation !== generation || !scope) return;
    if (input.kind === "agent") {
      if (!input.turn_id || !input.agent_from) return;
      const ownChild = childAddress(input.agent_from);
      if (!ownChild || ownChild.parent !== scope) return;
      const sa = await this.deps.subagentAccess(ownChild.id, true);
      if (!sa) return;
      return delegatedPrincipal(sa, ownChild.id, scope, generation, input, sa.identity.as?.admin === true);
    }
    if (!input.turn_id) return;
    if (isInboundMail(input)) {
      return { trust: "readonly", source: "mail", scope, actor: input.user_id || "email", generation, replyChannel: "web", turnId: input.turn_id, inputId: input.message_id };
    }
    const peer = parsePeerMeta(input);
    if (peer) {
      return peer.trust === "trusted" && scope === "owner"
        ? { trust: "trusted", mode: "peer", scope: "owner", actor: `peer:${peer.peerId}`, delegated: false, generation, replyChannel: "web", sourceInputId: input.message_id, turnId: input.turn_id, inputId: input.message_id }
        : { trust: "sandboxed", channel: "peer", scope, externalScope: scopeOf(targetOf(input)), actor: `peer:${peer.peerId}`, delegated: false, generation, replyChannel: "web", sourceInputId: input.message_id, turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.self_id && input.user_id === input.self_id) return;
    if (input.kind === "message") {
      const liveOwner = scope === "owner" && (isWebAdmin(input) || (input.reply_channel === "qq" && input.chat_kind === "private" && isOwnerActor(this.deps.env, input.user_id, "qq")));
      if (liveOwner) {
        return { trust: "trusted", mode: "direct", scope: "owner", actor: input.user_id, ...(isWebAdmin(input) ? { admin: true as const } : {}), delegated: false, generation, replyChannel: input.reply_channel, sourceInputId: input.message_id, turnId: input.turn_id, inputId: input.message_id };
      }
      const speakerIsOwner = input.chat_kind === "group" && isOwnerActor(this.deps.env, input.user_id, input.reply_channel) ? true : undefined;
      return { trust: "sandboxed", channel: "qq", scope, externalScope: scopeOf(targetOf(input)), actor: input.user_id, ...(speakerIsOwner ? { speakerIsOwner } : {}), delegated: false, generation, replyChannel: input.reply_channel, sourceInputId: input.message_id, turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.kind === "subagent") {
      const report = await this.deps.subagentReportSource(input); if (!report) return;
      return delegatedPrincipal(report.sourceAccess, report.sourceId, scope, generation, input, isWebAdmin(input));
    }
    if (input.kind === "schedule") {
      const owner = scope === "owner" && (input.user_id === "owner" || isOwnerActor(this.deps.env, input.user_id, input.reply_channel));
      if (!owner) return;
      return { trust: "trusted", mode: "schedule", scope: "owner", actor: input.user_id || "owner", delegated: false, generation, replyChannel: input.reply_channel, sourceInputId: input.message_id, turnId: input.turn_id, inputId: input.message_id };
    }
    if (input.kind === "event") {
      return { trust: "readonly", source: "event", scope, actor: input.user_id || "event", generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id };
    }
    void readOnly;
  }
  async codingPrincipalForInput(input: InboundRow | undefined): Promise<TurnPrincipal | undefined> {
    const p = await this.resolvePrincipal(input);
    if (!p || !canUseCoding(p, await this.deps.loadToolPolicy()) || p.trust === "readonly" || !p.sourceInputId) return;
    const includeLifecycle = input?.kind === "subagent" && isLifecycleSubagentReport(input.message_id);
    if (p.delegated && p.sourceChildId && !(await this.deps.subagentAccess(p.sourceChildId, true, includeLifecycle))?.capabilities.coding) return;
    return p;
  }
  async mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined> {
    const p = await this.resolvePrincipal(input);
    if (!p || p.trust !== "trusted" || !canUseMcp(p, await this.deps.loadToolPolicy())) return;
    return { trust: "trusted", scope: "owner", actor: p.actor, generation: p.generation, replyChannel: p.replyChannel, ...(p.sourceChildId ? { subagentId: p.sourceChildId, continuationInputId: p.inputId } : {}) };
  }
}
