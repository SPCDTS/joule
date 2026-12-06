import { Check } from "typebox/value";
import { EmailMessage } from "cloudflare:email";
import type { Env } from "../env";
import { buildMime } from "../shared/mime";
import { sha256Hex } from "../shared/hash";
import { SendDraft, type MailSummary } from "./model";
import { ensureRoute, routingConfigured } from "./routing";
import { rawKey, type Incoming } from "./messages";

const rejectedSend = new Set([
  "E_RECIPIENT_PLAN_RESTRICTED", "E_RECIPIENT_SUPPRESSED", "E_RECIPIENT_NOT_ALLOWED",
  "E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_EMAIL_SENDING_NOT_READY", "E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED", "E_ACCOUNT_SUSPENDED",
  "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_CONTENT_TOO_LARGE", "E_DELIVERY_FAILED",
]);
const fields = "seq,id,mailbox,sender,recipient,reply_to AS replyTo,subject,at,status";
export class MailStore {
  private readonly creates = new Map<string, Promise<string>>();
  private readonly sends = new Map<string, Promise<MailSummary>>();
  constructor(private sql: SqlStorage, private env: Env) {
    sql.exec("CREATE TABLE IF NOT EXISTS mail_address(address TEXT PRIMARY KEY);" +
      "CREATE TABLE IF NOT EXISTS mail_message(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, mailbox TEXT NOT NULL, sender TEXT NOT NULL," +
      "recipient TEXT NOT NULL,reply_to TEXT NOT NULL DEFAULT '',subject TEXT NOT NULL,at INTEGER NOT NULL,status TEXT NOT NULL,message_id TEXT NOT NULL,fingerprint TEXT,notified INTEGER DEFAULT 0);" +
      "CREATE INDEX IF NOT EXISTS mail_by_box ON mail_message(mailbox,seq)");
  }
  settings() {
    const addresses = this.sql.exec<{address:string}>("SELECT address FROM mail_address ORDER BY address").toArray().map(r => r.address);
    return { domain: this.env.MAIL_DOMAIN ?? "", configured: routingConfigured(this.env), addresses };
  }
  has(address: string) { return !!this.sql.exec("SELECT 1 FROM mail_address WHERE address=?", address).toArray().length; }
  create(local: string) {
    const running = this.creates.get(local);
    if (running) return running;
    const task = ensureRoute(this.env, local).then(address => {
      this.sql.exec("INSERT OR IGNORE INTO mail_address VALUES(?)", address);
      return address;
    }).finally(() => this.creates.delete(local));
    this.creates.set(local, task);
    return task;
  }
  receive(m: Incoming) {
    if (!this.has(m.mailbox)) throw new Error("mail_unknown_address");
    this.sql.exec("INSERT OR IGNORE INTO mail_message(id,mailbox,sender,recipient,reply_to,subject,at,status,message_id) VALUES(?,?,?,?,?,?,?,'received',?)",
      m.id, m.mailbox, m.sender, m.mailbox, m.replyTo, m.subject, Date.now(), m.messageId);
    return this.sql.exec<{notified:number}>("SELECT notified FROM mail_message WHERE id=?", m.id).one().notified === 0;
  }
  markNotified(id: string) { this.sql.exec("UPDATE mail_message SET notified=1 WHERE id=?", id); }
  list(address: string, before = Number.MAX_SAFE_INTEGER) {
    const messages = this.sql.exec<MailSummary>("SELECT " + fields + " FROM mail_message WHERE mailbox=? AND seq<? ORDER BY seq DESC LIMIT 11", address, before).toArray();
    return { messages: messages.slice(0, 10), next: messages.length > 10 ? messages[9].seq : null };
  }
  message(id: string) {
    return this.sql.exec<MailSummary>("SELECT " + fields + " FROM mail_message WHERE id=?", id).toArray()[0] ?? null;
  }
  async send(draft: SendDraft) {
    if (!Check(SendDraft, draft) || !this.has(draft.from) || !this.env.MAILER) throw new Error("mail_invalid");
    const id = sha256Hex(JSON.stringify(["out", draft.from, draft.idempotencyKey]));
    const messageId = "<" + id + "@" + draft.from.split("@")[1] + ">";
    let reply;
    if (draft.replyToId) {
      const original = this.sql.exec<{message_id:string;reply_to:string}>("SELECT message_id,reply_to FROM mail_message WHERE id=? AND mailbox=? AND status='received'", draft.replyToId, draft.from).toArray()[0];
      if (!original || original.reply_to.toLowerCase() !== draft.to.toLowerCase()) throw new Error("mail_invalid_reply");
      draft = { ...draft, to: original.reply_to };
      if (original.message_id) reply = { messageId: original.message_id, subject: "", references: "" };
    }
    const mime = buildMime(draft, reply);
    const fingerprint = sha256Hex(JSON.stringify([draft.to, draft.subject, draft.text, draft.replyToId ?? ""]));
    this.sql.exec("INSERT OR IGNORE INTO mail_message(id,mailbox,sender,recipient,subject,at,status,message_id,fingerprint) VALUES(?,?,?,?,?,?,'preparing',?,?)",
      id, draft.from, draft.from, draft.to, draft.subject, Date.now(), messageId, fingerprint);
    const existing = this.sql.exec<{fingerprint:string;status:string;at:number}>("SELECT fingerprint,status,at FROM mail_message WHERE id=?", id).one();
    if (existing.fingerprint !== fingerprint) throw new Error("mail_key_conflict");
    const pending = this.sends.get(id);
    if (pending) return pending;
    if (existing.status !== "preparing") return this.message(id)!;
    const raw = "From: " + draft.from + "\r\nDate: " + new Date(existing.at).toUTCString() + "\r\nMessage-ID: " + messageId + "\r\n" + mime;
    const task = this.dispatch(id, draft, messageId, raw, this.env.MAILER).finally(() => this.sends.delete(id));
    this.sends.set(id, task);
    return task;
  }
  private async dispatch(id: string, draft: SendDraft, messageId: string, raw: string, mailer: SendEmail) {
    await this.env.ASSETS.put(rawKey(id), raw).catch(() => { throw new Error("mail_archive_unavailable"); });
    // 先持久化发送占位；两次并发调用或中途中断后，只允许一个调用越过外部投递边界。
    if (this.sql.exec("UPDATE mail_message SET status='unknown' WHERE id=? AND status='preparing'", id).rowsWritten) {
      try {
        const accepted = await mailer.send(new EmailMessage(draft.from, draft.to, raw));
        this.sql.exec("UPDATE mail_message SET status='sent',message_id=? WHERE id=?", accepted?.messageId || messageId, id);
      } catch (error) {
        const code = error instanceof Error && "code" in error ? String(error.code) : "";
        if (rejectedSend.has(code)) this.sql.exec("UPDATE mail_message SET status='rejected' WHERE id=?", id);
      }
    }
    return this.message(id)!;
  }
}
