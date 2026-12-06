import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import type { PollResult } from "../events/model";
import { htmlText } from "../shared/html";
import { BodyLimitError, readBoundedBytes } from "../shared/http-body";
import { buildMime as buildRawMime, MimeInputError, singleLine, type MailDraft, type ReplyHeaders } from "../shared/mime";

export type GmailErrorKind = "auth" | "permission" | "quota" | "network" | "response" | "timeout" | "upstream" | "not_found" | "input";
export class GmailError extends Error { constructor(readonly kind: GmailErrorKind) { super(kind); } }
export const errorKind = (error: unknown): GmailErrorKind => error instanceof GmailError ? error.kind : "upstream";
export function statusError(status: number): GmailError {
  return new GmailError(status === 400 ? "input" : status === 401 ? "auth" : status === 403 ? "permission" : status === 404 ? "not_found" : status === 429 ? "quota" : "upstream");
}
const ORIGINS = new Set(["https://gmail.googleapis.com", "https://oauth2.googleapis.com"]), LIMIT = 8 * 1024 * 1024;
export async function requestJson(url: URL, init: RequestInit = {}, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
  if (!ORIGINS.has(url.origin) || url.username || url.password || url.hash) throw new GmailError("upstream");
  const timeout = AbortSignal.timeout(30_000), budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(url, { ...init, redirect: "manual", signal: budget });
    if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new GmailError("upstream"); }
    let bytes: Uint8Array;
    try { bytes = await readBoundedBytes(response, { maxBytes: LIMIT }); } catch (e) { if (e instanceof BodyLimitError) throw new GmailError("response"); throw e; }
    let body: unknown; try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)); } catch { if (response.ok) throw new GmailError("response"); }
    return { status: response.status, body };
  } catch (e) { if (e instanceof GmailError) throw e; throw new GmailError(timeout.aborted || signal?.aborted ? "timeout" : "network"); }
}

const Header = Type.Object({ name: Type.String(), value: Type.String() });
const Part = Type.Cyclic({ Part: Type.Object({ mimeType: Type.Optional(Type.String()), filename: Type.Optional(Type.String()), headers: Type.Optional(Type.Array(Header)), body: Type.Optional(Type.Object({ data: Type.Optional(Type.String()), size: Type.Optional(Type.Number()), attachmentId: Type.Optional(Type.String()) })), parts: Type.Optional(Type.Array(Type.Ref("Part"))) }) }, "Part");
export const MessageSchema = Type.Object({ id: Type.String({ minLength: 1 }), threadId: Type.String({ minLength: 1 }), snippet: Type.Optional(Type.String()), internalDate: Type.Optional(Type.String()), labelIds: Type.Optional(Type.Array(Type.String())), payload: Type.Optional(Part) });
export type GmailMessage = Static<typeof MessageSchema>;
type MessagePart = NonNullable<GmailMessage["payload"]>;
export const header = (message: GmailMessage, name: string) => message.payload?.headers?.find(i => i.name.toLowerCase() === name.toLowerCase())?.value ?? "";
export { singleLine, type MailDraft };
export function buildMime(draft: MailDraft, reply?: ReplyHeaders): string {
  try { return buildRawMime(draft, reply); } catch (e) { if (e instanceof MimeInputError) throw new GmailError("input"); throw e; }
}
const BODY_CHARS = 8000;
export function renderMessage(message: GmailMessage): string {
  const plain: string[] = [], html: string[] = [], attachments: string[] = [];
  function visit(part: MessagePart): void {
    const attachment = !!part.filename || !!part.headers?.some(i => i.name.toLowerCase() === "content-disposition" && /^attachment\b/iu.test(i.value));
    if (attachment || part.body?.attachmentId) { attachments.push(`${singleLine(part.filename || "（无文件名）")} | ${part.body?.size ?? 0} bytes`); return; }
    if (part.body?.data) {
      const text = Buffer.from(part.body.data, "base64url").toString("utf8");
      if (part.mimeType === "text/plain") plain.push(text); else if (part.mimeType === "text/html") html.push(htmlText(text));
    }
    for (const child of part.parts ?? []) visit(child);
  }
  if (message.payload) visit(message.payload);
  const chars = [...(plain.length ? plain : html).join("\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")];
  const body = chars.length > BODY_CHARS ? `${chars.slice(0, BODY_CHARS).join("")}\n[正文已截断，原文 ${chars.length} 字]` : chars.join("");
  return [`id: ${singleLine(message.id)}`, `threadId: ${singleLine(message.threadId)}`, ...["From", "To", "Cc", "Date", "Subject"].map(n => `${n}: ${singleLine(header(message, n))}`), "", body || "（无可读取正文）", "", "附件（不下载）：", ...attachments.length ? attachments : ["（无）"]].join("\n");
}

const HistoryId = Type.String({ pattern: "^[0-9]{1,20}$" });
const ListSchema = Type.Object({ messages: Type.Optional(Type.Array(Type.Object({ id: Type.String({ minLength: 1 }) }))) });
const SentSchema = Type.Object({ id: Type.String({ minLength: 1 }), threadId: Type.String({ minLength: 1 }) });
const ProfileSchema = Type.Object({ historyId: HistoryId });
const WatchSchema = Type.Object({ historyId: HistoryId, expiration: Type.String({ pattern: "^[0-9]{1,16}$" }) });
const HistorySchema = Type.Object({ historyId: HistoryId, nextPageToken: Type.Optional(Type.String()), history: Type.Optional(Type.Array(Type.Object({ id: HistoryId, messagesAdded: Type.Optional(Type.Array(Type.Object({ message: Type.Object({ id: Type.String({ minLength: 1 }) }) }))) }))) });
export type SendRequest = MailDraft & { inReplyTo?: string; threadId?: string };
type GmailAuthLike = { accessToken(): Promise<string>; invalidate(): void };

function mailEvent(message: GmailMessage) {
  const internal = message.internalDate?.trim() ? Number(message.internalDate) : Number.NaN, date = Date.parse(header(message, "Date"));
  return { source: "gmail", externalId: message.id, kind: "mail.received", ref: message.id, occurredAt: Number.isSafeInteger(internal) && internal >= 0 ? internal : Number.isFinite(date) ? date : Date.now(), title: header(message, "Subject"), summary: message.snippet ?? "", actor: header(message, "From"), labels: message.labelIds ?? [] };
}

export class GmailClient {
  constructor(private readonly auth: GmailAuthLike) {}
  private async request<S extends TSchema>(path: string, schema: S, options: { params?: URLSearchParams; body?: unknown; signal?: AbortSignal } = {}): Promise<Static<S>> {
    const url = new URL(`/gmail/v1/users/me/${path}`, "https://gmail.googleapis.com");
    if (options.params) url.search = options.params.toString();
    const token = await this.auth.accessToken();
    const response = await requestJson(url, { method: options.body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${token}`, ...(options.body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) }, options.signal);
    if (response.status === 401) this.auth.invalidate();
    if (response.status < 200 || response.status >= 300) throw statusError(response.status);
    if (!Check(schema, response.body)) throw new GmailError("response");
    return response.body;
  }
  private message(id: string, format: "full" | "metadata", headers: string[] = [], signal?: AbortSignal) {
    const params = new URLSearchParams({ format }); for (const n of headers) params.append("metadataHeaders", n);
    return this.request(`messages/${encodeURIComponent(id)}`, MessageSchema, { params, signal });
  }
  async search(query: string, maxResults: number): Promise<string> {
    const list = await this.request("messages", ListSchema, { params: new URLSearchParams({ q: query, maxResults: String(maxResults) }) });
    const ids = (list.messages ?? []).slice(0, maxResults).map(i => i.id); if (!ids.length) return "未找到匹配的邮件。";
    const rows: string[] = [];
    for (let s = 0; s < ids.length; s += 5) rows.push(...await Promise.all(ids.slice(s, s + 5).map(async id => {
      const m = await this.message(id, "metadata", ["From", "Subject", "Date"]);
      return [m.id, header(m, "Date"), header(m, "From"), header(m, "Subject")].map(singleLine).join(" | ") + "\n  " + [...singleLine(m.snippet ?? "")].slice(0, 200).join("");
    })));
    return rows.join("\n");
  }
  async read(id: string): Promise<string> { return renderMessage(await this.message(id, "full")); }
  async send(request: SendRequest): Promise<{ id: string; threadId: string }> {
    const original = request.inReplyTo ? await this.message(request.inReplyTo, "metadata", ["Message-ID", "Subject", "References"]) : undefined;
    const raw = buildMime(request, original ? { messageId: header(original, "Message-ID"), references: header(original, "References"), subject: header(original, "Subject") } : undefined);
    const threadId = original?.threadId ?? request.threadId;
    return this.request("messages/send", SentSchema, { body: { raw: Buffer.from(raw, "utf8").toString("base64url"), ...(threadId ? { threadId } : {}) } });
  }
  watch(topicName: string): Promise<Static<typeof WatchSchema>> { return this.request("watch", WatchSchema, { body: { topicName, labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE" } }); }
  private async reset(signal: AbortSignal): Promise<PollResult> { return { cursor: (await this.request("profile", ProfileSchema, { signal })).historyId, events: [], reset: true, more: false }; }
  async events(cursor: string | null, limit: number, signal: AbortSignal): Promise<PollResult> {
    if (!cursor) return this.reset(signal);
    const ids = new Set<string>(); let historyId = cursor, nextPageToken: string | undefined, lastConsumed: string | undefined, more = false;
    try {
      for (let page = 0; page < 10; page++) {
        const params = new URLSearchParams({ startHistoryId: cursor, historyTypes: "messageAdded", labelId: "INBOX", maxResults: "100" });
        if (nextPageToken) params.set("pageToken", nextPageToken);
        const result = await this.request("history", HistorySchema, { params, signal });
        historyId = result.historyId; nextPageToken = result.nextPageToken;
        for (const record of result.history ?? []) {
          const added = new Set(record.messagesAdded?.map(i => i.message.id)), fresh = [...added].filter(id => !ids.has(id)).length;
          if (ids.size >= limit || (lastConsumed !== undefined && ids.size + fresh > limit)) { more = true; break; }
          for (const id of added) ids.add(id);
          lastConsumed = record.id;
        }
        if (more || !nextPageToken || ids.size >= limit) break;
      }
    } catch (e) { if (e instanceof GmailError && e.kind === "not_found") return this.reset(signal); throw e; }
    more ||= !!nextPageToken;
    const selected = [...ids], events: unknown[] = [];
    for (let s = 0; s < selected.length; s += 5) {
      const batch = await Promise.all(selected.slice(s, s + 5).map(async id => {
        try { return mailEvent(await this.message(id, "metadata", ["From", "Subject", "Date"], signal)); }
        catch (e) { if (e instanceof GmailError && e.kind === "not_found") return undefined; throw e; }
      }));
      events.push(...batch.filter(e => e !== undefined));
    }
    return { cursor: more ? lastConsumed ?? cursor : historyId, events, reset: false, more };
  }
}
