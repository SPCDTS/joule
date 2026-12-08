import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { AdminCursor } from "./shared/pagination";
import { digest } from "./mcp/config";
import { isWorkThread } from "./agency/policy";
import { canDeliverCrossScope, type PolicyPrincipal } from "./auth/policy";
import { markMessageRecalled, recordMessage } from "./context";
import type { Env } from "./env";
import { ownerQqTarget } from "./identity";
import type { AssetRef } from "./media/repository";
import { ownerIds, scopeOf, type InboundInput, type Target } from "./policy";
import { notifyAdmin } from "./requests/live-hub";
import { logDiag } from "./shared/diagnostics";
import { redactInPlace } from "./shared/redact";
import { isWeb, isWebAdmin, targetOf, type InboundRow } from "./thread/model";

const strict = { additionalProperties: false };
const DeliverySourceSchema = Type.Object({ thread: Type.String({ pattern: "^(owner|(group|private):[1-9][0-9]{0,19}|work:(?:events|(?:schedule|commitment):[0-9a-f-]{36})|ext:mail:[a-f0-9]{16})$" }), inputId: Type.String({ minLength: 1, maxLength: 200 }), generation: Type.Integer({ minimum: 0 }), scope: Type.String({ pattern: "^(owner|web:owner|(group|private):[1-9][0-9]{0,19}|work:[^\\s]+|ext:mail:[a-f0-9]{16})$" }) }, strict);
export type DeliverySource = Static<typeof DeliverySourceSchema>;
const DeliveryAssetSchema = Type.Object({ id: Type.String({ minLength: 1, maxLength: 200 }), scope: Type.String({ minLength: 1, maxLength: 100 }), sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }), bytes: Type.Integer({ minimum: 0 }), mime: Type.String({ minLength: 1, maxLength: 200 }), name: Type.String({ minLength: 1, maxLength: 200 }), kind: Type.Union([Type.Literal("image"), Type.Literal("file"), Type.Literal("audio"), Type.Literal("video")]) }, strict);
const SystemIntentSchema = Type.Object({ id: Type.String({ minLength: 1, maxLength: 500 }), operationAt: Type.Integer({ minimum: 0 }), runId: Type.String({ minLength: 1, maxLength: 500 }), target: Type.Union([Type.Object({ kind: Type.Literal("private"), userId: Type.String({ pattern: "^[1-9][0-9]{0,19}$" }) }, strict), Type.Object({ kind: Type.Literal("group"), groupId: Type.String({ pattern: "^[1-9][0-9]{0,19}$" }) }, strict)]), text: Type.String({ maxLength: 4000 }), atUserId: Type.Optional(Type.String({ pattern: "^[1-9][0-9]{0,19}$" })), attachments: Type.Optional(Type.Array(DeliveryAssetSchema, { maxItems: 10 })), purpose: Type.Optional(Type.Literal("owner_alert")), source: Type.Optional(DeliverySourceSchema) }, strict);
export type SystemQqIntent = Static<typeof SystemIntentSchema>; export type AuthorizedQqIntent = SystemQqIntent & { source: DeliverySource };
type DeliveryState = "queued" | "sending" | "sent" | "unknown" | "failed" | "rejected";
export type Delivery = { id: string; state: DeliveryState; payloadHash: string; createdAt: number; updatedAt: number; messageId?: string; error?: string; senderId?: string };
type Row = { id: string; state: DeliveryState; payload_hash: string; payload_json: string; created_at: number; updated_at: number; message_id: string | null; error: string | null; echo: string | null; connection_id: string | null; mention: number; started_at: number | null; sender_id: string | null; operation_at: number };
type StoredDelivery = { receipt: Delivery; intent: SystemQqIntent | null; echo: string | null; connectionId: string | null; mention: boolean; attemptedAt: number | null; senderId: string | null };
const viewOf = (r: Pick<Row, "id" | "state" | "payload_hash" | "created_at" | "updated_at" | "message_id" | "error" | "sender_id">): Delivery => ({ id: r.id, state: r.state, payloadHash: r.payload_hash, createdAt: r.created_at, updatedAt: r.updated_at, ...(r.message_id ? { messageId: r.message_id } : {}), ...(r.error ? { error: r.error } : {}), ...(r.sender_id ? { senderId: r.sender_id } : {}) });

export class DeliveryStore {
  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS delivery_intents(id TEXT PRIMARY KEY,state TEXT NOT NULL,payload_hash TEXT NOT NULL,payload_json TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,message_id TEXT,error TEXT,echo TEXT UNIQUE,connection_id TEXT,mention INTEGER NOT NULL DEFAULT 0,started_at INTEGER,sender_id TEXT,operation_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS delivery_state ON delivery_intents(state,created_at); CREATE INDEX IF NOT EXISTS delivery_created_at ON delivery_intents(created_at); CREATE INDEX IF NOT EXISTS delivery_state_operation_at ON delivery_intents(state,operation_at); CREATE INDEX IF NOT EXISTS delivery_operation_at ON delivery_intents(operation_at); CREATE INDEX IF NOT EXISTS delivery_updated_at ON delivery_intents(updated_at);
      CREATE TABLE IF NOT EXISTS delivery_meta(key TEXT PRIMARY KEY,value INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS delivery_mentions(run_id TEXT NOT NULL,scope TEXT NOT NULL,intent_id TEXT NOT NULL,PRIMARY KEY(run_id,scope));`);
    const cols = storage.sql.exec<{ name: string }>("PRAGMA table_info(delivery_intents)").toArray().map(r => r.name);
    if (!cols.includes("started_at")) storage.sql.exec("ALTER TABLE delivery_intents ADD COLUMN started_at INTEGER");
    if (!cols.includes("sender_id")) storage.sql.exec("ALTER TABLE delivery_intents ADD COLUMN sender_id TEXT");
    if (!storage.sql.exec("SELECT key FROM delivery_meta WHERE key='count'").toArray().length) storage.sql.exec("INSERT INTO delivery_meta(key,value) SELECT 'count',COUNT(*) FROM delivery_intents");
    storage.sql.exec("UPDATE delivery_intents SET state='unknown',error='bridge_restarted',updated_at=? WHERE state='sending'", Date.now());
  }
  create(intent: SystemQqIntent, now = Date.now()): StoredDelivery {
    if (!Check(SystemIntentSchema, intent) || !intent.text.trim() && !intent.attachments?.length) throw new Error("invalid_delivery");
    const hash = digest({ runId: intent.runId, target: intent.target, text: intent.text, atUserId: intent.atUserId ?? null, attachments: intent.attachments ?? [], source: intent.source ?? null, operationAt: intent.operationAt, purpose: intent.purpose ?? null }), before = this.get(intent.id);
    if (before) { if (before.receipt.payloadHash !== hash) throw new Error("delivery_payload_conflict"); return before; }
    if (intent.operationAt <= Math.max(now - 30 * 86400000, this.meta("minimumOperationAt")) || intent.operationAt > now + 300000) throw new Error("delivery_operation_expired");
    if (this.meta("count") >= 5000) this.prune(now, true);
    if (intent.operationAt <= this.meta("minimumOperationAt")) throw new Error("delivery_operation_expired");
    if (this.meta("count") >= 5000) throw new Error("delivery_capacity");
    if (this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM delivery_intents WHERE state IN ('queued','sending')").one().n >= 200) throw new Error("delivery_queue_full");
    this.storage.transactionSync(() => {
      this.storage.sql.exec("INSERT INTO delivery_intents(id,state,payload_hash,payload_json,created_at,updated_at,operation_at) VALUES (?,'queued',?,?,?,?,?)", intent.id, hash, JSON.stringify(intent), now, now, intent.operationAt);
      this.storage.sql.exec("UPDATE delivery_meta SET value=value+1 WHERE key='count'");
    });
    return this.required(intent.id);
  }
  get(id: string): StoredDelivery | undefined {
    const r = this.storage.sql.exec<Row>("SELECT * FROM delivery_intents WHERE id=?", id).toArray()[0]; if (!r) return;
    const value: unknown = JSON.parse(r.payload_json); if (value !== null && !Check(SystemIntentSchema, value)) throw new Error("invalid_stored_delivery");
    return { receipt: viewOf(r), intent: value, echo: r.echo, connectionId: r.connection_id, mention: r.mention === 1, attemptedAt: r.started_at, senderId: r.sender_id };
  }
  required(id: string) { const v = this.get(id); if (!v) throw new Error("delivery_not_found"); return v; }
  list(input: { state?: DeliveryState; limit?: number; before?: AdminCursor } = {}): Delivery[] {
    const limit = Math.min(200, Math.max(1, input.limit ?? 50)), where: string[] = [], args: (string | number)[] = [];
    if (input.state) { where.push("state=?"); args.push(input.state); }
    if (input.before) { where.push("(created_at<? OR (created_at=? AND id>?))"); args.push(input.before.at, input.before.at, input.before.id); }
    return this.storage.sql.exec<Pick<Row, "id" | "state" | "payload_hash" | "created_at" | "updated_at" | "message_id" | "error" | "sender_id">>("SELECT id,state,payload_hash,created_at,updated_at,message_id,error,sender_id FROM delivery_intents" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY created_at DESC,id LIMIT ?", ...args, limit).toArray().map(viewOf);
  }
  begin(id: string, echo: string, connectionId: string, target: Target, senderId?: string): StoredDelivery {
    return this.storage.transactionSync(() => {
      const stored = this.required(id); if (stored.receipt.state !== "queued") return stored;
      const mention = target.kind === "group" && stored.intent?.atUserId ? this.storage.sql.exec("INSERT OR IGNORE INTO delivery_mentions(run_id,scope,intent_id) VALUES (?,?,?) RETURNING intent_id", stored.intent.runId, `group:${target.groupId}`, id).toArray().length === 1 : false;
      this.storage.sql.exec("UPDATE delivery_intents SET state='sending',echo=?,connection_id=?,mention=?,updated_at=?,started_at=?,sender_id=? WHERE id=? AND state='queued'", echo, connectionId, mention ? 1 : 0, Date.now(), Date.now(), senderId ?? null, id);
      return this.required(id);
    });
  }
  settle(id: string, state: Exclude<DeliveryState, "queued" | "sending">, messageId?: string, error?: string): Delivery {
    const stored = this.required(id); if (stored.receipt.state === "sent") return stored.receipt;
    this.storage.sql.exec("UPDATE delivery_intents SET state=?,message_id=?,error=?,updated_at=? WHERE id=?", state, messageId ?? null, error?.slice(0, 200) ?? null, Date.now(), id);
    if (state === "failed") this.storage.sql.exec("DELETE FROM delivery_mentions WHERE intent_id=?", id);
    return this.required(id).receipt;
  }
  byEcho(echo: string) { const r = this.storage.sql.exec<{ id: string }>("SELECT id FROM delivery_intents WHERE echo=?", echo).toArray()[0]; return r ? this.get(r.id) : undefined; }
  private meta(key: string) { return this.storage.sql.exec<{ value: number }>("SELECT value FROM delivery_meta WHERE key=?", key).toArray()[0]?.value ?? 0; }
  stats() { return { count: this.meta("count"), minimumOperationAt: this.meta("minimumOperationAt"), maxRecords: 5000, bodyDays: 30, tombstoneDays: 90, maxQueued: 200 }; }
  prune(now = Date.now(), capacity = false): { removed: number; compacted: number; expired: number } {
    return this.storage.transactionSync(() => {
      const expired = this.storage.sql.exec<{ id: string }>("SELECT id FROM delivery_intents WHERE state='queued' AND operation_at<? ORDER BY operation_at,id LIMIT 100", now - 30 * 86400000).toArray();
      for (const r of expired) this.storage.sql.exec("UPDATE delivery_intents SET state='rejected',payload_json='null',error='delivery_operation_expired',updated_at=? WHERE id=?", now, r.id);
      const rows = (capacity ? this.storage.sql.exec<{ id: string; operation_at: number }>("SELECT id,operation_at FROM delivery_intents WHERE state IN ('sent','failed','rejected','unknown') ORDER BY operation_at,id LIMIT ?", 100 - expired.length)
        : this.storage.sql.exec<{ id: string; operation_at: number }>("SELECT id,operation_at FROM delivery_intents WHERE state IN ('sent','failed','rejected','unknown') AND operation_at<? ORDER BY operation_at,id LIMIT ?", now - 90 * 86400000, 100 - expired.length)).toArray();
      let floor = this.meta("minimumOperationAt");
      for (const r of rows) {
        floor = Math.max(floor, r.operation_at);
        this.storage.sql.exec("DELETE FROM delivery_mentions WHERE intent_id=?", r.id);
        this.storage.sql.exec("DELETE FROM delivery_intents WHERE id=?", r.id);
      }
      if (rows.length) {
        this.storage.sql.exec("UPDATE delivery_meta SET value=value-? WHERE key='count'", rows.length);
        this.storage.sql.exec("INSERT INTO delivery_meta(key,value) VALUES ('minimumOperationAt',?) ON CONFLICT(key) DO UPDATE SET value=MAX(value,excluded.value)", floor);
      }
      const compact = this.storage.sql.exec<{ id: string }>("SELECT id FROM delivery_intents WHERE state IN ('sent','failed','rejected','unknown') AND operation_at<? AND payload_json!='null' ORDER BY operation_at,id LIMIT ?", now - 30 * 86400000, 100 - rows.length - expired.length).toArray();
      for (const r of compact) this.storage.sql.exec("UPDATE delivery_intents SET payload_json='null',echo=NULL,connection_id=NULL,error=CASE WHEN state='unknown' THEN 'delivery_evidence_expired' ELSE error END WHERE id=?", r.id);
      return { removed: rows.length, compacted: compact.length, expired: expired.length };
    });
  }
  cancelQueued(input: { thread: string; generation: number }): number {
    let n = 0;
    for (const r of this.storage.sql.exec<{ id: string }>("SELECT id FROM delivery_intents WHERE state='queued'").toArray()) {
      const s = this.required(r.id); if (s.intent?.source?.thread === input.thread && s.intent?.source?.generation === input.generation) { this.settle(r.id, "rejected", undefined, "session_generation_revoked"); n++; }
    }
    return n;
  }
}

export interface ThreadDeliveryDeps { env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; initialize(): Promise<void>; namespace(): Promise<string>; sessionGeneration(): Promise<number>; resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>; }
export class ThreadDeliveryHost {
  constructor(private readonly deps: ThreadDeliveryDeps) {}
  targetThread(target: Target) { return target.kind === "private" && (target.userId === "owner" || ownerIds(this.deps.env).includes(target.userId)) ? "owner" : scopeOf(target); }
  async deliver(input: InboundRow, text: string, outputId: string, options: { target?: Target; attachments?: AssetRef[] } = {}): Promise<{ status: string; message_id?: string; reason?: string }> {
    if (input.revoked || input.session_generation !== await this.deps.sessionGeneration()) return { status: "rejected", reason: "session_generation_revoked" };
    const thread = await this.deps.namespace();
    if (isWeb(input)) {
      if (!options.target) {
        await this.deps.database.run("INSERT OR IGNORE INTO web_outputs(id,input_id,text,at,assets_json) VALUES(?,?,?,?,?)", outputId, input.message_id, text, Date.now(), JSON.stringify(options.attachments ?? []));
        notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["chat"], thread, actor: "thread" });
        if (isWorkThread(thread)) {
          const clean = redactInPlace(text).text;
          const qqTarget = ownerQqTarget(this.deps.env);
          if (clean.trim()) {
            this.deps.ctx.waitUntil(
              this.deps.env.MIND.getByName("main").enqueueInbox({
                channel: "qq",
                sourceThread: thread,
                senderId: "joule",
                senderLabel: "后台工作流",
                summary: clean.slice(0, 600),
              }).catch(error => logDiag(this.deps.env, this.deps.ctx, { event: "work_mind_inbox_failed", thread, error })),
            );
          }
          if (qqTarget && (clean.trim() || options.attachments?.length)) {
            const id = thread + ":" + input.session_generation + ":" + outputId;
            this.deps.ctx.waitUntil(
              this.deps.env.BRIDGE.getByName("napcat").systemDeliver({
                id,
                operationAt: Date.now(),
                runId: thread + ":" + (input.turn_id ?? input.message_id),
                target: qqTarget,
                text: clean.slice(0, 4000),
                ...(options.attachments?.length ? { attachments: options.attachments } : {}),
                purpose: "owner_alert",
                source: { thread, inputId: input.message_id, generation: input.session_generation, scope: thread },
              }).catch(error => logDiag(this.deps.env, this.deps.ctx, { event: "work_owner_qq_deliver_failed", thread, error })),
            );
          }
        }
        return { status: "sent", message_id: outputId };
      }
      if (!isWorkThread(thread) && (input.kind !== "message" || !isWebAdmin(input))) return { status: "rejected", reason: "web_reply_only" };
    }
    const target = options.target ?? targetOf(input), id = thread + ":" + input.session_generation + ":" + outputId;
    const rawScope = scopeOf(targetOf(input)), source = { thread, inputId: input.message_id, generation: input.session_generation, scope: isWeb(input) && (thread === "owner" || isWorkThread(thread)) ? thread : rawScope };
    if (!/^(owner|web:owner|(group|private):[1-9][0-9]{0,19}|work:[^\s]+)$/.test(source.scope) || !await this.validateDeliverySource(source, target)) return { status: "rejected", reason: "send_denied" };
    await this.deps.database.run("INSERT OR IGNORE INTO outgoing_intents(id,input_id,target_json,text,assets_json,state,created_at) VALUES (?,?,?,?,?,'queued',?)", id, input.message_id, JSON.stringify(target), text, JSON.stringify(options.attachments ?? []), Date.now());
    const op = await this.deps.database.get<{ created_at: number }>("SELECT created_at FROM outgoing_intents WHERE id=?", id);
    if (!op) throw new Error("delivery_missing");
    const bridge = this.deps.env.BRIDGE.getByName("napcat"); let receipt: Delivery | undefined;
    try { receipt = await bridge.deliver({ id, operationAt: op.created_at, runId: thread + ":" + (input.turn_id ?? input.message_id), target, text, source, attachments: options.attachments, ...(target.kind === "group" && !isWeb(input) && input.kind === "message" && scopeOf(target) === source.scope ? { atUserId: input.user_id } : {}) }); }
    catch (error) { receipt = await bridge.delivery(id).catch(() => undefined); if (!receipt) throw error; }
    await this.projectDelivery(receipt);
    return { status: receipt.state, ...(receipt.messageId ? { message_id: receipt.messageId } : {}), ...(receipt.error ? { reason: receipt.error } : {}) };
  }
  async validateDeliverySource(source: DeliverySource, target: Target): Promise<boolean> {
    await this.deps.initialize(); if (source.thread !== await this.deps.namespace() || source.generation !== await this.deps.sessionGeneration()) return false;
    const input = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", source.inputId);
    if (!input || input.revoked || input.session_generation !== source.generation) return false;
    const expectedScope = isWeb(input) && (source.thread === "owner" || isWorkThread(source.thread)) ? source.thread : scopeOf(targetOf(input));
    if (source.scope !== expectedScope && source.scope !== scopeOf(targetOf(input))) return false;
    if (isWorkThread(source.thread)) {
      return target.kind === "private" && ownerIds(this.deps.env).includes(target.userId);
    }
    if (isWeb(input)) { const p = await this.deps.resolvePolicyPrincipal(input); return !!p?.admin && canDeliverCrossScope(p) && (p.owner || scopeOf(target) === source.scope); }
    if (input.user_id === input.self_id) return false;
    if (scopeOf(target) === source.scope) return true;
    const p = await this.deps.resolvePolicyPrincipal(input);
    return !!p && canDeliverCrossScope(p);
  }
  async projectDelivery(receipt: Delivery): Promise<void> {
    const currentNs = await this.deps.namespace(); let crossTarget: { ns: string; message: InboundInput } | undefined; let sentInserted = false;
    await this.deps.database.transaction(async tx => {
      const pending = await tx.get<{ input_id: string; target_json: string; text: string; assets_json: string }>("SELECT * FROM outgoing_intents WHERE id=?", receipt.id); if (!pending) return;
      await tx.run("UPDATE outgoing_intents SET state=? WHERE id=?", receipt.state, receipt.id); if (receipt.state !== "sent") return;
      const input = await tx.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", pending.input_id); if (!input || await tx.get("SELECT 1 FROM outbox WHERE delivery_id=?", receipt.id)) return;
      await tx.run("INSERT INTO outbox(message_id,text,sent_at,turn_id,input_id,delivery_id) VALUES(?,?,?,?,?,?)", receipt.messageId ?? "", pending.text, receipt.updatedAt, input.turn_id, input.message_id, receipt.id);
      sentInserted = true;
      const target: Target = JSON.parse(pending.target_json), selfId = receipt.senderId || input.self_id; if (!receipt.messageId || !selfId) return;
      const targetNs = this.targetThread(target), sameScope = scopeOf(target) === scopeOf(targetOf(input));
      const selfMessage: InboundInput = { messageId: receipt.messageId, selfId, userId: selfId, nickname: "机器人", target, text: pending.text || "[附件]", routeText: pending.text, time: Math.floor(receipt.updatedAt / 1000), mentionedSelf: false, replyToId: !isWeb(input) && input.kind === "message" && sameScope ? input.platform_message_id : null, imageCount: 0, ...(sameScope && input.scope_name ? { scopeName: input.scope_name } : {}) };
      if (targetNs === currentNs) await recordMessage(tx, selfMessage, true); else crossTarget = { ns: targetNs, message: selfMessage };
    });
    if (sentInserted && currentNs) notifyAdmin(this.deps.env, this.deps.ctx, { topics: ["chat"], thread: currentNs, actor: "thread" });
    if (crossTarget) { const t = crossTarget; this.deps.ctx.waitUntil(this.deps.env.THREAD.getByName(t.ns).ingest(t.message).catch(error => logDiag(this.deps.env, this.deps.ctx, { event: "cross_thread_self_ingest_failed", thread: currentNs, error, detail: { target: t.ns } }))); }
  }
  async syncDeliveries(): Promise<void> { await this.deps.initialize(); for (const row of await this.deps.database.all<{ id: string }>("SELECT id FROM outgoing_intents WHERE state IN ('queued','sending','unknown') ORDER BY rowid LIMIT 10")) { const r = await this.deps.env.BRIDGE.getByName("napcat").delivery(row.id); if (r) await this.projectDelivery(r); } }
  async markRecalled(scope: string, messageId: string): Promise<void> { await this.deps.initialize(); const ns = await this.deps.namespace(); if (scope === ns || (ns === "owner" && scope.startsWith("private:") && ownerIds(this.deps.env).includes(scope.slice(8)))) await markMessageRecalled(this.deps.database, scope, messageId); }
}
