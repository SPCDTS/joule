import { AsyncLocalStorage } from "node:async_hooks";
import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Message, Model, StreamOptions } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemMessage, getCurrentTools, normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import type { Context as ChordContext } from "@earendil-works/chord/context";
import { defineExtension, GenerationTask, hook, ToolTask, type HookApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { withAlarmWaitObserver } from "../models/alarm";
import { agentSearchOption, hostedSearchSteps } from "../models/hosted-search";
import { boundCompactionResult, prepareCompactionRequest, selectCompactionModel } from "../models/switch-compact";
import type { ModelSelection } from "../settings";
import { logDiag } from "../shared/diagnostics";
import { isRecord } from "../shared/guards";
import { boundedText, containsSecret, errorSummary, redactInPlace, safeText } from "../shared/redact";
import type { ContentBlock, ContextSnapshot, MessagePart, RequestBinding, RequestDetail, RequestRecord, RequestScope, StepItem, StepStatus, SystemPart, SystemSectionBlock, TextPart, ToolCancellationInfo, ToolTrace } from "./types";

const admission = new AsyncLocalStorage<string>();
export const withTraceInput = <T>(id: string, run: () => T): T => admission.run(id, run);

const STEP_STATUSES = new Set<StepStatus>(["pending", "in_progress", "done", "skipped", "failed"]);
const wait = (ms: number) => typeof scheduler !== "undefined" && typeof scheduler.wait === "function" ? scheduler.wait(ms) : new Promise<void>(r => setTimeout(r, ms));
async function retryOnce<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch { await wait(300); return work(); }
}

const blockText = (b: Exclude<Message["content"], string>[number]) =>
  b.type === "text" ? b.text : b.type === "thinking" ? "[推理内容省略]" : b.type === "toolCall"
    ? JSON.stringify({ toolCallId: b.id, name: b.name, arguments: b.arguments }, null, 2) : "[图片内容省略]";
const textOf = (m: Message) => typeof m.content === "string" ? m.content : m.content.map(blockText).join("\n");

function withBlocks(message: Message, part: TextPart, cleanBlocks?: readonly string[]): MessagePart {
  if (typeof message.content === "string") return part;
  let offset = 0;
  const blocks: ContentBlock[] = [];
  for (let i = 0; i < message.content.length && offset < part.text.length; i++) {
    const b = message.content[i]!, t = cleanBlocks ? cleanBlocks[i]! : redactInPlace(blockText(b)).text;
    blocks.push({ kind: b.type, start: offset, end: Math.min(part.text.length, offset + t.length),
      ...(b.type === "toolCall" ? { id: b.id, name: safeText(b.name).slice(0, 120) } : {}) });
    offset += t.length + 1;
  }
  return { ...part, blocks };
}

export const MAX_SYSTEM_SNAPSHOT_CHARS = 256_000;

export function snapshot(input: Context): ContextSnapshot {
  const messages = normalizeContext(input).messages, sysMsg = getCurrentSystemMessage(messages), tools = getCurrentTools(messages);
  const nonSystem = messages.filter(m => m.role !== "system");
  const take = (rawLen: number, clean: string, max: number, left: number): [TextPart, number] => {
    const n = Math.min(left, max);
    return [{ text: clean.slice(0, n), chars: rawLen, truncated: clean.length > n }, left - Math.min(clean.length, n)];
  };
  const rawSystemEntries: { key: string; raw: string }[] = [];
  if (sysMsg) {
    const baseText = contentText(sysMsg.content);
    if (baseText.length > 0) rawSystemEntries.push({ key: "base", raw: baseText });
    for (const [key, value] of Object.entries(sysMsg.sections ?? {})) {
      if (typeof value === "string" && value.length > 0) rawSystemEntries.push({ key, raw: value });
    }
  }
  const hasNamedSections = Boolean(sysMsg?.sections && Object.keys(sysMsg.sections).length > 0);
  const rawSystemLen = rawSystemEntries.length
    ? rawSystemEntries.reduce((sum, entry, idx) => sum + entry.raw.length + (idx > 0 ? 2 : 0), 0)
    : 0;
  const cleanSystemEntries = rawSystemEntries.map(entry => ({
    key: entry.key,
    chars: entry.raw.length,
    clean: redactInPlace(entry.raw).text,
  }));
  const [baseSystemPart] = take(
    rawSystemLen,
    cleanSystemEntries.map(entry => entry.clean).join("\n\n"),
    MAX_SYSTEM_SNAPSHOT_CHARS,
    MAX_SYSTEM_SNAPSHOT_CHARS,
  );
  let sectionBlocks: SystemSectionBlock[] | undefined;
  if (hasNamedSections && cleanSystemEntries.length) {
    sectionBlocks = [];
    let offset = 0;
    for (const entry of cleanSystemEntries) {
      if (offset >= baseSystemPart.text.length) break;
      const end = Math.min(baseSystemPart.text.length, offset + entry.clean.length);
      if (end > offset) sectionBlocks.push({ key: entry.key, start: offset, end, chars: entry.chars });
      offset += entry.clean.length + 2;
    }
  }
  const systemPart: SystemPart = sectionBlocks?.length ? { ...baseSystemPart, sections: sectionBlocks } : baseSystemPart;
  let toolsLeft = 32_000, toolsChars = 0, messagesLeft = 64_000, messagesChars = 0;
  const toolParts: (TextPart & { name: string })[] = [];
  for (let i = 0; i < tools.length; i++) {
    const raw = JSON.stringify(tools[i], null, 2); toolsChars += raw.length;
    if (i < 100) { const [p, n] = take(raw.length, redactInPlace(raw).text, 4_000, toolsLeft); toolsLeft = n; toolParts.push({ name: safeText(tools[i]!.name).slice(0, 120), ...p }); }
  }
  const capturedStart = Math.max(0, nonSystem.length - 100), reversed: ContextSnapshot["messages"] = [];
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const m = nonSystem[i]!, rawText = textOf(m); messagesChars += rawText.length;
    if (i < capturedStart) continue;
    const cleanBlocks = typeof m.content === "string" ? undefined : m.content.map(b => redactInPlace(blockText(b)).text);
    const [p, n] = take(rawText.length, cleanBlocks ? cleanBlocks.join("\n") : redactInPlace(rawText).text, 12_000, messagesLeft);
    messagesLeft = n;
    reversed.push({ role: m.role, ...(m.role === "toolResult" ? { toolName: safeText(m.toolName).slice(0, 120), toolCallId: m.toolCallId, isError: m.isError } : {}), ...withBlocks(m, p, cleanBlocks) });
  }
  const messageParts = reversed.reverse();
  return {
    system: systemPart, messages: messageParts, tools: toolParts, messageCount: nonSystem.length, toolCount: tools.length,
    omittedMessages: nonSystem.length - messageParts.length, chars: { system: rawSystemLen, messages: messagesChars, tools: toolsChars },
    truncated: nonSystem.length > 100 || tools.length > 100 || [systemPart, ...toolParts, ...messageParts].some(p => p.truncated),
  };
}
export const responseSnapshot = (message: AssistantMessage): MessagePart => withBlocks(message, boundedText(textOf(message), 24_000));

function hasCacheMetric(value: unknown, keys: string[]): boolean {
  return !!value && typeof value === "object" && Object.entries(value).some(([k, v]) => (keys.includes(k) && typeof v === "number") || (typeof v === "object" && v !== null && hasCacheMetric(v, keys)));
}
function hasTokenDelta(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const e = event as Record<string, unknown>, type = typeof e.type === "string" ? e.type : "";
  if (["text_delta", "thinking_delta", "toolcall_delta", "response.output_text.delta", "response.reasoning_summary_text.delta", "response.function_call_arguments.delta", "content_block_delta"].includes(type)) return true;
  const delta = (Array.isArray(e.choices) && e.choices[0] && typeof e.choices[0] === "object" ? (e.choices[0] as Record<string, unknown>).delta : undefined) as Record<string, unknown> | undefined;
  if (delta && ((typeof delta.content === "string" && delta.content.length > 0) || (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0))) return true;
  const content = (Array.isArray(e.candidates) && e.candidates[0] && typeof e.candidates[0] === "object" ? (e.candidates[0] as Record<string, unknown>).content : undefined) as Record<string, unknown> | undefined;
  return !!content && Array.isArray(content.parts) && content.parts.some(p => !!p && typeof p === "object" && ((typeof (p as Record<string, unknown>).text === "string" && ((p as Record<string, unknown>).text as string).length > 0) || "functionCall" in p));
}

function streamIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 80 || !/^[\w.-]+(?:\[\d+\][\w.-]*)*$/.test(value)) return;
  return containsSecret(value) ? undefined : value;
}

export function captureModels(
  base: MutableModels,
  env: Env,
  ctx: Pick<DurableObjectState, "waitUntil">,
  scope: RequestScope,
  binding?: () => RequestBinding | undefined,
  searchEnabled?: () => boolean,
  compaction?: { model?: () => ModelSelection | undefined | Promise<ModelSelection | undefined> },
): MutableModels {
  const observe = (model: Model<Api>, context: Context, start: (notice: (e: unknown) => void, res: (r: Parameters<NonNullable<StreamOptions["onResponse"]>>[0]) => void) => AssistantMessageEventStream, purpose = scope.purpose) => {
    const startedAt = Date.now(), requestId = crypto.randomUUID();
    let reported = false, cacheReported = false, cacheWriteReported = false;
    let firstEventAt: number | undefined, firstTokenAt: number | undefined, alarmWaitMs: number | undefined, httpStatus: number | undefined;
    let lastStreamEventType: string | undefined, streamErrorCode: string | undefined, streamErrorType: string | undefined, streamErrorParam: string | undefined;
    let addedOutputItems = 0, doneOutputItems = 0, unsafeStreamCode = false;
    const requestBinding = purpose === "conversation" || purpose === "subagent" || purpose === "compaction" ? binding?.() : undefined;
    const onAlarmWait = (ms: number) => { alarmWaitMs = ms; };
    const stream = withAlarmWaitObserver(onAlarmWait, () => start(event => {
      if (!isRecord(event)) return;
      const now = Date.now();
      firstEventAt ??= now;
      if (firstTokenAt === undefined && hasTokenDelta(event)) firstTokenAt = now;
      const response = isRecord(event.response) ? event.response : undefined;
      if (event.type !== lastStreamEventType) lastStreamEventType = streamIdentifier(event.type);
      if (event.type === "response.output_item.added") addedOutputItems++;
      if (event.type === "response.output_item.done") doneOutputItems++;
      if (event.type === "error" || event.type === "response.failed") {
        const nested = event.type === "response.failed" ? response?.error : event.error;
        const error = isRecord(nested) ? nested : undefined;
        const topCode = streamIdentifier(event.code), nestedCode = streamIdentifier(error?.code);
        streamErrorCode = event.type === "response.failed" ? nestedCode ?? topCode : topCode ?? nestedCode;
        unsafeStreamCode = (event.code != null && !topCode) || (error?.code != null && !nestedCode);
        streamErrorType = streamIdentifier(error?.type) ?? streamIdentifier(event.error_type);
        streamErrorParam = streamIdentifier(event.param) ?? streamIdentifier(error?.param);
      }
      const usage = event.usage ?? response?.usage ?? event.usageMetadata;
      if (usage && typeof usage === "object" && Object.values(usage).some(n => typeof n === "number")) reported = true;
      cacheReported ||= hasCacheMetric(usage, ["cached_tokens", "cache_read_input_tokens", "prompt_cache_hit_tokens", "cacheReadInputTokens", "cacheRead", "cachedContentTokenCount"])
        || hasCacheMetric(event.usageMetadata, ["promptTokenCount"]);
      cacheWriteReported ||= hasCacheMetric(usage, ["cache_creation_input_tokens", "cacheWriteInputTokens", "cacheWrite"]);
    }, res => { httpStatus = res.status; }));
    const terminal = withAlarmWaitObserver(onAlarmWait, () => stream.result()).then(
      result => ({ ok: true as const, result, endedAt: Date.now() }),
      error => ({ ok: false as const, error, endedAt: Date.now() }),
    );
    let initialDetail: RequestDetail | undefined, baseRequest: RequestRecord;
    try {
      const captured = snapshot(context);
      baseRequest = { ...scope, purpose, ...(requestBinding ? { binding: requestBinding } : {}), id: requestId, startedAt, endedAt: null, provider: model.provider, model: model.id,
        status: "running", contextWindow: model.contextWindow, inputTokens: null, outputTokens: null, cacheRead: null, cacheWrite: null, reasoningTokens: null, durationMs: null };
      initialDetail = { request: baseRequest, context: captured };
    } catch (error) {
      logDiag(env, ctx, { event: "request_capture_failed", thread: scope.thread, actor: scope.actor, turnId: requestBinding?.turnId, error });
      return stream;
    }
    const store = env.REQUESTS.getByName("main");
    const saveCompletion = (record: RequestRecord, response?: MessagePart) =>
      retryOnce(() => store.recordCompletion(record, response)).catch(error =>
        logDiag(env, ctx, { event: "request_record_failed", subsystem: "requests", thread: scope.thread, actor: scope.actor, turnId: requestBinding?.turnId, requestId: record.id, error }));
    ctx.waitUntil((async () => {
      const detail = initialDetail;
      initialDetail = undefined;
      if (detail) await retryOnce(() => store.record(detail)).catch(error =>
        logDiag(env, ctx, { event: "request_record_failed", subsystem: "requests", thread: scope.thread, actor: scope.actor, turnId: requestBinding?.turnId, requestId: detail.request.id, error }));
      const outcome = await terminal;
      const firstEventMs = firstEventAt !== undefined ? Math.max(0, firstEventAt - startedAt) : null;
      const ttftMs = firstTokenAt !== undefined ? Math.max(0, firstTokenAt - startedAt) : firstEventMs;
      const streamFailure = (message: string, stopReason?: "error") => {
        const code = streamErrorCode ?? streamErrorType ?? "model_stream_error";
        logDiag(env, ctx, { event: "model_stream_error", subsystem: "requests", requestId, thread: scope.thread, actor: scope.actor,
          turnId: requestBinding?.turnId, code, status: httpStatus, detail: {
            provider: model.provider, model: model.id, httpStatus, stopReason, durationMs: outcome.endedAt - startedAt,
            lastStreamEventType, streamErrorCode, streamErrorType, streamErrorParam, addedOutputItems, doneOutputItems,
            errorSummary: errorSummary(code, httpStatus),
          } });
        const hideMessage = unsafeStreamCode || message.length > 900 || /[{}]|\[\s*["\[]/.test(message);
        const text = hideMessage ? "[上游错误正文已隐藏]" : safeText(message).trim();
        return errorSummary(streamErrorCode && !text.includes(streamErrorCode) ? [text, streamErrorCode].filter(Boolean).join(" · ") : text, httpStatus);
      };
      if (!outcome.ok) {
        const aborted = outcome.error instanceof Error && outcome.error.name === "AbortError";
        const message = outcome.error instanceof Error ? outcome.error.message : typeof outcome.error === "string" ? outcome.error : "";
        await saveCompletion({ ...baseRequest, endedAt: outcome.endedAt, durationMs: outcome.endedAt - startedAt, firstEventMs, ttftMs,
          ...(alarmWaitMs !== undefined ? { alarmWaitMs } : {}), status: aborted ? "aborted" : "error", error: streamFailure(message) });
        return;
      }
      const { result, endedAt } = outcome, u = result.usage;
      const measured = reported || [u.input, u.output, u.cacheRead, u.cacheWrite].some(n => Number.isFinite(n) && n > 0);
      const searches = hostedSearchSteps(result).map(step => ({ ...step, callId: `${baseRequest.id}:${step.item.id}` }));
      if (requestBinding && searches.length) {
        await retryOnce(() => store.recordBatch(searches.map(({ item, callId, startedAt: sAt, endedAt: eAt }) => {
          const { sources, ...action } = item.action ?? {};
          return { id: crypto.randomUUID(), thread: scope.thread, actor: scope.actor, binding: requestBinding, callId, name: "web_search",
            startedAt: sAt, endedAt: eAt, status: (item.status === "completed" ? "done" : item.status === "failed" ? "error" : "interrupted") as "done" | "error" | "interrupted",
            arguments: boundedText(JSON.stringify(action, null, 2)),
            result: boundedText(JSON.stringify({ status: item.status, sources: sources ?? item.sources ?? item.results, page: item.page, error: item.error }, null, 2)) };
        }))).catch(error => logDiag(env, ctx, { event: "tool_trace_failed", subsystem: "requests", thread: scope.thread, actor: scope.actor, turnId: requestBinding.turnId, requestId: baseRequest.id, error }));
      }
      const hasPricing = Boolean(model.cost && (model.cost.input > 0 || model.cost.output > 0 || model.cost.cacheRead > 0 || model.cost.cacheWrite > 0));
      const costUsd = hasPricing && typeof u.cost?.total === "number" && Number.isFinite(u.cost.total) && u.cost.total >= 0 ? u.cost.total : null;
      await saveCompletion({
        ...baseRequest, endedAt, durationMs: endedAt - startedAt, firstEventMs, ttftMs, ...(alarmWaitMs !== undefined ? { alarmWaitMs } : {}),
        status: result.stopReason === "error" ? "error" : result.stopReason === "aborted" ? "aborted" : "done", stopReason: result.stopReason,
        toolCalls: [...searches.map(({ callId }) => ({ id: callId, name: "web_search" })), ...result.content.flatMap(b => b.type === "toolCall" ? [{ id: b.id, name: b.name }] : [])],
        ...(result.stopReason === "error" ? { error: streamFailure(result.errorMessage ?? "", result.stopReason) }
          : result.errorMessage ? { error: errorSummary(result.errorMessage, httpStatus) } : {}),
        ...(measured ? { inputTokens: u.input + u.cacheRead + u.cacheWrite, outputTokens: u.output,
          cacheRead: cacheReported || u.cacheRead > 0 ? u.cacheRead : null, cacheWrite: cacheWriteReported || u.cacheWrite > 0 ? u.cacheWrite : null,
          reasoningTokens: u.reasoning ?? null, costUsd } : {}),
      }, responseSnapshot(result));
    })().catch(error => logDiag(env, ctx, { event: "request_capture_failed", subsystem: "requests", thread: scope.thread, actor: scope.actor, turnId: requestBinding?.turnId, requestId: baseRequest.id, error })));
    return stream;
  };
  const events = (notice: (e: unknown) => void, response: (r: Parameters<NonNullable<StreamOptions["onResponse"]>>[0]) => void, options?: StreamOptions) => ({
    onResponse: async (v: Parameters<NonNullable<StreamOptions["onResponse"]>>[0], m: Model<Api>) => { response(v); await options?.onResponse?.(v, m); },
    onProviderStreamEvent: async (e: unknown, m: Model<Api>) => { notice(e); await options?.onProviderStreamEvent?.(e, m); },
  });
  const search = () => ((scope.purpose === "conversation" || scope.purpose === "subagent") && (searchEnabled ? searchEnabled() : true) ? agentSearchOption : {});
  const stream: MutableModels["stream"] = (m, c, o) => observe(m, c, (n, r) => base.stream<Api>(m, c, { ...o, ...search(), ...events(n, r, o) }));
  const streamSimple: MutableModels["streamSimple"] = (m, c, o) => observe(m, c, (n, r) => base.streamSimple(m, c, { ...o, ...search(), ...events(n, r, o) }));
  const complete: MutableModels["complete"] = (m, c, o) => stream(m, c, o).result();
  const completeSimple: MutableModels["completeSimple"] = async (m, c, o) => {
    const loadBg = compaction?.model;
    const bg = loadBg ? await Promise.resolve(loadBg()).catch(() => undefined) : undefined;
    const target = await selectCompactionModel(base, m, bg, c, o);
    const { context: preparedContext, options: rawPreparedOptions } = prepareCompactionRequest(target, c, o);
    const { apiKey: _crossProviderKey, ...restOptions } = rawPreparedOptions;
    const preparedOptions = target.provider !== m.provider ? restOptions : rawPreparedOptions;
    const result = await observe(
      target,
      preparedContext,
      (n, r) => base.streamSimple(target, preparedContext, { ...preparedOptions, ...events(n, r, preparedOptions) }),
      "compaction",
    ).result();
    return boundCompactionResult(result);
  };
  const overrides = { stream, streamSimple, complete, completeSimple };
  return new Proxy(base, { get(target, key) { if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key); const v = Reflect.get(target, key, target); return typeof v === "function" ? v.bind(target) : v; } });
}

function extractStepsSnapshot(name: string, args: unknown): StepItem[] | undefined {
  if (name !== "update_steps" || !args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const rawSteps = (args as { steps?: unknown }).steps;
  if (!Array.isArray(rawSteps) || rawSteps.length > 12) return undefined;
  const out: StepItem[] = [];
  for (const entry of rawSteps) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const { title, status } = entry as { title?: unknown; status?: unknown };
    if (typeof title !== "string" || typeof status !== "string" || !STEP_STATUSES.has(status as StepStatus)) return undefined;
    const clean = safeText(title).replace(/\s+/g, " ").trim();
    if (!clean) return undefined;
    out.push({ title: clean.slice(0, 120), status: status as StepStatus });
  }
  return out;
}
function extractToolCancellation(result: ToolExecutionResult): ToolCancellationInfo | undefined {
  const d = result.details && typeof result.details === "object" && !Array.isArray(result.details) ? (result.details as Record<string, unknown>).cancellation : undefined;
  if (!d || typeof d !== "object" || Array.isArray(d)) return undefined;
  const r = d as Record<string, unknown>;
  if (typeof r.message !== "string" || typeof r.status !== "string" || (r.confirmation !== "confirmed" && r.confirmation !== "unknown")) return undefined;
  return {
    cancelScheduling: Boolean(r.cancelScheduling),
    abortRequested: Boolean(r.abortRequested),
    confirmation: r.confirmation,
    stage: typeof r.stage === "string" ? r.stage : "executing",
    status: r.status,
    mayHaveSideEffects: Boolean(r.mayHaveSideEffects),
    message: r.message,
    ...(Array.isArray(r.committingIds) ? { committingIds: r.committingIds.filter((v): v is string => typeof v === "string") } : {}),
    ...(Array.isArray(r.committedIds) ? { committedIds: r.committedIds.filter((v): v is string => typeof v === "string") } : {}),
  };
}
function toolResultSnapshot(result: ToolExecutionResult, cancellation?: ToolCancellationInfo) {
  const output = result.output?.map(p => p.type === "text" ? p.text : "[图片内容省略]").join("\n");
  const diagnostics = result.diagnostics?.map(d => d.message).join("\n");
  const rawStructured = result.structuredOutput !== undefined ? result.structuredOutput : cancellation ? { cancellation } : undefined;
  const structured = rawStructured === undefined ? undefined : JSON.stringify(rawStructured, (key, value: unknown) => {
    if (typeof value === "string" && (/^(blob|base64|image_base64|audio_base64)$/i.test(key) || /^data:[^,]*;base64,/i.test(value))) return "[二进制内容省略]";
    if (value && typeof value === "object" && !Array.isArray(value) && ("type" in value && ["image", "audio"].includes(String(value.type)) || "mimeType" in value && ("data" in value || "blob" in value))) return "[二进制或资源内容省略]";
    return value;
  }, 2);
  return { result: boundedText(output || diagnostics || (structured === undefined ? "[工具未提供结果正文]" : "")), ...(structured === undefined ? {} : { structuredResult: boundedText(structured) }) };
}

class ToolSink {
  private readonly queue: ToolTrace[] = [];
  private scheduled = false;
  private draining: Promise<void> | null = null;
  constructor(private readonly env: Env, private readonly ctx: Pick<DurableObjectState, "waitUntil"> | undefined, private readonly thread: string, private readonly actor: string) {}
  enqueue(trace: ToolTrace): void {
    const idx = this.queue.findIndex(item => item.id === trace.id);
    if (idx !== -1) this.queue[idx] = trace;
    else {
      if (this.queue.length >= 128) { const r = this.queue.findIndex(item => item.status === "running"); this.queue.splice(r !== -1 ? r : 0, 1); }
      this.queue.push(trace);
    }
    this.schedule();
  }
  private schedule(): void {
    if (this.scheduled || this.draining) return;
    this.scheduled = true;
    const work = (async () => { try { if (this.queue.length < 16) await Promise.resolve(); } finally { this.scheduled = false; } await this.drain(); })();
    if (this.ctx) this.ctx.waitUntil(work); else void work;
  }
  private drain(): Promise<void> {
    return this.draining ??= (async () => {
      try {
        while (this.queue.length > 0) {
          const chunk = this.queue.splice(0, 16);
          await retryOnce(() => this.env.REQUESTS.getByName("main").recordBatch(chunk))
            .catch(error => logDiag(this.env, this.ctx, { event: "telemetry_flush_failed", subsystem: "requests", thread: this.thread, actor: this.actor, error, detail: { count: chunk.length } }));
        }
      } finally { this.draining = null; if (this.queue.length > 0 && !this.scheduled) this.schedule(); }
    })();
  }
  async flush(): Promise<void> { if (this.scheduled) await Promise.resolve(); while (this.draining || this.queue.length > 0) await (this.draining ?? this.drain()); }
}

export function requestTrace(
  env: Env, ctx: Pick<DurableObjectState, "waitUntil"> | undefined, thread: string,
  resolve: (api: HookApi, context: ChordContext) => Promise<RequestBinding | undefined>, actor = "thread",
) {
  let binding: RequestBinding | undefined;
  const sink = new ToolSink(env, ctx, thread, actor);
  const extension = defineExtension({ name: "cs.request-trace", hooks: [
    hook(GenerationTask, { beforeRequest: async (_req, api, context) => {
      binding = undefined;
      try { binding = await resolve(api, context); } catch (error) { logDiag(env, ctx, { event: "request_binding_failed", thread, actor, error }); }
    } }),
    hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        try {
          const current = await resolve(api, context); if (!current) return;
          const memo = await api.memo("cs.trace", { binding: current, id: crypto.randomUUID(), at: Date.now() }, context);
          const steps = extractStepsSnapshot(call.name, call.arguments);
          sink.enqueue({ id: memo.id, thread, actor, binding: memo.binding, callId: call.id, ...(call.parent ? { parentCallId: call.parent.callId } : {}),
            name: call.name, ...(steps !== undefined ? { steps } : {}), startedAt: memo.at, endedAt: null, status: "running", arguments: boundedText(JSON.stringify(call.arguments, null, 2)) });
        } catch (error) { logDiag(env, ctx, { event: "tool_trace_start_failed", thread, actor, turnId: binding?.turnId, error, detail: { tool: call.name } }); }
      },
      afterTool: async (call, result, api, context) => {
        try {
          const memo = await api.memo<{ binding: RequestBinding; id: string; at: number }>("cs.trace", context); if (!memo) return;
          const details = !result.isError && result.details && typeof result.details === "object" && !Array.isArray(result.details) ? result.details as Record<string, unknown> : undefined;
          const rawDispatch = details && call.name === "subagent" ? details.dispatch : undefined;
          const d = rawDispatch && typeof rawDispatch === "object" && !Array.isArray(rawDispatch) ? rawDispatch as Record<string, unknown> : undefined;
          const dispatch = d && typeof d.actor === "string" && d.actor && typeof d.inputId === "string" && d.inputId ? { actor: d.actor, inputId: d.inputId } : undefined;
          const cancellation = extractToolCancellation(result);
          const abortedDiag = Boolean(cancellation) || Boolean(result.diagnostics?.some(diag => diag.code === "operation_aborted" || diag.code === "aborted"));
          const status = abortedDiag ? "aborted" : result.isError ? "error" : "done";
          const steps = result.isError || abortedDiag ? undefined : extractStepsSnapshot(call.name, call.arguments);
          sink.enqueue({ id: memo.id, thread, actor, binding: memo.binding, callId: call.id, ...(call.parent ? { parentCallId: call.parent.callId } : {}),
            name: call.name, ...(steps !== undefined ? { steps } : {}), ...(dispatch ? { dispatch } : {}), ...(cancellation ? { cancellation } : {}), startedAt: memo.at, endedAt: Date.now(), status,
            arguments: boundedText(JSON.stringify(call.arguments, null, 2)), ...toolResultSnapshot(result, cancellation) });
        } catch (error) { logDiag(env, ctx, { event: "tool_trace_end_failed", thread, actor, turnId: binding?.turnId, error, detail: { tool: call.name } }); }
      },
    }),
  ] });
  return { extension, binding: () => binding, clearBinding: (expectedTurnId?: string) => { if (expectedTurnId === undefined || binding?.turnId === expectedTurnId) binding = undefined; }, sink };
}
