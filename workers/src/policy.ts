import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { GroupTrigger, Settings } from "./settings";
import { isRecord } from "./shared/guards";
import { idList, validQqId as validId } from "./shared/qq-scope";

export { isRecord, idList };
export type Target = { kind: "private"; userId: string } | { kind: "group"; groupId: string };
const InboundMediaSchema = Type.Object({
  kind: Type.Union([Type.Literal("image"), Type.Literal("file"), Type.Literal("audio"), Type.Literal("video")]),
  ordinal: Type.Integer({ minimum: 1, maximum: 100 }), url: Type.Optional(Type.String({ maxLength: 8192 })), file: Type.Optional(Type.String({ maxLength: 8192 })),
  fileId: Type.Optional(Type.String({ maxLength: 512 })), name: Type.Optional(Type.String({ maxLength: 255 })), size: Type.Optional(Type.Number({ minimum: 0 })),
  assetId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
}, { additionalProperties: false });
export type InboundMedia = Static<typeof InboundMediaSchema>;
export function parseInboundMedia(value: unknown): InboundMedia[] { if (!Check(Type.Array(InboundMediaSchema, { maxItems: 100 }), value)) throw new Error("invalid_media"); return value; }
export type InboundNotice = { kind: "upload"; input: InboundInput } | { kind: "recall"; target: Target; messageId: string; userId: string; selfId: string; time: number };
export type InboundInput = {
  messageId: string; selfId: string; userId: string; nickname: string; target: Target; text: string; routeText: string; time: number;
  mentionedSelf: boolean; replyToId: string | null; imageCount: number; scopeName?: string; media?: InboundMedia[]; replyChannel?: "qq" | "web";
  kind?: "message" | "schedule" | "event" | "subagent" | "agent"; meta?: { fireKey: string };
};
export type TurnKind = NonNullable<InboundInput["kind"]>;
type PolicyConfig = { owners: string[]; allowUsers: string[]; allowGroups: string[]; groupTrigger: GroupTrigger };

export const id = (value: unknown) => typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value)) ? String(value) : "";
export const cleanName = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}\[\]<>]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200);
const data = (segment: Record<string, unknown>) => isRecord(segment.data) ? segment.data : {};
const segmentText = (segment: Record<string, unknown>) => typeof data(segment).text === "string" ? String(data(segment).text) : "";
export function renderText(segments: Record<string, unknown>[], selfId?: string): string {
  return segments.map(seg => {
    if (seg.type === "text") return segmentText(seg);
    if (seg.type !== "at") return `[${typeof seg.type === "string" ? seg.type : "unknown"}]`;
    const qq = id(data(seg).qq);
    if (qq === "all") return "[@全体成员]";
    if (qq === selfId) return "[@你]";
    if (!validId(qq)) return "[at]";
    const name = typeof data(seg).name === "string" ? cleanName(String(data(seg).name)) : "";
    return `[@${name ? name + " " : ""}qq:${qq}]`;
  }).join("");
}
export function normalizeMedia(segments: Record<string, unknown>[]): InboundMedia[] {
  return segments.flatMap<InboundMedia>(seg => {
    const kind = seg.type === "record" ? "audio" : seg.type;
    if (kind !== "image" && kind !== "file" && kind !== "audio" && kind !== "video") return [];
    const val = data(seg), str = (f: string, max: number) => typeof val[f] === "string" ? val[f].slice(0, max) : undefined;
    const fileId = id(val.file_id ?? val.id).slice(0, 512), size = Number(val.file_size ?? val.size);
    return [{ kind, ordinal: 1, ...(str("url", 8192) ? { url: str("url", 8192) } : {}), ...(str("file", 8192) ? { file: str("file", 8192) } : {}), ...(fileId ? { fileId } : {}), ...(str("name", 255) ? { name: str("name", 255) } : {}), ...(Number.isFinite(size) && size >= 0 ? { size } : {}) }];
  }).slice(0, 100).map((m, i) => ({ ...m, ordinal: i + 1 }));
}
export function normalizeNotice(event: unknown): InboundNotice | undefined {
  if (!isRecord(event) || event.post_type !== "notice") return;
  const selfId = id(event.self_id), userId = id(event.user_id), groupId = id(event.group_id);
  if (!validId(selfId) || !validId(userId) || groupId && !validId(groupId)) return;
  const target: Target = groupId ? { kind: "group", groupId } : { kind: "private", userId }, time = typeof event.time === "number" && Number.isFinite(event.time) ? event.time : 0;
  if (event.notice_type === "group_recall" || event.notice_type === "friend_recall") { const messageId = id(event.message_id); return messageId ? { kind: "recall", target, messageId, selfId, userId, time } : undefined; }
  if (event.notice_type !== "group_upload" && event.notice_type !== "offline_file" || !isRecord(event.file)) return;
  const media = normalizeMedia([{ type: "file", data: event.file }]), item = media[0];
  if (!item || !item.fileId && !item.url) return;
  return { kind: "upload", input: { messageId: id(event.message_id) || `upload:${item.fileId || item.url}:${time}`, selfId, userId, nickname: "", target, text: `[file] ${item.name ?? "附件"}`, routeText: "", time, mentionedSelf: false, replyToId: null, imageCount: 0, media } };
}
export function normalizeMessage(event: unknown): InboundInput | undefined {
  if (!isRecord(event) || event.post_type !== "message" || (event.message_type !== "private" && event.message_type !== "group")) return;
  const sender = isRecord(event.sender) ? event.sender : {}, messageId = id(event.message_id), selfId = id(event.self_id), userId = id(event.user_id ?? sender.user_id), groupId = id(event.group_id);
  if (!messageId || !validId(selfId) || !validId(userId) || (event.message_type === "group" && !validId(groupId))) return;
  const segments = Array.isArray(event.message) ? event.message.filter(isRecord) : [], media = normalizeMedia(segments), route = segments.filter(s => s.type !== "image");
  const start = route.findIndex(s => s.type !== "at" && s.type !== "reply" && (s.type !== "text" || !!segmentText(s).trim())), reply = segments.find(s => s.type === "reply");
  const card = typeof sender.card === "string" ? sender.card : "", nick = typeof sender.nickname === "string" ? sender.nickname : "";
  return {
    messageId, selfId, userId, nickname: cleanName(card || nick), target: event.message_type === "group" ? { kind: "group", groupId } : { kind: "private", userId },
    text: renderText(segments, selfId).slice(0, 16000), routeText: start < 0 ? "" : renderText(route.slice(start), selfId).slice(0, 16000),
    time: typeof event.time === "number" && Number.isFinite(event.time) ? event.time : 0, mentionedSelf: segments.some(s => s.type === "at" && id(data(s).qq) === selfId),
    replyToId: reply ? id(data(reply).id) || null : null, imageCount: segments.filter(s => s.type === "image").length, ...(media.length ? { media } : {}),
  };
}
export const isAllowed = (policy: PolicyConfig, msg: InboundInput) => policy.owners.includes(msg.userId) || policy.allowUsers.includes(msg.userId) || (msg.target.kind === "group" && policy.allowGroups.includes(msg.target.groupId));
const GROUP_TRIGGER: Record<GroupTrigger, (m: InboundInput, r: boolean) => boolean> = { mention_or_reply: (m, r) => m.mentionedSelf || r, mention_only: m => m.mentionedSelf, off: () => false };
export const isTriggered = (policy: PolicyConfig, msg: InboundInput, repliedToSelf = false) => msg.userId !== msg.selfId && isAllowed(policy, msg) && (msg.target.kind === "private" || GROUP_TRIGGER[policy.groupTrigger](msg, repliedToSelf));
export const ownerIds = (env: { QQ_OWNER?: string }) => idList(env.QQ_OWNER);
export const policyFrom = (env: { QQ_OWNER?: string }, settings: Settings): PolicyConfig => ({ owners: ownerIds(env), allowUsers: settings.allowUsers, allowGroups: settings.allowGroups, groupTrigger: settings.groupTrigger });
export const scopeOf = (target: Target) => target.kind === "group" ? `group:${target.groupId}` : `private:${target.userId}`;
export const threadKey = (policy: PolicyConfig, msg: InboundInput) => msg.target.kind === "private" && policy.owners.includes(msg.userId) ? "owner" : scopeOf(msg.target);
export const inboundKey = (msg: InboundInput) => msg.kind === "schedule" ? msg.messageId : `${msg.selfId}:${msg.target.kind}:${msg.target.kind === "group" ? msg.target.groupId : ""}:${msg.userId}:${msg.messageId}`;
