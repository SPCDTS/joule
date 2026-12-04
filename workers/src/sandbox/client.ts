import type { DirectoryBackupRecord } from "@cloudflare/sandbox";

/** CF 运行时契约；实现使用官方 Files 与原生 Container.exec，不对外开放控制端口。 */
export const SCRATCH_ROOT = "/scratch";
export const OUT_ROOT = "/out";
export const SKILL_STATE_ROOT = "/opt/skill-state";
export const SKILL_OUT_ROOT = "/opt/skill-out";
export const EXEC_MAX_TIMEOUT_MS = 120_000;

// 失败一律以这些分类码作为 Error.message 抛出；RPC 会保留 message，工具按它给模型说明。
export const SANDBOX_FAILURES = ["sandbox_unavailable", "path_denied", "not_found", "is_directory", "not_a_directory", "binary_file", "too_large",
  "output_limit", "skill_deps_install_failed", "skill_package_changed",
  "skill_markdown_missing", "skill_too_many_files", "skill_too_large", "file_too_large", "files_too_large", "skill_binary_file",
  "workspace_storage_unavailable", "workspace_quota", "persistence_failed", "operation_unknown", "operation_expired", "operation_conflict", "workspace_conflict", "blob_corrupt", "restore_incomplete", "offset_out_of_range", "edit_not_found", "edit_ambiguous", "edit_overlap", "permission_denied", "invalid_request", "sandbox_error"] as const;
export type SandboxFailure = typeof SANDBOX_FAILURES[number];
const known = (code: unknown): SandboxFailure => SANDBOX_FAILURES.find(item => item === code) ?? "sandbox_error";
export const sandboxFailure = (error: unknown): SandboxFailure => known(error instanceof Error ? error.message.split(":")[0] : undefined);

export type ExportedOutput = { path: string; name: string; bytes: number };
export type ScratchStamp = { empty: boolean; signature: string; totalBytes?: number; fileCount?: number; overLimit?: boolean };
export type ExecResult = {
  stdout: string; stderr: string; code: number | null; timedOut: boolean; truncated: boolean;
  outputs?: ExportedOutput[];
  outFiles?: SkillOutputMeta[];
  outError?: string;
  scratch?: ScratchStamp;
};
export type TextReadResult = { text: string; startLine: number; endLine: number; totalLines: number };
export type ImageReadResult = { kind: "image"; data: string; mimeType: string };
export type ReadResult = TextReadResult | ImageReadResult;
export type RuntimeFile = { path: string; sha256: string; bytes: number; mime: string; mode: number };
export type RuntimeSnapshot = { files: RuntimeFile[]; directories: string[]; totalBytes: number };
export class SandboxError extends Error { constructor(code: string, readonly issues?: unknown) { super(code); } }
export type FileEdit = { oldText: string; newText: string };
export type DirEntry = { name: string; type: "file" | "dir" | "link" | "other"; size: number };
export type SkillOutputMeta = { path: string; bytes: number; sha256: string };
export type SkillExecResult = Omit<ExecResult, "outputs"> & { outputs: SkillOutputMeta[] };
export type SkillDirFile = { path: string; bytes: number; sha256: string; text: string };
export type SkillDirPackage = { files: SkillDirFile[]; packageHash: string };

export function relativeSandboxPath(raw: string): string {
  const relative = raw.startsWith(`${SCRATCH_ROOT}/`) ? raw.slice(SCRATCH_ROOT.length + 1) : raw;
  if (!relative || relative.length > 1024 || relative.includes("\\") || relative.includes("\0") || relative.startsWith("/") || relative.split("/").some(part => !part || part === "." || part === "..")) throw new Error("path_denied");
  return relative;
}

/** 沙箱路径解析：仅允许 /scratch 与 /out，相对路径基于 /scratch。 */
export function sandboxPath(raw: string): string {
  if (raw.includes("\0")) throw new Error("invalid_request");
  const parts: string[] = [];
  for (const part of (raw.startsWith("/") ? raw : `${SCRATCH_ROOT}/${raw}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!parts.pop()) throw new Error("path_denied"); continue; }
    parts.push(part);
  }
  const normalized = "/" + parts.join("/");
  if (![SCRATCH_ROOT, OUT_ROOT].some(root => normalized === root || normalized.startsWith(root + "/"))) throw new Error("path_denied");
  return normalized;
}

export interface SandboxClient {
  readBlob(path: string): Promise<Uint8Array>;
  readSkillDir?(path: string): Promise<SkillDirPackage>;
  readSkillStateBlob?(relPath: string): Promise<Uint8Array>;
  backupScratch?(): Promise<DirectoryBackupRecord>;
  restoreScratch?(backup: DirectoryBackupRecord): Promise<void>;
  scratchFingerprint?(): Promise<ScratchStamp>;
  readOutBlob?(path: string): Promise<Uint8Array>;
  clearOut?(): Promise<void>;
  restoreCachedDir?(cacheKey: string, targetDir: string): Promise<boolean>;
  saveCachedDir?(cacheKey: string, sourceDir: string): Promise<void>;
  exec(cmd: string, options: { cwd?: string; timeoutMs: number }): Promise<ExecResult>;
  readFile(path: string, options?: { offset?: number; limit?: number }): Promise<ReadResult>;
  writeFile(path: string, content: string | Uint8Array): Promise<{ bytes: number }>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  editFile(path: string, edits: FileEdit[]): Promise<{ replaced: number }>;
  list(path: string): Promise<DirEntry[]>;
  materializeSkill?(input: { files: Record<string, string>; revision: string; installNpmDeps?: boolean; depsHash?: string }): Promise<void>;
  execSkillBash?(input: { command: string; timeoutMs: number }): Promise<SkillExecResult>;
  skillStateSnapshot?(): Promise<RuntimeSnapshot>;
  skillStateRestore?(snapshot: RuntimeSnapshot, readBlob: (file: RuntimeFile) => Promise<Uint8Array>): Promise<void>;
  readSkillOutBlob?(path: string): Promise<Uint8Array>;
  clearSkillOut?(): Promise<void>;
}
