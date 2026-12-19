// 原生 Container.exec 调用的固定本地助手；不监听端口，也不接收宿主命令。
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants, existsSync, fstatSync, lstatSync, openSync, readSync, closeSync, readdirSync, readFileSync, unlinkSync, promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { CACHE_DIR_NAMES, FILE_LIMIT, isBareGitDir, relativePath, setTreeOwner, workspaceControl } from "./workspace.mjs";

export const OUTPUT_CAP = 64 * 1024;
export const LAYERFS_MAX_SHARED_SUBMOUNTS = 16;
export const LAYERFS_HOST_MAX_WORKSPACES = 17;
const INVALID_PROBE_MOUNT_BRANCH = "invalid!probe";
const WORKSPACE_LIST_MAX_PAGES = 10;
export const WORKSPACE_SETUP_STEPS = ["prepare", "home", "machine", "connect", "attach", "project", "branch", "mount", "verify"];
export const WORKSPACE_SETUP_ERROR_CLASSES = [
  "timeout", "signaled", "binary_missing", "fs_permission", "fs_not_found", "fs_io",
  "mount_not_present", "fuse_error", "network_error", "invalid_json", "nonzero_exit",
  "cli_unavailable", "cli_auth", "cli_not_found", "cli_conflict", "cli_busy",
  "cli_invalid_input", "cli_cancelled", "cli_quota", "cli_precondition", "cli_internal", "cli_other", "unknown",
];
export const WORKSPACE_SETUP_CONNECTION_STEPS = ["store", "transport", "auth", "r2", "bucket", "bootstrap", "metadata", "probe", "other"];
const LAYERFS_CODE_CLASS_MAP = {
  unavailable: "cli_unavailable", service_unavailable: "cli_unavailable",
  denied: "cli_auth", token_expired: "cli_auth", token_store_mismatch: "cli_auth", token_invalid: "cli_auth",
  unauthorized: "cli_auth", forbidden: "cli_auth", auth: "cli_auth", auth_failed: "cli_auth", unauthenticated: "cli_auth",
  not_found: "cli_not_found",
  conflict: "cli_conflict", exists: "cli_conflict", branch_exists: "cli_conflict", already_exists: "cli_conflict", unresolved: "cli_conflict", dirty: "cli_conflict",
  busy: "cli_busy", in_use: "cli_busy", mounts_active: "cli_busy",
  timeout: "timeout", timed_out: "timeout",
  invalid_input: "cli_invalid_input", invalid_argument: "cli_invalid_input", bad_request: "cli_invalid_input", invalid: "cli_invalid_input", unsupported: "cli_invalid_input",
  cancelled: "cli_cancelled", canceled: "cli_cancelled", stopped: "cli_cancelled",
  not_mounted: "mount_not_present",
  mount_failed: "fuse_error", fuse: "fuse_error", fuse_error: "fuse_error",
  permission_denied: "fs_permission",
  quota_exceeded: "cli_quota", payload_too_large: "cli_quota", resource_exhausted: "cli_quota", capacity: "cli_quota",
  precondition_failed: "cli_precondition", failed_precondition: "cli_precondition",
  internal: "cli_internal", io: "cli_internal", failed: "cli_internal", unknown: "cli_internal",
};
const LAYERFS_CONNECT_STEP_SET = new Set(WORKSPACE_SETUP_CONNECTION_STEPS);
const LAYERFS_CLI_CODES = new Set([
  "Denied", "NotFound", "Exists", "InUse", "MountsActive", "Busy", "Unresolved", "Conflict", "Dirty",
  "Capacity", "InvalidInput", "Unsupported", "Unavailable", "Stopped", "Failed", "Unknown",
]);
const SETUP_CLI_PHASE_MAP = new Map([
  ["admission", "admission"],
  ["binding", "binding"],
  ["bind_snapshot", "bind_snapshot"],
  ["bind_root", "bind_root"],
  ["bind_open", "bind_open"],
  ["attach", "attach"],
  ["attach_writeback", "attach_writeback"],
  ["owner_submission", "owner_submission"],
  ["history", "history"],
  ["registry", "registry"],
  ["kernel", "kernel"],
  ["kernel_teardown", "kernel_teardown"],
  ["mount_ending", "mount_ending"],
]);
const COMMIT_CLI_PHASE_MAP = new Map([
  ["admission", "admission"],
  ["owner_submission", "admission"],
  ["binding", "binding"],
  ["uptodate", "uptodate"],
  ["capture", "capture"],
  ["commit_capture", "capture"],
  ["begin", "begin"],
  ["commit_begin", "begin"],
  ["construct", "construct"],
  ["commit_construct", "construct"],
  ["finish", "finish"],
  ["commit_finish", "finish"],
  ["validate", "validate"],
  ["commit_validate", "validate"],
  ["publish", "publish"],
  ["commit_publish", "publish"],
  ["install", "install"],
  ["commit_install", "install"],
  ["drain", "drain"],
  ["history", "history"],
  ["kernel", "kernel"],
  ["teardown", "teardown"],
  ["kernel_teardown", "teardown"],
  ["receive", "receive"],
]);
const normalizeToken = raw => raw.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
function normalizeCommitCliCode(raw) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (LAYERFS_CLI_CODES.has(trimmed)) return trimmed;
  const norm = normalizeToken(trimmed);
  for (const candidate of LAYERFS_CLI_CODES) {
    if (normalizeToken(candidate) === norm) return candidate;
  }
  return undefined;
}
function normalizeCliPhase(raw, phaseMap) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return phaseMap.get(normalizeToken(trimmed)) ?? "other";
}
function parseJsonRecord(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}
function classifyConnectionStep(record) {
  const raw = typeof record?.next?.step === "string" ? record.next.step : (typeof record?.step === "string" ? record.step : "");
  if (!raw.trim()) return undefined;
  const normalized = normalizeToken(raw);
  if (LAYERFS_CONNECT_STEP_SET.has(normalized)) return normalized;
  if (normalized === "store_probe") return "store";
  return "other";
}
function classifyStderrFallback(stderr, spawnErrorCode) {
  if (spawnErrorCode === "ENOENT") return "binary_missing";
  if (spawnErrorCode === "EACCES" || spawnErrorCode === "EPERM") return "fs_permission";
  if (spawnErrorCode) return "fs_io";
  if (typeof stderr === "string") {
    if (/\bpermission denied\b|\beacces\b|\beperm\b/i.test(stderr)) return "fs_permission";
    if (/dev\/fuse|\bfusermount/i.test(stderr)) return "fuse_error";
    if (/\btimed?\s*out\b|\betimedout\b/i.test(stderr)) return "timeout";
    if (/\beconnrefused\b|\beconnreset\b|\benetunreach\b|\behostunreach\b|\bdns\b|\btls\b|\bssl\b|\bnetwork\b/i.test(stderr)) return "network_error";
    if (/\bbusy\b|\bebusy\b/i.test(stderr)) return "cli_busy";
    if (/\bno such file or directory\b|\benoent\b/i.test(stderr)) return "fs_not_found";
  }
  return "nonzero_exit";
}
function sanitizeCliDetailText(raw) {
  if (typeof raw !== "string") return undefined;
  const redacted = raw
    .replace(/\b(?:cloudflare\+https?|https?|s3):\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/\b(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/\b([a-z0-9_]*(?:token|secret|password|key)[a-z0-9_]*)=[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) return undefined;
  return redacted.length > 900 ? `${redacted.slice(0, 897)}...` : redacted;
}

function summarizeCliHolders(parsed) {
  const rawList = Array.isArray(parsed?.items)
    ? parsed.items
    : (Array.isArray(parsed?.holders)
      ? parsed.holders
      : (Array.isArray(parsed?.detail?.holders)
        ? parsed.detail.holders
        : (Array.isArray(parsed?.detail?.active_holders)
          ? parsed.detail.active_holders
          : (Array.isArray(parsed?.active_holders) ? parsed.active_holders : null))));
  if (!rawList || rawList.length === 0) return undefined;
  const out = [];
  for (const item of rawList.slice(0, 50)) {
    if (!item || typeof item !== "object") continue;
    const summary = {};
    if (typeof item.operation === "string") summary.operation = item.operation;
    else if (typeof item.op === "string") summary.operation = item.op;
    if (item.op !== undefined) summary.op = typeof item.op === "string" ? item.op : null;
    if (item.entity !== undefined) summary.entity = typeof item.entity === "string" ? item.entity : null;
    if (item.kind !== undefined) summary.kind = typeof item.kind === "string" ? item.kind : null;
    if (item.scope_kind !== undefined || item.scopeKind !== undefined) {
      summary.scopeKind = typeof item.scope_kind === "string" ? item.scope_kind : (typeof item.scopeKind === "string" ? item.scopeKind : null);
    }
    if (item.scope_id !== undefined || item.scopeId !== undefined) {
      summary.scopeId = typeof item.scope_id === "string" ? item.scope_id : (typeof item.scopeId === "string" ? item.scopeId : null);
    }
    for (const [wire, name] of [["project", "project"], ["owner_runtime", "ownerRuntime"], ["owner_boot", "ownerBoot"],
      ["machine_incarnation", "machineIncarnation"], ["sandbox_generation", "sandboxGeneration"]]) {
      if (typeof item[wire] === "string") summary[name] = item[wire];
    }
    if (item.workspace !== undefined) summary.workspace = typeof item.workspace === "string" ? item.workspace : null;
    if (item.sandbox !== undefined) summary.sandbox = typeof item.sandbox === "string" ? item.sandbox : null;
    if (item.machine !== undefined) summary.machine = typeof item.machine === "string" ? item.machine : null;
    if (item.branch !== undefined) summary.branch = typeof item.branch === "string" ? item.branch : null;
    if (item.liveness !== undefined) summary.liveness = typeof item.liveness === "string" ? item.liveness : null;
    if (item.status !== undefined) summary.status = typeof item.status === "string" ? item.status : null;
    if (typeof item.uncertain === "boolean") summary.uncertain = item.uncertain;
    if (typeof item.safe === "boolean") summary.safe = item.safe;
    if (item.phase !== undefined) summary.phase = typeof item.phase === "string" ? item.phase : null;
    if (Object.keys(summary).length > 0) out.push(summary);
  }
  return out.length > 0 ? out : undefined;
}

function safeCliDetailCode(value) {
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : undefined;
}

export function classifyLayerfsFailure({ stdout = "", stderr = "", code = null, signal = null, timedOut = false, spawnErrorCode = null } = {}) {
  if (timedOut) return { errorClass: "timeout" };
  const validSignal = typeof signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(signal) ? signal : undefined;
  const exitCode = !spawnErrorCode && typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255 ? code : undefined;
  const parsed = parseJsonRecord(stderr) ?? parseJsonRecord(stdout);
  const rawCode = typeof parsed?.code === "string" ? parsed.code : (typeof parsed?.error === "string" ? parsed.error : (typeof parsed?.error?.code === "string" ? parsed.error.code : ""));
  const detailCode = safeCliDetailCode(parsed?.detail?.code);
  const cliCode = !spawnErrorCode && !(validSignal && exitCode === undefined) ? normalizeCommitCliCode(rawCode) : undefined;
  const cliDetailCode = !spawnErrorCode && !(validSignal && exitCode === undefined) && detailCode
    ? detailCode
    : undefined;
  const rawPhase = typeof parsed?.detail?.phase === "string" ? parsed.detail.phase : (typeof parsed?.phase === "string" ? parsed.phase : "");
  const cliPhase = !spawnErrorCode && !(validSignal && exitCode === undefined) ? normalizeCliPhase(rawPhase, SETUP_CLI_PHASE_MAP) : undefined;
  const trimmedRawPhase = rawPhase.trim();
  const cliPhaseRaw = !spawnErrorCode && !(validSignal && exitCode === undefined) && trimmedRawPhase
    ? trimmedRawPhase.slice(0, 64)
    : undefined;
  const connectionStep = parsed ? classifyConnectionStep(parsed) : undefined;
  let errorClass;
  if (spawnErrorCode) errorClass = classifyStderrFallback(stderr, spawnErrorCode);
  else if (validSignal && exitCode === undefined) errorClass = "signaled";
  else if (rawCode || detailCode) {
    errorClass = (detailCode ? LAYERFS_CODE_CLASS_MAP[normalizeToken(detailCode)] : undefined)
      ?? (rawCode ? LAYERFS_CODE_CLASS_MAP[normalizeToken(rawCode)] : undefined)
      ?? "cli_other";
  }
  else if (exitCode === 0) errorClass = "invalid_json";
  else errorClass = classifyStderrFallback(stderr, null);
  const messageRaw = typeof parsed?.message === "string"
    ? parsed.message
    : (typeof parsed?.detail?.message === "string"
      ? parsed.detail.message
      : (typeof parsed?.error?.message === "string" ? parsed.error.message : stderr));
  const detail = sanitizeCliDetailText(messageRaw);
  const rawConflict = parsed?.detail?.conflict && typeof parsed.detail.conflict === "object"
    ? parsed.detail.conflict
    : (parsed?.conflict && typeof parsed.conflict === "object" ? parsed.conflict : null);
  const conflict = rawConflict
    ? {
        ...(typeof rawConflict.kind === "string" ? { kind: rawConflict.kind } : {}),
        ...(typeof rawConflict.target === "string" ? { target: rawConflict.target } : {}),
        ...(typeof rawConflict.reason === "string" ? { reason: rawConflict.reason } : {}),
      }
    : undefined;
  const holders = parsed ? summarizeCliHolders(parsed) : undefined;
  return {
    errorClass,
    ...(cliCode ? { cliCode } : {}),
    ...(cliDetailCode ? { cliDetailCode } : {}),
    ...(cliPhase ? { cliPhase } : {}),
    ...(cliPhaseRaw ? { cliPhaseRaw } : {}),
    ...(connectionStep ? { connectionStep } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(validSignal ? { signal: validSignal } : {}),
    ...(detail ? { detail } : {}),
    ...(conflict && Object.keys(conflict).length > 0 ? { conflict } : {}),
    ...(holders ? { holders } : {}),
  };
}

function cliFailureIssues(res, command, extra = {}) {
  const errorClass = typeof res?.errorClass === "string" && WORKSPACE_SETUP_ERROR_CLASSES.includes(res.errorClass)
    ? res.errorClass
    : "unknown";
  const phase = typeof res?.cliPhaseRaw === "string" && res.cliPhaseRaw
    ? res.cliPhaseRaw
    : (typeof res?.cliPhase === "string" && res.cliPhase ? res.cliPhase : undefined);
  return {
    ...(command ? { command: String(command).slice(0, 64) } : {}),
    errorClass,
    ...(res?.cliCode ? { cliCode: res.cliCode } : {}),
    ...(res?.cliDetailCode ? { cliDetailCode: res.cliDetailCode } : {}),
    ...(phase ? { cliPhase: phase } : {}),
    ...(typeof res?.exitCode === "number" && res.exitCode >= 0 && res.exitCode <= 255 ? { exitCode: res.exitCode } : {}),
    ...(res?.signal ? { signal: res.signal } : {}),
    ...(extra.stillMounted !== undefined ? { stillMounted: Boolean(extra.stillMounted) } : {}),
    ...(res?.detail ? { detail: res.detail } : {}),
    ...(res?.conflict ? { conflict: res.conflict } : {}),
    ...(res?.holders ? { holders: res.holders } : {}),
  };
}
function classifySetupError(err) {
  if (err?.setupFailureInfo) return err.setupFailureInfo;
  if (err?.setupErrorClass) return { errorClass: err.setupErrorClass };
  const code = typeof err?.code === "string" ? err.code : undefined;
  if (code === "ENOENT") return { errorClass: "fs_not_found" };
  if (code === "EACCES" || code === "EPERM") return { errorClass: "fs_permission" };
  if (code) return { errorClass: "fs_io" };
  return { errorClass: "unknown" };
}
const SCRATCH_MAX_BYTES = 32 * 1024 * 1024, SCRATCH_MAX_FILES = 5000, MAX_TIMEOUT_MS = 120000;
const SKILL_OUT_MAX_FILES = 5, SKILL_OUT_MAX_BYTES = 8 * 1024 * 1024, SANDBOX_OUT_MAX_FILES = 10, SANDBOX_OUT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const SKILL_PKG_MAX_FILES = 128, SKILL_PKG_MAX_MARKDOWN_BYTES = 256 * 1024, SKILL_PKG_MAX_FILE_BYTES = 256 * 1024, SKILL_PKG_MAX_FILES_BYTES = 512 * 1024;
const fail = (code, issues) => { const err = new Error(code); if (issues !== undefined) err.issues = issues; throw err; };
const within = (root, file) => { const rel = path.relative(root, file); return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)); };

async function realpathLoose(file, depth = 0) {
  if (depth > 40) fail("path_denied");
  try { return await fs.realpath(file); } catch (e) { if (e.code !== "ENOENT") throw e; }
  const stat = await fs.lstat(file).catch(e => { if (e.code === "ENOENT") return; throw e; });
  if (stat?.isSymbolicLink()) return realpathLoose(path.resolve(path.dirname(file), await fs.readlink(file)), depth + 1);
  const parent = path.dirname(file);
  if (parent === file) fail("path_denied");
  return path.join(await realpathLoose(parent, depth + 1), path.basename(file));
}
export const resolveInside = (root, raw) => resolveInsideAny([root], raw, root);
async function resolveInsideAny(roots, raw, defaultRoot = roots[0]) {
  if (typeof raw !== "string" || !raw || raw.includes("\0")) fail("invalid_request");
  const abs = path.resolve(defaultRoot, raw), matched = roots.find(r => within(r, abs));
  if (!matched) fail("path_denied");
  const real = await realpathLoose(abs);
  if (!within(await fs.realpath(matched), real)) fail("path_denied");
  return real;
}
export function tailCollector(cap = OUTPUT_CAP) {
  const chunks = [];
  let kept = 0, dropped = 0;
  return {
    push(chunk) { chunks.push(chunk); kept += chunk.length; while (chunks.length > 1 && kept - chunks[0].length >= cap) { const f = chunks.shift(); kept -= f.length; dropped += f.length; } },
    result() {
      let bytes = Buffer.concat(chunks), skipped = dropped, start = 0;
      if (bytes.length > cap) { skipped += bytes.length - cap; bytes = bytes.subarray(bytes.length - cap); }
      if (skipped) while (start < bytes.length && start < 3 && (bytes[start] & 0xc0) === 0x80) start++;
      return { text: skipped ? `[前 ${skipped + start} 字节已省略]\n${bytes.subarray(start).toString("utf8")}` : bytes.toString("utf8"), truncated: skipped > 0 };
    },
  };
}
async function setTreeReadOnly(dir) {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  async function walk(target) {
    for (const e of await fs.readdir(target, { withFileTypes: true })) {
      const full = path.join(target, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { await walk(full); await fs.chmod(full, 0o555); }
      else if (e.isFile()) await fs.chmod(full, ((await fs.stat(full)).mode & 0o111) ? 0o555 : 0o444);
      if (isRoot) await fs.chown(full, 0, 0);
    }
  }
  await walk(dir); await fs.chmod(dir, 0o555); if (isRoot) await fs.chown(dir, 0, 0);
}
async function removeTree(dir) {
  if (!await fs.lstat(dir).catch(e => e.code === "ENOENT" ? null : Promise.reject(e))) return;
  async function makeWritable(target) {
    const st = await fs.lstat(target);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) { await fs.chmod(target, 0o755); for (const e of await fs.readdir(target)) await makeWritable(path.join(target, e)); }
    else await fs.chmod(target, 0o644);
  }
  await makeWritable(dir); await fs.rm(dir, { recursive: true, force: true });
}
async function replaceTree(stage, dest) {
  await removeTree(dest); await fs.mkdir(path.dirname(dest), { recursive: true });
  try { await fs.rename(stage, dest); } catch (e) { if (e.code !== "EXDEV") throw e; await fs.cp(stage, dest, { recursive: true, verbatimSymlinks: true }); await removeTree(stage); }
  await setTreeReadOnly(dest);
}

async function defaultReadOomKillCount() {
  const events = await fs.readFile("/sys/fs/cgroup/memory.events", "utf8").catch(() => "");
  const match = /^oom_kill\s+(\d+)$/m.exec(events);
  return match ? Number(match[1]) : null;
}

const roundMs = value => Math.max(0, Math.round(value * 100) / 100);
const finiteMs = value => (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 600_000 ? roundMs(value) : undefined);

// 新版通过安装目录内的 bundle 定位 daemon，旧版显式登记可执行文件。
export function layerfsLaunch(bundled, daemonBin = "/usr/local/bin/layerfs-daemon", maxWorkspaces = LAYERFS_HOST_MAX_WORKSPACES) {
  return {
    identity: bundled ? { LAYERFS_CALLER: "agent" } : { LAYERFS_AUTHOR: "agent" },
    setup: ["machine", "update", "linux-host", ...(bundled ? [] : ["--daemon", daemonBin]), "--workspaces", String(maxWorkspaces), "--json"],
  };
}

// 只在挂载或已打补丁的提交阶段由 Joule 独占创建；CLI 和 daemon 只追加固定标签和微秒数。
const PROBE_PATH = "/run/joule-layerfs-timing";
const PROBE_SPAN_NAMES = new Set(["probe", "health", "discover", "r2", "open", "catalog", "lease", "daemon", "bind", "fuse", "drain", "publish", "invalidate", "commit"]);
const PROBE_LINE = /^(probe|health|discover|r2|open|catalog|lease|daemon|bind|fuse|drain|publish|invalidate|commit) ([0-9]{1,9})$/;
export function parseLayerfsSpans(text) {
  return text.split("\n").flatMap(line => {
    const match = PROBE_LINE.exec(line);
    return match ? [{ name: match[1], us: Number(match[2]) }] : [];
  }).slice(0, 24);
}

function parseJsonSpans(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (typeof item.name !== "string" || !PROBE_SPAN_NAMES.has(item.name)) continue;
    if (typeof item.us !== "number" || !Number.isInteger(item.us) || item.us < 0 || item.us > 999_999_999) continue;
    out.push({ name: item.name, us: item.us });
    if (out.length >= 24) break;
  }
  return out.length ? out : undefined;
}

export function classifyLayerfsCommit(res) {
  if (!res || !res.ok) {
    const detail = `${JSON.stringify(res?.data ?? {})} ${res?.stderr ?? ""}`.toLowerCase();
    if (detail.includes("no changes") || detail.includes("nothing to commit") || detail.includes("clean")) {
      return { status: "unchanged", committed: false, commit: null };
    }
    return null;
  }
  const data = res.data && typeof res.data === "object" && !Array.isArray(res.data) ? res.data : {};
  const commit = typeof data.commit === "string" && data.commit.length > 0 ? data.commit : null;
  const hasUnchanged = Object.hasOwn(data, "unchanged") && data.unchanged !== undefined && data.unchanged !== null;
  const unchangedValid = !hasUnchanged || typeof data.unchanged === "boolean";
  const hasOutcome = Object.hasOwn(data, "outcome") && data.outcome !== undefined && data.outcome !== null;
  const outcomeValid = !hasOutcome || data.outcome === "committed" || data.outcome === "unchanged";
  let status = "unknown";
  if (unchangedValid && outcomeValid) {
    if (hasUnchanged && hasOutcome) {
      if (data.unchanged === false && data.outcome === "committed") status = "committed";
      else if (data.unchanged === true && data.outcome === "unchanged") status = "unchanged";
    } else if (hasUnchanged) {
      status = data.unchanged ? "unchanged" : "committed";
    } else if (hasOutcome) {
      status = data.outcome;
    }
  }
  return { status, committed: status === "committed", commit };
}

export function classifyLayerfsCommitFailure(res, { ms = 0 } = {}) {
  const durationMs = Math.min(3_600_000, Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0)));
  const dataObj = res?.data && typeof res.data === "object" && !Array.isArray(res.data) && Object.keys(res.data).length > 0 ? res.data : null;
  const parsed = parseJsonRecord(res?.stderr) ?? dataObj ?? parseJsonRecord(res?.stdout);
  const rawPublic = typeof parsed?.error === "string"
    ? parsed.error
    : (typeof parsed?.code === "string" ? parsed.code : (typeof parsed?.error?.code === "string" ? parsed.error.code : ""));
  const rawDetailCode = typeof parsed?.detail?.code === "string" ? parsed.detail.code : "";
  const cliCode = normalizeCommitCliCode(rawPublic);
  const cliDetailCode = safeCliDetailCode(rawDetailCode);
  const cliPhase = normalizeCliPhase(parsed?.detail?.phase ?? parsed?.phase, COMMIT_CLI_PHASE_MAP);
  const attempted = typeof parsed?.attempted === "boolean"
    ? parsed.attempted
    : (typeof parsed?.detail?.attempted === "boolean" ? parsed.detail.attempted : undefined);
  const outcomeUnknown = parsed?.outcome === "unknown" || parsed?.detail?.outcome === "unknown";
  const oomKilled = res?.oomKilled === true ? true : undefined;
  const signal = typeof res?.signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(res.signal) ? res.signal : undefined;
  const exitCode = !res?.spawnErrorCode && typeof res?.exitCode === "number" && Number.isInteger(res.exitCode) && res.exitCode >= 0 && res.exitCode <= 255
    ? res.exitCode
    : (!res?.spawnErrorCode && typeof res?.code === "number" && Number.isInteger(res.code) && res.code >= 0 && res.code <= 255 ? res.code : undefined);

  const normPublic = rawPublic ? normalizeToken(rawPublic) : "";
  const normDetail = rawDetailCode ? normalizeToken(rawDetailCode) : "";
  const hasCode = (token) => normPublic === token || normDetail === token;

  let code = "persistence_failed";
  let stage = "commit_cli";
  let errorClass = "nonzero_exit";

  if (oomKilled) {
    code = "operation_unknown";
    errorClass = "oom_killed";
  } else if (res?.timedOut) {
    code = "operation_unknown";
    stage = "commit_timeout";
    errorClass = "cli_timeout";
  } else if (res?.spawnErrorCode) {
    stage = "commit_prepare";
    if (res.spawnErrorCode === "ENOSPC" || res.spawnErrorCode === "EDQUOT") {
      code = "workspace_quota";
      errorClass = "no_space";
    } else {
      errorClass = "spawn_failed";
    }
  } else if (signal && exitCode === undefined) {
    code = "operation_unknown";
    errorClass = "process_killed";
  } else if (hasCode("capacity") || hasCode("no_space") || hasCode("quota_exceeded")) {
    code = "workspace_quota";
    errorClass = hasCode("no_space") ? "no_space" : "quota_exceeded";
  } else if (hasCode("too_large") || hasCode("payload_too_large")) {
    code = "workspace_quota";
    errorClass = "payload_too_large";
  } else if (normPublic === "stopped" || exitCode === 130) {
    code = "operation_unknown";
    errorClass = "cli_stopped";
  } else if (normPublic === "unknown" || normPublic === "unresolved" || outcomeUnknown || attempted === true) {
    code = "operation_unknown";
    errorClass = "cli_outcome_unknown";
  } else if (
    normPublic === "unavailable" || normPublic === "service_unavailable" || normPublic === "timeout" ||
    normPublic === "timed_out" || normPublic === "stale_store" || normPublic === "stale_sandbox" ||
    normPublic === "denied" || normPublic === "unauthorized"
  ) {
    errorClass = "gateway_unavailable";
  } else if (normPublic === "busy" || normPublic === "in_use" || normPublic === "mounts_active" || normPublic === "busy_op") {
    errorClass = "cli_busy";
  } else if (normPublic === "conflict" || normPublic === "dirty" || normPublic === "head_moved") {
    errorClass = "cli_conflict";
  } else if (normPublic === "invalid_input" || normPublic === "invalid" || normPublic === "not_found" || normPublic === "unsupported" || normPublic === "exists") {
    errorClass = "cli_invalid_input";
  } else if (normPublic === "failed") {
    errorClass = "cli_rejected";
  } else {
    const rawStderr = typeof res?.stderr === "string" ? res.stderr : "";
    if (/\bno space\b|\benospc\b|\bedquot\b|\bdisk full\b|\bsqlite_full\b/i.test(rawStderr)) {
      code = "workspace_quota";
      errorClass = "no_space";
    } else if (/\b507\b|insufficient\s*storage|\bquota\b/i.test(rawStderr)) {
      code = "workspace_quota";
      errorClass = "quota_exceeded";
    } else if (/\b413\b|entity\s*too\s*large|payload\s*too\s*large/i.test(rawStderr)) {
      code = "workspace_quota";
      errorClass = "payload_too_large";
    } else if (/\boom\b|out of memory/i.test(rawStderr)) {
      code = "operation_unknown";
      errorClass = "oom_killed";
    } else if (/\btimed?\s*out\b|\betimedout\b/i.test(rawStderr)) {
      code = "operation_unknown";
      stage = "commit_timeout";
      errorClass = "cli_timeout";
    } else if (/\b502\b|\b503\b|\b504\b|unavailable|connection reset|econnrefused|econnreset|broken pipe|\beof\b/i.test(rawStderr)) {
      errorClass = "gateway_unavailable";
    } else if (!parsed && (exitCode === undefined || exitCode === 0)) {
      stage = "commit_parse";
      errorClass = "invalid_json";
    } else if (res?.ok) {
      stage = "commit_parse";
      errorClass = "invalid_json";
    }
  }

  return {
    code,
    issues: {
      stage,
      errorClass,
      ...(cliCode ? { cliCode } : {}),
      ...(cliDetailCode ? { cliDetailCode } : {}),
      ...(cliPhase ? { cliPhase } : {}),
      ...(attempted !== undefined ? { attempted } : {}),
      ...(oomKilled !== undefined ? { oomKilled } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal ? { signal } : {}),
      ms: durationMs,
    },
  };
}

export function parseLayerfsTraceSteps(raw, cliMs) {
  if (typeof raw !== "string" || !raw) return undefined;
  const sums = {
    dispatchMs: 0,
    byNameMs: 0,
    recordsMs: 0,
    hostArgsMs: 0,
    storeOpenMs: 0,
    closeStoresMs: 0,
    closeSessionsMs: 0,
  };
  let matched = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    if (!obj || typeof obj !== "object" || obj.event !== "step") continue;
    const durMs = typeof obj.us === "number" && Number.isFinite(obj.us) && obj.us >= 0
      ? obj.us / 1000
      : (typeof obj.ms === "number" && Number.isFinite(obj.ms) && obj.ms >= 0 ? obj.ms : null);
    if (durMs === null) continue;
    const op = typeof obj.op === "string" ? obj.op : "";
    const step = typeof obj.step === "string" ? obj.step : "";
    if ((op === "close" || !op) && step === "stores") { sums.closeStoresMs += durMs; matched++; }
    else if ((op === "close" || !op) && step === "sessions") { sums.closeSessionsMs += durMs; matched++; }
    else if (step === "dispatch") { sums.dispatchMs += durMs; matched++; }
    else if (step === "by_name") { sums.byNameMs += durMs; matched++; }
    else if (step === "records") { sums.recordsMs += durMs; matched++; }
    else if (step === "host_args") { sums.hostArgsMs += durMs; matched++; }
    else if (step === "store_open") { sums.storeOpenMs += durMs; matched++; }
  }
  if (!matched) return undefined;
  const out = {};
  let accounted = 0;
  for (const [key, val] of Object.entries(sums)) {
    if (val > 0) {
      out[key] = roundMs(val);
      accounted += val;
    }
  }
  if (typeof cliMs === "number" && Number.isFinite(cliMs) && cliMs >= 0) {
    // 差值口径：CLI 总耗时扣除已识别 LAYERFS_TRACE_STEP 步骤后的剩余时长（包含 daemon RPC 与未打点启动/收尾耗时），并非 daemon 内部直接计时。
    out.commitRpcMs = roundMs(Math.max(0, cliMs - accounted));
  }
  return Object.keys(out).length ? out : undefined;
}

function readTextBoundedSync(filePath, maxBytes = 65_536, fromEnd = false) {
  let fd;
  try {
    fd = openSync(filePath, fromEnd ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : "r");
    const stat = fromEnd ? fstatSync(fd) : null;
    if (stat && !stat.isFile()) return null;
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = readSync(fd, buf, 0, maxBytes, stat ? Math.max(0, stat.size - maxBytes) : 0);
    return buf.toString("utf8", 0, bytes);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function parseNonNegInt(text) {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

// 与 LayerFS `home_in` 对齐：仅当根级存在 `layerfs.json`（lstat）时直接使用根路径，否则回落到 `<root>/home`。
export function resolveLayerfsHome(layerfsRoot = "/var/lib/layerfs") {
  const root = typeof layerfsRoot === "string" && layerfsRoot ? layerfsRoot : "/var/lib/layerfs";
  try {
    lstatSync(path.join(root, "layerfs.json"));
    return root;
  } catch {
    return path.join(root, "home");
  }
}

function resolveLayerfsDaemonRoot(layerfsRoot = "/var/lib/layerfs") {
  return path.join(resolveLayerfsHome(layerfsRoot), "sandbox", "host", "daemon");
}

function listLayerfsDaemonCandidates(resolvedDaemonRoot, mountName) {
  let dirs;
  try { dirs = readdirSync(resolvedDaemonRoot, { withFileTypes: true }); } catch { return []; }
  const seen = new Set();
  const candidates = [];
  if (isMountNameValid(mountName) && !mountName.startsWith(".")) {
    seen.add(mountName);
    candidates.push(mountName);
  }
  if (!seen.has("ws")) {
    seen.add("ws");
    candidates.push("ws");
  }
  for (const entry of dirs) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || seen.has(entry.name)) continue;
    seen.add(entry.name);
    candidates.push(entry.name);
    if (candidates.length >= 10) break;
  }
  return candidates;
}

export function collectDaemonProcStats({ procDir = "/proc", daemonRoot, layerfsRoot = "/var/lib/layerfs", mountName } = {}) {
  const resolvedDaemonRoot = daemonRoot ?? resolveLayerfsDaemonRoot(layerfsRoot);
  const candidates = listLayerfsDaemonCandidates(resolvedDaemonRoot, mountName);
  if (!candidates.length) return undefined;
  for (const dirName of candidates) {
    const rawRec = readTextBoundedSync(path.join(resolvedDaemonRoot, dirName, "record.json"), 8192);
    if (!rawRec) continue;
    let pid;
    try { pid = JSON.parse(rawRec)?.pid; } catch { continue; }
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    const statRaw = readTextBoundedSync(path.join(procDir, String(pid), "stat"), 4096);
    if (!statRaw) continue;
    const openComm = statRaw.indexOf("("), endComm = statRaw.lastIndexOf(")");
    if (openComm < 0 || endComm <= openComm) continue;
    if (statRaw.slice(openComm + 1, endComm) !== "layerfs-daemon") continue;
    const fields = statRaw.slice(endComm + 2).trim().split(/\s+/);
    if (fields.length < 15 || fields[0] === "Z") continue;
    const statusRaw = readTextBoundedSync(path.join(procDir, String(pid), "status"), 8192);
    if (statusRaw) {
      const procName = /^Name:\s*(.+)$/m.exec(statusRaw)?.[1]?.trim();
      if (procName !== undefined && procName !== "layerfs-daemon") continue;
    }
    const out = { daemonPid: pid };
    const utime = Number(fields[11]), stime = Number(fields[12]);
    if (Number.isFinite(utime) && Number.isFinite(stime) && utime >= 0 && stime >= 0) {
      out.daemonCpuMs = roundMs(((utime + stime) / 100) * 1000);
    }
    if (statusRaw) {
      const rss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(statusRaw);
      const hwm = /^VmHWM:\s+(\d+)\s+kB$/m.exec(statusRaw);
      const threads = /^Threads:\s+(\d+)$/m.exec(statusRaw);
      if (rss) out.daemonRssKb = Number(rss[1]);
      if (hwm) out.daemonHwmKb = Number(hwm[1]);
      if (threads) out.daemonThreads = Number(threads[1]);
    }
    return out;
  }
  return undefined;
}

export function collectResourceSnapshot({ includeDaemon = false, cgroupDir = "/sys/fs/cgroup", procDir = "/proc", daemonRoot, layerfsRoot = "/var/lib/layerfs", mountName } = {}) {
  const out = { capturedAt: Date.now() };
  try {
    const ru = process.resourceUsage();
    out.helperUserCpuMs = roundMs(ru.userCPUTime / 1000);
    out.helperSysCpuMs = roundMs(ru.systemCPUTime / 1000);
    const rssKb = process.platform === "darwin" ? Math.round(ru.maxRSS / 1024) : Math.round(ru.maxRSS);
    if (Number.isSafeInteger(rssKb) && rssKb >= 0) out.helperMaxRssKb = rssKb;
  } catch {}
  const memCur = parseNonNegInt(readTextBoundedSync(path.join(cgroupDir, "memory.current"), 64));
  const memPeak = parseNonNegInt(readTextBoundedSync(path.join(cgroupDir, "memory.peak"), 64));
  const memMax = parseNonNegInt(readTextBoundedSync(path.join(cgroupDir, "memory.max"), 64));
  const pidsCur = parseNonNegInt(readTextBoundedSync(path.join(cgroupDir, "pids.current"), 64));
  if (memCur !== undefined) out.cgroupMemoryBytes = memCur;
  if (memPeak !== undefined) out.cgroupMemoryPeakBytes = memPeak;
  if (memMax !== undefined) out.cgroupMemoryLimitBytes = memMax;
  if (pidsCur !== undefined) out.cgroupPidsCurrent = pidsCur;
  const cpuStat = readTextBoundedSync(path.join(cgroupDir, "cpu.stat"), 1024);
  if (cpuStat) {
    for (const line of cpuStat.split("\n")) {
      const m = /^([a-z_]+)\s+(\d+)$/.exec(line.trim());
      if (!m) continue;
      const val = Number(m[2]);
      if (!Number.isFinite(val) || val < 0) continue;
      if (m[1] === "usage_usec") out.cgroupCpuUsageMs = roundMs(val / 1000);
      else if (m[1] === "user_usec") out.cgroupCpuUserMs = roundMs(val / 1000);
      else if (m[1] === "system_usec") out.cgroupCpuSysMs = roundMs(val / 1000);
      else if (m[1] === "nr_throttled" && Number.isSafeInteger(val)) out.cgroupNrThrottled = val;
      else if (m[1] === "throttled_usec") out.cgroupThrottledMs = roundMs(val / 1000);
    }
  }
  if (includeDaemon) {
    const d = collectDaemonProcStats({ procDir, daemonRoot, layerfsRoot, mountName });
    if (d) Object.assign(out, d);
  }
  return Object.keys(out).length > 1 ? out : undefined;
}

export function parseSandboxDaemonStats(data) {
  const s = data?.stats && typeof data.stats === "object" && !Array.isArray(data.stats) ? data.stats : (data && typeof data === "object" && !Array.isArray(data) ? data : null);
  if (!s) return undefined;
  const out = { sampledAt: Date.now() };
  const intOpt = v => Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  if (s.daemon && typeof s.daemon === "object") {
    const pid = intOpt(s.daemon.pid);
    if (pid !== undefined && pid >= 2) out.daemonPid = pid;
    if (typeof s.daemon.started_at === "number" && Number.isSafeInteger(s.daemon.started_at) && s.daemon.started_at >= 0) {
      out.daemonStartedAt = s.daemon.started_at;
    } else if (typeof s.daemon.started_at === "string") {
      const parsed = Date.parse(s.daemon.started_at);
      if (Number.isFinite(parsed) && parsed >= 0) out.daemonStartedAt = Math.round(parsed);
    }
  }
  const adm = s.daemon_capacity?.admission;
  if (adm && typeof adm === "object") {
    const pv = intOpt(adm.pool_vacant), pr = intOpt(adm.pool_running);
    const rv = intOpt(adm.reserved_vacant), rr = intOpt(adm.reserved_running);
    if (pv !== undefined) out.poolVacant = pv;
    if (pr !== undefined) out.poolRunning = pr;
    if (rv !== undefined) out.reservedVacant = rv;
    if (rr !== undefined) out.reservedRunning = rr;
  }
  if (s.daemon_capacity) {
    const ret = Array.isArray(s.daemon_capacity.retained)
      ? s.daemon_capacity.retained.length
      : intOpt(s.daemon_capacity.retained_count ?? s.daemon_capacity.retained);
    if (ret !== undefined) out.retainedCount = ret;
  }
  if (Array.isArray(s.workspaces)) {
    let overlaySum = 0;
    let sawOverlay = false;
    for (const ws of s.workspaces) {
      const ob = intOpt(ws?.overlay_bytes);
      if (ob !== undefined) { overlaySum += ob; sawOverlay = true; }
    }
    if (sawOverlay) out.overlayBytes = overlaySum;
  }
  return Object.keys(out).length > 1 ? out : undefined;
}

export function extractLayerfsCommitTiming(data, probeSpans = []) {
  const rawTiming = data?.timing && typeof data.timing === "object" && !Array.isArray(data.timing) ? data.timing : null;
  const jsonSpans = parseJsonSpans(rawTiming?.spans);
  const spans = jsonSpans ?? (probeSpans.length ? probeSpans : undefined);
  let daemonMs = finiteMs(rawTiming?.daemonMs ?? rawTiming?.daemon_ms ?? data?.daemonMs ?? data?.daemon_ms);
  if (daemonMs === undefined && spans?.length) {
    const daemonSpan = spans.find(s => s.name === "daemon" || s.name === "commit");
    if (daemonSpan) daemonMs = roundMs(daemonSpan.us / 1000);
    else {
      const phaseSum = spans.filter(s => s.name === "drain" || s.name === "publish" || s.name === "invalidate").reduce((sum, s) => sum + s.us, 0);
      if (phaseSum > 0) daemonMs = roundMs(phaseSum / 1000);
    }
  }
  const reportedCliMs = finiteMs(rawTiming?.cliMs ?? rawTiming?.cli_ms ?? rawTiming?.ms);
  return {
    ...(daemonMs !== undefined ? { daemonMs } : {}),
    ...(reportedCliMs !== undefined ? { reportedCliMs } : {}),
    ...(spans ? { spans } : {}),
  };
}

export async function timedLayerfsMount(mount, run, own, probePath = PROBE_PATH) {
  const start = performance.now(), steps = [];
  // 独占创建，目录归 root 所有。诊断不可用时仍执行原挂载，绝不读取原有文件。
  const file = await fs.open(probePath, "wx+", 0o600).catch(() => null);
  try {
    if (file) await own(probePath).catch(() => {});
    const result = await mount(async (name, ...args) => {
      const before = performance.now();
      const value = await run(...args);
      const ms = roundMs(performance.now() - before);
      const buf = Buffer.alloc(4096);
      const bytes = file ? await file.read(buf).then(r => r.bytesRead, () => 0) : 0;
      if (steps.length < 16) steps.push({ name, ms, spans: parseLayerfsSpans(buf.toString("ascii", 0, bytes)) });
      return value;
    });
    return { ...result, timing: { ms: roundMs(performance.now() - start), steps } };
  } finally {
    if (file) {
      await file.close().catch(() => {});
      await fs.unlink(probePath).catch(() => {});
    }
  }
}

export function isLayerfsRootPath(dir) {
  return typeof dir === "string" && (dir === "/workspace" || /^\/workspaces\/m\/[a-z0-9][a-z0-9._-]{0,63}$/.test(dir));
}
const isMountNameValid = name => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(name);
const isHistoryNameValid = name => typeof name === "string" && /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/.test(name);
const isCommitRef = ref => typeof ref === "string" && /^[0-9a-f]{8,66}$/.test(ref);
const isCommitOrBranchRef = ref => isHistoryNameValid(ref) || isCommitRef(ref);

export function createSandboxRuntime({
  scratchRoot = "/scratch", exportOutRoot = "/out", stateRoot = "/opt/skill-state", skillOutRoot = "/opt/skill-out",
  scratchMaxBytes = SCRATCH_MAX_BYTES, scratchMaxFiles = SCRATCH_MAX_FILES, shell = "/bin/bash", user, env = {},
  skillCodeRoot = "/opt/skill", skillDepsRoot = "/opt/skill-deps", cacheRoot = "/tmp/skill-cache", layerfsRoot = "/var/lib/layerfs",
  layerfs = isLayerfsRootPath(scratchRoot), readOomKillCount = defaultReadOomKillCount,
  layerfsBin = "/usr/local/bin/layerfs", layerfsDaemonBin = "/usr/local/bin/layerfs-daemon",
  layerfsBundled = existsSync("/usr/local/bundle/linux-x86_64/layerfs-daemon"),
  layerfsTimingProbe = existsSync("/usr/local/bin/layerfs.commit"),
  probePath = PROBE_PATH,
  workspaceMountRoot = isLayerfsRootPath(scratchRoot) ? scratchRoot : "/workspace",
  layerfsMountName = isMountNameValid(env.LAYERFS_MOUNT_NAME) ? env.LAYERFS_MOUNT_NAME : "ws",
  layerfsReadOnly = env.LAYERFS_READ_ONLY === "1",
  fuseDevicePath = "/dev/fuse", isWorkspaceMounted: isMountedOverride,
  layerfsVerifyAttempts = 5, layerfsVerifyDelayMs = 20, layerfsTimeoutMs = 55_000, layerfsCommitTimeoutMs = 60_000,
  execRegistryDir = path.join(os.tmpdir(), ".sandbox-exec"),
  cgroupDir = "/sys/fs/cgroup",
  procDir = "/proc",
  daemonRoot,
} = {}) {
  let traceSeq = 0;
  const stripLayerfsEnv = record => Object.fromEntries(Object.entries(record).filter(([k]) => !k.startsWith("LAYERFS_")));
  const isLayerfs = Boolean(layerfs);
  const defaultMountName = isMountNameValid(layerfsMountName) ? layerfsMountName : "ws";
  const defaultReadOnly = Boolean(layerfsReadOnly);
  const sampleResources = (mountName = defaultMountName) => collectResourceSnapshot({ includeDaemon: isLayerfs, cgroupDir, procDir, daemonRoot, layerfsRoot, mountName });
  const launch = layerfsLaunch(isLayerfs && layerfsBundled, layerfsDaemonBin);
  const baseEnv = stripLayerfsEnv({ PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", TERM: "dumb", USER: "sandbox", ...env });
  const commandEnv = { ...baseEnv, HOME: "/home/sandbox", UV_CACHE_DIR: isLayerfs && !defaultReadOnly ? path.join(scratchRoot, ".uv-cache") : "/tmp/uv-cache" };
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const own = async file => { if (user && isRoot) await fs.chown(file, user.uid, user.gid); };
  const stateWorkspace = workspaceControl({ root: stateRoot, own }), sandboxRoots = [scratchRoot, exportOutRoot];
  const resetOwnedDir = async dir => { await fs.rm(dir, { recursive: true, force: true }); await fs.mkdir(dir, { recursive: true }); await own(dir); return { cleared: true }; };
  const ensureExecRegistry = async () => {
    await fs.mkdir(execRegistryDir, { recursive: true });
    if (isRoot) await fs.chmod(execRegistryDir, 0o1777).catch(() => {});
  };
  const execPaths = operationId => {
    const hash = createHash("sha256").update(operationId).digest("hex");
    return { metaPath: path.join(execRegistryDir, `${hash}.json`), abortPath: path.join(execRegistryDir, `${hash}.abort`) };
  };
  const fileExists = target => fs.access(target).then(() => true, () => false);
  const parseLinuxProcStat = text => {
    const endComm = text.lastIndexOf(")");
    if (endComm < 0) return null;
    const fields = text.slice(endComm + 2).trim().split(/\s+/);
    if (fields.length < 20) return null;
    const pgrp = Number(fields[2]), startTicks = fields[19];
    return Number.isInteger(pgrp) ? { state: fields[0], pgrp, startTicks } : null;
  };
  const readLinuxProcStat = async pid => parseLinuxProcStat(await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => ""));
  const readLinuxProcUid = async pid => {
    const status = await fs.readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
    const m = /^Uid:\s+(\d+)/m.exec(status);
    return m ? Number(m[1]) : null;
  };
  const isProcessGroupAlive = async (pid, meta) => {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return false;
    if (meta?.pgid !== undefined && meta.pgid !== pid) return false;
    if (await fileExists("/proc/self/stat")) {
      const stat = await readLinuxProcStat(pid);
      if (!stat) return false;
      if (process.platform !== "win32" && stat.pgrp !== pid) return false;
      if (meta?.startTicks && stat.startTicks !== meta.startTicks) return false;
      if (typeof meta?.uid === "number") {
        const procUid = await readLinuxProcUid(pid);
        if (procUid !== null && procUid !== meta.uid) return false;
      }
      if (stat.state !== "Z") return true;
      const entries = await fs.readdir("/proc").catch(() => []);
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const otherPid = Number(name);
        if (otherPid === pid || otherPid <= 1) continue;
        const childStat = await readLinuxProcStat(otherPid);
        if (childStat && childStat.pgrp === pid && childStat.state !== "Z") return true;
      }
      return false;
    }
    try {
      process.kill(process.platform === "win32" ? pid : -pid, 0);
      return true;
    } catch (e) {
      return e.code !== "ESRCH";
    }
  };
  const ensureSandboxDirs = async () => {
    for (const dir of sandboxRoots) {
      const st = await fs.stat(dir).catch(() => null);
      if (st?.isDirectory()) {
        if (isRoot && !(isLayerfs && dir === scratchRoot)) await own(dir);
        continue;
      }
      await fs.mkdir(dir, { recursive: true });
      await own(dir);
    }
  };

  async function runProcess({ command, args, cwd, processEnv, timeoutMs, shellMode = false, stdinText, killGroupOnExit = true, trackOom = false, trackOomOnTimeout = false, includeSignal = false, operationId, maxStdoutBytes = OUTPUT_CAP, maxStderrBytes = OUTPUT_CAP }) {
    let paths = null;
    if (operationId !== undefined) {
      if (typeof operationId !== "string" || !operationId || operationId.length > 240) fail("invalid_request");
      await ensureExecRegistry();
      paths = execPaths(operationId);
      if (await fileExists(paths.abortPath)) {
        return { stdout: "", stderr: "", code: null, timedOut: false, aborted: true, truncated: false };
      }
    }
    const oomBefore = trackOom ? await Promise.resolve(readOomKillCount()).catch(() => null) : null;
    const raw = await new Promise((resolve, reject) => {
      const hasStdin = stdinText !== undefined;
      const child = spawn(shellMode ? shell : command, shellMode ? ["-c", command] : args, {
        cwd, env: processEnv, shell: false, detached: process.platform !== "win32", stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"], ...(user && isRoot ? { uid: user.uid, gid: user.gid } : {}),
      });
      if (hasStdin && child.stdin) child.stdin.end(stdinText);
      const stdout = tailCollector(maxStdoutBytes), stderr = tailCollector(maxStderrBytes);
      let timedOut = false, settled = false, spawnErrorCode = null, childExited = false, abortedByCancel = false;
      let metaWrite = Promise.resolve();
      const killSignal = sig => {
        if (!child.pid) return;
        try {
          if (process.platform === "win32") child.kill(sig);
          else process.kill(-child.pid, sig);
        } catch (e) {
          if (e.code === "ESRCH") return;
          if (process.platform === "darwin" && e.code === "EPERM" && (child.exitCode !== null || child.signalCode !== null)) return;
          throw e;
        }
      };
      const kill = () => killSignal("SIGKILL");
      child.once("exit", () => {
        childExited = true;
        if (timedOut || killGroupOnExit) { try { kill(); } catch (e) { reject(e); } }
        setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(child.exitCode, child.signalCode); }, 1000).unref();
      });
      if (paths && child.pid) {
        metaWrite = (async () => {
          if (childExited) return;
          const startTicks = (await readLinuxProcStat(child.pid).catch(() => null))?.startTicks;
          const uid = user && isRoot ? user.uid : typeof process.getuid === "function" ? process.getuid() : undefined;
          if (childExited) return;
          await fs.writeFile(paths.metaPath, JSON.stringify({
            pid: child.pid, pgid: child.pid, ...(startTicks ? { startTicks } : {}), ...(uid !== undefined ? { uid } : {}), operationId, createdAt: Date.now(),
          }), { mode: 0o644 }).catch(() => {});
          if (!childExited && await fileExists(paths.abortPath)) {
            abortedByCancel = true;
            try { killSignal("SIGTERM"); } catch {}
            setTimeout(() => { if (!childExited) try { killSignal("SIGKILL"); } catch {} }, 100).unref();
          }
        })();
      }
      const timer = setTimeout(() => { timedOut = true; try { kill(); } catch (e) { reject(e); } }, timeoutMs);
      const finish = (code, signal) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (timedOut || killGroupOnExit) { try { kill(); } catch (e) { reject(e); return; } }
        void (async () => {
          await metaWrite.catch(() => {});
          const aborted = paths ? (abortedByCancel || await fileExists(paths.abortPath)) : false;
          if (paths) await fs.unlink(paths.metaPath).catch(() => {});
          const out = stdout.result(), err = stderr.result();
          resolve({
            stdout: out.text, stderr: err.text, code: timedOut || aborted ? null : code, timedOut, ...(aborted ? { aborted: true } : {}), truncated: out.truncated || err.truncated,
            ...(includeSignal && !timedOut && !aborted && typeof signal === "string" ? { signal } : {}),
            ...(includeSignal && spawnErrorCode ? { spawnErrorCode } : {}),
          });
        })();
      };
      child.stdout.on("data", c => stdout.push(c)); child.stderr.on("data", c => stderr.push(c));
      child.once("error", e => { spawnErrorCode = typeof e?.code === "string" ? e.code : "ERR"; stderr.push(Buffer.from(e.message)); finish(127, null); });
      child.once("close", finish);
    });
    if (!trackOom || (raw.timedOut && !trackOomOnTimeout) || raw.aborted || oomBefore === null) return raw;
    const oomAfter = await Promise.resolve(readOomKillCount()).catch(() => null);
    return oomAfter !== null && oomAfter > oomBefore ? { ...raw, oomKilled: true } : raw;
  }

  async function scanOutDir(dir, maxFiles, maxFileBytes, maxTotalBytes) {
    if (!await fs.stat(dir).then(s => s.isDirectory(), () => false)) return [];
    const outputs = [];
    let totalBytes = 0;
    async function walk(current, prefix = "") {
      for (const entry of (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = prefix + entry.name, full = path.join(current, entry.name), st = await fs.lstat(full);
        if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail("path_denied");
        relativePath(rel);
        if (st.isDirectory()) { await walk(full, rel + "/"); continue; }
        if (outputs.length >= maxFiles) fail("output_limit");
        totalBytes += st.size;
        if (st.size > maxFileBytes || totalBytes > maxTotalBytes) fail("output_limit");
        const bytes = await fs.readFile(full);
        outputs.push({ path: rel, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    }
    await walk(dir);
    return outputs;
  }
  const scanSkillOut = () => scanOutDir(skillOutRoot, SKILL_OUT_MAX_FILES, SKILL_OUT_MAX_BYTES, SKILL_OUT_MAX_BYTES);
  const scanOut = () => scanOutDir(exportOutRoot, SANDBOX_OUT_MAX_FILES, FILE_LIMIT, SANDBOX_OUT_MAX_TOTAL_BYTES);

  async function scratchFingerprint() {
    if (!await fs.stat(scratchRoot).then(s => s.isDirectory(), () => false)) await fs.mkdir(scratchRoot, { recursive: true }); await own(scratchRoot);
    const entries = [];
    let totalBytes = 0, fileCount = 0, overLimit = false;
    async function walk(dir, prefix = "") {
      if (overLimit) return;
      for (const item of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (overLimit) return;
        const rel = prefix + item.name, full = path.join(dir, item.name);
        if (CACHE_DIR_NAMES.has(item.name)) continue;
        const st = await fs.lstat(full, { bigint: true });
        if (st.isSymbolicLink()) { if (++fileCount > scratchMaxFiles || entries.length >= scratchMaxFiles) { overLimit = true; return; } entries.push(`L:${rel}:${await fs.readlink(full).catch(() => "")}`); }
        else if (st.isDirectory()) { if (await isBareGitDir(full)) continue; if (entries.length >= scratchMaxFiles) { overLimit = true; return; } entries.push(`D:${rel}`); await walk(full, rel + "/"); }
        else if (st.isFile()) {
          const size = Number(st.size); fileCount++; totalBytes += size;
          if (totalBytes > scratchMaxBytes || fileCount > scratchMaxFiles || entries.length >= scratchMaxFiles) { overLimit = true; return; }
          entries.push(`F:${rel}:${st.size}:${st.mtimeNs}:${st.mode & 0o777n}`);
        }
      }
    }
    await walk(scratchRoot);
    return { empty: entries.length === 0 && !overLimit, signature: createHash("sha256").update(entries.join("\n")).digest("hex"), totalBytes, fileCount, overLimit };
  }

  async function exec({ command, cwd, timeoutMs = 60000, operationId, timing = false, commitMessage, _startupMs } = {}) {
    const helperStart = performance.now();
    if (typeof command !== "string" || !command.trim() || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) fail("invalid_request");
    if (operationId !== undefined && (typeof operationId !== "string" || !operationId || operationId.length > 240)) fail("invalid_request");
    if (commitMessage !== undefined && (typeof commitMessage !== "string" || !commitMessage.trim())) fail("invalid_request");
    await ensureSandboxDirs();
    const dir = await resolveInsideAny(sandboxRoots, cwd ?? scratchRoot, scratchRoot);
    if (!(await fs.stat(dir)).isDirectory()) fail("not_a_directory");
    const cmdStart = performance.now();
    const res = await runProcess({ command, cwd: dir, processEnv: commandEnv, timeoutMs, shellMode: true, trackOom: true, operationId });
    const commandMs = roundMs(performance.now() - cmdStart);
    const startupMs = finiteMs(_startupMs);
    const buildTiming = (helperMs, includeResources = false) => {
      if (timing !== true) return {};
      const resources = includeResources ? sampleResources() : undefined;
      return { timing: { helperMs, commandMs, ...(startupMs !== undefined ? { startupMs } : {}), ...(resources ? { resources } : {}) } };
    };
    if (res.timedOut || res.aborted || res.code === null) return { ...res, ...buildTiming(roundMs(performance.now() - helperStart), true) };
    if (operationId !== undefined && await fileExists(execPaths(operationId).abortPath)) {
      return { ...res, code: null, aborted: true, ...buildTiming(roundMs(performance.now() - helperStart), true) };
    }
    let outFiles, outError;
    try { const s = await scanOut(); if (s.length) outFiles = s; } catch (e) { outError = e?.message || "output_limit"; }
    const scratch = isLayerfs ? undefined : await scratchFingerprint();
    const execHelperMs = roundMs(performance.now() - helperStart);
    const willCommitInline = Boolean(isLayerfs && !defaultReadOnly && commitMessage !== undefined);
    const baseResult = {
      ...res,
      ...(outFiles ? { outFiles } : {}),
      ...(outError ? { outError } : {}),
      ...(scratch ? { scratch } : {}),
      ...buildTiming(execHelperMs, !willCommitInline),
    };
    if (!willCommitInline) return baseResult;
    const commitOutcome = await runLayerfsCommitCore({ message: commitMessage, timing, mountName: defaultMountName });
    const inlineCommit = commitOutcome.ok
      ? commitOutcome.result
      : {
          status: commitOutcome.status,
          committed: false,
          commit: null,
          error: commitOutcome.error,
          ...(commitOutcome.issues ? { issues: commitOutcome.issues } : {}),
          ...(commitOutcome.timing ? { timing: commitOutcome.timing } : {}),
        };
    return { ...baseResult, layerfsCommit: inlineCommit };
  }

  async function abortExec({ operationId, graceMs = 250, killWaitMs = 500 } = {}) {
    if (typeof operationId !== "string" || !operationId || operationId.length > 240) fail("invalid_request");
    const grace = Number.isFinite(graceMs) ? Math.max(0, Math.min(5_000, Math.trunc(graceMs))) : 250;
    const killWait = Number.isFinite(killWaitMs) ? Math.max(20, Math.min(5_000, Math.trunc(killWaitMs))) : 500;
    await ensureExecRegistry();
    const paths = execPaths(operationId);
    await fs.writeFile(paths.abortPath, JSON.stringify({ operationId, abortedAt: Date.now() }), { mode: 0o644 });
    let rawMeta = await fs.readFile(paths.metaPath, "utf8").catch(() => null);
    if (rawMeta === null) {
      await new Promise(r => setTimeout(r, 25));
      rawMeta = await fs.readFile(paths.metaPath, "utf8").catch(() => null);
    }
    if (rawMeta === null) return { status: "not_started", confirmed: true };
    let meta;
    try { meta = JSON.parse(rawMeta); } catch { meta = null; }
    const pid = meta?.pid;
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) {
      await fs.unlink(paths.metaPath).catch(() => {});
      return { status: "not_found", confirmed: false };
    }
    if (!await isProcessGroupAlive(pid, meta)) return { status: "exited", confirmed: true };
    const target = process.platform === "win32" ? pid : -pid;
    const signalTarget = sig => {
      try { process.kill(target, sig); return true; }
      catch (e) { if (e.code === "ESRCH") return "esrch"; return false; }
    };
    const waitDead = async budgetMs => {
      const deadline = Date.now() + budgetMs;
      while (true) {
        if (!await isProcessGroupAlive(pid, meta)) return true;
        const left = deadline - Date.now();
        if (left <= 0) return false;
        await new Promise(r => setTimeout(r, Math.min(20, left)));
      }
    };
    const term = signalTarget("SIGTERM");
    if (term === "esrch") return { status: "exited", confirmed: true };
    if (!term) return { status: "still_running", confirmed: false };
    if (await waitDead(grace)) return { status: "killed", confirmed: true };
    const kill = signalTarget("SIGKILL");
    if (kill === "esrch" || !await isProcessGroupAlive(pid, meta)) return { status: "killed", confirmed: true };
    if (!kill) return { status: "still_running", confirmed: false };
    if (await waitDead(killWait)) return { status: "killed", confirmed: true };
    return { status: "still_running", confirmed: false };
  }

  async function materializeSkill({ files, revision, installNpmDeps = false, depsHash = "" }) {
    if (!files || typeof files !== "object" || typeof revision !== "string" || !revision) fail("invalid_request");
    if (installNpmDeps && await fs.readFile(path.join(skillDepsRoot, ".cs-deps-revision"), "utf8").catch(() => "") !== depsHash) {
      if (typeof files["package.json"] !== "string" || typeof files["package-lock.json"] !== "string") fail("invalid_request");
      const depsParent = path.dirname(skillDepsRoot);
      await fs.mkdir(depsParent, { recursive: true });
      const stage = await fs.mkdtemp(path.join(depsParent, ".cs-deps-stage-")), npmCache = await fs.mkdtemp(path.join(os.tmpdir(), "cs-npm-cache-"));
      try {
        await fs.writeFile(path.join(stage, "package.json"), files["package.json"]);
        await fs.writeFile(path.join(stage, "package-lock.json"), files["package-lock.json"]);
        await fs.chmod(stage, 0o755); await setTreeOwner(stage, own);
        await fs.chmod(npmCache, 0o755); await setTreeOwner(npmCache, own);
        const res = await runProcess({ command: "npm", args: ["ci", "--no-audit", "--no-fund", "--ignore-scripts", "--omit=dev", "--maxsockets=4"], cwd: stage, processEnv: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: npmCache, npm_config_cache: npmCache, ...env }, timeoutMs: 90_000 });
        if (res.timedOut || res.code !== 0) fail("skill_deps_install_failed");
        await fs.writeFile(path.join(stage, ".cs-deps-revision"), depsHash, { mode: 0o444 });
        await replaceTree(stage, skillDepsRoot);
      } catch (e) { await removeTree(stage).catch(() => {}); throw e; } finally { await removeTree(npmCache).catch(() => {}); }
    }
    const curRev = await fs.readFile(path.join(skillCodeRoot, ".cs-skill-revision"), "utf8").catch(() => "");
    const hasLinked = !installNpmDeps || Object.keys(files).some(k => k === "node_modules" || k.startsWith("node_modules/")) || await fs.lstat(path.join(skillCodeRoot, "node_modules")).then(() => true, () => false);
    if (curRev !== revision || !hasLinked) {
      const codeParent = path.dirname(skillCodeRoot);
      await fs.mkdir(codeParent, { recursive: true });
      const stage = await fs.mkdtemp(path.join(codeParent, ".cs-skill-stage-"));
      try {
        for (const [rawPath, text] of Object.entries(files)) {
          const rel = relativePath(rawPath);
          if (typeof text !== "string") fail("invalid_request");
          const target = path.join(stage, rel);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, text, { mode: rel.endsWith(".sh") || text.startsWith("#!") ? 0o555 : 0o444 });
        }
        if (installNpmDeps && !Object.keys(files).some(k => k === "node_modules" || k.startsWith("node_modules/"))) await fs.symlink(path.join(skillDepsRoot, "node_modules"), path.join(stage, "node_modules"));
        await fs.writeFile(path.join(stage, ".cs-skill-revision"), revision, { mode: 0o444 });
        await replaceTree(stage, skillCodeRoot);
      } catch (e) { await removeTree(stage).catch(() => {}); throw e; }
    }
    return { ready: true };
  }

  async function execSkillBash({ command, timeoutMs = 60000 }) {
    if (typeof command !== "string" || !command.trim() || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) fail("invalid_request");
    for (const dir of [stateRoot, path.join(stateRoot, "home"), path.join(stateRoot, ".config"), path.join(stateRoot, ".local"), path.join(stateRoot, ".local", "share")]) { await fs.mkdir(dir, { recursive: true }); await own(dir); }
    await resetOwnedDir(skillOutRoot); await resetOwnedDir(cacheRoot);
    const depsModules = path.join(skillDepsRoot, "node_modules"), hasDeps = await fs.stat(depsModules).then(s => s.isDirectory()).catch(() => false);
    const skillEnv = { ...baseEnv, HOME: path.join(stateRoot, "home"), XDG_CONFIG_HOME: path.join(stateRoot, ".config"), XDG_DATA_HOME: path.join(stateRoot, ".local", "share"), XDG_CACHE_HOME: cacheRoot, SKILL_STATE_DIR: stateRoot, SKILL_OUT_DIR: skillOutRoot, SKILL_DIR: skillCodeRoot, PYTHONNOUSERSITE: "1", ...(hasDeps ? { NODE_PATH: depsModules } : {}) };
    const res = await runProcess({ command, cwd: skillCodeRoot, processEnv: skillEnv, timeoutMs, shellMode: true, trackOom: true });
    return { ...res, outputs: !res.timedOut && res.code !== null ? await scanSkillOut() : [] };
  }

  async function readSkillDir({ path: dirPath }) {
    if (typeof dirPath !== "string" || !dirPath.trim()) fail("invalid_request");
    if (!await fs.stat(scratchRoot).then(s => s.isDirectory(), () => false)) await fs.mkdir(scratchRoot, { recursive: true });
    const dir = await resolveInside(scratchRoot, dirPath), dirStat = await fs.lstat(dir).catch(() => null);
    if (!dirStat) fail("not_found");
    if (!dirStat.isDirectory()) fail("not_a_directory");
    const rawEntries = [];
    async function walk(current, prefix = "") {
      for (const item of (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (CACHE_DIR_NAMES.has(item.name)) continue;
        const rel = prefix + item.name, full = path.join(current, item.name), st = await fs.lstat(full);
        if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail("path_denied");
        relativePath(rel);
        if (st.isDirectory()) { if (!await isBareGitDir(full)) await walk(full, rel + "/"); continue; }
        if (rawEntries.length >= SKILL_PKG_MAX_FILES) fail("skill_too_many_files");
        rawEntries.push({ path: rel, full, bytes: Number(st.size) });
      }
    }
    await walk(dir);
    if (!rawEntries.some(e => e.path === "SKILL.md")) fail("skill_markdown_missing");
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }), files = [];
    let attachmentBytes = 0;
    for (const entry of rawEntries) {
      if (entry.path === "SKILL.md") { if (entry.bytes > SKILL_PKG_MAX_MARKDOWN_BYTES) fail("skill_too_large"); }
      else { if (entry.bytes > SKILL_PKG_MAX_FILE_BYTES) fail("file_too_large"); attachmentBytes += entry.bytes; if (attachmentBytes > SKILL_PKG_MAX_FILES_BYTES) fail("files_too_large"); }
      const data = await fs.readFile(entry.full);
      let text;
      try { text = decoder.decode(data); } catch { fail("skill_binary_file"); }
      if (text.includes("\0")) fail("skill_binary_file");
      files.push({ path: entry.path, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"), text });
    }
    return { files, packageHash: createHash("sha256").update(JSON.stringify(files.map(f => [f.path, f.sha256]))).digest("hex") };
  }

  const setupExecFailure = info => Object.assign(new Error("workspace_setup_failed"), { setupFailureInfo: info });

  const LAYERFS_JSON_OUTPUT_CAP = 2 * 1024 * 1024;
  async function runLayerfs(args, { stdinText, timeoutMs = 50_000, allowFail = false, failCode = "persistence_failed", trackOom = false, allowTimeout = false, extraEnv, requireJson = false } = {}) {
    await fs.mkdir(layerfsRoot, { recursive: true });
    if (user) { await fs.chmod(layerfsRoot, 0o700); await own(layerfsRoot); }
    const lfsEnv = {
      PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/sandbox", USER: "sandbox", LAYERFS_ROOT: layerfsRoot, ...launch.identity,
      ...(typeof extraEnv?.LAYERFS_TRACE === "string" ? { LAYERFS_TRACE: extraEnv.LAYERFS_TRACE, LAYERFS_TRACE_STEP: extraEnv.LAYERFS_TRACE_STEP ?? "1" } : {}),
    };
    const res = await runProcess({
      command: layerfsBin, args, cwd: layerfsRoot, processEnv: lfsEnv, timeoutMs, stdinText,
      killGroupOnExit: false, trackOom, trackOomOnTimeout: allowTimeout && trackOom, includeSignal: true,
      maxStdoutBytes: requireJson ? LAYERFS_JSON_OUTPUT_CAP : 512 * 1024,
      maxStderrBytes: 512 * 1024,
    });
    if (res.timedOut) {
      if (allowTimeout) {
        return {
          ok: false, timedOut: true, exitCode: res.code ?? null, signal: res.signal ?? null,
          oomKilled: Boolean(res.oomKilled), data: null, stdout: res.stdout, stderr: res.stderr,
          spawnErrorCode: res.spawnErrorCode ?? null, errorClass: "timeout",
        };
      }
      if (failCode === "workspace_setup_failed") throw setupExecFailure({ errorClass: "timeout" });
      fail("sandbox_unavailable");
    }
    const parsedStdout = res.truncated ? null : parseJsonRecord(res.stdout);
    const stdoutBlank = res.stdout.trim() === "";
    if (res.code === 0 && (parsedStdout !== null || (!requireJson && !res.truncated && stdoutBlank))) {
      return { ok: true, data: parsedStdout ?? {}, stdout: res.stdout, stderr: res.stderr, spawnErrorCode: null, oomKilled: Boolean(res.oomKilled) };
    }
    const failureInfo = classifyLayerfsFailure(res);
    if (res.code === 0 && requireJson && parsedStdout === null) {
      failureInfo.errorClass = "invalid_json";
    }
    if (!allowFail) {
      if (failCode === "workspace_setup_failed") throw setupExecFailure(failureInfo);
      fail(failCode, cliFailureIssues(failureInfo, args.slice(0, 2).join(" ")));
    }
    return {
      ok: false, data: parsedStdout ?? {}, stdout: res.stdout, stderr: res.stderr,
      spawnErrorCode: res.spawnErrorCode ?? null, oomKilled: Boolean(res.oomKilled), ...failureInfo,
    };
  }

  const isAllowedMountPath = dir => typeof dir === "string" && (dir === workspaceMountRoot || isLayerfsRootPath(dir));
  async function probeWorkspaceMounted(mountRoot = workspaceMountRoot) {
    if (isMountedOverride) {
      try {
        return { known: true, mounted: Boolean(await isMountedOverride(mountRoot)) };
      } catch (error) {
        return { known: false, mounted: true, error };
      }
    }
    try {
      const mounts = await fs.readFile("/proc/mounts", "utf8");
      const mounted = mounts.split("\n").some(line => line.split(" ")[1] === mountRoot && line.split(" ")[2]?.startsWith("fuse"));
      return { known: true, mounted };
    } catch (error) {
      return { known: false, mounted: true, error };
    }
  }
  async function isWorkspaceMounted(mountRoot = workspaceMountRoot) {
    const probe = await probeWorkspaceMounted(mountRoot);
    if (!probe.known) {
      throw Object.assign(new Error("proc_mounts_unreadable"), {
        code: probe.error?.code ?? "EIO",
        setupErrorClass: "fs_io",
      });
    }
    return probe.mounted;
  }

  async function ensureEmptyMountDir(dir, allowCleanSubmount = false, preverifiedUnmounted = false) {
    if (!preverifiedUnmounted || dir.startsWith("/workspaces/m/")) {
      const mounted = await isWorkspaceMounted(dir);
      if (mounted) {
        fail("workspace_conflict", {
          errorClass: "cli_busy",
          stillMounted: true,
          detail: `refusing mount dir preparation while FUSE mount active at ${dir}`,
        });
      }
    }
    if (allowCleanSubmount && dir.startsWith("/workspaces/m/")) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o755);
    await own(dir);
  }

  async function runWithOptionalDetail(args, options = {}) {
    const deadline = Date.now() + (options.timeoutMs ?? layerfsTimeoutMs);
    const first = await runLayerfs([...args, "--detail", "--json"], options);
    if (!first.ok && first.exitCode === 2 && !first.spawnErrorCode && !first.timedOut && /--detail|unknown option|unexpected argument/i.test(first.stderr ?? "")) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...first, errorClass: "timeout", timedOut: true };
      return runLayerfs([...args, "--json"], { ...options, timeoutMs: remaining });
    }
    return first;
  }

  async function resolveForkBaselineNodeId({ project, forkFrom, baselineCommit, deadline }) {
    const budget = () => {
      const rem = deadline - Date.now();
      if (rem <= 0) throw setupExecFailure({ errorClass: "timeout" });
      return Math.min(20_000, rem);
    };
    const resolveUniqueCommit = async (ref) => {
      const lower = ref.toLowerCase();
      if (lower.length === 66) return { fullId: lower, errorRes: null };
      const cRes = await runWithOptionalDetail(["commit", "get", `ws/${project}`, ref], { allowFail: true, requireJson: true, timeoutMs: budget() });
      if (!cRes.ok) return { fullId: null, errorRes: cRes };
      const matched = typeof cRes.data?.commit === "string" ? cRes.data.commit.toLowerCase() : "";
      if (/^(12|32)[0-9a-f]{64}$/.test(matched) && matched.startsWith(lower)) {
        return { fullId: matched, errorRes: null };
      }
      return {
        fullId: null,
        errorRes: {
          errorClass: "invalid_json",
          detail: `commit get did not resolve unique 66-hex node id for prefix ${lower}`,
        },
      };
    };
    if (baselineCommit) {
      return resolveUniqueCommit(baselineCommit);
    }
    if (isCommitRef(forkFrom)) {
      return resolveUniqueCommit(forkFrom);
    }
    const bRes = await runWithOptionalDetail(["branch", "get", `ws/${project}`, forkFrom], { allowFail: true, requireJson: true, timeoutMs: budget() });
    if (!bRes.ok) return { fullId: null, errorRes: bRes };
    const commit = typeof bRes.data?.commit === "string" && bRes.data.commit ? bRes.data.commit.toLowerCase() : null;
    const base = typeof bRes.data?.base === "string" && bRes.data.base
      ? bRes.data.base.toLowerCase()
      : (typeof bRes.data?.base_layer === "string" && bRes.data.base_layer ? bRes.data.base_layer.toLowerCase() : null);
    const resolved = commit ?? base;
    if (!resolved || resolved.length !== 66) {
      return {
        fullId: null,
        errorRes: { errorClass: "invalid_json", detail: `branch ${forkFrom} missing full commit/base node id` },
      };
    }
    return { fullId: resolved, errorRes: null };
  }

  function isBranchExistsConflict(res) {
    return res?.cliCode === "Exists"
      || res?.cliDetailCode === "NameTaken"
      || res?.cliDetailCode === "BranchExists"
      || res?.cliDetailCode === "Exists"
      || (res?.errorClass === "cli_conflict" && res?.cliCode === "Conflict" && res?.cliDetailCode === "AlreadyExists");
  }

  async function runBranchSubStep(subStep, run) {
    if (!subStep) return run();
    try {
      return await run();
    } catch (error) {
      const info = error?.message === "sandbox_unavailable" ? { errorClass: "timeout" } : classifySetupError(error);
      throw setupExecFailure({ ...info, subStep });
    }
  }

  async function verifyExistingForkedBranch({ project, branch, forkFrom, baselineCommit, expectedBranchId, deadline, failCode = "workspace_conflict", asSetup = false }) {
    const budget = () => {
      const rem = deadline - Date.now();
      if (rem <= 0) {
        if (asSetup) throw setupExecFailure({ errorClass: "timeout" });
        fail("persistence_failed", { command: "branch get", errorClass: "timeout" });
      }
      return Math.min(20_000, rem);
    };
    const got = await runBranchSubStep(asSetup && "branch_get", () =>
      runWithOptionalDetail(["branch", "get", `ws/${project}`, branch], { allowFail: true, requireJson: true, timeoutMs: budget() }));
    if (!got.ok) {
      if (asSetup) throw setupExecFailure({ ...got, subStep: "branch_get" });
      fail(got.errorClass === "cli_not_found" ? "workspace_conflict" : "persistence_failed", cliFailureIssues(got, "branch get"));
    }
    const gotCommit = typeof got.data?.commit === "string" && got.data.commit ? got.data.commit.toLowerCase() : null;
    const gotBase = typeof got.data?.base === "string" && got.data.base
      ? got.data.base.toLowerCase()
      : (typeof got.data?.base_layer === "string" && got.data.base_layer ? got.data.base_layer.toLowerCase() : null);
    const gotBranchId = typeof got.data?.id === "string" && got.data.id
      ? got.data.id.toLowerCase()
      : (typeof got.data?.branch_id === "string" && got.data.branch_id ? got.data.branch_id.toLowerCase() : null);
    const gotForkedFrom = typeof got.data?.forked_from === "string" && got.data.forked_from
      ? got.data.forked_from.toLowerCase()
      : null;
    if (got.data?.branch !== branch || !gotBranchId || !/^11[0-9a-f]{32}$/.test(gotBranchId)) {
      if (asSetup) throw setupExecFailure({ subStep: "branch_get", errorClass: "invalid_json", detail: `branch ${branch} inspect missing valid 11-prefixed branch id` });
      fail(failCode, { command: "branch get", errorClass: "invalid_json", detail: `branch ${branch} inspect missing valid 11-prefixed branch id` });
    }
    const forkMismatch = reason => {
      if (asSetup) {
        throw setupExecFailure({ subStep: "branch_get", errorClass: "cli_conflict", cliCode: "Conflict", detail: reason });
      }
      fail(failCode, {
        command: "branch fork",
        errorClass: "cli_conflict",
        conflict: { kind: "fork_mismatch", target: branch, reason },
      });
    };
    if (expectedBranchId && gotBranchId !== expectedBranchId.toLowerCase()) {
      forkMismatch(`branch_id:${gotBranchId}!=${expectedBranchId.toLowerCase()}`);
    }
    if (!gotForkedFrom) forkMismatch("missing forked_from");
    const baselineSubStep = baselineCommit || isCommitRef(forkFrom) ? "commit_get" : "branch_baseline_get";
    const expected = await runBranchSubStep(asSetup && baselineSubStep, () =>
      resolveForkBaselineNodeId({ project, forkFrom, baselineCommit, deadline }));
    if (expected.errorRes) {
      if (asSetup) throw setupExecFailure({ ...expected.errorRes, subStep: baselineSubStep });
      fail(expected.errorRes.errorClass === "cli_not_found" ? "not_found" : "persistence_failed", cliFailureIssues(expected.errorRes, "commit get"));
    }
    if (!expected.fullId || gotForkedFrom !== expected.fullId) {
      forkMismatch(`forked_from:${gotForkedFrom}!=${expected.fullId ?? "unknown"}`);
    }
    return {
      branch: typeof got.data?.branch === "string" ? got.data.branch : branch,
      branchId: gotBranchId,
      commit: gotCommit,
      base: gotBase,
      forkedFrom: gotForkedFrom,
      outcome: "exists",
    };
  }

  function evaluateWorkspaceStatusRecord(rawWsData) {
    const state = typeof rawWsData?.state === "string" && rawWsData.state ? rawWsData.state : null;
    const activity = typeof rawWsData?.activity === "string" && rawWsData.activity ? rawWsData.activity : null;
    const reason = typeof rawWsData?.reason === "string" && rawWsData.reason ? rawWsData.reason : null;
    const rawOp = rawWsData?.op;
    const op = rawOp == null ? null : {
      name: typeof rawOp.name === "string" ? rawOp.name : "unknown",
      phase: typeof rawOp.phase === "string" ? rawOp.phase : "unknown",
      started_at: typeof rawOp.started_at === "string" ? rawOp.started_at : null,
    };
    const drain = typeof rawWsData?.drain === "string" && rawWsData.drain
      ? rawWsData.drain
      : (rawWsData?.drain ? "active" : null);
    const pendingMerge = Boolean(rawWsData?.pending_merge);
    const writeback = typeof rawWsData?.writeback === "boolean" ? rawWsData.writeback : undefined;
    const partial = rawWsData?.partial === true;
    const branchMoved = Boolean(rawWsData?.branch_moved);
    const hasValidChanges = Array.isArray(rawWsData?.changes);
    const unhealthy = Boolean(
      state !== "ready"
      || activity !== "idle"
      || !hasValidChanges
      || branchMoved
      || reason
      || op
      || drain
      || pendingMerge
      || partial,
    );
    return { state, activity, reason, op, drain, pendingMerge, writeback, partial, branchMoved, hasValidChanges, unhealthy };
  }

  function matchesStoreConnection(data, parsedStore, storeKey) {
    if (data?.store !== "ws" || typeof data.url !== "string") return false;
    try {
      const url = new URL(data.url);
      return (url.protocol === parsedStore.protocol || url.protocol === "cloudflare+" + parsedStore.protocol)
        && url.host === parsedStore.host
        && url.pathname === `${parsedStore.pathname.replace(/\/+$/, "")}/stores/${encodeURIComponent(storeKey)}`;
    } catch { return false; }
  }

  function storeConnectUrl(parsedStore, storeKey, r2Endpoint, r2Bucket, r2Prefix) {
    const cfScheme = parsedStore.protocol === "http:" ? "cloudflare+http:" : "cloudflare+https:";
    const basePath = parsedStore.pathname.replace(/\/+$/, "");
    return `${cfScheme}//${parsedStore.host}${basePath}/stores/${encodeURIComponent(storeKey)}?r2=${encodeURIComponent(r2Endpoint)}&bucket=${encodeURIComponent(r2Bucket)}&prefix=${encodeURIComponent(r2Prefix)}`;
  }

  async function layerfsRefreshStoreCredentials({ storeBaseUrl, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey } = {}) {
    if (!storeBaseUrl || !storeKey || !r2Endpoint || !r2Bucket || !r2Prefix || !storeToken || !r2AccessKey || !r2SecretKey) fail("invalid_request");
    try {
      const url = storeConnectUrl(new URL(storeBaseUrl), storeKey, r2Endpoint, r2Bucket, r2Prefix);
      const home = await runLayerfs(["home", "init", "--json"], { allowFail: true, timeoutMs: 5_000 });
      if (!home.ok && home.cliCode !== "Exists") fail("persistence_failed");
      const connected = await runLayerfs(["store", "connect", "ws", url, "--user", r2AccessKey, "--password-stdin", "--json"], {
        stdinText: `${storeToken}\n${r2SecretKey}\n`, requireJson: true, timeoutMs: 20_000,
      });
      if (connected.data.ok !== true) fail("persistence_failed");
      if (connected.data.outcome !== "updated") {
        await runLayerfs(["store", "attach", "ws", "--machine", "linux-host", "--json"], { timeoutMs: 10_000 });
      }
      return { refreshed: true };
    } catch {
      fail("persistence_failed");
    }
  }

  async function mountWorkspace({ parsedStore, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey, project, branch, forkFrom = "main", baselineCommit, expectedBranchId, skipFork = false, mountName = defaultMountName, mountPath = workspaceMountRoot, existingOnly = false, invalidMountBranch, timeoutMs = Math.min(layerfsTimeoutMs, 50_000) }, run) {
    const mountStartedAt = Date.now(), mountDeadline = mountStartedAt + timeoutMs, steps = [];
    let lastCompletedStep = "none";
    const stepTimeout = () => {
      const remaining = mountDeadline - Date.now();
      if (remaining <= 0) throw setupExecFailure({ errorClass: "timeout" });
      return remaining;
    };
    const runStep = async (step, fn) => {
      const startedAt = Date.now();
      try {
        const outcome = await fn();
        const status = outcome === "skipped" ? "skipped" : "ok";
        steps.push({ step, status, ms: Math.max(0, Date.now() - startedAt) });
        if (status === "ok") lastCompletedStep = step;
      } catch (err) {
        steps.push({ step, status: "failed", ms: Math.max(0, Date.now() - startedAt) });
        const info = classifySetupError(err);
        fail("workspace_setup_failed", {
          failedStep: step,
          ...(info.subStep ? { subStep: info.subStep } : {}),
          lastCompletedStep,
          errorClass: info.errorClass ?? "unknown",
          ...(info.cliCode ? { cliCode: info.cliCode } : {}),
          ...(info.cliDetailCode ? { cliDetailCode: info.cliDetailCode } : {}),
          ...(info.cliPhase ? { cliPhase: info.cliPhase } : {}),
          ...(info.connectionStep ? { connectionStep: info.connectionStep } : {}),
          ...(info.exitCode !== undefined ? { exitCode: info.exitCode } : {}),
          ...(info.signal ? { signal: info.signal } : {}),
          ms: Math.max(0, Date.now() - mountStartedAt),
          steps,
        });
      }
    };
    const runDetail = async (step, args, { allowFail = false, ...rest } = {}) => {
      let res = await run(step, [...args, "--detail", "--json"], { ...rest, allowFail: true, failCode: "workspace_setup_failed" });
      if (!res.ok && res.exitCode === 2 && !res.spawnErrorCode && !res.timedOut && /--detail|unknown option|unexpected argument/i.test(res.stderr ?? "")) {
        res = await run(step, [...args, "--json"], { ...rest, allowFail: true, failCode: "workspace_setup_failed" });
      }
      if (!res.ok && !allowFail) throw setupExecFailure(res);
      return res;
    };
    await runStep("prepare", async () => {
      if (isRoot && fuseDevicePath && await fs.stat(fuseDevicePath).catch(() => null)) {
        await fs.chmod(fuseDevicePath, 0o666);
      }
      await ensureEmptyMountDir(mountPath, mountPath !== workspaceMountRoot || mountPath.startsWith("/workspaces/m/"), true);
      await fs.mkdir(layerfsRoot, { recursive: true });
      if (user) { await fs.chmod(layerfsRoot, 0o700); await own(layerfsRoot); }
    });
    await runStep("home", async () => {
      const homeRes = await run("home", ["home", "init", "--json"], { allowFail: true, failCode: "workspace_setup_failed", timeoutMs: stepTimeout() });
      if (homeRes.spawnErrorCode) throw setupExecFailure(homeRes);
      return homeRes.ok ? "ok" : "skipped";
    });
    await runStep("machine", async () => {
      const machRes = await run("machine", launch.setup, { allowFail: true, failCode: "workspace_setup_failed", timeoutMs: stepTimeout() });
      if (machRes.ok) return "ok";
      if (machRes.spawnErrorCode) throw setupExecFailure(machRes);
      const detail = `${JSON.stringify(machRes.data)} ${machRes.stderr}`.toLowerCase();
      if (machRes.cliCode === "InUse" || detail.includes("exist")) return "skipped";
      throw setupExecFailure(machRes);
    });
    let connected;
    let alreadyConnected = false;
    await runStep("connect", async () => {
      const connectUrl = storeConnectUrl(parsedStore, storeKey, r2Endpoint, r2Bucket, r2Prefix);
      const connRes = await runDetail("connect", ["store", "connect", "ws", connectUrl, "--user", r2AccessKey, "--password-stdin"], { allowFail: true, stdinText: `${storeToken}\n${r2SecretKey}\n`, timeoutMs: stepTimeout() });
      if (connRes.ok) {
        connected = connRes;
        return "ok";
      }
      if (connRes.spawnErrorCode) throw setupExecFailure(connRes);
      if (connRes.cliCode === "Exists" || connRes.cliDetailCode === "AlreadyExists") {
        const fallback = await runDetail("connect", ["store", "get", "ws"], { allowFail: true, timeoutMs: stepTimeout() });
        if (fallback.spawnErrorCode) throw setupExecFailure(fallback);
        if (fallback.ok && matchesStoreConnection(fallback.data, parsedStore, storeKey)) {
          connected = fallback;
          alreadyConnected = true;
          return "skipped";
        }
      }
      throw setupExecFailure(connRes);
    });
    await runStep("attach", async () => {
      if (alreadyConnected || connected?.data?.outcome === "updated") return "skipped";
      const attachRes = await runDetail("attach", ["store", "attach", "ws", "--machine", "linux-host"], { allowFail: true, timeoutMs: stepTimeout() });
      if (attachRes.ok) return "ok";
      if (attachRes.spawnErrorCode) throw setupExecFailure(attachRes);
      const detail = `${JSON.stringify(attachRes.data)} ${attachRes.stderr}`.toLowerCase();
      if (attachRes.errorClass === "cli_conflict" || detail.includes("already") || detail.includes("attached")) return "skipped";
      throw setupExecFailure(attachRes);
    });
    await runStep("project", async () => {
      const projects = Array.isArray(connected?.data?.projects) ? connected.data.projects : [];
      if (projects.includes(project)) return "skipped";
      const projGet = await runDetail("project", ["project", "get", `ws/${project}`], { allowFail: true, timeoutMs: stepTimeout() });
      if (projGet.spawnErrorCode) throw setupExecFailure(projGet);
      if (projGet.ok) return "skipped";
      if (existingOnly) {
        throw setupExecFailure(projGet.errorClass && projGet.errorClass !== "nonzero_exit"
          ? projGet
          : { ...projGet, errorClass: "cli_not_found" });
      }
      if (projGet.errorClass !== "cli_not_found" && projGet.errorClass !== "nonzero_exit") {
        throw setupExecFailure(projGet);
      }
      const seedDir = path.join(os.tmpdir(), `layerfs-seed-${randomUUID()}`);
      await fs.mkdir(seedDir, { recursive: true });
      await own(seedDir);
      try { await runDetail("project", ["project", "init", `ws/${project}`, seedDir], { timeoutMs: stepTimeout() }); }
      finally { await fs.rm(seedDir, { recursive: true, force: true }).catch(() => {}); }
    });
    await runStep("branch", async () => {
      if (existingOnly || skipFork) return "skipped";
      const forkArgs = ["branch", "fork", `ws/${project}`, branch, forkFrom || "main", ...(baselineCommit ? ["--at", baselineCommit] : [])];
      const forkRes = await runBranchSubStep("branch_fork", () =>
        runDetail("branch", forkArgs, { allowFail: true, timeoutMs: stepTimeout() }));
      if (forkRes.ok) {
        if (expectedBranchId || forkRes.data?.outcome === "existing") {
          await verifyExistingForkedBranch({ project, branch, forkFrom, baselineCommit, expectedBranchId, deadline: mountDeadline, asSetup: true });
        }
        return "ok";
      }
      if (!forkRes.spawnErrorCode && isBranchExistsConflict(forkRes)) {
        await verifyExistingForkedBranch({ project, branch, forkFrom: forkFrom || "main", baselineCommit, expectedBranchId, deadline: mountDeadline, asSetup: true });
        return "ok";
      }
      throw setupExecFailure({ ...forkRes, subStep: "branch_fork" });
    });
    try {
      await runStep("mount", async () => {
        const mountTargetBranch = invalidMountBranch ? INVALID_PROBE_MOUNT_BRANCH : branch;
        await runDetail("mount", ["workspace", "mount", `ws/${project}`, mountTargetBranch, "--host", "--name", mountName, "--path", mountPath], { timeoutMs: stepTimeout() });
      });
      await runStep("verify", async () => {
        const attempts = Math.max(1, Number(layerfsVerifyAttempts) || 1);
        for (let i = 0; i < attempts; i++) {
          if (await isWorkspaceMounted(mountPath)) return "ok";
          if (i + 1 < attempts && layerfsVerifyDelayMs > 0) await new Promise(r => setTimeout(r, layerfsVerifyDelayMs));
        }
        throw Object.assign(new Error("mount_not_present"), { setupErrorClass: "mount_not_present" });
      });
    } catch (mountErr) {
      await run("mount", ["workspace", "status", `host:${mountName}`, "--detail", "--json"], {
        allowFail: true,
        failCode: "workspace_setup_failed",
        timeoutMs: 2_500,
      }).catch(() => {});
      const cleanupRes = await run("mount", ["workspace", "unmount", `host:${mountName}`, "--json"], {
        allowFail: true,
        failCode: "workspace_setup_failed",
        timeoutMs: 4_000,
      }).catch(err => ({ ok: false, errorClass: "cli_other", detail: err?.message ? String(err.message) : "cleanup unmount threw" }));
      const cleanupStillMounted = await isWorkspaceMounted(mountPath).catch(() => true);
      const cleanupValid = cleanupRes?.ok && cleanupRes.data?.ok === true;
      if ((!cleanupValid && cleanupRes?.errorClass !== "cli_not_found") || cleanupStillMounted) {
        if (mountErr && typeof mountErr === "object" && mountErr.issues && typeof mountErr.issues === "object") {
          mountErr.issues.cleanupFailed = true;
          if (cleanupStillMounted) mountErr.issues.stillMounted = true;
          if (cleanupRes?.cliCode) mountErr.issues.cleanupCliCode = cleanupRes.cliCode;
        }
      }
      throw mountErr;
    }
    return { mounted: true, path: mountPath };
  }

  async function verifyMountedWorkspaceIdentity({ parsedStore, storeKey, project, branch, mountName, mountPath }) {
    const [wsRes, storeRes, firstListRes] = await Promise.all([
      runWithOptionalDetail(["workspace", "status", `host:${mountName}`], {
        allowFail: true,
        requireJson: true,
        timeoutMs: 10_000,
      }),
      runWithOptionalDetail(["store", "get", "ws"], {
        allowFail: true,
        requireJson: true,
        timeoutMs: 8_000,
      }),
      runWithOptionalDetail(["workspace", "list", "--sandbox", "host", "--limit", "100"], {
        allowFail: true, requireJson: true, timeoutMs: 10_000,
      }),
    ]);
    if (!wsRes.ok) {
      fail("workspace_conflict", cliFailureIssues(wsRes, "workspace status", { stillMounted: true }));
    }
    const wsData = wsRes.data ?? {};
    const statusInfo = evaluateWorkspaceStatusRecord(wsData);
    if (statusInfo.unhealthy) {
      fail("workspace_conflict", {
        command: "workspace status",
        errorClass: "cli_conflict",
        stillMounted: true,
        detail: `mounted workspace ${mountName} is unhealthy (${statusInfo.branchMoved ? "branch_moved" : (statusInfo.state !== "ready" ? `state=${statusInfo.state}` : (statusInfo.activity !== "idle" ? `activity=${statusInfo.activity}` : (!statusInfo.hasValidChanges ? "missing_changes" : (statusInfo.reason ?? statusInfo.op ?? statusInfo.drain ?? "partial"))))})`,
      });
    }
    if (typeof wsData.branch !== "string" || !wsData.branch) {
      fail("workspace_conflict", {
        command: "workspace status",
        errorClass: "cli_conflict",
        stillMounted: true,
        conflict: { kind: "identity_missing", target: branch, reason: "workspace status missing branch" },
      });
    }
    if (wsData.branch !== branch) {
      fail("workspace_conflict", {
        command: "workspace status",
        errorClass: "cli_conflict",
        stillMounted: true,
        conflict: { kind: "branch_mismatch", target: branch, reason: `mounted:${wsData.branch}` },
      });
    }
    if (!storeRes.ok || !firstListRes.ok) {
      fail("workspace_conflict", cliFailureIssues(!storeRes.ok ? storeRes : firstListRes, !storeRes.ok ? "store get" : "workspace list", { stillMounted: true }));
    }
    const rows = Array.isArray(firstListRes.data?.items) ? [...firstListRes.data.items] : null;
    if (!rows) {
      fail("workspace_conflict", { command: "workspace list", errorClass: "invalid_json", stillMounted: true, detail: "missing workspace list items" });
    }
    let cursor = typeof firstListRes.data?.next_cursor === "string" && firstListRes.data.next_cursor ? firstListRes.data.next_cursor : null;
    for (let page = 1; cursor && page < WORKSPACE_LIST_MAX_PAGES; page += 1) {
      const nextListRes = await runWithOptionalDetail(["workspace", "list", "--sandbox", "host", "--limit", "100", "--cursor", cursor], {
        allowFail: true, requireJson: true, timeoutMs: 10_000,
      });
      if (!nextListRes.ok) {
        fail("workspace_conflict", cliFailureIssues(nextListRes, "workspace list", { stillMounted: true }));
      }
      if (!Array.isArray(nextListRes.data?.items)) {
        fail("workspace_conflict", { command: "workspace list", errorClass: "invalid_json", stillMounted: true, detail: "missing workspace list items" });
      }
      rows.push(...nextListRes.data.items);
      cursor = typeof nextListRes.data?.next_cursor === "string" && nextListRes.data.next_cursor ? nextListRes.data.next_cursor : null;
    }
    if (cursor) {
      fail("workspace_conflict", { command: "workspace list", errorClass: "cli_conflict", stillMounted: true, detail: "workspace list pagination truncated" });
    }
    const matches = rows.filter(r => r?.workspace === `host:${mountName}` || r?.path === mountPath);
    const row = matches[0];
    if (!matchesStoreConnection(storeRes.data, parsedStore, storeKey) || matches.length !== 1
        || row.workspace !== `host:${mountName}` || row.path !== mountPath || row.branch !== branch
        || row.project !== `ws/${project}` || row.sandbox !== "host") {
      fail("workspace_conflict", { command: "workspace list", errorClass: "cli_conflict", stillMounted: true,
        conflict: { kind: "identity_mismatch", target: branch, reason: "workspace or store identity not verified" } });
    }
    return { mounted: true, path: mountPath };
  }

  async function layerfsMount({ storeBaseUrl, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey, project = "workspace", branch = "work", forkFrom = "main", baselineCommit, expectedBranchId, skipFork = false, mountName = defaultMountName, mountPath = workspaceMountRoot, readOnly = defaultReadOnly, existingOnly = false, timing = false, invalidMountBranch = false, timeoutMs = Math.min(layerfsTimeoutMs, 50_000), _startupMs } = {}) {
    if (!storeBaseUrl || !storeKey || !r2Endpoint || !r2Bucket || !r2Prefix || !storeToken || !r2AccessKey || !r2SecretKey) fail("invalid_request");
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || !isCommitOrBranchRef(forkFrom) || !isMountNameValid(mountName) || !isAllowedMountPath(mountPath)) fail("invalid_request");
    if (baselineCommit !== undefined && !isCommitRef(baselineCommit)) fail("invalid_request");
    if (expectedBranchId !== undefined && !/^11[0-9a-f]{32}$/i.test(expectedBranchId)) fail("invalid_request");
    if (branch === "main" && !(readOnly && existingOnly)) fail("invalid_request");
    let parsedStore;
    try { parsedStore = new URL(storeBaseUrl); } catch { fail("invalid_request"); }
    if (await isWorkspaceMounted(mountPath)) {
      return verifyMountedWorkspaceIdentity({ parsedStore, storeKey, project, branch, mountName, mountPath });
    }
    const mount = run => mountWorkspace({ parsedStore, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey, project, branch, forkFrom, baselineCommit, expectedBranchId, skipFork: Boolean(skipFork), mountName, mountPath, existingOnly: Boolean(existingOnly), invalidMountBranch: timing === true && invalidMountBranch === true, timeoutMs }, run);
    if (timing === true) {
      const result = await timedLayerfsMount(mount, runLayerfs, own, probePath);
      const startupMs = finiteMs(_startupMs);
      return startupMs !== undefined ? { ...result, timing: { ...result.timing, startupMs } } : result;
    }
    return mount((_name, ...args) => runLayerfs(...args));
  }

  async function runLayerfsCommitCore({ message = "workspace commit", timing = false, mountName = defaultMountName, readOnly = defaultReadOnly, _startupMs } = {}) {
    if (readOnly) {
      return { ok: true, result: { status: "skipped", committed: false, commit: null } };
    }
    if (!isMountNameValid(mountName)) fail("invalid_request");
    const helperStart = performance.now();
    const msg = String(message || "workspace commit");
    const wantTiming = timing === true;
    const probeFile = wantTiming && layerfsTimingProbe ? await fs.open(probePath, "wx+", 0o600).catch(() => null) : null;
    const tracePath = wantTiming
      ? path.join(os.tmpdir(), `.lfs-trace-${process.pid}-${++traceSeq}-${randomUUID().slice(0, 8)}.jsonl`)
      : null;
    const traceExtraEnv = tracePath ? { LAYERFS_TRACE: tracePath, LAYERFS_TRACE_STEP: "1" } : undefined;
    let rawTrace = "";
    let traceReadMs;
    const consumeTrace = () => {
      if (!tracePath) return;
      const traceStart = performance.now();
      try { rawTrace = readTextBoundedSync(tracePath, 65_536) ?? ""; } catch {}
      try { unlinkSync(tracePath); } catch {}
      traceReadMs = roundMs(performance.now() - traceStart);
    };
    try {
      if (probeFile) await own(probePath).catch(() => {});
      const cliStart = performance.now();
      let res;
      try {
        res = await runLayerfs(["workspace", "commit", `host:${mountName}`, "-m", msg, "--detail", "--json"], { allowFail: true, timeoutMs: layerfsCommitTimeoutMs, trackOom: true, allowTimeout: true, extraEnv: traceExtraEnv });
        if (!res.ok && res.exitCode === 2 && !res.spawnErrorCode && !res.timedOut && /--detail|unknown option|unexpected argument/i.test(res.stderr ?? "")) {
          if (tracePath) { try { unlinkSync(tracePath); } catch {} }
          rawTrace = "";
          res = await runLayerfs(["workspace", "commit", `host:${mountName}`, "-m", msg, "--json"], { allowFail: true, timeoutMs: layerfsCommitTimeoutMs, trackOom: true, allowTimeout: true, extraEnv: traceExtraEnv });
        }
        consumeTrace();
      } catch (error) {
        consumeTrace();
        const cliMs = roundMs(performance.now() - cliStart);
        const startupMs = finiteMs(_startupMs);
        const cliSteps = wantTiming ? parseLayerfsTraceSteps(rawTrace, cliMs) : undefined;
        const resources = wantTiming ? sampleResources(mountName) : undefined;
        const code = error?.message === "sandbox_unavailable" ? "operation_unknown" : "persistence_failed";
        return {
          ok: false,
          status: code === "operation_unknown" ? "unknown" : "failed",
          error: code,
          issues: {
            stage: "commit_cli",
            errorClass: code === "operation_unknown" ? "container_unavailable" : "unknown",
            ms: Math.min(3_600_000, Math.max(0, Math.round(cliMs))),
          },
          ...(wantTiming ? {
            timing: {
              helperMs: roundMs(performance.now() - helperStart),
              cliMs,
              ...(startupMs !== undefined ? { startupMs } : {}),
              ...(cliSteps ? { cliSteps } : {}),
              ...(traceReadMs !== undefined ? { traceReadMs } : {}),
              ...(resources ? { resources } : {}),
            },
          } : {}),
        };
      }
      const cliMs = roundMs(performance.now() - cliStart);
      const classified = classifyLayerfsCommit(res);
      let probeSpans = [];
      if (wantTiming && probeFile) {
        const buf = Buffer.alloc(4096);
        const bytes = await probeFile.read(buf).then(r => r.bytesRead, () => 0);
        probeSpans = parseLayerfsSpans(buf.toString("ascii", 0, bytes));
      }
      const { daemonMs, reportedCliMs, spans } = wantTiming ? extractLayerfsCommitTiming(res.data, probeSpans) : {};
      const effectiveCliMs = reportedCliMs ?? cliMs;
      const startupMs = finiteMs(_startupMs);
      const cliSteps = wantTiming ? parseLayerfsTraceSteps(rawTrace, effectiveCliMs) : undefined;
      const resources = wantTiming ? sampleResources(mountName) : undefined;
      const commitTiming = wantTiming ? {
        timing: {
          helperMs: roundMs(performance.now() - helperStart),
          cliMs: effectiveCliMs,
          ...(startupMs !== undefined ? { startupMs } : {}),
          ...(daemonMs !== undefined ? { daemonMs } : {}),
          ...(spans ? { spans } : {}),
          ...(cliSteps ? { cliSteps } : {}),
          ...(traceReadMs !== undefined ? { traceReadMs } : {}),
          ...(resources ? { resources } : {}),
        },
      } : {};
      if (!classified) {
        const failure = classifyLayerfsCommitFailure(res, { ms: cliMs });
        return {
          ok: false,
          status: failure.code === "operation_unknown" ? "unknown" : "failed",
          error: failure.code,
          issues: failure.issues,
          ...commitTiming,
        };
      }
      return { ok: true, result: { ...classified, ...commitTiming } };
    } finally {
      if (tracePath) {
        try { unlinkSync(tracePath); } catch {}
      }
      if (probeFile) {
        await probeFile.close().catch(() => {});
        await fs.unlink(probePath).catch(() => {});
      }
    }
  }

  async function sandboxStats() {
    const resources = sampleResources();
    if (!isLayerfs) {
      return { ...(resources ? { resources } : {}) };
    }
    const res = await runLayerfs(["sandbox", "get", "host", "--with", "stats", "--json"], { allowFail: true, timeoutMs: 3_000 });
    const stats = res.ok ? parseSandboxDaemonStats(res.data) : undefined;
    return {
      ...(stats ? { stats } : {}),
      ...(resources ? { resources } : {}),
    };
  }

  async function layerfsCommit(options = {}) {
    const outcome = await runLayerfsCommitCore(options);
    if (!outcome.ok) fail(outcome.error, outcome.issues);
    return outcome.result;
  }

  async function layerfsUnmount({ mountName = defaultMountName, mountPath = workspaceMountRoot, discard = defaultReadOnly, timeoutMs = 22_000 } = {}) {
    if (!isMountNameValid(mountName) || !isAllowedMountPath(mountPath)) fail("invalid_request");
    const res = await runWithOptionalDetail(
      ["workspace", "unmount", `host:${mountName}`, ...(discard ? ["--discard"] : [])],
      { allowFail: true, requireJson: true, timeoutMs },
    );
    const probe = await probeWorkspaceMounted(mountPath);
    const stillMounted = probe.known ? probe.mounted : true;
    const okPayload = res.ok && res.data?.ok === true;
    const notFound = !res.ok && (res.errorClass === "cli_not_found" || res.errorClass === "mount_not_present");
    if ((okPayload || notFound) && probe.known && !stillMounted && mountPath.startsWith("/workspaces/m/")) {
      await fs.rm(mountPath, { recursive: true, force: true }).catch(() => {});
    }
    if (!probe.known) {
      return {
        ...(res.cliCode ? { cliCode: res.cliCode } : {}),
        ...(res.cliDetailCode ? { cliDetailCode: res.cliDetailCode } : {}),
        unmounted: false,
        stillMounted: true,
        errorClass: "fs_io",
        detail: "failed to read /proc/mounts after unmount",
      };
    }
    if (okPayload && !stillMounted) {
      return { unmounted: true, stillMounted: false };
    }
    if (notFound && !stillMounted) {
      return { unmounted: true, stillMounted: false, alreadyMissing: true };
    }
    const issues = cliFailureIssues(res, "workspace unmount", { stillMounted });
    const genericFailure = !issues.detail || issues.cliCode === "Failed" || /teardown custody retained/i.test(issues.detail);
    if (genericFailure && !/fusermount/i.test(issues.detail ?? "")) {
      const resolvedDaemonRoot = daemonRoot ?? resolveLayerfsDaemonRoot(layerfsRoot);
      let line;
      for (const dirName of listLayerfsDaemonCandidates(resolvedDaemonRoot, mountName)) {
        const log = path.join(resolvedDaemonRoot, dirName, "daemon.log");
        line = readTextBoundedSync(log, 8192, true)?.split("\n").findLast(row => row.includes("LAYERFS_FUSERMOUNT_UNMOUNT"));
        if (line) break;
      }
      if (line) issues.detail = sanitizeCliDetailText([issues.detail, line].filter(Boolean).join("; "));
    }
    return {
      unmounted: false,
      stillMounted,
      ...(issues.cliCode ? { cliCode: issues.cliCode } : {}),
      ...(issues.cliDetailCode ? { cliDetailCode: issues.cliDetailCode } : {}),
      ...(issues.cliPhase ? { cliPhase: issues.cliPhase } : {}),
      ...(issues.exitCode !== undefined ? { exitCode: issues.exitCode } : {}),
      errorClass: stillMounted && okPayload ? "fuse_error" : (res.ok && !okPayload ? "invalid_json" : issues.errorClass),
      ...(issues.detail ? { detail: issues.detail } : {}),
    };
  }

  async function layerfsBranchStatus({ project = "workspace", branch = "work", mountName = defaultMountName, mountPath = workspaceMountRoot, skipWorkspaceStatus = false } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || !isMountNameValid(mountName) || !isAllowedMountPath(mountPath)) fail("invalid_request");
    const [mounted, wsRes, branchRes] = await Promise.all([
      skipWorkspaceStatus ? Promise.resolve(false) : isWorkspaceMounted(mountPath),
      skipWorkspaceStatus
        ? Promise.resolve({ ok: true, data: {} })
        : runWithOptionalDetail(["workspace", "status", `host:${mountName}`], { allowFail: true, requireJson: true, timeoutMs: 25_000 }),
      runWithOptionalDetail(["branch", "get", `ws/${project}`, branch], { allowFail: true, requireJson: true, timeoutMs: 25_000 }),
    ]);
    if (!skipWorkspaceStatus && !wsRes.ok) {
      const unmountedNotFound = !mounted && (wsRes.errorClass === "cli_not_found" || wsRes.errorClass === "mount_not_present");
      if (!unmountedNotFound) {
        fail(
          wsRes.errorClass === "cli_busy" || wsRes.errorClass === "cli_conflict" ? "workspace_conflict" : "persistence_failed",
          cliFailureIssues(wsRes, "workspace status", { stillMounted: mounted }),
        );
      }
    }
    const rawWsData = wsRes.ok && wsRes.data ? wsRes.data : {};
    if (!skipWorkspaceStatus && wsRes.ok) {
      if (typeof rawWsData.branch !== "string" || !rawWsData.branch) {
        fail("workspace_conflict", {
          command: "workspace status",
          errorClass: "cli_conflict",
          stillMounted: true,
          conflict: { kind: "identity_missing", target: branch, reason: "workspace status missing branch" },
        });
      }
      if (typeof rawWsData.branch === "string" && rawWsData.branch && rawWsData.branch !== branch) {
        fail("workspace_conflict", {
          command: "workspace status",
          errorClass: "cli_conflict",
          stillMounted: mounted,
          conflict: { kind: "branch_mismatch", target: branch, reason: `mounted:${rawWsData.branch}` },
        });
      }
    }
    const wsActive = !skipWorkspaceStatus && wsRes.ok && (mounted || (typeof rawWsData.branch === "string" && rawWsData.branch === branch));
    const wsData = wsActive ? rawWsData : {};
    const statusInfo = wsActive
      ? evaluateWorkspaceStatusRecord(wsData)
      : { state: null, activity: null, reason: null, op: null, drain: null, pendingMerge: false, writeback: undefined, partial: false, unhealthy: false };
    if (!branchRes.ok) {
      fail(
        branchRes.errorClass === "cli_not_found" ? "not_found" : branchRes.errorClass === "cli_invalid_input" ? "invalid_request" : "persistence_failed",
        cliFailureIssues(branchRes, "branch get"),
      );
    }
    const branchData = branchRes.data ?? {};
    const changes = Array.isArray(wsData.changes) ? wsData.changes : [];
    const changesCount = typeof wsData.changes_count === "number" ? wsData.changes_count : changes.length;
    const headCommit = typeof branchData.commit === "string" && branchData.commit
      ? branchData.commit
      : (typeof branchData.head === "string" && branchData.head ? branchData.head : null);
    const baseLayer = typeof branchData.base_layer === "string" && branchData.base_layer
      ? branchData.base_layer
      : (typeof branchData.base === "string" && branchData.base
        ? branchData.base
        : (typeof wsData.base_layer === "string" && wsData.base_layer ? wsData.base_layer : null));
    const branchId = typeof branchData.id === "string" ? branchData.id.toLowerCase() : (typeof branchData.branch_id === "string" ? branchData.branch_id.toLowerCase() : null);
    const forkedFrom = typeof branchData.forked_from === "string" && branchData.forked_from ? branchData.forked_from.toLowerCase() : null;
    const root = typeof branchData.root === "string" && branchData.root ? branchData.root.toLowerCase() : null;
    return {
      project,
      branch,
      headCommit,
      baseLayer,
      branchId,
      forkedFrom,
      root,
      mounted: wsActive && mounted,
      dirty: changesCount > 0 || changes.length > 0 || statusInfo.unhealthy,
      changesCount,
      branchMoved: Boolean(wsData.branch_moved),
      mountName,
      workspaceStatusChecked: !skipWorkspaceStatus,
      ...(statusInfo.state !== null ? { state: statusInfo.state } : {}),
      ...(statusInfo.activity !== null ? { activity: statusInfo.activity } : {}),
      ...(statusInfo.reason !== null ? { reason: statusInfo.reason } : {}),
      ...(statusInfo.op !== null ? { op: statusInfo.op } : {}),
      ...(statusInfo.pendingMerge ? { pendingMerge: true } : {}),
      ...(statusInfo.writeback !== undefined ? { writeback: statusInfo.writeback } : {}),
      ...(statusInfo.drain !== null ? { drain: statusInfo.drain } : {}),
      ...(statusInfo.partial ? { partial: true } : {}),
      ...(statusInfo.unhealthy ? { unhealthy: true } : {}),
    };
  }

  async function verifyProjectPresent(project, timeoutMs = 10_000) {
    return runLayerfs(["project", "get", `ws/${project}`, "--json"], { allowFail: true, requireJson: true, timeoutMs });
  }

  async function layerfsBranchInspect({ project = "workspace", branch } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch)) fail("invalid_request");
    const res = await runWithOptionalDetail(["branch", "get", `ws/${project}`, branch], { allowFail: true, requireJson: true, timeoutMs: 18_000 });
    if (res.ok) {
      const data = res.data ?? {};
      const branchId = typeof data.id === "string" ? data.id.toLowerCase() : (typeof data.branch_id === "string" ? data.branch_id.toLowerCase() : null);
      const headCommit = typeof data.commit === "string" && data.commit ? data.commit.toLowerCase() : null;
      const baseLayer = typeof data.base === "string" && data.base
        ? data.base.toLowerCase()
        : (typeof data.base_layer === "string" && data.base_layer ? data.base_layer.toLowerCase() : null);
      const forkedFrom = typeof data.forked_from === "string" && data.forked_from ? data.forked_from.toLowerCase() : null;
      const root = typeof data.root === "string" && data.root ? data.root.toLowerCase() : null;
      return {
        exists: true,
        project,
        branch: typeof data.branch === "string" ? data.branch : branch,
        branchId,
        headCommit,
        baseLayer,
        forkedFrom,
        root,
      };
    }
    if (res.errorClass === "cli_not_found") {
      if (res.cliDetailCode === "NoSuchProject" || res.cliDetailCode === "NoSuchStore") {
        fail("not_found", cliFailureIssues(res, "branch get"));
      }
      if (res.cliDetailCode === "NoSuchBranch") {
        return { exists: false, project, branch };
      }
      fail("persistence_failed", cliFailureIssues(res, "branch get"));
    }
    fail(res.errorClass === "cli_invalid_input" ? "invalid_request" : "persistence_failed", cliFailureIssues(res, "branch get"));
  }

  async function layerfsCommitInBranch({ project = "workspace", commit, branch } = {}) {
    if (!isHistoryNameValid(project) || !isCommitRef(commit) || !isHistoryNameValid(branch)) fail("invalid_request");
    const reqLower = commit.toLowerCase();
    const res = await runWithOptionalDetail(
      ["commit", "get", `ws/${project}`, commit, "--branch", branch],
      { allowFail: true, requireJson: true, timeoutMs: 20_000 },
    );
    if (res.ok) {
      const data = res.data ?? {};
      const matchedCommit = typeof data.commit === "string" && data.commit ? data.commit.toLowerCase() : null;
      if (!matchedCommit || !/^(12|32)[a-f0-9]{64}$/.test(matchedCommit)) {
        fail("persistence_failed", { command: "commit get", errorClass: "invalid_json", detail: "commit get response missing commit id" });
      }
      const matchesRequested = reqLower.length === 66
        ? matchedCommit === reqLower
        : matchedCommit.startsWith(reqLower);
      if (!matchesRequested) {
        fail("persistence_failed", { command: "commit get", errorClass: "invalid_json", detail: `commit get returned unexpected commit ${matchedCommit}` });
      }
      return {
        project,
        commit,
        branch,
        found: true,
        isAncestor: true,
        matchedCommit,
        branchHeadCommit: null,
      };
    }
    if (res.errorClass === "cli_not_found") {
      if (res.cliDetailCode === "NotInHistory") {
        return {
          project,
          commit,
          branch,
          found: false,
          isAncestor: false,
          cliDetailCode: "NotInHistory",
          branchHeadCommit: null,
        };
      }
      if (
        res.cliDetailCode === "NoSuchCommit"
        || res.cliDetailCode === "NoSuchBranch"
        || res.cliDetailCode === "NoSuchProject"
        || res.cliDetailCode === "NoSuchStore"
      ) {
        fail("not_found", cliFailureIssues(res, "commit get"));
      }
      fail("persistence_failed", cliFailureIssues(res, "commit get"));
    }
    fail(res.errorClass === "cli_invalid_input" ? "invalid_request" : "persistence_failed", cliFailureIssues(res, "commit get"));
  }

  async function layerfsBranchFork({ project = "workspace", branch, forkFrom = "main", baselineCommit, expectedBranchId } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || !isCommitOrBranchRef(forkFrom) || branch === "main") fail("invalid_request");
    if (baselineCommit !== undefined && !isCommitRef(baselineCommit)) fail("invalid_request");
    if (expectedBranchId !== undefined && !/^11[0-9a-f]{32}$/i.test(expectedBranchId)) fail("invalid_request");
    const deadline = Date.now() + 28_000;
    const args = ["branch", "fork", `ws/${project}`, branch, forkFrom, ...(baselineCommit ? ["--at", baselineCommit] : [])];
    const res = await runWithOptionalDetail(args, { allowFail: true, requireJson: true, timeoutMs: 18_000 });
    if (res.ok) {
      if (res.data?.outcome === "existing") {
        return verifyExistingForkedBranch({ project, branch, forkFrom, baselineCommit, expectedBranchId, deadline });
      }
      if (res.data?.branch !== branch || res.data.outcome !== "forked") {
        fail("persistence_failed", { command: "branch fork", errorClass: "invalid_json", detail: "missing branch fork confirmation" });
      }
      if (expectedBranchId) {
        const inspected = await verifyExistingForkedBranch({ project, branch, forkFrom, baselineCommit, expectedBranchId, deadline });
        return { ...inspected, outcome: "forked" };
      }
      return {
        branch,
        commit: typeof res.data?.commit === "string" && res.data.commit ? res.data.commit.toLowerCase() : null,
        base: typeof res.data?.base === "string" && res.data.base ? res.data.base.toLowerCase() : null,
        outcome: "forked",
      };
    }
    if (isBranchExistsConflict(res)) {
      return verifyExistingForkedBranch({ project, branch, forkFrom, baselineCommit, expectedBranchId, deadline, failCode: "workspace_conflict", asSetup: false });
    }
    if (res.errorClass === "cli_not_found") fail("not_found", cliFailureIssues(res, "branch fork"));
    if (res.errorClass === "cli_invalid_input") fail("invalid_request", cliFailureIssues(res, "branch fork"));
    if (res.errorClass === "cli_conflict" || res.errorClass === "cli_busy") fail("workspace_conflict", cliFailureIssues(res, "branch fork"));
    fail("persistence_failed", cliFailureIssues(res, "branch fork"));
  }

  async function layerfsBranchDiff({ project = "workspace", ref, from, path: diffPath, withPatch = false, compact = false, limit = 100, cursor } = {}) {
    if (!isHistoryNameValid(project) || !isCommitOrBranchRef(ref)) fail("invalid_request");
    if (from !== undefined && !isCommitOrBranchRef(from)) fail("invalid_request");
    const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(1000, limit)) : 100;
    const args = [
      "commit", "diff", `ws/${project}`, ref,
      ...(from ? ["--from", from] : []),
      ...(typeof diffPath === "string" && diffPath ? ["--path", diffPath] : []),
      ...(withPatch ? ["--with", "patch"] : []),
      "--limit", String(safeLimit),
      ...(typeof cursor === "string" && cursor ? ["--cursor", cursor] : []),
    ];
    const res = compact
      ? await runLayerfs([...args, "--json"], { allowFail: true, requireJson: true, timeoutMs: 25_000 })
      : await runWithOptionalDetail(args, { allowFail: true, requireJson: true, timeoutMs: 25_000 });
    if (!res.ok) {
      fail(
        res.errorClass === "cli_not_found" ? "not_found" : res.errorClass === "cli_invalid_input" ? "invalid_request" : "persistence_failed",
        cliFailureIssues(res, "commit diff"),
      );
    }
    if (!Array.isArray(res.data?.items) || res.data.items.some(item =>
      !item || typeof item.path !== "string" || !item.path || typeof item.change !== "string" || !item.change
      || ["content", "metadata", "identity"].some(k => k in item && typeof item[k] !== "boolean"))
      || (res.data.next_cursor != null && (typeof res.data.next_cursor !== "string" || !res.data.next_cursor))) {
      fail("persistence_failed", {
        command: "commit diff",
        errorClass: "invalid_json",
        detail: "invalid commit diff items or cursor",
      });
    }
    const items = res.data.items.map(item => {
      const out = { ...item };
      if ("patch" in out) delete out.patch;
      return out;
    });
    return {
      from: typeof res.data?.from === "string" ? res.data.from : null,
      to: typeof res.data?.to === "string" ? res.data.to : null,
      ...(res.data?.from_root !== undefined ? { fromRoot: typeof res.data.from_root === "string" ? res.data.from_root : null } : {}),
      ...(res.data?.to_root !== undefined ? { toRoot: typeof res.data.to_root === "string" ? res.data.to_root : null } : {}),
      items,
      nextCursor: typeof res.data?.next_cursor === "string" ? res.data.next_cursor : null,
    };
  }

  async function layerfsBranchMerge({ project = "workspace", into = "work", from, expected, message } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(into) || !isHistoryNameValid(from) || into === "main" || into.startsWith("sn-")) fail("invalid_request");
    if (expected !== undefined && !isCommitRef(expected)) fail("invalid_request");
    const msg = typeof message === "string" && message.trim() ? message.trim() : `merge ${from} into ${into}`;
    const args = [
      "branch", "merge", `ws/${project}`, into, from,
      ...(expected ? ["--expected", expected] : []),
      "-m", msg,
    ];
    const res = await runWithOptionalDetail(args, { allowFail: true, requireJson: true, timeoutMs: layerfsCommitTimeoutMs });
    if (res.ok) {
      if (res.data?.unchanged !== true && !/^12[0-9a-f]{64}$/i.test(res.data?.commit ?? "")) {
        fail("persistence_failed", { command: "branch merge", errorClass: "invalid_json", detail: "missing merge commit" });
      }
      const outcome = res.data?.unchanged === true
        ? "unchanged"
        : (res.data?.fast_forward === true ? "fast_forward" : "merged");
      const overwritten = Array.isArray(res.data?.overwritten) ? res.data.overwritten : [];
      return {
        status: outcome,
        branch: typeof res.data?.branch === "string" ? res.data.branch : into,
        commit: typeof res.data?.commit === "string" && res.data.commit ? res.data.commit.toLowerCase() : null,
        parent: typeof res.data?.parent === "string" && res.data.parent ? res.data.parent.toLowerCase() : null,
        secondParent: typeof res.data?.second_parent === "string" && res.data.second_parent ? res.data.second_parent.toLowerCase() : null,
        mergeBase: typeof res.data?.merge_base === "string" && res.data.merge_base ? res.data.merge_base.toLowerCase() : null,
        overwritten,
        overwrittenCount: typeof res.data?.overwritten_count === "number" ? res.data.overwritten_count : overwritten.length,
      };
    }
    const parsed = parseJsonRecord(res.stderr) ?? (res.data && Object.keys(res.data).length > 0 ? res.data : null) ?? parseJsonRecord(res.stdout);
    const codeRaw = typeof parsed?.code === "string" ? parsed.code : (typeof parsed?.error === "string" ? parsed.error : "");
    if (normalizeToken(codeRaw) === "conflict") {
      const nestedDetail = parsed?.detail && typeof parsed.detail === "object" ? parsed.detail : null;
      const detail = nestedDetail ? { ...parsed, ...nestedDetail } : (parsed ?? {});
      const conflicts = Array.isArray(detail.conflicts) ? detail.conflicts : [];
      const paths = Array.isArray(detail.paths)
        ? detail.paths.filter(p => typeof p === "string")
        : conflicts.map(c => c?.path).filter(p => typeof p === "string");
      if (conflicts.length > 0 || paths.length > 0 || typeof detail.total === "number") {
        return {
          status: "conflict",
          branch: into,
          mergeBase: typeof detail.mergeBase === "string" ? detail.mergeBase : (typeof detail.merge_base === "string" ? detail.merge_base : null),
          paths,
          total: typeof detail.total === "number" ? detail.total : Math.max(paths.length, conflicts.length),
          conflicts,
          ...(typeof detail.conflictsTruncated === "boolean" ? { truncated: detail.conflictsTruncated } : {}),
        };
      }
      fail("workspace_conflict", cliFailureIssues(res, "branch merge"));
    }
    if (res.errorClass === "cli_not_found") fail("not_found", cliFailureIssues(res, "branch merge"));
    if (res.errorClass === "cli_invalid_input") fail("invalid_request", cliFailureIssues(res, "branch merge"));
    if (res.errorClass === "cli_busy") fail("workspace_conflict", cliFailureIssues(res, "branch merge"));
    fail("persistence_failed", cliFailureIssues(res, "branch merge"));
  }

  async function layerfsBranchPublish({ project = "workspace", branch = "work", expected, at } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || branch === "main") fail("invalid_request");
    if (expected !== undefined && !isCommitRef(expected)) fail("invalid_request");
    if (at !== undefined && !isCommitRef(at)) fail("invalid_request");
    const args = [
      "branch", "publish", `ws/${project}`, branch,
      ...(at ? ["--at", at] : []),
      ...(expected ? ["--expected", expected] : []),
      "--json",
    ];
    const res = await runLayerfs(args, { allowFail: true, requireJson: true, timeoutMs: layerfsCommitTimeoutMs });
    if (!res.ok) {
      fail(
        res.errorClass === "cli_conflict" || res.errorClass === "cli_busy"
          ? "workspace_conflict"
          : res.errorClass === "cli_not_found"
            ? "not_found"
            : res.errorClass === "cli_invalid_input"
              ? "invalid_request"
              : "persistence_failed",
        cliFailureIssues(res, "branch publish"),
      );
    }
    return {
      branch: typeof res.data?.branch === "string" ? res.data.branch : branch,
      commit: typeof res.data?.commit === "string" ? res.data.commit : null,
      previous: typeof res.data?.previous === "string" ? res.data.previous : null,
      outcome: res.data?.outcome === "unchanged" || res.data?.unchanged === true ? "unchanged" : "published",
    };
  }

  async function layerfsBranchRemove({ project = "workspace", branch } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || branch === "main") fail("invalid_request");
    const deadline = Date.now() + 28_000;
    const res = await runWithOptionalDetail(["branch", "remove", `ws/${project}`, branch], { allowFail: true, requireJson: true, timeoutMs: 18_000 });
    if (res.ok) {
      if (res.data?.ok !== true || res.data.outcome !== "removed" || res.data.branch !== branch) {
        fail("persistence_failed", { command: "branch remove", errorClass: "invalid_json", detail: "missing branch retirement confirmation" });
      }
      return { removed: true, branch };
    }
    if (res.errorClass === "cli_not_found") {
      if (res.cliDetailCode !== "NoSuchBranch") fail("not_found", cliFailureIssues(res, "branch remove"));
      const rem = deadline - Date.now();
      if (rem <= 1_000) fail("persistence_failed", { command: "branch remove", errorClass: "timeout" });
      const projRes = await verifyProjectPresent(project, Math.min(9_000, rem));
      if (!projRes.ok && projRes.errorClass === "cli_not_found") {
        fail("not_found", cliFailureIssues(projRes, "project get"));
      }
      if (projRes.ok) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) fail("persistence_failed", { command: "branch remove", errorClass: "timeout" });
        const branchGet = await runWithOptionalDetail(["branch", "get", `ws/${project}`, branch], {
          allowFail: true, requireJson: true, timeoutMs: Math.min(9_000, remaining),
        });
        if (!branchGet.ok && branchGet.errorClass === "cli_not_found" && branchGet.cliDetailCode === "NoSuchBranch") {
          return { removed: true, branch, alreadyMissing: true };
        }
      }
      fail("persistence_failed", cliFailureIssues(res, "branch remove"));
    }
    fail(
      res.errorClass === "cli_busy" || res.errorClass === "cli_conflict"
        ? "workspace_conflict"
        : res.errorClass === "cli_invalid_input"
          ? "invalid_request"
          : "persistence_failed",
      cliFailureIssues(res, "branch remove"),
    );
  }

  async function layerfsRepairMountHolders({ project = "workspace", branch, action = "preview", cursor, limit = 50, operation, force = false, operator = "joule-reclaim", timeoutMs = 25_000 } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch)) fail("invalid_request");
    if (action !== "preview" && action !== "settle" && action !== "release") fail("invalid_request");
    if (operation !== undefined && !/^[0-9a-f]{32}$/i.test(operation)) fail("invalid_request");
    if ((action === "settle" || action === "release") && !operation) fail("invalid_request");
    const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(50, limit)) : 50;
    const args = [
      "store", "repair-mount-holders", `ws/${project}`, branch, action,
      ...(action === "preview" ? ["--limit", String(safeLimit)] : []),
      ...(cursor ? ["--cursor", cursor] : []),
      ...(operation ? ["--op", operation.toLowerCase()] : []),
      ...(action === "settle" && force ? ["--force"] : []),
      ...((action === "settle" || action === "release") && operator ? ["--operator", operator] : []),
    ];
    const res = await runWithOptionalDetail(args, { allowFail: true, requireJson: true, timeoutMs });
    if (!res.ok) {
      fail(
        res.errorClass === "cli_busy" || res.errorClass === "cli_conflict"
          ? "workspace_conflict"
          : res.errorClass === "cli_not_found"
            ? "not_found"
            : res.errorClass === "cli_invalid_input"
              ? "invalid_request"
              : "persistence_failed",
        cliFailureIssues(res, "store repair-mount-holders"),
      );
    }
    if (action !== "preview") {
      const returnedOp = typeof res.data?.operation === "string" ? res.data.operation.toLowerCase() : null;
      const returnedStatus = typeof res.data?.status === "string" ? res.data.status.toLowerCase() : null;
      const expectedStatus = action === "settle" ? "uncertain" : "done";
      if (
        res.data?.action !== action
        || returnedOp !== operation.toLowerCase()
        || returnedStatus !== expectedStatus
      ) {
        fail("persistence_failed", {
          command: "store repair-mount-holders",
          errorClass: "invalid_json",
          detail: `unexpected ${action} reply action=${String(res.data?.action)} op=${String(returnedOp)} status=${String(returnedStatus)}`,
        });
      }
      return {
        action,
        project,
        branch,
        holders: [],
        nextCursor: null,
        applied: true,
        operation: returnedOp,
        status: returnedStatus,
      };
    }
    const rawItems = res.data?.items;
    if (res.data?.action !== "preview" || !Array.isArray(rawItems) || rawItems.length > safeLimit
        || (res.data.next_cursor != null && (typeof res.data.next_cursor !== "string" || !res.data.next_cursor))
        || rawItems.some(item => !item || typeof item !== "object" || Array.isArray(item)
          || !/^[a-f0-9]{32}$/i.test(item.operation ?? item.op ?? "")
          || (item.op != null && item.operation != null && item.op !== item.operation)
          || !item.kind || !item.status || !item.liveness
          || ["uncertain", "safe", "legacy"].some(k => item[k] != null && typeof item[k] !== "boolean")
          || ["kind", "status", "liveness", "operation", "op", "project", "branch", "scope_kind", "scope_id",
              "sandbox", "machine", "workspace", "owner_runtime", "owner_boot", "machine_incarnation", "sandbox_generation"]
            .some(k => item[k] != null && typeof item[k] !== "string"))) {
      fail("persistence_failed", { command: "store repair-mount-holders", errorClass: "invalid_json", detail: "invalid holder preview" });
    }
    const holders = rawItems
      .map(item => ({
        operation: (item.operation ?? item.op).toLowerCase(),
        kind: typeof item.kind === "string" ? item.kind : null,
        scopeKind: typeof item.scope_kind === "string" ? item.scope_kind : null,
        scopeId: typeof item.scope_id === "string" ? item.scope_id.toLowerCase() : null,
        project: typeof item.project === "string" ? item.project : null,
        branch: typeof item.branch === "string" ? item.branch : null,
        workspace: typeof item.workspace === "string" ? item.workspace.toLowerCase() : null,
        sandbox: typeof item.sandbox === "string" ? item.sandbox : null,
        machine: typeof item.machine === "string" ? item.machine : null,
        ownerRuntime: typeof item.owner_runtime === "string" ? item.owner_runtime : null,
        ownerBoot: typeof item.owner_boot === "string" ? item.owner_boot : null,
        liveness: typeof item.liveness === "string" ? item.liveness : null,
        status: typeof item.status === "string" ? item.status : null,
        uncertain: Boolean(item.status === "uncertain" || item.uncertain === true),
        ...(typeof item.safe === "boolean" ? { safe: item.safe } : {}),
        ...(typeof item.legacy === "boolean" ? { legacy: item.legacy } : {}),
        phase: typeof item.phase === "string" ? item.phase : null,
        machineIncarnation: typeof item.machine_incarnation === "string" ? item.machine_incarnation : null,
        sandboxGeneration: typeof item.sandbox_generation === "string" ? item.sandbox_generation : null,
        reason: typeof item.evidence === "string" ? item.evidence : (typeof item.reason === "string" ? item.reason : null),
      }));
    const liveCount = holders.filter(h => h.status === "live" || h.liveness === "live").length;
    const uncertainCount = holders.filter(h => h.uncertain).length;
    const nextCursor = typeof res.data?.next_cursor === "string"
      ? res.data.next_cursor
      : (typeof res.data?.next === "string" ? res.data.next : null);
    return {
      action,
      project,
      branch,
      total: holders.length,
      liveCount,
      uncertainCount,
      holders,
      nextCursor,
    };
  }

  async function layerfsRemount(config = {}) {
    const mountName = isMountNameValid(config.mountName) ? config.mountName : defaultMountName;
    const mountPath = config.mountPath ?? workspaceMountRoot;
    const project = config.project ?? "workspace";
    const branch = config.branch ?? "work";
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || !isMountNameValid(mountName) || !isAllowedMountPath(mountPath)) fail("invalid_request");
    const remountDeadline = Date.now() + 53_000;
    const unmountRes = await layerfsUnmount({ mountName, mountPath, discard: Boolean(config.discard), timeoutMs: 18_000 });
    const stillMounted = unmountRes.stillMounted ?? await isWorkspaceMounted(mountPath);
    if (!unmountRes.unmounted || stillMounted) {
      const conflictOrBusy = stillMounted
        || unmountRes.cliCode === "Busy"
        || unmountRes.cliCode === "InUse"
        || unmountRes.cliCode === "MountsActive"
        || unmountRes.cliCode === "Dirty"
        || unmountRes.cliCode === "Conflict"
        || unmountRes.errorClass === "cli_busy"
        || unmountRes.errorClass === "cli_conflict";
      fail(conflictOrBusy ? "workspace_conflict" : "persistence_failed", {
        command: "workspace unmount",
        errorClass: unmountRes.errorClass ?? (stillMounted ? "fuse_error" : "cli_other"),
        ...(unmountRes.cliCode ? { cliCode: unmountRes.cliCode } : {}),
        ...(unmountRes.cliDetailCode ? { cliDetailCode: unmountRes.cliDetailCode } : {}),
        ...(unmountRes.cliPhase ? { cliPhase: unmountRes.cliPhase } : {}),
        ...(unmountRes.exitCode !== undefined ? { exitCode: unmountRes.exitCode } : {}),
        stillMounted,
        ...(unmountRes.detail ? { detail: unmountRes.detail } : {}),
      });
    }
    const mountRemaining = remountDeadline - Date.now();
    if (mountRemaining <= 2_000) {
      fail("workspace_setup_failed", {
        failedStep: "mount",
        lastCompletedStep: "prepare",
        errorClass: "timeout",
        ms: 53_000,
        steps: [{ step: "prepare", status: "failed", ms: 53_000 }],
      });
    }
    if (config.storeBaseUrl) {
      return layerfsMount({ ...config, existingOnly: true, skipFork: true, mountName, mountPath, timeoutMs: Math.min(35_000, mountRemaining) });
    }
    await ensureEmptyMountDir(mountPath, mountPath.startsWith("/workspaces/m/"), true);
    const mountRes = await runWithOptionalDetail(
      ["workspace", "mount", `ws/${project}`, branch, "--host", "--name", mountName, "--path", mountPath],
      { allowFail: true, requireJson: true, timeoutMs: Math.min(35_000, mountRemaining) },
    );
    if (!mountRes.ok) {
      fail("persistence_failed", cliFailureIssues(mountRes, "workspace mount"));
    }
    if (!(await isWorkspaceMounted(mountPath))) fail("workspace_setup_failed");
    return { mounted: true, path: mountPath };
  }

  const parseLayerfsMode = (raw) => {
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (/^[0-7]{1,6}$/.test(trimmed)) return Number.parseInt(trimmed, 8);
    }
    return undefined;
  };

  async function layerfsSnapshotRead({ project = "workspace", branch = "work", path: targetPath = "/", at, mode = "read", line, limit, cursor } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || typeof targetPath !== "string" || !targetPath) fail("invalid_request");
    if (at !== undefined && !isCommitRef(at)) fail("invalid_request");
    const failSnapshotRead = res => fail(
      res.errorClass === "cli_not_found" ? "not_found" : res.errorClass === "cli_invalid_input" ? "invalid_request" : "persistence_failed",
      res.errorClass === "cli_auth" || /\b(?:401|token_expired|token_store_mismatch|token_invalid|unauthorized)\b/i.test(res.detail ?? "")
        ? { errorClass: "cli_auth" } : undefined,
    );
    const rel = targetPath.startsWith("/") ? targetPath : `/${targetPath}`;
    if (mode === "list") {
      const args = [
        "file", "list", `ws/${project}`, branch, rel,
        ...(Number.isInteger(limit) ? ["--limit", String(Math.max(1, Math.min(1000, limit)))] : []),
        ...(typeof cursor === "string" && cursor ? ["--cursor", cursor] : []),
        ...(at ? ["--at", at] : []),
        "--json",
      ];
      const res = await runLayerfs(args, { allowFail: true, timeoutMs: 30_000 });
      if (!res.ok) failSnapshotRead(res);
      const rawEntries = Array.isArray(res.data?.items) ? res.data.items : (Array.isArray(res.data?.entries) ? res.data.entries : []);
      const entries = rawEntries.map(entry => {
        if (!entry || typeof entry !== "object") return entry;
        const parsedMode = parseLayerfsMode(entry.mode);
        return parsedMode !== undefined ? { ...entry, mode: parsedMode } : entry;
      });
      return { kind: "list", path: rel, entries, nextCursor: typeof res.data?.next_cursor === "string" ? res.data.next_cursor : null };
    }
    if (mode === "stat") {
      const args = ["file", "stat", `ws/${project}`, branch, rel, ...(at ? ["--at", at] : []), "--json"];
      const res = await runLayerfs(args, { allowFail: true, timeoutMs: 30_000 });
      if (!res.ok) failSnapshotRead(res);
      const parsedMode = parseLayerfsMode(res.data?.mode);
      return { kind: "stat", path: rel, ...(typeof res.data?.type === "string" ? { type: res.data.type } : {}), ...(typeof res.data?.size === "number" ? { size: res.data.size } : {}), ...(parsedMode !== undefined ? { mode: parsedMode } : {}) };
    }
    const args = [
      "file", "read", `ws/${project}`, branch, rel,
      ...(Number.isInteger(line) ? ["--line", String(Math.max(1, line))] : []),
      ...(Number.isInteger(limit) ? ["--limit", String(Math.max(1, Math.min(2000, limit)))] : []),
      ...(at ? ["--at", at] : []),
      "--json",
    ];
    const res = await runLayerfs(args, { allowFail: true, timeoutMs: 30_000 });
    if (!res.ok) failSnapshotRead(res);
    return {
      kind: "file",
      path: rel,
      ...(typeof res.data?.text === "string" ? { text: res.data.text } : {}),
      ...(typeof res.data?.binary === "boolean" ? { binary: res.data.binary } : {}),
      ...(typeof res.data?.size === "number" ? { size: res.data.size } : {}),
      ...(res.data?.next_line !== undefined ? { nextLine: typeof res.data.next_line === "number" ? res.data.next_line : null } : {}),
    };
  }

  return {
    resolve: async (raw, scope = "sandbox") => scope === "skill-state" ? resolveInside(stateRoot, raw) : scope === "skill-out" ? resolveInside(skillOutRoot, raw) : (await ensureSandboxDirs(), resolveInsideAny(sandboxRoots, raw, scratchRoot)),
    exec, abortExec, scratchFingerprint, clearOut: () => resetOwnedDir(exportOutRoot), readSkillDir, materializeSkill, execSkillBash,
    layerfsMount, layerfsRefreshStoreCredentials, layerfsCommit, layerfsUnmount,
    layerfsBranchStatus, layerfsBranchInspect, layerfsCommitInBranch, layerfsBranchFork, layerfsBranchDiff, layerfsBranchMerge, layerfsBranchPublish, layerfsBranchRemove, layerfsRepairMountHolders, layerfsRemount, layerfsSnapshotRead,
    skillStateSnapshot: async () => { await fs.mkdir(stateRoot, { recursive: true }); await own(stateRoot); return stateWorkspace.scan(); },
    skillStateRestore: async ({ stage, snapshot }) => {
      if (typeof stage !== "string" || !/^\/tmp\/sandbox-import-[a-f0-9-]{36}$/.test(stage) || await fs.realpath(stage) !== stage) fail("path_denied");
      await fs.mkdir(stateRoot, { recursive: true }); await own(stateRoot); return stateWorkspace.restoreFromDir(stage, snapshot);
    },
    clearSkillOut: () => resetOwnedDir(skillOutRoot),
    sandboxStats,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envRoot = process.env.SANDBOX_WORKSPACE_ROOT;
  const scratchRoot = isLayerfsRootPath(envRoot) ? envRoot : "/scratch";
  const runtime = createSandboxRuntime({ scratchRoot, exportOutRoot: "/out", stateRoot: "/opt/skill-state", skillOutRoot: "/opt/skill-out", user: { uid: 1000, gid: 1000 }, env: process.env });
  try {
    const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8")), action = process.argv[2];
    const startupMs = roundMs(performance.now());
    const timedInput = input && typeof input === "object" && input.timing === true ? { ...input, _startupMs: startupMs } : input;
    const resolveAction = async () => {
      const start = performance.now();
      const resolved = await runtime.resolve(input.path, input.scope);
      return input?.timing === true ? { path: resolved, timing: { helperMs: roundMs(performance.now() - start), startupMs } } : resolved;
    };
    const handlers = {
      resolve: resolveAction, exec: () => runtime.exec(timedInput), abortExec: () => runtime.abortExec(input), scratchFingerprint: () => runtime.scratchFingerprint(),
      clearOut: () => runtime.clearOut(), readSkillDir: () => runtime.readSkillDir(input), materializeSkill: () => runtime.materializeSkill(input),
      execSkillBash: () => runtime.execSkillBash(input), skillStateSnapshot: () => runtime.skillStateSnapshot(),
      skillStateRestore: () => runtime.skillStateRestore(input), clearSkillOut: () => runtime.clearSkillOut(),
      layerfsMount: () => runtime.layerfsMount(timedInput), layerfsCommit: () => runtime.layerfsCommit(timedInput), layerfsUnmount: () => runtime.layerfsUnmount(input),
      layerfsRefreshStoreCredentials: () => runtime.layerfsRefreshStoreCredentials(input),
      layerfsBranchStatus: () => runtime.layerfsBranchStatus(input),
      layerfsBranchInspect: () => runtime.layerfsBranchInspect(input),
      layerfsCommitInBranch: () => runtime.layerfsCommitInBranch(input),
      layerfsBranchFork: () => runtime.layerfsBranchFork(input),
      layerfsBranchDiff: () => runtime.layerfsBranchDiff(input),
      layerfsBranchMerge: () => runtime.layerfsBranchMerge(input),
      layerfsBranchPublish: () => runtime.layerfsBranchPublish(input),
      layerfsBranchRemove: () => runtime.layerfsBranchRemove(input),
      layerfsRepairMountHolders: () => runtime.layerfsRepairMountHolders(input),
      layerfsRemount: () => runtime.layerfsRemount(timedInput),
      layerfsSnapshotRead: () => runtime.layerfsSnapshotRead(input),
      sandboxStats: () => runtime.sandboxStats(),
    };
    if (!Object.hasOwn(handlers, action)) fail("invalid_request");
    process.stdout.write(JSON.stringify(await handlers[action]()));
  } catch (error) {
    const codes = { ENOENT: "not_found", EISDIR: "is_directory", ENOTDIR: "not_a_directory", EACCES: "permission_denied", EPERM: "permission_denied" };
    process.stdout.write(JSON.stringify({ error: codes[error.code] ?? error.message, ...(error.issues ? { issues: error.issues } : {}) }));
    process.exitCode = 1;
  }
}
