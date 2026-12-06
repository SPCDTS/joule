import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseCoding, type MissionStore, type PolicyPrincipal } from "../auth/policy";
import { childAddress } from "../communication/model";
import type { Env } from "../env";
import type { McpAuthority, McpCapabilitySnapshot, McpReviewOrigin } from "../mcp/access";
import { ownerIds, scopeOf } from "../policy";
import { isWebAdmin, targetOf, type InboundRow } from "./model";

export interface PolicySubagentAccess {
  missionId: string;
  sourceInputId: string;
  workspaceEpoch?: string;
  origin: {
    replyChannel?: "qq" | "web";
    missionId?: string;
    generation?: number;
  };
  identity: {
    as?: { userId: string; admin?: boolean };
  };
  authority: McpAuthority;
  capabilities: {
    coding: boolean;
    mcp?: McpCapabilitySnapshot;
  };
}

export interface PolicyReportSource {
  sourceId: string;
  sourceAccess: PolicySubagentAccess;
  owner: boolean;
}

export interface ThreadPolicyDeps {
  env: Env;
  database: DurableObjectSqliteDatabase;
  missions: MissionStore;
  namespace(): Promise<string>;
  sessionGeneration(): Promise<number>;
  subagentAccess(id: string, completed?: boolean): Promise<PolicySubagentAccess | undefined>;
  agentAuthority(input: InboundRow | undefined): Promise<InboundRow | undefined>;
  subagentReportSource(input: InboundRow | undefined): Promise<PolicyReportSource | undefined>;
}

/** 全线程单一权限解析宿主：统一按执行域、有效任务租约与 MCP 来源解析主体。 */
export class ThreadPolicyHost {
  constructor(private readonly deps: ThreadPolicyDeps) {}

  async resolvePolicyPrincipal(input: InboundRow | undefined, { readOnly = false }: { readOnly?: boolean } = {}): Promise<PolicyPrincipal | undefined> {
    if (!input) return;
    const generation = await this.deps.sessionGeneration();
    const scope = await this.deps.namespace();
    if (input.session_generation !== generation || !scope) return;
    if (input.kind === "agent") {
      const child = input.agent_from ? childAddress(input.agent_from) : undefined;
      if (input.mission_id) {
        if (child?.parent !== scope || !input.turn_id) return;
        const access = await this.deps.subagentAccess(child.id, true);
        const expectedChannel: "qq" | "web" = access?.origin.replyChannel ?? "qq";
        if (!access || access.origin.missionId !== input.mission_id || input.reply_channel !== expectedChannel) return;
        const as = access.identity.as;
        if (!as) return;
        const liveOwner = as.admin ? scope === "owner" : ownerIds(this.deps.env).includes(as.userId);
        const lease = await this.deps.missions.resolve(input.mission_id, {
          scope, generation, actor: as.userId, replyChannel: expectedChannel, liveOwner,
        });
        if (!lease) return;
        return {
          domain: "mission_continuation", scope: lease.scope, actor: lease.actor, owner: lease.owner,
          ...(lease.admin ? { admin: true as const } : {}), generation: lease.generation, replyChannel: lease.replyChannel,
          missionId: lease.id, sourceInputId: lease.sourceInputId, ...(lease.workspaceEpoch ? { workspaceEpoch: lease.workspaceEpoch } : {}),
          sourceChildId: child.id, turnId: input.turn_id, inputId: input.message_id,
        };
      }
      if (!await this.deps.agentAuthority(input)) return;
      return {
        domain: "external_untrusted", scope, actor: "agent:" + scope, owner: false,
        generation, replyChannel: "qq", ...(input.turn_id ? { turnId: input.turn_id } : {}), inputId: input.message_id,
      };
    }
    if (!input.turn_id || input.user_id === input.self_id) return;
    if (input.kind === "message") {
      const liveOwner = isWebAdmin(input) ? scope === "owner" : ownerIds(this.deps.env).includes(input.user_id);
      if (scope === "owner" && !liveOwner) return;
      if (!isWebAdmin(input) && !scope.startsWith("private:") && scope !== "owner" && scopeOf(targetOf(input)) !== scope) return;
      if (scope.startsWith("private:") && !isWebAdmin(input) && scope !== `private:${input.user_id}`) return;
      const existingId = input.mission_id ?? await this.deps.missions.inputMission(input.message_id);
      if (existingId === null) return;
      let lease;
      if (existingId) {
        lease = await this.deps.missions.resolve(existingId, {
          scope, generation, actor: input.user_id, replyChannel: input.reply_channel, liveOwner,
        });
      } else if (readOnly) {
        return {
          domain: "direct_human", scope, actor: input.user_id, owner: liveOwner,
          ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: input.reply_channel,
          missionId: "", turnId: input.turn_id, inputId: input.message_id,
        };
      } else {
        try {
          lease = await this.deps.missions.issue({
            sourceInputId: input.message_id, scope, actor: input.user_id, owner: liveOwner,
            ...(isWebAdmin(input) ? { admin: true } : {}), generation, replyChannel: input.reply_channel,
          });
        } catch (error) {
          if (error instanceof Error && (error.message === "mission_revoked" || error.message === "mission_binding_conflict")) return;
          throw error;
        }
      }
      if (!lease) return;
      if (!readOnly && !input.mission_id) await this.deps.database.run("UPDATE inbound SET mission_id = ? WHERE message_id = ? AND mission_id IS NULL", lease.id, input.message_id);
      return {
        domain: "direct_human", scope, actor: input.user_id, owner: liveOwner,
        ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: input.reply_channel,
        missionId: lease.id, sourceInputId: lease.sourceInputId, ...(lease.workspaceEpoch ? { workspaceEpoch: lease.workspaceEpoch } : {}),
        turnId: input.turn_id, inputId: input.message_id,
      };
    }
    if (input.kind === "subagent") {
      const report = await this.deps.subagentReportSource(input);
      if (!report) return;
      if (!readOnly) {
        try { await this.deps.missions.bind(input.message_id, report.sourceAccess.missionId); }
        catch (error) {
          if (error instanceof Error && (error.message === "mission_revoked" || error.message === "mission_binding_conflict")) return;
          throw error;
        }
        if (!input.mission_id) await this.deps.database.run("UPDATE inbound SET mission_id = ? WHERE message_id = ? AND mission_id IS NULL", report.sourceAccess.missionId, input.message_id);
      }
      return {
        domain: "mission_continuation", scope, actor: report.sourceAccess.authority.actor, owner: report.owner,
        ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: report.sourceAccess.authority.replyChannel,
        missionId: report.sourceAccess.missionId, sourceInputId: report.sourceAccess.sourceInputId,
        ...(report.sourceAccess.workspaceEpoch ? { workspaceEpoch: report.sourceAccess.workspaceEpoch } : {}),
        sourceChildId: report.sourceId, turnId: input.turn_id, inputId: input.message_id,
      };
    }
    if (input.kind === "schedule") {
      const liveOwner = isWebAdmin(input) ? scope === "owner" : ownerIds(this.deps.env).includes(input.user_id);
      return {
        domain: "schedule_run", scope, actor: input.user_id, owner: liveOwner,
        generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id,
      };
    }
    if (input.kind === "event") {
      return {
        domain: "external_untrusted", scope, actor: input.user_id || "event", owner: false,
        generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id,
      };
    }
    return;
  }

  // 私聊任务绑定签发时的授权；撤销后再授权也只能签发新任务。
  async codingAccess(principal: Parameters<typeof canUseCoding>[0]): Promise<true | string | undefined> {
    if (canUseCoding(principal)) return true;
    if (!canUseCoding(principal, true)) return;
    return this.deps.env.REGISTRY.getByName("main").privateWorkspaceEpoch("qq:" + principal.actor, principal.scope);
  }

  async codingPrincipalForInput(input: InboundRow | undefined): Promise<PolicyPrincipal | undefined> {
    const principal = await this.resolvePolicyPrincipal(input);
    if (!principal?.missionId) return;
    const access = await this.codingAccess(principal);
    if (!access) return;
    if (principal.domain === "mission_continuation" && principal.sourceChildId) {
      const subAccess = await this.deps.subagentAccess(principal.sourceChildId, true);
      if (!subAccess?.capabilities.coding) return;
    }
    if (access === true) return principal;
    const pinned = principal.domain === "direct_human"
      ? await this.deps.missions.pinWorkspaceEpoch(principal.missionId, access)
      : principal.workspaceEpoch;
    return pinned === access ? { ...principal, workspaceEpoch: pinned } : undefined;
  }

  async mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined> {
    if (input?.kind === "event" && input.turn_id && input.session_generation === await this.deps.sessionGeneration()) {
      return {
        kind: "event", scope: await this.deps.namespace(), actor: input.user_id,
        owner: isWebAdmin(input) || ownerIds(this.deps.env).includes(input.user_id),
        generation: input.session_generation, replyChannel: input.reply_channel,
      };
    }
    const principal = await this.resolvePolicyPrincipal(input);
    if (!principal) return;
    if (principal.domain === "external_untrusted") {
      return {
        kind: input?.kind === "event" ? "event" : "agent", scope: principal.scope, actor: principal.actor,
        owner: false, generation: principal.generation, replyChannel: principal.replyChannel,
      };
    }
    return {
      kind: principal.domain === "mission_continuation" ? "subagent" : principal.domain === "schedule_run" ? "schedule" : "message",
      scope: principal.scope, actor: principal.actor, owner: principal.owner,
      generation: principal.generation, replyChannel: principal.replyChannel,
      ...(principal.sourceChildId ? { subagentId: principal.sourceChildId, continuationInputId: principal.inputId } : {}),
    };
  }

  async currentMcpAuthority(original: McpAuthority): Promise<McpReviewOrigin | undefined> {
    if (original.continuationInputId) {
      const input = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", original.continuationInputId);
      return this.mcpAuthority(input);
    }
    if (original.kind === "agent") {
      const scope = await this.deps.namespace();
      if (original.scope !== scope || original.actor !== "agent:" + scope || original.replyChannel !== "qq"
        || original.generation !== await this.deps.sessionGeneration()) return;
      const input = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE kind='agent' AND session_generation=? ORDER BY rowid DESC LIMIT 1", original.generation);
      return this.mcpAuthority(input);
    }
    if (original.subagentId) {
      const access = await this.deps.subagentAccess(original.subagentId, true), snapshot = access?.capabilities.mcp;
      return access && snapshot && snapshot.scope === original.scope && snapshot.actor === original.actor && snapshot.generation === original.generation
        && snapshot.replyChannel === original.replyChannel ? { authority: access.authority, snapshot } : undefined;
    }
    const input = await this.deps.database.get<InboundRow>(
      "SELECT * FROM inbound WHERE user_id=? AND reply_channel=? AND session_generation=? AND kind=? ORDER BY rowid DESC LIMIT 1",
      original.actor, original.replyChannel, original.generation, original.kind,
    );
    return this.mcpAuthority(input);
  }
}
