import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { SandboxReadOutput, readToolResult } from "./coding";
import { decodeFileRead, formatSandboxFailure, isLoggableSandboxFailure, isUnexpectedSandboxFailure, normalizeToolPath, sandboxFailure, type SandboxFailure } from "../sandbox/client";
import { ResourceIdSchema } from "../sandbox/resources";
import { persistentFileKey } from "../sandbox/object-files";
import type { SandboxDO } from "../sandbox/do";

type Access = Pick<SandboxDO, "readObject" | "writeObject" | "readBlob" | "writeFile" | "listObjects">;
type ObjectToolName = "r2_list" | "r2_read" | "r2_write";
type ObjectFileToolOptions = {
  listWorkspace?(input: { workspace: string; prefix?: string; limit?: number }, api: ToolExecutionApi, context: Context): ReturnType<Access["listObjects"]>;
};
const key = Type.String({ minLength: 1, description: "Private R2 object key or r2:// reference returned by a tool" });
const path = Type.String({ minLength: 1, description: "File path under sandbox /scratch, /workspace, or /out" });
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
  if (tool === "r2_read" && code === "is_directory") {
    return `${code}：这是 r2:// 目录前缀；请改用 r2_list({prefix}) 列出目录内容，严禁反复试猜文件名。`;
  }
  if (tool === "r2_read" && code === "not_found") {
    return `${code}：对象不存在；若是目录或不确定文件名，请先用 r2_list({prefix}) 列出目录，不要猜测文件名。`;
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
  const run = (tool: ObjectToolName, api: ToolExecutionApi, context: Context, fn: (store: Access) => Promise<ToolExecutionResult>, sandboxId?: string, readKey?: string) =>
    guard(tool, api, context, async () => fn(await access(api, context, sandboxId, readKey)), sandboxId);
  return defineExtension({
    name: "cs.object-files",
    tools: [
      defineTool({ name: "r2_list", callers: ["tools"], replay: "safe", structuredOutputSchema: R2ListOutput,
        description: "List private R2 objects under an optional prefix or directory (e.g., 'home/notes/' or 'r2://home/'; omit prefix or pass '' / 'r2://' for root; r2://.tmp/ temporary outputs cannot be listed). Always call r2_list first when inspecting or inventorying a workspace or r2:// directory instead of guessing filenames. Owner direct turns may pass sandboxId or workspace='group:<id>' to list another authorized workspace.",
        parameters: Type.Object({
          prefix: Type.Optional(Type.String({ maxLength: 1024, description: "Optional R2 key prefix or directory path (include trailing '/' for a directory, e.g., 'home/notes/')" })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: "Maximum number of files to return (default 500, max 1000)" })),
          sandboxId: Type.Optional(ResourceIdSchema),
          workspace: Type.Optional(Type.String({ pattern: "^group:[1-9][0-9]{0,19}$", description: "Owner-only target group workspace for r2:// objects; omitted lists the current sandbox" })),
        }, { additionalProperties: false }),
        execute: (args, api, context) => guard("r2_list", api, context, async () => {
          if (args.workspace !== undefined && args.sandboxId !== undefined) throw new Error("invalid_request");
          let listed: Awaited<ReturnType<Access["listObjects"]>>;
          if (args.workspace !== undefined) {
            if (!options?.listWorkspace) throw new Error("permission_denied");
            listed = await options.listWorkspace({ workspace: args.workspace, prefix: args.prefix, limit: args.limit }, api, context);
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
      defineTool({ name: "r2_read", callers: ["tools"], replay: "safe", structuredOutputSchema: SandboxReadOutput,
        description: "Read a private R2 object as text or image (requires an exact key, not a directory—use r2_list to discover keys in a directory). Owner turns may specify sandboxId to read from another workspace. Pass path to copy raw bytes into sandbox /scratch for bash.",
        parameters: Type.Object({ key, sandboxId: Type.Optional(ResourceIdSchema), path: Type.Optional(path), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }),
        execute: (args, api, context) => run("r2_read", api, context, async store => {
          if (args.key.endsWith("/")) throw new Error("is_directory");
          const bytes = await store.readObject(args.key);
          if (args.path !== undefined) {
            const target = normalizeToolPath(args.path), destination = args.sandboxId ? await access(api, context) : store;
            await destination.writeFile(target, bytes, `r2-import:${api.taskId}`);
            const text = `Copied ${bytes.length} bytes to ${target}`;
            return { ...reply(text), structuredOutput: { kind: "text", text } };
          }
          return readToolResult(decodeFileRead(bytes, args));
        }, args.sandboxId, args.path === undefined ? args.key : undefined) }),
      defineTool({ name: "r2_write", callers: ["tools"], replay: "unsafe",
        description: "Store text under a private R2 key, or upload an existing /scratch file via path (provide exactly one of content or path). Objects persist across container restarts; .tmp/ keys are reserved for temporary outputs.",
        parameters: Type.Object({ key, content: Type.Optional(Type.String()), path: Type.Optional(path) }, { additionalProperties: false }),
        execute: (args, api, context) => run("r2_write", api, context, async store => {
          if (args.content !== undefined && args.path !== undefined) throw new Error("invalid_request");
          let data: string | Uint8Array;
          if (args.content !== undefined) data = args.content;
          else if (args.path !== undefined) data = (await store.readBlob(normalizeToolPath(args.path))).bytes;
          else throw new Error("invalid_request");
          const k = persistentFileKey(args.key);
          return reply(JSON.stringify({ key: k, path: "r2://" + k, bytes: (await store.writeObject(k, data)).bytes }));
        }) }),
    ],
  });
}
