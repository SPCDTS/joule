import type { MountTiming } from "./startup";
import type { DirectoryBackupRecord } from "@cloudflare/sandbox";
import { Buffer } from "node:buffer";
import { imageMime } from "../media/model";
import { classifyError } from "../shared/diagnostics";
import { containsSecret } from "../shared/redact";

export const SCRATCH_ROOT = "/scratch", WORKSPACE_ROOT = "/workspace", OUT_ROOT = "/out", SKILL_STATE_ROOT = "/opt/skill-state", SKILL_OUT_ROOT = "/opt/skill-out", EXEC_MAX_TIMEOUT_MS = 120_000, BASH_OUTPUT_MAX_BYTES = 48 * 1024;
export type WorkspaceStorageKind = "scratch" | "layerfs";
export type LayerfsMountConfig = { timing?: boolean; storeBaseUrl: string; storeKey: string; r2Endpoint: string; r2Bucket: string; r2Prefix: string; storeToken: string; r2AccessKey: string; r2SecretKey: string; project?: string; branch?: string };
export const workspaceRootFor = (storage: WorkspaceStorageKind): string => storage === "layerfs" ? WORKSPACE_ROOT : SCRATCH_ROOT;
export const workspaceInstanceFor = (storage: WorkspaceStorageKind, scratchInstance?: string): "lite" | "basic" =>
  storage === "layerfs" || scratchInstance === "basic" ? "basic" : "lite";
export const SANDBOX_FAILURES = [
  "sandbox_unavailable", "path_denied", "not_found", "is_directory", "not_a_directory", "binary_file", "too_large", "output_limit",
  "skill_deps_install_failed", "skill_markdown_missing", "skill_too_many_files", "skill_too_large", "file_too_large", "files_too_large", "skill_binary_file",
  "workspace_quota", "persistence_failed", "operation_unknown", "operation_expired", "operation_conflict", "workspace_conflict", "blob_corrupt",
  "offset_out_of_range", "edit_not_found", "edit_ambiguous", "edit_overlap", "permission_denied", "layerfs_unconfigured", "invalid_request", "sandbox_error",
] as const;
export type SandboxFailure = typeof SANDBOX_FAILURES[number];
export const sandboxFailure = (error: unknown): SandboxFailure => {
  const code = error instanceof Error ? error.message.split(":")[0] : undefined;
  return SANDBOX_FAILURES.find(item => item === code) ?? "sandbox_error";
};
const UNEXPECTED_SANDBOX_FAILURES = new Set<SandboxFailure>(["sandbox_error", "sandbox_unavailable", "persistence_failed", "blob_corrupt", "operation_unknown"]);
export const isUnexpectedSandboxFailure = (code: SandboxFailure): boolean => UNEXPECTED_SANDBOX_FAILURES.has(code);

export type ExportedOutput = { path: string; name: string; bytes: number };
export type ScratchStamp = { empty: boolean; signature: string; totalBytes?: number; fileCount?: number; overLimit?: boolean };
export type ExecResult = { stdout: string; stderr: string; code: number | null; timedOut: boolean; truncated: boolean; oomKilled?: boolean; outputs?: ExportedOutput[]; outFiles?: SkillOutputMeta[]; outError?: string; scratch?: ScratchStamp };
export type ReadResult = { text: string; startLine: number; endLine: number; totalLines: number } | { kind: "image"; data: string; mimeType: string };
type RuntimeFile = { path: string; sha256: string; bytes: number; mode: number };
export type RuntimeSnapshot = { files: RuntimeFile[]; directories: string[]; totalBytes: number };
export class SandboxError extends Error { constructor(code: string, readonly issues?: unknown) { super(code); } }
export type FileEdit = { oldText: string; newText: string };
type SkillOutputMeta = { path: string; bytes: number; sha256: string };
export type SkillExecResult = Omit<ExecResult, "outputs"> & { outputs: SkillOutputMeta[] };
export type SkillDirFile = { path: string; bytes: number; sha256: string; text: string };
export type SkillDirPackage = { files: SkillDirFile[]; packageHash: string };

export function relativeSandboxPath(raw: string): string {
  const relative = raw.startsWith(`${SCRATCH_ROOT}/`) ? raw.slice(SCRATCH_ROOT.length + 1) : raw.startsWith(`${WORKSPACE_ROOT}/`) ? raw.slice(WORKSPACE_ROOT.length + 1) : raw;
  if (!relative || relative.length > 1024 || relative.includes("\\") || relative.includes("\0") || relative.startsWith("/") || relative.split("/").some(p => !p || p === "." || p === "..")) throw new Error("path_denied");
  return relative;
}
export function sandboxPath(raw: string, root: string = SCRATCH_ROOT, allowedRoots: readonly string[] = [root, OUT_ROOT]): string {
  if (raw.includes("\0")) throw new Error("invalid_request");
  const parts: string[] = [];
  for (const part of (raw.startsWith("/") ? raw : `${root}/${raw}`).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.pop()) throw new Error("path_denied"); continue; }
    parts.push(part);
  }
  const normalized = "/" + parts.join("/");
  if (!allowedRoots.some(allowed => normalized === allowed || normalized.startsWith(allowed + "/"))) throw new Error("path_denied");
  return normalized;
}
export function tailUtf8Stream(text: string, maxBytes: number, streamLabel: "stdout" | "stderr"): string {
  if (!text || maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const maxMarkerBytes = Buffer.byteLength(`[${streamLabel} 前 ${buf.length} 字节已省略]\n`, "utf8");
  if (maxBytes <= maxMarkerBytes) {
    let start = Math.max(0, buf.length - maxBytes);
    while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
    return buf.subarray(start).toString("utf8");
  }
  const avail = maxBytes - maxMarkerBytes;
  let start = Math.max(1, buf.length - avail);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return `[${streamLabel} 前 ${start} 字节已省略]\n${buf.subarray(start).toString("utf8")}`;
}

export function formatBashOutput(input: { stdout: string; stderr: string; exported?: string; status?: string }, maxBytes = BASH_OUTPUT_MAX_BYTES): string {
  const tailText = [input.exported, input.status].filter(Boolean).join("\n");
  if (!input.stdout && !input.stderr && !tailText) return "(no output)";
  const hasOut = Boolean(input.stdout), hasErr = Boolean(input.stderr), hasTail = Boolean(tailText);
  const partCount = Number(hasOut) + Number(hasErr) + Number(hasTail);
  const overheadBytes = Buffer.byteLength(tailText, "utf8") + (hasErr ? Buffer.byteLength("[stderr]\n", "utf8") : 0) + Math.max(0, partCount - 1);
  const streamBudget = Math.max(0, maxBytes - overheadBytes);
  let outBudget = 0, errBudget = 0;
  if (hasOut && hasErr) {
    const outBytes = Buffer.byteLength(input.stdout, "utf8"), errBytes = Buffer.byteLength(input.stderr, "utf8");
    if (outBytes + errBytes <= streamBudget) { outBudget = outBytes; errBudget = errBytes; }
    else {
      const half = Math.floor(streamBudget / 2);
      if (outBytes <= half) { outBudget = outBytes; errBudget = streamBudget - outBytes; }
      else if (errBytes <= half) { errBudget = errBytes; outBudget = streamBudget - errBytes; }
      else { outBudget = half; errBudget = streamBudget - half; }
    }
  } else if (hasOut) outBudget = streamBudget;
  else if (hasErr) errBudget = streamBudget;
  const outText = tailUtf8Stream(input.stdout, outBudget, "stdout"), errText = tailUtf8Stream(input.stderr, errBudget, "stderr");
  return [outText, errText ? `[stderr]\n${errText}` : "", tailText].filter(Boolean).join("\n") || "(no output)";
}

export function normalizeToolPath(raw: string): string {
  if (raw.includes("\0") || !raw.trim()) throw new Error("invalid_request");
  if (raw.startsWith("/")) return sandboxPath(raw, SCRATCH_ROOT, [SCRATCH_ROOT, WORKSPACE_ROOT, OUT_ROOT]);
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.pop()) throw new Error("path_denied"); continue; }
    parts.push(part);
  }
  return parts.length ? parts.join("/") : ".";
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
  editFile(path: string, edits: FileEdit[]): Promise<{ replaced: number }>;
  materializeSkill?(input: { files: Record<string, string>; revision: string; installNpmDeps?: boolean; depsHash?: string }): Promise<void>;
  execSkillBash?(input: { command: string; timeoutMs: number }): Promise<SkillExecResult>;
  skillStateSnapshot?(): Promise<RuntimeSnapshot>;
  skillStateRestore?(snapshot: RuntimeSnapshot, readBlob: (file: RuntimeFile) => Promise<Uint8Array>): Promise<void>;
  readSkillOutBlob?(path: string): Promise<Uint8Array>;
  clearSkillOut?(): Promise<void>;
  layerfsMount?(config: LayerfsMountConfig): Promise<{ mounted: boolean; path: string; timing?: MountTiming }>;
  layerfsCommit?(message: string): Promise<{ committed: boolean; commit?: string | null }>;
  layerfsUnmount?(): Promise<void>;
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }), encoder = new TextEncoder();
export function decodeFileRead(content: Uint8Array, options: NonNullable<Parameters<SandboxClient["readFile"]>[1]> = {}): ReadResult {
  const start = (options.offset ?? 1) - 1;
  if (!Number.isInteger(start) || start < 0 || (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1))) throw new SandboxError("invalid_request");
  const mimeType = imageMime(content);
  if (mimeType) return { kind: "image", data: Buffer.from(content).toString("base64"), mimeType };
  if (content.includes(0)) throw new SandboxError("binary_file");
  const lines = decoder.decode(content).split("\n");
  if (start >= lines.length) throw new SandboxError("offset_out_of_range");
  const end = Math.min(lines.length, start + (options.limit ?? lines.length)), taken: string[] = [];
  for (let at = start, size = 0; at < end && taken.length < 2000; at++) {
    const line = lines[at]!, length = encoder.encode(line).byteLength + 1;
    if (size + length > 50 * 1024) { if (!taken.length) taken.push(decoder.decode(encoder.encode(line).subarray(0, 50 * 1024))); break; }
    taken.push(line); size += length;
  }
  return { text: taken.join("\n"), startLine: start + 1, endLine: start + taken.length, totalLines: lines.length };
}

export type ContainerExitReason =
  | "runtime_signalled"
  | "inactivity_timeout"
  | "oom_killed"
  | "unexpected_exit"
  | "no_container_instance"
  | "container_rate_limited"
  | "unknown";

export type ContainerExitInfo = {
  code: string;
  reason: ContainerExitReason;
  expected: boolean;
  exitCode: number | null;
  signal: string | null;
  summary: string;
  message?: string;
};

const RUNTIME_SIGNAL_RE = /runtime signalled the container to exit:\s*(-?\d+)/i;
const UNEXPECTED_EXIT_RE = /container exited with unexpected exit code:\s*(-?\d+)/i;
const STANDARD_SIGNALS: Record<number, string> = { 130: "SIGINT", 137: "SIGKILL", 139: "SIGSEGV", 143: "SIGTERM" };

function signalForExitCode(code: number): string | null {
  if (code in STANDARD_SIGNALS) return STANDARD_SIGNALS[code]!;
  return code > 128 && code <= 192 ? `SIG${code - 128}` : null;
}

function parseExitCode(error: unknown, rawMessage: string): number | null {
  const fromMessage = RUNTIME_SIGNAL_RE.exec(rawMessage)?.[1] ?? UNEXPECTED_EXIT_RE.exec(rawMessage)?.[1];
  if (fromMessage !== undefined) {
    const parsed = Number(fromMessage);
    if (Number.isInteger(parsed)) return parsed;
  }
  const rawCode = error && typeof error === "object" ? (error as { exitCode?: unknown }).exitCode : undefined;
  return typeof rawCode === "number" && Number.isInteger(rawCode) ? rawCode : null;
}

/** Classify Cloudflare Container monitor() rejections into safe machine codes and expected idle stops. */
export function classifyContainerExit(error: unknown, context: { active?: boolean } = {}): ContainerExitInfo {
  const rawMessage = (error instanceof Error ? error.message : typeof error === "string" ? error : "").trim();
  const message = rawMessage ? (containsSecret(rawMessage) ? "[redacted]" : rawMessage.slice(0, 160)) : undefined;
  const exitCode = parseExitCode(error, rawMessage);
  const signal = exitCode !== null ? signalForExitCode(exitCode) : null;
  const active = Boolean(context.active);
  const msgProp = message ? { message } : {};

  if (/inactivity|idle timeout/i.test(rawMessage)) {
    return { code: "inactivity_timeout", reason: "inactivity_timeout", expected: !active, exitCode, signal, summary: "inactivity_timeout", ...msgProp };
  }
  if (/runtime signalled the container to exit:/i.test(rawMessage)) {
    const code = exitCode !== null ? `runtime_signal_${exitCode}` : "runtime_signalled";
    return { code, reason: "runtime_signalled", expected: !active, exitCode, signal, summary: signal ? `${code} (${signal})` : code, ...msgProp };
  }
  if (/\boom\b|out of memory|exceeded memory/i.test(rawMessage)) {
    return { code: "oom_killed", reason: "oom_killed", expected: false, exitCode, signal: signal ?? "SIGKILL", summary: "oom_killed (OOM)", ...msgProp };
  }
  if (/there is no container instance/i.test(rawMessage)) {
    return { code: "no_container_instance", reason: "no_container_instance", expected: false, exitCode, signal, summary: "no_container_instance", ...msgProp };
  }
  if (/too many containers per second/i.test(rawMessage)) {
    return { code: "container_rate_limited", reason: "container_rate_limited", expected: false, exitCode, signal, summary: "container_rate_limited", ...msgProp };
  }
  if (/container exited with unexpected exit code:/i.test(rawMessage) || exitCode !== null) {
    const code = exitCode !== null ? `exit_${exitCode}` : "unexpected_exit";
    const summary = exitCode === 137 ? "exit_137 (SIGKILL/疑似 OOM)" : signal ? `${code} (${signal})` : code;
    return { code, reason: "unexpected_exit", expected: exitCode === 0, exitCode, signal, summary, ...msgProp };
  }
  const fallback = classifyError(error);
  const code = fallback.code ?? fallback.errorName ?? "exit";
  return { code, reason: "unknown", expected: false, exitCode: null, signal: null, summary: code, ...msgProp };
}

export const CLOUDFLARE_INSTRUCTIONS =
  `沙箱工具 read / write / edit / bash 仅经 Code Mode 的 await tools.<名称>(参数) 调用，默认作用于本会话轻量 Debian 沙箱（256MiB 内存，内置 python3/uv 及 httpx/bs4/lxml/pypdf/openpyxl/pillow/pyyaml、node、git、curl、中文字体；单命令最长 ${EXEC_MAX_TIMEOUT_MS / 1000} 秒，不起常驻服务或装大包；指定其他已授权工作区传 sandboxId）。` +
  `若已接入并在线自有 Cua 设备，大仓库克隆与完整开发、重型 pip/npm 依赖、大文件及长耗时任务优先派往 Cua 设备，不在云端沙箱硬跑。\n容器空闲 3 分钟停机；路径与存储契约（禁止经软链逃逸）：\n` +
  `- ${SCRATCH_ROOT}（默认 scratch 工作区 cwd）：停机后自动恢复，空闲 48 小时清空，遵循 .gitignore（不含 .git/node_modules/__pycache__/.venv 等缓存）。\n` +
  `- ${WORKSPACE_ROOT}（LayerFS 持久化工作区 cwd）：当工作区切换或创建为 storage="layerfs" 时挂载于此，每次写操作或 bash 后自动提交至持久化存储，无 48 小时过期限制。\n` +
  `- r2://：显式持久化存储。跨周保留的文件用 r2_list({prefix?,limit?,sandboxId?,workspace?}) 列出目录，用 r2_write({key,content|path}) / r2_read({key,path?}) / read({path:"r2://..."}) 读写（主人私聊可用 r2_list({workspace:"group:群号",prefix?}) 与 read({workspace:"group:群号",path:"r2://..."}) 零唤醒只读群对象）。\n` +
  `- ${OUT_ROOT}：交付物出口；bash 正常退出后自动将其中文件转存 7 天 r2://.tmp/... 并清空，返回的 r2:// 引用可直接传 send_file({path,sandboxId?}) 发送（最多 10 文件 / 总计 20MiB）。\n` +
  `- /tmp：纯临时缓存（默认 scratch 模式下 UV_CACHE_DIR 在此，LayerFS 模式下缓存保留在 ${WORKSPACE_ROOT}）。\n` +
  `Code Mode 无内置 fetch/fs，请写脚本经 bash 执行；bash / write / edit 直接返回纯文本字符串（非 {content:[...]}，直接 text(out) 输出），而 read 返回 {kind:"text",text} 或 {kind:"image",image}（分别用 text(result.text) / image(result.image) 输出）。清点工作区或只提供目录时，先用 r2_list（r2://）或 bash 的 ls（容器目录）列出有权读取的内容，严禁反复猜测不存在的文件名；若当前工具或路径仅支持按精确文件名读取而无法列目录，尽早说明并请用户提供文件清单。遇 workspace_quota / persistence_failed / operation_unknown 时容器已重置回滚，不可宣称成功或盲目重跑有副作用命令。`;
export const CLOUDFLARE_RESOURCE_INSTRUCTIONS = " 用 sandbox_list 查看可用工作区；主人可用 sandbox_create({label?,storage?}) 创建新的独立工作区（scratch 为 48h 暂存 /scratch，layerfs 为持久化 /workspace），任务结束后用 sandbox_delete({sandboxId}) 回收释放配额。";
export const CLOUDFLARE_DELEGATED_INSTRUCTIONS =
  `沙箱工具 read / write / edit / bash 仅经 Code Mode 调用，路由至父 agent 分配的工作区（轻量 Debian 沙箱，单条命令最长 ${EXEC_MAX_TIMEOUT_MS / 1000} 秒，勿安装大型工具链如 typescript/@types 或克隆整库；超时应拆步或改轻量检查，不反复重跑）：\n` +
  `- ${SCRATCH_ROOT} 或 ${WORKSPACE_ROOT}（默认 cwd）：取决于工作区存储模式（scratch 为停机恢复/48h 过期，layerfs 为永久持久化）；同 sandboxId 的 agent 共享此目录。\n` +
  `- ${OUT_ROOT}：交付物出口，bash 正常退出后自动转存 7 天 r2://.tmp/... 并清空。\n` +
  `- /tmp：临时缓存与大下载；r2://：长期文件，用 r2_list({prefix?,limit?}) 列出目录，用 r2_write({key,content|path}) / r2_read({key,path}) 读写；清点或先列目录再读文件时可在同一次 codemode 脚本内顺序 await tools.r2_list 与 tools.r2_read/tools.read，严禁反复猜测不存在的文件名，若无法列目录则尽早汇报并请求清单。\n` +
  `- bash / write / edit 直接返回纯文本字符串（非 {content:[...]}），read 返回 {kind:"text",text} 或 {kind:"image",image}，分别用 text(result.text) / image(result.image) 输出；汇报产物时附上 sandboxId 与路径或 r2:// 引用。`;
