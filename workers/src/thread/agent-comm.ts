import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canOrchestrateSubagents, type MissionStore, type PolicyPrincipal } from "../auth/policy";
import { assertNoCredentials, childAddress, fingerprint, type AgentMessage, type AgentReceipt, type AgentSend } from "../communication/model";
import { importFiles, incomingText, proves, reserveAgent, sendAgent, verifyMessage, type AgentTicket } from "../communication/service";
import type { Env } from "../env";
import type { Target } from "../policy";
import { sandboxPath } from "../sandbox/client";
import { fileKey } from "../sandbox/object-files";
import type { SubagentIdentity, SubagentReport } from "../subagent/model";
import type { ParentSubagents } from "../subagent/parent";
import type { InboundRow } from "./model";

export interface AgentCommSubagentAccess {
  missionId: string;
  origin: {
    replyChannel?: "qq" | "web";
    selfId: string;
    target: Target;
    scopeName: string;
  };
}

export interface ThreadAgentCommDeps {
  env: Env;
  ctx: DurableObjectState;
  database: DurableObjectSqliteDatabase;
  missions: MissionStore;
  subagents: ParentSubagents;
  initialize(): Promise<void>;
  namespace(): Promise<string>;
  sessionGeneration(): Promise<number>;
  serial<T>(work: () => Promise<T>): Promise<T>;
  armPump(afterIdle?: boolean): Promise<void>;
  audit(kind: string, detail: object): Promise<unknown>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>;
  codingPrincipalForInput(input: InboundRow | undefined): Promise<PolicyPrincipal | undefined>;
  subagentAccess(id: string, completed?: boolean): Promise<AgentCommSubagentAccess | undefined>;
}

/** 跨线程与父子 agent 通信宿主：负责证明校验、消息签名收发、权限收窄及附件安全导入。 */
export class ThreadAgentComm {
  constructor(private readonly deps: ThreadAgentCommDeps) {}

  /** 子 agent 的汇报：作为 kind=subagent 的输入入队，归 chat 档、排在当前回合之后、不进消息库、不参与记忆抽取。 */
  async subagentReport(report: SubagentReport): Promise<"accepted" | "duplicate" | "ignored"> {
    await this.deps.initialize();
    const source = await this.deps.database.get<{ generation: number | null }>("SELECT json_extract(origin_json, '$.generation') AS generation FROM subagents WHERE id=?", report.subagentId);
    if (!source || (source.generation ?? 0) !== await this.deps.sessionGeneration()) return "ignored";
    return this.deps.subagents.report(report);
  }

  /** 通信身份不是 QQ 用户；工具上下文只取接收方既有记录。 */
  async agentAuthority(input: InboundRow | undefined): Promise<InboundRow | undefined> {
    if (input?.kind !== "agent") return input;
    if (!input.agent_authority || input.session_generation !== await this.deps.sessionGeneration()) return;
    return this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=? AND kind='message' AND session_generation=?", input.agent_authority, input.session_generation);
  }

  async agentChildAllowed(id: string): Promise<boolean> {
    await this.deps.initialize();
    const access = await this.deps.subagents.access(id, true);
    return !!access && (access.origin.generation ?? 0) === await this.deps.sessionGeneration();
  }

  async agentChildWake(id: string): Promise<void> {
    if (!await this.agentChildAllowed(id)) throw new Error("agent_session_revoked");
    await this.deps.subagents.refresh(id);
  }

  async agentGeneration(): Promise<number> {
    await this.deps.initialize();
    return this.deps.sessionGeneration();
  }

  async reserveAgentMessage(args: AgentSend, seed: string, startedAt: number, expectedGeneration?: number): Promise<AgentTicket> {
    await this.deps.initialize();
    const generation = await this.deps.sessionGeneration();
    if (expectedGeneration !== undefined && generation !== expectedGeneration) throw new Error("agent_session_revoked");
    return reserveAgent({ env: this.deps.env, storage: this.deps.ctx.storage, agentSessionId: await this.deps.namespace(), generation }, args, seed, startedAt);
  }

  async agentProof(id: string, hash: string): Promise<boolean> {
    await this.deps.initialize();
    return proves(this.deps.ctx.storage, id, hash, await this.deps.sessionGeneration());
  }

  async narrowAgentRecipient(args: AgentSend, input?: InboundRow, caller?: SubagentIdentity): Promise<void> {
    const child = childAddress(args.to);
    if (child?.parent !== await this.deps.namespace()) return;
    let identity: SubagentIdentity | undefined = caller;
    if (!identity) {
      const principal = await this.deps.resolvePolicyPrincipal(input);
      if (principal && canOrchestrateSubagents(principal)) {
        identity = {
          turn: principal.domain === "direct_human" ? "message" : "subagent",
          as: {
            userId: principal.actor,
            nickname: input?.nickname ?? "",
            owner: principal.owner,
            ...(principal.admin ? { admin: true as const } : {}),
          },
        };
      } else {
        identity = { turn: "agent" };
      }
    }
    await this.deps.subagents.narrow(child.id, identity);
  }

  async sendAgentMessage(args: AgentSend, seed: string, ticket: AgentTicket, input?: InboundRow, caller?: SubagentIdentity): Promise<AgentReceipt> {
    await this.deps.initialize();
    const generation = await this.deps.sessionGeneration();
    if (input && input.session_generation !== generation) throw new Error("agent_session_revoked");
    if (input && (input.kind === "schedule" || input.kind === "event")) throw new Error("agent_turn_denied");
    // 模型变更仅由已确认 owner 的父任务交互入口附带；普通 Agent 通信没有此管理能力。
    if (args.childModel && (caller?.turn !== "message" || !caller.as?.owner || childAddress(args.to)?.parent !== await this.deps.namespace())) throw new Error("agent_model_denied");
    // 即时纠偏仅允许父任务经 subagent(action="message", mode="steer") 发起，且不能与模型切换混用。
    if (args.childSteer && (!caller || args.childModel || childAddress(args.to)?.parent !== await this.deps.namespace())) throw new Error("agent_invalid_message");
    await this.narrowAgentRecipient(args, input, caller);
    const receipt = await sendAgent({
      env: this.deps.env, storage: this.deps.ctx.storage, agentSessionId: await this.deps.namespace(), generation,
      readFile: async path => {
        const coding = input && Boolean(await this.deps.codingPrincipalForInput(input));
        if (input?.kind === "agent" && !coding) return this.readAgentBlob(input, path);
        if (!coding) throw new Error("agent_file_access_denied");
        const sandbox = this.deps.env.SANDBOX.getByName(await this.deps.namespace());
        if (path.startsWith("r2://")) {
          const normalized = "r2://" + fileKey(path);
          return { bytes: await sandbox.readObject(normalized), mime: "application/octet-stream", name: normalized.split("/").at(-1) ?? "file" };
        }
        return sandbox.readBlob(sandboxPath(path));
      },
    }, args, seed, ticket);
    await this.deps.audit("agent_send", { to: args.to, messageId: receipt.messageId, status: receipt.status, files: receipt.files.length });
    return receipt;
  }

  async readAgentBlob(input: InboundRow, path: string) {
    if (input.kind !== "agent" || input.session_generation !== await this.deps.sessionGeneration()) throw new Error("agent_file_access_denied");
    const normalized = "r2://" + fileKey(path);
    const allowed = await this.deps.database.get("SELECT 1 FROM inbound,json_each(inbound.agent_files) WHERE inbound.kind='agent' AND inbound.session_generation=? AND json_each.value=? LIMIT 1", input.session_generation, normalized);
    if (!allowed) throw new Error("agent_file_access_denied");
    return { bytes: await this.deps.env.SANDBOX.getByName(await this.deps.namespace()).readObject(normalized), mime: "application/octet-stream", name: normalized.split("/").at(-1) ?? "file" };
  }

  async agentChildNarrow(id: string): Promise<void> {
    if (!await this.agentChildAllowed(id)) throw new Error("agent_session_revoked");
    await this.deps.subagents.narrow(id, { turn: "agent" });
  }

  async agentReceive(message: AgentMessage): Promise<AgentReceipt> {
    await this.deps.initialize();
    const ns = await this.deps.namespace();
    if (!ns || !this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName(message.to))) throw new Error("agent_recipient_not_ready");
    await verifyMessage(this.deps.env, ns, message, await this.deps.sessionGeneration());
    if (message.report) {
      const source = /^sub:(.+):([0-9a-f-]{36})$/.exec(message.from);
      if (!source || source[1] !== ns || source[2] !== message.report.subagentId) throw new Error("agent_source_unverified");
      const result = await this.subagentReport(message.report);
      if (result === "ignored") throw new Error("agent_session_revoked");
      return { messageId: message.id, status: result, files: [] };
    }
    return this.deps.serial(async () => {
      const hash = fingerprint(message);
      const existing = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", message.id);
      if (message.targetGeneration !== undefined && message.targetGeneration !== await this.deps.sessionGeneration()) throw new Error("agent_session_revoked");
      if (existing) {
        if (existing.session_generation !== await this.deps.sessionGeneration()) throw new Error("agent_session_revoked");
        if (existing.agent_hash !== hash) throw new Error("agent_message_conflict");
        return { messageId: message.id, status: "duplicate" as const, files: JSON.parse(existing.agent_files ?? "[]") as string[] };
      }
      const generation = await this.deps.sessionGeneration();
      const ownChild = childAddress(message.from);
      const ownAccess = ownChild?.parent === ns ? await this.deps.subagentAccess(ownChild.id, true) : undefined;
      const authority = ownAccess ? undefined : await this.deps.database.get<InboundRow>(
        "SELECT * FROM inbound WHERE kind='message' AND session_generation=? AND turn_id IS NOT NULL AND user_id<>self_id ORDER BY rowid DESC LIMIT 1",
        generation,
      );
      if (!ownAccess && !authority) throw new Error("agent_recipient_not_ready");
      const missionId = ownAccess?.missionId ?? null;
      const replyChannel: "qq" | "web" = ownAccess ? (ownAccess.origin.replyChannel ?? "qq") : "qq";
      const selfId = ownAccess ? ownAccess.origin.selfId : authority!.self_id;
      const chatKind = ownAccess ? ownAccess.origin.target.kind : authority!.chat_kind;
      const chatId = ownAccess
        ? (ownAccess.origin.target.kind === "group" ? ownAccess.origin.target.groupId : ownAccess.origin.target.userId)
        : authority!.chat_id;
      const scopeName = ownAccess ? ownAccess.origin.scopeName : authority!.scope_name;
      const agentAuthority = ownAccess ? null : authority!.message_id;
      if (missionId) await this.deps.missions.bind(message.id, missionId);
      const paths = await importFiles(this.deps.env, message, async (path, bytes) => {
        await this.deps.env.SANDBOX.getByName(ns).writeObject(path, bytes);
      });
      await this.deps.database.transaction(async tx => {
        await tx.run(
          "INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,when_busy,agent_from,agent_hash,agent_files,agent_authority,mission_id) VALUES(?,?,'',?,?,?,'queued',?,?,?,?,'agent',?,?,NULL,?,?,?,?,?)",
          message.id, message.id, selfId, incomingText(message, paths), Date.now(), chatKind, chatId, "", scopeName,
          replyChannel, generation, message.from, hash, JSON.stringify(paths), agentAuthority, missionId,
        );
        await this.deps.armPump();
      });
      return { messageId: message.id, status: "accepted" as const, files: paths };
    });
  }
}
