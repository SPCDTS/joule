import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { SandboxReadOutput, readToolResult } from "./coding";
import { decodeFileRead, sandboxFailure, sandboxPath } from "../sandbox/client";
import { ResourceIdSchema } from "../sandbox/resources";
import { persistentFileKey } from "../sandbox/object-files";
import type { SandboxDO } from "../sandbox/do";

type Access = Pick<SandboxDO, "readObject" | "writeObject" | "readBlob" | "writeFile">;
const key = Type.String({ minLength: 1, description: "私有 R2 对象键或工具返回的 r2:// 引用" });
const path = Type.String({ minLength: 1, description: "沙箱 /scratch 或 /out 下的文件路径" });
const reply = (text: string): ToolExecutionResult => ({ output: [{ type: "text", text }] });

export function objectFileTools(access: (api: ToolExecutionApi, context: Context, sandboxId?: string, readKey?: string) => Promise<Access>) {
  const run = async (api: ToolExecutionApi, context: Context, fn: (store: Access) => Promise<ToolExecutionResult>, sandboxId?: string, readKey?: string) => {
    try { return await fn(await access(api, context, sandboxId, readKey)); }
    catch (error) { return { ...reply(sandboxFailure(error)), isError: true }; }
  };
  return defineExtension({
    name: "cs.object-files",
    tools: [
      defineTool({ name: "r2_read", callers: ["tools"], replay: "safe", structuredOutputSchema: SandboxReadOutput,
        description: "按文本或图片读取私有 R2 对象（主人可传 sandboxId 指定来源工作区）。传 path 可把原始字节复制到当前沙箱 /scratch 供 bash 使用。",
        parameters: Type.Object({ key, sandboxId: Type.Optional(ResourceIdSchema), path: Type.Optional(path), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }),
        execute: (args, api, context) => run(api, context, async store => {
          const bytes = await store.readObject(args.key);
          if (args.path !== undefined) {
            const target = sandboxPath(args.path), destination = args.sandboxId ? await access(api, context) : store;
            await destination.writeFile(target, bytes, `r2-import:${api.taskId}`);
            const text = `Copied ${bytes.length} bytes to ${target}`;
            return { ...reply(text), structuredOutput: { kind: "text", text } };
          }
          return readToolResult(decodeFileRead(bytes, args));
        }, args.sandboxId, args.path === undefined ? args.key : undefined) }),
      defineTool({ name: "r2_write", callers: ["tools"], replay: "unsafe",
        description: "把文本存入私有 R2 对象，或传 path 上传 /scratch 已有文件（content 与 path 二选一）。对象在容器重启后持久保留；.tmp/ 前缀为系统临时产出保留。",
        parameters: Type.Object({ key, content: Type.Optional(Type.String()), path: Type.Optional(path) }, { additionalProperties: false }),
        execute: (args, api, context) => run(api, context, async store => {
          if ((args.content === undefined) === (args.path === undefined)) throw new Error("invalid_request");
          const k = persistentFileKey(args.key), data = args.content ?? (await store.readBlob(sandboxPath(args.path!))).bytes;
          return reply(JSON.stringify({ key: k, path: "r2://" + k, bytes: (await store.writeObject(k, data)).bytes }));
        }) }),
    ],
  });
}
