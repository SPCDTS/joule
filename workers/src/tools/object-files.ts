import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { formatSandboxFailure, isLoggableSandboxFailure, isUnexpectedSandboxFailure, normalizeGroupWorkspace, normalizeToolPath, sandboxFailure, type SandboxFailure } from "../sandbox/client";
import { ResourceIdSchema } from "../sandbox/resources";
import { persistentFileKey } from "../sandbox/object-files";
import { R2_TRANSFER_DEFAULT_TTL_SECONDS, R2_TRANSFER_MAX_BYTES_CAP, R2_TRANSFER_MAX_TTL_SECONDS, R2_TRANSFER_MIN_TTL_SECONDS, type R2TransferDirection, type R2TransferLinkResult } from "../sandbox/r2-transfer";
import type { SandboxDO } from "../sandbox/do";

type Access = Pick<SandboxDO, "readObject" | "writeObject" | "readBlob" | "writeFile" | "listObjects">;
type ObjectToolName = "r2_list" | "file_copy" | "r2_transfer_link";
type TransferLinkInput = {
  direction: R2TransferDirection;
  path?: string;
  filename?: string;
  ttlSeconds?: number;
  maxBytes?: number;
  oneTime?: boolean;
  sandboxId?: string;
  workspace?: string;
};
type ObjectFileToolOptions = {
  listWorkspace?(input: { workspace: string; prefix?: string; limit?: number }, api: ToolExecutionApi, context: Context): ReturnType<Access["listObjects"]>;
  allowWrite?: boolean | ((api: ToolExecutionApi, context: Context) => boolean | Promise<boolean>);
  createTransferLink?(input: TransferLinkInput, api: ToolExecutionApi, context: Context): Promise<R2TransferLinkResult>;
};
const R2ListOutput = Type.Object({
  files: Type.Array(Type.Object({
    key: Type.String(),
    path: Type.String(),
    bytes: Type.Integer({ minimum: 0 }),
    uploadedAt: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false })),
  count: Type.Integer({ minimum: 0 }),
  totalBytes: Type.Integer({ minimum: 0 }),
  truncated: Type.Boolean(),
}, { additionalProperties: false });
const FileCopyOutput = Type.Object({
  from: Type.String(),
  to: Type.String(),
  bytes: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
const R2TransferLinkOutput = Type.Object({
  direction: Type.Union([Type.Literal("upload"), Type.Literal("download")]),
  url: Type.String(),
  path: Type.String(),
  filename: Type.String(),
  expiresAt: Type.Integer({ minimum: 0 }),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1 })),
  bytes: Type.Optional(Type.Integer({ minimum: 0 })),
  oneTime: Type.Boolean(),
  commands: Type.Object({
    curl: Type.String(),
    powershell: Type.String(),
  }, { additionalProperties: false }),
}, { additionalProperties: false });
const reply = (text: string): ToolExecutionResult => ({ output: [{ type: "text", text }] });
const isTempPrefix = (prefix?: string): boolean => {
  if (!prefix) return false;
  const stripped = prefix.startsWith("r2://") ? prefix.slice(5) : prefix;
  const trimmed = stripped.replace(/^\/+/, "");
  return trimmed === ".tmp" || trimmed.startsWith(".tmp/");
};
const formatObjectToolError = (tool: ObjectToolName, code: SandboxFailure, error?: unknown, prefix?: string): string => {
  if (tool === "r2_list" && code === "invalid_request" && isTempPrefix(prefix)) {
    return `${code}：r2://.tmp/ 是临时交付物目录，不支持 r2_list 枚举；请用 r2_list 列出持久目录（如 home/ 或省略 prefix），或直接使用工具返回的具体 r2://.tmp/... 路径。`;
  }
  if (tool === "file_copy" && code === "is_directory") {
    return `${code}：这是 r2:// 目录前缀；请指定精确文件路径或用 r2_list({prefix}) 列出目录内容。`;
  }
  if (tool === "file_copy" && code === "not_found") {
    return `${code}：源文件不存在；若是 r2:// 目录或不确定文件名，请先用 r2_list({prefix}) 列出目录。`;
  }
  if (tool === "r2_transfer_link") {
    const raw = error instanceof Error ? error.message : "";
    if (code === "is_directory") return `${code}：请指定精确的 r2:// 文件路径，而不是目录前缀。`;
    if (code === "not_found") return `${code}：要生成下载链接的目标 r2:// 文件不存在；请先用 r2_list({prefix}) 核对路径。`;
    if (raw === "transfer_token_limit") return "transfer_token_limit：当前未过期的临时直传链接已达上限（500），请稍后重试。";
    if (raw === "readonly_workspace") return "readonly_workspace：当前只读工作区不允许签发上传链接。";
    if (raw === "invalid_media_origin" || raw === "unconfigured" || raw === "invalid_url" || error instanceof TypeError) return "unconfigured：PUBLIC_ORIGIN 未配置合法 HTTPS 域名，无法签发临时直传链接。";
  }
  if (isUnexpectedSandboxFailure(code) || code === "workspace_quota" || code === "layerfs_unconfigured") {
    return formatSandboxFailure(code, error);
  }
  return code;
};

export function objectFileTools(
  access: (api: ToolExecutionApi, context: Context, sandboxId?: string, readKey?: string) => Promise<Access>,
  onError?: (info: { tool: ObjectToolName; code: SandboxFailure; error: unknown; sandboxId?: string }, api: ToolExecutionApi, context: Context) => void | Promise<void>,
  options?: ObjectFileToolOptions,
) {
  const guard = async (
    tool: ObjectToolName,
    api: ToolExecutionApi,
    context: Context,
    work: () => Promise<ToolExecutionResult>,
    sandboxId?: string,
    prefix?: string,
  ): Promise<ToolExecutionResult> => {
    try { return await work(); }
    catch (error) {
      const code = sandboxFailure(error);
      if (isLoggableSandboxFailure(code, error)) await Promise.resolve(onError?.({ tool, code, error, ...(sandboxId ? { sandboxId } : {}) }, api, context)).catch(() => {});
      return { ...reply(formatObjectToolError(tool, code, error, prefix)), isError: true };
    }
  };
  const createTransferLink = options?.createTransferLink;
  return defineExtension({
    name: "cs.object-files",
    tools: [
      defineTool({ name: "r2_list", callers: ["tools"], replay: "safe", structuredOutputSchema: R2ListOutput,
        description: "List private R2 objects under an optional prefix or directory (e.g., 'home/notes/' or 'r2://home/'; omit prefix or pass '' / 'r2://' for root; r2://.tmp/ temporary outputs cannot be listed). Always call r2_list first when inspecting or inventorying a workspace or r2:// directory instead of guessing filenames. Owner direct turns may pass sandboxId or workspace='qq:group:<id>' to list another authorized workspace.",
        parameters: Type.Object({
          prefix: Type.Optional(Type.String({ maxLength: 1024, description: "Optional R2 key prefix or directory path (include trailing '/' for a directory, e.g., 'home/notes/')" })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: "Maximum number of files to return (default 500, max 1000)" })),
          sandboxId: Type.Optional(ResourceIdSchema),
          workspace: Type.Optional(Type.String({ pattern: "^(?:qq:)?group:[1-9][0-9]{0,19}$", description: "Owner-only target group workspace for r2:// objects; omitted lists the current sandbox" })),
        }, { additionalProperties: false }),
        execute: (args, api, context) => guard("r2_list", api, context, async () => {
          if (args.workspace !== undefined && args.sandboxId !== undefined) throw new Error("invalid_request");
          let listed: Awaited<ReturnType<Access["listObjects"]>>;
          if (args.workspace !== undefined) {
            if (!options?.listWorkspace) throw new Error("permission_denied");
            listed = await options.listWorkspace({ workspace: normalizeGroupWorkspace(args.workspace), prefix: args.prefix, limit: args.limit }, api, context);
          } else {
            const store = await access(api, context, args.sandboxId);
            listed = await store.listObjects(args.prefix, args.limit);
          }
          const payload = {
            files: listed.files.map(f => ({ key: f.key, path: `r2://${f.key}`, bytes: f.bytes, uploadedAt: f.uploadedAt })),
            count: listed.files.length,
            totalBytes: listed.totalBytes,
            truncated: listed.truncated,
          };
          return { ...reply(JSON.stringify(payload)), structuredOutput: payload };
        }, args.sandboxId, args.prefix) }),
      defineTool({ name: "file_copy", callers: ["tools"], replay: "unsafe", structuredOutputSchema: FileCopyOutput,
        description: "Losslessly copy a binary or text file between container paths (/workspace, /out, or relative) and private R2 storage (r2://...). Writing to r2:// requires a durable path outside reserved r2://.tmp/. Owner turns may pass fromSandboxId and/or sandboxId to copy across authorized workspaces.",
        parameters: Type.Object({
          from: Type.String({ minLength: 1, maxLength: 1024, description: "Source path (container path or r2://...)" }),
          to: Type.String({ minLength: 1, maxLength: 1024, description: "Destination path (container path or durable r2://...)" }),
          fromSandboxId: Type.Optional(ResourceIdSchema),
          sandboxId: Type.Optional(ResourceIdSchema),
        }, { additionalProperties: false }),
        execute: (args, api, context) => guard("file_copy", api, context, async () => {
          const fromIsR2 = args.from.startsWith("r2://");
          const toIsR2 = args.to.startsWith("r2://");
          if (fromIsR2 && args.from.endsWith("/")) throw new Error("is_directory");
          if (toIsR2 && args.to.endsWith("/")) throw new Error("is_directory");
          if (options?.allowWrite !== undefined) {
            const allowed = typeof options.allowWrite === "function"
              ? await options.allowWrite(api, context)
              : options.allowWrite;
            if (!allowed) throw new Error("readonly_workspace");
          }
          const srcSandboxId = args.fromSandboxId ?? args.sandboxId;
          const dstSandboxId = args.sandboxId;
          const source = await access(api, context, srcSandboxId, fromIsR2 ? args.from : undefined);
          const destination = srcSandboxId === dstSandboxId ? source : await access(api, context, dstSandboxId);
          const bytes = fromIsR2
            ? await source.readObject(args.from)
            : (await source.readBlob(normalizeToolPath(args.from))).bytes;
          let resolvedTo: string;
          let writtenBytes: number;
          if (toIsR2) {
            const key = persistentFileKey(args.to);
            resolvedTo = `r2://${key}`;
            writtenBytes = (await destination.writeObject(key, bytes)).bytes;
          } else {
            resolvedTo = normalizeToolPath(args.to);
            writtenBytes = (await destination.writeFile(resolvedTo, bytes, `copy:${api.taskId}`)).bytes;
          }
          const payload = { from: fromIsR2 ? args.from : normalizeToolPath(args.from), to: resolvedTo, bytes: writtenBytes };
          return { ...reply(JSON.stringify(payload)), structuredOutput: payload };
        }, args.sandboxId ?? args.fromSandboxId) }),
      ...(createTransferLink ? [
        defineTool({ name: "r2_transfer_link", callers: ["tools"], replay: "unsafe", structuredOutputSchema: R2TransferLinkOutput,
          description: "Issue a short-lived signed HTTPS API link for streaming raw file bytes directly between any remote machine (curl / PowerShell / Termux) and private R2 storage (up to 100 MiB, zero DO memory or container wake). Upload links (PUT/POST) are single-use; omitting path stores under 7-day r2://.tmp/... and passing a durable path outside .tmp/ persists it. Download links (GET/HEAD) support byte ranges and curl -C - resume, require an existing r2://... file, are reusable within TTL by default (pass oneTime:true for single-use), and can also be curled into /workspace inside bash for >10 MiB files that exceed file_copy. Owner direct turns may pass sandboxId, or workspace='qq:group:<id>' for download only.",
          parameters: Type.Object({
            direction: Type.Union([Type.Literal("upload"), Type.Literal("download")]),
            path: Type.Optional(Type.String({ maxLength: 1024, description: "For download: required existing r2://... path. For upload: optional durable r2://... path outside .tmp/; omit to use 7-day temporary r2://.tmp/..." })),
            filename: Type.Optional(Type.String({ minLength: 1, maxLength: 255, description: "Optional display/output filename for temp upload path or download Content-Disposition" })),
            ttlSeconds: Type.Optional(Type.Integer({ minimum: R2_TRANSFER_MIN_TTL_SECONDS, maximum: R2_TRANSFER_MAX_TTL_SECONDS, description: `Link TTL in seconds (default ${R2_TRANSFER_DEFAULT_TTL_SECONDS}, range ${R2_TRANSFER_MIN_TTL_SECONDS}-${R2_TRANSFER_MAX_TTL_SECONDS})` })),
            maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: R2_TRANSFER_MAX_BYTES_CAP, description: `Upload byte cap (default and max ${R2_TRANSFER_MAX_BYTES_CAP})` })),
            oneTime: Type.Optional(Type.Boolean({ description: "Download only: expire after the first GET (uploads are always single-use)" })),
            sandboxId: Type.Optional(ResourceIdSchema),
            workspace: Type.Optional(Type.String({ pattern: "^(?:qq:)?group:[1-9][0-9]{0,19}$", description: "Owner-only target group workspace for download links" })),
          }, { additionalProperties: false }),
          execute: (args, api, context) => guard("r2_transfer_link", api, context, async () => {
            if (args.workspace !== undefined && args.sandboxId !== undefined) throw new Error("invalid_request");
            if (args.workspace !== undefined && args.direction === "upload") throw new Error("permission_denied");
            if (args.direction === "download" && !args.path) throw new Error("invalid_request");
            if (args.path?.endsWith("/")) throw new Error("is_directory");
            const payload = await createTransferLink({
              direction: args.direction,
              ...(args.path !== undefined ? { path: args.path } : {}),
              ...(args.filename !== undefined ? { filename: args.filename } : {}),
              ...(args.ttlSeconds !== undefined ? { ttlSeconds: args.ttlSeconds } : {}),
              ...(args.maxBytes !== undefined ? { maxBytes: args.maxBytes } : {}),
              ...(args.oneTime !== undefined ? { oneTime: args.oneTime } : {}),
              ...(args.sandboxId !== undefined ? { sandboxId: args.sandboxId } : {}),
              ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
            }, api, context);
            return { ...reply(JSON.stringify(payload)), structuredOutput: payload };
          }, args.sandboxId, args.path) }),
      ] : []),
    ],
  });
}
