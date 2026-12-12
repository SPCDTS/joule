import type { Context } from "@earendil-works/chord/context";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { QQ_CONTEXT_PARAMETERS, recallMedia } from "../context";
import { id, isRecord, normalizeMedia, scopeOf, type InboundMedia, type Target } from "../policy";
import { FILE_MAX_BYTES, cleanFileName, imageMime, validScope } from "../media/model";
import { MediaRepository, downloadMedia, mediaErrorDetail, mediaStage, MediaTrace, type AssetRef, type MediaLog } from "../media/repository";
import { ResourceIdSchema } from "../sandbox/resources";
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
  bridge: MediaLookupBridge; canWriteWorkspace(api: ToolExecutionApi, context: Context): Promise<boolean>;
  storeFile(path: string, bytes: Uint8Array, api: ToolExecutionApi, context: Context): Promise<void>;
  allowed(api: ToolExecutionApi, context: Context, kind: "media_recall" | "media_send"): Promise<boolean>;
  scope?(api: ToolExecutionApi, context: Context): Promise<string>; repository(api: ToolExecutionApi, context: Context): Promise<MediaRepository>;
  lookup(messageId: string, api: ToolExecutionApi, context: Context, selection?: MediaSelection, trace?: MediaTrace): Promise<InboundMedia[]>;
  sandbox(api: ToolExecutionApi, context: Context, sandboxId?: string): Promise<{ exportAsset(path: string, scope: string, name?: string): Promise<AssetRef> }>;
  deliver(ref: AssetRef, api: ToolExecutionApi, context: Context, target?: Target): Promise<unknown>;
  readContext?(args: { message_id?: string; query?: string; limit?: number; before?: number; target?: string }, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult>;
  record?(kind: "media_recall" | "media_send", detail: object): Promise<unknown>; log?: MediaLog;
};
const text = (v: string, isError = false): ToolExecutionResult => ({ ...(isError ? { isError } : {}), output: [{ type: "text", text: v }] });
const QqReadParameters = Type.Object({
  kind: Type.Union([Type.Literal("context"), Type.Literal("image"), Type.Literal("attachment")], { description: "context=查询聊天历史/单条原文；image=取回图片；attachment=取回文件/语音/视频附件。" }),
  ...QQ_CONTEXT_PARAMETERS.properties,
  target: Type.Optional(Type.String({ pattern: "^(group|private):[1-9][0-9]{0,19}$", description: "仅 kind='context' 且主人直接消息或定时任务回合可指定其他会话 scope。" })),
  ordinal: Type.Optional(Type.Integer({ minimum: 1, maximum: 5, description: "仅 kind='image'|'attachment'：指定第几个附件（最多 5 个）。" })),
  path: Type.Optional(Type.String({ minLength: 1, maxLength: 1024, description: "仅 kind='attachment' 且有工作区权限时可选：保存到 /scratch、/workspace 或相对路径。" })),
}, { additionalProperties: false });
const pathEncoder = new TextEncoder();
const attachmentPath = (raw: string) => {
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
  media_access_denied: "本回合无权访问媒体或发送附件。", media_not_found: "本会话这条消息没有可访问的附件。",
  attachment_path_ambiguous: "指定文件路径时请用 ordinal 选择一个附件。", workspace_conflict: "沙箱运行时已重置，请重试保存附件。",
};
export function createMediaExtension(deps: MediaDeps) {
  const audit = async (kind: "media_recall" | "media_send", trace: MediaTrace, detail: object) => {
    if (deps.record) try { await trace.run("audit", () => deps.record!(kind, { ...trace.summary(), ...detail })); } catch {}
  };
  async function boundary(kind: "media_recall" | "media_send", api: ToolExecutionApi, context: Context, input: { messageId?: string; ordinal?: number }, work: (t: MediaTrace) => Promise<ToolExecutionResult>) {
    const trace = new MediaTrace(input, deps.log);
    try {
      await trace.run("authorize", async () => { if (!await deps.allowed(api, context, kind)) throw new Error("media_access_denied"); if (deps.scope) trace.setScope(await deps.scope(api, context)); });
      const result = await trace.run(kind === "media_recall" ? "recall" : "send", () => work(trace));
      await audit(kind, trace, { result: "ok" });
      return result;
    } catch (error) {
      const detail = mediaErrorDetail(error);
      await audit(kind, trace, { result: detail.code, ...detail });
      return text(`${detail.code}：${MEDIA_ERRORS[detail.code] ?? "附件访问失败；请按错误码与诊断编号排查。"}（traceId: ${trace.id}）`, true);
    }
  }
  const qqRead = defineTool({
    name: "qq_read", replay: "safe", parameters: QqReadParameters,
    description: "统一读取 QQ 会话内容与媒体附件：kind='context' 查聊天记录或单条引用原文（主人直接消息或定时任务可传 target）；kind='image' 按 message_id 取回图片；kind='attachment' 按 message_id 取回附件（有工作区权限默认保存为 7 天私有 r2:// 引用，传 path 可存进当前工作区）。",
    execute: async (args, api, context) => {
      if (args.kind === "context") {
        if (args.ordinal !== undefined || args.path !== undefined) return text("invalid_request：kind='context' 不接受 ordinal 或 path。", true);
        if (!deps.readContext) return text("context_unavailable", true);
        return deps.readContext({
          ...(args.message_id ? { message_id: args.message_id } : {}),
          ...(args.query ? { query: args.query } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.before !== undefined ? { before: args.before } : {}),
          ...(args.target ? { target: args.target } : {}),
        }, api, context);
      }
      if (!args.message_id) return text("invalid_request：取回图片或附件必须提供 message_id。", true);
      if (args.query !== undefined || args.limit !== undefined || args.before !== undefined || args.target !== undefined) return text("invalid_request：媒体提取不接受 context 查询参数。", true);
      if (args.kind === "image" && args.path !== undefined) return text("invalid_request：kind='image' 不接受 path，请改用 kind='attachment'。", true);
      const imageOnly = args.kind === "image", messageId = args.message_id;
      return boundary("media_recall", api, context, { messageId, ordinal: args.ordinal }, async trace => {
        const repository = await trace.run("repository", () => deps.repository(api, context)), writable = !imageOnly && await deps.canWriteWorkspace(api, context);
        if (args.path !== undefined && !writable) throw new Error("permission_denied");
        const destination = typeof args.path === "string" ? attachmentPath(args.path) : undefined;
        const media = await trace.run("lookup", () => deps.lookup(messageId, api, context, { ordinal: args.ordinal, ...(imageOnly ? { kind: "image" } : {}) }, trace));
        const selected = media.filter(i => (!imageOnly || i.kind === "image") && (args.ordinal === undefined || i.ordinal === args.ordinal)).slice(0, 5);
        if (!selected.length) throw new Error("media_not_found");
        if (destination && selected.length > 1) throw new Error("attachment_path_ambiguous");
        const output: ToolExecutionResult["output"] = [];
        for (const item of selected) {
          const itemTrace = trace.forOrdinal(item.ordinal), { ref, bytes, name, mime } = await readHostMedia(item, deps.bridge, repository, itemTrace), kind = ref?.kind ?? item.kind;
          if (writable) {
            const filename = [".", "..", ".git", ".wrangler", "node_modules"].includes(name) || pathEncoder.encode(name).length > 255 ? "attachment" : name;
            const path = destination ?? temporaryFileRef(`attachments/${sha256Hex(bytes)}/${filename}`);
            await itemTrace.run("workspace_write", () => deps.storeFile(path, bytes, api, context));
            output.push({ type: "text", text: JSON.stringify({ path, name, kind, bytes: bytes.byteLength, mime }) });
          } else {
            const asset = ref ?? await itemTrace.run("store", () => repository.put({ bytes, name, mime, kind }));
            output.push({ type: "text", text: JSON.stringify(asset) });
          }
          if (kind === "image") output.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: mime });
        }
        return { output };
      });
    },
  });
  return defineExtension({
    name: "cs.media",
    tools: [qqRead, defineTool({
      name: "send_file", replay: "unsafe", description: "通过当前授权路由发送沙箱 /scratch、/workspace、/out 文件或私有 r2:// 对象（单文件上限 10MiB）。主人回合可传 sandboxId 从已分配工作区（含子 agent 沙箱）发送；省略则用当前沙箱。",
      parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }), name: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })), sandboxId: Type.Optional(ResourceIdSchema),
        target: Type.Optional(Type.String({ pattern: "^qq:(group|private):[1-9][0-9]{0,19}$", description: "默认发送到当前回复通道（网页回合省略时只展示在网页）；需发往指定 QQ 会话时填 qq:group:ID 或 qq:private:ID。" })) }, { additionalProperties: false }),
      execute: (args, api, context) => boundary("media_send", api, context, {}, async trace => {
        const repository = await trace.run("repository", () => deps.repository(api, context)), sandbox = await deps.sandbox(api, context, args.sandboxId);
        const ref = await trace.run("export", () => sandbox.exportAsset(args.path, repository.scope, args.name));
        const to: Target | undefined = args.target ? args.target.startsWith("qq:group:") ? { kind: "group", groupId: args.target.slice(9) } : { kind: "private", userId: args.target.slice(11) } : undefined;
        const receipt = await trace.run("deliver", () => deps.deliver(ref, api, context, to));
        const status = typeof receipt === "object" && receipt !== null && "status" in receipt && typeof receipt.status === "string" ? receipt.status : undefined;
        return {
          ...text(JSON.stringify(receipt)),
          ...(status !== undefined ? { details: { status } } : {}),
        };
      }),
    })].map(tool => ({ ...tool, callers: ["model"] as const })),
  });
}
