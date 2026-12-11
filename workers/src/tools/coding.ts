import type { Context } from "@earendil-works/chord/context";
import { sha256Hex } from "../shared/hash";
import { Type, type Static, type TSchema } from "typebox";
import { defineExtension, defineTool, section, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { Check } from "typebox/value";
import type { SandboxDO } from "../sandbox/do";
import { CreateResourceSchema, ResourceIdSchema, ResourceListSchema, SandboxResourceSchema } from "../sandbox/resources";
import { CLOUDFLARE_INSTRUCTIONS, CLOUDFLARE_RESOURCE_INSTRUCTIONS, decodeFileRead, EXEC_MAX_TIMEOUT_MS, formatBashOutput, isUnexpectedSandboxFailure, normalizeToolPath, OUT_ROOT, SCRATCH_ROOT, sandboxFailure, WORKSPACE_ROOT, type SandboxFailure, type ReadResult } from "../sandbox/client";

type SandboxApi = Pick<SandboxDO, "exec" | "readFile" | "writeFile" | "editFile" | "readObject">;
type WorkspaceReadInput = NonNullable<Parameters<SandboxApi["readFile"]>[1]> & { workspace: string; path: string };
type CodingAuditKind = "coding_exec" | "coding_read" | "coding_write" | "coding_edit";
type CodingDeps = {
  allowed(api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context, kind?: CodingAuditKind): Promise<boolean>;
  sectionAllowed?: (api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context) => boolean | Promise<boolean>;
  sandbox(id: string | undefined, api: ToolExecutionApi, context: Context): SandboxApi | Promise<SandboxApi>; resourceInstructions?: boolean;
  readFile?(input: { path: string; workspace?: string; sandboxId?: string; offset?: number; limit?: number }, api: ToolExecutionApi, context: Context): Promise<ReadResult | undefined>;
  readWorkspace?(input: WorkspaceReadInput, api: ToolExecutionApi, context: Context): Promise<ReadResult>;
  record(kind: CodingAuditKind, detail: object): Promise<unknown>;
  onError?(info: { kind: CodingAuditKind; code: SandboxFailure; error: unknown; ms: number; sandboxId?: string }, api: ToolExecutionApi, context: Context): void | Promise<void>;
};
const DEFAULT_TIMEOUT_S = 60, NOT_ALLOWED = "本回合无权使用沙箱工具。";
const FAILURES: Record<SandboxFailure, string> = {
  workspace_quota: "操作被拒绝：/scratch 归档单次非缓存内容最多 32MiB / 5000 个文件且禁符号链接（写入单文件上限 10MiB）；临时大文件、下载或含软链目录请放 /tmp，大交付物放 /out 或 r2://；容器已重置，未提交变更已丢弃。",
  persistence_failed: "命令已执行，但持久化失败；文件变更未确认，不能当作成功，也不要盲目重跑有副作用的命令。",
  operation_unknown: "命令结果不确定，系统不会自动重新运行；请先检查外部副作用与已提交文件。",
  operation_expired: "该操作早已执行，详细结果已过期；不会重新运行。", operation_conflict: "同一个操作ID不能执行不同参数。", workspace_conflict: "工作区状态冲突，请重试。",
  blob_corrupt: "文件校验失败，操作未提交。", sandbox_unavailable: "沙箱容器暂时起不来，请稍后再试；一直不行就告诉主人。",
  path_denied: `路径只能在 ${SCRATCH_ROOT}、${WORKSPACE_ROOT} 或 ${OUT_ROOT} 下，也不能经符号链接指到外面。`,
  not_found: "文件或目录不存在；若是目录或不确定文件名，请先用 r2_list（r2://）或 bash 的 ls（容器路径）列出目录，禁止反复猜测文件名。", is_directory: "这是目录；容器路径用 bash 的 ls 查看，r2:// 持久目录用 r2_list({prefix}) 列出内容。", not_a_directory: "工作目录不存在或不是目录。",
  binary_file: "这是非图片二进制文件；可以用 bash（file、xxd 等）查看。", too_large: "文件超过 10 MiB；用 bash 的 head、tail、grep 分段查看。",
  output_limit: "输出超出限制。", skill_deps_install_failed: "技能 npm 依赖安装失败。", skill_markdown_missing: "技能目录缺少 SKILL.md。",
  skill_too_many_files: "技能目录文件数超过上限。", skill_too_large: "SKILL.md 超过大小上限。", file_too_large: "技能附件超过单文件大小上限。",
  files_too_large: "技能附件总大小超过上限。", skill_binary_file: "技能目录仅允许 UTF-8 文本文件，禁止二进制或 NUL 字节。",
  offset_out_of_range: "offset 超过了文件总行数。", edit_not_found: "有一处 oldText 在文件里找不到；先 read 确认原文（含空白与缩进）。",
  edit_ambiguous: "有一处 oldText 在文件里出现不止一次；带上更多上下文让它唯一。", edit_overlap: "几处 edits 互相重叠；合并成一处。",
  permission_denied: "没有权限。", layerfs_unconfigured: "持久化 LayerFS 存储尚未完成绑定或密钥配置。", invalid_request: "参数无效。", sandbox_error: "沙箱返回了意外错误。",
};
export const SandboxReadOutput = Type.Union([
  Type.Object({ kind: Type.Literal("text"), text: Type.String() }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("image"), image: Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }, { additionalProperties: false }) }, { additionalProperties: false }),
]);
const text = (value: string, isError = false): ToolExecutionResult => ({ ...(isError ? { isError } : {}), output: [{ type: "text", text: value }] });
export function readToolResult(file: ReadResult): ToolExecutionResult {
  if ("kind" in file) { const image = { type: "image" as const, data: file.data, mimeType: file.mimeType }; return { output: [image], structuredOutput: { kind: "image", image } }; }
  const more = file.endLine < file.totalLines ? `\n\n[Showing lines ${file.startLine}-${file.endLine} of ${file.totalLines}. Use offset=${file.endLine + 1} to continue.]` : "";
  const value = (file.text || "(empty)") + more;
  return { ...text(value), structuredOutput: { kind: "text", text: value } };
}
type CodingArgs<P extends TSchema> = Parameters<ToolRegistration<P>["execute"]>[0];
type CodingTool<P extends TSchema> = Omit<ToolRegistration<P>, "execute"> & {
  kind: CodingAuditKind; audit?(args: CodingArgs<P>): object;
  run(args: CodingArgs<P>, sandbox: SandboxApi, api: ToolExecutionApi, context: Context): Promise<{ result: ToolExecutionResult; outcome?: string; audit?: object }>;
};
function codingTool<P extends TSchema>(deps: CodingDeps, { kind, audit, run, ...tool }: CodingTool<P>) {
  return defineTool({ ...tool, execute: async (args, api, context) => {
    if (!await deps.allowed(api, context, kind)) return text(NOT_ALLOWED, true);
    const started = Date.now(), before = audit?.(args) ?? {};
    const sandboxId = args && typeof args === "object" && "sandboxId" in args && typeof args.sandboxId === "string" ? args.sandboxId : undefined;
    try {
      const sb = await deps.sandbox(sandboxId, api, context);
      const { result, outcome, audit: after } = await run(args, sb, api, context);
      await deps.record(kind, { result: outcome ?? "ok", ...before, ...after, ms: Date.now() - started });
      return result;
    } catch (error) {
      const code = sandboxFailure(error), ms = Date.now() - started;
      await deps.record(kind, { result: code, ...before, ms });
      if (isUnexpectedSandboxFailure(code)) await Promise.resolve(deps.onError?.({ kind, code, error, ms, ...(sandboxId ? { sandboxId } : {}) }, api, context)).catch(() => {});
      const detail = code === "workspace_quota" && error instanceof Error && error.message.includes(":") ? `\n${error.message.slice(error.message.indexOf(":") + 1, 1800)}` : "";
      return text(`${code}：${FAILURES[code]}${detail}`, true);
    }
  } });
}
const sandboxTarget = { sandboxId: Type.Optional(ResourceIdSchema) };
const EditParams = Type.Object({
  ...sandboxTarget, path: Type.String({ minLength: 1, description: `Path to the file to edit (relative to workspace root, or under ${SCRATCH_ROOT}, ${WORKSPACE_ROOT}, or ${OUT_ROOT})` }),
  edits: Type.Array(Type.Object({
    oldText: Type.String({ minLength: 1, description: "Exact text for one targeted replacement. Must be unique in the original file and must not overlap with other edits[].oldText." }),
    newText: Type.String({ description: "Replacement text for this targeted edit." }),
  }, { additionalProperties: false }), { minItems: 1, description: "Targeted replacements matched against the original file (not incrementally). Do not overlap or nest; merge adjacent changes into one edit." }),
}, { additionalProperties: false });
function prepareEditArguments(input: unknown): Static<typeof EditParams> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input as Static<typeof EditParams>;
  const args: Record<string, unknown> = { ...input };
  if (typeof args.edits === "string") { try { args.edits = JSON.parse(args.edits); } catch {} }
  if (args.edits && typeof args.edits === "object" && !Array.isArray(args.edits)) args.edits = [args.edits];
  if (typeof args.oldText === "string" && typeof args.newText === "string") {
    args.edits = [...Array.isArray(args.edits) ? args.edits : [], { oldText: args.oldText, newText: args.newText }];
    delete args.oldText; delete args.newText;
  }
  return args as Static<typeof EditParams>;
}
export function createCodingExtension(deps: CodingDeps) {
  const tools = [
    codingTool(deps, {
      name: "read", kind: "coding_read", replay: "safe", structuredOutputSchema: SandboxReadOutput,
      description: `Read a text file or image from the sandbox or private R2 storage (requires an exact file path; use r2_list for r2:// directories or bash ls for ${SCRATCH_ROOT}/${WORKSPACE_ROOT} directories, never guess filenames). Images return structured content for image(result.image). Text truncates at 2000 lines or 50KB; use offset/limit for large files. Relative paths resolve against workspace root (${SCRATCH_ROOT} or ${WORKSPACE_ROOT}); pass r2://... to read durable objects without booting a container. Owner turns may set workspace="group:<id>" to read that group's r2:// object.`,
      parameters: Type.Object({ ...sandboxTarget,
        path: Type.String({ minLength: 1, description: `Path to read (relative to workspace root, under ${SCRATCH_ROOT}, ${WORKSPACE_ROOT}, ${OUT_ROOT}, or r2://...)` }),
        workspace: Type.Optional(Type.String({ pattern: "^group:[1-9][0-9]{0,19}$", description: "Owner-only target group workspace for r2:// objects; omitted reads the current sandbox" })),
        offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed start line number" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read" })),
      }, { additionalProperties: false }),
      run: async ({ path, workspace, sandboxId, offset, limit }, sandbox, api, context) => {
        if (workspace !== undefined && sandboxId !== undefined) throw new Error("invalid_request");
        if (workspace !== undefined && !deps.readWorkspace) throw new Error("permission_denied");
        const attachment = await deps.readFile?.({ path, workspace, sandboxId, offset, limit }, api, context);
        if (!attachment && workspace === undefined && path.startsWith("r2://") && path.endsWith("/")) {
          throw new Error("is_directory");
        }
        const file = attachment ?? (workspace !== undefined && deps.readWorkspace
          ? await deps.readWorkspace({ workspace, path, offset, limit }, api, context)
          : path.startsWith("r2://") ? decodeFileRead(await sandbox.readObject(path), { offset, limit }) : await sandbox.readFile(normalizeToolPath(path), { offset, limit }));
        return { result: readToolResult(file) };
      },
    }),
    codingTool(deps, {
      name: "write", kind: "coding_write", replay: "safe",
      description: `Write content to a sandbox file (${SCRATCH_ROOT}, ${WORKSPACE_ROOT}, or ${OUT_ROOT}). Relative paths resolve against the workspace root; use r2_write for explicit R2 objects. Creates parent directories automatically.`,
      parameters: Type.Object({ ...sandboxTarget, path: Type.String({ minLength: 1, description: `Path to write (relative to workspace root or under ${SCRATCH_ROOT}, ${WORKSPACE_ROOT}, or ${OUT_ROOT})` }), content: Type.String({ description: "File content to write" }) }, { additionalProperties: false }),
      run: async ({ path, content }, sandbox, api) => { const t = normalizeToolPath(path), { bytes } = await sandbox.writeFile(t, content, `task:${api.taskId}`); return { result: text(`Successfully wrote ${bytes} bytes to ${t}`) }; },
    }),
    codingTool(deps, {
      name: "edit", kind: "coding_edit", replay: "safe", parameters: EditParams, prepareArguments: prepareEditArguments,
      description: "Edit a single sandbox file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file; merge adjacent changes into one edit.",
      run: async ({ path, edits }, sandbox, api) => { const t = normalizeToolPath(path), { replaced } = await sandbox.editFile(t, edits, `task:${api.taskId}`); return { result: text(`Successfully replaced ${replaced} block(s) in ${t}.`) }; },
    }),
    codingTool(deps, {
      name: "bash", kind: "coding_exec", replay: "unsafe", outputLimits: { retain: "tail", maxLines: 50_000 }, audit: ({ command }) => ({ commandLength: command.length }),
      description: `Execute a bash command in the sandbox (default cwd=${SCRATCH_ROOT} for scratch, ${WORKSPACE_ROOT} for layerfs). Files written to ${OUT_ROOT} export as 7-day r2:// outputs on normal exit. Returns a plain text string (not a {content:[...]} object) containing stdout, stderr (up to 48KB combined, preserving both stdout and stderr tails when both are present), and non-zero exit status; default timeout ${DEFAULT_TIMEOUT_S}s, max ${EXEC_MAX_TIMEOUT_MS / 1000}s.`,
      parameters: Type.Object({ ...sandboxTarget, command: Type.String({ minLength: 1, description: "Bash command to execute" }), cwd: Type.Optional(Type.String({ minLength: 1, description: "Working directory (defaults to workspace root)" })),
        timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: EXEC_MAX_TIMEOUT_MS / 1000, description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_S}, max ${EXEC_MAX_TIMEOUT_MS / 1000})` })) }, { additionalProperties: false }),
      run: async ({ command, cwd, timeout }, sandbox, api) => {
        const seconds = timeout ?? DEFAULT_TIMEOUT_S;
        const run = await sandbox.exec(command, { ...(cwd !== undefined ? { cwd: normalizeToolPath(cwd) } : {}), timeoutMs: Math.ceil(seconds * 1000), operationId: `task:${api.taskId}` });
        const status = run.timedOut
          ? `Command timed out after ${seconds} seconds (sandbox container was reset to terminate background processes; uncommitted workspace changes from this command were discarded; sandbox commands are capped at ${EXEC_MAX_TIMEOUT_MS / 1000}s—split into smaller steps or use lightweight checks)`
          : run.oomKilled
            ? run.code === null
              ? "Command killed by container memory limit (OOM; container was reset; reduce peak memory usage or process data in smaller chunks)"
              : `Command hit container memory limit (OOM, exit code ${run.code}; reduce peak memory usage or process data in smaller chunks)`
            : run.code === null
              ? "Command terminated by signal (container was reset; uncommitted workspace changes from this command were discarded)"
              : run.code === 0 ? "" : `Command exited with code ${run.code}`;
        const exported = run.outputs?.length ? `[exported outputs]\n${run.outputs.map(i => `- ${i.name} (${i.bytes} B) -> ${i.path}`).join("\n")}` : "";
        return {
          result: text(formatBashOutput({ stdout: run.stdout, stderr: run.stderr, exported, status }), status !== ""),
          outcome: run.timedOut ? "timeout" : run.oomKilled ? "oom_killed" : "ok",
          audit: { code: run.code, ...(run.oomKilled ? { oomKilled: true } : {}) },
        };
      },
    }),
  ];
  return defineExtension({
    name: "cs.coding",
    sections: [section("sandbox", async (api, context) => api.agent.callable.some(t => t.name === "bash") && await (deps.sectionAllowed ?? deps.allowed)({ ...api.read, conversationId: api.conversationId }, context)
      ? CLOUDFLARE_INSTRUCTIONS + (deps.resourceInstructions ? CLOUDFLARE_RESOURCE_INSTRUCTIONS : "") : undefined)],
    tools: tools.map(tool => ({ ...tool, callers: ["tools"] as const })),
  });
}
const DeleteResourceResultSchema = Type.Object({ deleted: Type.Literal(true), sandboxId: ResourceIdSchema }, { additionalProperties: false });
const KNOWN_DELETE_ERRORS = new Set(["not_found", "cannot_delete_default_sandbox", "sandbox_in_use", "invalid_request"]);

export function sandboxResourceTools(resources: { list(): Promise<Static<typeof ResourceListSchema>>; create(operationId: string, input: Static<typeof CreateResourceSchema>): Promise<Static<typeof SandboxResourceSchema>>; remove(sandboxId: string): Promise<{ deleted: true; sandboxId: string }>; allowed(api: ToolExecutionApi, context: Context): Promise<boolean>; onError?(error: unknown, api: ToolExecutionApi, context: Context): void | Promise<void> }) {
  function resourceResult<S extends TSchema>(schema: S, result: Static<S>): ToolExecutionResult {
    const raw = JSON.stringify(result), value: unknown = JSON.parse(raw);
    return Check(schema, value) ? { ...text(raw), structuredOutput: value } : text("invalid_resource：Cloudflare 工作区记录无效。", true);
  }
  return [
    defineTool({ name: "sandbox_list", replay: "safe", callers: ["tools"], description: "List available Cloudflare sandbox workspaces (resources) and the default assignedSandboxId for this thread.",
      parameters: Type.Object({}, { additionalProperties: false }), structuredOutputSchema: ResourceListSchema,
      execute: async (_a, api, c) => await resources.allowed(api, c) ? resourceResult(ResourceListSchema, await resources.list()) : text(NOT_ALLOWED, true) }),
    defineTool({ name: "sandbox_create", replay: "safe", callers: ["tools"], description: "Create an isolated Cloudflare sandbox workspace (optional label up to 80 chars; storage: \"scratch\" for 48h /scratch or \"layerfs\" for permanently durable /workspace). Pass the returned id to subagent.spawn.sandboxId to assign it to subagents.",
      parameters: CreateResourceSchema, structuredOutputSchema: SandboxResourceSchema,
      execute: async (args, api, c) => {
        if (!await resources.allowed(api, c)) return text(NOT_ALLOWED, true);
        try { return resourceResult(SandboxResourceSchema, await resources.create("task:" + sha256Hex(String(api.taskId)), args)); }
        catch (err) {
          if (isUnexpectedSandboxFailure(sandboxFailure(err))) await Promise.resolve(resources.onError?.(err, api, c)).catch(() => {});
          return text((err instanceof Error && /^[a-z_]{1,100}$/.test(err.message) ? err.message : "sandbox_error") + "：无法创建 Cloudflare 工作区。", true);
        }
      } }),
    defineTool({ name: "sandbox_delete", replay: "unsafe", callers: ["tools"], description: "Delete an isolated Cloudflare sandbox workspace created by sandbox_create after its subagents finish, purging its container, workspace storage (/scratch backup or LayerFS /workspace), and r2:// files to reclaim the 256-slot quota. Cannot delete the default workspace or a workspace with running subagents.",
      parameters: Type.Object({ sandboxId: ResourceIdSchema }, { additionalProperties: false }), structuredOutputSchema: DeleteResourceResultSchema,
      execute: async ({ sandboxId }, api, c) => {
        if (!await resources.allowed(api, c)) return text(NOT_ALLOWED, true);
        try { return resourceResult(DeleteResourceResultSchema, await resources.remove(sandboxId)); }
        catch (err) {
          const code = err instanceof Error && /^[a-z_]{1,100}$/.test(err.message) ? err.message : "sandbox_error";
          if (!KNOWN_DELETE_ERRORS.has(code)) await Promise.resolve(resources.onError?.(err, api, c)).catch(() => {});
          return text(`${code}：无法回收 Cloudflare 工作区。`, true);
        }
      } }),
  ];
}
