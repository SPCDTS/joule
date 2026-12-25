import type { Api, Context, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { estimateMessageTokens as piEstimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ContextView, Conversation, Harness } from "@earendil-works/pi-durable";
import type { ModelSelection } from "../settings";

const DEFAULT_KEEP_RECENT_TOKENS = 20_000, ASCII_W = 0.28, NON_ASCII_W = 0.85, IMAGE_TOKENS = 1_400;
export const DEFAULT_SWITCH_COMPACT_TIMEOUT_MS = 60_000;
const ABORT_SETTLE_WAIT_MS = 1_500;
export const BYTE_COMPACT_THRESHOLD_BYTES = 12 * 1024 * 1024;
export const BYTE_COMPACT_KEEP_RECENT_BYTES = 4 * 1024 * 1024;
const EFFORTS = new Set<string>(["low", "medium", "high", "xhigh"]);
const safeJson = (v: unknown): string => { try { return JSON.stringify(v) ?? "undefined"; } catch { return "[unserializable]"; } };

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let t = 0;
  for (let i = 0; i < text.length; i++) t += text.charCodeAt(i) <= 0x7f ? ASCII_W : NON_ASCII_W;
  return Math.ceil(t);
}
function estimateMessageTokens(m: Message): number {
  if (m.role === "system") return estimateTextTokens(getSystemMessageText(m)) + (m.toolsAdded?.length ? estimateTextTokens(safeJson(m.toolsAdded)) : 0) + (m.toolsRemoved?.length ? estimateTextTokens(safeJson(m.toolsRemoved)) : 0);
  if (m.role === "user" || m.role === "toolResult") {
    if (typeof m.content === "string") return estimateTextTokens(m.content);
    let t = 0; for (const b of m.content) t += b.type === "text" ? estimateTextTokens(b.text) : IMAGE_TOKENS; return t;
  }
  let t = 0;
  for (const b of m.content) t += b.type === "text" ? estimateTextTokens(b.text) : b.type === "thinking" ? estimateTextTokens(b.thinking) : estimateTextTokens(b.name) + estimateTextTokens(safeJson(b.arguments));
  return t;
}
const utf8Bytes = (value: string) => Buffer.byteLength(value, "utf8");
function estimateJsonValueBytes(value: unknown): number {
  if (typeof value === "string") return utf8Bytes(value) + 2;
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (value === null || value === undefined) return 4;
  if (Array.isArray(value)) return 2 + value.reduce((total, item) => total + estimateJsonValueBytes(item) + 1, 0);
  if (typeof value === "object") return 2 + Object.entries(value).reduce((total, [key, item]) => total + utf8Bytes(key) + 3 + estimateJsonValueBytes(item) + 1, 0);
  return 4;
}
export function estimateMessageBytes(message: Message): number {
  let bytes = 48;
  if (message.role === "system") {
    bytes += utf8Bytes(getSystemMessageText(message));
    bytes += estimateJsonValueBytes(message.toolsAdded) + estimateJsonValueBytes(message.toolsRemoved);
  } else if (message.role === "user" || message.role === "toolResult") {
    if (typeof message.content === "string") bytes += utf8Bytes(message.content);
    else for (const block of message.content) bytes += 24 + (block.type === "text" ? utf8Bytes(block.text) : block.data.length);
  } else {
    for (const block of message.content) {
      bytes += 24;
      if (block.type === "text") bytes += utf8Bytes(block.text);
      else if (block.type === "thinking") bytes += utf8Bytes(block.thinking);
      else bytes += utf8Bytes(block.name) + utf8Bytes(block.id) + estimateJsonValueBytes(block.arguments);
    }
  }
  return bytes;
}
export function estimateMessagesBytes(messages: readonly Message[]): number {
  return messages.reduce((total, message) => total + estimateMessageBytes(message), 16);
}
export function estimateContextBytes(view: ContextView): number {
  return view.contributions.reduce((total, contribution) => total + contribution.reduce((sum, message) => sum + estimateMessageBytes(message), 0) + 16, 0);
}
function sliceTailByTokens(text: string, minStart: number, maxTokens: number): string {
  if (maxTokens <= 0 || minStart >= text.length) return "";
  let tokens = 0, start = text.length;
  for (let i = text.length - 1; i >= minStart; i--) { const w = text.charCodeAt(i) <= 0x7f ? ASCII_W : NON_ASCII_W; if (tokens + w > maxTokens) break; tokens += w; start = i; }
  if (start > minStart && start < text.length) { const c = text.charCodeAt(start); if (c >= 0xdc00 && c <= 0xdfff) start++; }
  return text.slice(start);
}
export function selectionFromAgent(state: { model?: { provider: string; modelId: string }; thinkingLevel: string }, fallback: ModelSelection): { selection: ModelSelection; persisted: boolean } {
  if (!state.model) return { selection: fallback, persisted: false };
  const reasoningEffort = EFFORTS.has(state.thinkingLevel) ? state.thinkingLevel as NonNullable<ModelSelection["reasoningEffort"]> : undefined;
  return { persisted: true, selection: { provider: state.model.provider, id: state.model.modelId, ...(reasoningEffort ? { reasoningEffort } : {}) } };
}
function isCutCandidate(contributions: ContextView["contributions"], index: number): boolean {
  const first = contributions[index]?.[0];
  if (first?.role === "assistant") return true;
  if (first?.role !== "user") return false;
  let calls = new Set<string>();
  for (let before = index - 1; before >= 0; before--) {
    const a = contributions[before]?.findLast(m => m.role === "assistant");
    if (a?.role === "assistant") { calls = new Set(a.content.flatMap(c => c.type === "toolCall" ? [c.id] : [])); break; }
  }
  if (calls.size === 0) return true;
  for (let after = index; after < contributions.length; after++) {
    const list = contributions[after]!;
    for (let pos = 0; pos < list.length; pos++) {
      const m = list[pos]!;
      if (m.role === "assistant" && (after > index || pos > 0)) return true;
      if (m.role === "toolResult" && calls.has(m.toolCallId)) return false;
    }
  }
  return true;
}
const hasDialogueBefore = (c: ContextView["contributions"], start: number, cut: number) => c.slice(start, cut).some(list => list.some(m => m.role !== "system"));
function simulateSelectCut(contributions: ContextView["contributions"], start: number, candidates: readonly number[], keepRecentTokens: number): number | undefined {
  let kept = 0, cut: number | undefined;
  for (let i = contributions.length - 1; i >= start; i--) {
    for (const m of contributions[i]!) kept += piEstimateMessageTokens(m);
    if (kept < keepRecentTokens) continue;
    cut = candidates.find(c => c >= i) ?? candidates.at(-1); break;
  }
  return cut !== undefined && hasDialogueBefore(contributions, start, cut) ? cut : undefined;
}
export function planByteCompaction(view: ContextView, thresholdBytes = BYTE_COMPACT_THRESHOLD_BYTES, keepRecentBytes = BYTE_COMPACT_KEEP_RECENT_BYTES): { shouldCompact: boolean; totalBytes: number; keepRecentTokens?: number } {
  const { contributions } = view, totalBytes = estimateContextBytes(view), start = view.head === undefined ? 0 : 1;
  if (totalBytes < thresholdBytes) return { shouldCompact: false, totalBytes };
  const candidates: number[] = [];
  for (let i = start; i < contributions.length; i++) if (isCutCandidate(contributions, i)) candidates.push(i);
  if (!candidates.length) return { shouldCompact: false, totalBytes };
  let bytes = 0, boundary: number | undefined;
  for (let i = contributions.length - 1; i >= start; i--) {
    for (const message of contributions[i]!) bytes += estimateMessageBytes(message);
    if (bytes >= keepRecentBytes) { boundary = i; break; }
  }
  if (boundary === undefined) return { shouldCompact: false, totalBytes };
  const cut = candidates.find(candidate => candidate >= boundary) ?? candidates.at(-1);
  if (cut === undefined || !hasDialogueBefore(contributions, start, cut)) return { shouldCompact: false, totalBytes };
  let tailTokens = 0;
  for (let i = cut; i < contributions.length; i++) for (const message of contributions[i]!) tailTokens += piEstimateMessageTokens(message);
  const keepRecentTokens = Math.max(1, tailTokens);
  if (simulateSelectCut(contributions, start, candidates, keepRecentTokens) === undefined) return { shouldCompact: false, totalBytes };
  return { shouldCompact: true, totalBytes, keepRecentTokens };
}
export function shouldSwitchCompact(view: ContextView, keepRecentTokens = DEFAULT_KEEP_RECENT_TOKENS): boolean {
  const { contributions } = view, start = view.head === undefined ? 0 : 1, candidates: number[] = [];
  for (let i = start; i < contributions.length; i++) if (isCutCandidate(contributions, i)) candidates.push(i);
  return simulateSelectCut(contributions, start, candidates, keepRecentTokens) !== undefined;
}
const CONVERSATION_OPEN = "<conversation>\n", CONVERSATION_CLOSE = "\n</conversation>";
const PRIOR_SUMMARY_RE = /^\[User\]: The conversation history before this point was compacted into the following summary:\n\n<summary>\n[\s\S]*?\n<\/summary>/;
const OMITTED_MARKER = "\n\n[... earlier conversation history omitted to fit summarization context window ...]\n\n";
const LEGACY_SYSTEM_MARKER = "You are a context summarization assistant.";
const TIGHT_SYSTEM_NOTE = "\n\nConciseness requirement: produce a tight checkpoint under 1,500 words (<= 5,000 characters). Retire resolved steps, redundant logs, and superseded plans instead of accumulating them.";
const LEGACY_FOLD_SENTENCE = "If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.";
const TIGHT_FOLD_SENTENCE = "If the conversation starts with an earlier summary, retain ONLY active goals, durable decisions, pending work, and critical context; drop resolved substeps, obsolete errors, and redundant chatter so the summary converges instead of expanding.";
const LEGACY_KEEP_SENTENCE = "Keep each section concise. Preserve exact file paths, function names, and error messages.";
const TIGHT_KEEP_SENTENCE = "Keep each section dense and under 5,000 characters (~2,200 tokens) total. Use brief bullets; preserve exact file paths, function names, and active error messages; do not copy long outputs verbatim.";

export function clampCompactionContext(model: Model<Api>, context: Context, options?: SimpleStreamOptions): Context {
  const budgetTokens = model.contextWindow > 0 ? model.contextWindow - (Math.max(options?.maxTokens ?? 0, 16_384) + 4_096) : 0;
  let systemTokens = 0;
  if (budgetTokens > 4_096) for (const msg of context.messages) if (msg.role === "system") systemTokens += estimateTextTokens(getSystemMessageText(msg));
  const promptBudget = budgetTokens > 4_096 ? Math.max(2_048, budgetTokens - systemTokens) : Number.POSITIVE_INFINITY;
  let changed = false;
  const messages = context.messages.map(msg => {
    if (msg.role !== "user" || typeof msg.content === "string") return msg;
    let msgChanged = false;
    const blocks = msg.content.map(block => {
      if (block.type !== "text") return block;
      const text = block.text;
      if (estimateTextTokens(text) <= promptBudget) return block;
      const openIdx = text.indexOf(CONVERSATION_OPEN), closeIdx = text.lastIndexOf(CONVERSATION_CLOSE);
      if (openIdx >= 0 && closeIdx > openIdx + CONVERSATION_OPEN.length) {
        const prefix = text.slice(0, openIdx + CONVERSATION_OPEN.length), suffix = text.slice(closeIdx), body = text.slice(openIdx + CONVERSATION_OPEN.length, closeIdx);
        const bodyBudget = promptBudget - estimateTextTokens(prefix) - estimateTextTokens(suffix) - estimateTextTokens(OMITTED_MARKER);
        if (bodyBudget <= 512) return block;
        const priorMatch = PRIOR_SUMMARY_RE.exec(body), priorTokens = priorMatch ? estimateTextTokens(priorMatch[0]) : 0;
        const headSummary = priorMatch && priorTokens <= Math.floor(bodyBudget * 0.35) ? priorMatch[0] : "";
        let tail = sliceTailByTokens(body, headSummary.length, bodyBudget - (headSummary ? priorTokens : 0));
        const boundary = tail.indexOf("\n\n[");
        if (boundary > 0 && boundary < Math.floor(tail.length * 0.25)) tail = tail.slice(boundary + 2);
        changed = true; msgChanged = true;
        return { ...block, text: `${prefix}${headSummary ? `${headSummary}${OMITTED_MARKER}${tail}` : `${OMITTED_MARKER.trimStart()}${tail}`}${suffix}` };
      }
      changed = true; msgChanged = true;
      return { ...block, text: sliceTailByTokens(text, 0, promptBudget) };
    });
    return msgChanged ? { ...msg, content: blocks } : msg;
  });
  return changed ? { ...context, messages } : context;
}

function tightenCompactionText(text: string): string {
  if (!text.includes("The messages above are a conversation to summarize.")) return text;
  let next = text.replace(LEGACY_FOLD_SENTENCE, TIGHT_FOLD_SENTENCE);
  if (next.includes(LEGACY_KEEP_SENTENCE)) next = next.replace(LEGACY_KEEP_SENTENCE, TIGHT_KEEP_SENTENCE);
  else if (!next.includes(TIGHT_KEEP_SENTENCE)) next = `${next}\n\n${TIGHT_KEEP_SENTENCE}`;
  return next;
}

function tightenCompactionContext(context: Context): Context {
  let changed = false;
  const messages = context.messages.map((msg, idx) => {
    if (msg.role === "system" && idx === 0 && typeof msg.content === "string" && msg.content.includes(LEGACY_SYSTEM_MARKER) && !msg.content.includes("Conciseness requirement:")) {
      changed = true;
      return { ...msg, content: `${msg.content}${TIGHT_SYSTEM_NOTE}` };
    }
    if (msg.role === "user" && typeof msg.content !== "string") {
      let msgChanged = false;
      const blocks = msg.content.map(block => {
        if (block.type !== "text") return block;
        const tightened = tightenCompactionText(block.text);
        if (tightened === block.text) return block;
        msgChanged = true; changed = true;
        return { ...block, text: tightened };
      });
      return msgChanged ? { ...msg, content: blocks } : msg;
    }
    return msg;
  });
  return changed ? { ...context, messages } : context;
}

export function prepareCompactionRequest(model: Model<Api>, context: Context, options?: SimpleStreamOptions): { context: Context; options: SimpleStreamOptions } {
  const nextOptions: SimpleStreamOptions = options ? { ...options } : {};
  return { context: clampCompactionContext(model, tightenCompactionContext(context), nextOptions), options: nextOptions };
}

export async function selectCompactionModel(
  models: Pick<Models, "getModel" | "checkAuth">,
  fallback: Model<Api>,
  background: ModelSelection | undefined,
  context: Context,
  options?: SimpleStreamOptions,
): Promise<Model<Api>> {
  if (!background || (background.provider === fallback.provider && background.id === fallback.id)) return fallback;
  const candidate = models.getModel(background.provider, background.id);
  if (!candidate || !await models.checkAuth(background.provider).catch(() => false)) return fallback;
  if (candidate.contextWindow > 0) {
    const prepared = prepareCompactionRequest(candidate, context, options);
    let tokens = 0;
    for (const msg of prepared.context.messages) tokens += estimateMessageTokens(msg);
    const neededOutput = prepared.options.maxTokens ?? 16_384;
    if (tokens + neededOutput + 1_024 > candidate.contextWindow) return fallback;
  }
  return candidate;
}

export const modelChange = (selection: ModelSelection) => ({ model: { provider: selection.provider, modelId: selection.id }, thinkingLevel: selection.reasoningEffort ?? null });
export type SwitchCompactRuntime = { harness: Harness; root: Conversation; selection: ModelSelection; switchCompacting?: boolean; byteCompactKeepTokens?: number; clearTraceBinding(): void };
export type SwitchCompactHooks = {
  onPrimaryCompacted?: (taskId: number, from: ModelSelection, to: ModelSelection) => Promise<void>;
  onPrimaryFailed?: (from: ModelSelection, to: ModelSelection, error?: unknown) => void | Promise<void>;
  onFallbackCompacted?: (taskId: number, to: ModelSelection) => Promise<void>;
  onFallbackFailed?: (error: unknown) => void | Promise<void>;
};
export type SwitchCompactOptions = { timeoutMs?: number };
export const isModelCallable = async (models: Pick<Models, "getModel" | "checkAuth">, selection: ModelSelection): Promise<boolean> =>
  Boolean(models.getModel(selection.provider, selection.id)) && Boolean(await models.checkAuth(selection.provider).catch(() => false));

async function raceTimeout<T>(work: Promise<T>, ms: number): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), ms); });
  try {
    return await Promise.race([work.then(value => ({ timedOut: false as const, value })), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function compactWithTimeout(
  runtime: SwitchCompactRuntime,
  options: { timeoutMs?: number; keepRecentTokens?: number } = {},
): Promise<{ status: "compacted" | "noop" | "failed" | "timed_out"; taskId: number }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SWITCH_COMPACT_TIMEOUT_MS;
  runtime.switchCompacting = true;
  if (options.keepRecentTokens !== undefined) runtime.byteCompactKeepTokens = options.keepRecentTokens;
  runtime.clearTraceBinding();
  try {
    const task = await runtime.root.compact(undefined, BACKGROUND_CONTEXT);
    const donePromise = runtime.harness.waitForTask(task, BACKGROUND_CONTEXT);
    const raced = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? await raceTimeout(donePromise, timeoutMs)
      : { timedOut: false as const, value: await donePromise };
    if (raced.timedOut) {
      await runtime.harness.abortTask(task, BACKGROUND_CONTEXT).catch(() => {});
      await raceTimeout(donePromise.catch(() => {}), ABORT_SETTLE_WAIT_MS);
      return { status: "timed_out", taskId: Number(task) };
    }
    const done = raced.value;
    if (done.state.status === "terminal" && done.state.outcome.status === "completed") {
      const subId = done.state.outcome.result.submissionId;
      if (subId !== undefined) { await (await runtime.harness.submission(subId, BACKGROUND_CONTEXT))?.wait(BACKGROUND_CONTEXT); return { status: "compacted", taskId: Number(task) }; }
      return { status: "noop", taskId: Number(task) };
    }
    return { status: "failed", taskId: Number(task) };
  } finally {
    runtime.switchCompacting = false;
    if (options.keepRecentTokens !== undefined) runtime.byteCompactKeepTokens = undefined;
  }
}
export async function compactAndSwitchModel(
  runtime: SwitchCompactRuntime, models: () => Pick<Models, "getModel" | "checkAuth">,
  selection: ModelSelection, hooks: SwitchCompactHooks = {}, options: SwitchCompactOptions = {},
): Promise<void> {
  const from = runtime.selection, timeoutMs = options.timeoutMs ?? DEFAULT_SWITCH_COMPACT_TIMEOUT_MS;
  let settled = false;
  if (await isModelCallable(models(), from)) {
    let failed: { error?: unknown } | undefined;
    try {
      const res = await compactWithTimeout(runtime, { timeoutMs });
      if (res.status === "timed_out") {
        settled = true;
        failed = { error: new Error("switch_compact_timeout") };
      } else {
        settled = res.status !== "failed";
        if (res.status === "compacted") await hooks.onPrimaryCompacted?.(res.taskId, from, selection);
        else if (res.status === "failed") failed = {};
      }
    } catch (error) { failed = { error }; }
    if (failed) await hooks.onPrimaryFailed?.(from, selection, failed.error);
  }
  await runtime.root.configure(modelChange(selection), BACKGROUND_CONTEXT); runtime.selection = selection;
  if (!settled && await isModelCallable(models(), selection)) {
    try {
      const res = await compactWithTimeout(runtime, { timeoutMs });
      if (res.status === "compacted") await hooks.onFallbackCompacted?.(res.taskId, selection);
      else if (res.status === "timed_out") await hooks.onFallbackFailed?.(new Error("switch_compact_timeout"));
    } catch (error) { await hooks.onFallbackFailed?.(error); }
  }
}
