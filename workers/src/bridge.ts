import { PeerWatchHub } from "./mcp/peer-watch";
import { AGENT_PEER_ID_PATTERN, type AgentPeerMessage } from "./mcp/peers";
import { ReverseRelay } from "./mcp/transport";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { cleanName, id, inboundKey, isAllowed, isRecord, isTriggered, normalizeMessage, normalizeNotice, ownerIds, policyFrom, scopeOf, threadKey, type InboundInput, type InboundNotice, type Target } from "./policy";
import { DEFAULT_SEND_LIMITS, effectiveSettings, type SendLimits, type SettingsSnapshot } from "./settings";
import { DeliveryStore, type AuthorizedQqIntent, type SystemQqIntent, type Delivery, type DeliverySource } from "./delivery";
import { MediaRepository } from "./media/repository";
import { FILE_MAX_BYTES, imageMime } from "./media/model";
import { notifyAdmin } from "./requests/live-hub";
import { logDiag } from "./shared/diagnostics";

type Frame = { kind: "meta"; selfId: string } | { kind: "message"; input: InboundInput } | { kind: "notice"; notice: InboundNotice } | { kind: "response"; echo: string; ok: boolean; retcode?: number; data: unknown };
export function parseFrame(raw: string | ArrayBuffer): Frame | undefined {
  let value: unknown;
  try { value = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch { return; }
  if (!isRecord(value)) return;
  if (typeof value.echo === "string") return { kind: "response", echo: value.echo, ok: value.status === "ok" && value.retcode === 0,
    ...(typeof value.retcode === "number" && Number.isInteger(value.retcode) && Math.abs(value.retcode) <= 2_147_483_647 ? { retcode: value.retcode } : {}), data: value.data };
  if (value.post_type === "meta_event") return { kind: "meta", selfId: id(value.self_id) };
  const notice = normalizeNotice(value); if (notice) return { kind: "notice", notice };
  const input = normalizeMessage(value); return input ? { kind: "message", input } : undefined;
}
export const channelDown = (): Error => Object.assign(new Error("channel_down"), { name: "channel_down" });

type SendBreaker = { scope: string; until: number; tripped_at: number; reason: string };
const MINUTE = 60_000, HOUR = 60 * MINUTE;
export class SendRules {
  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS send_log (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS send_log_scope_at ON send_log(scope, at); CREATE INDEX IF NOT EXISTS send_log_at ON send_log(at);
      CREATE TABLE IF NOT EXISTS send_breakers (scope TEXT PRIMARY KEY, until INTEGER NOT NULL, tripped_at INTEGER NOT NULL, reason TEXT NOT NULL);`);
  }
  accept(scope: string, text: string, now = Date.now(), limits: SendLimits = DEFAULT_SEND_LIMITS): string | undefined {
    if (text.length < 1 || text.length > 4000) return "单条文字必须为 1～4000 字符";
    return this.storage.transactionSync(() => {
      const blocked = this.breakers(now).find(i => i.scope === "global" || i.scope === scope);
      if (blocked) return `${blocked.scope === "global" ? "全部会话" : "本会话"}发送已熔断（${blocked.reason}），约 ${Math.max(1, Math.ceil((blocked.until - now) / MINUTE))} 分钟后恢复，请不要再发`;
      if (this.count(null, now - MINUTE) >= limits.globalMinute) { this.trip("global", `全局每分钟超过 ${limits.globalMinute} 条`, now + limits.globalBreakerMinutes * MINUTE, now); return `全局发送过多：每分钟最多 ${limits.globalMinute} 条，已暂停全部发送 ${limits.globalBreakerMinutes} 分钟`; }
      if (this.count(scope, now - HOUR) >= limits.perChatHour) { this.trip(scope, `每小时超过 ${limits.perChatHour} 条`, now + limits.chatBreakerMinutes * MINUTE, now); return `发送过多：本会话每小时最多 ${limits.perChatHour} 条，已暂停本会话发送 ${limits.chatBreakerMinutes} 分钟`; }
      if (this.count(scope, now - MINUTE) >= limits.perChatMinute) return `发送过快：本会话每分钟最多 ${limits.perChatMinute} 条，请稍后再发`;
      this.storage.sql.exec("INSERT INTO send_log (scope, at) VALUES (?, ?)", scope, now);
      this.storage.sql.exec("DELETE FROM send_log WHERE at < ?", now - HOUR);
    });
  }
  breakers(now = Date.now()): SendBreaker[] { return this.storage.sql.exec<SendBreaker>("SELECT scope, until, tripped_at, reason FROM send_breakers WHERE until > ? ORDER BY scope = 'global' DESC, until", now).toArray(); }
  release(scope: string, now = Date.now()): boolean { return this.storage.sql.exec("UPDATE send_breakers SET until = ? WHERE scope = ? AND until > ? RETURNING scope", now, scope, now).toArray().length > 0; }
  private count(scope: string | null, from: number): number {
    const reset = this.storage.sql.exec<{ until: number }>("SELECT until FROM send_breakers WHERE scope = ?", scope ?? "global").toArray()[0]?.until ?? 0, start = Math.max(from, reset);
    return (scope === null ? this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM send_log WHERE at > ?", start)
      : this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM send_log WHERE scope = ? AND at > ?", scope, start)).one().n;
  }
  private trip(scope: string, reason: string, until: number, now: number): void {
    this.storage.sql.exec("INSERT INTO send_breakers (scope, until, tripped_at, reason) VALUES (?, ?, ?, ?) ON CONFLICT(scope) DO UPDATE SET until=excluded.until, tripped_at=excluded.tripped_at, reason=excluded.reason", scope, until, now, reason);
  }
}

type Attachment = { id: string; active: boolean };
const MEDIA_READ_ACTIONS = new Set(["get_msg", "get_file", "get_image", "get_record"]);
type Pending = { socket: WebSocket; mediaRead: boolean; resolve: (data: unknown) => void; reject: (error: Error) => void };
type GroupName = { name: string; expires: number };
function decodeMediaContent(encoded: string, invalidCode: string): Uint8Array {
  if (encoded.length > Math.ceil(FILE_MAX_BYTES / 3) * 4) throw new Error("too_large");
  let binary: string; try { binary = atob(encoded); } catch { throw new Error(invalidCode); }
  if (binary.length > FILE_MAX_BYTES) throw new Error("too_large");
  const bytes = new Uint8Array(binary.length); for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i); return bytes;
}

export class BridgeDO extends DurableObject<Env> {
  private readonly reverse = new ReverseRelay(this.ctx); private readonly peerWatch = new PeerWatchHub(this.ctx); private readonly ledger = new DeliveryStore(this.ctx.storage); private readonly rules = new SendRules(this.ctx.storage);
  private readonly sending = new Map<string, Promise<Delivery>>(); private readonly runSending = new Map<string, Promise<Delivery>>(); private readonly pending = new Map<string, Pending>(); private readonly deliveries = new Map<string, Promise<void>>(); private readonly groupQueries = new Map<string, Promise<string | undefined>>();
  private settingsLoad?: Promise<SettingsSnapshot>;
  reverseOnline() { return this.reverse.online(); }
  reverseDisconnect() { this.reverse.closeAll(); }
  peerWatchOnline(expectedWatchKey?: string) { return this.peerWatch.online(expectedWatchKey); }
  peerWatchNotify(message: AgentPeerMessage, pendingCount: number, expectedWatchKey?: string) { return this.peerWatch.notify(message, pendingCount, expectedWatchKey); }
  peerWatchDisconnect(reason?: string) { this.peerWatch.closeAll(reason); }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS seen (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE); CREATE TABLE IF NOT EXISTS threads (key TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);");
  }
  private activeSocket(): WebSocket | undefined { return this.ctx.getWebSockets().find(s => (s.deserializeAttachment() as Attachment | null)?.active === true && s.readyState === WebSocket.OPEN); }
  override async fetch(request: Request): Promise<Response> {
    if (PeerWatchHub.isInternalRequest(request)) {
      const params = new URL(request.url).searchParams;
      const peerId = params.get("peerId") ?? "";
      const watchKey = params.get("watchKey") ?? "";
      if (!new RegExp(AGENT_PEER_ID_PATTERN).test(peerId) || !/^[0-9a-f]{32}$/.test(watchKey)) return new Response("invalid", { status: 400 });
      const check = await this.env.REGISTRY.getByName("main").agentPeerWatchCheck(peerId, watchKey, 1);
      if (!check.ok) return new Response("forbidden", { status: 403 });
      return this.peerWatch.upgrade(request, check.messages, check.pendingCount);
    }
    if (ReverseRelay.isInternalRequest(request)) return this.reverse.upgrade(request);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("websocket required", { status: 426 });
    for (const s of this.ctx.getWebSockets()) { this.disconnect(s); s.close(1000, "replaced"); }
    const { 0: client, 1: server } = new WebSocketPair();
    server.serializeAttachment({ id: crypto.randomUUID(), active: true } satisfies Attachment); this.ctx.acceptWebSocket(server);
    this.ctx.waitUntil(this.connected().catch(error => logDiag(this.env, this.ctx, { event: "bridge_connected_tick_failed", error })));
    return new Response(null, { status: 101, webSocket: client });
  }
  override async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (this.peerWatch.owns(socket)) return this.peerWatch.message(socket, raw);
    if (this.reverse.owns(socket)) return this.reverse.message(socket, raw);
    const frame = parseFrame(raw); if (!frame) return;
    if (frame.kind === "response") {
      const attachment = socket.deserializeAttachment() as Attachment | null, stored = this.ledger.byEcho(frame.echo);
      if (stored && attachment?.id === stored.connectionId) {
        const messageId = isRecord(frame.data) ? id(frame.data.message_id) : "", uploaded = stored.intent?.attachments?.[0]?.kind === "file";
        if (frame.ok && (messageId || uploaded)) this.ledger.settle(stored.receipt.id, "sent", messageId || undefined);
        else if (frame.ok) { this.ledger.settle(stored.receipt.id, "unknown", undefined, "onebot_failed: 回执缺少消息 ID，请先核实，不要重试"); logDiag(this.env, this.ctx, { level: "warn", event: "qq_delivery_unknown", code: "missing_message_id", detail: { deliveryId: stored.receipt.id } }); }
        else this.ledger.settle(stored.receipt.id, "failed", undefined, "onebot_failed: API 未成功，请先核实，不要重试");
      }
      const p = this.pending.get(frame.echo);
      if (p?.socket === socket) { if (frame.ok) p.resolve(frame.data); else p.reject(new Error(p.mediaRead ? `onebot_failed${frame.retcode === undefined ? "" : ":retcode=" + frame.retcode}` : "onebot_failed: API 未成功，请先核实，不要重试")); }
      return;
    }
    if (socket !== this.activeSocket()) return;
    if (frame.kind === "meta") { if (frame.selfId) await this.ctx.storage.put("selfId", frame.selfId); return; }
    if (frame.kind === "message") { await this.acceptInput(frame.input, true); return; }
    if (frame.notice.kind === "upload") { await this.acceptInput(frame.notice.input, false); return; }
    const notice = frame.notice, input: InboundInput = { ...notice, kind: "message", nickname: "", text: "", routeText: "", mentionedSelf: false, replyToId: null, imageCount: 0 };
    const policy = policyFrom(this.env, effectiveSettings(this.env, (await this.loadSettings()).overrides));
    if (!isAllowed(policy, input)) return;
    const thread = threadKey(policy, input), target = this.env.THREAD.getByName(thread);
    this.enqueue(thread, async () => { if ("markRecalled" in target && typeof target.markRecalled === "function") await target.markRecalled(scopeOf(notice.target), notice.messageId); },
      error => logDiag(this.env, this.ctx, { event: "recall_failed", thread, error, detail: { messageId: notice.messageId } }));
  }
  private async acceptInput(input: InboundInput, allowTrigger: boolean): Promise<void> {
    const policy = policyFrom(this.env, effectiveSettings(this.env, (await this.loadSettings()).overrides));
    if (!isAllowed(policy, input)) { await this.ctx.storage.transaction(async tx => tx.put("ignored", (await tx.get<number>("ignored") ?? 0) + 1)); return; }
    await this.ctx.storage.put("selfId", input.selfId);
    const key = inboundKey(input), thread = threadKey(policy, input);
    const inserted = this.ctx.storage.transactionSync(() => {
      const added = this.ctx.storage.sql.exec("INSERT OR IGNORE INTO seen (key) VALUES (?) RETURNING key", key).toArray().length > 0;
      this.ctx.storage.sql.exec("DELETE FROM seen WHERE id NOT IN (SELECT id FROM seen ORDER BY id DESC LIMIT 5000)");
      this.ctx.storage.sql.exec("INSERT INTO threads (key,seen_at) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET seen_at=excluded.seen_at", thread, Date.now());
      return added;
    });
    if (!inserted) return;
    this.enqueue(thread, async () => {
      if (input.target.kind === "group") input.scopeName = await this.groupName(input.target.groupId);
      const target = this.env.THREAD.getByName(thread), { repliedToSelf } = await target.ingest(input);
      if (allowTrigger && (input.text.trim() || input.media?.length) && isTriggered(policy, input, repliedToSelf)) await target.deliverMessage(input);
    }, error => { this.ctx.storage.sql.exec("DELETE FROM seen WHERE key=?", key); logDiag(this.env, this.ctx, { event: "ingest_failed", thread, error, detail: { messageId: input.messageId, length: input.text.length } }); });
  }
  private enqueue(thread: string, op: () => Promise<void>, failed: (e: unknown) => void): void {
    const d = (this.deliveries.get(thread) ?? Promise.resolve()).then(op).catch(failed); this.deliveries.set(thread, d);
    this.ctx.waitUntil(d.finally(() => { if (this.deliveries.get(thread) === d) this.deliveries.delete(thread); }));
  }
  private loadSettings() { return this.settingsLoad ??= this.env.REGISTRY.getByName("main").settings().catch(e => { this.settingsLoad = undefined; throw e; }); }
  async reloadSettings() { this.settingsLoad = undefined; return (await this.loadSettings()).revision; }
  async threadList(): Promise<{ key: string; seenAt: number; name?: string }[]> {
    const rows = this.ctx.storage.sql.exec<{ key: string; seen_at: number }>("SELECT key, seen_at FROM threads ORDER BY seen_at DESC, key LIMIT 50").toArray();
    const names = await this.ctx.storage.get<GroupName>(rows.filter(r => r.key.startsWith("group:")).map(r => r.key));
    return rows.map(r => { const name = names.get(r.key)?.name; return { key: r.key, seenAt: r.seen_at, ...(name ? { name } : {}) }; });
  }
  releaseSendRule(scope: string) { return { released: this.rules.release(scope) }; }
  private groupName(groupId: string): Promise<string | undefined> {
    const existing = this.groupQueries.get(groupId); if (existing) return existing;
    const query = (async () => {
      const cached = await this.ctx.storage.get<GroupName>(`group:${groupId}`); if (cached && cached.expires > Date.now()) return cached.name || undefined;
      let name = cached?.name;
      try { const res = await this.call("get_group_info", { group_id: groupId }); if (isRecord(res) && typeof res.group_name === "string") name = cleanName(res.group_name); }
      catch { await this.ctx.storage.put(`group:${groupId}`, { name: name ?? "", expires: Date.now() + 60_000 } satisfies GroupName); return name; }
      await this.ctx.storage.put(`group:${groupId}`, { name: name ?? "", expires: Date.now() + 6 * 3600_000 } satisfies GroupName); return name;
    })();
    this.groupQueries.set(groupId, query); return query.finally(() => { this.groupQueries.delete(groupId); });
  }
  async deliver(input: AuthorizedQqIntent): Promise<Delivery> { if (!input.source) throw new Error("delivery_source_required"); return this.systemDeliver(input); }
  async systemDeliver(input: SystemQqIntent): Promise<Delivery> {
    const stored = this.ledger.create(input); if (stored.receipt.state !== "queued") return stored.receipt;
    const existing = this.sending.get(input.id); if (existing) return existing;
    const runKey = JSON.stringify([input.runId, scopeOf(input.target)]), prev = this.runSending.get(runKey);
    const pending = prev ? prev.catch(() => undefined).then(() => this.dispatch(input.id)) : this.dispatch(input.id);
    this.sending.set(input.id, pending); this.runSending.set(runKey, pending);
    return pending.finally(() => { if (this.sending.get(input.id) === pending) this.sending.delete(input.id); if (this.runSending.get(runKey) === pending) this.runSending.delete(runKey); });
  }
  delivery(id: string) { return this.ledger.get(id)?.receipt; }
  deliveryList(input: Parameters<DeliveryStore["list"]>[0] = {}) { return this.ledger.list(input); }
  cancelQueued(input: { thread: string; generation: number }) { return { cancelled: this.ledger.cancelQueued(input) }; }
  private async sourceValid(source: DeliverySource, target: Target): Promise<boolean> {
    const thread = this.env.THREAD.getByName(source.thread);
    if (!("validateDeliverySource" in thread) || typeof thread.validateDeliverySource !== "function") return false;
    try { return await thread.validateDeliverySource(source, target) === true; } catch { return false; }
  }
  private async dispatch(deliveryId: string): Promise<Delivery> {
    let stored = this.ledger.required(deliveryId); const input = stored.intent;
    if (!input || stored.receipt.state !== "queued" || !this.activeSocket()) return stored.receipt;
    try {
      const files = input.attachments?.filter(a => a.kind === "file") ?? [];
      if (files.length && (files.length !== 1 || input.attachments?.length !== 1 || input.text.trim() || input.atUserId)) return this.ledger.settle(deliveryId, "rejected", undefined, "file_delivery_requires_single_attachment");
      const media: { type: string; data: Record<string, string> }[] = [];
      for (const asset of input.attachments ?? []) {
        const expectedExtScope = `ext:${scopeOf(input.target)}`;
        const scopeAllowed = input.source && (asset.scope === input.source.thread || (input.source.thread === "owner" && asset.scope === expectedExtScope));
        if (!scopeAllowed) return this.ledger.settle(deliveryId, "rejected", undefined, "asset_scope_denied");
        const repo = new MediaRepository({ bucket: this.env.ASSETS, scope: asset.scope }), cur = await repo.get(asset.id);
        if (!cur || cur.ref.sha256 !== asset.sha256 || cur.ref.kind !== asset.kind || cur.ref.bytes !== asset.bytes || cur.ref.mime !== asset.mime || cur.ref.name !== asset.name) return this.ledger.settle(deliveryId, "rejected", undefined, "asset_reference_mismatch");
        media.push({ type: asset.kind === "audio" ? "record" : asset.kind, data: { file: await repo.issueUrl(asset.id, this.env.PUBLIC_ORIGIN, 300) } });
      }
      const ops = (await this.env.REGISTRY.getByName("main").opsSettings()).value;
      if (input.purpose === "owner_alert" && (!ops.alertOwner || input.target.kind !== "private" || !ownerIds(this.env).includes(input.target.userId))) return this.ledger.settle(deliveryId, "rejected", undefined, "owner_alert_disabled");
      const limits = ops.sendLimits, selfId = await this.ctx.storage.get<string>("selfId");
      if (input.source && !(await this.sourceValid(input.source, input.target))) return this.ledger.settle(deliveryId, "rejected", undefined, "delivery_source_revoked");
      stored = this.ledger.required(deliveryId); if (stored.receipt.state !== "queued") return stored.receipt;
      const socket = this.activeSocket(); if (!socket) return stored.receipt;
      const attachment = socket.deserializeAttachment() as Attachment | null; if (!attachment) return stored.receipt;
      const rejected = this.rules.accept(scopeOf(input.target), input.text || `[附件:${input.attachments?.map(a => a.sha256).join(",")}]`, Date.now(), limits);
      if (rejected) { logDiag(this.env, this.ctx, { level: "warn", event: "qq_send_rule_rejected", code: "send_rule", detail: { scope: scopeOf(input.target) } }); return this.ledger.settle(deliveryId, "rejected", undefined, `send_rule: ${rejected}`); }
      const echo = crypto.randomUUID(); stored = this.ledger.begin(deliveryId, echo, attachment.id, input.target, selfId);
      if (stored.receipt.state !== "sending") return stored.receipt;
      const message = [...(stored.mention && input.atUserId ? [{ type: "at", data: { qq: input.atUserId } }] : []), ...(input.text ? [{ type: "text", data: { text: input.text } }] : []), ...media];
      const target = input.target.kind === "group" ? { group_id: input.target.groupId } : { user_id: input.target.userId };
      const file = files[0], action = file ? (input.target.kind === "group" ? "upload_group_file" : "upload_private_file") : (input.target.kind === "group" ? "send_group_msg" : "send_private_msg");
      try {
        const result = await this.call(action, file ? { ...target, file: media[0]?.data.file, name: file.name } : { ...target, message }, echo);
        const receipt = this.ledger.required(deliveryId).receipt; if (receipt.state !== "sending") return receipt;
        const messageId = isRecord(result) ? id(result.message_id) : "";
        if (messageId || file) return this.ledger.settle(deliveryId, "sent", messageId || undefined);
        logDiag(this.env, this.ctx, { level: "warn", event: "qq_delivery_unknown", code: "missing_message_id", detail: { deliveryId, action } });
        return this.ledger.settle(deliveryId, "unknown", undefined, "onebot_failed: 回执缺少消息 ID，请先核实，不要重试");
      } catch (error) {
        const receipt = this.ledger.required(deliveryId).receipt; if (receipt.state !== "sending") return receipt;
        logDiag(this.env, this.ctx, { level: "warn", event: "qq_delivery_unknown", error, detail: { deliveryId, action } });
        return this.ledger.settle(deliveryId, "unknown", undefined, error instanceof Error ? error.message : "onebot_unknown");
      }
    } catch (error) { const receipt = this.ledger.required(deliveryId).receipt; return receipt.state === "queued" ? this.ledger.settle(deliveryId, "failed", undefined, error instanceof Error ? error.message : "delivery_failed") : receipt; }
  }
  async reconcile(deliveryId: string): Promise<Delivery> {
    const stored = this.ledger.required(deliveryId);
    if (stored.receipt.state !== "unknown" || !stored.intent || stored.intent.attachments?.length) return stored.receipt;
    const input = stored.intent, selfId = stored.senderId, attemptedAt = stored.attemptedAt; if (!selfId || attemptedAt === null) return stored.receipt;
    const target = input.target, result = await this.call(target.kind === "group" ? "get_group_msg_history" : "get_friend_msg_history", target.kind === "group" ? { group_id: target.groupId, count: 100 } : { user_id: target.userId, count: 100 });
    if (!isRecord(result) || !Array.isArray(result.messages)) return stored.receipt;
    const matches = result.messages.filter((row: unknown) => {
      if (!isRecord(row) || id(row.user_id) !== selfId || !id(row.message_id) || typeof row.time !== "number" || !Array.isArray(row.message)) return false;
      const at = row.time * 1000; if (at < attemptedAt - 1000 || at > attemptedAt + 15000) return false;
      if (target.kind === "group" ? id(row.group_id) !== target.groupId : id(row.target_id || row.peer_id || row.user_id) !== target.userId) return false;
      return JSON.stringify(row.message) === JSON.stringify([...(stored.mention && input.atUserId ? [{ type: "at", data: { qq: input.atUserId } }] : []), { type: "text", data: { text: input.text } }]);
    });
    const siblings = this.ledger.list({ limit: 200 }).filter(r => r.id !== deliveryId && r.createdAt >= stored.receipt.createdAt - 30000 && r.createdAt <= stored.receipt.updatedAt + 30000).some(r => { const o = this.ledger.required(r.id).intent; return JSON.stringify(o?.target) === JSON.stringify(target) && o?.text === input?.text; });
    const match = matches[0];
    return matches.length === 1 && !siblings && isRecord(match) ? this.ledger.settle(deliveryId, "sent", id(match.message_id)) : stored.receipt;
  }
  async chats(refresh = false): Promise<{ target: Target; name: string }[]> {
    const cached = await this.ctx.storage.get<{ expires: number; items: { target: Target; name: string }[] }>("qq_chats");
    if (cached && cached.expires > Date.now() && !refresh) return cached.items;
    const items: { target: Target; name: string }[] = [];
    for (const kind of ["friend", "group"] as const) {
      const result = await this.call(kind === "friend" ? "get_friend_list" : "get_group_list", {}); if (!Array.isArray(result)) continue;
      for (const row of result) {
        if (!isRecord(row)) continue;
        const key = id(kind === "friend" ? row.user_id : row.group_id); if (!key) continue;
        items.push({ target: kind === "friend" ? { kind: "private", userId: key } : { kind: "group", groupId: key }, name: cleanName(String(kind === "friend" ? row.remark || row.nickname || key : row.group_name || key)) });
      }
    }
    await this.ctx.storage.put("qq_chats", { expires: Date.now() + 300000, items }); return items;
  }
  getMessage(messageId: string) { if (!/^-?\d{1,20}$/.test(messageId)) throw new Error("invalid_message_id"); return this.call("get_msg", { message_id: messageId }); }
  async getFileAttachment(file: string): Promise<{ bytes: Uint8Array; name: string } | string> {
    this.validMediaFile(file); const r = await this.call("get_file", { file });
    if (!isRecord(r) || typeof r.base64 !== "string") return this.mediaUrl(r, "napcat_file_content_missing");
    const bytes = decodeMediaContent(r.base64, "invalid_file_content"), size = r.file_size;
    if ((typeof size === "number" || typeof size === "string" && /^\d+$/.test(size)) && Number(size) !== bytes.byteLength) throw new Error("invalid_file_content");
    return { bytes, name: typeof r.file_name === "string" && r.file_name || "file" };
  }
  async getImage(file: string): Promise<{ bytes: Uint8Array; name: string }> {
    this.validMediaFile(file); const r = await this.call("get_image", { file });
    if (!isRecord(r) || typeof r.base64 !== "string" || !r.base64) throw new Error("napcat_image_content_missing");
    const bytes = decodeMediaContent(r.base64, "invalid_image_content"); if (!imageMime(bytes)) throw new Error("unsupported_image");
    return { bytes, name: typeof r.file_name === "string" && r.file_name || "image" };
  }
  getRecord(file: string) { this.validMediaFile(file); return this.call("get_record", { file, out_format: "mp3" }).then(r => this.mediaUrl(r)); }
  getFile(file: string) { this.validMediaFile(file); return this.call("get_file", { file }).then(r => this.mediaUrl(r)); }
  private validMediaFile(file: string) { if (!file || file.length > 8192 || /[\x00-\x1f\x7f]/.test(file)) throw new Error("invalid_media_reference"); }
  private mediaUrl(result: unknown, missing = "media_url_unavailable"): string { if (isRecord(result) && typeof result.url === "string") try { const u = new URL(result.url); if ((u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password) return u.href; } catch {} throw new Error(missing); }
  private async connected(): Promise<void> {
    const at = await this.ctx.storage.get<number>("disconnectedAt"); await this.ctx.storage.delete("disconnectedAt");
    const min = at !== undefined && Date.now() - at >= 300000 ? Math.ceil((Date.now() - at) / 60000) : undefined;
    await this.env.REGISTRY.getByName("main").resolveAlert("qq_disconnect", "bridge", "qq", min !== undefined ? { notifyRecovery: true, episode: `recovered:${at}`, summary: `QQ 连接已恢复；此前中断约 ${min} 分钟。` } : undefined);
    notifyAdmin(this.env, this.ctx, { topics: ["health"] });
    await this.tick();
  }
  async tick(): Promise<void> {
    this.ledger.prune();
    if (!this.activeSocket()) {
      let at = await this.ctx.storage.get<number>("disconnectedAt"); if (at === undefined) { at = Date.now(); await this.ctx.storage.put("disconnectedAt", at); }
      if (Date.now() - at >= 300000) await this.env.REGISTRY.getByName("main").recordAlert({ kind: "qq_disconnect", scope: "bridge", episode: String(at), origin: "qq", message: "QQ 连接已中断超过五分钟，请检查 NapCat 与网络。" });
      return;
    }
    for (const row of this.ledger.list({ state: "queued", limit: 20 })) { const stored = this.ledger.required(row.id); if (stored.intent) await this.systemDeliver(stored.intent); }
  }
  private async call(action: string, params: object, requestedEcho?: string): Promise<unknown> {
    const socket = this.activeSocket(); if (!socket) throw channelDown();
    const echo = requestedEcho ?? crypto.randomUUID(); let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const mediaRead = MEDIA_READ_ACTIONS.has(action); this.pending.set(echo, { socket, resolve, reject, mediaRead });
        timer = setTimeout(() => reject(new Error(mediaRead ? "onebot_timeout" : "onebot_timeout: API 结果不确定，请先核实，不要重试")), 15_000);
        socket.send(JSON.stringify({ action, params, echo }));
      });
    } finally { if (timer !== undefined) clearTimeout(timer); this.pending.delete(echo); }
  }
  async status() {
    return { connected: this.activeSocket() !== undefined, selfId: await this.ctx.storage.get<string>("selfId"), ignored: await this.ctx.storage.get<number>("ignored") ?? 0,
      threads: this.ctx.storage.sql.exec<{ key: string }>("SELECT key FROM threads ORDER BY seen_at DESC, key LIMIT 50").toArray().map(r => r.key), deliveryStorage: this.ledger.stats(), sendRules: this.rules.breakers() };
  }
  threadKeys() { return this.ctx.storage.sql.exec<{ key: string }>("SELECT key FROM threads ORDER BY key").toArray().map(r => r.key); }
  private disconnect(socket: WebSocket): void {
    const a = socket.deserializeAttachment() as Attachment | null; if (a) socket.serializeAttachment({ ...a, active: false });
    if (a?.active) { this.ctx.waitUntil(this.ctx.storage.put("disconnectedAt", Date.now())); notifyAdmin(this.env, this.ctx, { topics: ["health"] }); }
    for (const p of this.pending.values()) if (p.socket === socket) p.reject(new Error(p.mediaRead ? "onebot_disconnected" : "onebot_disconnected: API 结果不确定，请先核实，不要重试"));
  }
  override webSocketClose(socket: WebSocket, code: number) { if (this.peerWatch.owns(socket)) return this.peerWatch.disconnect(socket); if (this.reverse.owns(socket)) return this.reverse.disconnect(socket); this.disconnect(socket); socket.close(code === 1005 || code === 1006 ? 1000 : code); }
  override webSocketError(socket: WebSocket) { if (this.peerWatch.owns(socket)) return this.peerWatch.disconnect(socket); if (this.reverse.owns(socket)) return this.reverse.disconnect(socket); this.disconnect(socket); socket.close(1011, "websocket error"); }
}
