import { ToolSummary, TurnProgress } from "../src/requests/tool-types";
export { StepItem, ToolSummary, TurnProgress } from "../src/requests/tool-types";
export type { StepStatus } from "../src/requests/tool-types";
import { ContextMetrics } from "../src/requests/context-types";
import { Type, type Static } from "typebox";

const numberOrNull = Type.Union([Type.Number(), Type.Null()]);
const textOrNull = Type.Union([Type.String(), Type.Null()]);
export const Binding = Type.Object({ turnId: Type.String(), runInputId: Type.Optional(Type.String()), inputId: Type.String(), generation: Type.Number() });
export const RequestRecord = Type.Object({ seq: Type.Optional(Type.Number()), id: Type.String(), thread: Type.String(), actor: Type.String(), purpose: Type.String(), startedAt: Type.Number(),
  endedAt: numberOrNull, provider: Type.String(), model: Type.String(), status: Type.String(), inputTokens: numberOrNull, outputTokens: numberOrNull,
  cacheRead: numberOrNull, cacheWrite: numberOrNull, durationMs: numberOrNull, contextWindow: Type.Number(),
  reasoningTokens: Type.Optional(numberOrNull), costUsd: Type.Optional(numberOrNull), ttftMs: Type.Optional(numberOrNull), firstEventMs: Type.Optional(numberOrNull),
  contextMetrics: Type.Optional(ContextMetrics),
  stopReason: Type.Optional(Type.String()), error: Type.Optional(Type.String()), binding: Type.Optional(Binding),
  toolCalls: Type.Optional(Type.Array(Type.Object({ id: Type.String(), name: Type.String() }))),
});
export type RequestRecord = Static<typeof RequestRecord>;
export const TextPart = Type.Object({ text: Type.String(), chars: Type.Optional(Type.Number()), truncated: Type.Optional(Type.Boolean()) });
export type TextPart = Static<typeof TextPart>;
export const MessagePart = Type.Object({ ...TextPart.properties,
  blocks: Type.Optional(Type.Array(Type.Object({ kind: Type.String(), start: Type.Number(), end: Type.Number(), id: Type.Optional(Type.String()), name: Type.Optional(Type.String()) }))),
});
export type MessagePart = Static<typeof MessagePart>;
export const ContextBody = Type.Object({ part: MessagePart, paired: Type.Array(Type.Object({ id: Type.String(), part: MessagePart })) });
const ContextMessage = Type.Object({ ...MessagePart.properties, role: Type.String(), toolName: Type.Optional(Type.String()), toolCallId: Type.Optional(Type.String()) });
export type ContextMessage = Static<typeof ContextMessage>;
export const Context = Type.Object({ system: TextPart, messages: Type.Array(ContextMessage), tools: Type.Array(Type.Object({ ...TextPart.properties, name: Type.String() })),
  messageCount: Type.Number(), toolCount: Type.Number(), omittedMessages: Type.Number(), truncated: Type.Boolean(),
  chars: Type.Object({ system: Type.Number(), messages: Type.Number(), tools: Type.Number() }),
});
export type Context = Static<typeof Context>;
export const ToolDetail = Type.Object({ ...ToolSummary.properties, arguments: Type.Optional(TextPart), result: Type.Optional(TextPart), structuredResult: Type.Optional(TextPart) });
export type ToolDetail = Static<typeof ToolDetail>;
const DetailBase = { bodyDeferred: Type.Optional(Type.Boolean()), responseAvailable: Type.Optional(Type.Boolean()), request: RequestRecord, response: Type.Optional(MessagePart) };
export const RequestDetail = Type.Union([
  Type.Object({ ...DetailBase, detailAvailable: Type.Literal(true), context: Context }),
  Type.Object({ ...DetailBase, detailAvailable: Type.Literal(false) }),
]);
export type RequestDetail = Static<typeof RequestDetail>;
const Tokens = { inputTokens: Type.Number(), outputTokens: Type.Number() };
export const Usage = Type.Object({
  summary: Type.Object({ ...Tokens, requests: Type.Number(), failed: Type.Number(), running: Type.Number(), measured: Type.Number(),
    cacheRead: Type.Number(), cacheInputTokens: Type.Number(), cacheMeasured: Type.Number(), avgDuration: numberOrNull,
    reasoningTokens: Type.Optional(Type.Number()), costUsd: Type.Optional(numberOrNull), avgTtft: Type.Optional(numberOrNull),
    avgFirstEvent: Type.Optional(numberOrNull), durationP50: Type.Optional(numberOrNull), durationP95: Type.Optional(numberOrNull),
    doneCount: Type.Optional(Type.Number()) }),
  series: Type.Array(Type.Object({ ...Tokens, at: Type.Number() })),
  models: Type.Array(Type.Object({ ...Tokens, model: Type.String(), requests: Type.Number(),
    costUsd: Type.Optional(numberOrNull), reasoningTokens: Type.Optional(Type.Number()) })),
  choices: Type.Array(Type.String()), bucket: Type.Number(), retainedSince: numberOrNull,
  retention: Type.Optional(Type.Object({
    metadataDays: Type.Number(),
    detailsDays: Type.Number(),
    maxRequests: Type.Number(),
    maxDetailBytes: Type.Number(),
  })),
});
export type Usage = Static<typeof Usage>;
export const Asset = Type.Object({ scope: Type.String(), id: Type.String(), name: Type.String(), bytes: Type.Number() });
export type Asset = Static<typeof Asset>;
export const ChatMessage = Type.Object({ id: Type.String(), role: Type.String(), source: Type.String(), name: Type.String(), text: Type.String(), at: Type.Number(),
  status: textOrNull, turnId: textOrNull, assets: Type.Array(Asset) });
export type ChatMessage = Static<typeof ChatMessage>;
export const ChatView = Type.Object({ messages: Type.Array(ChatMessage), revision: Type.Optional(Type.Number()), delta: Type.Boolean(), active: Type.Number(), syncedAt: Type.Optional(Type.Number()) });
export const ChatProgress = Type.Array(TurnProgress);
export const PendingChat = Type.Object({ requestId: Type.String(), text: Type.String() });
export type ChatTarget = {kind:"thread";thread:string} | {kind:"subagent";thread:string;id:string;summary:string};
