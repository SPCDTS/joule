import { type DirectoryBackup, type DirectoryBackupRecord, Files, SandboxFileError, SandboxProtocolError } from "@cloudflare/sandbox";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { MountProfile } from "./mount-profile";
import { FILE_MAX_BYTES } from "../media/model";
import { decodeFileRead, EXEC_MAX_TIMEOUT_MS, OUT_ROOT, parseWorkspaceSetupFailure, relativeSandboxPath, SandboxError, sandboxFailure, sandboxPath, SCRATCH_ROOT, SKILL_OUT_ROOT, WORKSPACE_ROOT, type LayerfsMountConfig, type SandboxClient } from "./client";

export type NativeContainer = Pick<Container, "exec">;
export type NativeFiles = Pick<Files, "readFile" | "writeFile" | "stat" | "mkdir" | "remove">;
const SCRATCH_EXCLUDES = [".git/", "node_modules/", ".wrangler/", "__pycache__/", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/", ".cache/", ".npm/", ".uv-cache/", ".venv/"] as const;
type Dependencies = {
  container(): Promise<NativeContainer>;
  workspaceRoot?(): string;
  scratchBackup?(): Promise<Pick<DirectoryBackup, "backup" | "restore">>;
  dirCache?(): Promise<{ bucket: R2Bucket; prefix: string; backup(): Promise<Pick<DirectoryBackup, "backup" | "restore">> }>;
  files?(container: NativeContainer): NativeFiles;
};
const user = "1000:1000", strict = { additionalProperties: false }, sha = Type.String({ pattern: "^[a-f0-9]{64}$" });
const SkillOutput = Type.Object({ path: Type.String(), bytes: Type.Integer({ minimum: 0 }), sha256: sha }, strict);
const ScratchFingerprint = Type.Object({ empty: Type.Boolean(), signature: sha, totalBytes: Type.Integer({ minimum: 0 }), fileCount: Type.Integer({ minimum: 0 }), overLimit: Type.Boolean() }, strict);
const Exec = Type.Object({ stdout: Type.String(), stderr: Type.String(), code: Type.Union([Type.Integer(), Type.Null()]), timedOut: Type.Boolean(), truncated: Type.Boolean(), oomKilled: Type.Optional(Type.Boolean()), outFiles: Type.Optional(Type.Array(SkillOutput)), outError: Type.Optional(Type.String()), scratch: Type.Optional(ScratchFingerprint) }, strict);
const SkillExec = Type.Object({ stdout: Type.String(), stderr: Type.String(), code: Type.Union([Type.Integer(), Type.Null()]), timedOut: Type.Boolean(), truncated: Type.Boolean(), oomKilled: Type.Optional(Type.Boolean()), outputs: Type.Array(SkillOutput) }, strict);
const SkillDirPackage = Type.Object({ files: Type.Array(Type.Object({ path: Type.String({ minLength: 1 }), bytes: Type.Integer({ minimum: 0 }), sha256: sha, text: Type.String() }, strict)), packageHash: sha }, strict);
const BackupRecordSchema = Type.Object({ id: Type.String({ minLength: 1 }), dir: Type.String({ minLength: 1 }), size: Type.Integer({ minimum: 0 }), name: Type.Optional(Type.String()), sha256: sha, format: Type.Literal("tar+zstd/1") }, { additionalProperties: true });
const Ready = Type.Object({ ready: Type.Literal(true) }, strict), Cleared = Type.Object({ cleared: Type.Literal(true) }, strict);
const Failure = Type.Object({ error: Type.String(), issues: Type.Optional(Type.Unknown()) }, strict), Restored = Type.Object({ restored: Type.Literal(true) }, strict);
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }), encoder = new TextEncoder();

export function nativeSandboxClient(deps: Dependencies): SandboxClient {
  function failure(error: unknown): never {
    if (error instanceof SandboxError) throw error;
    const code = sandboxFailure(error);
    if (code !== "sandbox_error") throw new SandboxError(code);
    if (SandboxFileError.is(error)) {
      const codes: Record<string, string> = { ENOENT: "not_found", EISDIR: "is_directory", ENOTDIR: "not_a_directory", EACCES: "permission_denied", EPERM: "permission_denied", ELOOP: "path_denied" };
      throw new SandboxError(codes[error.code] ?? "sandbox_error");
    }
    if (SandboxProtocolError.is(error)) throw new SandboxError("sandbox_unavailable");
    throw new SandboxError("sandbox_unavailable");
  }
  const boundary = async <T>(work: () => Promise<T>): Promise<T> => { try { return await work(); } catch (e) { return failure(e); } };
  const resolveRoot = () => deps.workspaceRoot ? deps.workspaceRoot() : SCRATCH_ROOT;
  const targetPath = (path: string) => { const root = resolveRoot(); return sandboxPath(path, root, [root, OUT_ROOT]); };
  const files = async (): Promise<NativeFiles> => { const c = await deps.container(); return deps.files ? deps.files(c) : new Files(c); };
  const helper = <S extends TSchema>(action: string, input: object, schema: S, timeoutMs = EXEC_MAX_TIMEOUT_MS, helperUser = "0:0", clocks?: { containerMs: number; execRequestMs: number }): Promise<Static<S>> => boundary(async () => {
    const begin = clocks && Date.now();
    const container = await deps.container();
    const requested = clocks && Date.now();
    const proc = await container.exec(["/usr/local/bin/node", "/opt/sandbox/runtime.mjs", action], {
      user: helperUser, cwd: "/", env: { PATH: "/usr/local/bin:/usr/bin:/bin", SANDBOX_WORKSPACE_ROOT: resolveRoot() }, signal: AbortSignal.timeout(timeoutMs + 3000),
      stdin: new Blob([JSON.stringify(input)]).stream(), stdout: "pipe", stderr: "pipe",
    });
    if (clocks && requested !== undefined && begin !== undefined) {
      clocks.containerMs = Math.max(0, requested - begin);
      clocks.execRequestMs = Math.max(0, Date.now() - requested);
    }
    const output = await proc.output();
    let value: unknown;
    try { value = JSON.parse(decoder.decode(output.stdout)); } catch { throw new SandboxError("sandbox_unavailable"); }
    if (Check(Failure, value)) {
      const code = sandboxFailure(new Error(value.error));
      throw new SandboxError(code, code === "workspace_setup_failed" ? parseWorkspaceSetupFailure(value.issues) : value.issues);
    }
    if (output.exitCode !== 0 || !Check(schema, value)) throw new SandboxError("sandbox_unavailable");
    return value;
  });
  const workspaceHelperUser = () => resolveRoot() === WORKSPACE_ROOT ? user : "0:0";
  const resolve = (path: string) => helper("resolve", { path: targetPath(path) }, Type.String({ pattern: "^/(?:scratch|workspace|out)(?:/|$)" }), EXEC_MAX_TIMEOUT_MS, workspaceHelperUser());
  async function bytesAt(absolute: string): Promise<Uint8Array> {
    const fs = await files(), stat = await fs.stat(absolute, { user });
    if (stat.type === "directory") throw new SandboxError("is_directory");
    if (stat.type !== "file") throw new SandboxError("binary_file");
    if (stat.size > BigInt(FILE_MAX_BYTES)) throw new SandboxError("too_large");
    const result = new Uint8Array(await (await fs.readFile(absolute, { user })).arrayBuffer());
    if (result.byteLength > FILE_MAX_BYTES) throw new SandboxError("too_large");
    return result;
  }
  const bytes = async (path: string) => bytesAt(await resolve(path));
  async function write(path: string, content: string | Uint8Array) {
    const size = typeof content === "string" ? encoder.encode(content).byteLength : content.byteLength;
    if (size > FILE_MAX_BYTES) throw new SandboxError("too_large");
    const absolute = await resolve(path), fs = await files();
    await fs.mkdir(absolute.slice(0, absolute.lastIndexOf("/")), { recursive: true, user });
    await fs.writeFile(absolute, content, { user });
    return { bytes: size };
  }
  return {
    readBlob: path => boundary(() => bytes(path)),
    readSkillDir: dirPath => helper("readSkillDir", { path: targetPath(dirPath) }, SkillDirPackage, EXEC_MAX_TIMEOUT_MS, workspaceHelperUser()),
    readSkillStateBlob: relPath => boundary(async () => bytesAt(await helper("resolve", { path: relativeSandboxPath(relPath), scope: "skill-state" }, Type.String({ pattern: "^/opt/skill-state/.+" })))),
    ...(deps.scratchBackup ? { backupScratch: async () => (await deps.scratchBackup!()).backup({ dir: SCRATCH_ROOT, exclude: SCRATCH_EXCLUDES, gitignore: true }), restoreScratch: async (r: DirectoryBackupRecord) => (await deps.scratchBackup!()).restore(r, { dir: SCRATCH_ROOT }) } : {}),
    scratchFingerprint: () => helper("scratchFingerprint", {}, ScratchFingerprint),
    readOutBlob: path => boundary(() => { const n = sandboxPath(path.startsWith("/") ? path : `${OUT_ROOT}/${path}`, OUT_ROOT, [OUT_ROOT]); return bytes(n); }),
    clearOut: async () => { await helper("clearOut", {}, Cleared); },
    layerfsMount: async (config: LayerfsMountConfig) => {
      const clocks = config.timing ? { containerMs: 0, execRequestMs: 0 } : undefined;
      const result = await helper("layerfsMount", config, MountProfile, 60_000, "0:0", clocks);
      return clocks && result.timing ? { ...result, timing: { ...result.timing, ...clocks } } : result;
    },
    layerfsCommit: (message: string) => helper("layerfsCommit", { message }, Type.Object({ committed: Type.Boolean(), commit: Type.Union([Type.String(), Type.Null()]) }, strict), 60_000),
    layerfsUnmount: async () => { await helper("layerfsUnmount", {}, Type.Object({ unmounted: Type.Literal(true) }, strict), 30_000); },
    ...(deps.dirCache ? {
      restoreCachedDir: async (cacheKey: string, targetDir: string) => {
        if (!/^[a-zA-Z0-9._-]{1,128}$/.test(cacheKey) || !targetDir.startsWith("/opt/") || targetDir.includes("..") || targetDir.includes("\0")) return false;
        try {
          const cache = await deps.dirCache!(), object = await cache.bucket.get(`${cache.prefix}${cacheKey}.json`);
          if (!object) return false;
          const record: unknown = await object.json();
          if (!Check(BackupRecordSchema, record)) return false;
          await (await cache.backup()).restore(record, { dir: targetDir });
          return true;
        } catch { return false; }
      },
      saveCachedDir: async (cacheKey: string, sourceDir: string) => {
        if (!/^[a-zA-Z0-9._-]{1,128}$/.test(cacheKey) || !sourceDir.startsWith("/opt/") || sourceDir.includes("..") || sourceDir.includes("\0")) return;
        const cache = await deps.dirCache!(), record = await (await cache.backup()).backup({ dir: sourceDir });
        await cache.bucket.put(`${cache.prefix}${cacheKey}.json`, JSON.stringify(record), { httpMetadata: { contentType: "application/json" } });
      },
    } : {}),
    exec: (command, options) => {
      if (!Number.isFinite(options.timeoutMs)) return Promise.reject(new SandboxError("invalid_request"));
      const timeoutMs = Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1, Math.trunc(options.timeoutMs)));
      return helper("exec", { command, cwd: targetPath(options.cwd ?? resolveRoot()), timeoutMs }, Exec, timeoutMs, workspaceHelperUser());
    },
    readFile: (path, options = {}) => boundary(async () => decodeFileRead(await bytes(path), options)),
    writeFile: (path, text) => boundary(() => write(path, text)),
    editFile: (path, edits) => boundary(async () => {
      if (!edits.length || edits.some(e => !e.oldText)) throw new SandboxError("invalid_request");
      const original = await bytes(path);
      if (original.includes(0)) throw new SandboxError("binary_file");
      const content = decoder.decode(original);
      const spans = edits.map(({ oldText, newText }) => {
        const at = content.indexOf(oldText);
        if (at < 0) throw new SandboxError("edit_not_found");
        if (content.indexOf(oldText, at + 1) >= 0) throw new SandboxError("edit_ambiguous");
        return { at, end: at + oldText.length, newText };
      }).sort((a, b) => a.at - b.at);
      if (spans.some((s, i) => i > 0 && s.at < spans[i - 1]!.end)) throw new SandboxError("edit_overlap");
      let result = "", cursor = 0;
      for (const s of spans) { result += content.slice(cursor, s.at) + s.newText; cursor = s.end; }
      await write(path, result + content.slice(cursor));
      return { replaced: spans.length };
    }),
    materializeSkill: async input => { await helper("materializeSkill", input, Ready, 95_000); },
    execSkillBash: input => {
      if (!Number.isFinite(input.timeoutMs)) return Promise.reject(new SandboxError("invalid_request"));
      const timeoutMs = Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1, Math.trunc(input.timeoutMs)));
      return helper("execSkillBash", { ...input, timeoutMs }, SkillExec, timeoutMs);
    },
    skillStateSnapshot: () => helper("skillStateSnapshot", {}, Type.Object({ files: Type.Array(Type.Object({ path: Type.String(), sha256: sha, bytes: Type.Integer({ minimum: 0, maximum: FILE_MAX_BYTES }), mode: Type.Integer({ minimum: 0, maximum: 511 }), mime: Type.Optional(Type.String()) }, strict)), directories: Type.Array(Type.String()), totalBytes: Type.Integer({ minimum: 0 }) }, strict)),
    skillStateRestore: (snapshot, readBlob) => boundary(async () => {
      const stage = "/tmp/sandbox-import-" + crypto.randomUUID(), fs = await files();
      await fs.mkdir(stage, { user });
      try {
        for (const file of snapshot.files) {
          const target = `${stage}/${relativeSandboxPath(file.path)}`;
          await fs.mkdir(target.slice(0, target.lastIndexOf("/")), { recursive: true, user });
          await fs.writeFile(target, await readBlob(file), { user });
        }
        await helper("skillStateRestore", { stage, snapshot }, Restored);
      } finally { await fs.remove(stage, { recursive: true, force: true, user }); }
    }),
    readSkillOutBlob: path => boundary(async () => bytesAt(await helper("resolve", { path: relativeSandboxPath(path.startsWith(`${SKILL_OUT_ROOT}/`) ? path.slice(SKILL_OUT_ROOT.length + 1) : path), scope: "skill-out" }, Type.String({ pattern: "^/opt/skill-out/.+" })))),
    clearSkillOut: async () => { await helper("clearSkillOut", {}, Cleared); },
  };
}
