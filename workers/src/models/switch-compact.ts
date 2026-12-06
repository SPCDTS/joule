import type { Api, Context, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { estimateMessageTokens as piEstimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ContextView, Conversation, Harness } from "@earendil-works/pi-durable";
import type { ModelSelection } from "../settings";

const SWITCH_KEEP_RECENT_TOKENS = 2_000, ASCII_W = 0.28, NON_ASCII_W = 0.85, IMAGE_TOKENS = 1_400;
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
const PRIOR_SUMMARY_RE = /^\[User\]: The conversation history before this point was compacted into the following summary:\n\n<summary>\n[\s\S]*?\n<\/summary>/;
const OMITTED_MARKER = "\n\n[... earlier conversation history omitted to fit summarization context window ...]\n\n";
export function clampCompactionContext(model: Model<Api>, context: Context, options?: SimpleStreamOptions): Context {
  if (model.contextWindow <= 0) return context;
  const budgetTokens = model.contextWindow - (Math.max(options?.maxTokens ?? 0, 16_384) + 4_096);
  if (budgetTokens <= 4_096) return context;
  let systemTokens = 0; for (const msg of context.messages) if (msg.role === "system") systemTokens += estimateTextTokens(getSystemMessageText(msg));
  const promptBudget = Math.max(2_048, budgetTokens - systemTokens);
  let changed = false;
  const messages = context.messages.map(msg => {
    if (msg.role !== "user" || typeof msg.content === "string") return msg;
    let msgChanged = false;
    const blocks = msg.content.map(block => {
      if (block.type !== "text" || estimateTextTokens(block.text) <= promptBudget) return block;
      const openIdx = block.text.indexOf(CONVERSATION_OPEN), closeIdx = block.text.lastIndexOf(CONVERSATION_CLOSE);
      if (openIdx < 0 || closeIdx <= openIdx + CONVERSATION_OPEN.length) { changed = true; msgChanged = true; return { ...block, text: sliceTailByTokens(block.text, 0, promptBudget) }; }
      const prefix = block.text.slice(0, openIdx + CONVERSATION_OPEN.length), suffix = block.text.slice(closeIdx), body = block.text.slice(openIdx + CONVERSATION_OPEN.length, closeIdx);
      const bodyBudget = promptBudget - estimateTextTokens(prefix) - estimateTextTokens(suffix) - estimateTextTokens(OMITTED_MARKER);
      if (bodyBudget <= 512) return block;
      const priorMatch = PRIOR_SUMMARY_RE.exec(body), priorTokens = priorMatch ? estimateTextTokens(priorMatch[0]) : 0;
      const headSummary = priorMatch && priorTokens <= Math.floor(bodyBudget * 0.35) ? priorMatch[0] : "";
      let tail = sliceTailByTokens(body, headSummary.length, bodyBudget - (headSummary ? priorTokens : 0));
      const boundary = tail.indexOf("\n\n[");
      if (boundary > 0 && boundary < Math.floor(tail.length * 0.25)) tail = tail.slice(boundary + 2);
      changed = true; msgChanged = true;
      return { ...block, text: `${prefix}${headSummary ? `${headSummary}${OMITTED_MARKER}${tail}` : `${OMITTED_MARKER.trimStart()}${tail}`}${suffix}` };
    });
    return msgChanged ? { ...msg, content: blocks } : msg;
  });
  return changed ? { ...context, messages } : context;
}
export const modelChange = (selection: ModelSelection) => ({ model: { provider: selection.provider, modelId: selection.id }, thinkingLevel: selection.reasoningEffort ?? null });
export type SwitchCompactRuntime = { harness: Harness; root: Conversation; selection: ModelSelection; switchCompactKeepTokens?: number; clearTraceBinding(): void };
export type SwitchCompactHooks = {
  onPrimaryCompacted?: (taskId: number, from: ModelSelection, to: ModelSelection) => Promise<void>;
  onPrimaryFailed?: (from: ModelSelection, to: ModelSelection, error?: unknown) => void | Promise<void>;
  onFallbackCompacted?: (taskId: number, to: ModelSelection) => Promise<void>;
  onFallbackFailed?: (error: unknown) => void | Promise<void>;
};
export const isModelCallable = async (models: Pick<Models, "getModel" | "checkAuth">, selection: ModelSelection): Promise<boolean> =>
  Boolean(models.getModel(selection.provider, selection.id)) && Boolean(await models.checkAuth(selection.provider).catch(() => false));
async function runSwitchCompact(runtime: SwitchCompactRuntime, keepRecentTokens: number): Promise<{ status: "compacted" | "noop" | "failed"; taskId: number }> {
  runtime.switchCompactKeepTokens = keepRecentTokens; runtime.clearTraceBinding();
  try {
    const task = await runtime.root.compact(undefined, BACKGROUND_CONTEXT), done = await runtime.harness.waitForTask(task, BACKGROUND_CONTEXT);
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
  selection: ModelSelection, keepRecentTokens: number, hooks: SwitchCompactHooks = {},
): Promise<void> {
  const from = runtime.selection; let settled = false;
  if (await isModelCallable(models(), from)) {
    let failed: { error?: unknown } | undefined;
    try {
      const res = await runSwitchCompact(runtime, keepRecentTokens); settled = res.status !== "failed";
      if (res.status === "compacted") await hooks.onPrimaryCompacted?.(res.taskId, from, selection);
      else if (res.status === "failed") failed = {};
    } catch (error) { failed = { error }; }
    if (failed) await hooks.onPrimaryFailed?.(from, selection, failed.error);
  }
  await runtime.root.configure(modelChange(selection), BACKGROUND_CONTEXT); runtime.selection = selection;
  if (!settled && await isModelCallable(models(), selection)) {
    try { const res = await runSwitchCompact(runtime, keepRecentTokens); if (res.status === "compacted") await hooks.onFallbackCompacted?.(res.taskId, selection); }
    catch (error) { await hooks.onFallbackFailed?.(error); }
  }
}
