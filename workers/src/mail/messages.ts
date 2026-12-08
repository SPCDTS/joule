import { createHash } from "node:crypto";
import PostalMime, { addressParser, decodeWords } from "postal-mime";
import { Check } from "typebox/value";
import type { Env } from "../env";
import { ASSET_PREFIX } from "../media/model";
import { sha256Hex } from "../shared/hash";
import { htmlText } from "../shared/html";
import { readBoundedBytes } from "../shared/http-body";
import { singleLine } from "../shared/mime";
import { redactInPlace } from "../shared/redact";
import { isLoopOrAutoMail } from "./guard";
import { MailAddress } from "./model";

const PREVIEW_BYTES = 4 * 1024 * 1024, SERVICE_LIMIT = 25 * 1024 * 1024;
export const rawKey = (id: string) => ASSET_PREFIX + "/mail/owner/" + id + ".eml";
export type Incoming = { id: string; mailbox: string; envelopeFrom?: string; sender: string; replyTo: string; subject: string; messageId: string; loop?: boolean; previewText?: string };
const validMessageId = (id: string) => /^<[^<>\s\x00-\x1f\x7f]{1,250}>$/.test(id);
function headerAddress(header: string | null) {
  if (!header || header.length > 4096) return "";
  const addresses = addressParser(header), address = addresses.length === 1 && addresses[0].address;
  return address && Check(MailAddress, address) ? address : "";
}
export async function receiveMail(message: ForwardableEmailMessage, env: Env) {
  const mailbox = message.to.toLowerCase(), events = env.EVENTS.getByName("main");
  if (!await events.hasMailbox(mailbox)) return message.setReject("Unknown mailbox");
  if (message.rawSize > SERVICE_LIMIT) return message.setReject("Message exceeds 25 MiB");
  const envelopeFrom = message.from.trim().toLowerCase();
  const sender = headerAddress(message.headers.get("From")) || message.from, replyTo = headerAddress(message.headers.get("Reply-To")) || sender;
  const headerId = message.headers.get("Message-ID")?.trim() ?? "", messageId = validMessageId(headerId) ? headerId : "";
  const subject = redactInPlace(singleLine(decodeWords(message.headers.get("Subject")?.slice(0, 4096) ?? ""))).text.slice(0, 300);
  const loop = isLoopOrAutoMail(message.headers, envelopeFrom, mailbox) || isLoopOrAutoMail(message.headers, sender, mailbox);
  const metadata = (identity: string, previewText?: string): Incoming => ({ id: sha256Hex(JSON.stringify(["in", mailbox, envelopeFrom, identity])), mailbox, envelopeFrom, sender, replyTo, subject, messageId, ...(loop ? { loop: true } : {}), ...(previewText ? { previewText } : {}) });
  if (message.rawSize <= PREVIEW_BYTES) {
    const raw = await readBoundedBytes(new Response(message.raw), { maxBytes: PREVIEW_BYTES });
    const parsed = await PostalMime.parse(raw, { maxNestingDepth: 12, maxHeadersSize: 64 * 1024, maxPartCount: 64, maxRfc822NestingDepth: 1 }).catch(() => undefined);
    const rawPreview = parsed ? (parsed.text || htmlText((parsed.html ?? "").slice(0, 16_000))) : undefined;
    const preview = rawPreview ? redactInPlace(rawPreview).text.slice(0, 4000) : undefined;
    return archive(env, metadata(messageId || sha256Hex(raw), preview), raw);
  }
  if (messageId) { const meta = metadata(messageId), first = await env.ASSETS.head(rawKey(meta.id)); if (first) return events.receiveMail(archivedMetadata(meta, first)); }
  const temp = ASSET_PREFIX + "/temporary-files/" + Date.now() + "/mail-ingress/" + crypto.randomUUID(), sized = new FixedLengthStream(message.rawSize), hash = createHash("sha256");
  const input = message.raw.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(c, ctrl) { if (!messageId) hash.update(c); ctrl.enqueue(c); } }));
  try {
    await Promise.all([env.ASSETS.put(temp, sized.readable), input.pipeTo(sized.writable)]);
    const stored = await env.ASSETS.get(temp); if (!stored) throw new Error("mail_archive_unavailable");
    await archive(env, metadata(messageId || hash.digest("hex")), stored.body);
  } finally { await env.ASSETS.delete(temp); }
}
async function archive(env: Env, meta: Incoming, raw: Uint8Array | ReadableStream) {
  const saved = await env.ASSETS.put(rawKey(meta.id), raw, { onlyIf: { etagDoesNotMatch: "*" }, customMetadata: { subject: Buffer.from(meta.subject).toString("base64"), sender: meta.sender, replyTo: meta.replyTo, ...(meta.envelopeFrom ? { envelopeFrom: meta.envelopeFrom } : {}) } });
  if (!saved) { const first = await env.ASSETS.head(rawKey(meta.id)); if (!first) throw new Error("mail_archive_unavailable"); meta = archivedMetadata(meta, first); }
  await env.EVENTS.getByName("main").receiveMail(meta);
}
const archivedMetadata = (meta: Incoming, obj: R2Object): Incoming => ({ ...meta, envelopeFrom: obj.customMetadata?.envelopeFrom ?? meta.envelopeFrom, sender: obj.customMetadata?.sender ?? meta.sender, replyTo: obj.customMetadata?.replyTo ?? meta.replyTo, subject: Buffer.from(obj.customMetadata?.subject ?? "", "base64").toString("utf8") });
function archiveUnavailable(): never { throw new Error("mail_archive_unavailable"); }
export async function readRawMail(env: Env, id: string) { const o = await env.ASSETS.get(rawKey(id)).catch(archiveUnavailable); return o ?? archiveUnavailable(); }
export async function readMail(env: Env, id: string) {
  const message = await env.EVENTS.getByName("main").mailMessage(id);
  if (!message) return null;
  const object = await readRawMail(env, id);
  if (object.size > PREVIEW_BYTES) { await object.body.cancel(); return { message, text: "原件超过 4 MiB，请在管理台下载完整邮件和附件。", attachments: [] }; }
  const raw = await object.arrayBuffer().catch(archiveUnavailable);
  let parsed; try { parsed = await PostalMime.parse(raw, { maxNestingDepth: 24, maxHeadersSize: 128 * 1024, maxPartCount: 256, maxRfc822NestingDepth: 1 }); } catch { return { message, text: "无法解析此邮件，可在管理台下载原件。", attachments: [] }; }
  const body = parsed.text || htmlText((parsed.html ?? "").slice(0, 32_000));
  return { message, text: body.slice(0, 16000) + (body.length > 16000 ? "\n[正文已截断，可下载原件]" : ""), attachments: parsed.attachments.map(a => singleLine(a.filename ?? "未命名附件").slice(0, 180)) };
}
