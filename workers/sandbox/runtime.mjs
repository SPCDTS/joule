// 原生 Container.exec 调用的固定本地助手；不监听端口，也不接收宿主命令。
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, openSync, readSync, closeSync, readdirSync, readFileSync, unlinkSync, promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { CACHE_DIR_NAMES, FILE_LIMIT, isBareGitDir, relativePath, setTreeOwner, workspaceControl } from "./workspace.mjs";

export const OUTPUT_CAP = 64 * 1024;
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
  unauthorized: "cli_auth", forbidden: "cli_auth", auth: "cli_auth", auth_failed: "cli_auth", unauthenticated: "cli_auth",
  not_found: "cli_not_found",
  conflict: "cli_conflict", exists: "cli_conflict", already_exists: "cli_conflict", unresolved: "cli_conflict", dirty: "cli_conflict",
  busy: "cli_busy", in_use: "cli_busy",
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
  "NotFound", "Exists", "InUse", "Busy", "Unresolved", "Conflict", "Dirty",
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
export function classifyLayerfsFailure({ stdout = "", stderr = "", code = null, signal = null, timedOut = false, spawnErrorCode = null } = {}) {
  if (timedOut) return { errorClass: "timeout" };
  const validSignal = typeof signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(signal) ? signal : undefined;
  const exitCode = !spawnErrorCode && typeof code === "number" && Number.isInteger(code) ? code : undefined;
  const parsed = parseJsonRecord(stderr) ?? parseJsonRecord(stdout);
  const rawCode = typeof parsed?.code === "string" ? parsed.code : (typeof parsed?.error === "string" ? parsed.error : (typeof parsed?.error?.code === "string" ? parsed.error.code : ""));
  const detailCode = typeof parsed?.detail?.code === "string" ? parsed.detail.code : "";
  const cliCode = !spawnErrorCode && !(validSignal && exitCode === undefined) ? normalizeCommitCliCode(rawCode) : undefined;
  const rawPhase = typeof parsed?.detail?.phase === "string" ? parsed.detail.phase : (typeof parsed?.phase === "string" ? parsed.phase : "");
  const cliPhase = !spawnErrorCode && !(validSignal && exitCode === undefined) ? normalizeCliPhase(rawPhase, SETUP_CLI_PHASE_MAP) : undefined;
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
  return {
    errorClass,
    ...(cliCode ? { cliCode } : {}),
    ...(cliPhase ? { cliPhase } : {}),
    ...(connectionStep ? { connectionStep } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(validSignal ? { signal: validSignal } : {}),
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
export function layerfsLaunch(bundled, daemonBin = "/usr/local/bin/layerfs-daemon") {
  return bundled
    ? { identity: { LAYERFS_CALLER: "agent" }, setup: null }
    : { identity: { LAYERFS_AUTHOR: "agent" }, setup: ["machine", "update", "linux-host", "--daemon", daemonBin, "--json"] };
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

function readTextBoundedSync(filePath, maxBytes = 65_536) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = readSync(fd, buf, 0, maxBytes, 0);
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

export function collectDaemonProcStats({ procDir = "/proc", daemonRoot, layerfsRoot = "/var/lib/layerfs", mountName } = {}) {
  const resolvedDaemonRoot = daemonRoot ?? resolveLayerfsDaemonRoot(layerfsRoot);
  let dirs;
  try { dirs = readdirSync(resolvedDaemonRoot, { withFileTypes: true }); } catch { return undefined; }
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
      steps.push({ name, ms, spans: parseLayerfsSpans(buf.toString("ascii", 0, bytes)) });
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

  async function runProcess({ command, args, cwd, processEnv, timeoutMs, shellMode = false, stdinText, killGroupOnExit = true, trackOom = false, trackOomOnTimeout = false, includeSignal = false, operationId }) {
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
      const stdout = tailCollector(), stderr = tailCollector();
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

  async function runLayerfs(args, { stdinText, timeoutMs = 60_000, allowFail = false, failCode = "persistence_failed", trackOom = false, allowTimeout = false, extraEnv } = {}) {
    await fs.mkdir(layerfsRoot, { recursive: true });
    if (user) { await fs.chmod(layerfsRoot, 0o700); await own(layerfsRoot); }
    const lfsEnv = {
      PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/sandbox", USER: "sandbox", LAYERFS_ROOT: layerfsRoot, ...launch.identity,
      ...(typeof extraEnv?.LAYERFS_TRACE === "string" ? { LAYERFS_TRACE: extraEnv.LAYERFS_TRACE, LAYERFS_TRACE_STEP: extraEnv.LAYERFS_TRACE_STEP ?? "1" } : {}),
    };
    const res = await runProcess({
      command: layerfsBin, args, cwd: layerfsRoot, processEnv: lfsEnv, timeoutMs, stdinText,
      killGroupOnExit: false, trackOom, trackOomOnTimeout: allowTimeout && trackOom, includeSignal: true,
    });
    if (res.timedOut) {
      if (allowTimeout) {
        return {
          ok: false, timedOut: true, exitCode: res.code ?? null, signal: res.signal ?? null,
          oomKilled: Boolean(res.oomKilled), data: null, stdout: res.stdout, stderr: res.stderr,
          spawnErrorCode: res.spawnErrorCode ?? null,
        };
      }
      if (failCode === "workspace_setup_failed") throw setupExecFailure({ errorClass: "timeout" });
      fail("sandbox_unavailable");
    }
    const parsedStdout = parseJsonRecord(res.stdout);
    const stdoutBlank = res.stdout.trim() === "";
    if (res.code === 0 && (parsedStdout !== null || stdoutBlank)) {
      return { ok: true, data: parsedStdout ?? {}, stdout: res.stdout, stderr: res.stderr, spawnErrorCode: null, oomKilled: Boolean(res.oomKilled) };
    }
    const failureInfo = classifyLayerfsFailure(res);
    if (!allowFail) {
      if (failCode === "workspace_setup_failed") throw setupExecFailure(failureInfo);
      fail(failCode);
    }
    return {
      ok: false, data: parsedStdout ?? {}, stdout: res.stdout, stderr: res.stderr,
      spawnErrorCode: res.spawnErrorCode ?? null, oomKilled: Boolean(res.oomKilled), ...failureInfo,
    };
  }

  const isAllowedMountPath = dir => typeof dir === "string" && (dir === workspaceMountRoot || isLayerfsRootPath(dir));
  async function isWorkspaceMounted(mountRoot = workspaceMountRoot) {
    if (isMountedOverride) return Boolean(await isMountedOverride(mountRoot));
    const mounts = await fs.readFile("/proc/mounts", "utf8").catch(() => "");
    return mounts.split("\n").some(line => line.split(" ")[1] === mountRoot && line.split(" ")[2]?.startsWith("fuse"));
  }

  async function ensureEmptyMountDir(dir, allowCleanSubmount = false) {
    if (allowCleanSubmount && dir.startsWith("/workspaces/m/") && !(await isWorkspaceMounted(dir))) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o755);
    await own(dir);
  }

  async function runWithOptionalDetail(args, options = {}) {
    const first = await runLayerfs([...args, "--detail", "--json"], options);
    if (!first.ok && first.exitCode === 2 && !first.spawnErrorCode && !first.timedOut && /--detail|unknown option|unexpected argument/i.test(first.stderr ?? "")) {
      return runLayerfs([...args, "--json"], options);
    }
    return first;
  }

  async function mountWorkspace({ parsedStore, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey, project, branch, forkFrom = "main", baselineCommit, skipFork = false, mountName = defaultMountName, mountPath = workspaceMountRoot, existingOnly = false, invalidMountBranch }, run) {
    const mountStartedAt = Date.now(), mountDeadline = mountStartedAt + layerfsTimeoutMs, steps = [];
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
          lastCompletedStep,
          errorClass: info.errorClass ?? "unknown",
          ...(info.cliCode ? { cliCode: info.cliCode } : {}),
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
      await ensureEmptyMountDir(mountPath, mountPath !== workspaceMountRoot || mountPath.startsWith("/workspaces/m/"));
      await fs.mkdir(layerfsRoot, { recursive: true });
      if (user) { await fs.chmod(layerfsRoot, 0o700); await own(layerfsRoot); }
    });
    await runStep("home", async () => {
      const homeRes = await run("home", ["home", "init", "--json"], { allowFail: true, failCode: "workspace_setup_failed", timeoutMs: stepTimeout() });
      if (homeRes.spawnErrorCode) throw setupExecFailure(homeRes);
      return homeRes.ok ? "ok" : "skipped";
    });
    await runStep("machine", async () => {
      if (!launch.setup) return "skipped";
      const machRes = await run("machine", launch.setup, { allowFail: true, failCode: "workspace_setup_failed", timeoutMs: stepTimeout() });
      if (machRes.ok) return "ok";
      if (machRes.spawnErrorCode) throw setupExecFailure(machRes);
      const detail = `${JSON.stringify(machRes.data)} ${machRes.stderr}`.toLowerCase();
      if (detail.includes("exist")) return "skipped";
      throw setupExecFailure(machRes);
    });
    let connected;
    let alreadyConnected = false;
    await runStep("connect", async () => {
      const cfScheme = parsedStore.protocol === "http:" ? "cloudflare+http:" : "cloudflare+https:";
      const basePath = parsedStore.pathname.replace(/\/+$/, "");
      const connectUrl = `${cfScheme}//${parsedStore.host}${basePath}/stores/${encodeURIComponent(storeKey)}?r2=${encodeURIComponent(r2Endpoint)}&bucket=${encodeURIComponent(r2Bucket)}&prefix=${encodeURIComponent(r2Prefix)}`;
      const connRes = await runDetail("connect", ["store", "connect", "ws", connectUrl, "--user", r2AccessKey, "--password-stdin"], { allowFail: true, stdinText: `${storeToken}\n${r2SecretKey}\n`, timeoutMs: stepTimeout() });
      if (connRes.ok) {
        connected = connRes;
        return "ok";
      }
      if (connRes.spawnErrorCode) throw setupExecFailure(connRes);
      const detail = `${JSON.stringify(connRes.data)} ${connRes.stderr}`.toLowerCase();
      if (connRes.errorClass === "cli_conflict" || detail.includes("exist")) {
        const fallback = await runDetail("connect", ["store", "get", "ws"], { allowFail: true, timeoutMs: stepTimeout() });
        if (fallback.spawnErrorCode) throw setupExecFailure(fallback);
        if (fallback.ok) {
          connected = fallback;
          alreadyConnected = true;
          return "skipped";
        }
      }
      throw setupExecFailure(connRes);
    });
    await runStep("attach", async () => {
      if (alreadyConnected) return "skipped";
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
      const forkRes = await runDetail("branch", forkArgs, { allowFail: true, timeoutMs: stepTimeout() });
      if (forkRes.ok) return "ok";
      if (forkRes.spawnErrorCode) throw setupExecFailure(forkRes);
      const detail = `${JSON.stringify(forkRes.data)} ${forkRes.stderr}`.toLowerCase();
      if (forkRes.errorClass === "cli_conflict" || detail.includes("exist")) return "ok";
      throw setupExecFailure(forkRes);
    });
    await runStep("mount", async () => {
      // 固定非法名称只传给最终挂载，不改变实际创建的工作分支。
      await runDetail("mount", ["workspace", "mount", `ws/${project}`, invalidMountBranch ? "invalid!probe" : branch, "--host", "--name", mountName, "--path", mountPath], { timeoutMs: stepTimeout() });
    });
    await runStep("verify", async () => {
      const attempts = Math.max(1, Number(layerfsVerifyAttempts) || 1);
      for (let i = 0; i < attempts; i++) {
        if (await isWorkspaceMounted(mountPath)) return "ok";
        if (i + 1 < attempts && layerfsVerifyDelayMs > 0) await new Promise(r => setTimeout(r, layerfsVerifyDelayMs));
      }
      throw Object.assign(new Error("mount_not_present"), { setupErrorClass: "mount_not_present" });
    });
    return { mounted: true, path: mountPath };
  }

  async function layerfsMount({ storeBaseUrl, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey, project = "workspace", branch = "work", forkFrom = "main", baselineCommit, skipFork = false, mountName = defaultMountName, mountPath = workspaceMountRoot, readOnly = defaultReadOnly, existingOnly = false, timing = false, invalidMountBranch = false, _startupMs } = {}) {
    if (!storeBaseUrl || !storeKey || !r2Endpoint || !r2Bucket || !r2Prefix || !storeToken || !r2AccessKey || !r2SecretKey) fail("invalid_request");
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || !isCommitOrBranchRef(forkFrom) || !isMountNameValid(mountName) || !isAllowedMountPath(mountPath)) fail("invalid_request");
    if (baselineCommit !== undefined && !isCommitRef(baselineCommit)) fail("invalid_request");
    if (branch === "main" && !(readOnly && existingOnly)) fail("invalid_request");
    let parsedStore;
    try { parsedStore = new URL(storeBaseUrl); } catch { fail("invalid_request"); }
    if (await isWorkspaceMounted(mountPath)) return { mounted: true, path: mountPath };
    const mount = run => mountWorkspace({ parsedStore, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey, project, branch, forkFrom, baselineCommit, skipFork: Boolean(skipFork), mountName, mountPath, existingOnly: Boolean(existingOnly), invalidMountBranch: timing === true && invalidMountBranch === true }, run);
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

  async function layerfsUnmount({ mountName = defaultMountName, mountPath = workspaceMountRoot, discard = defaultReadOnly } = {}) {
    if (!isMountNameValid(mountName) || !isAllowedMountPath(mountPath)) fail("invalid_request");
    await runLayerfs(["workspace", "unmount", `host:${mountName}`, ...(discard ? ["--discard"] : []), "--json"], { allowFail: true, timeoutMs: 30_000 });
    if (mountPath.startsWith("/workspaces/m/") && !(await isWorkspaceMounted(mountPath))) {
      await fs.rm(mountPath, { recursive: true, force: true }).catch(() => {});
    }
    return { unmounted: true };
  }

  async function layerfsBranchStatus({ project = "workspace", branch = "work", mountName = defaultMountName, mountPath = workspaceMountRoot, skipWorkspaceStatus = false } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || !isMountNameValid(mountName) || !isAllowedMountPath(mountPath)) fail("invalid_request");
    const [mounted, wsRes, branchRes] = await Promise.all([
      skipWorkspaceStatus ? Promise.resolve(false) : isWorkspaceMounted(mountPath),
      skipWorkspaceStatus ? Promise.resolve({ ok: false, data: {} }) : runLayerfs(["workspace", "status", `host:${mountName}`, "--json"], { allowFail: true, timeoutMs: 30_000 }),
      runLayerfs(["branch", "get", `ws/${project}`, branch, "--json"], { allowFail: true, timeoutMs: 30_000 }),
    ]);
    const rawWsData = wsRes.ok && wsRes.data ? wsRes.data : {};
    const wsMatchesBranch = mounted && (typeof rawWsData.branch !== "string" || !rawWsData.branch || rawWsData.branch === branch);
    const wsData = wsMatchesBranch ? rawWsData : {};
    const branchData = branchRes.ok && branchRes.data ? branchRes.data : {};
    if (!branchRes.ok) {
      fail(branchRes.errorClass === "cli_not_found" ? "not_found" : "persistence_failed");
    }
    const changes = Array.isArray(wsData.changes) ? wsData.changes : [];
    const changesCount = typeof wsData.changes_count === "number" ? wsData.changes_count : changes.length;
    const headCommit = typeof branchData.commit === "string" && branchData.commit ? branchData.commit : null;
    const baseLayer = typeof branchData.base_layer === "string" && branchData.base_layer
      ? branchData.base_layer
      : (typeof branchData.base === "string" && branchData.base
        ? branchData.base
        : (typeof wsData.base_layer === "string" && wsData.base_layer ? wsData.base_layer : null));
    return {
      project,
      branch,
      headCommit,
      baseLayer,
      mounted: wsMatchesBranch,
      dirty: changesCount > 0 || changes.length > 0,
      changesCount,
      branchMoved: Boolean(wsData.branch_moved),
      mountName,
    };
  }

  async function layerfsBranchFork({ project = "workspace", branch, forkFrom = "main", baselineCommit } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || !isCommitOrBranchRef(forkFrom) || branch === "main") fail("invalid_request");
    if (baselineCommit !== undefined && !isCommitRef(baselineCommit)) fail("invalid_request");
    const args = ["branch", "fork", `ws/${project}`, branch, forkFrom, ...(baselineCommit ? ["--at", baselineCommit] : []), "--json"];
    const res = await runLayerfs(args, { allowFail: true, timeoutMs: 30_000 });
    if (res.ok) {
      return {
        branch: typeof res.data?.branch === "string" ? res.data.branch : branch,
        commit: typeof res.data?.commit === "string" ? res.data.commit : null,
        base: typeof res.data?.base === "string" ? res.data.base : null,
        outcome: "forked",
      };
    }
    const detail = `${JSON.stringify(res.data)} ${res.stderr}`.toLowerCase();
    if (res.errorClass === "cli_conflict" || detail.includes("exist")) {
      const got = await runLayerfs(["branch", "get", `ws/${project}`, branch, "--json"], { allowFail: true, timeoutMs: 30_000 });
      if (got.ok) {
        return {
          branch,
          commit: typeof got.data?.commit === "string" ? got.data.commit : null,
          base: typeof got.data?.base === "string" && got.data.base
            ? got.data.base
            : (typeof got.data?.base_layer === "string" ? got.data.base_layer : null),
          outcome: "exists",
        };
      }
    }
    if (res.errorClass === "cli_not_found") fail("not_found");
    if (res.errorClass === "cli_invalid_input") fail("invalid_request");
    if (res.errorClass === "cli_conflict") fail("workspace_conflict");
    fail("persistence_failed");
  }

  async function layerfsBranchDiff({ project = "workspace", ref, from, path: diffPath, withPatch = false, limit = 100, cursor } = {}) {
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
      "--json",
    ];
    const res = await runLayerfs(args, { allowFail: true, timeoutMs: 30_000 });
    if (!res.ok) {
      fail(res.errorClass === "cli_not_found" ? "not_found" : res.errorClass === "cli_invalid_input" ? "invalid_request" : "persistence_failed");
    }
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    return {
      from: typeof res.data?.from === "string" ? res.data.from : null,
      to: typeof res.data?.to === "string" ? res.data.to : null,
      items,
      nextCursor: typeof res.data?.next_cursor === "string" ? res.data.next_cursor : null,
    };
  }

  async function layerfsBranchMerge({ project = "workspace", into = "work", from, expected, message } = {}) {
    if (!isHistoryNameValid(project) || !isHistoryNameValid(into) || !isHistoryNameValid(from) || into === "main") fail("invalid_request");
    if (expected !== undefined && !isCommitRef(expected)) fail("invalid_request");
    const msg = typeof message === "string" && message.trim() ? message.trim() : `merge ${from} into ${into}`;
    const args = [
      "branch", "merge", `ws/${project}`, into, from,
      ...(expected ? ["--expected", expected] : []),
      "-m", msg,
    ];
    const res = await runWithOptionalDetail(args, { allowFail: true, timeoutMs: layerfsCommitTimeoutMs });
    if (res.ok) {
      const outcome = res.data?.unchanged === true
        ? "unchanged"
        : (res.data?.fast_forward === true ? "fast_forward" : "merged");
      const overwritten = Array.isArray(res.data?.overwritten) ? res.data.overwritten : [];
      return {
        status: outcome,
        branch: typeof res.data?.branch === "string" ? res.data.branch : into,
        commit: typeof res.data?.commit === "string" ? res.data.commit : null,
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
      fail("workspace_conflict");
    }
    if (res.errorClass === "cli_not_found") fail("not_found");
    if (res.errorClass === "cli_invalid_input") fail("invalid_request");
    if (res.errorClass === "cli_busy") fail("workspace_conflict");
    fail("persistence_failed");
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
    const res = await runLayerfs(args, { allowFail: true, timeoutMs: layerfsCommitTimeoutMs });
    if (!res.ok) {
      fail(
        res.errorClass === "cli_conflict" || res.errorClass === "cli_busy"
          ? "workspace_conflict"
          : res.errorClass === "cli_not_found"
            ? "not_found"
            : res.errorClass === "cli_invalid_input"
              ? "invalid_request"
              : "persistence_failed",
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
    const res = await runLayerfs(["branch", "remove", `ws/${project}`, branch, "--json"], { allowFail: true, timeoutMs: 30_000 });
    if (res.ok) return { removed: true, branch };
    if (res.errorClass === "cli_not_found") return { removed: true, branch, alreadyMissing: true };
    fail(res.errorClass === "cli_busy" || res.errorClass === "cli_conflict" ? "workspace_conflict" : res.errorClass === "cli_invalid_input" ? "invalid_request" : "persistence_failed");
  }

  async function layerfsRemount(config = {}) {
    const mountName = isMountNameValid(config.mountName) ? config.mountName : defaultMountName;
    const mountPath = config.mountPath ?? workspaceMountRoot;
    const project = config.project ?? "workspace";
    const branch = config.branch ?? "work";
    if (!isHistoryNameValid(project) || !isHistoryNameValid(branch) || !isMountNameValid(mountName) || !isAllowedMountPath(mountPath)) fail("invalid_request");
    await layerfsUnmount({ mountName, mountPath, discard: Boolean(config.discard) });
    if (!(await isWorkspaceMounted(mountPath)) && config.storeBaseUrl) {
      return layerfsMount({ ...config, existingOnly: true, skipFork: true, mountName, mountPath });
    }
    await ensureEmptyMountDir(mountPath, mountPath.startsWith("/workspaces/m/"));
    await runLayerfs(["workspace", "mount", `ws/${project}`, branch, "--host", "--name", mountName, "--path", mountPath, "--json"], { timeoutMs: layerfsTimeoutMs });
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
    const failSnapshotRead = res => fail(res.errorClass === "cli_not_found" ? "not_found" : res.errorClass === "cli_invalid_input" ? "invalid_request" : "persistence_failed");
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
    layerfsMount, layerfsCommit, layerfsUnmount,
    layerfsBranchStatus, layerfsBranchFork, layerfsBranchDiff, layerfsBranchMerge, layerfsBranchPublish, layerfsBranchRemove, layerfsRemount, layerfsSnapshotRead,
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
      layerfsBranchStatus: () => runtime.layerfsBranchStatus(input),
      layerfsBranchFork: () => runtime.layerfsBranchFork(input),
      layerfsBranchDiff: () => runtime.layerfsBranchDiff(input),
      layerfsBranchMerge: () => runtime.layerfsBranchMerge(input),
      layerfsBranchPublish: () => runtime.layerfsBranchPublish(input),
      layerfsBranchRemove: () => runtime.layerfsBranchRemove(input),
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
