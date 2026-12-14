import type { Api, AssistantMessage, Context, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { clampThinkingLevel, type Models } from "@earendil-works/pi-ai/models";
import { estimateMessageTokens as piEstimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ContextView, Conversation, Harness } from "@earendil-works/pi-durable";
import type { ModelSelection } from "../settings";

const SWITCH_KEEP_RECENT_TOKENS = 2_000, ASCII_W = 0.28, NON_ASCII_W = 0.85, IMAGE_TOKENS = 1_400;
export const COMPACTION_MAX_OUTPUT_TOKENS = 4_096;
export const COMPACTION_REASONING_MAX_OUTPUT_TOKENS = 6_144;
export const PRIOR_SUMMARY_COMPACTION_BUDGET_TOKENS = 2_000;
export const COMPACTION_MAX_CHARS = 6_000;
export const COMPACTION_SUMMARY_MAX_TOKENS = 2_000;
export const DEFAULT_SWITCH_COMPACT_TIMEOUT_MS = 25_000;
const ABORT_SETTLE_WAIT_MS = 1_500;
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
function sliceTailByTokens(text: string, minStart: number, maxTokens: number): string {
  if (maxTokens <= 0 || minStart >= text.length) return "";
  let tokens = 0, start = text.length;
  for (let i = text.length - 1; i >= minStart; i--) { const w = text.charCodeAt(i) <= 0x7f ? ASCII_W : NON_ASCII_W; if (tokens + w > maxTokens) break; tokens += w; start = i; }
  if (start > minStart && start < text.length) { const c = text.charCodeAt(start); if (c >= 0xdc00 && c <= 0xdfff) start++; }
  return text.slice(start);
}
function sliceHeadByBudget(text: string, maxChars: number, maxTokens: number): string {
  if (maxChars <= 0 || maxTokens <= 0 || !text) return "";
  let tokens = 0, end = 0;
  const charCap = Math.min(text.length, Math.floor(maxChars));
  for (let i = 0; i < charCap; i++) {
    const w = text.charCodeAt(i) <= 0x7f ? ASCII_W : NON_ASCII_W;
    if (Math.ceil(tokens + w) > maxTokens) break;
    tokens += w;
    end = i + 1;
  }
  if (end < text.length && end > 0) { const c = text.charCodeAt(end); if (c >= 0xdc00 && c <= 0xdfff) end--; }
  const nl = text.lastIndexOf("\n", end);
  if (nl >= Math.floor(end * 0.5)) end = nl;
  return text.slice(0, end).trimEnd();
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
export function planSwitchCompaction(view: ContextView, targetKeepRecentTokens = SWITCH_KEEP_RECENT_TOKENS): { cut: number; keepRecentTokens: number } | undefined {
  const { contributions } = view, start = view.head === undefined ? 0 : 1, candidates: number[] = [];
  let dialogueTokens = 0, nonSystemEntries = 0;
  for (let i = start; i < contributions.length; i++) {
    if (isCutCandidate(contributions, i)) candidates.push(i);
    let has = false; for (const msg of contributions[i]!) if (msg.role !== "system") { dialogueTokens += estimateMessageTokens(msg); has = true; }
    if (has) nonSystemEntries++;
  }
  if (nonSystemEntries < 2 || dialogueTokens <= targetKeepRecentTokens || candidates.length === 0) return undefined;
  let kept = 0, cut: number | undefined;
  for (let i = contributions.length - 1; i >= start; i--) {
    for (const msg of contributions[i]!) if (msg.role !== "system") kept += estimateMessageTokens(msg);
    if (kept >= targetKeepRecentTokens) { cut = candidates.find(c => c >= i) ?? candidates.at(-1); break; }
  }
  if (cut === undefined || !hasDialogueBefore(contributions, start, cut)) cut = candidates.find(c => c > start && hasDialogueBefore(contributions, start, c));
  if (cut === undefined) return undefined;
  const piSuffix = new Array<number>(contributions.length + 1).fill(0);
  for (let i = contributions.length - 1; i >= start; i--) piSuffix[i] = piSuffix[i + 1]! + contributions[i]!.reduce((s, m) => s + piEstimateMessageTokens(m), 0);
  for (const cand of candidates) {
    if (cand < cut) continue;
    const keepRecentTokens = Math.max(1, piSuffix[cand]!), verifiedCut = simulateSelectCut(contributions, start, candidates, keepRecentTokens);
    if (verifiedCut !== undefined) return { cut: verifiedCut, keepRecentTokens };
  }
  return undefined;
}
const CONVERSATION_OPEN = "<conversation>\n", CONVERSATION_CLOSE = "\n</conversation>";
const PRIOR_SUMMARY_OPEN = "[User]: The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const PRIOR_SUMMARY_CLOSE = "\n</summary>";
const PRIOR_SUMMARY_RE = /^\[User\]: The conversation history before this point was compacted into the following summary:\n\n<summary>\n[\s\S]*?\n<\/summary>/;
const PRIOR_SUMMARY_TRUNCATED = "\n\n[... earlier summary truncated to prevent compaction bloat ...]";
const OMITTED_MARKER = "\n\n[... earlier conversation history omitted to fit summarization context window ...]\n\n";
const SUMMARY_OUTPUT_TRUNCATED = "\n\n[... summary truncated at compaction budget ...]";
const LEGACY_SYSTEM_MARKER = "You are a context summarization assistant.";
const TIGHT_SYSTEM_NOTE = "\n\nConciseness requirement: produce a tight checkpoint under 1,200 words (<= 3,800 characters). Retire resolved steps, redundant logs, and superseded plans instead of accumulating them.";
const LEGACY_FOLD_SENTENCE = "If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.";
const TIGHT_FOLD_SENTENCE = "If the conversation starts with an earlier summary, retain ONLY active goals, durable decisions, pending work, and critical context; drop resolved substeps, obsolete errors, and redundant chatter so the summary converges instead of expanding.";
const LEGACY_KEEP_SENTENCE = "Keep each section concise. Preserve exact file paths, function names, and error messages.";
const TIGHT_KEEP_SENTENCE = "Keep each section dense and under 3,800 characters (~1,400 tokens) total. Use brief bullets; preserve exact file paths, function names, and active error messages; do not copy long outputs verbatim.";

function clipPriorSummaryBlock(block: string, maxTokens: number): string {
  if (estimateTextTokens(block) <= maxTokens) return block;
  const inner = block.slice(PRIOR_SUMMARY_OPEN.length, block.length - PRIOR_SUMMARY_CLOSE.length);
  const budget = Math.max(256, maxTokens - estimateTextTokens(PRIOR_SUMMARY_OPEN) - estimateTextTokens(PRIOR_SUMMARY_CLOSE) - estimateTextTokens(PRIOR_SUMMARY_TRUNCATED));
  const clipped = sliceHeadByBudget(inner, Number.POSITIVE_INFINITY, budget);
  return `${PRIOR_SUMMARY_OPEN}${clipped}${PRIOR_SUMMARY_TRUNCATED}${PRIOR_SUMMARY_CLOSE}`;
}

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
      let text = block.text;
      const openIdx = text.indexOf(CONVERSATION_OPEN), closeIdx = text.lastIndexOf(CONVERSATION_CLOSE);
      if (openIdx >= 0 && closeIdx > openIdx + CONVERSATION_OPEN.length) {
        const prefix = text.slice(0, openIdx + CONVERSATION_OPEN.length), suffix = text.slice(closeIdx), rawBody = text.slice(openIdx + CONVERSATION_OPEN.length, closeIdx);
        const rawPrior = PRIOR_SUMMARY_RE.exec(rawBody)?.[0];
        const clippedPrior = rawPrior && estimateTextTokens(rawPrior) > PRIOR_SUMMARY_COMPACTION_BUDGET_TOKENS ? clipPriorSummaryBlock(rawPrior, PRIOR_SUMMARY_COMPACTION_BUDGET_TOKENS) : rawPrior;
        const body = clippedPrior && rawPrior && clippedPrior !== rawPrior ? `${clippedPrior}${rawBody.slice(rawPrior.length)}` : rawBody;
        if (body !== rawBody) {
          text = `${prefix}${body}${suffix}`;
          changed = true;
          msgChanged = true;
        }
        if (estimateTextTokens(text) > promptBudget) {
          const bodyBudget = promptBudget - estimateTextTokens(prefix) - estimateTextTokens(suffix) - estimateTextTokens(OMITTED_MARKER);
          if (bodyBudget <= 512) return msgChanged ? { ...block, text } : block;
          const priorMatch = PRIOR_SUMMARY_RE.exec(body), priorTokens = priorMatch ? estimateTextTokens(priorMatch[0]) : 0;
          const headSummary = priorMatch && priorTokens <= Math.floor(bodyBudget * 0.35) ? priorMatch[0] : "";
          let tail = sliceTailByTokens(body, headSummary.length, bodyBudget - (headSummary ? priorTokens : 0));
          const boundary = tail.indexOf("\n\n[");
          if (boundary > 0 && boundary < Math.floor(tail.length * 0.25)) tail = tail.slice(boundary + 2);
          changed = true; msgChanged = true;
          return { ...block, text: `${prefix}${headSummary ? `${headSummary}${OMITTED_MARKER}${tail}` : `${OMITTED_MARKER.trimStart()}${tail}`}${suffix}` };
        }
        return msgChanged ? { ...block, text } : block;
      }
      if (estimateTextTokens(text) <= promptBudget) return block;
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
  const lowest = model.reasoning ? clampThinkingLevel(model, "off") : "off";
  const reasoning: SimpleStreamOptions["reasoning"] = model.reasoning ? (lowest === "off" ? undefined : lowest) : options?.reasoning;
  const outputCap = lowest === "off" ? COMPACTION_MAX_OUTPUT_TOKENS : COMPACTION_REASONING_MAX_OUTPUT_TOKENS;
  const modelCap = model.maxTokens > 0 ? Math.min(outputCap, model.maxTokens) : outputCap;
  const supportsMaxOutputTokens = !(model.compat && "supportsMaxOutputTokens" in model.compat && model.compat.supportsMaxOutputTokens === false);
  const maxTokens = !supportsMaxOutputTokens
    ? options?.maxTokens
    : options?.maxTokens !== undefined && options.maxTokens > 0 ? Math.min(options.maxTokens, modelCap) : modelCap;
  const { reasoning: _inheritedReasoning, ...restOptions } = options ?? {};
  const nextOptions: SimpleStreamOptions = {
    ...restOptions,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
  const clamped = clampCompactionContext(model, tightenCompactionContext(context), nextOptions);
  return { context: clamped, options: nextOptions };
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
    const neededOutput = prepared.options.maxTokens ?? COMPACTION_REASONING_MAX_OUTPUT_TOKENS;
    if (tokens + neededOutput + 1_024 > candidate.contextWindow) return fallback;
  }
  return candidate;
}

export function boundCompactionResult(message: AssistantMessage): AssistantMessage {
  if (message.stopReason !== "stop" || message.content.some(b => b.type === "toolCall")) return message;
  const text = message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
  if (text.length <= COMPACTION_MAX_CHARS && estimateTextTokens(text) <= COMPACTION_SUMMARY_MAX_TOKENS) return message;
  const charBudget = Math.max(512, COMPACTION_MAX_CHARS - SUMMARY_OUTPUT_TRUNCATED.length);
  const tokenBudget = Math.max(256, COMPACTION_SUMMARY_MAX_TOKENS - estimateTextTokens(SUMMARY_OUTPUT_TRUNCATED));
  const bounded = `${sliceHeadByBudget(text, charBudget, tokenBudget)}${SUMMARY_OUTPUT_TRUNCATED}`;
  let replaced = false;
  const content: AssistantMessage["content"] = [];
  for (const block of message.content) {
    if (block.type !== "text") { content.push(block); continue; }
    if (replaced) continue;
    replaced = true;
    content.push({ ...block, text: bounded });
  }
  return { ...message, content };
}

export const modelChange = (selection: ModelSelection) => ({ model: { provider: selection.provider, modelId: selection.id }, thinkingLevel: selection.reasoningEffort ?? null });
export type SwitchCompactRuntime = { harness: Harness; root: Conversation; selection: ModelSelection; switchCompactKeepTokens?: number; clearTraceBinding(): void };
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

async function runSwitchCompact(
  runtime: SwitchCompactRuntime,
  keepRecentTokens: number,
  timeoutMs = DEFAULT_SWITCH_COMPACT_TIMEOUT_MS,
): Promise<{ status: "compacted" | "noop" | "failed" | "timed_out"; taskId: number }> {
  runtime.switchCompactKeepTokens = keepRecentTokens; runtime.clearTraceBinding();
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
  } finally { runtime.switchCompactKeepTokens = undefined; }
}
export async function compactAndSwitchModel(
  runtime: SwitchCompactRuntime, models: () => Pick<Models, "getModel" | "checkAuth">,
  selection: ModelSelection, keepRecentTokens: number, hooks: SwitchCompactHooks = {}, options: SwitchCompactOptions = {},
): Promise<void> {
  const from = runtime.selection, timeoutMs = options.timeoutMs ?? DEFAULT_SWITCH_COMPACT_TIMEOUT_MS;
  let settled = false;
  if (await isModelCallable(models(), from)) {
    let failed: { error?: unknown } | undefined;
    try {
      const res = await runSwitchCompact(runtime, keepRecentTokens, timeoutMs);
      if (res.status === "timed_out") {
        // 超时已中止任务，直接切换模型并依靠 transformMessages / 阈值保护衔接，不再二次阻塞回退模型。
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
      const res = await runSwitchCompact(runtime, keepRecentTokens, timeoutMs);
      if (res.status === "compacted") await hooks.onFallbackCompacted?.(res.taskId, selection);
      else if (res.status === "timed_out") await hooks.onFallbackFailed?.(new Error("switch_compact_timeout"));
    } catch (error) { await hooks.onFallbackFailed?.(error); }
  }
}
