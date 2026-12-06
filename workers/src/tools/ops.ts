import { copyJson } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolRegistration, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { healthReport } from "../admin/health";
import { parseAdminCursor } from "../shared/pagination";
import { threadView } from "../admin/read-views";
import type { ContextInspection } from "../requests/context-types";
import type { Observation } from "../requests/execution-contracts";
import type { AgentTopology } from "../requests/topology";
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
const PURPOSE_SCHEMA = Type.Union([
  Type.Literal("conversation"),
  Type.Literal("background"),
  Type.Literal("subagent"),
  Type.Literal("compaction"),
]);
const STATUS_SCHEMA = Type.Union([
  Type.Literal("running"),
  Type.Literal("done"),
  Type.Literal("error"),
  Type.Literal("aborted"),
  Type.Literal("interrupted"),
]);
const OUTCOME_SCHEMA = Type.Union([
  Type.Literal("error"),
  Type.Literal("running"),
  Type.Literal("done"),
]);
const SUBSYSTEM_SCHEMA = Type.Union([
  Type.Literal("worker"),
  Type.Literal("bridge"),
  Type.Literal("model"),
  Type.Literal("thread"),
  Type.Literal("subagent"),
  Type.Literal("requests"),
  Type.Literal("events"),
  Type.Literal("schedule"),
  Type.Literal("sandbox"),
  Type.Literal("mcp"),
  Type.Literal("memory"),
  Type.Literal("mail"),
  Type.Literal("cua"),
  Type.Literal("admin"),
  Type.Literal("maintenance"),
  Type.Literal("skill"),
]);

type PageDescriptor = {
  key: string;
  keep?: "head" | "tail";
  cursorOf: (item: unknown) => unknown;
};

function clipDeep(value: unknown, maxChars = 6000, maxItems = 100, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length <= maxChars ? value : value.slice(0, maxChars) + `\n[已截断，原长 ${value.length} 字符]`;
  }
  if (typeof value !== "object") return value;
  if (depth >= 8) return "[depth_truncated]";
  if (Array.isArray(value)) return value.slice(0, maxItems).map(item => clipDeep(item, maxChars, maxItems, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = clipDeep(v, maxChars, maxItems, depth + 1);
  return out;
}

function okResult(value: Record<string, unknown>, page?: PageDescriptor): ToolExecutionResult {
  const encoder = new TextEncoder();
  const budgets: readonly [number, number][] = [
    [6000, 100],
    [1200, 40],
    [300, 15],
    [240, 8],
    [200, 4],
    [160, 2],
    [120, 1],
  ];
  const pageOriginal = page && Array.isArray(value[page.key]) ? (value[page.key] as unknown[]) : undefined;
  for (const [maxChars, maxItems] of budgets) {
    const input = page && page.keep === "tail" && pageOriginal && pageOriginal.length > maxItems
      ? { ...value, [page.key]: pageOriginal.slice(-maxItems) }
      : value;
    const candidate = clipDeep(input, maxChars, maxItems) as Record<string, unknown>;
    if (page && pageOriginal && Array.isArray(candidate[page.key])) {
      const clipped = candidate[page.key] as unknown[];
      if (clipped.length < pageOriginal.length) {
        if (clipped.length === 0) continue;
        const cursorItem = page.keep === "tail"
          ? pageOriginal[pageOriginal.length - clipped.length]
          : pageOriginal[clipped.length - 1];
        const cursor = page.cursorOf(cursorItem);
        candidate.truncated = true;
        candidate.returnedCount = clipped.length;
        candidate.totalFetched = pageOriginal.length;
        if (cursor !== undefined) candidate.next = cursor;
        else delete candidate.next;
      }
    }
    const serialized = JSON.stringify(candidate);
    if (encoder.encode(serialized).byteLength <= MAX_OUTPUT_BYTES) {
      const plain = copyJson(JSON.parse(serialized));
      return { structuredOutput: plain, output: [{ type: "text", text: serialized }] };
    }
  }
  const fallback = {
    truncated: true,
    note: `输出超过 ${MAX_OUTPUT_BYTES} 字节上限，已缩减为顶层字段摘要；请缩小 limit/时间范围或保持 summaryOnly=true。`,
    keys: Object.keys(value),
  };
  const serialized = JSON.stringify(fallback);
  return { structuredOutput: copyJson(fallback), output: [{ type: "text", text: serialized }] };
}

function errResult(message: string): ToolExecutionResult {
  return { isError: true, output: [{ type: "text", text: message }] };
}

function sanitizeCrossThreadRequest<T extends RequestRecord & { detailAvailable?: boolean }>(record: T): T {
  const { error: _error, ...rest } = record;
  return rest as T;
}

const CROSS_THREAD_TOOL_KEYS = [
  "id",
  "thread",
  "actor",
  "binding",
  "callId",
  "parentCallId",
  "name",
  "dispatch",
  "startedAt",
  "endedAt",
  "status",
  "detailAvailable",
] as const;

function sanitizeCrossThreadTool<T extends object>(tool: T): Record<string, unknown> {
  const source = tool as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const key of CROSS_THREAD_TOOL_KEYS) {
    if (source[key] !== undefined) safe[key] = source[key];
  }
  return safe;
}

function sanitizeCrossThreadObservation(obs: Observation): Observation {
  const { error: _error, ...rest } = obs;
  return rest;
}

const AUDIT_SAFE_KEYS = new Set(["result", "code", "status", "ms", "server", "tool", "provider", "count", "kind", "action", "turnId"]);

function sanitizeCrossThreadAuditDetail(detail: unknown): Record<string, unknown> {
  const safe: Record<string, unknown> = { detailRedacted: true };
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return safe;
  for (const [key, val] of Object.entries(detail as Record<string, unknown>)) {
    if (AUDIT_SAFE_KEYS.has(key)) {
      if (typeof val === "number" || typeof val === "boolean" || val === null) safe[key] = val;
      else if (typeof val === "string" && val.length <= 160) safe[key] = val;
    } else if (key === "reason" && typeof val === "string" && SAFE_TOKEN_RE.test(val)) {
      safe.reason = val;
    }
  }
  return safe;
}

function sanitizeCrossThreadContextInspection(inspection: ContextInspection): Record<string, unknown> {
  return {
    current: inspection.current,
    previous: inspection.previous,
    analysis: inspection.analysis ? { metrics: inspection.analysis.metrics, items: [] } : null,
    comparison: inspection.comparison
      ? {
          added: [],
          removed: [],
          kept: inspection.comparison.kept,
          addedCount: inspection.comparison.added.length,
          removedCount: inspection.comparison.removed.length,
          reset: inspection.comparison.reset,
          compactionApplied: inspection.comparison.compactionApplied,
        }
      : null,
  };
}

function sanitizeCrossThreadTopology(topology: AgentTopology): AgentTopology {
  return {
    ...topology,
    nodes: topology.nodes.map(node => (
      node.kind === "subagent" && node.thread !== "owner"
        ? { ...node, summary: null, description: null }
        : node
    )),
  };
}

export function createOpsExtension(deps: OpsExtensionDeps) {
  const guard = async (
    tool: string,
    api: ToolExecutionApi,
    context: Context,
    work: (selfTurnId: string | undefined) => Promise<{ body: Record<string, unknown>; page?: PageDescriptor }>,
  ): Promise<ToolExecutionResult> => {
    let result = "error";
    let selfTurnId: string | undefined;
    try {
      if (!await deps.allowed(api, context)) {
        result = "denied";
        return errResult("ops_denied：仅限主人交互会话读取实例运行状态与诊断数据。");
      }
      selfTurnId = await deps.currentTurnId(api, context).catch(() => undefined);
      const out = await work(selfTurnId);
      result = "ok";
      return okResult(out.body, out.page);
    } catch (error) {
      const info = classifyError(error);
      const code = info.code ?? info.errorName ?? "ops_query_failed";
      result = code;
      return errResult(`ops_error：${code}`);
    } finally {
      await deps.audit({ tool, result, ...(selfTurnId ? { turnId: selfTurnId } : {}) }).catch(() => {});
    }
  };

  const healthTool = {
    ...defineTool({
      name: "ops_health",
      description: "查看当前实例整体健康摘要（Bridge 连接、模型状态、MCP 调用健康度、定时任务、外部事件来源、沙箱容器遥测及未关闭告警）。深入查询用量费用、执行根链路、上下文分析、慢请求轨迹、工具调用详情或错误日志请在 codemode 中调用 tools.ops_usage / tools.ops_traces / tools.ops_context / tools.ops_requests / tools.ops_inspect / tools.ops_logs。",
      parameters: Type.Object({}, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema,
      replay: "safe",
      execute: (_args, api, context) => guard("ops_health", api, context, async () => {
        const [report, activeAlerts] = await Promise.all([
          healthReport(deps.env),
          deps.env.REGISTRY.getByName("main").activeAlerts(10).catch(() => []),
        ]);
        return { body: { ...report, activeAlerts } };
      }),
    }),
    callers: ["model", "tools"] as const,
  };

  const codemodeTools = [
    defineTool({
      name: "ops_usage",
      description: "统计指定时间窗内的模型请求量、失败数、输入/输出/缓存/推理 Token、估算费用（costUsd）、平均耗时（avgDuration）、分位耗时与平均首字延迟（avgTtft），默认排除当前回合自身请求。",
      parameters: Type.Object({
        hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720, description: "回溯小时数，默认 24，最大 720（30 天）。" })),
        thread: Type.Optional(Type.String({ pattern: THREAD_PATTERN })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "provider/model，如 google/gemini-3-flash-preview。" })),
        purpose: Type.Optional(PURPOSE_SCHEMA),
        includeCurrentTurn: Type.Optional(Type.Boolean({ description: "是否包含当前正在执行的本回合请求，默认 false。" })),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema,
      replay: "safe",
      execute: (args, api, context) => guard("ops_usage", api, context, async currentTurn => {
        const now = Date.now(), hours = args.hours ?? 24;
        const selfTurnId = !args.includeCurrentTurn ? currentTurn : undefined;
        const data = await deps.env.REQUESTS.getByName("main").usage({
          since: now - hours * 3600_000,
          until: now,
          thread: args.thread,
          model: args.model,
          purpose: args.purpose,
          excludeTurnId: selfTurnId,
        });
        return {
          body: {
            windowHours: hours,
            ...(selfTurnId ? { excludedTurnId: selfTurnId } : {}),
            ...data,
          },
        };
      }),
    }),
    defineTool({
      name: "ops_requests",
      description: "列出近期模型请求记录（默认在 SQL 层排除当前回合自身请求以避免自观测递归），可选附带回合端到端耗时（queueWaitMs、deliveryWaitMs、totalMs）与子任务拓扑；非 owner 会话记录自动脱敏。",
      parameters: Type.Object({
        hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
        thread: Type.Optional(Type.String({ pattern: THREAD_PATTERN })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
        status: Type.Optional(STATUS_SCHEMA),
        purpose: Type.Optional(PURPOSE_SCHEMA),
        turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        includeCurrentTurn: Type.Optional(Type.Boolean({ description: "是否包含当前正在执行的本回合请求，默认 false。" })),
        includeTimings: Type.Optional(Type.Boolean({ description: "是否附带近期回合端到端排队/投递耗时，默认 false。" })),
        includeTopology: Type.Optional(Type.Boolean({ description: "是否附带活跃子 agent 拓扑，默认 false。" })),
        before: Type.Optional(Type.Integer({ minimum: 1 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema,
      replay: "safe",
      execute: (args, api, context) => guard("ops_requests", api, context, async currentTurn => {
        const now = Date.now(), hours = args.hours ?? 24, limit = args.limit ?? 20;
        const selfTurnId = !args.includeCurrentTurn && !args.turnId ? currentTurn : undefined;
        const store = deps.env.REQUESTS.getByName("main");
        const page = await store.list({
          since: now - hours * 3600_000,
          until: now,
          thread: args.thread,
          model: args.model,
          status: args.status,
          purpose: args.purpose,
          turnId: args.turnId,
          excludeTurnId: selfTurnId,
          before: args.before,
          limit,
        });
        const timings = args.includeTimings
          ? await store.recentTurns(args.thread, limit, selfTurnId)
          : undefined;
        const topology = args.includeTopology ? sanitizeCrossThreadTopology(await store.agentTopology()) : undefined;
        const requests = page.requests.map(r => (r.thread === "owner" ? r : sanitizeCrossThreadRequest(r)));
        return {
          body: {
            requests,
            ...(page.next !== undefined ? { next: page.next } : {}),
            ...(selfTurnId ? { excludedTurnId: selfTurnId } : {}),
            ...(timings ? { timings } : {}),
            ...(topology ? { topology } : {}),
          },
          page: { key: "requests", cursorOf: item => (item as { seq?: number }).seq },
        };
      }),
    }),
    defineTool({
      name: "ops_inspect",
      description: "按 ID 查看单次模型请求（kind='request'）或单次工具调用轨迹（kind='tool'）。默认 summaryOnly=true 仅返回结构统计与摘要；非 owner 会话记录强制仅返回摘要并剥离敏感文本。",
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("request"), Type.Literal("tool")]),
        id: Type.String({ minLength: 1, maxLength: 80 }),
        summaryOnly: Type.Optional(Type.Boolean({ description: "默认 true 不展开完整提示词、消息或工具参数/结果正文；非 owner 会话强制为 true。" })),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema,
      replay: "safe",
      execute: (args, api, context) => guard("ops_inspect", api, context, async () => {
        const store = deps.env.REQUESTS.getByName("main");
        const requestedSummary = args.summaryOnly ?? true;
        if (args.kind === "tool") {
          const head = await store.toolDetail(args.id, true);
          if (!head) return { body: { found: false, kind: "tool", id: args.id } };
          const crossThread = head.thread !== "owner";
          const metadataOnly = requestedSummary || crossThread;
          const rawTool = metadataOnly ? head : (await store.toolDetail(args.id, false)) ?? head;
          const tool = crossThread ? sanitizeCrossThreadTool(rawTool) : rawTool;
          return {
            body: {
              found: true,
              kind: "tool",
              tool,
              ...(crossThread ? { crossThreadRedacted: true } : {}),
            },
          };
        }
        const head = await store.detail(args.id, true);
        if (!head) return { body: { found: false, kind: "request", id: args.id } };
        const crossThread = head.request.thread !== "owner";
        const metadataOnly = requestedSummary || crossThread;
        const rawDetail = metadataOnly ? head : (await store.detail(args.id, false)) ?? head;
        const detail = crossThread
          ? {
              ...rawDetail,
              request: sanitizeCrossThreadRequest(rawDetail.request),
              tools: rawDetail.tools.map(t => sanitizeCrossThreadTool(t)),
              related: rawDetail.related.map(r => sanitizeCrossThreadRequest(r)),
            }
          : rawDetail;
        return {
          body: {
            found: true,
            kind: "request",
            ...detail,
            ...(crossThread ? { crossThreadRedacted: true } : {}),
          },
        };
      }),
    }),
    defineTool({
      name: "ops_logs",
      description: "查询实例环形异常/告警诊断日志（source='diag'，默认）或指定已知会话的审计事件日志（source='audit'，如 mcp_call、coding_exec、web_search、media_recall、runtime_ops）。默认排除当前回合日志，非 owner 审计事件详情自动脱敏。",
      parameters: Type.Object({
        source: Type.Optional(Type.Union([Type.Literal("diag"), Type.Literal("audit")])),
        hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
        thread: Type.Optional(Type.String({ pattern: THREAD_PATTERN })),
        level: Type.Optional(Type.Union([Type.Literal("warn"), Type.Literal("error")])),
        subsystem: Type.Optional(SUBSYSTEM_SCHEMA),
        event: Type.Optional(Type.String({ pattern: EVENT_PATTERN, description: "diag 的 event 名或 audit 的 kind 名。" })),
        code: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
        fingerprint: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        result: Type.Optional(Type.String({ pattern: EVENT_PATTERN, description: "仅 source='audit' 时按 detail.result 过滤。" })),
        turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        includeCurrentTurn: Type.Optional(Type.Boolean({ description: "是否包含当前回合产生的日志/审计，默认 false。" })),
        before: Type.Optional(Type.Integer({ minimum: 1 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema,
      replay: "safe",
      execute: (args, api, context) => guard("ops_logs", api, context, async currentTurn => {
        const now = Date.now(), since = now - (args.hours ?? 24) * 3600_000, limit = args.limit ?? 20;
        const selfTurnId = !args.includeCurrentTurn && !args.turnId ? currentTurn : undefined;
        if (args.source === "audit") {
          const target = args.thread ?? "owner";
          if (target !== "owner") {
            const known = (await deps.env.BRIDGE.getByName("napcat").threadList()).some(t => t.key === target);
            if (!known) return { body: { source: "audit", thread: target, found: false, events: [] } };
          }
          const page = await threadView(deps.env, target).events({
            since,
            kind: args.event,
            result: args.result,
            excludeTurnId: target === "owner" ? selfTurnId : undefined,
            before: args.before,
            limit,
          }) as unknown as { events: { id: number; at: number; kind: string; detail: unknown }[]; next?: number };
          const crossThread = target !== "owner";
          const events = crossThread
            ? page.events.map(ev => ({ ...ev, detail: sanitizeCrossThreadAuditDetail(ev.detail) }))
            : page.events;
          return {
            body: {
              source: "audit",
              thread: target,
              found: true,
              events,
              ...(crossThread ? { crossThreadRedacted: true } : {}),
              ...(selfTurnId && !crossThread ? { excludedTurnId: selfTurnId } : {}),
              ...(page.next !== undefined ? { next: page.next } : {}),
            },
            page: { key: "events", cursorOf: item => (item as { id?: number }).id },
          };
        }
        const page = await deps.env.REQUESTS.getByName("main").queryLogs({
          since,
          level: args.level,
          subsystem: args.subsystem as DiagSubsystem | undefined,
          event: args.event,
          code: args.code,
          fingerprint: args.fingerprint,
          thread: args.thread,
          turnId: args.turnId,
          excludeTurnId: selfTurnId,
          before: args.before,
          limit,
        });
        return {
          body: {
            source: "diag",
            ...(selfTurnId ? { excludedTurnId: selfTurnId } : {}),
            ...page,
          },
          page: { key: "logs", cursorOf: item => (item as { seq?: number }).seq },
        };
      }),
    }),
    defineTool({
      name: "ops_traces",
      description: "查询 trace_roots 执行根摘要列表（默认排除当前回合）；传入 root 时返回该执行根的观察明细（observations）与按模型分轮统计（analysis）。非 owner 明细自动剥离 error 自由文本。",
      parameters: Type.Object({
        hours: Type.Optional(Type.Integer({ minimum: 1, maximum: 720 })),
        thread: Type.Optional(Type.String({ pattern: THREAD_PATTERN })),
        root: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
        purpose: Type.Optional(PURPOSE_SCHEMA),
        status: Type.Optional(STATUS_SCHEMA),
        outcome: Type.Optional(OUTCOME_SCHEMA),
        actor: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
        turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        search: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
        onlyIssues: Type.Optional(Type.Boolean()),
        includeCurrentTurn: Type.Optional(Type.Boolean()),
        cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema,
      replay: "safe",
      execute: (args, api, context) => guard("ops_traces", api, context, async currentTurn => {
        const store = deps.env.REQUESTS.getByName("main");
        const cursor = args.cursor ? parseAdminCursor(args.cursor) : undefined;
        if (args.root) {
          const thread = args.thread ?? "owner";
          const crossThread = thread !== "owner";
          const [detail, analysis] = await Promise.all([
            store.agentTraceDetail(thread, args.root, cursor, args.onlyIssues ?? false),
            store.agentTraceAnalysis(thread, args.root),
          ]);
          const observations = crossThread ? detail.observations.map(sanitizeCrossThreadObservation) : detail.observations;
          return {
            body: {
              mode: "detail",
              thread,
              root: args.root,
              observations,
              ...(detail.next !== undefined ? { next: detail.next } : {}),
              analysis,
              ...(crossThread ? { crossThreadRedacted: true } : {}),
            },
            page: {
              key: "observations",
              cursorOf: item => {
                const o = item as Observation;
                return JSON.stringify({ at: o.started, id: `${o.kind}/${o.id}` });
              },
            },
          };
        }
        const now = Date.now(), hours = args.hours ?? 24;
        const selfTurnId = !args.includeCurrentTurn && !args.turnId ? currentTurn : undefined;
        const page = await store.agentTraces({
          since: now - hours * 3600_000,
          until: now,
          thread: args.thread,
          model: args.model,
          purpose: args.purpose,
          status: args.status,
          outcome: args.outcome,
          actor: args.actor,
          turnId: args.turnId,
          search: args.search,
          excludeRoot: selfTurnId,
          cursor,
        });
        return {
          body: {
            mode: "list",
            ...(selfTurnId ? { excludedTurnId: selfTurnId } : {}),
            ...page,
          },
          page: {
            key: "traces",
            cursorOf: item => {
              const t = item as { thread: string; root: string; started: number };
              return JSON.stringify({ at: t.started, id: `${t.thread}/${t.root}` });
            },
          },
        };
      }),
    }),
    defineTool({
      name: "ops_context",
      description: "查看会话上下文时间线指标（默认），或传入 requestId 查看单次模型请求的上下文构成、重置/压缩头与前后轮 diff。非 owner 请求仅保留结构与字数统计，不返回消息/工具条目标签。",
      parameters: Type.Object({
        thread: Type.Optional(Type.String({ pattern: THREAD_PATTERN })),
        actor: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
        requestId: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
        cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
      }, { additionalProperties: false }),
      structuredOutputSchema: structuredSchema,
      replay: "safe",
      execute: (args, api, context) => guard("ops_context", api, context, async () => {
        const store = deps.env.REQUESTS.getByName("main");
        if (args.requestId) {
          const head = await store.requestSnapshot(args.requestId, true);
          if (!head) return { body: { mode: "inspect", found: false, requestId: args.requestId } };
          const inspection = await store.contextInspection(args.requestId);
          if (!inspection) return { body: { mode: "inspect", found: false, requestId: args.requestId } };
          const crossThread = head.request.thread !== "owner";
          return {
            body: {
              mode: "inspect",
              found: true,
              requestId: args.requestId,
              ...(crossThread ? { crossThreadRedacted: true, ...sanitizeCrossThreadContextInspection(inspection) } : inspection),
            },
          };
        }
        const thread = args.thread ?? "owner";
        const actor = args.actor ?? "thread";
        const cursor = args.cursor ? parseAdminCursor(args.cursor) : undefined;
        const timeline = await store.contextTimeline(thread, actor, cursor);
        return {
          body: {
            mode: "timeline",
            thread,
            actor,
            ...timeline,
          },
          page: {
            key: "points",
            keep: "tail",
            cursorOf: item => {
              const p = item as { id: string; startedAt: number };
              return JSON.stringify({ at: p.startedAt, id: p.id });
            },
          },
        };
      }),
    }),
  ].map(tool => ({ ...tool, callers: ["tools"] as const }));

  return defineExtension({
    name: "cs.ops",
    namespace: { name: "runtime-ops", description: "运行状态、用量、执行链路、上下文、诊断日志和沙箱资源管理" },
    tools: [healthTool, ...codemodeTools, ...deps.resourceTools ?? []],
  });
}
