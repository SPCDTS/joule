import type { Context } from "@earendil-works/chord/context";
import { sha256Hex } from "../shared/hash";
import { Type, type Static, type TSchema } from "typebox";
import { defineExtension, defineTool, section, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import { Check } from "typebox/value";
import type { SandboxDO } from "../sandbox/do";
import { CreateResourceSchema, ResourceIdSchema, ResourceListSchema, SandboxResourceSchema, SandboxToolCreateSchema } from "../sandbox/resources";
import { persistentFileKey } from "../sandbox/object-files";
import { CLOUDFLARE_INSTRUCTIONS, CLOUDFLARE_RESOURCE_INSTRUCTIONS, decodeFileRead, EXEC_MAX_TIMEOUT_MS, formatBashOutput, formatSandboxFailure, isLoggableSandboxFailure, isUnexpectedSandboxFailure, normalizeGroupWorkspace, normalizeToolPath, OUT_ROOT, SCRATCH_ROOT, sandboxFailure, WORKSPACE_ROOT, type SandboxFailure, type ReadResult } from "../sandbox/client";

type SandboxApi = Pick<SandboxDO, "exec" | "readFile" | "writeFile" | "editFile" | "readObject" | "writeObject" | "editObject">;
type WorkspaceReadInput = NonNullable<Parameters<SandboxApi["readFile"]>[1]> & { workspace: string; path: string };
type CodingAuditKind = "coding_exec" | "coding_read" | "coding_write" | "coding_edit";
type CodingDeps = {
  allowed(api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context, kind?: CodingAuditKind): Promise<boolean>;
  sectionAllowed?: (api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context) => boolean | Promise<boolean>;
  sandbox(id: string | undefined, api: ToolExecutionApi, context: Context): SandboxApi | Promise<SandboxApi>; resourceInstructions?: boolean;
  readFile?(input: { path: string; workspace?: string; sandboxId?: string; offset?: number; limit?: number }, api: ToolExecutionApi, context: Context): Promise<ReadResult | undefined>;
  readWorkspace?(input: WorkspaceReadInput, api: ToolExecutionApi, context: Context): Promise<ReadResult>;
  turnInfo?(api: Pick<ToolExecutionApi, "snapshot" | "conversationId" | "taskId">, context: Context, target?: { sandboxId?: string }): { turnId?: string; turnFirst?: boolean } | Promise<{ turnId?: string; turnFirst?: boolean }>;
  onContainerUse?(info: { kind: CodingAuditKind; sandboxId?: string }, api: ToolExecutionApi, context: Context): void | Promise<void>;
  record(kind: CodingAuditKind, detail: object): Promise<unknown>;
  onError?(info: { kind: CodingAuditKind; code: SandboxFailure; error: unknown; ms: number; sandboxId?: string }, api: ToolExecutionApi, context: Context): void | Promise<void>;
};
const DEFAULT_TIMEOUT_S = 60, NOT_ALLOWED = "本回合无权使用沙箱工具。";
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
      if (isLoggableSandboxFailure(code, error)) await Promise.resolve(deps.onError?.({ kind, code, error, ms, ...(sandboxId ? { sandboxId } : {}) }, api, context)).catch(() => {});
      return text(formatSandboxFailure(code, error), true);
    }
  } });
}
const sandboxTarget = { sandboxId: Type.Optional(ResourceIdSchema) };
const EditParams = Type.Object({
  ...sandboxTarget, path: Type.String({ minLength: 1, description: `Path to the file to edit (relative to workspace root, under ${SCRATCH_ROOT}, ${WORKSPACE_ROOT}, ${OUT_ROOT}, or durable r2://...)` }),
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
      description: `Read a text file or image from the sandbox or private R2 storage (requires an exact file path; use r2_list for r2:// directories or bash ls for ${SCRATCH_ROOT}/${WORKSPACE_ROOT} directories, never guess filenames). Images return structured content for image(result.image). Text truncates at 2000 lines or 50KB; use offset/limit for large files. Relative paths resolve against workspace root (${SCRATCH_ROOT} or ${WORKSPACE_ROOT}); pass r2://... to read durable objects without booting a container. Owner turns may set workspace="qq:group:<id>" to read that group's r2:// object.`,
      parameters: Type.Object({ ...sandboxTarget,
        path: Type.String({ minLength: 1, description: `Path to read (relative to workspace root, under ${SCRATCH_ROOT}, ${WORKSPACE_ROOT}, ${OUT_ROOT}, or r2://...)` }),
        workspace: Type.Optional(Type.String({ pattern: "^(?:qq:)?group:[1-9][0-9]{0,19}$", description: "Owner-only target group workspace for r2:// objects; omitted reads the current sandbox" })),
        offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-indexed start line number" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read" })),
      }, { additionalProperties: false }),
      run: async ({ path, workspace, sandboxId, offset, limit }, sandbox, api, context) => {
        if (workspace !== undefined && sandboxId !== undefined) throw new Error("invalid_request");
        if (workspace !== undefined && !deps.readWorkspace) throw new Error("permission_denied");
        const normalizedWorkspace = workspace !== undefined ? normalizeGroupWorkspace(workspace) : undefined;
        const attachment = await deps.readFile?.({ path, workspace: normalizedWorkspace, sandboxId, offset, limit }, api, context);
        if (!attachment && normalizedWorkspace === undefined && path.startsWith("r2://") && path.endsWith("/")) {
          throw new Error("is_directory");
        }
        if (!attachment && normalizedWorkspace === undefined && !path.startsWith("r2://")) {
          const turn = await deps.turnInfo?.(api, context, { sandboxId });
          const file = await sandbox.readFile(normalizeToolPath(path), { offset, limit, ...turn });
          await Promise.resolve(deps.onContainerUse?.({ kind: "coding_read", sandboxId }, api, context)).catch(() => {});
          return { result: readToolResult(file) };
        }
        const file = attachment ?? (normalizedWorkspace !== undefined && deps.readWorkspace
          ? await deps.readWorkspace({ workspace: normalizedWorkspace, path, offset, limit }, api, context)
          : decodeFileRead(await sandbox.readObject(path), { offset, limit }));
        return { result: readToolResult(file) };
      },
    }),
    codingTool(deps, {
      name: "write", kind: "coding_write", replay: "safe",
      description: `Write content to a sandbox file (${SCRATCH_ROOT}, ${WORKSPACE_ROOT}, or ${OUT_ROOT}) or durable R2 object (r2://...; rejects reserved r2://.tmp/). Relative paths resolve against the workspace root. R2 writes do not boot a container. Creates parent directories automatically.`,
      parameters: Type.Object({ ...sandboxTarget, path: Type.String({ minLength: 1, description: `Path to write (relative to workspace root, under ${SCRATCH_ROOT}, ${WORKSPACE_ROOT}, ${OUT_ROOT}, or durable r2://...)` }), content: Type.String({ description: "File content to write" }) }, { additionalProperties: false }),
      run: async ({ path, content, sandboxId }, sandbox, api, context) => {
        if (path.startsWith("r2://")) {
          if (path.endsWith("/")) throw new Error("is_directory");
          const key = persistentFileKey(path);
          const { bytes } = await sandbox.writeObject(key, content);
          return { result: text(`Successfully wrote ${bytes} bytes to r2://${key}`) };
        }
        const t = normalizeToolPath(path), turn = await deps.turnInfo?.(api, context, { sandboxId });
        const { bytes } = await sandbox.writeFile(t, content, `task:${api.taskId}`, turn);
        await Promise.resolve(deps.onContainerUse?.({ kind: "coding_write", sandboxId }, api, context)).catch(() => {});
        return { result: text(`Successfully wrote ${bytes} bytes to ${t}`) };
      },
    }),
    codingTool(deps, {
      name: "edit", kind: "coding_edit", replay: "safe", parameters: EditParams, prepareArguments: prepareEditArguments,
      description: "Edit a single sandbox file or durable R2 object (r2://...; rejects reserved r2://.tmp/) using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file; merge adjacent changes into one edit.",
      run: async ({ path, edits, sandboxId }, sandbox, api, context) => {
        if (path.startsWith("r2://")) {
          if (path.endsWith("/")) throw new Error("is_directory");
          const key = persistentFileKey(path);
          const { replaced } = await sandbox.editObject(key, edits);
          return { result: text(`Successfully replaced ${replaced} block(s) in r2://${key}.`) };
        }
        const t = normalizeToolPath(path), turn = await deps.turnInfo?.(api, context, { sandboxId });
        const { replaced } = await sandbox.editFile(t, edits, `task:${api.taskId}`, turn);
        await Promise.resolve(deps.onContainerUse?.({ kind: "coding_edit", sandboxId }, api, context)).catch(() => {});
        return { result: text(`Successfully replaced ${replaced} block(s) in ${t}.`) };
      },
    }),
    codingTool(deps, {
      name: "bash", kind: "coding_exec", replay: "unsafe", outputLimits: { retain: "tail", maxLines: 50_000 }, audit: ({ command }) => ({ commandLength: command.length }),
      description: `Execute a bash command in the sandbox (default cwd=${SCRATCH_ROOT} for scratch, ${WORKSPACE_ROOT} for layerfs). Files written to ${OUT_ROOT} export as 7-day r2:// outputs on normal exit. Returns a plain text string (not a {content:[...]} object) containing stdout, stderr (up to 48KB combined, preserving both stdout and stderr tails when both are present), and non-zero exit status; default timeout ${DEFAULT_TIMEOUT_S}s, max ${EXEC_MAX_TIMEOUT_MS / 1000}s.`,
      parameters: Type.Object({ ...sandboxTarget, command: Type.String({ minLength: 1, description: "Bash command to execute" }), cwd: Type.Optional(Type.String({ minLength: 1, description: "Working directory (defaults to workspace root)" })),
        timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: EXEC_MAX_TIMEOUT_MS / 1000, description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_S}, max ${EXEC_MAX_TIMEOUT_MS / 1000})` })) }, { additionalProperties: false }),
      run: async ({ command, cwd, timeout, sandboxId }, sandbox, api, context) => {
        const seconds = timeout ?? DEFAULT_TIMEOUT_S, turn = await deps.turnInfo?.(api, context, { sandboxId });
        const run = await sandbox.exec(command, { ...(cwd !== undefined ? { cwd: normalizeToolPath(cwd) } : {}), timeoutMs: Math.ceil(seconds * 1000), operationId: `task:${api.taskId}`, ...turn });
        await Promise.resolve(deps.onContainerUse?.({ kind: "coding_exec", sandboxId }, api, context)).catch(() => {});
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
    defineTool({ name: "sandbox_create", replay: "safe", callers: ["tools"], description: "Create an isolated Cloudflare sandbox workspace (optional label up to 80 chars; storage: \"scratch\" for 48h /scratch or \"layerfs\" for permanently durable /workspace). Pass the returned id to subagent.spawn.sandboxId to assign it to subagents (or pass sandbox=\"isolated\" directly to subagent.spawn for one-step isolated allocation).",
      parameters: SandboxToolCreateSchema, structuredOutputSchema: SandboxResourceSchema,
      execute: async (args, api, c) => {
        if (!await resources.allowed(api, c)) return text(NOT_ALLOWED, true);
        try { return resourceResult(SandboxResourceSchema, await resources.create("task:" + sha256Hex(String(api.taskId)), args)); }
        catch (err) {
          if (isUnexpectedSandboxFailure(sandboxFailure(err))) await Promise.resolve(resources.onError?.(err, api, c)).catch(() => {});
          return text((err instanceof Error && /^[a-z_]{1,100}$/.test(err.message) ? err.message : "sandbox_error") + "：无法创建 Cloudflare 工作区。", true);
        }
      } }),
    defineTool({ name: "sandbox_delete", replay: "unsafe", callers: ["tools"], description: "Delete an isolated Cloudflare sandbox workspace created by sandbox_create after its subagents finish, purging its container, workspace storage (/scratch backup or LayerFS /workspace), and r2:// files to reclaim the 256-slot quota. Cannot delete the default workspace or a workspace with running subagents or unreclaimed child branches/snapshots.",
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
