import type { Api, Message, Model, StreamOptions } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import type { JsonObject } from "@earendil-works/pi-durable";
import { abortAllDurableObjects, env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isMemoryExtractPrompt } from "../src/memory/extractor";
import { isOutboundPrivacyGuardPrompt } from "../src/mind/privacy-guard";
import * as models from "../src/models";
import { BYTE_COMPACT_KEEP_RECENT_BYTES, BYTE_COMPACT_THRESHOLD_BYTES, ModelAlarm, MODEL_PROVIDERS, MAX_MODEL_REQUEST_BYTES, compactWithTimeout, estimateContextBytes, estimateMessageBytes, estimateMessagesBytes, planByteCompaction, remoteCredentials, withAlarmWaitObserver } from "../src/models";
import { CODEX_BASE_URL, CODEX_CLIENT_ID, CODEX_MODELS_URL, CODEX_SPEC, OAuthRefreshError, codexFetch, codexModel, isChatGPTCredential, isCloudflareEdgeBlock403 } from "../src/models/providers/codex";
import { GOOGLE_MODELS_URL, preserveGooglePrefixCache, withGoogleSearch } from "../src/models/providers/google";
import { RegistryDO, type ModelView } from "../src/registry";
import { ThreadDO } from "../src/thread";
import { sha256Bytes } from "../src/shared/hash";
import { subagentName } from "../src/subagent/model";
import worker from "../src/index";
import { TOKEN, extractTurnContextSection, idOf, input, reports } from "./helpers";

function admin(method: string, path: string, body?: unknown, token = TOKEN) {
  return worker.fetch(new Request(`https://test${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { ...env, ADMIN_TOKEN: TOKEN });
}

async function adminJson<T>(method: string, path: string, body?: unknown, token = TOKEN): Promise<T> {
  const res = await admin(method, path, body, token);
  if (!res.ok) throw new Error(`admin ${method} ${path} -> ${res.status}: ${await res.text()}`);
  return res.json<T>();
}

afterEach(async () => {
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const registry = () => env.REGISTRY.getByName("main");
const store = () => remoteCredentials(registry);
const keys = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(keys.publicKey), kid: "test-key", alg: "RS256", use: "sig" };
const scopes = "openid profile email offline_access";
const accessToken = (subject = "subject-a") =>
  [btoa('{"alg":"RS256"}'), btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account-" + subject } })), "sig"].join(".");
const catalog = [{ slug: "gpt-6-astra", display_name: "GPT Astra", visibility: "list" }, { slug: "gpt-6-sol", display_name: "GPT Sol", visibility: "hidden" }];

describe("byte-aware model requests and compaction", () => {
  it("passes string and binary bodies through ModelAlarm, preserves headers/signal/onWait, and rejects oversized bodies before scheduling", async () => {
    const alarmRef: { current?: ModelAlarm } = {};
    const setAlarm = vi.fn(async () => { queueMicrotask(() => alarmRef.current?.dispatch()); }), waitUntil = vi.fn((work: Promise<unknown>) => work);
    const alarm = new ModelAlarm({ storage: { setAlarm }, waitUntil } as never, { maxBodyBytes: 6 });
    alarmRef.current = alarm;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const waited: number[] = [];
    await withAlarmWaitObserver(ms => waited.push(ms), () => alarm.fetch("https://model.test", { method: "POST", body: bytes }));
    expect(fetchSpy).toHaveBeenLastCalledWith("https://model.test", expect.objectContaining({ body: bytes }));
    expect(waited).toHaveLength(1);
    expect(waited[0]).toBeGreaterThanOrEqual(0);

    const buffer = new ArrayBuffer(3);
    await alarm.fetch("https://model.test", { method: "POST", body: buffer });
    expect(fetchSpy).toHaveBeenLastCalledWith("https://model.test", expect.objectContaining({ body: buffer }));

    await alarm.fetch("https://model.test", { method: "POST", body: "你a" });
    expect(fetchSpy).toHaveBeenLastCalledWith("https://model.test", expect.objectContaining({ body: "你a" }));

    await alarm.fetch("https://model.test", { method: "POST", body: new URLSearchParams({ a: "1" }) });
    const paramsInit = fetchSpy.mock.calls.at(-1)?.[1] as RequestInit;
    expect(new Headers(paramsInit.headers).get("content-type")).toContain("application/x-www-form-urlencoded");

    const controller = new AbortController();
    const pendingAbort = alarm.fetch("https://model.test", { method: "POST", body: "ok", signal: controller.signal });
    controller.abort(new Error("cancelled"));
    await expect(pendingAbort).rejects.toThrow("cancelled");

    const okBlob = new Blob(["1234"], { type: "text/plain" });
    const okBlobReadSpy = vi.spyOn(okBlob, "arrayBuffer");
    await alarm.fetch("https://model.test", { method: "POST", body: okBlob });
    expect(okBlobReadSpy).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenLastCalledWith("https://model.test", expect.objectContaining({ body: okBlob }));

    const singleChunk = new Uint8Array([9, 8, 7]);
    const singleStream = new ReadableStream<Uint8Array>({
      start(ctrl) { ctrl.enqueue(singleChunk); ctrl.close(); },
    });
    await alarm.fetch("https://model.test", { method: "POST", body: singleStream });
    expect(fetchSpy).toHaveBeenLastCalledWith("https://model.test", expect.objectContaining({ body: singleChunk.buffer }));

    const oversizedBlob = new Blob(["1234567"]);
    const blobReadSpy = vi.spyOn(oversizedBlob, "arrayBuffer");
    await expect(alarm.fetch("https://model.test", { method: "POST", body: oversizedBlob })).rejects.toThrow(/request_too_large/i);
    expect(blobReadSpy).not.toHaveBeenCalled();

    let pulls = 0, cancelled = false;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulls++;
        ctrl.enqueue(new Uint8Array([1, 2, 3, 4]));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await expect(alarm.fetch("https://model.test", { method: "POST", body: oversizedStream })).rejects.toThrow(/request_too_large/i);
    expect(cancelled).toBe(true);
    expect(pulls).toBe(2);

    const oversizedRequest = new Request("https://model.test", { method: "POST", body: "1234567" });
    await expect(alarm.fetch(oversizedRequest)).rejects.toThrow(/request_too_large/i);

    await expect(alarm.fetch("https://model.test", { method: "POST", body: "你好a" })).rejects.toThrow(/request_too_large/i);
    expect(setAlarm).toHaveBeenCalledTimes(7);
    expect(MAX_MODEL_REQUEST_BYTES).toBe(18 * 1024 * 1024);
    expect(isContextOverflow({ role: "assistant", content: [], stopReason: "error", errorMessage: "request_too_large: model request body (7 bytes) exceeds limit (6 bytes)", provider: "test", model: "test", api: "test", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })).toBe(true);
  });

  it("budgets image bytes and selects exact tail tokens without double-counting", () => {
    const old = { role: "user", content: "x".repeat(4_000) } as Message;
    const assistant = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "shot", arguments: {} }] } as unknown as Message;
    const toolImage = { role: "toolResult", toolCallId: "c1", toolName: "shot", isError: false, content: [{ type: "image", data: "a".repeat(2_000), mimeType: "image/png" }] } as Message;
    const recentUser = { role: "user", content: "latest reply" } as Message;
    const view = { head: undefined, contributions: [[old], [assistant], [toolImage], [recentUser]] } as never;
    expect(estimateMessageBytes(toolImage)).toBeGreaterThan(2_000);
    const total = estimateContextBytes(view);
    const plan = planByteCompaction(view, total - 1, 1_500);
    expect(plan.shouldCompact).toBe(true);
    expect(plan.keepRecentTokens).toBe(Math.max(1, estimateMessageTokens(recentUser)));
    expect(planByteCompaction(view, total + 1, 1_500).shouldCompact).toBe(false);

    const hugeTail = { role: "user", content: [{ type: "image", data: "b".repeat(2_000), mimeType: "image/png" }] } as Message;
    const hugeView = { head: undefined, contributions: [[old], [hugeTail]] } as never;
    const hugePlan = planByteCompaction(hugeView, 1_000, 500);
    expect(hugePlan.shouldCompact).toBe(true);
    expect(hugePlan.keepRecentTokens).toBe(Math.max(1, estimateMessageTokens(hugeTail)));

    const noCandidateView = { head: undefined, contributions: [[assistant], [toolImage]] } as never;
    expect(planByteCompaction(noCandidateView, 100, 100).shouldCompact).toBe(false);
    expect(estimateMessagesBytes([old, assistant, toolImage, recentUser])).toBe(estimateMessageBytes(old) + estimateMessageBytes(assistant) + estimateMessageBytes(toolImage) + estimateMessageBytes(recentUser) + 16);
    expect(BYTE_COMPACT_THRESHOLD_BYTES).toBe(12 * 1024 * 1024);
    expect(BYTE_COMPACT_KEEP_RECENT_BYTES).toBe(4 * 1024 * 1024);
  });

  it("awaits submissionId, distinguishes noop, aborts timeouts, and clears flags in compactWithTimeout", async () => {
    const clearTraceBinding = vi.fn();
    const waitSub = vi.fn(async () => ({ status: "done" }));
    const abortTask = vi.fn(async () => {});
    const runtime = {
      selection: { provider: "test", id: "m" },
      switchCompacting: false,
      byteCompactKeepTokens: undefined as number | undefined,
      clearTraceBinding,
      root: { compact: vi.fn(async () => 42) },
      harness: {
        waitForTask: vi.fn(async () => ({ state: { status: "terminal", outcome: { status: "completed", result: { submissionId: 7 } } } })),
        submission: vi.fn(async () => ({ wait: waitSub })),
        abortTask,
      },
    };
    const compacted = await compactWithTimeout(runtime as never, { keepRecentTokens: 123, timeoutMs: 1_000 });
    expect(compacted).toEqual({ status: "compacted", taskId: 42 });
    expect(waitSub).toHaveBeenCalledTimes(1);
    expect(runtime.switchCompacting).toBe(false);
    expect(runtime.byteCompactKeepTokens).toBeUndefined();

    runtime.harness.waitForTask.mockResolvedValueOnce({ state: { status: "terminal", outcome: { status: "completed", result: { submissionId: undefined as never } } } });
    const noop = await compactWithTimeout(runtime as never, { keepRecentTokens: 123, timeoutMs: 1_000 });
    expect(noop).toEqual({ status: "noop", taskId: 42 });
    expect(runtime.switchCompacting).toBe(false);
    expect(runtime.byteCompactKeepTokens).toBeUndefined();

    let settleHung: (() => void) | undefined;
    abortTask.mockImplementationOnce(async () => { settleHung?.(); });
    runtime.harness.waitForTask.mockImplementationOnce(() => new Promise(resolve => { settleHung = () => resolve({ state: { status: "terminal", outcome: { status: "aborted" } } } as never); }));
    const timedOut = await compactWithTimeout(runtime as never, { keepRecentTokens: 456, timeoutMs: 15 });
    expect(timedOut).toEqual({ status: "timed_out", taskId: 42 });
    expect(abortTask).toHaveBeenCalledWith(42, expect.anything());
    expect(runtime.switchCompacting).toBe(false);
    expect(runtime.byteCompactKeepTokens).toBeUndefined();
  });
});

type Begin = { url: string; verifier: string; redirectUri: string; state: string };
type Step = { tool: string; args: JsonObject } | { text: string } | ((outputs: string[]) => Step);

function network(overrides: Record<string, (req: Request) => Promise<Response>> = {}) {
  const sent: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const req = new Request(url, init); sent.push(req.url);
    if (overrides[req.url]) return overrides[req.url]!(req);
    if (req.url.endsWith("/.well-known/jwks.json")) return Response.json({ keys: [jwk] });
    if (req.url === CODEX_MODELS_URL) return Response.json({ models: catalog });
    if (req.url.endsWith("/.well-known/openid-configuration")) return Response.json({ revocation_endpoint: "https://auth.openai.com/api/accounts/oauth/revoke" });
    if (req.url.endsWith("/api/accounts/oauth/revoke")) return new Response(null, { status: 200 });
    throw new Error("unexpected network: " + req.url);
  });
  return sent;
}

async function begin(accountId?: string) {
  const { ticket } = await adminJson<{ ticket: string }>("POST", "/admin/model/oauth/codex/start", accountId ? { accountId } : {});
  const pending = await adminJson<Begin>("POST", "/admin/model/oauth/codex/bridge/begin", { port: 1455 }, ticket);
  return { ticket, pending };
}

async function complete(attempt: Awaited<ReturnType<typeof begin>>, subject = "subject-a") {
  const id = await new SignJWT({ email: "owner@example.test", nonce: new URL(attempt.pending.url).searchParams.get("nonce") })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" }).setIssuer("https://auth.openai.com")
    .setAudience(CODEX_CLIENT_ID).setSubject(subject).setExpirationTime("1h").sign(keys.privateKey);
  return admin("POST", "/admin/model/oauth/codex/bridge/complete", {
    callbackUrl: `${attempt.pending.redirectUri}?code=secret&state=${attempt.pending.state}&client_id=${CODEX_CLIENT_ID}`,
    tokens: { access_token: accessToken(subject), refresh_token: "refresh-" + subject, token_type: "Bearer", expires_in: 3600, scope: scopes, id_token: id },
  }, attempt.ticket);
}

async function login(subject = "subject-a") {
  const a = await begin();
  expect((await complete(a, subject)).status).toBe(200);
  return a;
}

async function selectModel(model: ModelView["current"]) {
  const { revision } = await adminJson<ModelView>("GET", "/admin/model");
  return admin("PUT", "/admin/model", { model, expectedRevision: revision });
}

function setupRoleModels(parentSteps: Step[], childSteps: Step[]) {
  const calls = { parent: [] as { model: string; identity: string }[], child: [] as { model: string }[] };
  const outputs = { parent: [] as string[], child: [] as string[] };
  const captured = new Set<string>();
  let activeId = "unknown";
  const faux = fauxProvider({ models: [{ id: "test" }, { id: "fast" }, { id: "worker" }, { id: "pro", reasoning: true }], tokensPerSecond: Infinity });
  const respond: FauxResponseFactory = transcript => {
    faux.setResponses([respond]);
    if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isMemoryExtractPrompt(m.content))) return fauxAssistantMessage("[]");
    if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isOutboundPrivacyGuardPrompt(m.content))) return fauxAssistantMessage('{"allow":true}');
    const role = transcript.messages.some(m => m.role === "system" && m.sections?.subagent) ? "child" : "parent";
    const lastUser = transcript.messages.findLast(m => m.role === "user");
    const lastText = typeof lastUser?.content === "string" ? lastUser.content : lastUser?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "";
    for (const m of transcript.messages) {
      if (m.role === "toolResult" && !captured.has(m.toolCallId)) {
        captured.add(m.toolCallId);
        outputs[role].push(m.content.filter(b => b.type === "text").map(b => b.text).join(""));
      }
    }
    if (role === "parent") calls.parent.push({ model: activeId, identity: extractTurnContextSection(lastText, "turn-identity") });
    else calls.child.push({ model: activeId });
    let next = (role === "parent" ? parentSteps : childSteps).shift();
    while (typeof next === "function") next = next(outputs[role]);
    if (!next) return fauxAssistantMessage("完");
    return "tool" in next ? fauxAssistantMessage([fauxToolCall(next.tool, next.args)], { stopReason: "toolUse" }) : fauxAssistantMessage(next.text);
  };
  faux.setResponses([respond]);
  const openSpy = vi.spyOn(models, "openModels").mockImplementation(() => {
    const m = createModels();
    m.setProvider({
      ...faux.provider,
      stream: ((model, c, o) => { activeId = model.id; return faux.provider.stream(model, c, o); }) as typeof faux.provider.stream,
      streamSimple: ((model, c, o) => { activeId = model.id; return faux.provider.streamSimple(model, c, o); }) as typeof faux.provider.streamSimple,
    });
    return m;
  });
  return { calls, outputs, openSpy };
}

describe("models, OAuth, providers, compaction and model_manage", () => {
  it("supports Codex PKCE OAuth, catalog_pending recovery, refresh errors, logout, and missing vault reporting", async () => {
    network();
    expect((await adminJson<ModelView>("GET", "/admin/model")).codex.loggedIn).toBe(false);
    expect((await selectModel({ provider: "openai-codex", id: "gpt-6-astra" })).status).toBe(400);
    const attempt = await login("subject-a");
    const authUrl = new URL(attempt.pending.url);
    expect(sha256Bytes(attempt.pending.verifier).toString("base64url")).toBe(authUrl.searchParams.get("code_challenge"));
    expect((await adminJson<ModelView>("GET", "/admin/model")).codex).toMatchObject({ loggedIn: true, email: "owner@example.test" });

    // Multi-account catalog failure keeps active account working & recovers on codexSelect
    const firstId = (await registry().modelView()).codex.activeId!;
    const second = await begin();
    network({ [CODEX_MODELS_URL]: async () => Response.json({ error: { code: "unsupported_country_region_territory" } }, { status: 403, headers: { "x-request-id": "req-1" } }) });
    const saved = await (await complete(second, "subject-b")).json<{ accountId: string; status: string }>();
    expect(saved.status).toBe("catalog_pending");
    expect((await registry().modelView()).codex.activeId).toBe(firstId);
    network();
    await registry().codexSelect(saved.accountId);
    expect((await registry().modelView()).codex.activeId).toBe(saved.accountId);
    expect((await store().read("openai-codex"))).toMatchObject({ refresh: "refresh-subject-b" });

    // OAuthRefreshError aborted check + missing OAUTH_STORE_KEY check + logout
    await expect(store().modify("openai-codex", async () => { throw new OAuthRefreshError({ at: Date.now(), kind: "aborted" }); })).rejects.toThrow("token_exchange");
    expect((await selectModel({ provider: "openai-codex", id: "gpt-6-astra" })).status).toBe(200);
    expect((await selectModel({ provider: "faux", id: "test" })).status).toBe(200);
    await adminJson("POST", "/admin/model/oauth/codex/logout");
    expect((await adminJson<ModelView>("GET", "/admin/model")).codex.activeId).toBeUndefined();
    await registry().codexSelect(firstId);
    await adminJson("POST", "/admin/model/oauth/codex/logout");
    const loggedOutView = await adminJson<ModelView>("GET", "/admin/model");
    expect(loggedOutView.codex.loggedIn).toBe(false);
    expect((await selectModel({ provider: "openai-codex", id: "gpt-6-astra" })).status).toBe(400);

    await runInDurableObject(registry(), async (_i, state) => {
      const noVault = new RegistryDO(state, { ...env, OAUTH_STORE_KEY: undefined });
      await expect(noVault.codexLoginStart()).rejects.toThrow("unconfigured");
    });
  });

  it("calls Codex native Responses SSE with store=false, developer prefix, and Google Search payload wrapper", async () => {
    network(); await login("subject-a");
    expect((await selectModel({ provider: "openai-codex", id: "gpt-6-astra", reasoningEffort: "high" })).status).toBe(200);
    const reqs: { headers: Headers; body: Record<string, unknown> }[] = [];
    network({
      [CODEX_BASE_URL + "/responses"]: async req => {
        reqs.push({ headers: req.headers, body: await req.json() });
        return new Response([
          { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "好的" }] } },
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } },
        ].map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    expect(await env.THREAD.getByName("owner").submit(input(1, "你好", 10000001))).toEqual({ status: "done" });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.headers.get("chatgpt-account-id")).toBe("account-subject-a");
    expect(reqs[0]!.body).toMatchObject({ model: "gpt-6-astra", store: false, stream: true, reasoning: { effort: "high" } });
    expect(isChatGPTCredential(await store().read("openai-codex"))).toBe(true);

    let googlePayload: unknown;
    const wrappedGoogle = withGoogleSearch({
      stream: ((m: Model<Api>, _c: unknown, opts?: StreamOptions) => {
        void Promise.resolve(opts?.onPayload?.({ tools: [], contents: [{ role: "model", parts: [{ functionCall: { name: "x", args: {} } }] }] }, m)).then(p => { googlePayload = p; });
        return fauxAssistantMessage("ok") as never;
      }) as never,
      streamSimple: ((m: Model<Api>, _c: unknown, opts?: StreamOptions) => {
        void Promise.resolve(opts?.onPayload?.({ tools: [], contents: [{ role: "model", parts: [{ functionCall: { name: "x", args: {} } }] }] }, m)).then(p => { googlePayload = p; });
        return fauxAssistantMessage("ok") as never;
      }) as never,
    });
    const gMod = models.openModels(env, store()).getModels("google")[0]!;
    wrappedGoogle.streamSimple(gMod, { messages: [] } as never, { agentWebSearch: true } as StreamOptions);
    await expect.poll(() => googlePayload, { timeout: 6_000 }).toMatchObject({
      config: { tools: [{ googleSearch: {} }] },
      contents: [{ role: "model", parts: [{ functionCall: { name: "x" }, thoughtSignature: "skip_thought_signature_validator" }] }],
    });

    // preserveGooglePrefixCache merges mid-conversation system sections without separating toolCall -> toolResult
    const cached = preserveGooglePrefixCache({
      messages: [
        { role: "system", content: "base", sections: { a: "1" }, timestamp: 1 },
        { role: "user", content: "q", timestamp: 2 },
        { role: "assistant", content: [fauxToolCall("t", {})], api: "google-generative-ai", provider: "google", model: "gemini", usage: {} as never, stopReason: "toolUse", timestamp: 3 },
        { role: "system", content: "", sections: { a: "2", b: "new" }, timestamp: 4 },
        { role: "toolResult", toolCallId: "call_1", toolName: "t", content: [{ type: "text", text: "res" }], isError: false, timestamp: 5 },
      ],
    } as never);
    expect(cached.messages.filter(m => m.role === "system")).toHaveLength(1);
    const toolResIdx = cached.messages.findIndex(m => m.role === "toolResult");
    expect(cached.messages[toolResIdx - 1]!.role).toBe("assistant");
    expect(JSON.stringify(cached.messages.at(-1))).toContain('Updated system prompt section \\"a\\"');

    // Codex 403 edge block normalization
    const raw403 = new Response("<html><title>Attention Required! | Cloudflare</title><body>Just a moment... Ray ID: 0123456789abcdef</body></html>", {
      status: 403, headers: { "content-type": "text/html", "cf-ray": "0123456789abcdef-SIN" },
    });
    expect(isCloudflareEdgeBlock403(raw403, await raw403.clone().text())).toBe(true);
    const norm403 = await codexFetch(async () => raw403)("https://chatgpt.com/backend-api/codex/responses");
    expect(norm403.status).toBe(403);
    expect(await norm403.text()).toContain("Cloudflare edge service temporarily unavailable");
  });

  it("shares Codex credentials for imagegen in web chat and dispatches ModelAlarm on alarm", async () => {
    network(); await login("subject-a");
    await store().modify("google", async () => ({ type: "api_key", key: "synthetic-gemini" }));
    const gId = models.openModels(env, store()).getModels("google")[0]!.id;
    expect((await selectModel({ provider: "google", id: gId })).status).toBe(200);
    const spec = MODEL_PROVIDERS.google!, orig = spec.create;
    const faux = fauxProvider({ provider: "google", models: [{ id: gId }], tokensPerSecond: Infinity });
    let step = 0;
    const respond: FauxResponseFactory = t => {
      faux.setResponses([respond]);
      if (step++ === 0) return fauxAssistantMessage(fauxToolCall("codemode", { code: 'const r = await tools.generate_image({ prompt: "画一只猫" }); text(typeof r === "string" ? r : JSON.stringify(r));' }), { stopReason: "toolUse" });
      const toolRes = t.messages.findLast(m => m.role === "toolResult");
      if (toolRes?.role === "toolResult" && toolRes.toolName === "codemode") {
        const resText = toolRes.content.filter(b => b.type === "text").map(b => b.text).join("");
        const imagePath = JSON.parse(resText.slice(resText.indexOf("{"))).path as string;
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "已生成", attachments: [{ path: imagePath }], final: true }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("done");
    };
    faux.setResponses([respond]);
    vi.spyOn(spec, "create").mockImplementation(opts => ({ ...orig(opts), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple }));
    let alarmDispatched = 0;
    const origDispatch = ModelAlarm.prototype.dispatch;
    vi.spyOn(ModelAlarm.prototype, "dispatch").mockImplementation(function (this: ModelAlarm) { if (this.pending) alarmDispatched++; return origDispatch.call(this); });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/mQAAAAASUVORK5CYII=";
    network({
      [CODEX_BASE_URL + "/images/generations"]: async req => {
        expect(req.headers.get("authorization")).toBe("Bearer " + accessToken("subject-a"));
        expect(req.headers.get("chatgpt-account-id")).toBe("account-subject-a");
        return Response.json({ data: [{ b64_json: png }] });
      },
    });

    await env.THREAD.getByName("owner").submitWeb("owner", crypto.randomUUID(), "生成猫");
    await expect.poll(async () => (await adminJson<{ messages: { role: string; text: string }[] }>("GET", "/admin/threads/owner/chat")).messages
      .some(m => m.role === "assistant" && m.text === "已生成"), { timeout: 6_000 }).toBe(true);
    expect(alarmDispatched).toBe(1);
  });

  it("compacts CJK-aware contexts, awaits failure hooks in compactAndSwitchModel, and switches models via model_manage", async () => {
    const smallModel = { ...models.openModels({ ...env, GEMINI_API_KEY: "k" }, store()).getModel("google", "gemini-4-carbon")!, contextWindow: 32_000 };
    const prompt = `<conversation>\n${Array.from({ length: 40 }, (_, i) => `[User]: 早期 ${i} ${"中".repeat(2500)}`).join("\n\n")}\n\n[Assistant]: 最新回复\n</conversation>\n\nThe messages above are a conversation to summarize.`;
    const clamped = models.clampCompactionContext(smallModel, { messages: [{ role: "system", content: "sum", timestamp: 1 }, { role: "user", content: [{ type: "text", text: prompt }], timestamp: 2 }] }, { maxTokens: 8_000 });
    const outText = (clamped.messages[1]!.content as { text: string }[])[0]!.text;
    expect(models.estimateTextTokens(outText)).toBeLessThanOrEqual(11_520);
    expect(outText).toContain("[Assistant]: 最新回复");

    const events: string[] = [];
    await models.compactAndSwitchModel({
      harness: {} as models.SwitchCompactRuntime["harness"],
      root: { compact: async () => { throw new Error("compact_failed"); }, configure: async () => { events.push("configure"); } } as unknown as models.SwitchCompactRuntime["root"],
      selection: { provider: "deepseek", id: "deepseek-chat" },
      clearTraceBinding: () => {},
    }, () => ({ getModel: () => ({ id: "stub" }) as never, checkAuth: async () => ({ ok: true }) as never }), { provider: "google", id: "gemini-4-hydrogen" }, {
      onPrimaryFailed: async () => { await Promise.resolve(); events.push("primary_failed"); },
      onFallbackFailed: async () => { await Promise.resolve(); events.push("fallback_failed"); },
    });
    expect(events).toEqual(["primary_failed", "configure", "fallback_failed"]);

    // model_manage switches subagent & background models and rejects subagent-turn model mutations
    const { calls, outputs, openSpy } = setupRoleModels(
      [
        { tool: "codemode", args: { code: 'text(JSON.stringify(await tools.model_manage({ action: "set", target: "subagent", model: { provider: "faux", id: "worker" } })));' } },
        { tool: "subagent", args: { action: "spawn", task: "检查", summary: "模型切换验证" } },
        out => ({ tool: "subagent", args: { action: "set_model", id: idOf(out[1]!), model: { provider: "faux", id: "pro" } } }),
        { text: "已派出" },
        out => ({ tool: "subagent", args: { action: "set_model", id: idOf(out[1]!), model: { provider: "faux", id: "fast" } } }),
        { text: "汇报完毕" },
      ],
      [{ text: "子任务完成" }],
    );
    const owner = env.THREAD.getByName("owner");
    expect(await owner.submit(input(1, "派出并切换子模型 " + "文".repeat(3000), 10000001))).toEqual({ status: "done" });
    const cid = idOf(outputs.parent[1]!);
    await reports("owner", 1);
    expect(calls.child[0]!.model).toBe("worker");
    expect((await env.SUBAGENT.getByName(subagentName("owner", cid)).status())?.meta.model).toEqual({ provider: "faux", id: "pro" });
    expect(outputs.parent.some(o => o.includes("只有 owner 权限的非子任务交互回合"))).toBe(true);

    expect(await owner.submit({ ...input(2, "积累上下文一", 10000001), text: "积累上下文一 " + "文".repeat(45_000) })).toEqual({ status: "done" });
    expect(await owner.submit({ ...input(3, "积累上下文二", 10000001), text: "积累上下文二 " + "文".repeat(45_000) })).toEqual({ status: "done" });

    openSpy.mockRestore();
    await Promise.all([evictDurableObject(registry()), evictDurableObject(owner)]);
    await store().modify("google", async () => ({ type: "api_key", key: "synthetic-gemini" }));
    const gMod = models.openModels(env, store()).getModels("google")[0]!;
    const spec = MODEL_PROVIDERS.google!, origCreate = spec.create;
    const fauxG = fauxProvider({ provider: "google", models: [{ id: gMod.id }], tokensPerSecond: Infinity });
    const gRespond: FauxResponseFactory = () => { fauxG.setResponses([gRespond]); return fauxAssistantMessage("摘要或回答"); };
    fauxG.setResponses([gRespond]);
    vi.spyOn(spec, "create").mockImplementation(opts => ({ ...origCreate(opts), stream: fauxG.provider.stream, streamSimple: fauxG.provider.streamSimple }));
    const rev = (await adminJson<ModelView>("GET", "/admin/model")).revision;
    expect((await admin("PUT", "/admin/model", { model: { provider: "google", id: gMod.id }, subagentModel: null, expectedRevision: rev })).status).toBe(200);
    expect(await owner.submit(input(4, "触发切模型压缩", 10000001))).toEqual({ status: "done" });
    await expect.poll(() => runInDurableObject(owner, async i => (await i.events({ kind: "session_compact", limit: 5 })).events.length), { timeout: 6_000 }).toBeGreaterThanOrEqual(1);
  });

  it("aborts timed-out switch compaction without blocking fallback and enforces Codex/backgroundModel compaction bounds", async () => {
    // 1. Unit timeout + abortTask skips redundant second blocking fallback
    let compactCalls = 0, abortCalls = 0;
    const events: string[] = [];
    let releaseWait!: () => void;
    const waitGate = new Promise<void>(r => { releaseWait = r; });
    await models.compactAndSwitchModel({
      harness: {
        waitForTask: async () => {
          await waitGate;
          return { state: { status: "terminal", outcome: { status: "aborted" } } } as never;
        },
        abortTask: async () => {
          abortCalls++;
          releaseWait();
          return "marked" as const;
        },
      } as unknown as models.SwitchCompactRuntime["harness"],
      root: {
        compact: async () => { compactCalls++; return 1 as never; },
        configure: async () => { events.push("configure"); },
      } as unknown as models.SwitchCompactRuntime["root"],
      selection: { provider: "openai-codex", id: "gpt-6-astra" },
      clearTraceBinding: () => {},
    }, () => ({ getModel: () => ({ id: "stub" }) as never, checkAuth: async () => ({ ok: true }) as never }), { provider: "google", id: "gemini-4-carbon" }, {
      onPrimaryFailed: async (_f, _t, err) => { events.push(err instanceof Error ? err.message : "failed"); },
    }, { timeoutMs: 25 });
    expect(compactCalls).toBe(1);
    expect(abortCalls).toBe(1);
    expect(events).toEqual(["switch_compact_timeout", "configure"]);

    // 2. Codex Responses compaction sends low reasoning, omits max_output_tokens, and bounds oversized summary;
    //    backgroundModel routes compaction to configured lightweight model;
    //    live ThreadDO syncModel aborts timed-out compaction and unblocks queued messages.
    network(); await login("subject-a");
    await store().modify("google", async () => ({ type: "api_key", key: "synthetic-gemini" }));
    const gMod = models.openModels(env, store()).getModels("google")[0]!;
    expect((await selectModel({ provider: "openai-codex", id: "gpt-6-astra", reasoningEffort: "high" })).status).toBe(200);

    const codexBodies: Record<string, unknown>[] = [];
    let hangCodex = false;
    let abortedFetches = 0;
    const hugeSummaryText = Array.from({ length: 240 }, (_, i) => `- Codex item ${i}: ${"z".repeat(140)}`).join("\n");
    network({
      [CODEX_BASE_URL + "/responses"]: async req => {
        const body = await req.json() as Record<string, unknown>;
        codexBodies.push(body);
        if (hangCodex) {
          if (req.signal.aborted) {
            abortedFetches++;
            throw new DOMException("aborted", "AbortError");
          }
          return new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener("abort", () => { abortedFetches++; reject(new DOMException("aborted", "AbortError")); }, { once: true });
          });
        }
        const isCompactionReq = JSON.stringify(body.input).includes("context summarization assistant");
        const replyText = isCompactionReq ? hugeSummaryText : `首轮回复 ${"A".repeat(38_000)}`;
        return new Response([
          { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: replyText }] } },
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } } },
        ].map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
      },
    });

    const spec = MODEL_PROVIDERS.google!, origCreate = spec.create;
    const fauxG = fauxProvider({ provider: "google", models: [{ id: gMod.id }], tokensPerSecond: 0 });
    const gRespond: FauxResponseFactory = () => { fauxG.setResponses([gRespond]); return fauxAssistantMessage("轻量模型摘要或回答"); };
    fauxG.setResponses([gRespond]);
    vi.spyOn(spec, "create").mockImplementation(opts => ({ ...origCreate(opts), stream: fauxG.provider.stream, streamSimple: fauxG.provider.streamSimple }));

    const owner = env.THREAD.getByName("owner");
    expect(await owner.submit(input(1, "先聊一轮 " + "B".repeat(38_000), 10000001))).toEqual({ status: "done" });
    expect(await owner.submit(input(2, "再聊一轮 " + "C".repeat(38_000), 10000001))).toEqual({ status: "done" });

    const compactStart = await owner.compactSession("owner");
    expect(compactStart).toMatchObject({ status: "started" });
    await expect.poll(async () => (await owner.sessionHistory("owner")).entries.some(e => e.kind === "pi.compaction"), { timeout: 6_000 }).toBe(true);
    const compactReq = codexBodies.find(b => JSON.stringify(b.input).includes("context summarization assistant"));
    expect(compactReq).toBeDefined();
    expect(compactReq).toMatchObject({ reasoning: { effort: "high" }, text: { verbosity: "low" } });
    expect("max_output_tokens" in compactReq!).toBe(false);
    const savedSummary = await runInDurableObject(owner, (_i, s) =>
      s.storage.sql.exec<{ record: string }>("SELECT record FROM pi_entries WHERE record LIKE '%pi.compaction%' ORDER BY id DESC LIMIT 1").one().record,
    );
    expect(savedSummary).not.toContain("summary truncated at compaction budget");

    // Set backgroundModel -> google and trigger another manual compaction after one more turn
    const rev1 = (await adminJson<ModelView>("GET", "/admin/model")).revision;
    expect((await admin("PUT", "/admin/model", { model: { provider: "openai-codex", id: "gpt-6-astra", reasoningEffort: "high" }, backgroundModel: { provider: "google", id: gMod.id }, expectedRevision: rev1 })).status).toBe(200);
    expect(await owner.submit(input(3, "后台压缩前置对话 " + "E".repeat(38_000), 10000001))).toEqual({ status: "done" });
    expect(await owner.submit(input(4, "继续补充上下文 " + "F".repeat(38_000), 10000001))).toEqual({ status: "done" });
    const compact2 = await owner.compactSession("owner");
    if (!("taskId" in compact2)) throw new Error(`unexpected compact result: ${JSON.stringify(compact2)}`);
    await expect.poll(
      () => runInDurableObject(owner, async i => (await i.events({ kind: "session_compact", limit: 10 })).events.filter(e => (e.detail as { taskId?: number }).taskId === compact2.taskId).length),
      { timeout: 6_000 },
    ).toBe(1);
    await expect.poll(
      async () => (await adminJson<{ requests: { provider: string; model: string; status: string }[] }>("GET", "/admin/requests?purpose=compaction&limit=20")).requests,
      { timeout: 6_000 },
    ).toContainEqual(expect.objectContaining({ provider: "google", status: "done" }));

    expect(await owner.submit({ ...input(5, "继续追加上下文", 10000001), text: "继续追加上下文 " + "G".repeat(45_000) })).toEqual({ status: "done" });
    const rev2 = (await adminJson<ModelView>("GET", "/admin/model")).revision;
    expect((await admin("PUT", "/admin/model", { model: { provider: "google", id: gMod.id }, backgroundModel: null, expectedRevision: rev2 })).status).toBe(200);
    await runInDurableObject(owner, inst => {
      (inst as unknown as { switchCompactTimeoutMs: number }).switchCompactTimeoutMs = 300;
    });
    hangCodex = true;
    expect(await owner.submit(input(6, "切模型后不能卡死", 10000001))).toEqual({ status: "done" });
    await expect.poll(() => abortedFetches, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
    const switchEvents = await runInDurableObject(owner, async i => (await i.events({ kind: "session_compact", limit: 10 })).events);
    expect(switchEvents.some(e => (e.detail as { reason?: string }).reason === "model_switch")).toBe(false);
  });

  it("keeps Astra pricing and sends regular Codex tools alongside hosted search", async () => {
    const model = codexModel({
      slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", visibility: "list", input_modalities: ["text"],
      context_window: 400_000, max_output_tokens: 128_000, supported_reasoning_levels: [{ effort: "high" }],
    });
    expect(model.cost).toMatchObject({
      input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
      tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
    });
    const tools = ["subagent", "sendIM"].map(name => ({ name, description: name, parameters: { type: "object", properties: {} } }));
    const context = normalizeContext({ tools, messages: [{ role: "user", content: "并发派发", timestamp: 1 }] });
    let request!: Request;
    const codex = CODEX_SPEC.create({ fetch: async (url, init) => {
      request = new Request(url, init);
      return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
    } });
    const result = await codex.streamSimple(model, context, { ...models.agentSearchOption, apiKey: accessToken(), transport: "sse" }).result();
    expect(result.stopReason).toBe("stop");
    const body = await request.json<{ tools: unknown[]; input: { type?: string }[] }>();
    expect(body.tools).toEqual([...tools.map(({ name }) => expect.objectContaining({ type: "function", name })), { type: "web_search", external_web_access: true }]);
    expect(body.input.some(item => item.type === "additional_tools")).toBe(false);
    expect(model.compat).toMatchObject({
      supportsMidConvoEffort: false, supportsLongCacheRetention: false, supportsExplicitPromptCacheMode: false, supportsMaxOutputTokens: false,
      supportsOpenAIGrammarTools: false, supportsAdditionalTools: false, supportsToolSearch: false, supportsMidConvoSystemMessages: false,
    });
  });

  it("exposes built-in gemini-helium and refreshes, merges, persists, and routes dynamic Gemini models", async () => {
    const builtinIds = models.openModels(env, store()).getModels("google").map(m => m.id);
    expect(builtinIds).toContain("gemini-helium");
    expect(builtinIds).toContain("gemini-4-carbon");
    expect(builtinIds).toContain("gemini-4-hydrogen");
    expect(builtinIds).toContain("gemini-4-neon");

    const missingRes = await admin("POST", "/admin/model/providers/google/catalog");
    expect(missingRes.status).toBe(400);
    expect(await missingRes.json()).toEqual({ error: "missing_gemini_key" });

    await store().modify("google", async () => ({ type: "api_key", key: "synthetic-gemini-refresh" }));
    const catalogRequests: { url: string; apiKey: string | null }[] = [];
    let novaCalls = 0;
    const isCatalogEndpoint = (url: string) => {
      const parsed = new URL(url);
      return parsed.origin + parsed.pathname === GOOGLE_MODELS_URL;
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const req = new Request(url, init);
      if (isCatalogEndpoint(req.url)) {
        catalogRequests.push({ url: req.url, apiKey: req.headers.get("x-goog-api-key") });
        const parsed = new URL(req.url);
        if (!parsed.searchParams.get("pageToken")) {
          return Response.json({
            models: [
              { name: "models/gemini-helium", displayName: "Gemini Helium", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-embedding-001", displayName: "Gemini Embedding", supportedGenerationMethods: ["embedContent"] },
              { name: "models/gemini-5-nova", displayName: "Gemini 5 Nova", inputTokenLimit: 2_000_000, outputTokenLimit: 32_768, thinking: true, supportedGenerationMethods: ["generateContent"] },
            ],
            nextPageToken: "p2",
          });
        }
        return Response.json({
          models: [
            { name: "models/gemini-5-nova-tts", displayName: "Gemini 5 Nova TTS", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-5-flash", displayName: "Gemini 5 Flash", thinking: false, supportedGenerationMethods: ["generateContent"] },
          ],
        });
      }
      if (req.url.includes("generativelanguage.googleapis.com/v1beta/models/gemini-5-nova")) {
        novaCalls += 1;
        return new Response("data: " + JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "来自新模型" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
        }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
      }
      throw new Error("unexpected network: " + req.url);
    });

    const refreshed = await adminJson<ModelView>("POST", "/admin/model/providers/google/catalog");
    expect(catalogRequests).toHaveLength(2);
    for (const r of catalogRequests) {
      expect(r.apiKey).toBe("synthetic-gemini-refresh");
      expect(r.url).not.toContain("key=");
    }
    const gAfter = refreshed.providers.find(p => p.id === "google")!;
    const gIds = gAfter.models.map(m => m.id);
    expect(gIds).toContain("gemini-helium");
    expect(gIds).toContain("gemini-5-nova");
    expect(gIds).toContain("gemini-5-flash");
    expect(gIds.filter(id => id === "gemini-helium")).toHaveLength(1);
    expect(gIds).not.toContain("gemini-2.5-flash");
    expect(gIds).not.toContain("gemini-embedding-001");
    expect(gIds).not.toContain("gemini-5-nova-tts");

    await runInDurableObject(registry(), async (_i, state) => {
      const reloaded = new RegistryDO(state, env);
      expect(reloaded.googleCatalog().map(m => m.id)).toContain("gemini-5-nova");
    });
    expect((await registry().googleCatalog()).map(m => m.id)).toContain("gemini-5-nova");
    expect((await adminJson<ModelView>("GET", "/admin/model")).providers.find(p => p.id === "google")!.models.map(m => m.id)).toContain("gemini-5-nova");

    const loaded = await models.loadProviderCatalogs(registry(), "google");
    const subModel = models.openModels(env, store(), undefined, () => loaded).getModel("google", "gemini-5-nova")!;
    expect(subModel).toMatchObject({
      id: "gemini-5-nova",
      name: "Gemini 5 Nova",
      contextWindow: 2_000_000,
      maxTokens: 32_768,
      reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { thinkingConfig: "level", requiresToolCallId: true, supportsStrictMode: true },
    });

    expect((await selectModel({ provider: "google", id: "gemini-5-nova" })).status).toBe(200);
    expect(await env.THREAD.getByName("owner").submit(input(91, "你好", 10000001))).toEqual({ status: "done" });
    expect(novaCalls).toBeGreaterThanOrEqual(1);

    fetchSpy.mockImplementation(async (url, init) => {
      const req = new Request(url, init);
      if (isCatalogEndpoint(req.url)) return new Response("boom", { status: 500 });
      throw new Error("unexpected network: " + req.url);
    });
    const failedRes = await admin("POST", "/admin/model/providers/google/catalog");
    expect(failedRes.status).toBe(400);
    expect(await failedRes.json()).toMatchObject({ error: "google_catalog_failed", diagnostic: { kind: "http", status: 500 } });
    expect((await registry().googleCatalog()).map(m => m.id)).toEqual(expect.arrayContaining(["gemini-5-nova", "gemini-5-flash"]));

    fetchSpy.mockImplementation(async (url, init) => {
      const req = new Request(url, init);
      if (isCatalogEndpoint(req.url)) {
        return Response.json({ models: [{ name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] }] });
      }
      throw new Error("unexpected network: " + req.url);
    });
    const emptyRes = await admin("POST", "/admin/model/providers/google/catalog");
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toMatchObject({ error: "google_catalog_failed", diagnostic: { kind: "invalid_catalog" } });
    expect((await registry().googleCatalog()).map(m => m.id)).toEqual(expect.arrayContaining(["gemini-5-nova", "gemini-5-flash"]));

    fetchSpy.mockImplementation(async (url, init) => {
      const req = new Request(url, init);
      if (isCatalogEndpoint(req.url)) {
        expect(req.headers.get("x-goog-api-key")).toBe("env-gemini-key");
        return Response.json({ models: [{ name: "models/gemini-5-pro", displayName: "Gemini 5 Pro", supportedGenerationMethods: ["generateContent"] }] });
      }
      throw new Error("unexpected network: " + req.url);
    });
    await runInDurableObject(registry(), async (_i, state) => {
      const noVault = new RegistryDO(state, { ...env, OAUTH_STORE_KEY: undefined, GEMINI_API_KEY: "env-gemini-key" });
      await noVault.googleRefreshCatalog();
      expect(noVault.googleCatalog().map(m => m.id)).toEqual(["gemini-5-pro"]);
    });
  });
});
