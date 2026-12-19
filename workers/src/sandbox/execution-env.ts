import type { Context } from "@earendil-works/chord/context";
import { ExecutionError, FileError, type ExecutionEnv, type FileErrorCode, type Result } from "@earendil-works/pi-durable/env";
import { FILE_MAX_BYTES } from "../media/model";
import { OUT_ROOT, SCRATCH_ROOT, sandboxPath, submountRootOf, WORKSPACE_ROOT } from "./client";
import type { SandboxDO } from "./do";
import { fileKey } from "./object-files";

export type WorkspaceFiles = Pick<SandboxDO, "readBlob" | "writeFile" | "readObject" | "writeObject" | "createOutputPrefix">;
export function workspaceExecutionEnv(options: { id: string; cwd?: string; readOnly?: boolean; files(context: Context): Promise<WorkspaceFiles> }): ExecutionEnv {
  const unsupported = async (): Promise<Result<never, FileError>> => ({ ok: false, error: new FileError("not_supported", "此工作区环境尚不支持该文件操作") });
  const boundary = async <T>(context: Context, work: (files: WorkspaceFiles) => Promise<T>): Promise<Result<T, FileError>> => {
    try {
      context.abortSignal?.throwIfAborted();
      const files = await options.files(context);
      context.abortSignal?.throwIfAborted();
      return { ok: true, value: await work(files) };
    } catch (error) {
      const msg = error instanceof Error ? error.message : "workspace_error";
      const code: FileErrorCode = context.abortSignal?.aborted ? "aborted"
        : ["permission_denied", "delegation_denied", "path_denied", "readonly_workspace"].includes(msg) ? "permission_denied"
        : msg === "not_found" ? "not_found" : msg === "is_directory" ? "is_directory"
        : msg === "not_a_directory" ? "not_directory" : msg === "invalid_request" ? "invalid" : "unknown";
      return { ok: false, error: new FileError(code, msg, undefined, error instanceof Error ? error : undefined) };
    }
  };
  const cwdSubRoot = options.cwd ? submountRootOf(options.cwd) : undefined;
  const allowedRoots = [SCRATCH_ROOT, WORKSPACE_ROOT, OUT_ROOT, ...(cwdSubRoot ? [cwdSubRoot] : [])];
  const path = (v: string) => v.startsWith("r2://") ? "r2://" + fileKey(v) : sandboxPath(v.startsWith("/") ? v : `${env.cwd}/${v}`, SCRATCH_ROOT, allowedRoots);
  const read = async (files: WorkspaceFiles, v: string) => v.startsWith("r2://") ? files.readObject(v) : (await files.readBlob(path(v))).bytes;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });
  const env: ExecutionEnv = {
    id: options.id, cwd: sandboxPath(options.cwd ?? SCRATCH_ROOT, SCRATCH_ROOT, allowedRoots),
    absolutePath: (v, c) => boundary(c, async () => path(v)), joinPath: (p, c) => boundary(c, async () => path(p.join("/"))),
    readBinaryFile: (v, c) => boundary(c, f => read(f, v)), readTextFile: (v, c) => boundary(c, async f => decoder.decode(await read(f, v))),
    readTextLines: (v, limits, c) => boundary(c, async f => { const l = decoder.decode(await read(f, v)).split(/\r?\n/); return limits?.maxLines === undefined ? l : l.slice(0, limits.maxLines); }),
    writeFile: (v, content, c) => boundary(c, async f => {
      if (options.readOnly && !v.startsWith("r2://")) throw new Error("readonly_workspace");
      const bytes = typeof content === "string" ? new TextEncoder().encode(content).byteLength : content.byteLength;
      if (bytes > FILE_MAX_BYTES) throw new Error("too_large");
      if (v.startsWith("r2://")) await f.writeObject(v, content); else await f.writeFile(path(v), content);
    }),
    createTempDir: (p, c) => boundary(c, f => f.createOutputPrefix(p)),
    createTempFile: (s, c) => boundary(c, async f => {
      if (s?.suffix && !/^\.[a-zA-Z0-9_-]{1,32}$/.test(s.suffix)) throw new Error("invalid_request");
      const target = `${await f.createOutputPrefix(s?.prefix)}/output${s?.suffix ?? ""}`;
      await f.writeObject(target, new Uint8Array());
      return target;
    }),
    openTextLineReader: unsupported, openBinaryReader: unsupported, appendFile: unsupported, truncateFile: unsupported, flushFile: unsupported, flushDir: unsupported,
    renameFile: unsupported, fileInfo: unsupported, listDir: unsupported, openDirReader: unsupported, watch: unsupported, canonicalPath: unsupported,
    exists: unsupported, createDir: unsupported, remove: unsupported,
    exec: async () => ({ ok: false, error: new ExecutionError("shell_unavailable", "使用现有 bash 工具执行工作区命令") }), cleanup: async () => {},
  };
  return env;
}
