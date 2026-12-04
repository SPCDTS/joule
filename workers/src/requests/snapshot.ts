import type { Context, Message, AssistantMessage } from "@earendil-works/pi-ai";
import { normalizeContext, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { containsSecret, redactInPlace } from "../shared/redact";
import { htmlToText } from "../tools/web-page";

import { emptyTotals, type ContextAnalysis, type ContextItem } from "./context-types";
import type { ContextOrigin } from "./context-source";

export const SYSTEM_BUDGET = 24_000;
export const TOOLS_TOTAL_BUDGET = 32_000;
export const TOOL_ITEM_MAX = 4_000;
export const MESSAGES_TOTAL_BUDGET = 64_000;
export const MESSAGE_ITEM_MAX = 12_000;

export type TextPart = { text: string; chars: number; truncated: boolean };
export type ContentBlock = { kind: "text" | "toolCall" | "image" | "thinking"; start: number; end: number; id?: string; name?: string };
export type MessagePart = TextPart & { blocks?: ContentBlock[] };
export type ContextSnapshot = {
  analysis?: ContextAnalysis;
  system: TextPart; messages: (MessagePart & { role: string; toolName?: string; toolCallId?: string; isError?: boolean })[];
  tools: (TextPart & { name: string })[]; messageCount: number; toolCount: number; omittedMessages: number;
  chars: { system: number; messages: number; tools: number }; truncated: boolean;
};

/** 短元字段（错误摘要、工具名/预览等）沿用整值遮蔽；正文与快照块走原地脱敏以保留上下文排障现场。 */
export function safeText(text: string): string { return containsSecret(text) ? "[含凭据的内容已隐藏]" : text; }
export function boundedText(text: string, limit = 12_000): TextPart {
  const clean = redactInPlace(text).text;
  return { text: clean.slice(0, limit), chars: text.length, truncated: clean.length > limit };
}
export function errorSummary(message: string, status?: number): string {
  const clean = safeText(message);
  const text = /<(?:!doctype\s+html|html)\b/i.test(clean) ? htmlToText(clean).text : clean;
  return [status === undefined ? "" : `HTTP ${status}`, text || "上游返回空错误"].filter(Boolean).join(" · ").slice(0, 1000);
}
// 仅在内存中关联引擎贡献与实际请求；不存储或输出这份消息键。
export const messageKey = (message: Message) => JSON.stringify([message.role, message.timestamp, textOf(message)]);
function blockText(block: Exclude<Message["content"], string>[number]): string {
  if (block.type === "text") return block.text;
  if (block.type === "thinking") return "[推理内容省略]";
  if (block.type === "toolCall") return JSON.stringify({ toolCallId: block.id, name: block.name, arguments: block.arguments }, null, 2);
  return "[图片内容省略]";
}
export function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.map(blockText).join("\n");
}
function withBlocks(message: Message, part: TextPart): MessagePart {
  if (typeof message.content === "string") return part;
  let offset = 0;
  const blocks: ContentBlock[] = [];
  for (const block of message.content) {
    const text = redactInPlace(blockText(block)).text;
    if (offset >= part.text.length) break;
    blocks.push({ kind: block.type, start: offset, end: Math.min(part.text.length, offset + text.length),
      ...(block.type === "toolCall" ? { id: block.id, name: safeText(block.name).slice(0, 120) } : {}) });
    offset += text.length + 1;
  }
  return { ...part, blocks };
}
export function snapshot(input: Context, origin?: ContextOrigin): ContextSnapshot {
  const messages = normalizeContext(input).messages, system = getCurrentSystemPrompt(messages), tools = getCurrentTools(messages);
  let systemLeft = SYSTEM_BUDGET, toolsLeft = TOOLS_TOTAL_BUDGET, messagesLeft = MESSAGES_TOTAL_BUDGET;
  const take = (text: string, max: number, left: number): [TextPart, number] => {
    const clean = redactInPlace(text).text, count = Math.min(left, max);
    return [{ text: clean.slice(0, count), chars: text.length, truncated: clean.length > count }, left - Math.min(clean.length, count)];
  };

  const nonSystem = messages.filter(message => message.role !== "system");
  const serializedTools = tools.map(tool => JSON.stringify(tool, null, 2));
  const messageTexts = nonSystem.map(textOf);

  const [systemPart, nextSystemLeft] = take(system, SYSTEM_BUDGET, systemLeft);
  systemLeft = nextSystemLeft;

  const toolParts: (TextPart & { name: string })[] = [];
  for (let i = 0; i < Math.min(tools.length, 100); i++) {
    const [part, nextLeft] = take(serializedTools[i]!, TOOL_ITEM_MAX, toolsLeft);
    toolsLeft = nextLeft;
    toolParts.push({ name: safeText(tools[i]!.name).slice(0, 120), ...part });
  }

  const capturedStart = Math.max(0, nonSystem.length - 100);
  const messagePartsReversed: (MessagePart & { role: string; toolName?: string; toolCallId?: string; isError?: boolean })[] = [];
  for (let i = nonSystem.length - 1; i >= capturedStart; i--) {
    const message = nonSystem[i]!;
    const [part, nextLeft] = take(messageTexts[i]!, MESSAGE_ITEM_MAX, messagesLeft);
    messagesLeft = nextLeft;
    messagePartsReversed.push({
      role: message.role,
      ...(message.role === "toolResult" ? { toolName: safeText(message.toolName).slice(0, 120), toolCallId: message.toolCallId, isError: message.isError } : {}),
      ...withBlocks(message, part),
    });
  }
  const messageParts = messagePartsReversed.reverse();

  const totals = emptyTotals();
  totals.system = system.length;
  const fingerprint = (text: string) => {
    const clean = redactInPlace(text).text; let a = 2166136261, b = 5381;
    for (let i = 0; i < clean.length; i++) { a = Math.imul(a ^ clean.charCodeAt(i), 16777619); b = Math.imul(b, 33) ^ clean.charCodeAt(i); }
    return (a >>> 0).toString(16) + (b >>> 0).toString(16) + ":" + clean.length;
  };
  const items: ContextItem[] = [{ id: "system", key: "system:" + fingerprint(system), category: "system", chars: system.length,
    label: "系统提示", images: 0, bodyAvailable: true, truncated: systemPart.truncated }];
  tools.forEach((tool, index) => {
    const text = serializedTools[index]!, body = toolParts[index]; totals.tools += text.length;
    items.push({ id: "tool:" + index, key: "tool:" + fingerprint(text), category: "tools", chars: text.length, label: safeText(tool.name).slice(0, 120),
      images: 0, bodyAvailable: !!body, truncated: !body || body.truncated });
  });
  let imageCount = 0, retainedChars = 0, addedChars = 0, totalMessageChars = 0;
  nonSystem.forEach((message, index) => {
    const text = messageTexts[index]!, key = JSON.stringify([message.role, message.timestamp, text]);
    const tag = origin?.tags.get(key);
    const category = tag?.summary ? "summary" : message.role === "toolResult" ? "result" : message.role === "assistant" ? "assistant" : "user";
    const images = typeof message.content === "string" ? 0 : message.content.filter(block => block.type === "image").length;
    const body = messageParts[index - capturedStart];
    totals[category] += text.length; totalMessageChars += text.length; imageCount += images;
    if (tag?.phase === "retained") retainedChars += text.length;
    if (tag?.phase === "added") addedChars += text.length;
    items.push({ id: "message:" + index, key: category + ":" + message.timestamp + ":" + fingerprint(text), category, chars: text.length,
      label: tag?.summary ? "压缩后的历史摘要" : (index + 1) + ". " + (message.role === "toolResult" ? safeText(message.toolName).slice(0, 120) : message.role),
      ...(message.role === "toolResult" ? { toolCallId: message.toolCallId, at: message.timestamp } : {}),
      images, bodyAvailable: !!body, truncated: !body || body.truncated, ...(tag?.phase ? { phase: tag.phase } : {}) });
  });
  const codemode = origin?.codemode && tools.some(tool => tool.name === "codemode") ? origin.codemode.summary : undefined;
  const analysis: ContextAnalysis = { items, metrics: { version: 1, chars: totals, messageCount: nonSystem.length, toolCount: tools.length, imageCount,
    ...(origin?.head ? { head: origin.head } : {}),
    ...(origin?.head?.kind === "compaction" && origin.head.plan ? { retainedChars, addedChars } : {}),
    ...(codemode ? { codemode } : {}) } };
  return { analysis, system: systemPart, messages: messageParts, tools: toolParts, messageCount: nonSystem.length, toolCount: tools.length,
    omittedMessages: nonSystem.length - messageParts.length,
    chars: { system: system.length, messages: totalMessageChars, tools: totals.tools },
    truncated: nonSystem.length > 100 || tools.length > 100 || [systemPart, ...toolParts, ...messageParts].some(p => p.truncated) };
}
export function responseSnapshot(message: AssistantMessage): MessagePart {
  return withBlocks(message, boundedText(textOf(message), 24_000));
}
