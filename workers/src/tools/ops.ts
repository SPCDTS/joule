import { copyJson } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolRegistration, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { healthReport } from "../admin/health";
import { threadView } from "../admin/read-views";
import type { RequestRecord } from "../requests/types";
import { classifyError, type DiagSubsystem } from "../shared/diagnostics";

type OpsExtensionDeps = {
  env: Env;
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  currentTurnId(api: ToolExecutionApi, context: Context): Promise<string | undefined>;
  resourceTools?: readonly ToolRegistration[];
  audit(detail: { tool: string; result: string; turnId?: string }): Promise<unknown>;
};

const MAX_OUTPUT_BYTES = 48_000;
const structuredSchema = Type.Record(Type.String(), Type.Unknown());
const THREAD_PATTERN = "^(owner|(group|private):[1-9][0-9]{4,15})$";
const EVENT_PATTERN = "^[a-z0-9_.:-]{1,80}$";
const SAFE_TOKEN_RE = /^[a-z0-9_.:-]{1,64}$/i;
const PURPOSE_SCHEMA = Type.Union([Type.Literal("conversation"), Type.Literal("background"), Type.Literal("subagent"), Type.Literal("compaction")]);
const STATUS_SCHEMA = Type.Union([Type.Literal("running"), Type.Literal("done"), Type.Literal("error"), Type.Literal("aborted"), Type.Literal("interrupted")]);
const SUBSYSTEM_SCHEMA = Type.Union(["worker", "bridge", "model", "thread", "subagent", "requests", "events", "schedule", "sandbox", "mcp", "memory", "mail", "cua", "admin", "maintenance", "skill"].map(v => Type.Literal(v)));
const CROSS_THREAD_TOOL_KEYS = ["id", "thread", "actor", "binding", "callId", "parentCallId", "name", "dispatch", "startedAt", "endedAt", "status", "detailAvailable"] as const;
const AUDIT_SAFE_KEYS = new Set(["result", "code", "status", "ms", "server", "tool", "provider", "count", "kind", "action", "turnId"]);

type PageDescriptor = { key: string; cursorOf: (item: unknown) => unknown };

function clipDeep(value: unknown, maxChars = 6000, maxItems = 100, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return typeof value === "string" && value.length > maxChars ? value.slice(0, maxChars) + `\n[已截断，原长 ${value.length} 字符]` : value;
  }
  if (depth >= 8) return "[depth_truncated]";
  if (Array.isArray(value)) return value.slice(0, maxItems).map(item => clipDeep(item, maxChars, maxItems, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipDeep(v, maxChars, maxItems, depth + 1)]));
}

function okResult(value: Record<string, unknown>, page?: PageDescriptor): ToolExecutionResult {
  const encoder = new TextEncoder();
  const budgets: readonly [number, number][] = [[6000, 100], [1200, 40], [300, 15], [240, 8], [200, 4], [160, 2], [120, 1]];
  const pageOriginal = page && Array.isArray(value[page.key]) ? (value[page.key] as unknown[]) : undefined;
  for (const [maxChars, maxItems] of budgets) {
    const candidate = clipDeep(value, maxChars, maxItems) as Record<string, unknown>;
    if (page && pageOriginal && Array.isArray(candidate[page.key])) {
      const clipped = candidate[page.key] as unknown[];
      if (clipped.length < pageOriginal.length) {
        if (!clipped.length) continue;
        const cursor = page.cursorOf(pageOriginal[clipped.length - 1]);
        candidate.truncated = true; candidate.returnedCount = clipped.length; candidate.totalFetched = pageOriginal.length;
        if (cursor !== undefined) candidate.next = cursor; else delete candidate.next;
      }
    }
    const serialized = JSON.stringify(candidate);
    if (encoder.encode(serialized).byteLength <= MAX_OUTPUT_BYTES) {
      return { structuredOutput: copyJson(JSON.parse(serialized)), output: [{ type: "text", text: serialized }] };
    }
  }
  const fallback = { truncated: true, note: `输出超过 ${MAX_OUTPUT_BYTES} 字节上限，请缩小 limit/时间范围或保持 summaryOnly=true。`, keys: Object.keys(value) };
  return { structuredOutput: copyJson(fallback), output: [{ type: "text", text: JSON.stringify(fallback) }] };
}

const sanitizeReq = <T extends RequestRecord & { detailAvailable?: boolean }>(r: T): T => { const { error: _e, ...rest } = r; return rest as T; };
const sanitizeTool = (tool: object) => Object.fromEntries(CROSS_THREAD_TOOL_KEYS.flatMap(k => {
  const v = (tool as Record<string, unknown>)[k];
  return v !== undefined ? [[k, v]] : [];
}));
function sanitizeAuditDetail(detail: unknown): Record<string, unknown> {
  const safe: Record<string, unknown> = { detailRedacted: true };
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return safe;
  for (const [k, v] of Object.entries(detail)) {
    if (AUDIT_SAFE_KEYS.has(k) && (typeof v === "number" || typeof v === "boolean" || v === null || (typeof v === "string" && v.length <= 160))) safe[k] = v;
    else if (k === "reason" && typeof v === "string" && SAFE_TOKEN_RE.test(v)) safe.reason = v;
  }
  return safe;
}

export function createOpsExtension(deps: OpsExtensionDeps) {
  const guard = async (tool: string, api: ToolExecutionApi, context: Context,
    work: (selfTurnId: string | undefined) => Promise<{ body: Record<string, unknown>; page?: PageDescriptor }>): Promise<ToolExecutionResult> => {
    let result = "error", selfTurnId: string | undefined;
    try {
      if (!await deps.allowed(api, context)) { result = "denied"; return { isError: true, output: [{ type: "text", text: "ops_denied：仅限主人交互会话读取实例运行状态与诊断数据。" }] }; }
      selfTurnId = await deps.currentTurnId(api, context).catch(() => undefined);
      const out = await work(selfTurnId);
      result = "ok";
      return okResult(out.body, out.page);
    } catch (error) {
      const info = classifyError(error);
      result = info.code ?? info.errorName ?? "ops_query_failed";
      return { isError: true, output: [{ type: "text", text: `ops_error：${result}` }] };
    } finally {
      await deps.audit({ tool, result, ...(selfTurnId ? { turnId: selfTurnId } : {}) }).catch(() => {});
    }
  };

  const healthTool = {
    ...defineTool({
      name: "ops_health",
      description: "Read instance health summary (Bridge, models, MCP, schedules, event sources, sandbox telemetry, and active alerts). For deeper queries use tools.ops_usage, ops_requests, ops_inspect, or ops_logs in codemode.",
      parameters: Type.Object({}, { additionalProperties: false }), structuredOutputSchema: structuredSchema, replay: "safe",
      execute: (_args, api, context) => guard("ops_health", api, context, async () => {
        const [report, activeAlerts] = await Promise.all([healthReport(deps.env), deps.env.REGISTRY.getByName("main").activeAlerts(10).catch(() => [])]);
        return { body: { ...report, activeAlerts } };
      }),
    }),
    callers: ["model", "tools"] as const,
  };

  const codemodeTools = [
    defineTool({
      name: "ops_usage",
      description: "Aggregate model request counts, failures, token usage, estimated cost, and latency over a time window (excludes current turn by default).",
      parameters: Type.Object({
        hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })), thread: Type.Optional(Type.String({ pattern: THREAD_PATTERN })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })), purpose: Type.Optional(PURPOSE_SCHEMA), includeCurrentTurn: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema, replay: "safe",
      execute: (args, api, context) => guard("ops_usage", api, context, async currentTurn => {
        const now = Date.now(), hours = args.hours ?? 24, selfTurnId = !args.includeCurrentTurn ? currentTurn : undefined;
        const data = await deps.env.REQUESTS.getByName("main").usage({ since: now - hours * 3600_000, until: now, thread: args.thread, model: args.model, purpose: args.purpose, excludeTurnId: selfTurnId });
        return { body: { windowHours: hours, ...(selfTurnId ? { excludedTurnId: selfTurnId } : {}), ...data } };
      }),
    }),
    defineTool({
      name: "ops_requests",
      description: "List recent model request records (excludes current turn by default) with optional turn timings; non-owner records are automatically redacted.",
      parameters: Type.Object({
        hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })), thread: Type.Optional(Type.String({ pattern: THREAD_PATTERN })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })), status: Type.Optional(STATUS_SCHEMA), purpose: Type.Optional(PURPOSE_SCHEMA),
        turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), includeCurrentTurn: Type.Optional(Type.Boolean()),
        includeTimings: Type.Optional(Type.Boolean()), before: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema, replay: "safe",
      execute: (args, api, context) => guard("ops_requests", api, context, async currentTurn => {
        const now = Date.now(), limit = args.limit ?? 20, selfTurnId = !args.includeCurrentTurn && !args.turnId ? currentTurn : undefined;
        const store = deps.env.REQUESTS.getByName("main");
        const page = await store.list({ since: now - (args.hours ?? 24) * 3600_000, until: now, thread: args.thread, model: args.model, status: args.status, purpose: args.purpose, turnId: args.turnId, excludeTurnId: selfTurnId, before: args.before, limit });
        const timings = args.includeTimings ? await store.recentTurns(args.thread, limit, selfTurnId) : undefined;
        return {
          body: { requests: page.requests.map(r => (r.thread === "owner" ? r : sanitizeReq(r))), ...(page.next !== undefined ? { next: page.next } : {}), ...(selfTurnId ? { excludedTurnId: selfTurnId } : {}), ...(timings ? { timings } : {}) },
          page: { key: "requests", cursorOf: item => (item as { seq?: number }).seq },
        };
      }),
    }),
    defineTool({
      name: "ops_inspect",
      description: "Inspect a single model request (kind='request') or tool call (kind='tool') by ID; non-owner records return redacted summaries only.",
      parameters: Type.Object({ kind: Type.Union([Type.Literal("request"), Type.Literal("tool")]), id: Type.String({ minLength: 1, maxLength: 80 }), summaryOnly: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema, replay: "safe",
      execute: (args, api, context) => guard("ops_inspect", api, context, async () => {
        const store = deps.env.REQUESTS.getByName("main"), reqSummary = args.summaryOnly ?? true;
        if (args.kind === "tool") {
          const head = await store.toolDetail(args.id, true);
          if (!head) return { body: { found: false, kind: "tool", id: args.id } };
          const cross = head.thread !== "owner", raw = reqSummary || cross ? head : (await store.toolDetail(args.id, false)) ?? head;
          return { body: { found: true, kind: "tool", tool: cross ? sanitizeTool(raw) : raw, ...(cross ? { crossThreadRedacted: true } : {}) } };
        }
        const head = await store.detail(args.id, true);
        if (!head) return { body: { found: false, kind: "request", id: args.id } };
        const cross = head.request.thread !== "owner", raw = reqSummary || cross ? head : (await store.detail(args.id, false)) ?? head;
        const detail = cross ? { ...raw, request: sanitizeReq(raw.request), tools: raw.tools.map(sanitizeTool), related: raw.related.map(sanitizeReq) } : raw;
        return { body: { found: true, kind: "request", ...detail, ...(cross ? { crossThreadRedacted: true } : {}) } };
      }),
    }),
    defineTool({
      name: "ops_logs",
      description: "Query structured diagnostic logs (source='diag') or thread audit logs (source='audit').",
      parameters: Type.Object({
        source: Type.Optional(Type.Union([Type.Literal("diag"), Type.Literal("audit")])), hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
        thread: Type.Optional(Type.String({ pattern: THREAD_PATTERN })), level: Type.Optional(Type.Union([Type.Literal("warn"), Type.Literal("error")])),
        subsystem: Type.Optional(SUBSYSTEM_SCHEMA), event: Type.Optional(Type.String({ pattern: EVENT_PATTERN })), code: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
        fingerprint: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })), result: Type.Optional(Type.String({ pattern: EVENT_PATTERN })),
        turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), includeCurrentTurn: Type.Optional(Type.Boolean()),
        before: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema, replay: "safe",
      execute: (args, api, context) => guard("ops_logs", api, context, async currentTurn => {
        const now = Date.now(), since = now - (args.hours ?? 24) * 3600_000, limit = args.limit ?? 20, selfTurnId = !args.includeCurrentTurn && !args.turnId ? currentTurn : undefined;
        if (args.source === "audit") {
          const target = args.thread ?? "owner";
          if (target !== "owner" && !(await deps.env.BRIDGE.getByName("napcat").threadList()).some(t => t.key === target)) return { body: { source: "audit", thread: target, found: false, events: [] } };
          const page = await threadView(deps.env, target).events({ since, kind: args.event, result: args.result, excludeTurnId: target === "owner" ? selfTurnId : undefined, before: args.before, limit }) as unknown as { events: { id: number; at: number; kind: string; detail: unknown }[]; next?: number };
          const cross = target !== "owner";
          return {
            body: { source: "audit", thread: target, found: true, events: cross ? page.events.map(e => ({ ...e, detail: sanitizeAuditDetail(e.detail) })) : page.events, ...(cross ? { crossThreadRedacted: true } : {}), ...(selfTurnId && !cross ? { excludedTurnId: selfTurnId } : {}), ...(page.next !== undefined ? { next: page.next } : {}) },
            page: { key: "events", cursorOf: item => (item as { id?: number }).id },
          };
        }
        const page = await deps.env.REQUESTS.getByName("main").queryLogs({ since, level: args.level, subsystem: args.subsystem as DiagSubsystem | undefined, event: args.event, code: args.code, fingerprint: args.fingerprint, thread: args.thread, turnId: args.turnId, excludeTurnId: selfTurnId, before: args.before, limit });
        return { body: { source: "diag", ...(selfTurnId ? { excludedTurnId: selfTurnId } : {}), ...page }, page: { key: "logs", cursorOf: item => (item as { seq?: number }).seq } };
      }),
    }),
  ].map(tool => ({ ...tool, callers: ["tools"] as const }));

  return defineExtension({ name: "cs.ops", namespace: { name: "runtime-ops", description: "Runtime health, model usage, request traces, and diagnostic or audit logs" }, tools: [healthTool, ...codemodeTools, ...deps.resourceTools ?? []] });
}
