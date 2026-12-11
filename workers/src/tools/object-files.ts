import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { SandboxReadOutput, readToolResult } from "./coding";
import { decodeFileRead, isUnexpectedSandboxFailure, normalizeToolPath, sandboxFailure, type SandboxFailure } from "../sandbox/client";
import { ResourceIdSchema } from "../sandbox/resources";
import { persistentFileKey } from "../sandbox/object-files";
import type { SandboxDO } from "../sandbox/do";

type Access = Pick<SandboxDO, "readObject" | "writeObject" | "readBlob" | "writeFile">;
const key = Type.String({ minLength: 1, description: "Private R2 object key or r2:// reference returned by a tool" });
const path = Type.String({ minLength: 1, description: "File path under sandbox /scratch, /workspace, or /out" });
const reply = (text: string): ToolExecutionResult => ({ output: [{ type: "text", text }] });

export function objectFileTools(
  access: (api: ToolExecutionApi, context: Context, sandboxId?: string, readKey?: string) => Promise<Access>,
  onError?: (info: { tool: "r2_read" | "r2_write"; code: SandboxFailure; error: unknown; sandboxId?: string }, api: ToolExecutionApi, context: Context) => void | Promise<void>,
) {
  const run = async (tool: "r2_read" | "r2_write", api: ToolExecutionApi, context: Context, fn: (store: Access) => Promise<ToolExecutionResult>, sandboxId?: string, readKey?: string) => {
    try { return await fn(await access(api, context, sandboxId, readKey)); }
    catch (error) {
      const code = sandboxFailure(error);
      if (isUnexpectedSandboxFailure(code)) await Promise.resolve(onError?.({ tool, code, error, ...(sandboxId ? { sandboxId } : {}) }, api, context)).catch(() => {});
      return { ...reply(code), isError: true };
    }
  };
  return defineExtension({
    name: "cs.object-files",
    tools: [
      defineTool({ name: "r2_read", callers: ["tools"], replay: "safe", structuredOutputSchema: SandboxReadOutput,
        description: "Read a private R2 object as text or image. Owner turns may specify sandboxId to read from another workspace. Pass path to copy raw bytes into sandbox /scratch for bash.",
        parameters: Type.Object({ key, sandboxId: Type.Optional(ResourceIdSchema), path: Type.Optional(path), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }),
        execute: (args, api, context) => run("r2_read", api, context, async store => {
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
          if ((args.content === undefined) === (args.path === undefined)) throw new Error("invalid_request");
          const k = persistentFileKey(args.key), data = args.content ?? (await store.readBlob(normalizeToolPath(args.path!))).bytes;
          return reply(JSON.stringify({ key: k, path: "r2://" + k, bytes: (await store.writeObject(k, data)).bytes }));
        }) }),
    ],
  });
}
