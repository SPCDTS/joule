import { abortAllDurableObjects, env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, type AssistantMessage, type StreamOptions } from "@earendil-works/pi-ai";
import { calculateCost, createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import tailConsumer from "../tail-consumer/src/index";
import { classifyError, logDiag, resetDiagRateLimiterForTest, type DiagRecord } from "../src/shared/diagnostics";
import { healthReport } from "../src/admin/health";
import { CODEX_SPEC, codexModel } from "../src/models/providers/codex";
import { RequestsDO } from "../src/requests/do";
import { captureModels, MAX_SYSTEM_SNAPSHOT_CHARS, requestTrace, snapshot, withTraceInput } from "../src/requests/capture";
import type { RequestDetail, RequestQuery, ToolTrace } from "../src/requests/types";
import worker from "../src/index";
import { TOKEN } from "./helpers";

const sockets: WebSocket[] = [];
const adminReq = (method: string, path: string, token: string | null = TOKEN) =>
  worker.fetch(new Request(`https://test${path}`, { method, headers: token === null ? {} : { Authorization: `Bearer ${token}` } }), { ...env, ADMIN_TOKEN: TOKEN });

afterEach(async () => {
  while (sockets.length) { try { sockets.pop()!.close(1000, "test_done"); } catch {} }
  await reset();
  await abortAllDurableObjects();
  resetDiagRateLimiterForTest();
  vi.restoreAllMocks();
});

const query = (): RequestQuery => ({ since: Date.now() - 86_400_000, until: Date.now() + 60_000, limit: 40 });
const makeDetail = (id: string, at = Date.now(), text = "你好"): RequestDetail => ({
  request: {
    id, startedAt: at, endedAt: at + 10, thread: "owner", actor: "thread", purpose: "conversation",
    provider: "faux", model: "test", status: "done", inputTokens: 14, outputTokens: 3, cacheRead: 5,
    cacheWrite: 2, reasoningTokens: 2, durationMs: 10, contextWindow: 1000,
    binding: { turnId: `turn:${id}`, inputId: `web:${id}`, generation: 0 },
  },
  context: snapshot({ messages: [{ role: "user", content: text, timestamp: at }] }),
});
const makeTool = (id: string, turnId: string, overrides: Partial<ToolTrace> = {}): ToolTrace => ({
  id, thread: "owner", actor: "thread", binding: { turnId, inputId: "web:1", generation: 0 },
  callId: `call-${id}`, name: "read", startedAt: Date.now(), endedAt: null, status: "running",
  arguments: { text: "{}", chars: 2, truncated: false }, ...overrides,
});

describe("observability, requests ledger, diagnostics and tail worker", () => {
  it("excludes an unconfigured QQ channel from overall health and flags a configured disconnect", async () => {
    const report = await healthReport({ ...env, NAPCAT_TOKEN: undefined, QQ_OWNER: undefined });
    expect(report.components.bridge).toBe("unconfigured");
    expect(report.overall).toBe("ready");
    for (const config of [{ NAPCAT_TOKEN: "test-token" }, { QQ_OWNER: "12345" }]) {
      const offline = await healthReport({ ...env, NAPCAT_TOKEN: undefined, QQ_OWNER: undefined, ...config });
      expect(offline.components.bridge).toBe("degraded");
      expect(offline.overall).toBe("degraded");
    }
  });

  it("drops all legacy retention triggers/tables, degrades snapshot_blobs hash refs gracefully, and handles alarm retention", async () => {
    const store = env.REQUESTS.getByName("main");
    const legacyTriggers = [
      "request_count_insert", "request_count_delete", "detail_bytes_insert", "detail_bytes_update",
      "detail_bytes_delete", "tool_bytes_insert", "tool_bytes_update", "tool_bytes_delete",
      "blob_bytes_insert", "blob_bytes_update", "blob_bytes_delete", "detail_refs_delete",
    ];
    const legacyTables = [
      "request_retention", "request_blob_refs", "snapshot_blobs", "agent_activity",
      "codemode_catalogs", "agent_dispatch", "trace_roots",
      "pi_observations", "admin_projection_tables", "admin_projection_changes", "admin_projection_state",
    ];
    const now = Date.now();
    await runInDurableObject(store, async (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(`DROP TABLE IF EXISTS requests; DROP TABLE IF EXISTS request_details;
        CREATE TABLE requests (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, started INTEGER NOT NULL, thread TEXT NOT NULL, model TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, duration INTEGER, record TEXT NOT NULL);
        CREATE TABLE request_details (id TEXT PRIMARY KEY, started INTEGER NOT NULL, bytes INTEGER NOT NULL, payload TEXT NOT NULL);`);
      for (const tbl of legacyTables) sql.exec(`CREATE TABLE IF NOT EXISTS ${tbl} (id INTEGER PRIMARY KEY)`);
      for (const trig of legacyTriggers) sql.exec(`CREATE TRIGGER ${trig} AFTER INSERT ON requests BEGIN SELECT 1; END`);
      const rec = JSON.stringify({ ...makeDetail("blob-row", now).request, id: "blob-row" });
      sql.exec("INSERT INTO requests(id,started,thread,model,purpose,status,record) VALUES('blob-row',?,'owner','faux/test','conversation','done',?)", now, rec);
      sql.exec("INSERT INTO request_details(id,started,bytes,payload) VALUES('blob-row',?,64,?)", now, JSON.stringify({
        context: { system: { blob: "b".repeat(64), chars: 10, truncated: false }, messages: [], tools: [], messageCount: 0, toolCount: 0, omittedMessages: 0, chars: { system: 10, messages: 0, tools: 0 }, truncated: false },
      }));
      new RequestsDO(state, env);
    });
    expect(await store.requestSnapshot("blob-row")).toMatchObject({ detailAvailable: false, context: undefined });
    expect(await store.detail("blob-row")).toMatchObject({ detailAvailable: false, context: undefined });

    await store.record({ ...makeDetail("updated", now), request: { ...makeDetail("updated", now).request, status: "running" } });
    await store.record(makeDetail("updated", now, "更新后正文"));
    await store.recordBatch([
      makeTool("t-upd", "turn:updated"),
      makeTool("t-upd", "turn:updated", { status: "done", endedAt: now + 5, result: { text: "完成", chars: 2, truncated: false } }),
    ]);
    await store.record(makeDetail("expired", now));
    await store.record({ ...makeDetail("stale", now - 2 * 3600_000), request: { ...makeDetail("stale", now - 2 * 3600_000).request, status: "running", endedAt: null } });
    await runInDurableObject(store, async (_i, state) => {
      const triggers = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='trigger'").toArray().map(r => r.name);
      for (const trig of legacyTriggers) expect(triggers).not.toContain(trig);
      const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").toArray().map(r => r.name);
      for (const tbl of legacyTables) expect(tables).not.toContain(tbl);
      expect(tables).toEqual(expect.arrayContaining(["requests", "request_details", "tool_traces", "ops_logs", "turn_timings"]));
      const cols = state.storage.sql.exec<{ name: string }>("PRAGMA table_info(requests)").toArray().map(r => r.name);
      expect(cols).toEqual(expect.arrayContaining(["turn_id", "ttft_ms", "reasoning_tokens", "cost_usd"]));
      state.storage.sql.exec("UPDATE requests SET started=? WHERE id='expired'", now - 31 * 86_400_000);
      state.storage.sql.exec("UPDATE request_details SET started=? WHERE id='updated'", now - 8 * 86_400_000);
      await state.storage.setAlarm(now + 60_000);
    });
    expect(await runDurableObjectAlarm(store)).toBe(true);
    expect(await store.detail("expired")).toBeUndefined();
    expect((await store.detail("stale"))?.request.status).toBe("interrupted");
    expect((await store.detail("updated"))?.detailAvailable).toBe(false);
    const upd = await store.toolDetail("t-upd");
    expect(upd && "result" in upd ? (upd.result as { text?: string })?.text : undefined).toBe("完成");

    // Orphaned non-main RequestsDO (`view:*` / `pi-trace:*`) wipes storage on alarm
    const orphan = env.REQUESTS.getByName("view:thread:owner");
    await runInDurableObject(orphan, async (_i, state) => {
      await state.storage.put("legacy", "stale");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(orphan)).toBe(true);
    await runInDurableObject(orphan, async (_i, state) => {
      expect(await state.storage.get("legacy")).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("evicts oldest payloads over 20000 requests and 128MiB detail budget with 80% hysteresis, and settles running tools", async () => {
    const store = env.REQUESTS.getByName("main"), now = Date.now(), seed = makeDetail("seed", now - 1000);
    await store.record(seed);
    const bigPayload = JSON.stringify({
      context: {
        system: { text: "x".repeat(1024), chars: 1024, truncated: false },
        messages: [], tools: [], messageCount: 0, toolCount: 0, omittedMessages: 0,
        chars: { system: 1024, messages: 0, tools: 0 }, truncated: false,
      },
    });
    const budget = 128 * 1024 * 1024;
    await runInDurableObject(store, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM requests"); sql.exec("DELETE FROM request_details");
      sql.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v+1 FROM n WHERE v<20000)
        INSERT INTO requests(id,started,thread,model,purpose,status,record)
        SELECT 'seed:'||v,?,'owner','faux/test','conversation','done',json_set(?,'$.id','seed:'||v) FROM n`, now - 1000, JSON.stringify(seed.request));
      // 260 * 512 KiB = 130 MiB recorded byte budget (> 128 MiB cap), while keeping Miniflare isolate RAM compact
      sql.exec("INSERT INTO request_details(id,started,bytes,payload) SELECT id,started,?,? FROM requests ORDER BY seq LIMIT 260", 512 * 1024, bigPayload);
    });
    await store.healthSummary(); // sync cached detail bytes with raw SQL seed
    const newest = makeDetail("newest", now, "y".repeat(2048));
    await store.record(newest);
    await runInDurableObject(store, async (_i, state) => {
      const scheduled = await state.storage.getAlarm();
      expect(scheduled).not.toBeNull();
      expect(scheduled!).toBeLessThanOrEqual(Date.now() + 10_000);
    });
    expect(await runDurableObjectAlarm(store)).toBe(true);
    expect(await store.detail("seed:1")).toBeUndefined();
    expect((await store.detail("seed:10"))?.detailAvailable).toBe(false);
    expect((await store.detail("newest"))?.detailAvailable).toBe(true);
    const trimmed = await store.healthSummary();
    expect(trimmed.maxDetailBytes).toBe(budget);
    expect(trimmed.detailBytes).toBeLessThanOrEqual(Math.floor(budget * 0.8));

    // Dead-zone check: entering the 90%-100% band pulls the alarm urgent and trims back down to <= 80%
    await runInDurableObject(store, (_i, state) => {
      state.storage.sql.exec("DELETE FROM request_details WHERE id != 'newest'");
      state.storage.sql.exec("INSERT INTO request_details(id,started,bytes,payload) SELECT id,started,?,? FROM requests WHERE seq >= 2 AND seq <= 123", 1024 * 1024, bigPayload);
    });
    const bandHealth = await store.healthSummary();
    expect(bandHealth.detailUtilization).toBeGreaterThanOrEqual(0.9);
    expect(bandHealth.detailUtilization).toBeLessThan(1.0);
    expect((await (await adminReq("GET", "/admin/health")).json<{ components: { requests: string } }>()).components.requests).toBe("degraded");
    await store.record(makeDetail("band-trigger", now + 1, "z"));
    expect(await runDurableObjectAlarm(store)).toBe(true);
    expect((await store.healthSummary()).detailBytes).toBeLessThanOrEqual(Math.floor(budget * 0.8));
    expect((await (await adminReq("GET", "/admin/health")).json<{ components: { requests: string } }>()).components.requests).toBe("ready");

    // Sandbox historical exit degrades health only within the 15-minute decay window
    const sbx = env.SANDBOX.getByName("owner");
    const checkSandboxHealth = async () => (await healthReport({
      ...env,
      SANDBOX: { getByName: () => ({ telemetry: async () => ({ ...(await sbx.telemetry()), status: "stopped" as const }) }) } as never,
    })).components.sandbox;
    await runInDurableObject(sbx, async (_i, state) => {
      const t = Date.now();
      await state.storage.put("sandbox:telemetry", { bootCount: 1, lastBootMs: 50, lastBootAt: t - 120_000, exitCount: 1, lastExitAt: t - 60_000, lastExitCode: "exit_137", execCount: 0, timeoutCount: 0 });
    });
    expect(await checkSandboxHealth()).toBe("degraded");
    await runInDurableObject(sbx, async (_i, state) => {
      const t = Date.now();
      await state.storage.put("sandbox:telemetry", { bootCount: 1, lastBootMs: 50, lastBootAt: t - 20 * 60_000, exitCount: 1, lastExitAt: t - 16 * 60_000, lastExitCode: "exit_137", execCount: 0, timeoutCount: 0 });
    });
    expect(await checkSandboxHealth()).toBe("ready");
    await runInDurableObject(sbx, async (_i, state) => {
      const t = Date.now();
      await state.storage.put("sandbox:telemetry", { bootCount: 2, lastBootMs: 50, lastBootAt: t - 10_000, exitCount: 1, lastExitAt: t - 60_000, lastExitCode: "exit_137", execCount: 0, timeoutCount: 0 });
    });
    expect(await checkSandboxHealth()).toBe("ready");

    // settleRunningTools transitions only matching actor/turn running tools
    await store.recordBatch([
      makeTool("t-a", "turn:x"),
      makeTool("t-b", "turn:x", { actor: "subagent:1" }),
    ]);
    expect(await store.settleRunningTools("owner", "thread", "turn:x", "interrupted")).toBe(1);
    expect((await store.toolDetail("t-a"))?.status).toBe("interrupted");
    expect((await store.toolDetail("t-b"))?.status).toBe("running");
  });

  it("uses the same provider/model key for usage, request filtering and trace labels", async () => {
    const store = env.REQUESTS.getByName("main");
    await store.record(makeDetail("bare"));
    const prefixed = makeDetail("prefixed");
    prefixed.request.model = "faux/test";
    await store.record(prefixed);
    const other = makeDetail("other");
    other.request.provider = "other";
    await store.record(other);

    const filter = new URLSearchParams({ model: "faux/test" });
    const usage = await adminReq("GET", `/admin/usage?${filter}`);
    expect(await usage.json()).toMatchObject({
      choices: ["faux/test", "other/test"],
      summary: { requests: 2, inputTokens: 28 },
      models: [{ model: "faux/test", requests: 2 }],
    });
    const page = await adminReq("GET", `/admin/requests?${filter}`);
    expect(await page.json()).toMatchObject({ requests: [
      { id: "prefixed", provider: "faux", model: "faux/test" },
      { id: "bare", provider: "faux", model: "faux/test" },
    ] });
    expect((await store.turnTrace("owner", "turn:prefixed")).observations).toMatchObject([{ label: "faux/test" }]);
  });

  it("captures stream/complete usage once, records update_steps progress, distinguishes 0 vs null on failure, and redacts secrets", async () => {
    const faux = fauxProvider({ models: [{ id: "test" }] }), base = createModels();
    const message = {
      ...fauxAssistantMessage("ok"),
      usage: { input: 7, output: 3, cacheRead: 5, cacheWrite: 2, reasoning: 2, totalTokens: 17, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const searchFlags: boolean[] = [];
    const make = (_m: unknown, _c: unknown, options?: StreamOptions & { agentWebSearch?: boolean }) => {
      searchFlags.push(!!options?.agentWebSearch);
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: "stop", message });
      return stream;
    };
    base.setProvider({ ...faux.provider, stream: make, streamSimple: make });
    const pending: Promise<unknown>[] = [];
    const models = withTraceInput("web:req-1", () =>
      captureModels(base, env, { waitUntil: p => { pending.push(p); } }, { thread: "owner", actor: "thread", purpose: "conversation" }, () => ({ turnId: "turn:1", inputId: "web:req-1", generation: 0 })),
    );
    const inputCtx = { messages: [{ role: "user" as const, content: "Authorization: Bearer never-store-this", timestamp: Date.now() }] };
    const s = models.streamSimple(faux.models[0], inputCtx);
    for await (const _e of s) {}
    await s.result();
    await models.complete(faux.models[0], inputCtx);
    await models.completeSimple(faux.models[0], inputCtx);
    await Promise.all(pending);

    const store = env.REQUESTS.getByName("main");
    const page = await store.list(query());
    expect(searchFlags).toEqual([true, true, false]);
    expect(page.requests).toHaveLength(3);
    expect(page.requests.filter(r => r.purpose === "compaction")).toHaveLength(1);
    const reqDetail = await store.detail(page.requests[0]!.id);
    expect(JSON.stringify(reqDetail)).not.toContain("never-store-this");

    // Admin requests & tools routes + update_steps turnProgress
    await store.recordBatch([
      makeTool("t-steps", "turn:1", { name: "update_steps", status: "done", steps: [{ title: "查日志", status: "done" }, { title: "修复", status: "in_progress" }] }),
    ]);
    await store.recordTurnTiming({
      thread: "owner", turnId: "turn:1", inputId: "web:1", kind: "message", origin: "web", status: "done",
      receivedAt: Date.now() - 1000, admittedAt: Date.now() - 950, queueWaitMs: 50, firstDeliveredAt: Date.now() - 200, deliveryWaitMs: 0, endedAt: Date.now() - 100, totalMs: 900,
    });
    expect(await store.turnProgress("owner", ["turn:1"])).toEqual([
      { turnId: "turn:1", active: false, steps: [{ title: "查日志", status: "done" }, { title: "修复", status: "in_progress" }] },
    ]);
    expect((await store.recentTurns("owner", 5))[0]?.turnId).toBe("turn:1");

    expect((await adminReq("GET", `/admin/requests/${page.requests[0]!.id}`)).status).toBe(200);
    expect((await adminReq("GET", "/admin/tools/t-steps")).status).toBe(404); // route matches UUID tool ids only
    const usageRes = await adminReq("GET", "/admin/usage");
    expect(usageRes.status).toBe(200);
    expect((await usageRes.json<{ summary: { requests: number } }>()).summary.requests).toBe(3);

    const uuidToolId = crypto.randomUUID(), linkedReqId = crypto.randomUUID(), callMockId = "call_mock_1";
    await store.record({
      ...makeDetail(linkedReqId, Date.now()),
      request: { ...makeDetail(linkedReqId, Date.now()).request, binding: { turnId: "turn:1", inputId: "web:1", generation: 0 }, toolCalls: [{ id: callMockId, name: "read" }] },
    });
    await store.recordBatch([makeTool(uuidToolId, "turn:1", { callId: callMockId, status: "done", result: { text: "ok", chars: 2, truncated: false } })]);
    const linkedDetailRes = await adminReq("GET", `/admin/requests/${linkedReqId}`);
    expect(linkedDetailRes.status).toBe(200);
    const linkedDetail = await linkedDetailRes.json<{ tools: { id: string; callId: string }[] }>();
    expect(linkedDetail.tools.map(t => ({ id: t.id, callId: t.callId }))).toEqual([{ id: uuidToolId, callId: callMockId }]);
    expect((await adminReq("GET", `/admin/tools/${callMockId}`)).status).toBe(404);
    expect((await adminReq("GET", `/admin/tools/${linkedDetail.tools[0]!.id}`)).status).toBe(200);

    const toolFilterTurn = "turn:tool-filter";
    const makeToolFilterRequest = (id: string, toolCalls?: { id: string; name: string }[]) => {
      const detail = makeDetail(id, Date.now());
      detail.request.binding = { turnId: toolFilterTurn, inputId: `web:${id}`, generation: 0 };
      if (toolCalls !== undefined) detail.request.toolCalls = toolCalls;
      return detail;
    };
    const legacyToolRequest = makeToolFilterRequest("tool-filter-legacy");
    const emptyToolRequest = makeToolFilterRequest("tool-filter-empty", []);
    const matchingToolRequest = makeToolFilterRequest("tool-filter-matching", [{ id: "call-root", name: "root" }]);
    await store.record(legacyToolRequest);
    await store.record(emptyToolRequest);
    await store.record(matchingToolRequest);
    const toolFilterStarted = Date.now();
    await store.recordBatch([
      makeTool("tool-filter-root", toolFilterTurn, { callId: "call-root", name: "root", startedAt: toolFilterStarted }),
      makeTool("tool-filter-child", toolFilterTurn, { callId: "call-child", parentCallId: "call-root", name: "child", startedAt: toolFilterStarted + 1 }),
      makeTool("tool-filter-unrelated", toolFilterTurn, { callId: "call-unrelated", name: "unrelated", startedAt: toolFilterStarted + 2 }),
    ]);
    expect((await store.detail(emptyToolRequest.request.id))?.tools).toEqual([]);
    expect((await store.detail(legacyToolRequest.request.id))?.tools.map(tool => tool.callId)).toEqual(["call-root", "call-child", "call-unrelated"]);
    expect((await store.detail(matchingToolRequest.request.id))?.tools.map(tool => tool.callId)).toEqual(["call-root", "call-child"]);

    // actor filter for /admin/usage and /admin/requests (subagent UUID vs thread vs invalid)
    const subActorId = crypto.randomUUID(), subReqId = crypto.randomUUID();
    const baseSub = makeDetail(subReqId, Date.now());
    await store.record({
      ...baseSub,
      request: { ...baseSub.request, actor: subActorId, purpose: "subagent", inputTokens: 100, outputTokens: 25, cacheRead: 10 },
    });
    const subReqsRes = await adminReq("GET", `/admin/requests?thread=owner&actor=${subActorId}`);
    expect(subReqsRes.status).toBe(200);
    const subReqs = (await subReqsRes.json<{ requests: { id: string; actor: string }[] }>()).requests;
    expect(subReqs.map(r => r.id)).toEqual([subReqId]);
    const subUsageRes = await adminReq("GET", `/admin/usage?thread=owner&actor=${subActorId}`);
    expect(subUsageRes.status).toBe(200);
    expect((await subUsageRes.json<{ summary: { requests: number; inputTokens: number } }>()).summary).toMatchObject({ requests: 1, inputTokens: 100 });
    const threadOnlyRes = await adminReq("GET", "/admin/requests?thread=owner&actor=thread");
    expect(threadOnlyRes.status).toBe(200);
    expect((await threadOnlyRes.json<{ requests: { id: string }[] }>()).requests.some(r => r.id === subReqId)).toBe(false);
    expect((await adminReq("GET", "/admin/requests?actor=not-a-uuid")).status).toBe(400);

    // Failure with provider-reported zero vs missing usage + HTML error sanitization + Set-Cookie stripped
    let reported = false;
    const errProvider = fauxProvider({ models: [{ id: "err" }] });
    const makeErr = (_m: unknown, _c: unknown, opts?: StreamOptions) => {
      const stream = createAssistantMessageEventStream();
      const errMsg: AssistantMessage = fauxAssistantMessage("", { stopReason: "error", errorMessage: "<html><body><h1>Request blocked</h1><p>Contact support.</p></body></html>" });
      void (async () => {
        await opts?.onResponse?.({ status: 403, headers: { "content-type": "text/html", "set-cookie": "never-cookie" } }, errProvider.models[0]);
        if (reported) await opts?.onProviderStreamEvent?.({ usage: { prompt_tokens: 0, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } } }, errProvider.models[0]);
        stream.push({ type: "error", reason: "error", error: errMsg });
      })();
      return stream;
    };
    base.setProvider({ ...errProvider.provider, stream: makeErr, streamSimple: makeErr });
    await models.complete(errProvider.models[0], { messages: [] });
    reported = true;
    await models.completeSimple(errProvider.models[0], { messages: [] });
    await Promise.all(pending);
    const errRows = (await store.list({ ...query(), status: "error" })).requests;
    expect(errRows.map(r => r.inputTokens)).toEqual([0, null]);
    expect(errRows[0]!.error).toBe("HTTP 403 · Request blocked\nContact support.");
    expect(JSON.stringify(errRows)).not.toContain("never-cookie");

    // turnTrace graph query: root turn + nested tool + dispatched subagent + report turn + request:<uuid> + 400 validation
    const traceSubId = crypto.randomUUID(), tMainReq = crypto.randomUUID(), tSubReq = crypto.randomUUID(), tReportReq = crypto.randomUUID();
    const tOuterTool = crypto.randomUUID(), tSubTool = crypto.randomUUID(), tChildTool = crypto.randomUUID(), tNow = Date.now();
    await store.record({
      ...makeDetail(tMainReq, tNow),
      request: { ...makeDetail(tMainReq, tNow).request, inputTokens: 100, outputTokens: 20, cacheRead: 40, costUsd: 0.01, binding: { turnId: "turn:trace-1", runInputId: "web:trace-1", inputId: "web:trace-1", generation: 0 }, toolCalls: [{ id: "c-outer", name: "codemode" }, { id: "c-sub", name: "subagent" }] },
    });
    await store.record({
      ...makeDetail(tSubReq, tNow + 20),
      request: { ...makeDetail(tSubReq, tNow + 20).request, actor: traceSubId, purpose: "subagent", status: "error", error: "boom", inputTokens: 50, outputTokens: 10, cacheRead: 10, costUsd: 0.005, binding: { turnId: `turn:sub:${traceSubId}:1`, runInputId: "task", inputId: "task", generation: 0 }, toolCalls: [{ id: "c-child", name: "web_search" }] },
    });
    await store.record({
      ...makeDetail(tReportReq, tNow + 50),
      request: { ...makeDetail(tReportReq, tNow + 50).request, inputTokens: 30, outputTokens: 5, cacheRead: 0, costUsd: 0.002, binding: { turnId: "turn:report-1", runInputId: `subagent-report:${traceSubId}:task`, inputId: `subagent-report:${traceSubId}:task`, generation: 0 } },
    });
    await store.recordBatch([
      makeTool(tOuterTool, "turn:trace-1", { callId: "c-outer", name: "codemode", startedAt: tNow + 5, endedAt: tNow + 15, status: "done" }),
      makeTool(tSubTool, "turn:trace-1", { callId: "c-sub", parentCallId: "c-outer", name: "subagent", startedAt: tNow + 8, endedAt: tNow + 12, status: "done", dispatch: { actor: traceSubId, inputId: "task" } }),
      makeTool(tChildTool, `turn:sub:${traceSubId}:1`, { actor: traceSubId, binding: { turnId: `turn:sub:${traceSubId}:1`, runInputId: "task", inputId: "task", generation: 0 }, callId: "c-child", name: "web_search", startedAt: tNow + 25, endedAt: tNow + 35, status: "error" }),
    ]);
    await store.recordTurnTiming({ thread: "owner", turnId: "turn:trace-1", inputId: "web:trace-1", kind: "message", origin: "web", status: "done", receivedAt: tNow - 5, admittedAt: tNow, queueWaitMs: 5, firstDeliveredAt: tNow + 60, deliveryWaitMs: 0, endedAt: tNow + 65, totalMs: 70 });
    const traceRes = await adminReq("GET", "/admin/threads/owner/trace?turn=turn:trace-1");
    expect(traceRes.status).toBe(200);
    const traceBody = await traceRes.json<{ requests: number; tools: number; children: number; failures: number; input: number; output: number; cached: number; observations: { id: string; actor: string; dispatch: string; kind: string }[] }>();
    expect(traceBody).toMatchObject({ requests: 3, tools: 3, children: 1, failures: 2, input: 180, output: 35, cached: 50 });
    expect(traceBody.observations.find(o => o.id === tSubReq)?.dispatch).toBe(tSubTool);
    expect(traceBody.observations.find(o => o.id === tReportReq)?.dispatch).toBe(`subagent-report:${traceSubId}:task`);
    const singleReqTrace = await adminReq("GET", `/admin/threads/owner/trace?turn=request:${tSubReq}`);
    expect(singleReqTrace.status).toBe(200);
    expect((await singleReqTrace.json<{ requests: number; tools: number }>())).toMatchObject({ requests: 1, tools: 1 });
    expect((await adminReq("GET", "/admin/threads/owner/trace?turn=bad")).status).toBe(400);
  });

  it("enforces diagnostics redaction, rate limits, error/warn ring caps, /admin/logs filtering, and tail consumer limits", async () => {
    expect(classifyError(new DOMException("timed out", "TimeoutError"))).toEqual({ errorName: "TimeoutError", code: "timeout" });
    expect(JSON.stringify(classifyError(new Error("Bearer sk-proj-1234567890abcdefghij")))).not.toContain("sk-proj");
    const longJwt = "eyJhbGciOiJIUzI1NiJ9." + "a".repeat(150) + ".c2lnbmF0dXJlX3BhcnRfdGhhdF9pc19iZXlvbmRfMTYw";
    expect(logDiag(undefined, undefined, { event: "jwt_check", detail: { token: longJwt, status: 503 } }).detail).toEqual({ token: "[redacted]", status: 503 });

    const store = env.REQUESTS.getByName("main");
    await runInDurableObject(store, (_i, state) => {
      state.storage.sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=1504)
        INSERT INTO ops_logs(at,level,event,thread,turn_id,code,record)
        SELECT 2000+i,'error','bulk_error','group:200000001',NULL,'bulk_err',json_object('at',2000+i,'level','error','event','bulk_error','subsystem','worker','code','bulk_err','fingerprint','11111111') FROM n`);
      state.storage.sql.exec(`WITH RECURSIVE w(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM w WHERE i<=595)
        INSERT INTO ops_logs(at,level,event,thread,turn_id,code,record)
        SELECT 4000+i,'warn','bulk_warn','group:200000001',NULL,'bulk_warn',json_object('at',4000+i,'level','warn','event','bulk_warn','subsystem','sandbox','code','bulk_warn','fingerprint','22222222') FROM w`);
    });
    await store.recordDiag({ at: 6000, level: "error", event: "mcp_refresh_failed", subsystem: "mcp", thread: "owner", code: "timeout", fingerprint: "44444444" });
    await store.recordDiagBatch([{ at: 7000, level: "warn", event: "warn_flood", subsystem: "bridge", code: "flood", fingerprint: "55555555" }]);
    const counts = await runInDurableObject(store, (_i, state) =>
      state.storage.sql.exec<{ level: string; n: number }>("SELECT level, COUNT(*) AS n FROM ops_logs GROUP BY level ORDER BY level").toArray());
    expect(counts).toEqual([{ level: "error", n: 1500 }, { level: "warn", n: 500 }]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = new Error("opaque"); err.stack = "Error: opaque\n    at SandboxDO.alarm (file:///repo/workers/src/sandbox/do.ts:110:7)";
    for (let i = 0; i < 8; i++) logDiag(undefined, undefined, { level: "warn", event: "noisy", thread: "owner", at: 1_700_000_000_000 + i * 1000, error: err });
    expect(warnSpy).toHaveBeenCalledTimes(5);
    expect(logDiag(undefined, undefined, { level: "warn", event: "noisy", thread: "owner", at: 1_700_000_061_000, error: err }).suppressedCount).toBe(3);

    const logRes = await adminReq("GET", "/admin/logs?thread=owner&level=error&subsystem=mcp&code=timeout&limit=5");
    expect(logRes.status).toBe(200);
    expect((await logRes.json<{ logs: DiagRecord[] }>()).logs).toHaveLength(1);
    expect((await adminReq("GET", "/admin/logs?level=debug")).status).toBe(400);
    expect((await worker.fetch(new Request("https://test/admin/logs"), { ...env, ADMIN_TOKEN: TOKEN })).status).toBe(401);

    // Tail consumer skips normal disconnects/consumedEvents and caps at 20 per batch
    const tailPending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { tailPending.push(p); }, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    await tailConsumer.tail?.([
      { outcome: "ok", exceptions: [], logs: [], eventTimestamp: 2000, scriptName: "cs-agent", event: null } as unknown as TraceItem,
      { outcome: "responseStreamDisconnected", exceptions: [], logs: [], eventTimestamp: 2000, scriptName: "cs-agent", event: null } as unknown as TraceItem,
      { outcome: "exception", exceptions: [], logs: [], eventTimestamp: 2000, scriptName: "cs-agent", event: { consumedEvents: [] } } as unknown as TraceItem,
      ...Array.from({ length: 25 }, (_, i) => ({
        outcome: "exceededCpu", exceptions: [{ name: "Error", message: "sensitive", timestamp: 2001 + i }],
        logs: [], eventTimestamp: 2001 + i, scriptName: "cs-agent", scriptVersion: { id: "v-test" },
        event: { request: { url: `https://example.com/hook/${i}?token=secret` } },
      } as unknown as TraceItem)),
    ], env, ctx);
    await Promise.all(tailPending);
    const tailLogs = (await store.queryLogs({ event: "platform_invocation_failed", limit: 50 })).logs;
    expect(tailLogs).toHaveLength(20);
    expect(JSON.stringify(tailLogs[0])).not.toContain("token=secret");
  });

  it("issues single-use live tickets, validates WS origin/upgrade, answers ping/pong, broadcasts invalidations, and prunes expired tickets", async () => {
    expect((await adminReq("POST", "/admin/live/ticket", null)).status).toBe(401);
    expect((await adminReq("POST", "/admin/live/ticket", "wrong")).status).toBe(401);

    const issue = async () => {
      const res = await adminReq("POST", "/admin/live/ticket");
      expect(res.status).toBe(200);
      const body = await res.json<{ ticket: string; expiresAt: number }>();
      expect(body.ticket).toMatch(/^[a-f0-9]{64}$/);
      expect(body.expiresAt).toBeGreaterThan(Date.now());
      return body.ticket;
    };

    const ticket = await issue();
    expect((await worker.fetch(new Request(`https://test/admin/live?ticket=${ticket}`), { ...env, ADMIN_TOKEN: TOKEN })).status).toBe(426);
    expect((await worker.fetch(new Request(`https://test/admin/live?ticket=${ticket}`, { headers: { Upgrade: "websocket", Origin: "https://evil.example" } }), { ...env, ADMIN_TOKEN: TOKEN })).status).toBe(403);
    expect((await worker.fetch(new Request("https://test/admin/live?ticket=invalid", { headers: { Upgrade: "websocket", Origin: "https://test" } }), { ...env, ADMIN_TOKEN: TOKEN })).status).toBe(401);

    const upgradeRes = await worker.fetch(new Request(`https://test/admin/live?ticket=${ticket}`, { headers: { Upgrade: "websocket", Origin: "https://test" } }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(upgradeRes.status).toBe(101);
    const ws = upgradeRes.webSocket!;
    expect(ws).toBeTruthy();
    const queue: string[] = [], waiters: ((raw: string) => void)[] = [];
    ws.addEventListener("message", ev => {
      const raw = String(ev.data), w = waiters.shift();
      if (w) w(raw); else queue.push(raw);
    });
    ws.accept();
    sockets.push(ws);
    const nextMsg = () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<string>(r => waiters.push(r));

    // Ticket is single-use
    expect((await worker.fetch(new Request(`https://test/admin/live?ticket=${ticket}`, { headers: { Upgrade: "websocket", Origin: "https://test" } }), { ...env, ADMIN_TOKEN: TOKEN })).status).toBe(401);

    ws.send("ping");
    expect(await nextMsg()).toBe("pong");

    const store = env.REQUESTS.getByName("main");
    await store.record(makeDetail(crypto.randomUUID(), Date.now()));
    expect(JSON.parse(await nextMsg())).toMatchObject({ type: "invalidate", topics: ["usage", "chat"], thread: "owner", actor: "thread" });

    await store.recordBatch([makeTool(crypto.randomUUID(), "turn:live-1", { name: "update_steps", status: "done", steps: [{ title: "同步状态", status: "done" }] })]);
    expect(JSON.parse(await nextMsg())).toMatchObject({ type: "invalidate", topics: ["chat"], thread: "owner", actor: "thread" });

    const subId = crypto.randomUUID();
    await store.notifyAdmin({ topics: ["subagents"], thread: "owner", actor: subId });
    expect(JSON.parse(await nextMsg())).toMatchObject({ type: "invalidate", topics: ["subagents"], thread: "owner", actor: subId });

    await env.REGISTRY.getByName("main").recordAlert({ kind: "qq_disconnect", scope: "bridge", episode: "live-ep", origin: "qq", message: "连接断开" });
    expect(JSON.parse(await nextMsg())).toMatchObject({ type: "invalidate", topics: ["alert", "health"] });

    // Expired tickets are pruned during alarm maintenance
    const staleTicket = await issue();
    expect(staleTicket).toMatch(/^[a-f0-9]{64}$/);
    await runInDurableObject(store, async (_i, state) => {
      state.storage.sql.exec("UPDATE admin_live_tickets SET expires_at=?", Date.now() - 1000);
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(store)).toBe(true);
    expect(await runInDurableObject(store, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM admin_live_tickets").one().n)).toBe(0);
  });

  it("keeps newer turn binding when stale clearBinding(expectedTurnId) fires", async () => {
    let activeTurn = "turn:A";
    const trace = requestTrace(env, undefined, "owner", async () => ({ turnId: activeTurn, inputId: "in:1", generation: 0 }));
    const beforeReq = (trace.extension.hooks?.[0] as { handlers?: { beforeRequest?: (...args: unknown[]) => Promise<void> } })?.handlers?.beforeRequest;
    expect(beforeReq).toBeTypeOf("function");

    await beforeReq!({}, {}, {});
    expect(trace.binding()?.turnId).toBe("turn:A");

    activeTurn = "turn:B";
    await beforeReq!({}, {}, {});
    expect(trace.binding()?.turnId).toBe("turn:B");

    trace.clearBinding("turn:A");
    expect(trace.binding()?.turnId).toBe("turn:B");

    trace.clearBinding("turn:B");
    expect(trace.binding()).toBeUndefined();

    activeTurn = "turn:C";
    await beforeReq!({}, {}, {});
    trace.clearBinding();
    expect(trace.binding()).toBeUndefined();
  });

  it("links subagent timeout, watchdog, coalesced followUp, and isolated episodes in turnTrace", async () => {
    const store = env.REQUESTS.getByName("main");
    const subA = crypto.randomUUID(), subB = crypto.randomUUID(), t0 = Date.now();
    const mkReq = (id: string, startedAt: number, turnId: string, runInputId: string, inputId = runInputId, actor = "thread", toolCalls?: { id: string; name: string }[]) => ({
      ...makeDetail(id, startedAt).request,
      actor, purpose: actor === "thread" ? "conversation" as const : "subagent" as const,
      binding: { turnId, runInputId, inputId, generation: 0 },
      ...(toolCalls ? { toolCalls } : {}),
    });

    const ep1MainReq = crypto.randomUUID(), ep1SpawnTool = crypto.randomUUID(), ep1ChildReq = crypto.randomUUID();
    const wpReq = crypto.randomUUID(), wpTool = crypto.randomUUID();
    const r1Req = crypto.randomUUID(), r1SendTool = crypto.randomUUID();
    const ep2MainReq = crypto.randomUUID(), ep2MsgTool = crypto.randomUUID(), ep2ChildReq = crypto.randomUUID();
    const to2Req = crypto.randomUUID(), to2SendTool = crypto.randomUUID();

    // Episode 1: spawn -> watch-progress -> exact normal completion report
    await store.record({ ...makeDetail(ep1MainReq, t0), request: mkReq(ep1MainReq, t0, "turn:ep1", "web:ep1", "web:ep1", "thread", [{ id: "c-ep1-spawn", name: "subagent" }]) });
    await store.record({ ...makeDetail(ep1ChildReq, t0 + 10), request: mkReq(ep1ChildReq, t0 + 10, `turn:sub:${subA}:1`, "task", "task", subA) });
    await store.record({ ...makeDetail(wpReq, t0 + 20), request: mkReq(wpReq, t0 + 20, "turn:wp1", `subagent-report:${subA}:watch-progress@1`, `subagent-report:${subA}:watch-progress@1`, "thread", [{ id: "c-wp-send", name: "sendIM" }]) });
    await store.record({ ...makeDetail(r1Req, t0 + 40), request: mkReq(r1Req, t0 + 40, "turn:r1", `subagent-report:${subA}:task`, `subagent-report:${subA}:task`, "thread", [{ id: "c-r1-send", name: "sendIM" }]) });

    // Episode 2 on same subA: message -> child run -> coalesced timeout followUp
    await store.record({ ...makeDetail(ep2MainReq, t0 + 100), request: mkReq(ep2MainReq, t0 + 100, "turn:ep2", "web:ep2", "web:ep2", "thread", [{ id: "c-ep2-msg", name: "subagent" }]) });
    await store.record({ ...makeDetail(ep2ChildReq, t0 + 110), request: mkReq(ep2ChildReq, t0 + 110, `turn:sub:${subA}:2`, "agent:m2", "agent:m2", subA) });
    await store.record({ ...makeDetail(to2Req, t0 + 200), request: mkReq(to2Req, t0 + 200, "turn:other-active", "web:unrelated", `subagent-report:${subA}:timeout@1000`, "thread", [{ id: "c-to2-send", name: "sendIM" }]) });

    await store.recordBatch([
      makeTool(ep1SpawnTool, "turn:ep1", { callId: "c-ep1-spawn", name: "subagent", startedAt: t0 + 5, endedAt: t0 + 8, status: "done", dispatch: { actor: subA, inputId: "task" } }),
      makeTool(wpTool, "turn:wp1", { binding: { turnId: "turn:wp1", runInputId: `subagent-report:${subA}:watch-progress@1`, inputId: `subagent-report:${subA}:watch-progress@1`, generation: 0 }, callId: "c-wp-send", name: "sendIM", startedAt: t0 + 25, endedAt: t0 + 28, status: "done" }),
      makeTool(r1SendTool, "turn:r1", { binding: { turnId: "turn:r1", runInputId: `subagent-report:${subA}:task`, inputId: `subagent-report:${subA}:task`, generation: 0 }, callId: "c-r1-send", name: "sendIM", startedAt: t0 + 45, endedAt: t0 + 48, status: "done" }),
      makeTool(ep2MsgTool, "turn:ep2", { callId: "c-ep2-msg", name: "subagent", startedAt: t0 + 105, endedAt: t0 + 108, status: "done", dispatch: { actor: subA, inputId: "agent:m2" } }),
      makeTool(to2SendTool, "turn:other-active", { binding: { turnId: "turn:other-active", runInputId: "web:unrelated", inputId: `subagent-report:${subA}:timeout@1000`, generation: 0 }, callId: "c-to2-send", name: "sendIM", startedAt: t0 + 205, endedAt: t0 + 208, status: "done" }),
    ]);
    await store.recordTurnTiming({ thread: "owner", turnId: "turn:r1", inputId: `subagent-report:${subA}:task`, kind: "subagent", origin: "web", status: "done", receivedAt: t0 + 38, admittedAt: t0 + 39, queueWaitMs: 1, firstDeliveredAt: t0 + 48, deliveryWaitMs: 0, endedAt: t0 + 50, totalMs: 12 });
    await store.recordTurnTiming({ thread: "owner", turnId: "turn:other-active", inputId: `subagent-report:${subA}:timeout@1000`, kind: "subagent", origin: "web", status: "done", receivedAt: t0 + 198, admittedAt: t0 + 199, queueWaitMs: 1, firstDeliveredAt: t0 + 208, deliveryWaitMs: 0, endedAt: t0 + 210, totalMs: 12 });

    const ep1Res = await adminReq("GET", "/admin/threads/owner/trace?turn=turn:ep1");
    expect(ep1Res.status).toBe(200);
    const ep1Ids = (await ep1Res.json<{ observations: { id: string; dispatchActor?: string }[] }>()).observations.map(o => o.id);
    expect(ep1Ids).toEqual(expect.arrayContaining([ep1MainReq, ep1SpawnTool, ep1ChildReq, wpReq, wpTool, r1Req, r1SendTool, `subagent-report:${subA}:task`]));
    expect(ep1Ids).not.toContain(ep2ChildReq);
    expect(ep1Ids).not.toContain(to2Req);
    expect(ep1Ids).not.toContain(to2SendTool);

    const ep2Res = await adminReq("GET", "/admin/threads/owner/trace?turn=turn:ep2");
    expect(ep2Res.status).toBe(200);
    const ep2Ids = (await ep2Res.json<{ observations: { id: string }[] }>()).observations.map(o => o.id);
    expect(ep2Ids).toEqual(expect.arrayContaining([ep2MainReq, ep2MsgTool, ep2ChildReq, to2Req, to2SendTool, `subagent-report:${subA}:timeout@1000`]));
    expect(ep2Ids).not.toContain(wpReq);
    expect(ep2Ids).not.toContain(r1Req);

    // Zero-child-request timeout still links tool -> timeout follow-up turn and exposes dispatchActor
    const ep3Req = crypto.randomUUID(), ep3Tool = crypto.randomUUID(), to3Req = crypto.randomUUID(), to3Tool = crypto.randomUUID();
    await store.record({ ...makeDetail(ep3Req, t0 + 300), request: mkReq(ep3Req, t0 + 300, "turn:ep3", "web:ep3", "web:ep3", "thread", [{ id: "c-ep3-spawn", name: "subagent" }]) });
    await store.record({ ...makeDetail(to3Req, t0 + 400), request: mkReq(to3Req, t0 + 400, "turn:to3", `subagent-report:${subB}:timeout@2000`, `subagent-report:${subB}:timeout@2000`, "thread", [{ id: "c-to3-send", name: "sendIM" }]) });
    await store.recordBatch([
      makeTool(ep3Tool, "turn:ep3", { callId: "c-ep3-spawn", name: "subagent", startedAt: t0 + 305, endedAt: t0 + 308, status: "done", dispatch: { actor: subB, inputId: "task" } }),
      makeTool(to3Tool, "turn:to3", { binding: { turnId: "turn:to3", runInputId: `subagent-report:${subB}:timeout@2000`, inputId: `subagent-report:${subB}:timeout@2000`, generation: 0 }, callId: "c-to3-send", name: "sendIM", startedAt: t0 + 405, endedAt: t0 + 408, status: "done" }),
    ]);
    const ep3Body = await (await adminReq("GET", "/admin/threads/owner/trace?turn=turn:ep3")).json<{ observations: { id: string; dispatchActor?: string; dispatch: string }[] }>();
    expect(ep3Body.observations.find(o => o.id === ep3Tool)?.dispatchActor).toBe(subB);
    expect(ep3Body.observations.find(o => o.id === to3Tool)?.dispatch).toBe(`subagent-report:${subB}:timeout@2000`);
  });

  it("captures base and long-context costs for gpt-6.3-astra from the dynamic Codex catalog", async () => {
    const model = codexModel({
      slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", visibility: "list", input_modalities: ["text", "image"],
      context_window: 272_000, max_output_tokens: 128_000, supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
    });
    expect(model.cost).toMatchObject({
      input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
      tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
    });
    const store = env.REQUESTS.getByName("main"), base = createModels(), pending: Promise<unknown>[] = [];
    const { provider } = fauxProvider({ provider: model.provider, api: model.api, models: [model] });
    const models = captureModels(base, env, { waitUntil: p => { pending.push(p); } }, { thread: "owner", actor: "thread", purpose: "conversation" });
    for (const [input, cacheRead] of [[100_000, 50_000], [200_000, 100_000]]) {
      const usage = { input, cacheRead, output: 1_000, cacheWrite: 0, totalTokens: input + cacheRead + 1_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      calculateCost(model, usage);
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message: { ...fauxAssistantMessage("ok"), api: model.api, provider: model.provider, model: model.id, usage } });
      base.setProvider({ ...provider, stream: () => stream });
      await models.complete(model, { messages: [] });
    }
    await Promise.all(pending);
    const key = "openai-codex/gpt-6.3-astra", expected = { requests: 2, costMeasured: 2, costUsd: 4.2 };
    const response = await adminReq("GET", `/admin/usage?model=${key}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ summary: expected, models: [{ model: key, ...expected }] });
    expect((await store.list({ ...query(), model: key })).requests).toMatchObject([
      { inputTokens: 300_000, costUsd: 3.34 }, { inputTokens: 150_000, costUsd: 0.86 },
    ]);
  });

  it("distinguishes unpriced, partially priced and zero-cost usage by model", async () => {
    const store = env.REQUESTS.getByName("main");
    for (const [model, costs, expected] of [
      ["unpriced", [null], { requests: 1, costUsd: null, costMeasured: 0 }],
      ["mixed", [null, 0.25], { requests: 2, costUsd: 0.25, costMeasured: 1 }],
      ["zero", [0], { requests: 1, costUsd: 0, costMeasured: 1 }],
    ] as const) {
      for (const costUsd of costs) {
        const detail = makeDetail(crypto.randomUUID());
        await store.record({ ...detail, request: { ...detail.request, provider: "pricing", model, costUsd } });
      }
      const response = await adminReq("GET", `/admin/usage?model=pricing/${model}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ summary: expected, models: [{ model: `pricing/${model}`, ...expected }] });
    }
  });
});

describe("Codex stream errors", () => {
  const model = codexModel({
    slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", visibility: "list", input_modalities: ["text"],
    context_window: 272_000, max_output_tokens: 128_000, supported_reasoning_levels: [{ effort: "high" }],
  });
  const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }))}.sig`;
  function capture(events: unknown[]) {
    const pending: Promise<unknown>[] = [], base = createModels();
    const provider = CODEX_SPEC.create({ catalogs: () => ({ [model.provider]: [model] }), fetch: async () =>
      new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } }) });
    base.setProvider({ ...provider, auth: { apiKey: { name: "test", resolve: async () => ({ auth: { apiKey } }) } } });
    const models = captureModels(base, env, { waitUntil: p => { pending.push(p); } }, { thread: "owner", actor: "thread", purpose: "conversation" },
      () => ({ turnId: "turn:sse", inputId: "web:sse", generation: 0 }));
    const recorded = async () => {
      while (pending.length) await Promise.all(pending.splice(0));
      const store = env.REQUESTS.getByName("main");
      const { requests } = await store.list(query()), { logs } = await store.queryLogs({ event: "model_stream_error" });
      expect(requests).toHaveLength(1);
      expect(logs).toHaveLength(1);
      return { request: requests[0]!, log: logs[0]! };
    };
    return { base, models, recorded };
  }

  it.each([
    { event: { type: "error", code: "bad_tool", message: "Invalid tool", param: "tools[1].name", error: { type: "invalid_request_error" } },
      summary: "HTTP 200 · Codex error: Invalid tool · bad_tool" },
    { event: { type: "error", error: { code: "bad_tool", type: "invalid_request_error", param: "tools[1].name", message: "Bearer private-token" } },
      summary: "HTTP 200 · [含凭据的内容已隐藏] · bad_tool" },
    { event: { type: "response.failed", response: { status: "failed", error: { code: "bad_tool", type: "invalid_request_error", param: "tools[1].name", message: "bad_tool: Invalid tool" } } },
      summary: "HTTP 200 · bad_tool: Invalid tool" },
  ])("records $event.type without dispatching either tool intent %#", async ({ event, summary }) => {
    const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "subagent", arguments: "" };
    const { models, recorded } = capture([
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: '{"task":"private-task"}' } },
      { type: "response.output_item.added", output_index: 1, item: { ...item, id: "fc_2", call_id: "call_2" } },
      event,
    ]);
    const registry = createRegistry(), execute = vi.fn(async () => ({})), context = BACKGROUND_CONTEXT;
    const subagent = defineTool({ name: "subagent", description: "派发", parameters: { type: "object", properties: { task: { type: "string" } } }, execute });
    registry.install(defineExtension({ name: "test", tools: [subagent] }));
    const harness = await Harness.open(new MemoryStorage(), { models, registry, settings: { stream: { transport: "sse" } } }, context);
    try {
      const root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } });
      const submission = await root.submit({ type: "input", content: "private-prompt" }, context);
      expect(await submission.wait(context)).toMatchObject({ status: "unanswered", reason: "model_error" });
    } finally { await harness.close(context); }
    expect(execute).not.toHaveBeenCalled();
    const { request, log } = await recorded();
    expect((await env.REQUESTS.getByName("main").detail(request.id))?.context?.tools).toMatchObject([{ name: "subagent" }]);
    expect(request).toMatchObject({ status: "error", stopReason: "error", error: summary, toolCalls: [{ name: "subagent" }, { name: "subagent" }] });
    expect(log).toMatchObject({ event: "model_stream_error", subsystem: "requests", requestId: request.id, thread: "owner", actor: "thread", turnId: "turn:sse",
      code: "bad_tool", status: 200, detail: { provider: model.provider, model: model.id, httpStatus: 200, stopReason: "error", durationMs: request.durationMs,
        lastStreamEventType: event.type, streamErrorCode: "bad_tool", streamErrorType: "invalid_request_error", streamErrorParam: "tools[1].name",
        addedOutputItems: 2, doneOutputItems: 1, errorSummary: expect.stringContaining("bad_tool") } });
    expect(JSON.stringify(log)).not.toContain("private-");
  });

  it.each([
    { type: "error", code: "x".repeat(110) },
    { type: "error", code: "private-task and more" },
    { type: "error", error: { code: "sk-sensitive123456", type: "x".repeat(200), param: { arguments: "private-task" } } },
    { type: "error", error: { type: "Bearer private-token", param: "tools private-task" }, payload: "private-prompt" },
  ])("omits unsafe fields and SDK error payload fallbacks %#", async event => {
    const { models, recorded } = capture([event]);
    expect((await models.complete(model, { messages: [] }, { transport: "sse" })).stopReason).toBe("error");
    const { request, log } = await recorded();
    expect(log.detail?.lastStreamEventType).toBe("error");
    for (const field of ["streamErrorCode", "streamErrorType", "streamErrorParam"]) expect(log.detail).not.toHaveProperty(field);
    expect(JSON.stringify([log, request.error])).not.toMatch(/sensitive|private-|xxx|payload/);
  });

  it("captures a rejected stream result without changing the rejection", async () => {
    const { base, models, recorded } = capture([]);
    const failure = new Error("Connection lost");
    vi.spyOn(base, "stream").mockImplementation((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void options?.onProviderStreamEvent?.({ type: "error", error: { code: "stream_closed" } }, model);
      vi.spyOn(stream, "result").mockRejectedValue(failure);
      return stream;
    });
    await expect(models.complete(model, { messages: [] })).rejects.toBe(failure);
    const { request, log } = await recorded();
    expect(request).toMatchObject({ status: "error", error: "Connection lost · stream_closed" });
    expect(log.detail).toMatchObject({ streamErrorCode: "stream_closed", addedOutputItems: 0, doneOutputItems: 0 });
    expect(log.detail).not.toHaveProperty("stopReason");
    expect(log.detail).not.toHaveProperty("httpStatus");
  });

  it("preserves full system prompts beyond 24k chars while enforcing redaction and the safety ceiling", async () => {
    const tailMarker = "- [owner/rule] 完整规则末尾标记";
    const secret = "sk-testsecretvalue1234567890abcdef";
    const longSystem = `${"常驻规则正文。".repeat(4500)}\n${secret}\n${tailMarker}`;
    expect(longSystem.length).toBeGreaterThan(30_000);

    const snap = snapshot({
      messages: [
        { role: "system", content: longSystem, timestamp: 1 },
        { role: "user", content: "hi", timestamp: 2 },
      ],
    });
    expect(snap.system.truncated).toBe(false);
    expect(snap.system.chars).toBe(longSystem.length);
    expect(snap.system.text).toContain(tailMarker);
    expect(snap.system.text).not.toContain(secret);

    const store = env.REQUESTS.getByName("main");
    const reqId = "12345678-1234-4123-8123-123456789abc";
    const detail: RequestDetail = { ...makeDetail(reqId, Date.now(), "hi"), context: snap };
    await store.record(detail);
    const loaded = await store.detail(reqId);
    expect(loaded?.detailAvailable).toBe(true);
    expect(loaded?.context?.system?.truncated).toBe(false);
    expect(loaded?.context?.system?.text).toContain(tailMarker);
    expect(loaded?.context?.system?.text).not.toContain(secret);

    const oversized = `${"A".repeat(MAX_SYSTEM_SNAPSHOT_CHARS + 500)}`;
    const capped = snapshot({
      messages: [{ role: "system", content: oversized, timestamp: 1 }],
    });
    expect(capped.system.truncated).toBe(true);
    expect(capped.system.chars).toBe(oversized.length);
    expect(capped.system.text.length).toBe(MAX_SYSTEM_SNAPSHOT_CHARS);
  });

  it("records ordered pi-ai system sections with exact slices, redaction, and truncation clamping", async () => {
    const secret = "sk-sectionsecretvalue1234567890abcd";
    const basePrompt = "Base system guidance.";
    const rulesSec = `<rules>\n规则正文 ${secret}\n</rules>`;
    const ownerSec = `<mind-owner>\n主人画像摘要\n</mind-owner>`;
    const skillsSec = `<available_skills>\n<skill>\n<name>demo-skill</name>\n<description>演示技能</description>\n</skill>\n</available_skills>`;

    const snap = snapshot({
      messages: [
        {
          role: "system",
          content: basePrompt,
          sections: { rules: rulesSec, "mind-owner": ownerSec, skills: skillsSec, removed: null },
          timestamp: 1,
        },
        { role: "system", content: "", sections: { "mind-owner": "<mind-owner>\n更新后的主人画像\n</mind-owner>" }, timestamp: 2 },
        { role: "user", content: "hello", timestamp: 3 },
      ],
    });

    expect(snap.system.text).not.toContain(secret);
    expect(snap.system.sections?.map(s => s.key)).toEqual(["base", "rules", "mind-owner", "skills"]);
    for (const s of snap.system.sections ?? []) {
      const slice = snap.system.text.slice(s.start, s.end);
      expect(slice.length).toBeGreaterThan(0);
      if (s.key === "rules") expect(slice).toContain("<rules>");
      if (s.key === "mind-owner") expect(slice).toContain("更新后的主人画像");
      if (s.key === "skills") expect(slice).toContain("demo-skill");
    }

    const store = env.REQUESTS.getByName("main");
    const reqId = "abcdef12-1234-4123-8123-123456789abc";
    await store.record({ ...makeDetail(reqId, Date.now(), "hello"), context: snap });
    const loaded = await store.detail(reqId);
    expect(loaded?.context?.system?.sections?.map(s => s.key)).toEqual(["base", "rules", "mind-owner", "skills"]);

    const clamped = snapshot({
      messages: [
        {
          role: "system",
          content: "",
          sections: {
            rules: "R".repeat(MAX_SYSTEM_SNAPSHOT_CHARS - 10),
            "mind-owner": "O".repeat(200),
            skills: "S".repeat(50),
          },
          timestamp: 1,
        },
      ],
    });
    expect(clamped.system.truncated).toBe(true);
    expect(clamped.system.text.length).toBe(MAX_SYSTEM_SNAPSHOT_CHARS);
    expect(clamped.system.sections?.map(s => s.key)).toEqual(["rules", "mind-owner"]);
    const lastSec = clamped.system.sections?.at(-1);
    expect(lastSec?.end).toBe(MAX_SYSTEM_SNAPSHOT_CHARS);
    expect(lastSec?.chars).toBe(200);
  });
});
