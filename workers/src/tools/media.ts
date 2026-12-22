import type { Context } from "@earendil-works/chord/context";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Type, type Static } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { recallMedia } from "../context";
import { id, isRecord, normalizeMedia, scopeOf, type InboundMedia, type Target } from "../policy";
import { FILE_MAX_BYTES, cleanFileName, imageMime, validScope } from "../media/model";
import { MediaRepository, downloadMedia, mediaErrorDetail, mediaStage, MediaTrace, type MediaLog } from "../media/repository";
import { normalizeToolPath, OUT_ROOT, SCRATCH_ROOT, WORKSPACE_ROOT } from "../sandbox/client";
import { temporaryFileRef } from "../sandbox/object-files";
import { sha256Hex } from "../shared/hash";

export type MediaSelection = { ordinal?: number; kind?: InboundMedia["kind"] };
export type VerifiedMediaSource = { scope: string; namespace: string; target: Target };
export type MediaLookupBridge = { getMessage(m: string): Promise<unknown>; getFileAttachment(f: string): Promise<{ bytes: Uint8Array; name: string } | string>; getImage(f: string): Promise<{ bytes: Uint8Array; name: string }>; getRecord(f: string): Promise<string>; getFile(f: string): Promise<string> };
function sourceTarget(source: VerifiedMediaSource): Target {
  validScope(source.namespace);
  const target: Target = source.target.kind === "group" ? { kind: "group", groupId: source.target.groupId } : { kind: "private", userId: source.target.userId };
  if (scopeOf(target) !== source.scope || (source.namespace !== source.scope && source.namespace !== "owner")) throw new Error("media_scope_denied");
  return target;
}
function remoteMedia(value: unknown, target: Target, messageId: string): InboundMedia[] {
  if (!isRecord(value) || id(value.message_id) !== messageId) throw new Error("media_message_mismatch");
  if (target.kind === "group") { if (value.message_type === "private" || id(value.group_id) !== target.groupId) throw new Error("media_scope_denied"); }
  else {
    const sender = isRecord(value.sender) ? value.sender : {}, senderId = id(value.user_id ?? sender.user_id), peer = senderId === target.userId ? senderId : id(value.target_id ?? value.peer_id);
    if (value.message_type === "group" || id(value.group_id) && id(value.group_id) !== "0" || peer !== target.userId) throw new Error("media_scope_denied");
  }
  return normalizeMedia(Array.isArray(value.message) ? value.message.filter(isRecord) : []);
}
export async function lookupHostMedia(input: { database: Pick<DurableObjectSqliteDatabase, "get">; bridge: MediaLookupBridge; source: VerifiedMediaSource; messageId: string; selection?: MediaSelection; trace?: MediaTrace }): Promise<InboundMedia[]> {
  const target = sourceTarget(input.source), trace = input.trace;
  trace?.setScope(input.source.scope);
  let media = await mediaStage(trace, "metadata", () => recallMedia(input.database, input.source.scope, input.messageId));
  if (!media.length) {
    if (!await mediaStage(trace, "metadata", () => input.database.get<{ message_id: string }>("SELECT message_id FROM messages WHERE scope=? AND message_id=?", input.source.scope, input.messageId))) return [];
    media = await mediaStage(trace, "get_msg", async () => remoteMedia(await input.bridge.getMessage(input.messageId), target, input.messageId));
  }
  return media.filter(i => (input.selection?.kind === undefined || i.kind === input.selection.kind) && (input.selection?.ordinal === undefined || i.ordinal === input.selection.ordinal)).slice(0, 5);
}
async function readHostMedia(item: InboundMedia, bridge: MediaLookupBridge, repository: MediaRepository, trace: MediaTrace) {
  if (item.assetId) { const { ref, bytes } = await trace.run("asset_get", () => repository.get(item.assetId!)); return { ref, bytes, name: ref.name, mime: ref.mime }; }
  const source = await trace.run("resolve_url", async () => {
    const file = item.kind === "file" ? item.fileId ?? item.file : item.file ?? item.fileId;
    if (item.kind === "image") { if (!file || /^https?:\/\//i.test(file)) throw new Error("media_reference_missing"); return trace.run("get_image", () => bridge.getImage(file)); }
    if (item.url && !(item.kind === "file" && item.fileId)) return item.url;
    if (!file) throw new Error("media_reference_missing");
    if (/^https?:\/\//i.test(file)) return file;
    if (item.kind === "audio") return trace.run("get_record", () => bridge.getRecord(file));
    if (item.kind === "video") return trace.run("get_file", () => bridge.getFile(file));
    if (item.size !== undefined && item.size > FILE_MAX_BYTES) throw new Error("too_large");
    return trace.run("get_file", () => bridge.getFileAttachment(file));
  });
  const content = typeof source === "string" ? await downloadMedia(source, { trace }) : source;
  const name = cleanFileName(item.name || ("name" in content && content.name) || item.kind);
  return { ref: undefined, bytes: content.bytes, name, mime: imageMime(content.bytes) ?? ("mime" in content ? content.mime : "application/octet-stream") };
}
export type MediaDeps = {
  bridge: MediaLookupBridge;
  canWriteWorkspace(api: ToolExecutionApi, context: Context): Promise<boolean>;
  storeObject(path: string, bytes: Uint8Array, api: ToolExecutionApi, context: Context): Promise<void>;
  storeFile(path: string, bytes: Uint8Array, api: ToolExecutionApi, context: Context): Promise<void>;
  allowed(api: ToolExecutionApi, context: Context, kind: "media_recall"): Promise<boolean>;
  scope?(api: ToolExecutionApi, context: Context): Promise<string>;
  repository(api: ToolExecutionApi, context: Context): Promise<MediaRepository>;
  lookup(messageId: string, api: ToolExecutionApi, context: Context, selection?: MediaSelection, trace?: MediaTrace): Promise<InboundMedia[]>;
  readContext?(args: { message_id?: string; query?: string; limit?: number; before?: number; target?: string }, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult>;
  record?(kind: "media_recall", detail: object): Promise<unknown>;
  log?: MediaLog;
};
const text = (v: string, isError = false): ToolExecutionResult => ({ ...(isError ? { isError } : {}), output: [{ type: "text", text: v }] });
const ReadImParameters = Type.Object({
  action: Type.Union([Type.Literal("history"), Type.Literal("message"), Type.Literal("media")], { description: "history=检索聊天历史；message=读取单条原文与引用；media=取回消息中的图片/文件/语音/视频并保存为 7 天私有 r2://.tmp/... 路径。" }),
  messageId: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: "action='message' 或 'media' 必填。" })),
  query: Type.Optional(Type.String({ maxLength: 1000, description: "仅 action='history'：空格分隔多关键词（省略取最近消息）。" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "仅 action='history'：返回条数（默认 20，最大 50）。" })),
  before: Type.Optional(Type.Number({ description: "仅 action='history'：Unix 秒时间戳上限。" })),
  target: Type.Optional(Type.String({ pattern: "^qq:(group|private):[1-9][0-9]{0,19}$", description: "仅 action='history'|'message' 且主人直接消息或定时任务回合可指定其他会话（qq:group:ID 或 qq:private:ID）。" })),
  kind: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("image"), Type.Literal("file"), Type.Literal("audio"), Type.Literal("video")], { description: "仅 action='media'：按媒体类型过滤（默认 all）。" })),
  ordinal: Type.Optional(Type.Integer({ minimum: 1, maximum: 5, description: "仅 action='media'：指定第几个附件（最多 5 个）。" })),
  saveTo: Type.Optional(Type.String({ minLength: 1, maxLength: 1024, description: "仅 action='media' 且有工作区权限时可选：同时复制到 /scratch、/workspace 或相对路径。" })),
}, { additionalProperties: false });
type ReadImArgs = Static<typeof ReadImParameters>;
type ParsedReadIm =
  | { ok: true; value: { action: "history"; query?: string; limit?: number; before?: number; target?: string } }
  | { ok: true; value: { action: "message"; messageId: string; target?: string } }
  | { ok: true; value: { action: "media"; messageId: string; kind?: InboundMedia["kind"]; ordinal?: number; saveTo?: string } }
  | { ok: false; message: string };
const stripQqPrefix = (raw: string) => raw.slice(3);
function parseReadImArgs(args: ReadImArgs): ParsedReadIm {
  if (args.action === "history") {
    if (args.messageId !== undefined || args.kind !== undefined || args.ordinal !== undefined || args.saveTo !== undefined) {
      return { ok: false, message: "invalid_request：action='history' 不接受 messageId、kind、ordinal 或 saveTo。" };
    }
    return {
      ok: true,
      value: {
        action: "history",
        ...(args.query !== undefined ? { query: args.query } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.before !== undefined ? { before: args.before } : {}),
        ...(args.target !== undefined ? { target: stripQqPrefix(args.target) } : {}),
      },
    };
  }
  if (args.action === "message") {
    if (!args.messageId) return { ok: false, message: "invalid_request：action='message' 必须提供 messageId。" };
    if (args.query !== undefined || args.limit !== undefined || args.before !== undefined || args.kind !== undefined || args.ordinal !== undefined || args.saveTo !== undefined) {
      return { ok: false, message: "invalid_request：action='message' 不接受 query、limit、before、kind、ordinal 或 saveTo。" };
    }
    return {
      ok: true,
      value: {
        action: "message",
        messageId: args.messageId,
        ...(args.target !== undefined ? { target: stripQqPrefix(args.target) } : {}),
      },
    };
  }
  if (!args.messageId) return { ok: false, message: "invalid_request：action='media' 必须提供 messageId。" };
  if (args.query !== undefined || args.limit !== undefined || args.before !== undefined || args.target !== undefined) {
    return { ok: false, message: "invalid_request：action='media' 不接受 query、limit、before 或 target。" };
  }
  return {
    ok: true,
    value: {
      action: "media",
      messageId: args.messageId,
      ...(args.kind && args.kind !== "all" ? { kind: args.kind } : {}),
      ...(args.ordinal !== undefined ? { ordinal: args.ordinal } : {}),
      ...(args.saveTo !== undefined ? { saveTo: args.saveTo } : {}),
    },
  };
}
const pathEncoder = new TextEncoder();
const attachmentPath = (raw: string) => {
  if (raw.startsWith("r2://")) throw new Error("path_denied");
  const normalized = normalizeToolPath(raw);
  if (raw.endsWith("/") || normalized === "." || normalized === SCRATCH_ROOT || normalized === WORKSPACE_ROOT || normalized === OUT_ROOT || normalized.startsWith(`${OUT_ROOT}/`)) {
    throw new Error("path_denied");
  }
  const rel = normalized.startsWith(`${SCRATCH_ROOT}/`)
    ? normalized.slice(SCRATCH_ROOT.length + 1)
    : normalized.startsWith(`${WORKSPACE_ROOT}/`)
      ? normalized.slice(WORKSPACE_ROOT.length + 1)
      : normalized;
  if (!rel || rel.length > 1024 || rel.includes("\\") || rel.startsWith("/") || rel.split("/").some(p => !p || p === "." || p === ".." || pathEncoder.encode(p).length > 255)) {
    throw new Error("path_denied");
  }
  return normalized;
};
const MEDIA_ERRORS: Record<string, string> = {
  napcat_image_content_missing: "NapCat 未返回图片内容，请检查本机媒体回传设置。", napcat_file_content_missing: "请在 NapCat 启用 enableLocalFile2Url，让 get_file 回传文件内容。",
  media_access_denied: "本回合无权访问媒体。", media_not_found: "本会话这条消息没有可访问的附件。",
  attachment_path_ambiguous: "指定 saveTo 路径时请用 ordinal 选择一个附件。", workspace_conflict: "沙箱运行时已重置，请重试保存附件。",
};
export function createMediaExtension(deps: MediaDeps) {
  const audit = async (trace: MediaTrace, detail: object) => {
    if (deps.record) try { await trace.run("audit", () => deps.record!("media_recall", { ...trace.summary(), ...detail })); } catch {}
  };
  async function boundary(api: ToolExecutionApi, context: Context, input: { messageId?: string; ordinal?: number }, work: (t: MediaTrace) => Promise<ToolExecutionResult>) {
    const trace = new MediaTrace(input, deps.log);
    try {
      await trace.run("authorize", async () => { if (!await deps.allowed(api, context, "media_recall")) throw new Error("media_access_denied"); if (deps.scope) trace.setScope(await deps.scope(api, context)); });
      const result = await trace.run("recall", () => work(trace));
      await audit(trace, { result: "ok" });
      return result;
    } catch (error) {
      const detail = mediaErrorDetail(error);
      await audit(trace, { result: detail.code, ...detail });
      return text(`${detail.code}：${MEDIA_ERRORS[detail.code] ?? "附件访问失败；请按错误码与诊断编号排查。"}（traceId: ${trace.id}）`, true);
    }
  }
  const readIM = defineTool({
    name: "readIM", replay: "safe", parameters: ReadImParameters,
    description: "统一读取 IM 会话内容与媒体附件：action='history' 检索聊天记录（主人直接消息或定时任务可传 target='qq:group:ID' 或 'qq:private:ID'）；action='message' 按 messageId 读取单条原文与引用；action='media' 按 messageId 取回图片/文件/语音/视频并保存为 7 天私有 r2://.tmp/... 路径（可直接用于 read、generate_image 或 sendIM；传 saveTo 可同时复制到当前工作区）。",
    execute: async (rawArgs, api, context) => {
      const parsed = parseReadImArgs(rawArgs);
      if (!parsed.ok) return text(parsed.message, true);
      const args = parsed.value;
      if (args.action === "history") {
        if (!deps.readContext) return text("context_unavailable", true);
        return deps.readContext({
          ...(args.query !== undefined ? { query: args.query } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.before !== undefined ? { before: args.before } : {}),
          ...(args.target !== undefined ? { target: args.target } : {}),
        }, api, context);
      }
      if (args.action === "message") {
        if (!deps.readContext) return text("context_unavailable", true);
        return deps.readContext({
          message_id: args.messageId,
          ...(args.target !== undefined ? { target: args.target } : {}),
        }, api, context);
      }
      return boundary(api, context, { messageId: args.messageId, ordinal: args.ordinal }, async trace => {
        const repository = await trace.run("repository", () => deps.repository(api, context));
        if (args.saveTo !== undefined && !await deps.canWriteWorkspace(api, context)) throw new Error("permission_denied");
        const destination = args.saveTo !== undefined ? attachmentPath(args.saveTo) : undefined;
        const media = await trace.run("lookup", () => deps.lookup(args.messageId, api, context, { ordinal: args.ordinal, kind: args.kind }, trace));
        const selected = media.filter(i => (args.kind === undefined || i.kind === args.kind) && (args.ordinal === undefined || i.ordinal === args.ordinal)).slice(0, 5);
        if (!selected.length) throw new Error("media_not_found");
        if (destination && selected.length > 1) throw new Error("attachment_path_ambiguous");
        const output: ToolExecutionResult["output"] = [];
        for (const item of selected) {
          const itemTrace = trace.forOrdinal(item.ordinal), { ref, bytes, name, mime } = await readHostMedia(item, deps.bridge, repository, itemTrace), kind = ref?.kind ?? item.kind;
          const filename = [".", "..", ".git", ".wrangler", "node_modules"].includes(name) || pathEncoder.encode(name).length > 255 ? "attachment" : name;
          const path = temporaryFileRef(`attachments/${sha256Hex(bytes)}/${filename}`);
          await itemTrace.run("object_write", () => deps.storeObject(path, bytes, api, context));
          if (destination) await itemTrace.run("workspace_write", () => deps.storeFile(destination, bytes, api, context));
          output.push({ type: "text", text: JSON.stringify({ path, name, kind, bytes: bytes.byteLength, mime, ...(destination ? { savedTo: destination } : {}) }) });
          if (kind === "image") output.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: mime });
        }
        return { output };
      });
    },
  });
  return defineExtension({
    name: "cs.media",
    tools: [{ ...readIM, callers: ["model"] as const }],
  });
}
