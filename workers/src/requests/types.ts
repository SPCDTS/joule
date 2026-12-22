import { Type, type Static } from "typebox";

export type TextPart = { text: string; chars: number; truncated: boolean };
export type SystemSectionBlock = { key: string; start: number; end: number; chars: number };
export type SystemPart = TextPart & { sections?: SystemSectionBlock[] };
export type ContentBlock = { kind: "text" | "toolCall" | "image" | "thinking"; start: number; end: number; id?: string; name?: string };
export type MessagePart = TextPart & { blocks?: ContentBlock[] };
export type ContextSnapshot = {
  system: SystemPart;
  messages: (MessagePart & { role: string; toolName?: string; toolCallId?: string; isError?: boolean })[];
  tools: (TextPart & { name: string })[];
  messageCount: number;
  toolCount: number;
  omittedMessages: number;
  chars: { system: number; messages: number; tools: number };
  truncated: boolean;
};

export const StepStatus = Type.Union([
  Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("done"), Type.Literal("skipped"), Type.Literal("failed"),
]);
export type StepStatus = Static<typeof StepStatus>;
export const StepItem = Type.Object({ title: Type.String({ minLength: 1, maxLength: 120 }), status: StepStatus }, { additionalProperties: false });
export type StepItem = Static<typeof StepItem>;
export const TurnProgress = Type.Object({ turnId: Type.String(), active: Type.Boolean(), steps: Type.Array(StepItem, { maxItems: 12 }) });
export type TurnProgress = Static<typeof TurnProgress>;

export type RequestStatus = "running" | "done" | "error" | "aborted" | "interrupted";
export type RequestBinding = { turnId: string; runInputId?: string; inputId: string; generation: number };
export type RequestScope = { thread: string; actor: string; purpose: "conversation" | "background" | "subagent" | "compaction" };
export type RequestRecord = RequestScope & {
  seq?: number; id: string; startedAt: number; endedAt: number | null; provider: string; model: string; status: RequestStatus;
  inputTokens: number | null; outputTokens: number | null; cacheRead: number | null; cacheWrite: number | null; reasoningTokens: number | null;
  costUsd?: number | null; ttftMs?: number | null; firstEventMs?: number | null; alarmWaitMs?: number | null;
  durationMs: number | null; contextWindow: number; stopReason?: string; error?: string;
  binding?: RequestBinding; toolCalls?: { id: string; name: string }[];
};
export type TurnTiming = {
  thread: string; turnId: string; inputId: string; kind: string; origin: "qq" | "web" | "mail"; status: "done" | "failed";
  receivedAt: number; admittedAt: number; queueWaitMs: number; firstDeliveredAt: number | null;
  deliveryWaitMs: number | null; endedAt: number; totalMs: number;
};
export type ToolCancellationInfo = {
  cancelScheduling: boolean;
  abortRequested: boolean;
  confirmation: "confirmed" | "unknown";
  stage: string;
  status: string;
  mayHaveSideEffects: boolean;
  message: string;
  pending?: boolean;
  committingIds?: string[];
  committedIds?: string[];
};
export type ToolSummary = {
  id: string; thread: string; actor?: string; binding: RequestBinding; callId: string; parentCallId?: string;
  name: string; dispatch?: { actor: string; inputId: string }; steps?: StepItem[];
  startedAt: number; endedAt: number | null; status: RequestStatus; detailAvailable?: boolean;
  cancellation?: ToolCancellationInfo;
};
export type ToolTrace = ToolSummary & { arguments: TextPart; result?: TextPart; structuredResult?: TextPart };
export type RequestDetail = { request: RequestRecord; context: ContextSnapshot; response?: MessagePart };
export type RequestFilters = { since: number; until: number; thread?: string; actor?: string; model?: string; status?: RequestStatus; purpose?: string; turnId?: string; excludeTurnId?: string };
export type RequestQuery = RequestFilters & { before?: number; limit: number };
export type EventQuery = { kind?: string; result?: string; excludeTurnId?: string; since?: number; before?: number; limit: number };
export type TraceObservation = {
  id: string; kind: "model" | "tool" | "turn"; actor: string; turn: string; inputId: string; label: string; status: string;
  started: number; ended: number | null; input: number | null; output: number | null; cached: number | null; written: number | null;
  reasoning: number | null; cost: number | null; firstEvent: number | null; firstToken: number | null; alarmWait: number | null;
  stopReason?: string; error?: string; callId: string; calls: string[]; parentCall: string; dispatch: string; dispatchActor?: string;
  timing?: { queue: number; firstVisible: number | null; delivery: number | null };
  cancellation?: ToolCancellationInfo;
};
export type TurnTrace = {
  thread: string; turnId: string; started: number; last: number; requests: number; tools: number; children: number; failures: number; running: number;
  input: number | null; output: number | null; cached: number | null; cacheInput: number | null; cost: number | null;
  truncated: boolean; observations: TraceObservation[];
};
export type AdminLiveTopic = "chat" | "subagents" | "usage" | "health" | "alert";
export type AdminLiveNotice = { type: "invalidate"; topics: AdminLiveTopic[]; thread?: string; actor?: string; at: number };
export type AdminLiveNoticeInput = { topics: AdminLiveTopic[]; thread?: string; actor?: string; at?: number };
export type AdminLiveTicket = { ticket: string; expiresAt: number };
