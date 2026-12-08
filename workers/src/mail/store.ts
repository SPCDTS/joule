import { EmailMessage } from "cloudflare:email";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { Env } from "../env";
import { sha256Hex } from "../shared/hash";
import { buildMime } from "../shared/mime";
import { rawKey, type Incoming } from "./messages";
import { LocalPart, SendDraft, type MailSummary } from "./model";

const Rule = Type.Object({ enabled: Type.Optional(Type.Boolean()), actions: Type.Array(Type.Object({ type: Type.String(), value: Type.Optional(Type.Array(Type.String())) })), matchers: Type.Array(Type.Object({ type: Type.String(), field: Type.Optional(Type.String()), value: Type.Optional(Type.String()) })) });
const Page = Type.Object({ success: Type.Literal(true), result: Type.Array(Rule) }), Created = Type.Object({ success: Type.Literal(true), result: Rule });
export const routingConfigured = (env: Env) => !!(env.MAIL_ROUTING_TOKEN && /^[a-f0-9]{32}$/.test(env.MAIL_ZONE_ID ?? "") && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(env.MAIL_DOMAIN ?? "") && env.MAIL_WORKER && env.MAILER);
export async function ensureRoute(env: Env, local: string) {
  if (!Check(LocalPart, local)) throw new Error("mail_invalid");
  if (!routingConfigured(env)) throw new Error("mail_unconfigured");
  const address = local + "@" + env.MAIL_DOMAIN; if (address.length > 90) throw new Error("mail_address_too_long");
  const endpoint = "https://api.cloudflare.com/client/v4/zones/" + env.MAIL_ZONE_ID + "/email/routing/rules";
  const headers = { Authorization: "Bearer " + env.MAIL_ROUTING_TOKEN, "Content-Type": "application/json" };
  const request = async (url: string, init?: RequestInit) => {
    let response: Response; try { response = await fetch(url, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(10_000) }); } catch { throw new Error("mail_route_unavailable"); }
    if (!response.ok) throw new Error(response.status === 403 || response.status === 401 ? "mail_route_permission" : "mail_route_unavailable");
    return response.json();
  };
  const owned = (r: Static<typeof Rule>) => r.enabled === true && r.matchers.length === 1 && r.actions.length === 1 && r.actions[0].type === "worker" && r.actions[0].value?.length === 1 && r.actions[0].value[0] === env.MAIL_WORKER;
  let found = false;
  for (let page = 1; page <= 100; page++) {
    const data = await request(endpoint + "?per_page=50&page=" + page); if (!Check(Page, data)) throw new Error("mail_route_unavailable");
    for (const rule of data.result) { if (!rule.matchers.some(m => m.type === "literal" && m.field === "to" && m.value?.toLowerCase() === address)) continue; if (!owned(rule)) throw new Error("mail_address_taken"); found = true; }
    if (data.result.length < 50) {
      if (found) return address;
      const result = await request(endpoint, { method: "POST", body: JSON.stringify({ name: "Joule " + address, enabled: true, actions: [{ type: "worker", value: [env.MAIL_WORKER] }], matchers: [{ type: "literal", field: "to", value: address }] }) });
      if (!Check(Created, result) || !owned(result.result) || result.result.matchers[0].value !== address) throw new Error("mail_route_unavailable");
      return address;
    }
  }
  throw new Error("mail_route_unavailable");
}

const rejectedSend = new Set(["E_RECIPIENT_PLAN_RESTRICTED", "E_RECIPIENT_SUPPRESSED", "E_RECIPIENT_NOT_ALLOWED", "E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED", "E_EMAIL_SENDING_NOT_READY", "E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED", "E_ACCOUNT_SUSPENDED", "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_CONTENT_TOO_LARGE", "E_DELIVERY_FAILED"]);
const fields = "seq,id,mailbox,sender,recipient,reply_to AS replyTo,subject,at,status";
export class MailStore {
  private readonly creates = new Map<string, Promise<string>>();
  private readonly sends = new Map<string, Promise<MailSummary>>();
  constructor(private sql: SqlStorage, private env: Env) {
    sql.exec("CREATE TABLE IF NOT EXISTS mail_address(address TEXT PRIMARY KEY);CREATE TABLE IF NOT EXISTS mail_message(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, mailbox TEXT NOT NULL, sender TEXT NOT NULL,recipient TEXT NOT NULL,reply_to TEXT NOT NULL DEFAULT '',subject TEXT NOT NULL,at INTEGER NOT NULL,status TEXT NOT NULL,message_id TEXT NOT NULL,fingerprint TEXT,notified INTEGER DEFAULT 0);CREATE INDEX IF NOT EXISTS mail_by_box ON mail_message(mailbox,seq)");
    const cols = sql.exec<{ name: string }>("PRAGMA table_info(mail_message)").toArray().map(c => c.name);
    if (!cols.includes("envelope_from")) sql.exec("ALTER TABLE mail_message ADD COLUMN envelope_from TEXT NOT NULL DEFAULT ''");
  }
  settings() { return { domain: this.env.MAIL_DOMAIN ?? "", configured: routingConfigured(this.env), addresses: this.sql.exec<{ address: string }>("SELECT address FROM mail_address ORDER BY address").toArray().map(r => r.address) }; }
  has(address: string) { return !!this.sql.exec("SELECT 1 FROM mail_address WHERE address=?", address).toArray().length; }
  create(local: string) {
    const running = this.creates.get(local); if (running) return running;
    const task = ensureRoute(this.env, local).then(a => { this.sql.exec("INSERT OR IGNORE INTO mail_address VALUES(?)", a); return a; }).finally(() => this.creates.delete(local));
    this.creates.set(local, task); return task;
  }
  receive(m: Incoming) {
    if (!this.has(m.mailbox)) throw new Error("mail_unknown_address");
    this.sql.exec("INSERT OR IGNORE INTO mail_message(id,mailbox,sender,recipient,reply_to,envelope_from,subject,at,status,message_id) VALUES(?,?,?,?,?,?,?,?,'received',?)", m.id, m.mailbox, m.sender, m.mailbox, m.replyTo, m.envelopeFrom ?? "", m.subject, Date.now(), m.messageId);
    return this.sql.exec<{ notified: number }>("SELECT notified FROM mail_message WHERE id=?", m.id).one().notified === 0;
  }
  markNotified(id: string) { this.sql.exec("UPDATE mail_message SET notified=1 WHERE id=?", id); }
  list(address: string, before = Number.MAX_SAFE_INTEGER) {
    const messages = this.sql.exec<MailSummary>("SELECT " + fields + " FROM mail_message WHERE mailbox=? AND seq<? ORDER BY seq DESC LIMIT 11", address, before).toArray();
    return { messages: messages.slice(0, 10), next: messages.length > 10 ? messages[9].seq : null };
  }
  message(id: string) { return this.sql.exec<MailSummary>("SELECT " + fields + " FROM mail_message WHERE id=?", id).toArray()[0] ?? null; }
  async send(draft: SendDraft) {
    if (!Check(SendDraft, draft) || !this.has(draft.from) || !this.env.MAILER) throw new Error("mail_invalid");
    const id = sha256Hex(JSON.stringify(["out", draft.from, draft.idempotencyKey])), messageId = "<" + id + "@" + draft.from.split("@")[1] + ">";
    let reply;
    if (draft.replyToId) {
      const orig = this.sql.exec<{ message_id: string; sender: string; reply_to: string; envelope_from: string }>("SELECT message_id,sender,reply_to,envelope_from FROM mail_message WHERE id=? AND mailbox=? AND status='received'", draft.replyToId, draft.from).toArray()[0];
      const allowed = orig ? [orig.envelope_from, orig.sender, orig.reply_to].filter(Boolean).map(a => a.toLowerCase()) : [];
      if (!orig || !allowed.includes(draft.to.toLowerCase())) throw new Error("mail_invalid_reply");
      if (orig.message_id) reply = { messageId: orig.message_id, subject: "", references: "" };
    }
    const mime = buildMime(draft, reply), fingerprint = sha256Hex(JSON.stringify([draft.to, draft.subject, draft.text, draft.replyToId ?? ""]));
    this.sql.exec("INSERT OR IGNORE INTO mail_message(id,mailbox,sender,recipient,subject,at,status,message_id,fingerprint) VALUES(?,?,?,?,?,?,'preparing',?,?)", id, draft.from, draft.from, draft.to, draft.subject, Date.now(), messageId, fingerprint);
    const existing = this.sql.exec<{ fingerprint: string; status: string; at: number }>("SELECT fingerprint,status,at FROM mail_message WHERE id=?", id).one();
    if (existing.fingerprint !== fingerprint) throw new Error("mail_key_conflict");
    const pending = this.sends.get(id); if (pending) return pending;
    if (existing.status !== "preparing") return this.message(id)!;
    const raw = "From: " + draft.from + "\r\nDate: " + new Date(existing.at).toUTCString() + "\r\nMessage-ID: " + messageId + "\r\nX-Joule-Loop: 1\r\n" + mime;
    const task = this.dispatch(id, draft, messageId, raw, this.env.MAILER).finally(() => this.sends.delete(id));
    this.sends.set(id, task); return task;
  }
  private async dispatch(id: string, draft: SendDraft, messageId: string, raw: string, mailer: SendEmail) {
    await this.env.ASSETS.put(rawKey(id), raw).catch(() => { throw new Error("mail_archive_unavailable"); });
    if (this.sql.exec("UPDATE mail_message SET status='unknown' WHERE id=? AND status='preparing'", id).rowsWritten) {
      try { const accepted = await mailer.send(new EmailMessage(draft.from, draft.to, raw)); this.sql.exec("UPDATE mail_message SET status='sent',message_id=? WHERE id=?", accepted?.messageId || messageId, id); }
      catch (e) { const code = e instanceof Error && "code" in e ? String(e.code) : ""; if (rejectedSend.has(code)) this.sql.exec("UPDATE mail_message SET status='rejected' WHERE id=?", id); }
    }
    return this.message(id)!;
  }
}
