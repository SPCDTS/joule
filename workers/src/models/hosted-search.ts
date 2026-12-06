import type { Api, AssistantMessage, Model, ProviderStreams, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { isRecord } from "../shared/guards";

export type SearchItem = { type: "web_search_call"; id: string; status?: string; action?: Record<string, unknown>; sources?: unknown; results?: unknown; page?: unknown; error?: unknown };
type SearchStep = { position: number; item: SearchItem; startedAt: number; endedAt: number };
export type SearchMessage = AssistantMessage & { hostedSearch?: SearchStep[] };
export const hostedSearchSteps = (message: AssistantMessage) => (message as SearchMessage).hostedSearch ?? [];
export const agentSearchOption = { agentWebSearch: true } as const;
export type SearchOptions = SimpleStreamOptions & { agentWebSearch?: boolean };

function replayResponsesSearch(context: TranscriptContext, model: Model<Api>): TranscriptContext {
  return normalizeContext({
    messages: context.messages.map(message => {
      if (message.role !== "assistant" || message.provider !== model.provider || message.api !== model.api || message.model !== model.id) return message;
      const steps = hostedSearchSteps(message).filter(step => step.item.status === "completed");
      if (!steps.length) return message;
      const content = [...message.content];
      for (const { position, item } of [...steps].reverse()) content.splice(position, 0, { type: "thinking", thinking: "", thinkingSignature: JSON.stringify(item) });
      return { ...message, content };
    }),
  });
}

type ResponsesSearchAdapter = { wireModel?(model: Model<Api>): Model<Api>; patchPayload(payload: Record<string, unknown>, model: Model<Api>): Record<string, unknown> };
const DEFAULT_RESPONSES_ADAPTER: ResponsesSearchAdapter = {
  patchPayload(payload) {
    const tools = Array.isArray(payload.tools) ? payload.tools.filter(t => !isRecord(t) || t.type !== "web_search") : [];
    return { ...payload, tools: [...tools, { type: "web_search", external_web_access: true }] };
  },
};

export function withResponsesSearch(regular: ProviderStreams, responses = regular, adapter: ResponsesSearchAdapter = DEFAULT_RESPONSES_ADAPTER): ProviderStreams {
  function send(method: "stream" | "streamSimple", model: Model<Api>, context: TranscriptContext, options?: SearchOptions) {
    if (!options?.agentWebSearch) return regular[method](model, context, options);
    const wireModel = adapter.wireModel ? adapter.wireModel(model) : model;
    const blocks = new Set<number>(), steps = new Map<number, { item: SearchItem; startedAt: number; endedAt?: number }>();
    const observe = (index: number, item: unknown, done: boolean) => {
      if (!isRecord(item)) return;
      if (item.type !== "web_search_call") { if (["message", "reasoning", "function_call", "custom_tool_call"].includes(String(item.type))) blocks.add(index); return; }
      if (typeof item.id !== "string") return;
      const prev = steps.get(index), now = Date.now(), search = item as SearchItem;
      const merged = { ...prev?.item, ...search, ...(search.action && { action: { ...prev?.item.action, ...search.action } }) };
      steps.set(index, { item: merged, startedAt: prev?.startedAt ?? now, endedAt: prev?.endedAt ?? (done ? now : undefined) });
    };
    const stream = responses[method](wireModel, replayResponsesSearch(context, wireModel), {
      ...options,
      onPayload: async (original, m) => { const p = await options?.onPayload?.(original, m) ?? original; return isRecord(p) ? adapter.patchPayload(p, m) : p; },
      onProviderStreamEvent: async (event, m) => {
        if (isRecord(event)) {
          if ((event.type === "response.output_item.added" || event.type === "response.output_item.done") && typeof event.output_index === "number") observe(event.output_index, event.item, event.type === "response.output_item.done");
          if (isRecord(event.response) && Array.isArray(event.response.output) && ["response.completed", "response.done", "response.incomplete"].includes(String(event.type))) event.response.output.forEach((item: unknown, i: number) => observe(i, item, true));
        }
        await options?.onProviderStreamEvent?.(event, m);
      },
    });
    async function* events() {
      for await (const event of stream) {
        if ((event.type === "done" || event.type === "error") && steps.size) {
          const message: SearchMessage = event.type === "done" ? event.message : event.error;
          message.hostedSearch = [...steps].sort(([a], [b]) => a - b).map(([index, step]) => ({ ...step, endedAt: step.endedAt ?? Date.now(), position: [...blocks].filter(b => b < index).length }));
        }
        yield event;
      }
    }
    return lazyStream(wireModel, async () => events());
  }
  return { stream: (m, c, o) => send("stream", m, c, o), streamSimple: (m, c, o) => send("streamSimple", m, c, o) };
}
