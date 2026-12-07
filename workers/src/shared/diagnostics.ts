import type { Env } from "../env";
import { fnv1a32 } from "./hash";
import { containsSecret } from "./redact";

type DiagLevel = "warn" | "error";
export type DiagDetailValue = string | number | boolean | null;
export type DiagSubsystem =
  | "worker" | "bridge" | "model" | "thread" | "subagent" | "requests" | "events"
  | "schedule" | "sandbox" | "mcp" | "memory" | "mail" | "cua" | "admin" | "maintenance" | "skill";

export type DiagRecord = {
  seq?: number; at: number; level: DiagLevel; event: string; subsystem?: DiagSubsystem;
  requestId?: string; traceId?: string; thread?: string; turnId?: string; actor?: string;
  stage?: string; code?: string; errorName?: string; status?: number; site?: string;
  fingerprint?: string; suppressedCount?: number; detail?: Record<string, DiagDetailValue>;
};
export type DiagQuery = {
  since?: number; until?: number; level?: DiagLevel; subsystem?: DiagSubsystem;
  event?: string; code?: string; fingerprint?: string; thread?: string;
  turnId?: string; excludeTurnId?: string; before?: number; limit?: number;
};

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,80}$/;
const SAFE_MACHINE_MESSAGE = /^[a-z][a-z0-9_:-]{0,79}$/;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const STACK_SITE = /(?:^|[\s(/\\])(?:workers[\\/])?(src[\\/][A-Za-z0-9_.\/\\-]+\.[tj]sx?:\d+)/;
const PLATFORM_ERRORS: readonly [RegExp, string][] = [
  [/Durable Object reset/i, "do_reset"], [/Network connection lost/i, "network_lost"],
  [/SQLITE_BUSY|database is locked/i, "sqlite_busy"],
  [/SQLITE_CONSTRAINT|(?:NOT NULL|UNIQUE|CHECK|FOREIGN KEY|PRIMARY KEY) constraint failed/i, "sqlite_constraint"],
  [/no such (?:table|column|index|trigger)/i, "sqlite_schema"],
  [/exceededCpu|CPU time limit/i, "exceeded_cpu"], [/exceededMemory|memory limit/i, "exceeded_memory"],
  [/\br2_get\b|\br2_put\b|\bR2\b.*(?:error|failed)/i, "r2_error"],
];
const SUBSYSTEMS: readonly [readonly string[], DiagSubsystem][] = [
  [["bridge_", "qq_", "recall_", "ingest_"], "bridge"], [["model_"], "model"], [["thread_", "turn_", "web_search_"], "thread"],
  [["subagent_"], "subagent"], [["request_", "tool_trace_", "context_", "admin_projection_"], "requests"],
  [["event_", "gmail_", "github_"], "events"], [["schedule_"], "schedule"], [["sandbox_", "workspace_"], "sandbox"],
  [["mcp_"], "mcp"], [["memory_", "mem_"], "memory"], [["mail_"], "mail"], [["cua_"], "cua"],
  [["skill_"], "skill"], [["maintenance_"], "maintenance"], [["admin_", "settings_"], "admin"],
];

const rateBuckets = new Map<string, { windowStart: number; count: number; suppressed: number }>();
export function resetDiagRateLimiterForTest(): void { rateBuckets.clear(); }
const safeToken = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v < 0 ? String(v)
    : typeof v === "string" && SAFE_TOKEN.test(v) && !containsSecret(v) ? v : undefined;
const platformCode = (msg: string) => PLATFORM_ERRORS.find(([p]) => p.test(msg))?.[1];

function extractSite(error: unknown): string | undefined {
  const stack = error && typeof error === "object" ? (error as { stack?: unknown }).stack : undefined;
  if (typeof stack !== "string") return undefined;
  for (const line of stack.split("\n").slice(1)) {
    if (!/^\s*at\b/.test(line)) continue;
    const norm = STACK_SITE.exec(line)?.[1]?.replace(/\\/g, "/");
    if (norm && !containsSecret(norm)) return norm.slice(0, 120);
  }
  return undefined;
}

function checkRateLimit(key: string, at: number): { drop: boolean; priorSuppressed?: number } {
  const existing = rateBuckets.get(key);
  if (!existing || at - existing.windowStart >= 60_000) {
    const priorSuppressed = existing?.suppressed;
    rateBuckets.delete(key);
    rateBuckets.set(key, { windowStart: at, count: 1, suppressed: 0 });
    if (rateBuckets.size > 256) rateBuckets.delete(rateBuckets.keys().next().value!);
    return priorSuppressed ? { drop: false, priorSuppressed } : { drop: false };
  }
  if (existing.count < 5) { existing.count++; return { drop: false }; }
  existing.suppressed++;
  return { drop: true };
}

export function classifyError(error: unknown): { errorName?: string; code?: string; status?: number } {
  if (!error || typeof error !== "object") {
    if (typeof error !== "string" || containsSecret(error)) return {};
    const code = SAFE_MACHINE_MESSAGE.test(error) ? error : platformCode(error);
    return code ? { code } : {};
  }
  const raw = error as Record<string, unknown>;
  const errorName = typeof raw.name === "string" && SAFE_ERROR_NAME.test(raw.name) ? raw.name : undefined;
  const rawStatus = typeof raw.status === "number" ? raw.status : typeof raw.statusCode === "number" ? raw.statusCode : undefined;
  const status = rawStatus !== undefined && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  let code = safeToken(raw.code) ?? safeToken(raw.kind) ?? safeToken(raw.reason);
  if (code === "-32001" || (!code && errorName === "TimeoutError")) code = "timeout";
  else if (!code && errorName === "AbortError") code = "aborted";
  if (!code && typeof raw.message === "string" && !raw.message.includes("://")) {
    const head = raw.message.split(":")[0]?.trim() ?? "";
    if (SAFE_MACHINE_MESSAGE.test(raw.message) && !["http", "https"].includes(raw.message) && !containsSecret(raw.message)) code = raw.message;
    else if (raw.message.includes(":") && SAFE_MACHINE_MESSAGE.test(head) && !["http", "https"].includes(head) && !containsSecret(head)) code = head;
    else code = platformCode(raw.message);
  }
  return { ...(errorName ? { errorName } : {}), ...(code ? { code } : {}), ...(status !== undefined ? { status } : {}) };
}

function cleanDetail(detail?: Record<string, unknown>): Record<string, DiagDetailValue> | undefined {
  if (!detail) return undefined;
  const entries: [string, DiagDetailValue][] = [];
  for (const [k, v] of Object.entries(detail)) {
    if (!SAFE_TOKEN.test(k) || v === undefined) continue;
    if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) entries.push([k, v]);
    else if (typeof v === "string") entries.push([k, containsSecret(v) ? "[redacted]" : v.slice(0, 160)]);
    else if (typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const st = typeof o.status === "number" && Number.isInteger(o.status) && o.status >= 100 && o.status <= 599 ? o.status : undefined;
      const nested = safeToken(o.code) ?? safeToken(o.kind) ?? st ?? safeToken(o.status);
      if (nested !== undefined) entries.push([k, nested]);
    }
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

type LogDiagInput = {
  event: string; level?: DiagLevel; subsystem?: DiagSubsystem; at?: number; requestId?: string; traceId?: string;
  thread?: string; turnId?: string; actor?: string; stage?: string; code?: string; errorName?: string;
  status?: number; error?: unknown; detail?: Record<string, unknown>;
};

export function createDiagRecord(input: LogDiagInput): { record: DiagRecord; dropped: boolean } {
  const at = input.at ?? Date.now(), classified = input.error !== undefined ? classifyError(input.error) : {};
  const level: DiagLevel = input.level ?? "error", event = SAFE_TOKEN.test(input.event) ? input.event : "diagnostic_event";
  const subsystem = input.subsystem ?? SUBSYSTEMS.find(([p]) => p.some(x => event.startsWith(x)))?.[1] ?? "worker";
  const errorName = input.errorName && SAFE_ERROR_NAME.test(input.errorName) ? input.errorName : classified.errorName;
  const status = input.status !== undefined && Number.isInteger(input.status) ? input.status : classified.status;
  const code = safeToken(input.code) ?? classified.code ?? (status !== undefined ? `http_${status}` : undefined) ?? errorName?.toLowerCase() ?? "unknown_error";
  const site = input.error !== undefined ? extractSite(input.error) : undefined;
  const fingerprint = fnv1a32(`${event}|${code}|${errorName ?? ""}|${site ?? ""}`).toString(16).padStart(8, "0");
  const clip = (v?: string, max = 120) => v && !containsSecret(v) ? v.slice(0, max) : undefined;
  const thread = clip(input.thread), turnId = clip(input.turnId, 180), actor = clip(input.actor), detail = cleanDetail(input.detail);
  const requestId = safeToken(input.requestId), traceId = safeToken(input.traceId);
  const rate = checkRateLimit(`${event}\0${code}\0${thread ?? ""}`, at);
  return {
    dropped: rate.drop,
    record: {
      at, level, event, subsystem, code, fingerprint,
      ...(requestId ? { requestId } : {}), ...(traceId ? { traceId } : {}), ...(thread ? { thread } : {}),
      ...(turnId ? { turnId } : {}), ...(actor ? { actor } : {}),
      ...(input.stage && SAFE_TOKEN.test(input.stage) ? { stage: input.stage } : {}),
      ...(errorName ? { errorName } : {}), ...(status !== undefined ? { status } : {}), ...(site ? { site } : {}),
      ...(rate.priorSuppressed ? { suppressedCount: rate.priorSuppressed } : {}), ...(detail ? { detail } : {}),
    },
  };
}

export function logDiag(env: Pick<Env, "REQUESTS"> | undefined, ctx: { waitUntil(p: Promise<unknown>): void } | undefined, input: LogDiagInput): DiagRecord {
  const { record, dropped } = createDiagRecord(input);
  if (dropped) return record;
  (record.level === "warn" ? console.warn : console.error)(record);
  if (env && !record.event.startsWith("diag_")) {
    const write = env.REQUESTS.getByName("main").recordDiag(record).catch(() => {});
    if (ctx) ctx.waitUntil(write);
  }
  return record;
}
