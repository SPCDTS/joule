import { withModelTrace } from "./pi-telemetry";
import type { Api, Context, Model, AssistantMessageEventStream, StreamOptions } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { Env } from "../env";
import { agentSearchOption, clampCompactionContext, hostedSearchSteps, withAlarmWaitObserver } from "../models";
import { argumentPreview } from "./tool-snapshot";
import { snapshot, responseSnapshot, errorSummary, boundedText, type MessagePart } from "./snapshot";
import type { RequestBinding, RequestDetail, RequestRecord, RequestScope } from "./types";
import { classifyError, logDiag } from "../shared/diagnostics";

function hasCacheMetric(value: unknown, keys: string[]): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => keys.includes(key) && typeof item === "number"
    || typeof item === "object" && item !== null && hasCacheMetric(item, keys));
}

async function retryOnce<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    await new Promise(resolve => setTimeout(resolve, 300));
    return await work();
  }
}

function hasTokenDelta(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const e = event as Record<string, unknown>;
  const type = typeof e.type === "string" ? e.type : "";
  if (
    type === "text_delta"
    || type === "thinking_delta"
    || type === "toolcall_delta"
    || type === "response.output_text.delta"
    || type === "response.reasoning_summary_text.delta"
    || type === "response.function_call_arguments.delta"
    || type === "content_block_delta"
  ) {
    return true;
  }
  if (Array.isArray(e.choices) && e.choices[0] && typeof e.choices[0] === "object") {
    const delta = (e.choices[0] as Record<string, unknown>).delta;
    if (delta && typeof delta === "object") {
      const d = delta as Record<string, unknown>;
      if (
        (typeof d.content === "string" && d.content.length > 0)
        || (typeof d.reasoning_content === "string" && d.reasoning_content.length > 0)
        || (Array.isArray(d.tool_calls) && d.tool_calls.length > 0)
      ) return true;
    }
  }
  if (Array.isArray(e.candidates) && e.candidates[0] && typeof e.candidates[0] === "object") {
    const content = (e.candidates[0] as Record<string, unknown>).content;
    if (content && typeof content === "object" && Array.isArray((content as Record<string, unknown>).parts)) {
      const parts = (content as { parts: unknown[] }).parts;
      if (parts.some(p => {
        if (!p || typeof p !== "object") return false;
        const part = p as Record<string, unknown>;
        return (typeof part.text === "string" && part.text.length > 0) || "functionCall" in part;
      })) {
        return true;
      }
    }
  }
  return false;
}

/** 不消费流；终态 Promise 与 Harness 的事件迭代互不争抢。认证选项不进入采集数据。 */
export function captureModels(base: MutableModels, env: Env, ctx: Pick<DurableObjectState, "waitUntil">, scope: RequestScope, binding?: () => RequestBinding | undefined, origin?: (context: Context) => import("./context-source").ContextOrigin | undefined): MutableModels {
  const recordedCatalogs = new Map<string, number>();
  const observe = (model: Model<Api>, context: Context, start: (notice: (event: unknown) => void, response: (res: Parameters<NonNullable<StreamOptions["onResponse"]>>[0]) => void) => AssistantMessageEventStream, purpose = scope.purpose) => {
    const startedAt = Date.now();
    let reported = false;
    let cacheReported = false, cacheWriteReported = false;
    let firstEventAt: number | undefined, firstTokenAt: number | undefined, alarmWaitMs: number | undefined;
    const requestBinding = purpose === "conversation" || purpose === "subagent" || purpose === "compaction" ? binding?.() : undefined;
    let httpStatus: number | undefined;
    const onAlarmWait = (ms: number) => { alarmWaitMs = ms; };
    const requestId = crypto.randomUUID();
    const stream = withModelTrace(requestId, () => withAlarmWaitObserver(onAlarmWait, () => start(event => {
      if (!event || typeof event !== "object") return;
      const now = Date.now();
      firstEventAt ??= now;
      if (firstTokenAt === undefined && hasTokenDelta(event)) firstTokenAt = now;
      const value = event as { usage?: unknown; response?: { usage?: unknown }; usageMetadata?: unknown };
      const usage = value.usage ?? value.response?.usage ?? value.usageMetadata;
      if (usage && typeof usage === "object" && Object.values(usage).some(n => typeof n === "number")) reported = true;
      cacheReported ||= hasCacheMetric(usage, ["cached_tokens", "cache_read_input_tokens", "prompt_cache_hit_tokens", "cacheReadInputTokens", "cacheRead", "cachedContentTokenCount"]);
      // Gemini 的 usageMetadata 在缓存未命中时按 proto3 规则省略 cachedContentTokenCount；回报了 promptTokenCount 即代表已采集到 0 命中。
      cacheReported ||= hasCacheMetric(value.usageMetadata, ["promptTokenCount"]);
      cacheWriteReported ||= hasCacheMetric(usage, ["cache_creation_input_tokens", "cacheWriteInputTokens", "cacheWrite"]);
    }, res => {
      httpStatus = res.status;
    })));
    const terminal = withAlarmWaitObserver(onAlarmWait, () => stream.result()).then(
      result => ({ ok: true as const, result, endedAt: Date.now() }),
      error => ({ ok: false as const, error, endedAt: Date.now() }),
    );
    let initialDetail: RequestDetail | undefined;
    let catalogToSend: import("./codemode-catalog").StoredCodemodeCatalog | undefined;
    let baseRequest: RequestRecord;
    try {
      const currentOrigin = purpose === "conversation" || purpose === "subagent" ? origin?.(context) : undefined;
      const captured = snapshot(context, currentOrigin);
      const catalog = captured.analysis?.metrics.codemode ? currentOrigin?.codemode : undefined;
      if (catalog) {
        const prev = recordedCatalogs.get(catalog.summary.digest);
        if (prev === undefined || startedAt - prev >= 3600_000) catalogToSend = catalog;
      }
      baseRequest = { ...scope, purpose, ...(requestBinding ? { binding: requestBinding } : {}), id: requestId, startedAt, endedAt: null, provider: model.provider, model: model.id,
        status: "running", contextWindow: model.contextWindow, inputTokens: null, outputTokens: null, cacheRead: null, cacheWrite: null,
        reasoningTokens: null, durationMs: null, contextMetrics: captured.analysis?.metrics };
      initialDetail = { request: baseRequest, context: captured };
    } catch (error) {
      logDiag(env, ctx, { event: "request_capture_failed", thread: scope.thread, actor: scope.actor, turnId: requestBinding?.turnId, error });
      return stream;
    }
    const store = env.REQUESTS.getByName("main");
    const saveStart = (value: RequestDetail, codemodeCatalog?: import("./codemode-catalog").StoredCodemodeCatalog) =>
      retryOnce(() => store.record(value, codemodeCatalog)).then(() => {
        if (codemodeCatalog) {
          recordedCatalogs.delete(codemodeCatalog.summary.digest);
          recordedCatalogs.set(codemodeCatalog.summary.digest, startedAt);
          if (recordedCatalogs.size > 32) recordedCatalogs.delete(recordedCatalogs.keys().next().value!);
        }
      }).catch(error => {
        logDiag(env, ctx, { event: "request_record_failed", subsystem: "requests", thread: scope.thread, actor: scope.actor, turnId: requestBinding?.turnId, requestId: value.request.id, error });
      });
    const saveCompletion = (record: RequestRecord, response?: MessagePart) =>
      retryOnce(() => store.recordCompletion(record, response)).catch(error => {
        logDiag(env, ctx, { event: "request_record_failed", subsystem: "requests", thread: scope.thread, actor: scope.actor, turnId: requestBinding?.turnId, requestId: record.id, error });
      });
    ctx.waitUntil((async () => {
      const startDetail = initialDetail;
      const startCatalog = catalogToSend;
      // 开始事件发出后立即释放完整快照与脚本目录，不在流式等待期间钉住 DO 内存。
      initialDetail = undefined;
      catalogToSend = undefined;
      if (startDetail) await saveStart(startDetail, startCatalog);

      const outcome = await terminal;
      const firstEventMs = firstEventAt !== undefined ? Math.max(0, firstEventAt - startedAt) : null;
      const ttftMs = firstTokenAt !== undefined ? Math.max(0, firstTokenAt - startedAt) : firstEventMs;
      if (!outcome.ok) {
        const { error, endedAt } = outcome;
        const aborted = error instanceof Error && error.name === "AbortError";
        const message = error instanceof Error ? error.message : String(error);
        await saveCompletion({
          ...baseRequest,
          endedAt,
          durationMs: endedAt - startedAt,
          firstEventMs,
          ttftMs,
          ...(alarmWaitMs !== undefined ? { alarmWaitMs } : {}),
          status: aborted ? "aborted" : "error",
          error: errorSummary(message, httpStatus),
        });
        return;
      }

      const { result, endedAt } = outcome, u = result.usage;
      const measured = reported || [u.input, u.output, u.cacheRead, u.cacheWrite].some(n => Number.isFinite(n) && n > 0);
      // 上游调用 ID 只用于协议回放；管理页在一次模型请求内关联搜索。
      const searches = hostedSearchSteps(result).map(step => ({ ...step, callId: `${baseRequest.id}:${step.item.id}` }));
      if (requestBinding && searches.length) {
        const searchItems = searches.map(({ item, callId, startedAt, endedAt }) => {
          const { sources, ...action } = item.action ?? {};
          const searchResult = { status: item.status, sources: sources ?? item.sources ?? item.results, page: item.page, error: item.error };
          return {
            kind: "tool" as const,
            trace: {
              id: crypto.randomUUID(),
              thread: scope.thread,
              actor: scope.actor,
              binding: requestBinding,
              callId,
              name: "web_search",
              startedAt,
              endedAt,
              argumentPreview: argumentPreview(action),
              status: (item.status === "completed" ? "done" : item.status === "failed" ? "error" : "interrupted") as "done" | "error" | "interrupted",
              arguments: boundedText(JSON.stringify(action, null, 2)),
              result: boundedText(JSON.stringify(searchResult, null, 2)),
            },
          };
        });
        await retryOnce(() => store.recordBatch(searchItems))
          .catch(error => logDiag(env, ctx, { event: "tool_trace_failed", subsystem: "requests", thread: scope.thread, actor: scope.actor, turnId: requestBinding.turnId, requestId: baseRequest.id, error }));
      }
      const hasPricing = Boolean(model.cost && (model.cost.input > 0 || model.cost.output > 0 || model.cost.cacheRead > 0 || model.cost.cacheWrite > 0));
      const costTotal = u.cost?.total;
      const costUsd = hasPricing && typeof costTotal === "number" && Number.isFinite(costTotal) && costTotal >= 0 ? costTotal : null;
      await saveCompletion({
        ...baseRequest,
        endedAt,
        durationMs: endedAt - startedAt,
        firstEventMs,
        ttftMs,
        ...(alarmWaitMs !== undefined ? { alarmWaitMs } : {}),
        status: result.stopReason === "error" ? "error" : result.stopReason === "aborted" ? "aborted" : "done",
        stopReason: result.stopReason,
        toolCalls: [...searches.map(({ callId }) => ({ id: callId, name: "web_search" })),
          ...result.content.flatMap(block => block.type === "toolCall" ? [{ id: block.id, name: block.name }] : [])],
        ...(result.errorMessage ? { error: errorSummary(result.errorMessage, httpStatus) } : {}),
        ...(measured ? { inputTokens: u.input + u.cacheRead + u.cacheWrite, outputTokens: u.output,
          cacheRead: cacheReported || u.cacheRead > 0 ? u.cacheRead : null, cacheWrite: cacheWriteReported || u.cacheWrite > 0 ? u.cacheWrite : null,
          reasoningTokens: u.reasoning ?? null, costUsd } : {}),
      }, responseSnapshot(result));
    })().catch(error => { logDiag(env, ctx, { event: "request_capture_failed", subsystem: "requests", thread: scope.thread, actor: scope.actor, turnId: requestBinding?.turnId, requestId: baseRequest.id, error }); }));
    return stream;
  };
  const events = (notice: (event: unknown) => void, response: (res: Parameters<NonNullable<StreamOptions["onResponse"]>>[0]) => void, options?: StreamOptions) => ({
    onResponse: async (value: Parameters<NonNullable<StreamOptions["onResponse"]>>[0], model: Model<Api>) => { response(value); await options?.onResponse?.(value, model); },
    onProviderStreamEvent: async (event: unknown, model: Model<Api>) => { notice(event); await options?.onProviderStreamEvent?.(event, model); } });
  const search = scope.purpose === "conversation" || scope.purpose === "subagent" ? agentSearchOption : {};
  const stream: MutableModels["stream"] = (m, c, o) => observe(m, c, (notice, response) => base.stream<Api>(m, c, { ...o, ...search, ...events(notice, response, o) }));
  const streamSimple: MutableModels["streamSimple"] = (m, c, o) => observe(m, c, (notice, response) => base.streamSimple(m, c, { ...o, ...search, ...events(notice, response, o) }));
  const complete: MutableModels["complete"] = (m, c, o) => stream(m, c, o).result();
  const completeSimple: MutableModels["completeSimple"] = (m, c, o) => {
    const clamped = clampCompactionContext(m, c, o);
    return observe(m, clamped, (notice, response) => base.streamSimple(m, clamped, { ...o, ...events(notice, response, o) }), "compaction").result();
  };
  const overrides = { stream, streamSimple, complete, completeSimple };
  return new Proxy(base, { get(target, key) {
    if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key);
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
