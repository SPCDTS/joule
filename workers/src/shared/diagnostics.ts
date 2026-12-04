import type { Env } from "../env";
import { containsSecret } from "./redact";

export type DiagLevel = "warn" | "error";
export type DiagDetailValue = string | number | boolean | null;
export type DiagSubsystem =
  | "worker"
  | "bridge"
  | "model"
  | "thread"
  | "subagent"
  | "requests"
  | "events"
  | "schedule"
  | "sandbox"
  | "mcp"
  | "memory"
  | "mail"
  | "cua"
  | "admin"
  | "maintenance"
  | "skill";

export type DiagErrorInfo = {
  errorName?: string;
  code?: string;
  status?: number;
};

export type DiagRecord = {
  seq?: number;
  at: number;
  level: DiagLevel;
  event: string;
  subsystem?: DiagSubsystem;
  requestId?: string;
  traceId?: string;
  thread?: string;
  turnId?: string;
  actor?: string;
  stage?: string;
  code?: string;
  errorName?: string;
  status?: number;
  site?: string;
  fingerprint?: string;
  suppressedCount?: number;
  detail?: Record<string, DiagDetailValue>;
};

export type DiagQuery = {
  since?: number;
  until?: number;
  level?: DiagLevel;
  subsystem?: DiagSubsystem;
  event?: string;
  code?: string;
  fingerprint?: string;
  thread?: string;
  turnId?: string;
  excludeTurnId?: string;
  before?: number;
  limit?: number;
};

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,80}$/;
const SAFE_MACHINE_MESSAGE = /^[a-z][a-z0-9_:-]{0,79}$/;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const STACK_SITE = /(?:^|[\s(/\\])(?:workers[\\/])?(src[\\/][A-Za-z0-9_.\/\\-]+\.[tj]sx?:\d+)/;

const PLATFORM_ERROR_PATTERNS: readonly [RegExp, string][] = [
  [/Durable Object reset/i, "do_reset"],
  [/Network connection lost/i, "network_lost"],
  [/SQLITE_BUSY/i, "sqlite_busy"],
  [/SQLITE_CONSTRAINT/i, "sqlite_constraint"],
  [/exceededCpu|CPU time limit/i, "exceeded_cpu"],
  [/exceededMemory|memory limit/i, "exceeded_memory"],
  [/\br2_get\b|\br2_put\b|\bR2\b.*(?:error|failed)/i, "r2_error"],
];

const SUBSYSTEM_PREFIXES: readonly [readonly string[], DiagSubsystem][] = [
  [["bridge_", "qq_", "recall_", "ingest_"], "bridge"],
  [["model_"], "model"],
  [["thread_", "turn_", "web_search_"], "thread"],
  [["subagent_"], "subagent"],
  [["request_", "tool_trace_", "context_", "admin_projection_"], "requests"],
  [["event_", "gmail_", "github_"], "events"],
  [["schedule_"], "schedule"],
  [["sandbox_", "workspace_"], "sandbox"],
  [["mcp_"], "mcp"],
  [["memory_", "mem_"], "memory"],
  [["mail_"], "mail"],
  [["cua_"], "cua"],
  [["skill_"], "skill"],
  [["maintenance_"], "maintenance"],
  [["admin_", "settings_"], "admin"],
];

const DIAG_RATE_WINDOW_MS = 60_000;
const DIAG_RATE_BURST = 5;
const DIAG_RATE_MAX_KEYS = 256;
type RateBucket = { windowStart: number; count: number; suppressed: number };
const diagRateBuckets = new Map<string, RateBucket>();

export function resetDiagRateLimiterForTest(): void {
  diagRateBuckets.clear();
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeToken(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value < 0) return String(value);
  if (typeof value !== "string" || !SAFE_TOKEN.test(value) || containsSecret(value)) return undefined;
  return value;
}

function matchPlatformCode(message: string): string | undefined {
  for (const [pattern, code] of PLATFORM_ERROR_PATTERNS) {
    if (pattern.test(message)) return code;
  }
  return undefined;
}

function extractSite(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const stack = (error as { stack?: unknown }).stack;
  if (typeof stack !== "string") return undefined;
  for (const line of stack.split("\n").slice(1)) {
    if (!/^\s*at\b/.test(line)) continue;
    const match = STACK_SITE.exec(line);
    if (!match?.[1]) continue;
    const normalized = match[1].replace(/\\/g, "/");
    if (!containsSecret(normalized)) return normalized.slice(0, 120);
  }
  return undefined;
}

export function inferSubsystem(event: string): DiagSubsystem {
  for (const [prefixes, subsystem] of SUBSYSTEM_PREFIXES) {
    if (prefixes.some(prefix => event.startsWith(prefix))) return subsystem;
  }
  return "worker";
}

function errorFingerprint(event: string, code: string, errorName?: string, site?: string): string {
  const input = `${event}|${code}|${errorName ?? ""}|${site ?? ""}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function checkRateLimit(key: string, at: number): { drop: boolean; priorSuppressed?: number } {
  const existing = diagRateBuckets.get(key);
  if (!existing || at - existing.windowStart >= DIAG_RATE_WINDOW_MS) {
    const priorSuppressed = existing?.suppressed;
    diagRateBuckets.delete(key);
    diagRateBuckets.set(key, { windowStart: at, count: 1, suppressed: 0 });
    if (diagRateBuckets.size > DIAG_RATE_MAX_KEYS) {
      const oldest = diagRateBuckets.keys().next().value;
      if (oldest !== undefined) diagRateBuckets.delete(oldest);
    }
    return priorSuppressed ? { drop: false, priorSuppressed } : { drop: false };
  }
  if (existing.count < DIAG_RATE_BURST) {
    existing.count++;
    return { drop: false };
  }
  existing.suppressed++;
  return { drop: true };
}

/**
 * 从未知异常提取安全的分类信息（错误类型名、机器错误码、HTTP 状态码），
 * 绝不拼入自由文本、堆栈、上游响应正文或任何潜在凭据。
 */
export function classifyError(error: unknown): DiagErrorInfo {
  if (!error || typeof error !== "object") {
    if (typeof error !== "string" || containsSecret(error)) return {};
    const code = SAFE_MACHINE_MESSAGE.test(error) ? error : matchPlatformCode(error);
    return code ? { code } : {};
  }
  const raw = error as Record<string, unknown>;
  const errorName = typeof raw.name === "string" && SAFE_ERROR_NAME.test(raw.name) ? raw.name : undefined;
  const rawStatus = typeof raw.status === "number" ? raw.status : typeof raw.statusCode === "number" ? raw.statusCode : undefined;
  const status = rawStatus !== undefined && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  let code = safeToken(raw.code) ?? safeToken(raw.kind) ?? safeToken(raw.reason);
  if (code === "-32001" || !code && errorName === "TimeoutError") code = "timeout";
  else if (!code && errorName === "AbortError") code = "aborted";
  if (!code && typeof raw.message === "string" && !raw.message.includes("://")) {
    const head = raw.message.split(":")[0]?.trim() ?? "";
    if (SAFE_MACHINE_MESSAGE.test(raw.message) && raw.message !== "http" && raw.message !== "https" && !containsSecret(raw.message)) code = raw.message;
    else if (raw.message.includes(":") && SAFE_MACHINE_MESSAGE.test(head) && head !== "http" && head !== "https" && !containsSecret(head)) code = head;
    else code = matchPlatformCode(raw.message);
  }
  return {
    ...(errorName ? { errorName } : {}),
    ...(code ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

function cleanDetail(detail?: Record<string, unknown>): Record<string, DiagDetailValue> | undefined {
  if (!detail) return undefined;
  const entries: [string, DiagDetailValue][] = [];
  for (const [key, value] of Object.entries(detail)) {
    if (!SAFE_TOKEN.test(key) || value === undefined) continue;
    if (value === null || typeof value === "boolean") entries.push([key, value]);
    else if (typeof value === "number" && Number.isFinite(value)) entries.push([key, value]);
    else if (typeof value === "string") {
      entries.push([key, containsSecret(value) ? "[redacted]" : value.slice(0, 160)]);
    } else if (object(value)) {
      const nestedStatus = typeof value.status === "number" && Number.isInteger(value.status) && value.status >= 100 && value.status <= 599 ? value.status : undefined;
      const nested = safeToken(value.code) ?? safeToken(value.kind) ?? nestedStatus ?? safeToken(value.status);
      if (nested !== undefined) entries.push([key, nested]);
    }
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export type LogDiagInput = {
  event: string;
  level?: DiagLevel;
  subsystem?: DiagSubsystem;
  at?: number;
  requestId?: string;
  traceId?: string;
  thread?: string;
  turnId?: string;
  actor?: string;
  stage?: string;
  code?: string;
  errorName?: string;
  status?: number;
  error?: unknown;
  detail?: Record<string, unknown>;
};

type WaitUntilLike = { waitUntil(promise: Promise<unknown>): void };

/**
 * 构造结构化诊断记录（含子系统、稳定码、代码位点、错误指纹与同源抑制判断），但不主动打印到平台日志。
 */
export function createDiagRecord(input: LogDiagInput): { record: DiagRecord; dropped: boolean } {
  const at = input.at ?? Date.now();
  const classified = input.error !== undefined ? classifyError(input.error) : {};
  const level: DiagLevel = input.level ?? "error";
  const event = SAFE_TOKEN.test(input.event) ? input.event : "diagnostic_event";
  const subsystem = input.subsystem ?? inferSubsystem(event);
  const errorName = input.errorName && SAFE_ERROR_NAME.test(input.errorName) ? input.errorName : classified.errorName;
  const status = input.status !== undefined && Number.isInteger(input.status) ? input.status : classified.status;
  const explicitCode = input.code && SAFE_TOKEN.test(input.code) && !containsSecret(input.code) ? input.code : undefined;
  const code = explicitCode ?? classified.code ?? (status !== undefined ? `http_${status}` : undefined) ?? (errorName ? errorName.toLowerCase() : undefined) ?? "unknown_error";
  const site = input.error !== undefined ? extractSite(input.error) : undefined;
  const fingerprint = errorFingerprint(event, code, errorName, site);
  const detail = cleanDetail(input.detail);
  const thread = input.thread && !containsSecret(input.thread) ? input.thread.slice(0, 120) : undefined;
  const requestId = safeToken(input.requestId);
  const traceId = safeToken(input.traceId);
  const rate = checkRateLimit(`${event}\0${code}\0${thread ?? ""}`, at);

  const record: DiagRecord = {
    at,
    level,
    event,
    subsystem,
    ...(requestId ? { requestId } : {}),
    ...(traceId ? { traceId } : {}),
    ...(thread ? { thread } : {}),
    ...(input.turnId && !containsSecret(input.turnId) ? { turnId: input.turnId.slice(0, 180) } : {}),
    ...(input.actor && !containsSecret(input.actor) ? { actor: input.actor.slice(0, 120) } : {}),
    ...(input.stage && SAFE_TOKEN.test(input.stage) ? { stage: input.stage } : {}),
    code,
    ...(errorName ? { errorName } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(site ? { site } : {}),
    fingerprint,
    ...(rate.priorSuppressed ? { suppressedCount: rate.priorSuppressed } : {}),
    ...(detail ? { detail } : {}),
  };
  return { record, dropped: rate.drop };
}

/**
 * 统一结构化诊断入口：同步输出到平台日志，并异步双写至 RequestsDO("main") 环形缓冲表供管理台与 Agent 自省。
 */
export function logDiag(env: Pick<Env, "REQUESTS"> | undefined, ctx: WaitUntilLike | undefined, input: LogDiagInput): DiagRecord {
  const { record, dropped } = createDiagRecord(input);
  if (dropped) return record;
  if (record.level === "warn") console.warn(record);
  else console.error(record);
  if (env && !record.event.startsWith("diag_")) {
    const write = env.REQUESTS.getByName("main").recordDiag(record).catch(() => {});
    if (ctx) ctx.waitUntil(write);
  }
  return record;
}

/** 强制显式传入 ctx（纯同步或测试路径可传 null）的结构化诊断入口。 */
export function emitDiag(env: Pick<Env, "REQUESTS"> | undefined, ctx: WaitUntilLike | null, input: LogDiagInput): DiagRecord {
  return logDiag(env, ctx ?? undefined, input);
}
