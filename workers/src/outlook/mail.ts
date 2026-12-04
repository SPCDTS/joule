import { Type } from "typebox";
import { Check } from "typebox/value";
import { type ExternalEvent, type PollResult } from "../events/model";
import { readBoundedJson } from "../shared/http-body";
import { sha256Hex } from "../shared/hash";
import { graph, OutlookAuth } from "./auth";
import { MessageId, NewMail, Reply, type Outgoing } from "./model";

const folder = graph + "/v1.0/me/mailFolders/inbox/messages/delta";
const initial = folder + "?changeType=created&$select=id,from,subject,receivedDateTime,bodyPreview,isDraft";
const Link = Type.String({ minLength: 1, maxLength: 32768 });
const Cursor = Type.Object({ link: Link, since: Type.Number(), round: Type.Number(), baseline: Type.Boolean() });
const optionalText = Type.Optional(Type.Union([Type.String(), Type.Null()]));
const emailAddress = Type.Object({ address: optionalText });
const sender = Type.Object({ emailAddress: Type.Optional(Type.Union([Type.Null(), emailAddress])) });
const tombstone = Type.Object({ "@removed": Type.Unknown() });
const Message = Type.Object({
  id: MessageId, subject: optionalText, bodyPreview: optionalText,
  receivedDateTime: optionalText, isDraft: Type.Optional(Type.Boolean()),
  from: Type.Optional(Type.Union([Type.Null(), sender])),
  body: Type.Optional(Type.Object({ content: Type.String() })),
});
const Page = Type.Object({ value: Type.Array(Type.Unknown()), "@odata.nextLink": Type.Optional(Link), "@odata.deltaLink": Type.Optional(Link) });

function graphUrl(link: string) {
  const url = new URL(link);
  if (url.origin !== graph || !url.pathname.startsWith("/v1.0/") || url.username || url.password || url.hash) throw new Error("outlook_response");
  return url.href;
}
const statusCode = (code: number) => code === 400 || code === 413 ? "outlook_input" : code === 401 ? "outlook_reauthorize" : code === 403 ? "outlook_permissions"
  : code === 404 ? "outlook_missing" : code === 429 ? "outlook_quota" : "outlook_upstream";

export class OutlookMail {
  constructor(private sql: SqlStorage, private auth: OutlookAuth, private warnSkipped: (count: number) => void) {
    sql.exec("CREATE TABLE IF NOT EXISTS outlook_sends (key TEXT PRIMARY KEY, digest TEXT NOT NULL, accepted INTEGER NOT NULL, accepted_at INTEGER)");
    if (!sql.exec<{name:string}>("PRAGMA table_info(outlook_sends)").toArray().some(col => col.name === "accepted_at")) {
      sql.exec("ALTER TABLE outlook_sends ADD COLUMN accepted_at INTEGER");
      sql.exec("UPDATE outlook_sends SET accepted_at=? WHERE accepted=1", Date.now());
    }
    sql.exec("CREATE INDEX IF NOT EXISTS outlook_sends_expiry ON outlook_sends(accepted_at) WHERE accepted=1");
  }
  private async get(link: string, prefer: string, signal?: AbortSignal) {
    const url = graphUrl(link), timeout = AbortSignal.timeout(15_000);
    const request = (token: string) => fetch(url, { redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: "Bearer " + token, Prefer: prefer } });
    const token = await this.auth.access(), response = await request(token);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    return request(await this.auth.access(token));
  }
  async poll(cursor: string | null, limit: number, signal: AbortSignal): Promise<PollResult> {
    const state: unknown = cursor ? JSON.parse(cursor) : { link: initial, since: this.auth.since, round: Date.now(), baseline: true };
    if (!Check(Cursor, state)) throw new Error("outlook_response");
    const pageSize = state.baseline ? 200 : Math.min(50, limit);
    const response = await this.get(state.link, 'IdType="ImmutableId", odata.maxpagesize=' + pageSize, signal);
    if (!response.ok) {
      const problem = response.status >= 400 && response.status < 500
        ? await readBoundedJson(response, { maxBytes: 16384 }).catch(() => null) : null;
      await response.body?.cancel();
      const expired = Check(Type.Object({ error: Type.Object({ code: Type.String() }) }), problem)
        && problem.error.code.toLowerCase() === "syncstatenotfound";
      if (state.link !== initial && (response.status === 410 || expired))
        return { cursor: JSON.stringify({ ...state, link: initial, baseline: true, round: Date.now() }), events: [], more: true, reset: true };
      throw new Error(statusCode(response.status));
    }
    const page = await readBoundedJson(response, { maxBytes: 2 * 1024 * 1024 });
    if (!Check(Page, page)) throw new Error("outlook_response");
    const next = page["@odata.nextLink"], link = next ?? page["@odata.deltaLink"];
    if (!link) throw new Error("outlook_response");
    const events: ExternalEvent[] = [];
    let skipped = 0;
    for (const item of page.value) {
      if (Check(tombstone, item)) continue;
      if (!Check(Message, item)) { skipped++; continue; }
      if (item.isDraft) continue;
      const occurredAt = Date.parse(item.receivedDateTime ?? "");
      if (!Number.isFinite(occurredAt)) { skipped++; continue; }
      if (state.baseline && occurredAt < state.since) continue;
      events.push({ source: "outlook", externalId: item.id, ref: item.id, occurredAt, actor: item.from?.emailAddress?.address ?? "",
        kind: "mail.received", title: item.subject || "（无主题）", summary: item.bodyPreview ?? "", labels: ["INBOX"] });
    }
    if (skipped) this.warnSkipped(skipped);
    const checkpoint = { link: graphUrl(link), since: next ? state.since : state.round,
      round: next ? state.round : Date.now(), baseline: !!next && state.baseline };
    return { cursor: JSON.stringify(checkpoint), events, more: !!next, reset: false };
  }
  async read(id: string) {
    if (!Check(MessageId, id)) throw new Error("outlook_input");
    const response = await this.get(graph + "/v1.0/me/messages/" + encodeURIComponent(id) + "?$select=id,from,subject,receivedDateTime,body", 'IdType="ImmutableId", outlook.body-content-type="text"');
    if (!response.ok) { await response.body?.cancel(); throw new Error(statusCode(response.status)); }
    const mail = await readBoundedJson(response, { maxBytes: 4 * 1024 * 1024 });
    if (!Check(Message, mail) || !mail.body) throw new Error("outlook_response");
    return JSON.stringify({ id, from: mail.from?.emailAddress?.address, subject: mail.subject, at: mail.receivedDateTime, text: mail.body.content.slice(0, 8000) });
  }
  async send(mail: Outgoing) {
    if (!Check(NewMail, mail) && !Check(Reply, mail)) throw new Error("outlook_input");
    const reply = "replyToId" in mail;
    const path = reply ? "messages/" + encodeURIComponent(mail.replyToId) + "/reply" : "sendMail";
    const payload = JSON.stringify(reply ? { comment: mail.text } : { message: { subject: mail.subject,
      body: { contentType: "Text", content: mail.text }, toRecipients: [{ emailAddress: { address: mail.to } }] } });
    const digest = sha256Hex(JSON.stringify([path, payload])), key = mail.idempotencyKey;
    const token = await this.auth.access();
    // 先落库占位。即使在 Graph 受理后断线或 DO 重启，重复调用也不会再次发信。
    if (!this.sql.exec("INSERT OR IGNORE INTO outlook_sends(key,digest,accepted) VALUES(?,?,0)", key, digest).rowsWritten) {
      const prior = this.sql.exec<{digest:string;accepted:number}>("SELECT digest,accepted FROM outlook_sends WHERE key=?", key).one();
      if (prior.digest !== digest) throw new Error("outlook_conflict");
      if (!prior.accepted) throw new Error("outlook_unknown");
      return "Outlook 已受理发送（此前已提交）。";
    }
    const post = async (access: string) => {
      try {
        return await fetch(graph + "/v1.0/me/" + path, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(15_000),
          headers: { Authorization: "Bearer " + access, Prefer: 'IdType="ImmutableId"', "Content-Type": "application/json" }, body: payload });
      } catch { throw new Error("outlook_unknown"); }
    };
    let r = await post(token);
    if (r.status === 401) {
      await r.body?.cancel();
      let fresh: string;
      try { fresh = await this.auth.access(token); }
      catch (error) {
        // Graph 明确拒收了第一份请求，换发失败时没有待核实的邮件。
        this.sql.exec("DELETE FROM outlook_sends WHERE key=?", key);
        throw error;
      }
      r = await post(fresh);
    }
    if (r.status === 202) {
      this.sql.exec("UPDATE outlook_sends SET accepted=1,accepted_at=? WHERE key=?", Date.now(), key);
      return "Outlook 已受理发送，可在该邮箱的已发送邮件中查看。";
    }
    await r.body?.cancel();
    if ([400, 401, 403, 404, 413, 429].includes(r.status)) {
      this.sql.exec("DELETE FROM outlook_sends WHERE key=?", key);
      throw new Error(statusCode(r.status));
    }
    throw new Error("outlook_unknown");
  }
}
