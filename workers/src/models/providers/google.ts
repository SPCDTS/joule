import type { Api, Message, Model, ProviderStreams, SystemMessage, TranscriptContext, UserMessage } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { isRecord } from "../../shared/guards";
import { readBoundedJson } from "../../shared/http-body";
import type { SearchItem, SearchMessage, SearchOptions } from "../hosted-search";
import { withProviderFetch, type ProviderSpec } from "../types";

type UserBlock = Exclude<UserMessage["content"], string>[number];
export const GOOGLE_PROVIDER = "google";
export const GOOGLE_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
const MODEL_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_CATALOG_PAGES = 10;
const MAX_CATALOG_ITEMS = 256;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;

export const GoogleCatalogEntrySchema = Type.Object({
  id: Type.String({ pattern: "^[A-Za-z0-9._-]{1,128}$" }),
  name: Type.String({ minLength: 1, maxLength: 200 }),
  inputTokenLimit: Type.Optional(Type.Integer({ minimum: 1 })),
  outputTokenLimit: Type.Optional(Type.Integer({ minimum: 1 })),
  thinking: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export const GoogleCatalogSchema = Type.Array(GoogleCatalogEntrySchema, { maxItems: MAX_CATALOG_ITEMS });
export type GoogleCatalogEntry = Static<typeof GoogleCatalogEntrySchema>;

const GoogleCatalogDiagnosticSchema = Type.Union([
  Type.Object({ at: Type.Number(), kind: Type.Union([Type.Literal("network"), Type.Literal("timeout"), Type.Literal("aborted")]) }, { additionalProperties: false }),
  Type.Object({ at: Type.Number(), kind: Type.Union([Type.Literal("http"), Type.Literal("invalid_json"), Type.Literal("invalid_catalog")]), status: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })) }, { additionalProperties: false }),
]);
export type GoogleCatalogDiagnostic = Static<typeof GoogleCatalogDiagnosticSchema>;
export type GoogleCatalogErrorCode = "missing_gemini_key" | "google_catalog_failed";

export class GoogleCatalogError extends Error {
  constructor(readonly code: GoogleCatalogErrorCode, readonly diagnostic?: GoogleCatalogDiagnostic) {
    super(diagnostic ? `${code}: ${JSON.stringify(diagnostic)}` : code);
  }
}

export function googleCatalogError(error: unknown): { code: GoogleCatalogErrorCode; diagnostic?: GoogleCatalogDiagnostic } | undefined {
  if (error instanceof GoogleCatalogError) return { code: error.code, ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}) };
  if (!(error instanceof Error)) return undefined;
  if (error.message === "missing_gemini_key") return { code: "missing_gemini_key" };
  if (error.message === "google_catalog_failed") return { code: "google_catalog_failed" };
  if (error.message.startsWith("google_catalog_failed: ")) {
    try {
      const parsed: unknown = JSON.parse(error.message.slice("google_catalog_failed: ".length));
      if (Check(GoogleCatalogDiagnosticSchema, parsed)) return { code: "google_catalog_failed", diagnostic: parsed };
    } catch {}
    return { code: "google_catalog_failed" };
  }
  return undefined;
}

function isListedGeminiChatModel(id: string): boolean {
  const lower = id.toLowerCase();
  if (!lower.startsWith("gemini-") && !lower.startsWith("gemma-4-")) return false;
  if (lower === "gemini-pro" || lower.startsWith("gemini-pro-vision")) return false;
  if (/^gemini-(?:1(?:\.\d+)?|2(?:\.\d+)?)(?:-|$)/.test(lower)) return false;
  if (lower.startsWith("deep-research-")) return false;
  return !lower.includes("-image") && !lower.includes("-live") && !lower.includes("-tts") && !lower.includes("-audio") && !lower.includes("-embedding") && !lower.includes("-computer-use");
}

function builtinGeminiModels(): readonly Model<"google-generative-ai">[] {
  const base = GOOGLE_MODELS["gemini-helium"] ?? GOOGLE_MODELS["gemini-4-argon"];
  return Object.values(GOOGLE_MODELS)
    .filter(m => isListedGeminiChatModel(m.id))
    .map(m => m.id === "gemini-flash-latest" && base && !m.thinkingLevelMap ? { ...m, thinkingLevelMap: base.thinkingLevelMap } : m);
}

export function googleModel(entry: GoogleCatalogEntry): Model<"google-generative-ai"> {
  const known = (GOOGLE_MODELS as Record<string, Model<"google-generative-ai"> | undefined>)[entry.id];
  if (known) return known;
  const base = GOOGLE_MODELS["gemini-helium"] ?? GOOGLE_MODELS["gemini-4-argon"] ?? Object.values(GOOGLE_MODELS)[0]!;
  const isGemma = entry.id.toLowerCase().startsWith("gemma-");
  const reasoning = entry.thinking ?? true;
  const thinkingLevelMap = reasoning
    ? isGemma
      ? { off: null, minimal: "MINIMAL", low: null, medium: null, high: "HIGH" }
      : { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null }
    : undefined;
  return {
    ...base,
    id: entry.id,
    name: entry.name,
    provider: GOOGLE_PROVIDER,
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    input: ["text", "image"],
    contextWindow: entry.inputTokenLimit ?? base.contextWindow ?? 1_048_576,
    maxTokens: entry.outputTokenLimit ?? base.maxTokens ?? 65_536,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning,
    thinkingLevelMap,
    compat: { ...(reasoning ? { thinkingConfig: "level" as const } : {}), requiresToolCallId: !isGemma, supportsStrictMode: !isGemma },
  };
}

function mergeGoogleModels(builtin: readonly Model<"google-generative-ai">[], dynamic: readonly Model<"google-generative-ai">[] | undefined): readonly Model<"google-generative-ai">[] {
  if (!dynamic?.length) return builtin;
  const seen = new Set(builtin.map(m => m.id));
  const extra = dynamic.filter(m => {
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
  return extra.length ? [...builtin, ...extra] : builtin;
}

const catalogErrorKind = (err: unknown) => err instanceof Error && err.name === "TimeoutError" ? "timeout" as const : err instanceof Error && err.name === "AbortError" ? "aborted" as const : "network" as const;
const positiveInt = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export async function fetchGoogleCatalog(apiKey: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<GoogleCatalogEntry[]> {
  const byId = new Map<string, GoogleCatalogEntry>();
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const url = new URL(GOOGLE_MODELS_URL);
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    let response: Response;
    try {
      response = await fetchImpl(url.href, {
        headers: { "x-goog-api-key": apiKey },
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new GoogleCatalogError("google_catalog_failed", { at: Date.now(), kind: catalogErrorKind(error) });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new GoogleCatalogError("google_catalog_failed", { at: Date.now(), kind: "http", status: response.status });
    }
    let value: unknown;
    try {
      value = await readBoundedJson(response, { maxBytes: MAX_CATALOG_BYTES, checkContentLength: false, requireBody: true });
    } catch {
      throw new GoogleCatalogError("google_catalog_failed", { at: Date.now(), kind: "invalid_json", status: response.status });
    }
    if (!isRecord(value) || (value.models !== undefined && !Array.isArray(value.models))) {
      throw new GoogleCatalogError("google_catalog_failed", { at: Date.now(), kind: "invalid_catalog", status: response.status });
    }
    for (const item of value.models ?? []) {
      if (byId.size >= MAX_CATALOG_ITEMS) break;
      if (!isRecord(item) || typeof item.name !== "string") continue;
      const methods = item.supportedGenerationMethods;
      if (!Array.isArray(methods) || !methods.includes("generateContent")) continue;
      const id = item.name.startsWith("models/") ? item.name.slice("models/".length) : item.name;
      if (!MODEL_ID_PATTERN.test(id) || !isListedGeminiChatModel(id) || byId.has(id)) continue;
      const displayName = typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim().slice(0, 200) : id;
      const inputTokenLimit = positiveInt(item.inputTokenLimit);
      const outputTokenLimit = positiveInt(item.outputTokenLimit);
      const thinking = typeof item.thinking === "boolean" ? item.thinking : undefined;
      byId.set(id, {
        id,
        name: displayName,
        ...(inputTokenLimit !== undefined ? { inputTokenLimit } : {}),
        ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
      });
    }
    if (byId.size >= MAX_CATALOG_ITEMS) break;
    const nextToken = typeof value.nextPageToken === "string" && value.nextPageToken.length > 0 ? value.nextPageToken : undefined;
    if (!nextToken || seenTokens.has(nextToken)) break;
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }
  const entries = [...byId.values()];
  if (!entries.length) {
    throw new GoogleCatalogError("google_catalog_failed", { at: Date.now(), kind: "invalid_catalog" });
  }
  return entries;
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
  name: "Gemini", listed: () => true, unavailable: "missing_gemini_key", secretName: "GEMINI_API_KEY", dynamicCatalog: true,
  create: ({ fetch, catalogs } = {}): Provider => {
    const p = googleProvider(), builtin = builtinGeminiModels();
    const current = () => mergeGoogleModels(builtin, catalogs?.()[GOOGLE_PROVIDER] as readonly Model<"google-generative-ai">[] | undefined);
    return { ...p, getModels: current, getAllModels: current, ...withProviderFetch(withGoogleSearch(p), fetch) };
  },
};
