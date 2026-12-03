import type { Api, Context, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import type { ContextView } from "@earendil-works/pi-durable";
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

/** 仅在跨模型（provider 或 model id 变化）且除首部摘要与 system 外的对话超出阈值时执行切模前压缩。 */
export function shouldCompactBeforeSwitch(view: ContextView, current: ModelSelection, next: ModelSelection): boolean {
  if (current.provider === next.provider && current.id === next.id) return false;
  const start = view.head === undefined ? 0 : 1;
  let dialogueTokens = 0;
  let nonSystemEntries = 0;
  for (let i = start; i < view.contributions.length; i++) {
    let hasDialogue = false;
    for (const msg of view.contributions[i]!) {
      if (msg.role === "system") continue;
      dialogueTokens += estimateMessageTokens(msg);
      hasDialogue = true;
    }
    if (hasDialogue) nonSystemEntries++;
  }
  return nonSystemEntries >= 2 && dialogueTokens > SWITCH_KEEP_RECENT_TOKENS;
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
