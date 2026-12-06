import { Check } from "typebox/value";
import { MailAddress } from "./model";
import PostalMime, { addressParser, decodeWords } from "postal-mime";
import type { Env } from "../env";
import { readBoundedBytes } from "../shared/http-body";
import { sha256Hex } from "../shared/hash";
import { htmlText } from "../shared/html";
import { singleLine } from "../shared/mime";
import { ASSET_PREFIX } from "../media/model";
import { createHash } from "node:crypto";

const PREVIEW_BYTES = 4 * 1024 * 1024;
const SERVICE_LIMIT = 25 * 1024 * 1024;
export const rawKey = (id: string) => ASSET_PREFIX + "/mail/owner/" + id + ".eml";
export type Incoming = { id: string; mailbox: string; sender: string; replyTo: string; subject: string; messageId: string };
const validMessageId = (id: string) => /^<[^<>\s\x00-\x1f\x7f]{1,250}>$/.test(id);

function headerAddress(header: string | null) {
  if (!header || header.length > 4096) return "";
  const addresses = addressParser(header);
  const address = addresses.length === 1 && addresses[0].address;
  return address && Check(MailAddress, address) ? address : "";
}

export async function receiveMail(message: ForwardableEmailMessage, env: Env) {
  const mailbox = message.to.toLowerCase(), events = env.EVENTS.getByName("main");
  if (!await events.hasMailbox(mailbox)) return message.setReject("Unknown mailbox");
  if (message.rawSize > SERVICE_LIMIT) return message.setReject("Message exceeds 25 MiB");
  const sender = headerAddress(message.headers.get("From")) || message.from;
  const replyTo = headerAddress(message.headers.get("Reply-To")) || sender;
  const headerId = message.headers.get("Message-ID")?.trim() ?? "";
  const messageId = validMessageId(headerId) ? headerId : "";
  const subject = singleLine(decodeWords(message.headers.get("Subject")?.slice(0, 4096) ?? "")).slice(0, 300);
  const metadata = (identity: string): Incoming => ({
    id: sha256Hex(JSON.stringify(["in", mailbox, message.from, identity])), mailbox, sender, replyTo, subject, messageId,
  });
  if (message.rawSize <= PREVIEW_BYTES) {
    const raw = await readBoundedBytes(new Response(message.raw), { maxBytes: PREVIEW_BYTES });
    return archive(env, metadata(messageId || sha256Hex(raw)), raw);
  }
  if (messageId) {
    const meta = metadata(messageId);
    const first = await env.ASSETS.head(rawKey(meta.id));
    if (first) return events.receiveMail(archivedMetadata(meta, first));
  }
  // 大件经限长流写入已有的临时对象区；进程中断留下的临时文件由每小时维护回收。
  const temp = ASSET_PREFIX + "/temporary-files/" + Date.now() + "/mail-ingress/" + crypto.randomUUID();
  const sized = new FixedLengthStream(message.rawSize);
  const hash = createHash("sha256");
  const input = message.raw.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { if (!messageId) hash.update(chunk); controller.enqueue(chunk); },
  }));
  try {
    await Promise.all([env.ASSETS.put(temp, sized.readable), input.pipeTo(sized.writable)]);
    const stored = await env.ASSETS.get(temp);
    if (!stored) throw new Error("mail_archive_unavailable");
    await archive(env, metadata(messageId || hash.digest("hex")), stored.body);
  } finally { await env.ASSETS.delete(temp); }
}

async function archive(env: Env, meta: Incoming, raw: Uint8Array | ReadableStream) {
  const { id, subject } = meta;
  // 条件写入保留第一次投递的正文与索引信息，SMTP 重投可从已写入的 R2 对象恢复。
  const saved = await env.ASSETS.put(rawKey(id), raw, {
    onlyIf: { etagDoesNotMatch: "*" }, customMetadata: { subject: Buffer.from(subject).toString("base64"), sender: meta.sender, replyTo: meta.replyTo },
  });
  if (!saved) {
    const first = await env.ASSETS.head(rawKey(id));
    if (!first) throw new Error("mail_archive_unavailable");
    meta = archivedMetadata(meta, first);
  }
  await env.EVENTS.getByName("main").receiveMail(meta);
}

function archivedMetadata(meta: Incoming, object: R2Object): Incoming {
  const stored = object.customMetadata;
  return { ...meta, sender: stored?.sender ?? meta.sender, replyTo: stored?.replyTo ?? meta.replyTo,
    subject: Buffer.from(stored?.subject ?? "", "base64").toString("utf8") };
}

function archiveUnavailable(): never { throw new Error("mail_archive_unavailable"); }
export async function readRawMail(env: Env, id: string) {
  const object = await env.ASSETS.get(rawKey(id)).catch(archiveUnavailable);
  return object ?? archiveUnavailable();
}

export async function readMail(env: Env, id: string) {
  const message = await env.EVENTS.getByName("main").mailMessage(id);
  if (!message) return null;
  const object = await readRawMail(env, id);
  if (object.size > PREVIEW_BYTES) {
    await object.body.cancel();
    return { message, text: "原件超过 4 MiB，请在管理台下载完整邮件和附件。", attachments: [] };
  }
  const raw = await object.arrayBuffer().catch(archiveUnavailable);
  let parsed;
  try {
    parsed = await PostalMime.parse(raw, { maxNestingDepth: 24, maxHeadersSize: 128 * 1024, maxPartCount: 256, maxRfc822NestingDepth: 1 });
  } catch {
    return { message, text: "无法解析此邮件，可在管理台下载原件。", attachments: [] };
  }
  const body = parsed.text || htmlText((parsed.html ?? "").slice(0, 32_000));
  return { message, text: body.slice(0, 16000) + (body.length > 16000 ? "\n[正文已截断，可下载原件]" : ""),
    attachments: parsed.attachments.map(a => singleLine(a.filename ?? "未命名附件").slice(0, 180)) };
}
