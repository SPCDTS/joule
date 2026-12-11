import type { Api, Message, Model, ProviderStreams, SystemMessage, TranscriptContext, UserMessage } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { isRecord } from "../../shared/guards";
import type { SearchItem, SearchMessage, SearchOptions } from "../hosted-search";
import { withProviderFetch, type ProviderSpec } from "../types";

type UserBlock = Exclude<UserMessage["content"], string>[number];
export const GOOGLE_PROVIDER = "google";
const GOOGLE_EXTRA_MODELS = [
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", maxTokens: 32_768 },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", maxTokens: 65_536 },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", maxTokens: 65_536 },
] as const;
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

function geminiModels(): readonly Model<"google-generative-ai">[] {
  const base = GOOGLE_MODELS["gemini-4-argon"];
  const builtin = Object.values(GOOGLE_MODELS)
    .filter(m => !m.id.startsWith("gemini-2.5-") && !m.id.startsWith("deep-research-") && !m.id.endsWith("-image") && !m.id.includes("-live"))
    .map(m => m.id === "gemini-flash-latest" && base ? { ...m, thinkingLevelMap: base.thinkingLevelMap } : m);
  const known = new Set<string>(builtin.map(m => m.id));
  return [...builtin, ...(base ? GOOGLE_EXTRA_MODELS.filter(e => !known.has(e.id)).map(e => ({ ...base, ...e })) : [])];
}
function normalizeGoogleContents(contents: unknown): unknown {
  if (!Array.isArray(contents)) return contents;
  let mutated = false; const next: unknown[] = [];
  for (const entry of contents) {
    let norm = entry;
    if (isRecord(entry) && entry.role === "model" && Array.isArray(entry.parts)
      && !entry.parts.some((p: unknown) => isRecord(p) && typeof p.thoughtSignature === "string" && p.thoughtSignature.length > 0)) {
      const idx = entry.parts.findIndex((p: unknown) => isRecord(p) && isRecord(p.functionCall));
      if (idx >= 0) { mutated = true; norm = { ...entry, parts: entry.parts.map((p: unknown, i: number) => i === idx && isRecord(p) ? { ...p, thoughtSignature: SKIP_THOUGHT_SIGNATURE } : p) }; }
    }
    const prev = next[next.length - 1];
    if (isRecord(prev) && prev.role === "user" && Array.isArray(prev.parts) && isRecord(norm) && norm.role === "user" && Array.isArray(norm.parts)) {
      mutated = true; next[next.length - 1] = { ...prev, parts: [...prev.parts, ...norm.parts] }; continue;
    }
    next.push(norm);
  }
  return mutated ? next : contents;
}
function normalizeGooglePayload(payload: unknown, model: Model<Api>, enableSearch: boolean): unknown {
  if (!isRecord(payload)) return payload;
  const contents = normalizeGoogleContents(payload.contents), rawConfig = isRecord(payload.config) ? payload.config : undefined;
  const dropZeroBudget = isRecord(rawConfig?.thinkingConfig) && rawConfig.thinkingConfig.thinkingBudget === 0 && model.id.includes("-pro");
  if (!enableSearch && contents === payload.contents && !dropZeroBudget) return payload;
  const config = { ...(rawConfig ?? {}) };
  if (dropZeroBudget) delete config.thinkingConfig;
  if (enableSearch) {
    const tools = Array.isArray(config.tools) ? config.tools.filter(t => !isRecord(t) || !("googleSearch" in t)) : [];
    config.tools = [...tools, { googleSearch: {} }];
    config.toolConfig = { ...(isRecord(config.toolConfig) ? config.toolConfig : {}), includeServerSideToolInvocations: true };
  }
  return { ...payload, ...(contents !== payload.contents ? { contents } : {}), ...(enableSearch || dropZeroBudget || rawConfig ? { config } : {}) };
}
const systemContentText = (m: SystemMessage) => typeof m.content === "string" ? m.content : m.content.filter(b => b.type === "text").map(b => b.text).join("\n");
const lastNonSystemIndex = (list: readonly Message[]) => { for (let i = list.length - 1; i >= 0; i--) if (list[i]!.role !== "system") return i; return -1; };
const toUserBlocks = (c: UserMessage["content"]): UserBlock[] => typeof c === "string" ? (c.length > 0 ? [{ type: "text", text: c }] : []) : [...c];

export function preserveGooglePrefixCache(context: TranscriptContext): TranscriptContext {
  const firstSys = context.messages.findIndex(m => m.role === "system");
  if (firstSys < 0 || !context.messages.some((m, idx) => idx > firstSys && m.role === "system")) return context;
  const shown = new Map<string, string>();
  for (const [k, v] of Object.entries((context.messages[firstSys] as SystemMessage).sections ?? {})) if (v !== null) shown.set(k, v);
  const out: Message[] = context.messages.slice(0, firstSys + 1), pending = new Set<string>(), deferred: { text: string; timestamp: number }[] = [];
  const appendUser = (text: string, timestamp: number) => {
    const idx = lastNonSystemIndex(out), prev = idx >= 0 ? out[idx] : undefined;
    if (prev?.role === "user") out[idx] = { ...prev, content: [...toUserBlocks(prev.content), { type: "text" as const, text }] };
    else if (prev?.role === "toolResult") out[idx] = { ...prev, content: [...prev.content, { type: "text" as const, text }] };
    else out.push({ role: "user", content: text, timestamp });
  };
  const flush = () => { while (deferred.length) { const n = deferred.shift()!; appendUser(n.text, n.timestamp); } };
  for (let i = firstSys + 1; i < context.messages.length; i++) {
    const m = context.messages[i]!;
    if (m.role === "system") {
      const before = new Map(shown), parts: string[] = [], stubs: SystemMessage[] = [];
      let lastTs = m.timestamp, j = i;
      for (; j < context.messages.length && context.messages[j]!.role === "system"; j++) {
        const sys = context.messages[j] as SystemMessage; lastTs = sys.timestamp;
        const body = systemContentText(sys); if (body) parts.push(body);
        for (const [k, v] of Object.entries(sys.sections ?? {})) if (v === null) shown.delete(k); else shown.set(k, v);
        if (sys.toolsAdded?.length || sys.toolsRemoved?.length) stubs.push({ role: "system", content: "", ...(sys.toolsAdded?.length ? { toolsAdded: sys.toolsAdded } : {}), ...(sys.toolsRemoved?.length ? { toolsRemoved: sys.toolsRemoved } : {}), timestamp: sys.timestamp });
      }
      for (const k of before.keys()) if (!shown.has(k)) parts.push(`Removed system prompt section "${k}".`);
      for (const [k, v] of shown) if (before.get(k) !== v) parts.push(`Updated system prompt section "${k}":\n\n${v}`);
      const delta = parts.join("\n\n");
      if (delta) { if (pending.size) deferred.push({ text: delta, timestamp: lastTs }); else appendUser(delta, lastTs); }
      out.push(...stubs); i = j - 1; continue;
    }
    if (m.role === "toolResult") { out.push(m); pending.delete(m.toolCallId); if (!pending.size && deferred.length) flush(); continue; }
    if (pending.size) { pending.clear(); flush(); }
    if (m.role === "user") { const idx = lastNonSystemIndex(out), prev = idx >= 0 ? out[idx] : undefined; if (prev?.role === "user") { out[idx] = { ...prev, content: [...toUserBlocks(prev.content), ...toUserBlocks(m.content)] }; continue; } }
    out.push(m);
    if (m.role === "assistant") for (const b of m.content) if (b.type === "toolCall") pending.add(b.id);
  }
  if (deferred.length) flush();
  return { ...context, messages: out };
}
export function withGoogleSearch(regular: ProviderStreams): ProviderStreams {
  function send(method: "stream" | "streamSimple", model: Model<Api>, context: TranscriptContext, options?: SearchOptions) {
    const clean = preserveGooglePrefixCache(context);
    if (!options?.agentWebSearch) return regular[method](model, clean, { ...options, onPayload: async (orig, m) => normalizeGooglePayload(await options?.onPayload?.(orig, m) ?? orig, m, false) });
    const steps = new Map<string, { item: SearchItem; startedAt: number; endedAt?: number; position: number }>();
    let fallback: string[] = [], sources: { url: string; title?: string }[] = [], firstAt = Date.now(), lastAt = firstAt;
    const stream = regular[method](model, clean, {
      ...options, onPayload: async (orig, m) => normalizeGooglePayload(await options?.onPayload?.(orig, m) ?? orig, m, true),
      onProviderStreamEvent: async (event, m) => {
        const cand = isRecord(event) && Array.isArray(event.candidates) && isRecord(event.candidates[0]) ? event.candidates[0] : undefined;
        if (cand) {
          const now = Date.now(); lastAt = now;
          for (const part of isRecord(cand.content) && Array.isArray(cand.content.parts) ? cand.content.parts : []) {
            if (!isRecord(part)) continue;
            if (isRecord(part.toolCall) && String(part.toolCall.toolType ?? "").startsWith("GOOGLE_SEARCH")) {
              const id = typeof part.toolCall.id === "string" ? part.toolCall.id : `gs_${steps.size}`, args = isRecord(part.toolCall.args) ? part.toolCall.args : {};
              const qs = Array.isArray(args.queries) ? args.queries.filter((q): q is string => typeof q === "string") : undefined, prev = steps.get(id);
              steps.set(id, { startedAt: prev?.startedAt ?? now, endedAt: prev?.endedAt, position: prev?.position ?? 0,
                item: { type: "web_search_call", id, status: prev?.item.status ?? "in_progress", action: { type: "search", ...args, ...(qs?.length ? { query: qs.join(" / ") } : {}) } } });
            } else if (isRecord(part.toolResponse) && String(part.toolResponse.toolType ?? "").startsWith("GOOGLE_SEARCH")) {
              const id = typeof part.toolResponse.id === "string" ? part.toolResponse.id : [...steps.keys()].findLast(k => !steps.get(k)?.endedAt), prev = id ? steps.get(id) : undefined;
              if (id && prev) steps.set(id, { ...prev, endedAt: prev.endedAt ?? now, item: { ...prev.item, status: "completed" } });
            }
          }
          const g = isRecord(cand.groundingMetadata) ? cand.groundingMetadata : undefined;
          if (g) {
            if (Array.isArray(g.webSearchQueries)) { const qs = g.webSearchQueries.filter((q): q is string => typeof q === "string" && q.length > 0); if (qs.length) { if (!fallback.length) firstAt = now; fallback = qs; } }
            if (Array.isArray(g.groundingChunks)) {
              const next = g.groundingChunks.flatMap((c: unknown) => isRecord(c) && isRecord(c.web) && typeof c.web.uri === "string" ? [{ url: c.web.uri, ...(typeof c.web.title === "string" ? { title: c.web.title } : {}) }] : []);
              if (next.length) sources = next;
            }
          }
        }
        await options?.onProviderStreamEvent?.(event, m);
      },
    });
    async function* events() {
      for await (const event of stream) {
        if (event.type === "done" || event.type === "error") {
          if (!steps.size && fallback.length) steps.set("gs_0", { startedAt: firstAt, endedAt: lastAt, position: 0, item: { type: "web_search_call", id: "gs_0", status: "completed", action: { type: "search", query: fallback.join(" / "), queries: fallback } } });
          if (steps.size) { const msg: SearchMessage = event.type === "done" ? event.message : event.error; msg.hostedSearch = [...steps.values()].map(s => ({ ...s, endedAt: s.endedAt ?? Date.now(), item: sources.length ? { ...s.item, sources } : s.item })); }
        }
        yield event;
      }
    }
    return lazyStream(model, async () => events());
  }
  return { stream: (m, c, o) => send("stream", m, c, o), streamSimple: (m, c, o) => send("streamSimple", m, c, o) };
}
export const GOOGLE_SPEC: ProviderSpec = {
  name: "Gemini", listed: () => true, unavailable: "missing_gemini_key", secretName: "GEMINI_API_KEY",
  create: ({ fetch } = {}): Provider => { const p = googleProvider(), catalog = geminiModels(); return { ...p, getModels: () => catalog, getAllModels: () => catalog, ...withProviderFetch(withGoogleSearch(p), fetch) }; },
};
