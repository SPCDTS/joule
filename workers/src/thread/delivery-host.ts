import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canDeliverCrossScope, type PolicyPrincipal } from "../auth/policy";
import { assertNoCredentials } from "../communication/model";
import { markMessageRecalled, recordMessage } from "../context";
import type { Delivery, DeliverySource } from "../delivery";
import type { Env } from "../env";
import type { AssetRef } from "../media/repository";
import { ownerIds, scopeOf, type InboundInput, type Target } from "../policy";
import { logDiag } from "../shared/diagnostics";
import { isWeb, isWebAdmin, targetOf, type InboundRow } from "./model";

export interface ThreadDeliveryDeps {
  env: Env;
  ctx: DurableObjectState;
  database: DurableObjectSqliteDatabase;
  initialize(): Promise<void>;
  namespace(): Promise<string>;
  sessionGeneration(): Promise<number>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>;
}

/** 线程对外投递与回执状态投影宿主：管理 web_outputs、outgoing_intents 与消息撤回同步。 */
export class ThreadDeliveryHost {
  constructor(private readonly deps: ThreadDeliveryDeps) {}

  targetThread(target: Target): string {
    return target.kind === "private" && ownerIds(this.deps.env).includes(target.userId) ? "owner" : scopeOf(target);
  }

  /** 网页默认只写本线程 web_outputs；仅直接人类管理员显式指定 target 时走 Bridge 稳定意图投递到授权 QQ 会话。 */
  async deliver(
    input: InboundRow,
    text: string,
    outputId: string,
    options: { target?: Target; attachments?: AssetRef[] } = {},
  ): Promise<{ status: string; message_id?: string; reason?: string }> {
    if (input.kind === "agent") assertNoCredentials(text);
    if (input.session_generation !== await this.deps.sessionGeneration()) return { status: "rejected", reason: "session_generation_revoked" };
    if (isWeb(input)) {
      if (!options.target) {
        await this.deps.database.run(
          "INSERT OR IGNORE INTO web_outputs(id,input_id,text,at,assets_json) VALUES(?,?,?,?,?)",
          outputId, input.message_id, text, Date.now(), JSON.stringify(options.attachments ?? []),
        );
        return { status: "sent", message_id: outputId };
      }
      if (input.kind !== "message" || !isWebAdmin(input)) return { status: "rejected", reason: "web_reply_only" };
    }
    const thread = await this.deps.namespace(), target = options.target ?? targetOf(input), id = thread + ":" + input.session_generation + ":" + outputId;
    const source = { thread, inputId: input.message_id, generation: input.session_generation, scope: scopeOf(targetOf(input)) };
    if (!/^(group|private):[1-9][0-9]{0,19}$/.test(source.scope) || !await this.validateDeliverySource(source, target)) return { status: "rejected", reason: "send_denied" };
    // 同一 SQL 写入同时预留名额，避免并发工具调用越限；稳定 id 重试仍读取原意图。
    const agentTurn = input.kind === "agent" && (await this.deps.resolvePolicyPrincipal(input))?.domain === "external_untrusted";
    const withinBudget = agentTurn ? ` WHERE (SELECT COUNT(*) FROM outgoing_intents WHERE input_id IN
      (SELECT message_id FROM inbound WHERE message_id=? OR (kind='agent' AND turn_id=? AND session_generation=?))) < 2` : "";
    await this.deps.database.run(
      "INSERT OR IGNORE INTO outgoing_intents(id,input_id,target_json,text,assets_json,state,created_at) SELECT ?,?,?,?,?,'queued',?" + withinBudget,
      id, input.message_id, JSON.stringify(target), text, JSON.stringify(options.attachments ?? []), Date.now(),
      ...(agentTurn ? [input.message_id, input.turn_id, input.session_generation] : []),
    );
    const operation = await this.deps.database.get<{ created_at: number }>("SELECT created_at FROM outgoing_intents WHERE id=?", id);
    if (!operation && agentTurn) return { status: "rejected", reason: "agent_turn_send_limit" };
    if (!operation) throw new Error("delivery_missing");
    const bridge = this.deps.env.BRIDGE.getByName("napcat");
    let receipt: Delivery | undefined;
    try {
      receipt = await bridge.deliver({
        id, operationAt: operation.created_at,
        runId: thread + ":" + (input.turn_id ?? input.message_id), target, text, source, attachments: options.attachments,
        ...(target.kind === "group" && !isWeb(input) && input.kind === "message" && scopeOf(target) === source.scope ? { atUserId: input.user_id } : {}),
      });
    } catch (error) {
      receipt = await bridge.delivery(id).catch(() => undefined);
      if (!receipt) throw error;
    }
    await this.projectDelivery(receipt);
    return { status: receipt.state, ...(receipt.messageId ? { message_id: receipt.messageId } : {}), ...(receipt.error ? { reason: receipt.error } : {}) };
  }

  async validateDeliverySource(source: DeliverySource, target: Target): Promise<boolean> {
    await this.deps.initialize();
    if (source.thread !== await this.deps.namespace() || source.generation !== await this.deps.sessionGeneration()) return false;
    const input = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", source.inputId);
    if (!input || input.session_generation !== source.generation || source.scope !== scopeOf(targetOf(input))) return false;
    if (isWeb(input)) {
      const principal = await this.deps.resolvePolicyPrincipal(input);
      return !!principal?.admin && canDeliverCrossScope(principal) && (principal.owner || scopeOf(target) === source.scope);
    }
    if (input.user_id === input.self_id) return false;
    if (input.kind === "agent") return scopeOf(target) === source.scope && !!input.self_id;
    if (scopeOf(target) === source.scope) return true;
    return input.kind === "message" && this.deps.env.REGISTRY.getByName("main").canAccess({ user: "qq:" + input.user_id, cap: "send", scope: source.scope, target: "qq:" + scopeOf(target) });
  }

  async projectDelivery(receipt: Delivery): Promise<void> {
    const currentNs = await this.deps.namespace();
    let crossTarget: { ns: string; message: InboundInput } | undefined;
    await this.deps.database.transaction(async tx => {
      const pending = await tx.get<{ input_id: string; target_json: string; text: string; assets_json: string }>("SELECT * FROM outgoing_intents WHERE id=?", receipt.id);
      if (!pending) return;
      await tx.run("UPDATE outgoing_intents SET state=? WHERE id=?", receipt.state, receipt.id);
      if (receipt.state !== "sent") return;
      const input = await tx.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", pending.input_id);
      if (!input || await tx.get("SELECT 1 FROM outbox WHERE delivery_id=?", receipt.id)) return;
      await tx.run("INSERT INTO outbox(message_id,text,sent_at,turn_id,input_id,delivery_id) VALUES(?,?,?,?,?,?)", receipt.messageId ?? "", pending.text, receipt.updatedAt, input.turn_id, input.message_id, receipt.id);
      const target: Target = JSON.parse(pending.target_json);
      if (!receipt.messageId) return;
      const selfId = receipt.senderId || input.self_id;
      if (!selfId) return;
      const targetNs = this.targetThread(target);
      const sameScope = scopeOf(target) === scopeOf(targetOf(input));
      const selfMessage: InboundInput = {
        messageId: receipt.messageId, selfId, userId: selfId,
        nickname: "机器人", target, text: pending.text || "[附件]", routeText: pending.text, time: Math.floor(receipt.updatedAt / 1000),
        mentionedSelf: false, replyToId: !isWeb(input) && input.kind === "message" && sameScope ? input.platform_message_id : null,
        imageCount: 0, ...(sameScope && input.scope_name ? { scopeName: input.scope_name } : {}),
      };
      if (targetNs === currentNs) await recordMessage(tx, selfMessage, true);
      else crossTarget = { ns: targetNs, message: selfMessage };
    });
    const targetCopy = crossTarget as { ns: string; message: InboundInput } | undefined;
    if (targetCopy) {
      this.deps.ctx.waitUntil(this.deps.env.THREAD.getByName(targetCopy.ns).ingest(targetCopy.message).catch(error => {
        logDiag(this.deps.env, this.deps.ctx, { event: "cross_thread_self_ingest_failed", thread: currentNs, error, detail: { target: targetCopy.ns } });
      }));
    }
  }

  async syncDeliveries(): Promise<void> {
    await this.deps.initialize();
    for (const row of await this.deps.database.all<{ id: string }>("SELECT id FROM outgoing_intents WHERE state IN ('queued','sending','unknown') ORDER BY rowid LIMIT 10")) {
      const receipt = await this.deps.env.BRIDGE.getByName("napcat").delivery(row.id);
      if (receipt) await this.projectDelivery(receipt);
    }
  }

  async markRecalled(scope: string, messageId: string): Promise<void> {
    await this.deps.initialize();
    const ns = await this.deps.namespace();
    if (scope !== ns && !(ns === "owner" && scope.startsWith("private:") && ownerIds(this.deps.env).includes(scope.slice(8)))) return;
    await markMessageRecalled(this.deps.database, scope, messageId);
  }
}
