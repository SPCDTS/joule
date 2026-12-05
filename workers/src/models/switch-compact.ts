import type { Api, Context, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { estimateMessageTokens as piEstimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ContextView, Conversation, Harness } from "@earendil-works/pi-durable";
import { withTraceInput } from "../requests/pi-telemetry";
import type { ModelSelection } from "../settings";

/** 切换模型前触发预压缩的最小非系统对话 token 阈值，同时作为切换压缩保留尾部上下文的目标大小。 */
export const SWITCH_KEEP_RECENT_TOKENS = 2_000;

const ASCII_TOKEN_WEIGHT = 0.28;
const NON_ASCII_TOKEN_WEIGHT = 0.85;
const IMAGE_TOKENS = 1_400;
const EFFORTS = new Set<string>(["low", "medium", "high", "xhigh"]);

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

/** 零依赖 CJK-aware token 估算：ASCII 按 ~3.6 chars/token，非 ASCII（中文/Emoji 等）按 0.85 token/char。 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    tokens += text.charCodeAt(i) <= 0x7f ? ASCII_TOKEN_WEIGHT : NON_ASCII_TOKEN_WEIGHT;
  }
  return Math.ceil(tokens);
}

export function estimateMessageTokens(message: Message): number {
  if (message.role === "system") {
    return estimateTextTokens(getSystemMessageText(message))
      + (message.toolsAdded?.length ? estimateTextTokens(safeJson(message.toolsAdded)) : 0)
      + (message.toolsRemoved?.length ? estimateTextTokens(safeJson(message.toolsRemoved)) : 0);
  }
  if (message.role === "user" || message.role === "toolResult") {
    if (typeof message.content === "string") return estimateTextTokens(message.content);
    let tokens = 0;
    for (const block of message.content) {
      tokens += block.type === "text" ? estimateTextTokens(block.text) : IMAGE_TOKENS;
    }
    return tokens;
  }
  let tokens = 0;
  for (const block of message.content) {
    if (block.type === "text") tokens += estimateTextTokens(block.text);
    else if (block.type === "thinking") tokens += estimateTextTokens(block.thinking);
    else tokens += estimateTextTokens(block.name) + estimateTextTokens(safeJson(block.arguments));
  }
  return tokens;
}

function sliceTailByTokens(text: string, minStart: number, maxTokens: number): string {
  if (maxTokens <= 0 || minStart >= text.length) return "";
  let tokens = 0;
  let start = text.length;
  for (let i = text.length - 1; i >= minStart; i--) {
    const weight = text.charCodeAt(i) <= 0x7f ? ASCII_TOKEN_WEIGHT : NON_ASCII_TOKEN_WEIGHT;
    if (tokens + weight > maxTokens) break;
    tokens += weight;
    start = i;
  }
  if (start > minStart && start < text.length) {
    const code = text.charCodeAt(start);
    // 避免从 UTF-16 低代理项中间切断导致产生孤立代理字符。
    if (code >= 0xdc00 && code <= 0xdfff) start++;
  }
  return text.slice(start);
}

/** 从持久化的 AgentDoc 状态还原当前已生效的模型选择，避免 DO 冷启动覆盖原模型而跳过切模前压缩。 */
export function selectionFromAgent(
  state: { model?: { provider: string; modelId: string }; thinkingLevel: string },
  fallback: ModelSelection,
): { selection: ModelSelection; persisted: boolean } {
  if (!state.model) return { selection: fallback, persisted: false };
  const reasoningEffort = EFFORTS.has(state.thinkingLevel) ? state.thinkingLevel as NonNullable<ModelSelection["reasoningEffort"]> : undefined;
  return {
    persisted: true,
    selection: {
      provider: state.model.provider,
      id: state.model.modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
  };
}

function isCutCandidate(contributions: ContextView["contributions"], index: number): boolean {
  const first = contributions[index]?.[0];
  if (first?.role === "assistant") return true;
  if (first?.role !== "user") return false;
  let calls = new Set<string>();
  for (let before = index - 1; before >= 0; before--) {
    const assistant = contributions[before]?.findLast(message => message.role === "assistant");
    if (!assistant || assistant.role !== "assistant") continue;
    calls = new Set(assistant.content.flatMap(content => content.type === "toolCall" ? [content.id] : []));
    break;
  }
  if (calls.size === 0) return true;
  for (let after = index; after < contributions.length; after++) {
    const list = contributions[after]!;
    for (let position = 0; position < list.length; position++) {
      const message = list[position]!;
      if (message.role === "assistant" && (after > index || position > 0)) return true;
      if (message.role === "toolResult" && calls.has(message.toolCallId)) return false;
    }
  }
  return true;
}

function hasDialogueBefore(contributions: ContextView["contributions"], start: number, cut: number): boolean {
  for (let i = start; i < cut; i++) {
    if (contributions[i]!.some(msg => msg.role !== "system")) return true;
  }
  return false;
}

function simulateSelectCut(
  contributions: ContextView["contributions"],
  start: number,
  candidates: readonly number[],
  keepRecentTokens: number,
): number | undefined {
  let kept = 0;
  let cut: number | undefined;
  for (let index = contributions.length - 1; index >= start; index--) {
    for (const message of contributions[index]!) kept += piEstimateMessageTokens(message);
    if (kept < keepRecentTokens) continue;
    cut = candidates.find(candidate => candidate >= index) ?? candidates.at(-1);
    break;
  }
  if (cut === undefined) return undefined;
  return hasDialogueBefore(contributions, start, cut) ? cut : undefined;
}

/**
 * 基于 CJK-aware 估算从尾部定位切模预压缩应保留的目标切点，并将其换算为 pi-durable
 * `selectCut` 使用的 `pi-ai` 口径 `keepRecentTokens`，避免中文 2,353～7,000 字区间空跑。
 */
export function planSwitchCompaction(
  view: ContextView,
  targetKeepRecentTokens = SWITCH_KEEP_RECENT_TOKENS,
): { cut: number; keepRecentTokens: number } | undefined {
  const { contributions } = view;
  const start = view.head === undefined ? 0 : 1;
  let dialogueTokens = 0;
  let nonSystemEntries = 0;
  const candidates: number[] = [];
  for (let i = start; i < contributions.length; i++) {
    if (isCutCandidate(contributions, i)) candidates.push(i);
    let hasDialogue = false;
    for (const msg of contributions[i]!) {
      if (msg.role === "system") continue;
      dialogueTokens += estimateMessageTokens(msg);
      hasDialogue = true;
    }
    if (hasDialogue) nonSystemEntries++;
  }
  if (nonSystemEntries < 2 || dialogueTokens <= targetKeepRecentTokens || candidates.length === 0) return undefined;

  let kept = 0;
  let cut: number | undefined;
  for (let index = contributions.length - 1; index >= start; index--) {
    for (const msg of contributions[index]!) {
      if (msg.role === "system") continue;
      kept += estimateMessageTokens(msg);
    }
    if (kept < targetKeepRecentTokens) continue;
    cut = candidates.find(candidate => candidate >= index) ?? candidates.at(-1);
    break;
  }
  if (cut === undefined || !hasDialogueBefore(contributions, start, cut)) {
    cut = candidates.find(candidate => candidate > start && hasDialogueBefore(contributions, start, candidate));
  }
  if (cut === undefined) return undefined;

  const piSuffix = new Array<number>(contributions.length + 1).fill(0);
  for (let i = contributions.length - 1; i >= start; i--) {
    let entryTokens = 0;
    for (const msg of contributions[i]!) entryTokens += piEstimateMessageTokens(msg);
    piSuffix[i] = piSuffix[i + 1]! + entryTokens;
  }

  for (const candidate of candidates) {
    if (candidate < cut) continue;
    const keepRecentTokens = Math.max(1, piSuffix[candidate]!);
    const verifiedCut = simulateSelectCut(contributions, start, candidates, keepRecentTokens);
    if (verifiedCut !== undefined) return { cut: verifiedCut, keepRecentTokens };
  }
  return undefined;
}

const CONVERSATION_OPEN = "<conversation>\n";
const CONVERSATION_CLOSE = "\n</conversation>";
const PRIOR_SUMMARY_RE = /^\[User\]: The conversation history before this point was compacted into the following summary:\n\n<summary>\n[\s\S]*?\n<\/summary>/;
const OMITTED_MARKER = "\n\n[... earlier conversation history omitted to fit summarization context window ...]\n\n";

/**
 * 兜底压缩输入长度：使用 CJK-aware token 估算控制摘要请求总预算，
 * 确保即使原 1M 模型失效改由小窗口模型兜底压缩、或中英文混杂与工具调用参数极大时，摘要请求自身也不会爆窗口。
 */
export function clampCompactionContext(model: Model<Api>, context: Context, options?: SimpleStreamOptions): Context {
  if (model.contextWindow <= 0) return context;
  const reserve = Math.max(options?.maxTokens ?? 0, 16_384) + 4_096;
  const budgetTokens = model.contextWindow - reserve;
  if (budgetTokens <= 4_096) return context;

  let systemTokens = 0;
  for (const msg of context.messages) {
    if (msg.role === "system") {
      systemTokens += estimateTextTokens(getSystemMessageText(msg));
    }
  }
  const promptBudgetTokens = Math.max(2_048, budgetTokens - systemTokens);

  let changed = false;
  const messages = context.messages.map(msg => {
    if (msg.role !== "user" || typeof msg.content === "string") return msg;
    let msgChanged = false;
    const blocks = msg.content.map(block => {
      if (block.type !== "text") return block;
      if (estimateTextTokens(block.text) <= promptBudgetTokens) return block;
      const openIdx = block.text.indexOf(CONVERSATION_OPEN);
      const closeIdx = block.text.lastIndexOf(CONVERSATION_CLOSE);
      if (openIdx < 0 || closeIdx <= openIdx + CONVERSATION_OPEN.length) {
        changed = true;
        msgChanged = true;
        return { ...block, text: sliceTailByTokens(block.text, 0, promptBudgetTokens) };
      }
      const prefix = block.text.slice(0, openIdx + CONVERSATION_OPEN.length);
      const suffix = block.text.slice(closeIdx);
      const body = block.text.slice(openIdx + CONVERSATION_OPEN.length, closeIdx);
      const bodyBudgetTokens = promptBudgetTokens
        - estimateTextTokens(prefix)
        - estimateTextTokens(suffix)
        - estimateTextTokens(OMITTED_MARKER);
      if (bodyBudgetTokens <= 512) return block;

      const priorMatch = PRIOR_SUMMARY_RE.exec(body);
      const priorTokens = priorMatch ? estimateTextTokens(priorMatch[0]) : 0;
      const headSummary = priorMatch && priorTokens <= Math.floor(bodyBudgetTokens * 0.35) ? priorMatch[0] : "";
      const headTokens = headSummary ? priorTokens : 0;
      const tailBudgetTokens = bodyBudgetTokens - headTokens;
      let tail = sliceTailByTokens(body, headSummary.length, tailBudgetTokens);
      const boundary = tail.indexOf("\n\n[");
      if (boundary > 0 && boundary < Math.floor(tail.length * 0.25)) tail = tail.slice(boundary + 2);

      changed = true;
      msgChanged = true;
      const clampedBody = headSummary ? `${headSummary}${OMITTED_MARKER}${tail}` : `${OMITTED_MARKER.trimStart()}${tail}`;
      return { ...block, text: `${prefix}${clampedBody}${suffix}` };
    });
    return msgChanged ? { ...msg, content: blocks } : msg;
  });

  return changed ? { ...context, messages } : context;
}

/** pi-durable 的会话配置：推理强度对应 thinkingLevel，没设时清掉，回到模型默认。 */
export const modelChange = (selection: ModelSelection) => ({
  model: { provider: selection.provider, modelId: selection.id },
  thinkingLevel: selection.reasoningEffort ?? null,
});

export type SwitchCompactRuntime = {
  harness: Harness;
  root: Conversation;
  selection: ModelSelection;
  switchCompactKeepTokens?: number;
  clearTraceBinding(): void;
};

export type SwitchCompactHooks = {
  onPrimaryCompacted?: (taskId: number, from: ModelSelection, to: ModelSelection) => Promise<void>;
  onPrimaryFailed?: (from: ModelSelection, to: ModelSelection, error?: unknown) => void | Promise<void>;
  onFallbackCompacted?: (taskId: number, to: ModelSelection) => Promise<void>;
  onFallbackFailed?: (error: unknown) => void | Promise<void>;
};

export async function isModelCallable(
  models: Pick<Models, "getModel" | "checkAuth">,
  selection: ModelSelection,
): Promise<boolean> {
  return Boolean(models.getModel(selection.provider, selection.id))
    && Boolean(await models.checkAuth(selection.provider).catch(() => false));
}

async function runSwitchCompact(
  runtime: SwitchCompactRuntime,
  keepRecentTokens: number,
): Promise<{ status: "compacted" | "noop" | "failed"; taskId: number }> {
  runtime.switchCompactKeepTokens = keepRecentTokens;
  runtime.clearTraceBinding();
  try {
    const task = await withTraceInput(`compact:${crypto.randomUUID()}`, () => runtime.root.compact(undefined, BACKGROUND_CONTEXT));
    const done = await runtime.harness.waitForTask(task, BACKGROUND_CONTEXT);
    if (done.state.status === "terminal" && done.state.outcome.status === "completed") {
      const subId = done.state.outcome.result.submissionId;
      if (subId !== undefined) {
        await (await runtime.harness.submission(subId, BACKGROUND_CONTEXT))?.wait(BACKGROUND_CONTEXT);
        return { status: "compacted", taskId: Number(task) };
      }
      return { status: "noop", taskId: Number(task) };
    }
    return { status: "failed", taskId: Number(task) };
  } finally {
    runtime.switchCompactKeepTokens = undefined;
  }
}

export async function compactAndSwitchModel(
  runtime: SwitchCompactRuntime,
  models: () => Pick<Models, "getModel" | "checkAuth">,
  selection: ModelSelection,
  keepRecentTokens: number,
  hooks: SwitchCompactHooks = {},
): Promise<void> {
  const from = runtime.selection;
  let settled = false;
  if (await isModelCallable(models(), from)) {
    let failed: { error?: unknown } | undefined;
    try {
      const res = await runSwitchCompact(runtime, keepRecentTokens);
      settled = res.status !== "failed";
      if (res.status === "compacted") await hooks.onPrimaryCompacted?.(res.taskId, from, selection);
      else if (res.status === "failed") failed = {};
    } catch (error) {
      failed = { error };
    }
    if (failed) await hooks.onPrimaryFailed?.(from, selection, failed.error);
  }
  await runtime.root.configure(modelChange(selection), BACKGROUND_CONTEXT);
  runtime.selection = selection;
  if (!settled && await isModelCallable(models(), selection)) {
    try {
      const res = await runSwitchCompact(runtime, keepRecentTokens);
      if (res.status === "compacted") await hooks.onFallbackCompacted?.(res.taskId, selection);
    } catch (error) {
      await hooks.onFallbackFailed?.(error);
    }
  }
}
