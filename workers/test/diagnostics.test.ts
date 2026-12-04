import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedModel } from "./events-helpers";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import worker from "../src/index";
import tailConsumer from "../tail-consumer/src/index";
import { classifyError, logDiag, resetDiagRateLimiterForTest, type DiagRecord } from "../src/shared/diagnostics";
import { healthReport, resetHealthProbeCacheForTest } from "../src/admin/health";
import { WorkspaceManager } from "../src/sandbox/workspace";
import { SandboxDO } from "../src/sandbox/do";
import { RegistryDO } from "../src/registry";
import { SkillStateManager } from "../src/skill-runtime/state";
import { TokenVault } from "../src/mcp/crypto";
import { safeError } from "../src/mcp/connection";
import { createSubagentCapabilityHost } from "../src/mcp/delegated";
import { hydrateCatalogs, ModelAlarm, modelEgressDiagnostics, openModels } from "../src/models";
import { captureModels } from "../src/requests/capture";
import { threadView } from "../src/admin/read-views";
import { snapshot } from "../src/requests/snapshot";
import { createOpsExtension } from "../src/tools/ops";
import { threadWithBindings } from "./thread-fixture";
import { input } from "./helpers";

describe("diagnostics core", () => {
  const TOKEN = "test-admin-only";
  afterEach(async () => {
    await reset();
    resetDiagRateLimiterForTest();
    resetHealthProbeCacheForTest();
    vi.restoreAllMocks();
  });
  
  describe("诊断分类与环形日志缓冲", () => {
    it("提取安全错误分类并排除自由文本与潜在凭据", () => {
      const timeout = new DOMException("operation timed out", "TimeoutError");
      expect(classifyError(timeout)).toEqual({ errorName: "TimeoutError", code: "timeout" });
  
      const coded = Object.assign(new Error("device_cloudflare_rate_limited"), { status: 429 });
      expect(classifyError(coded)).toEqual({ errorName: "Error", code: "device_cloudflare_rate_limited", status: 429 });
  
      const sensitive = new Error("Bearer sk-proj-1234567890abcdefghijklmnop failed with raw payload");
      const info = classifyError(sensitive);
      expect(info).toEqual({ errorName: "Error" });
      expect(JSON.stringify(info)).not.toContain("sk-proj");
  
      expect(classifyError(new Error("https://secret.example.com/v1?key=abc"))).toEqual({ errorName: "Error" });
  
      // 超过 200 字符的 3 段式 JWT 必须在截断前命中脱敏规则，不能因先 slice(0, 160) 漏掉第三段而泄露。
      const longJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." + "a".repeat(150) + ".c2lnbmF0dXJlX3BhcnRfdGhhdF9pc19iZXlvbmRfMTYwX2NoYXJz";
      const entry = logDiag(undefined, undefined, {
        event: "jwt_redact_check",
        detail: { token: longJwt, upstream: { status: 503 } },
      });
      expect(entry.detail).toEqual({ token: "[redacted]", upstream: 503 });
    });
  
    it("双写至 RequestsDO 分级表、支持按条件查询并维持 1500 error / 500 warn 独立上限", async () => {
      const store = env.REQUESTS.getByName("main");
      await store.recordDiag({ at: 1001, level: "error", event: "synthetic_tick", subsystem: "events", thread: "group:200000001", code: "seed_err", fingerprint: "aaaaaaaa" });
      await runInDurableObject(store, (_instance, state) => {
        // 写入 1505 条 error 与 595 条 warn：error 与 warn 各自独立裁剪，大量 warn 不得挤掉 error。
        state.storage.sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=1504)
          INSERT INTO ops_logs(at,level,event,thread,turn_id,code,record)
          SELECT 2000+i, 'error', 'bulk_error', 'group:200000001', NULL, 'bulk_err',
            json_object('at',2000+i,'level','error','event','bulk_error','subsystem','worker','thread','group:200000001','code','bulk_err','fingerprint','11111111')
          FROM n`);
        state.storage.sql.exec(`WITH RECURSIVE w(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM w WHERE i<=595)
          INSERT INTO ops_logs(at,level,event,thread,turn_id,code,record)
          SELECT 4000+i, 'warn', 'bulk_warn', 'group:200000001', NULL, 'bulk_warn',
            json_object('at',4000+i,'level','warn','event','bulk_warn','subsystem','sandbox','thread','group:200000001','code','bulk_warn','fingerprint','22222222')
          FROM w`);
      });
      for (let i = 1; i <= 5; i++) {
        await store.recordDiag({
          at: 5000 + i,
          level: "warn",
          event: "recent_warn",
          subsystem: "sandbox",
          thread: "group:200000001",
          code: "warn_code",
          fingerprint: "33333333",
        });
      }
      await store.recordDiag({
        at: 6000,
        level: "error",
        event: "mcp_refresh_failed",
        subsystem: "mcp",
        thread: "owner",
        turnId: "turn:msg:1005",
        code: "timeout",
        fingerprint: "44444444",
      });
      const counts = await runInDurableObject(store, (_instance, state) =>
        state.storage.sql.exec<{ level: string; n: number }>("SELECT level, COUNT(*) AS n FROM ops_logs GROUP BY level ORDER BY level").toArray());
      expect(counts).toEqual([
        { level: "error", n: 1500 },
        { level: "warn", n: 500 },
      ]);
      const all = await store.queryLogs({ limit: 5 });
      expect(all.logs[0]).toMatchObject({ event: "mcp_refresh_failed", thread: "owner", code: "timeout", subsystem: "mcp", fingerprint: "44444444" });

      // 再灌入 600 条 warn，不得挤出上面刚写入的 error。
      await store.recordDiagBatch(Array.from({ length: 50 }, (_, i) => ({
        at: 7000 + i, level: "warn" as const, event: "warn_flood", subsystem: "bridge" as const, code: "flood", fingerprint: "55555555",
      })));
      expect((await store.queryLogs({ level: "error", event: "mcp_refresh_failed", limit: 5 })).logs).toHaveLength(1);
      expect((await store.queryLogs({ level: "warn", limit: 1 })).logs[0]).toMatchObject({ event: "warn_flood" });

      logDiag(env, undefined, {
        event: "admin_projection_failed",
        thread: "owner",
        error: new DOMException("slow", "TimeoutError"),
        detail: { secret: "Bearer sk-secret-token-value-1234567890", retries: 2 },
      });
      await expect.poll(async () => (await store.queryLogs({ event: "admin_projection_failed", limit: 5 })).logs.length).toBe(1);
      const res = await worker.fetch(new Request("https://test/admin/logs?thread=owner&level=error&subsystem=requests&code=timeout&limit=5", {
        headers: { Authorization: "Bearer " + TOKEN },
      }), { ...env, ADMIN_TOKEN: TOKEN });
      expect(res.status).toBe(200);
      const body = await res.json<{ logs: DiagRecord[] }>();
      expect(body.logs.map(l => l.event)).toEqual(["admin_projection_failed"]);
      expect(body.logs[0]).toMatchObject({ subsystem: "requests", code: "timeout", fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
      expect(JSON.stringify(body)).not.toContain("sk-secret-token");

      const fp = body.logs[0]!.fingerprint!;
      const byFp = await worker.fetch(new Request(`https://test/admin/logs?fingerprint=${fp}&limit=5`, {
        headers: { Authorization: "Bearer " + TOKEN },
      }), { ...env, ADMIN_TOKEN: TOKEN });
      expect(byFp.status).toBe(200);
      expect((await byFp.json<{ logs: DiagRecord[] }>()).logs).toHaveLength(1);

      expect((await worker.fetch(new Request("https://test/admin/logs"), { ...env, ADMIN_TOKEN: TOKEN })).status).toBe(401);
      for (const bad of ["level=debug", "limit=999", "thread=bad..key", "subsystem=INVALID", "fingerprint=xyz"]) {
        expect((await worker.fetch(new Request("https://test/admin/logs?" + bad, {
          headers: { Authorization: "Bearer " + TOKEN },
        }), { ...env, ADMIN_TOKEN: TOKEN })).status).toBe(400);
      }
    });

    it("保证平台异常分类、代码位点、错误指纹与 60 秒同类抑制聚合生效", () => {
      expect(classifyError(new Error("Durable Object reset because its code was updated"))).toMatchObject({ code: "do_reset" });
      expect(classifyError(new Error("Network connection lost."))).toMatchObject({ code: "network_lost" });
      expect(classifyError(new Error("SQLITE_BUSY: database is locked"))).toMatchObject({ code: "sqlite_busy" });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const base = 1_700_000_000_000;
      const errWithStack = new Error("something opaque");
      errWithStack.stack = "Error: opaque\n    at SandboxDO.alarm (file:///repo/workers/src/sandbox/do.ts:110:7)";
      const records: DiagRecord[] = [];
      for (let i = 0; i < 8; i++) {
        records.push(logDiag(undefined, undefined, {
          level: "warn",
          event: "sandbox_noisy_event",
          thread: "owner",
          at: base + i * 1000,
          error: errWithStack,
        }));
      }
      expect(records[0]).toMatchObject({
        subsystem: "sandbox",
        code: "error",
        site: "src/sandbox/do.ts:110",
        fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/),
      });
      // 前 5 次放行，第 6-8 次被抑制（suppressed = 3）。
      expect(warnSpy).toHaveBeenCalledTimes(5);

      // 超过 60 秒后进入新窗口并携带上一个窗口被抑制的次数。
      const nextWindow = logDiag(undefined, undefined, {
        level: "warn",
        event: "sandbox_noisy_event",
        thread: "owner",
        at: base + 61_000,
        error: errWithStack,
      });
      expect(warnSpy).toHaveBeenCalledTimes(6);
      expect(nextWindow.suppressedCount).toBe(3);

      // 验证 extractSite() 跳过异常首行并先做凭据检测再截断。
      const spoofedErr = new Error("bad input at src/spoofed.ts:99");
      spoofedErr.stack = "Error: bad input at src/spoofed.ts:99\n    at realHandler (file:///repo/workers/src/real.ts:42:5)";
      expect(logDiag(undefined, undefined, { event: "sandbox_site_check", error: spoofedErr }).site).toBe("src/real.ts:42");

      const secretTailErr = new Error("opaque");
      secretTailErr.stack = `Error: opaque\n    at hidden (file:///repo/workers/src/${"a".repeat(120)}/sk-proj-1234567890abcdefghijklmnop.ts:1:1)\n    at safe (file:///repo/workers/src/safe.ts:7:1)`;
      expect(logDiag(undefined, undefined, { event: "sandbox_secret_site_check", error: secretTailErr }).site).toBe("src/safe.ts:7");
    });
  
    it("独立 Tail Worker 仅捕获异常平台终态与关键运行时日志、跳过正常断流与 consumedEvents 并限制单批数量", async () => {
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
      await tailConsumer.tail?.([
        { outcome: "ok", exceptions: [], logs: [], eventTimestamp: 2000, scriptName: "cs-agent", event: null } as unknown as TraceItem,
        { outcome: "responseStreamDisconnected", exceptions: [], logs: [], eventTimestamp: 2000, scriptName: "cs-agent", event: null } as unknown as TraceItem,
        { outcome: "canceled", exceptions: [], logs: [], eventTimestamp: 2000, scriptName: "cs-agent", event: null } as unknown as TraceItem,
        { outcome: "exception", exceptions: [], logs: [], eventTimestamp: 2000, scriptName: "cs-agent", event: { consumedEvents: [] } } as unknown as TraceItem,
        ...Array.from({ length: 25 }, (_, i) => ({
          outcome: "exceededCpu",
          exceptions: [{ name: "Error", message: "sensitive", timestamp: 2001 + i }],
          logs: [],
          eventTimestamp: 2001 + i,
          scriptName: "cs-agent",
          scriptVersion: { id: "v-test" },
          event: { request: { url: `https://example.com/hook/${i}?token=secret` } },
        } as unknown as TraceItem)),
      ], env, ctx);
      await Promise.all(pending);
      const { logs } = await env.REQUESTS.getByName("main").queryLogs({ event: "platform_invocation_failed", limit: 50 });
      expect(logs).toHaveLength(20);
      expect(logs[0]).toMatchObject({ code: "exceeded_cpu", errorName: "Error", subsystem: "worker" });
      expect(JSON.stringify(logs[0])).not.toContain("sensitive");
      expect(JSON.stringify(logs[0])).not.toContain("token=secret");
    });
  
    it("细分 MCP 超时、委托 RPC 故障与出口探针超时，不再笼统归为协议错误或权限拒绝", async () => {
      expect(safeError(new DOMException("aborted", "TimeoutError")).code).toBe("timeout");
      expect(safeError({ code: -32001, message: "MCP request timed out" }).code).toBe("timeout");
  
      const delegated = createSubagentCapabilityHost({
        subagentMcp: async () => { throw new DOMException("parent slow", "TimeoutError"); },
        subagentSkill: async () => { throw new Error("denied"); },
      });
      const timedOut = await delegated.subagentMcp("sub-1", { name: "t", args: {}, operationId: "1" });
      expect(timedOut.output?.[0]).toMatchObject({ type: "text", text: expect.stringContaining("timeout：MCP 调用未成功") });
      const denied = await delegated.subagentSkill("sub-1", { name: "s" });
      expect(denied.output?.[0]).toMatchObject({ type: "text", text: expect.stringContaining("denied：MCP 调用未成功") });
  
      const egress = await modelEgressDiagnostics(async () => { throw new DOMException("probe timed out", "TimeoutError"); });
      expect(egress.probes.every(p => p.error === "timeout")).toBe(true);
    });
  
    it("聚合模型 TTFT/推理 Token/费用、回合端到端耗时、MCP 健康度与统一面板告警", async () => {
      const store = env.REQUESTS.getByName("main");
      const now = Date.now();
      await store.record({
        request: {
          id: "11111111-1111-4111-8111-111111111111",
          startedAt: now - 1000,
          endedAt: now - 200,
          durationMs: 800,
          ttftMs: 180,
          alarmWaitMs: 35,
          thread: "owner",
          binding: { turnId: "turn:web:t1", inputId: "web:t1", generation: 0 },
          actor: "thread",
          purpose: "conversation",
          provider: "google",
          model: "gemini-3.1-flash-lite-preview",
          status: "done",
          inputTokens: 500,
          outputTokens: 120,
          cacheRead: 200,
          cacheWrite: null,
          reasoningTokens: 60,
          costUsd: 0.0042,
          contextWindow: 1_048_576,
        },
        context: snapshot({ messages: [] }),
      });
      await store.recordTurnTiming({
        thread: "owner",
        turnId: "turn:web:t1",
        inputId: "web:t1",
        kind: "message",
        origin: "web",
        status: "done",
        receivedAt: now - 1200,
        admittedAt: now - 1100,
        queueWaitMs: 100,
        firstDeliveredAt: now - 150,
        deliveryWaitMs: 0,
        endedAt: now - 100,
        totalMs: 1100,
      });
  
      const usage = await store.usage({ since: now - 60_000, until: now + 1000, thread: "owner" });
      expect(usage.summary).toMatchObject({
        requests: 1,
        reasoningTokens: 60,
        avgDuration: 800,
        avgTtft: 180,
      });
      expect(Number(usage.summary.costUsd)).toBeCloseTo(0.0042, 6);
  
      const timings = (await store.agentTraceDetail("owner","turn:web:t1")).observations.filter(row=>row.kind==="turn");
      expect(timings).toHaveLength(1);
      expect(timings[0]).toMatchObject({timing:{queue:100},label:"web"});
      expect(timings[0]!.ended! - timings[0]!.started).toBe(1100);
      expect((await store.recentTurns("owner", 5))[0]?.turnId).toBe("turn:web:t1");
  
      const owner = env.THREAD.getByName("owner");
      await owner.syncAdminView("owner");
      await runInDurableObject(owner, (_instance, state) => {
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_catalog', ?)", now - 500, JSON.stringify({ server: "notion", status: "ok", tools: 3 }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", now - 400, JSON.stringify({ server: "notion", tool: "search", ms: 120, result: "ok" }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", now - 300, JSON.stringify({ server: "notion", tool: "fetch", ms: 300, result: "not_started", code: "timeout" }));
      });
      await owner.syncAdminView("owner");
      const mcp = await threadView(env, "owner").mcpHealth();
      expect(mcp.notion).toMatchObject({ calls: 2, failed: 1, avgMs: 210, maxMs: 300, lastError: "not_started:timeout", catalogStatus: "ok" });
  
      const registry = env.REGISTRY.getByName("main");
      await registry.recordAlert({ kind: "schedule_paused", scope: "sched-1", origin: "web", episode: "1", message: "定时任务暂停" });
      await registry.recordAlert({ kind: "event_source", scope: "gmail", origin: "web", episode: "1", message: "Gmail 降级" });
      await registry.recordAlert({ kind: "sandbox_error", scope: "sandbox", origin: "web", episode: "1", message: "沙箱退出" });
      expect((await registry.alerts(10)).filter(a => a.closedAt === null)).toHaveLength(3);
      await registry.resolveAlert("schedule_paused", "sched-1", "web");
  
      const healthRes = await worker.fetch(new Request("https://test/admin/health", {
        headers: { Authorization: "Bearer " + TOKEN },
      }), { ...env, ADMIN_TOKEN: TOKEN });
      expect(healthRes.status).toBe(200);
      const health = await healthRes.json<{
        sandbox: { status: string; bootCount: number; scratchRestoreFailures?: number; outExportFailures?: number };
        alerts: { active: number; unacked: number };
        requests: { detailBytes: number; maxDetailBytes: number; recentErrors1h: number };
        r2: { status: string };
        mcp: { server: string; health?: { calls: number } }[];
      }>();
      expect(health.sandbox).toMatchObject({ status: "unavailable", bootCount: 0, scratchRestoreFailures: 0, outExportFailures: 0 });
      expect(health.alerts).toEqual({ active: 2, unacked: 2 });
      expect(health.requests).toMatchObject({ detailBytes: expect.any(Number), maxDetailBytes: 128 * 1024 * 1024, recentErrors1h: expect.any(Number) });
      expect(health.r2).toEqual({ status: "ready" });
      expect(health.mcp.find(s => s.server === "notion")?.health).toMatchObject({ calls: 2, failed: 1 });
  
      // 大量已关闭告警不会挤掉较早的未关闭告警。
      for (let i = 0; i < 60; i++) {
        await registry.recordAlert({ kind: "event_source", scope: `closed-${i}`, origin: "web", episode: "1", message: "已恢复告警" });
        await registry.resolveAlert("event_source", `closed-${i}`, "web");
      }
      expect(await registry.activeAlertCount()).toBe(2);
      expect((await registry.activeAlerts(10)).map(a => a.scope).sort()).toEqual(["gmail", "sandbox"]);
    });
  
    it("通过真实 ModelAlarm + captureModels 链路记录 alarmWaitMs，且沙箱主动重置不误报异常退出或跨实例互关告警", async () => {
      await runInDurableObject(env.THREAD.getByName("alarm-wait-test"), async (_instance, state) => {
        const pending: Promise<unknown>[] = [];
        const trackedState = new Proxy(state, {
          get(target, prop) {
            if (prop === "waitUntil") return (p: Promise<unknown>) => { pending.push(p); target.waitUntil(p); };
            const v = Reflect.get(target, prop, target);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const modelAlarm = new ModelAlarm(trackedState);
        vi.spyOn(state.storage, "setAlarm").mockImplementation(async () => {
          setTimeout(() => modelAlarm.dispatch(), 15);
        });
        const item = { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "pong" }] };
        const sse = [
          { type: "response.output_item.added", output_index: 0, item },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
        ].map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
        vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
          sse,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ));
  
        const catalogs = hydrateCatalogs({ catalog: [{
          slug: "codex-alarm-test", display_name: "Codex Test", visibility: "list",
          context_window: 128_000, max_output_tokens: 4096, input_modalities: ["text"], supported_reasoning_levels: undefined,
        }] });
        const fakeJwt = [btoa('{"alg":"RS256"}'), btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" } })), "sig"].join(".");
        const cred = {
          type: "oauth" as const,
          flow: "codex-native" as const,
          accountId: "acct_test",
          access: fakeJwt,
          refresh: "r",
          expires: Date.now() + 3600_000,
          clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
          subject: "sub",
          idToken: "idt",
          scope: "openid",
          hostId: "host",
          catalog: [{ slug: "codex-alarm-test", display_name: "Codex Test", visibility: "list" }],
        };
        const credentials = {
          read: async () => cred,
          list: async () => [],
          delete: async () => {},
          modify: async (_p: string, fn: (c: typeof cred | undefined) => unknown) => fn(cred) as never,
        };
        const baseModels = openModels(env, credentials, modelAlarm.fetch, () => catalogs);
        const captured = captureModels(baseModels, env, trackedState, { thread: "owner", actor: "thread", purpose: "conversation" });
        const codex = captured.getModel("openai-codex", "codex-alarm-test")!;
        const msg = await captured.complete(
          codex,
          { messages: [{ role: "user", content: [{ type: "text", text: "ping" }], timestamp: Date.now() }] },
          { transport: "sse" },
        );
        expect(msg.errorMessage).toBeUndefined();
        expect(msg.stopReason).toBe("stop");
        await Promise.all(pending);
      });
  
      const { requests } = await env.REQUESTS.getByName("main").list({ since: 0, until: Date.now() + 1000, thread: "owner", limit: 5 });
      expect(requests).toHaveLength(1);
      expect(typeof requests[0]!.alarmWaitMs).toBe("number");
      expect(requests[0]!.alarmWaitMs!).toBeGreaterThanOrEqual(10);
      // 无定价订阅模型 costUsd 应为 null 而非误导性的 0。
      expect(requests[0]!.costUsd).toBeNull();
  
      // 验证 SandboxDO：主动 resetRuntime 不误记 exitCount 或 sandbox_error，异常退出按实例隔离告警 scope。
      const ownerSandbox = env.SANDBOX.getByName("owner");
      const groupSandbox = env.SANDBOX.getByName("group:200000001");
      await runInDurableObject(groupSandbox, async (instance, state) => {
        let rejectMonitor!: (reason?: unknown) => void;
        let running = false;
        Object.defineProperty(state, "container", {
          configurable: true,
          value: {
            get running() { return running; },
            images: { sandbox: "test" },
            start: () => { running = true; },
            setInactivityTimeout: async () => {},
            monitor: () => new Promise<void>((_resolve, reject) => { rejectMonitor = reject; }),
            destroy: async () => { running = false; rejectMonitor(new Error("destroyed")); },
          },
        });
        await (instance as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
        rejectMonitor(new Error("oom_killed"));
        await expect.poll(async () => (await instance.telemetry()).exitCount).toBe(1);
      });
      expect(await env.REGISTRY.getByName("main").activeAlertCount()).toBe(1);
  
      await runInDurableObject(ownerSandbox, async (instance, state) => {
        let rejectMonitor!: (reason?: unknown) => void;
        let running = false;
        Object.defineProperty(state, "container", {
          configurable: true,
          value: {
            get running() { return running; },
            images: { sandbox: "test" },
            start: () => { running = true; },
            setInactivityTimeout: async () => {},
            monitor: () => new Promise<void>((_resolve, reject) => { rejectMonitor = reject; }),
            destroy: async () => { running = false; rejectMonitor(new Error("restore committed workspace")); },
          },
        });
        await (instance as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
        await instance.resetRuntime();
        await expect.poll(async () => await instance.telemetry()).toMatchObject({ bootCount: 1, exitCount: 0 });
      });
      // owner 沙箱启动与主动重置不得误关 group 沙箱的未恢复告警，也不新增自身告警。
      expect(await env.REGISTRY.getByName("main").activeAlertCount()).toBe(1);
    });

    it("healthReport 在慢 DO 超时时按降级兜底、正确清理 RPC 句柄并记录沙箱/缓存失败诊断", async () => {
      // 1. 验证 healthReport 超时降级与多组件状态聚合。
      let releaseSlow!: () => void;
      const slowStub = { status: () => new Promise<never>(resolve => { releaseSlow = () => resolve(undefined as never); }) };
      const mockedEnv = {
        ...env,
        SCHEDULE: { getByName: () => slowStub },
      } as unknown as typeof env;
      const started = Date.now();
      const report = await healthReport(mockedEnv, { timeoutMs: 40 });
      releaseSlow();
      expect(Date.now() - started).toBeLessThan(1000);
      expect(report.components).toMatchObject({ worker: "ready", schedule: "unavailable", r2: "ready", requests: "ready" });
      expect(report.overall).toBe("degraded");

      // 2. 验证 createSubagentCapabilityHost 在成功与失败路径均调用 [Symbol.dispose] 并支持动态 stub 工厂。
      const disposeValue = vi.fn();
      const disposeMethod = vi.fn();
      const disposableMethod = Object.assign(
        async () => ({
          output: [{ type: "text", text: "ok" }],
          [Symbol.dispose]: disposeValue,
        }),
        { [Symbol.dispose]: disposeMethod },
      );
      const stub = {
        validateSubagentAccess: async () => ({
          authority: { scope: "owner", actor: "sub-1", generation: 1, capabilities: [] },
          capabilities: {},
        }),
        subagentSkill: disposableMethod,
      };
      const host = createSubagentCapabilityHost(() => stub);
      const okRes = await host.subagentSkill("sub-1", { name: "skill-a" });
      expect(okRes.output?.[0]).toMatchObject({ type: "text", text: "ok" });
      expect(disposeValue).toHaveBeenCalledTimes(1);
      expect(disposeMethod).toHaveBeenCalledTimes(1);

      const badMethod = Object.assign(
        async () => Object.assign({ isError: "not_a_boolean" }, { [Symbol.dispose]: disposeValue }),
        { [Symbol.dispose]: disposeMethod },
      );
      const badHost = createSubagentCapabilityHost(() => ({ subagentSkill: badMethod }));
      const badRes = await badHost.subagentSkill("sub-1", { name: "skill-a" });
      expect(badRes).toMatchObject({ isError: true });
      expect(disposeValue).toHaveBeenCalledTimes(2);
      expect(disposeMethod).toHaveBeenCalledTimes(2);

      // 3. 验证 WorkspaceManager 与 SkillStateManager 不再静默吞掉 scratch/out/dir-cache 异常。
      const workspaceDiags: string[] = [];
      const telemetryKinds: string[] = [];
      await runInDurableObject(env.SANDBOX.getByName("owner"), async (_instance, state) => {
        state.storage.sql.exec(
          `CREATE TABLE IF NOT EXISTS workspace_scratch (id INTEGER PRIMARY KEY CHECK(id = 1), record_json TEXT NOT NULL, signature TEXT NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
           INSERT OR REPLACE INTO workspace_scratch VALUES (1, '{"id":"s1"}', 'sig', ?, ?)`,
          Date.now(), Date.now() + 60_000,
        );
        const manager = new WorkspaceManager({
          workspace: "workspace:test",
          bucket: env.ASSETS,
          storage: state.storage,
          runtime: {
            exec: async () => ({ stdout: "", stderr: "", code: 0, timedOut: false, truncated: false, outError: "export_disk_full" }),
            readFile: async () => ({ text: "", startLine: 1, endLine: 0, totalLines: 0, returnedLines: 0, truncated: false }),
            writeFile: async () => ({ bytes: 0 }),
            editFile: async () => ({ replaced: 0 }),
            mkdir: async () => {},
            remove: async () => {},
            list: async () => [],
            readBlob: async () => new Uint8Array(),
            restoreScratch: async () => { throw new Error("r2_get failed"); },
          },
          runtimeReady: () => true,
          resetRuntime: async () => false,
          onDiag: entry => { workspaceDiags.push(entry.event); },
          onTelemetryEvent: kind => { telemetryKinds.push(kind); },
        });
        const runRes = await manager.run({ operationId: "op-fail-out", operation: { kind: "exec", command: "echo hi" } });
        expect(runRes).toMatchObject({ status: "failed" });
        expect(telemetryKinds).toEqual(["scratch_restore_failed", "out_export_failed"]);
        expect(workspaceDiags).toEqual(["workspace_scratch_restore_failed", "workspace_out_export_failed"]);

        // output_limit 属于调用方配额拒绝，只记 warn 诊断而不累加基础设施 outExportFailures 遥测。
        const quotaDiags: string[] = [];
        const quotaTelemetry: string[] = [];
        const quotaManager = new WorkspaceManager({
          workspace: "workspace:quota-test",
          bucket: env.ASSETS,
          storage: state.storage,
          runtime: {
            exec: async () => ({ stdout: "", stderr: "", code: 0, timedOut: false, truncated: false, outError: "output_limit" }),
            readFile: async () => ({ text: "", startLine: 1, endLine: 0, totalLines: 0, returnedLines: 0, truncated: false }),
            writeFile: async () => ({ bytes: 0 }),
            editFile: async () => ({ replaced: 0 }),
            mkdir: async () => {},
            remove: async () => {},
            list: async () => [],
            readBlob: async () => new Uint8Array(),
          },
          runtimeReady: () => true,
          resetRuntime: async () => false,
          onDiag: entry => { quotaDiags.push(entry.event); },
          onTelemetryEvent: kind => { quotaTelemetry.push(kind); },
        });
        expect(await quotaManager.run({ operationId: "op-quota-out", operation: { kind: "exec", command: "echo big" } })).toMatchObject({
          status: "failed",
          error: "output_limit",
        });
        expect(quotaDiags).toEqual(["workspace_out_export_failed"]);
        expect(quotaTelemetry).toEqual([]);

        const skillDiags: string[] = [];
        const skillManager = new SkillStateManager({
          workspaceId: "skill:test",
          bucket: env.ASSETS,
          storage: state.storage,
          vault: new TokenVault("a".repeat(64)),
          runtime: {
            exec: async () => ({ stdout: "", stderr: "", code: 0, timedOut: false, truncated: false }),
            readFile: async () => ({ text: "", startLine: 1, endLine: 0, totalLines: 0, returnedLines: 0, truncated: false }),
            writeFile: async () => ({ bytes: 0 }),
            editFile: async () => ({ replaced: 0 }),
            mkdir: async () => {},
            remove: async () => {},
            list: async () => [],
            readBlob: async () => new Uint8Array(),
            materializeSkill: async () => {},
            restoreCachedDir: async () => { throw new Error("cache_get_failed"); },
            saveCachedDir: async () => { throw new Error("cache_put_failed"); },
            execSkillBash: async () => ({ stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false, outputs: [] }),
            readSkillOutBlob: async () => new Uint8Array(),
            clearSkillOut: async () => {},
            skillStateSnapshot: async () => ({ files: [], directories: [], totalBytes: 0 }),
            skillStateRestore: async () => {},
          },
          runtimeReady: () => true,
          resetRuntime: async () => false,
          onDiag: entry => { skillDiags.push(entry.event); },
        });
        const skillRes = await skillManager.runBash({
          skill: "demo-skill", revision: "1", files: {}, installNpmDeps: true, depsHash: "deadbeef", command: "echo ok", timeoutMs: 5000,
        });
        expect(skillRes.stdout).toBe("ok");
        expect(skillDiags).toEqual(["skill_dir_cache_restore_failed", "skill_dir_cache_save_failed"]);
      });

      // 4. 验证 sandbox 健康状态在重启或超出时间窗后可自愈，不被历史累计计数永久锁死在 degraded。
      const sandboxSpy = vi.spyOn(SandboxDO.prototype, "telemetry");
      sandboxSpy.mockResolvedValueOnce({
        status: "stopped", bootCount: 1, lastBootMs: 100, lastBootAt: 1000,
        exitCount: 1, lastExitAt: 2000, lastExitCode: "oom", execCount: 0, timeoutCount: 0,
        scratchRestoreFailures: 0, lastScratchRestoreFailureAt: null, outExportFailures: 0, lastOutExportFailureAt: null,
      });
      expect((await healthReport(env)).components.sandbox).toBe("degraded");

      sandboxSpy.mockResolvedValueOnce({
        status: "stopped", bootCount: 2, lastBootMs: 100, lastBootAt: 3000,
        exitCount: 1, lastExitAt: 2000, lastExitCode: "oom", execCount: 0, timeoutCount: 0,
        scratchRestoreFailures: 1, lastScratchRestoreFailureAt: Date.now() - 20 * 60 * 1000,
        outExportFailures: 2, lastOutExportFailureAt: Date.now() - 20 * 60 * 1000,
      });
      expect((await healthReport(env)).components.sandbox).toBe("ready");

      sandboxSpy.mockResolvedValueOnce({
        status: "stopped", bootCount: 2, lastBootMs: 100, lastBootAt: 3000,
        exitCount: 1, lastExitAt: 2000, lastExitCode: "oom", execCount: 0, timeoutCount: 0,
        scratchRestoreFailures: 0, lastScratchRestoreFailureAt: null,
        outExportFailures: 1, lastOutExportFailureAt: Date.now() - 60_000,
      });
      expect((await healthReport(env)).components.sandbox).toBe("degraded");

      // 5. 验证并发 healthReport() 各请求独立执行（不跨请求共享活跃 I/O Promise）与 components.mcp 真实状态感知 + 恢复。
      const spyCallsBefore = sandboxSpy.mock.calls.length;
      sandboxSpy.mockResolvedValue({
        status: "stopped", bootCount: 2, lastBootMs: 100, lastBootAt: 3000,
        exitCount: 0, lastExitAt: null, lastExitCode: null, execCount: 0, timeoutCount: 0,
        scratchRestoreFailures: 0, lastScratchRestoreFailureAt: null,
        outExportFailures: 0, lastOutExportFailureAt: null,
      });
      const [c1, c2] = await Promise.all([healthReport(env), healthReport(env)]);
      expect(c1).not.toBe(c2);
      expect(sandboxSpy.mock.calls.length - spyCallsBefore).toBe(2);

      // 本地拦截/参数校验拒绝仅计入 failed，不触发 lastCallOk=false 或 components.mcp 降级。
      const tNow = Date.now();
      await env.THREAD.getByName("owner").syncAdminView("owner");
      const statusSpy = vi.spyOn(RegistryDO.prototype, "status").mockResolvedValue([
        { server: "notion", enabled: true, credential: "oauth", login: "ok" },
        { server: "cs2-workshop", enabled: true, credential: "static", login: "ok" },
      ]);
      await runInDurableObject(env.THREAD.getByName("owner"), async (_inst, state) => {
        state.storage.sql.exec("DELETE FROM events WHERE kind IN ('mcp_call','mcp_catalog')");
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 900, JSON.stringify({ server: "notion", tool: "search", ms: 40, result: "ok" }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 850, JSON.stringify({ server: "notion", tool: "fetch", ms: 5, result: "invalid_arguments" }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 800, JSON.stringify({ server: "notion", tool: "fetch", ms: 5, result: "denied" }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 750, JSON.stringify({ server: "notion", tool: "fetch", ms: 5, result: "tool_retired" }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 700, JSON.stringify({ server: "notion", tool: "fetch", ms: 5, result: "operation_conflict" }));
      });
      await env.THREAD.getByName("owner").syncAdminView("owner");
      const hLocalOnly = await threadView(env, "owner").mcpHealth();
      expect(hLocalOnly.notion).toMatchObject({ calls: 5, failed: 4, lastCallOk: true, consecutiveFailures: 0 });
      expect(hLocalOnly.notion?.lastError).toBeUndefined();
      const localReport = await healthReport(env);
      expect(localReport.components.mcp).toBe("ready");
      expect(localReport.mcp?.find(m => m.server === "notion")?.issue).toBeUndefined();
      statusSpy.mockRestore();

      // mcpHealth 统计服务端故障 lastCallOk / consecutiveFailures，并将异常 MCP 服务反映到 components.mcp、mcp[].issue 与自动恢复。
      await runInDurableObject(env.THREAD.getByName("owner"), async (_inst, state) => {
        state.storage.sql.exec("DELETE FROM events WHERE kind IN ('mcp_call','mcp_catalog')");
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_catalog', ?)", tNow - 600, JSON.stringify({ server: "cs2-workshop", status: "error", code: "transport_error" }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 500, JSON.stringify({ server: "notion", tool: "search", ms: 40, result: "ok" }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 400, JSON.stringify({ server: "notion", tool: "fetch", ms: 50, result: "not_started", code: "timeout" }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 300, JSON.stringify({ server: "notion", tool: "fetch", ms: 60, result: "not_started", code: "timeout" }));
      });
      await env.THREAD.getByName("owner").syncAdminView("owner");
      const hFail = await threadView(env, "owner").mcpHealth();
      expect(hFail.notion).toMatchObject({ calls: 3, failed: 2, lastCallOk: false, consecutiveFailures: 2, lastError: "not_started:timeout" });
      expect(hFail["cs2-workshop"]).toMatchObject({ catalogStatus: "error", catalogCode: "transport_error" });
      // 未登录/未配置的服务不触发运行时 components.mcp 降级（避免测试或未启用凭据环境误报）。
      expect((await healthReport(env)).components.mcp).toBe("ready");

      vi.spyOn(RegistryDO.prototype, "status").mockResolvedValue([
        { server: "notion", enabled: true, credential: "oauth", login: "ok" },
        { server: "cs2-workshop", enabled: true, credential: "static", login: "ok" },
      ]);
      const degradedReport = await healthReport(env);
      expect(degradedReport.components.mcp).toBe("degraded");
      expect(degradedReport.mcp?.find(m => m.server === "notion")?.issue).toBe("not_started:timeout");
      expect(degradedReport.mcp?.find(m => m.server === "cs2-workshop")?.issue).toBe("transport_error");

      await runInDurableObject(env.THREAD.getByName("owner"), async (_inst, state) => {
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_catalog', ?)", tNow - 100, JSON.stringify({ server: "cs2-workshop", status: "ok", tools: 9 }));
        state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", tNow - 50, JSON.stringify({ server: "notion", tool: "search", ms: 30, result: "ok" }));
      });
      await env.THREAD.getByName("owner").syncAdminView("owner");
      const hRecover = await threadView(env, "owner").mcpHealth();
      expect(hRecover.notion).toMatchObject({ calls: 4, failed: 2, lastCallOk: true, consecutiveFailures: 0, lastError: "not_started:timeout" });
      expect(hRecover["cs2-workshop"]).toMatchObject({ catalogStatus: "ok" });
      const recoveredReport = await healthReport(env);
      expect(recoveredReport.components.mcp).toBe("ready");
      expect(recoveredReport.mcp?.find(m => m.server === "notion")?.issue).toBeUndefined();
      expect(recoveredReport.mcp?.find(m => m.server === "cs2-workshop")?.issue).toBeUndefined();
    });
  });
});

describe("ops observability tools", () => {
  afterEach(async () => { await reset(); vi.restoreAllMocks(); });
  describe("Joule 自观测能力（ops_health 与 runtime-ops Code Mode 命名空间）", () => {
    it("向主人会话暴露顶层 ops_health 与 Code Mode runtime-ops，并默认过滤当前回合自身请求", async () => {
      const now = Date.now();
      const store = env.REQUESTS.getByName("main");
      const priorReqId = "22222222-2222-4222-8222-222222222222";
      await store.record({
        request: {
          id: priorReqId,
          startedAt: now - 5_000,
          endedAt: now - 4_200,
          durationMs: 800,
          ttftMs: 150,
          thread: "owner",
          binding: { turnId: "turn:prior", inputId: "msg:prior", generation: 0 },
          actor: "thread",
          purpose: "conversation",
          provider: "google",
          model: "gemini-3-flash-preview",
          status: "done",
          inputTokens: 400,
          outputTokens: 100,
          cacheRead: 100,
          cacheWrite: null,
          reasoningTokens: 40,
          costUsd: 0.0025,
          contextWindow: 1_048_576,
        },
        context: snapshot({ messages: [] }),
      });
      await store.recordTurnTiming({
        thread: "owner",
        turnId: "turn:prior",
        inputId: "msg:prior",
        kind: "message",
        origin: "qq",
        status: "done",
        receivedAt: now - 5_200,
        admittedAt: now - 5_000,
        queueWaitMs: 200,
        firstDeliveredAt: now - 4_100,
        deliveryWaitMs: 50,
        endedAt: now - 4_000,
        totalMs: 1_200,
      });
      await store.recordDiag({
        at: now - 3_000,
        level: "error",
        event: "mcp_refresh_failed",
        thread: "owner",
        code: "timeout",
      });
      await env.REGISTRY.getByName("main").recordAlert({
        kind: "event_source",
        scope: "gmail",
        origin: "web",
        episode: "ep-1",
        message: "Gmail 连续拉取失败",
      });
  
      const script = [
        "const access = await describeNamespace('access'), runtime = await describeNamespace('runtime-ops');",
        "await tools.edge_grant({from:'owner',to:'private:42'});",
        "const usage = await tools.ops_usage({ hours: 24, thread: 'owner' });",
        "const reqs = await tools.ops_requests({ hours: 24, thread: 'owner', includeTimings: true });",
        `const inspected = await tools.ops_inspect({ kind: 'request', id: '${priorReqId}' });`,
        "const logs = await tools.ops_logs({ source: 'diag', level: 'error' });",
        "text('RESULT_JSON:' + JSON.stringify({",
        "  access:access.tools, runtime:runtime.tools,",
        "  priorFound: reqs.requests.some(r => r.id === '" + priorReqId + "'),",
        "  hasSelfTurn: reqs.requests.some(r => r.binding?.turnId === reqs.excludedTurnId),",
        "  excludedTurnId: reqs.excludedTurnId,",
        "  timingTurns: reqs.timings.map(t => t.turnId),",
        "  inspectedModel: inspected.request?.model,",
        "  bodyDeferred: inspected.bodyDeferred,",
        "  logEvents: logs.logs.map(l => l.event),",
        "  reasoningTokens: usage.summary.reasoningTokens,",
        "}));",
      ].join("\n");
  
      const seen = scriptedModel([
        { name: "ops_health", args: {} },
        { name: "codemode", args: { code: script } },
      ]);
  
      const auditRows = await runInDurableObject(env.THREAD.getByName("owner"), async (_instance, state) => {
        const thread = threadWithBindings(_instance, state, { ...env, MEMORY_EXTRACT_NAMESPACES: "" });
        expect(await thread.submit(input(1, "查看运行状态", 10000001))).toEqual({ status: "done" });
        return state.storage.sql.exec<{ detail: string }>("SELECT detail FROM events WHERE kind = 'runtime_ops' ORDER BY rowid").toArray();
      });
  
      // 仅 ops_health 作为顶层模型工具暴露，其余 tools 收纳在 runtime-ops 命名空间。
      expect(seen.requests.flatMap(request => request.tools)).toContain("ops_health");
      for (const hidden of ["ops_usage", "ops_requests", "ops_inspect", "ops_logs", "ops_traces", "ops_context"]) {
        expect(seen.requests.flatMap(request => request.tools)).not.toContain(hidden);
      }
      expect(seen.requests.map(request => request.sections.codemode).join("\n")).toContain("runtime-ops");
      expect(seen.requests.map(request => request.sections.codemode).join("\n")).toContain("ops_usage");
  
      const healthOut = JSON.parse(seen.outputs[0]!);
      expect(healthOut).toMatchObject({
        components: { worker: "ready" },
        alerts: { active: 1 },
        activeAlerts: [expect.objectContaining({ kind: "event_source", scope: "gmail" })],
      });
  
      expect(seen.outputs[1]).toContain("Script completed");
      const jsonLine = seen.outputs[1]!.split("\n").find(line => line.startsWith("RESULT_JSON:"))!;
      const codemodeOut = JSON.parse(jsonLine.slice("RESULT_JSON:".length));
      expect(codemodeOut).toMatchObject({
        access: expect.arrayContaining(["auth_grant","auth_revoke","auth_list","auth_manage","qq_chats","edge_list","edge_revoke","edge_grant"]),
        runtime: expect.arrayContaining(["ops_health","ops_usage","ops_requests","ops_inspect","ops_logs","ops_traces","ops_context","sandbox_list","sandbox_create"]),
        priorFound: true,
        hasSelfTurn: false,
        excludedTurnId: expect.stringMatching(/^turn:/),
        timingTurns: ["turn:prior"],
        inspectedModel: "gemini-3-flash-preview",
        bodyDeferred: true,
        logEvents: expect.arrayContaining(["mcp_refresh_failed"]),
      });
      expect(await env.REGISTRY.getByName("main").edgeAllowed("owner","private:42")).toBe(true);
      expect(Number(codemodeOut.reasoningTokens)).toBeGreaterThanOrEqual(40);
      expect(auditRows.map(r => JSON.parse(r.detail))).toEqual([
        { tool: "ops_health", result: "ok", turnId: expect.stringMatching(/^turn:/) },
        { tool: "ops_usage", result: "ok", turnId: expect.stringMatching(/^turn:/) },
        { tool: "ops_requests", result: "ok", turnId: expect.stringMatching(/^turn:/) },
        { tool: "ops_inspect", result: "ok", turnId: expect.stringMatching(/^turn:/) },
        { tool: "ops_logs", result: "ok", turnId: expect.stringMatching(/^turn:/) },
      ]);
    });
  
    it("在群聊隐藏自观测工具，在外部事件自动回合保持静态工具集并运行时拒绝自观测工具", async () => {
      const groupSeen = scriptedModel([
        { name: "codemode", args: { code: "text(String(Boolean(tools.ops_usage)));" } },
      ]);
      await runInDurableObject(env.THREAD.getByName("group:200000001"), async (_instance, state) => {
        const thread = threadWithBindings(_instance, state, { ...env, MEMORY_EXTRACT_NAMESPACES: "" });
        expect(await thread.submit(input(2, "看看日志", 10000001, 200000001, true))).toEqual({ status: "done" });
      });
      for (const hidden of ["ops_health", "auth_manage", "auth_list", "auth_grant", "auth_revoke", "qq_chats", "edge_list", "edge_grant", "edge_revoke"]) {
        expect(groupSeen.requests.flatMap(request => request.tools)).not.toContain(hidden);
      }
      expect(groupSeen.requests.map(request => request.sections.codemode).join("\n")).not.toMatch(/^## access\b/m);
      expect(groupSeen.requests.map(request => request.sections.codemode).join("\n")).not.toContain("runtime-ops");
      expect(groupSeen.outputs[0]).toContain("tools.ops_usage does not exist");
  
      const ownerSeen = scriptedModel([{ name: "ops_health", args: {} }]);
      await runInDurableObject(env.THREAD.getByName("owner"), async (instance, state) => {
        const thread = threadWithBindings(instance, state, { ...env, MEMORY_EXTRACT_NAMESPACES: "" });
        expect(await thread.submit(input(3, "查看运行状态", 10000001))).toEqual({ status: "done" });
      });
      expect(ownerSeen.requests.flatMap(request => request.tools)).toContain("ops_health");

      const eventSeen = scriptedModel([
        { name: "ops_health", args: {} },
        { name: "codemode", args: { code: "text(await tools.ops_usage({}));" } },
      ]);
      await runInDurableObject(env.THREAD.getByName("owner"), async (_instance, state) => {
        const thread = threadWithBindings(_instance, state, { ...env, MEMORY_EXTRACT_NAMESPACES: "" });
        const accepted = await thread.deliverEvent({
          messageId: "evt_test_1",
          selfId: "10000000",
          userId: "10000001",
          nickname: "系统事件",
          target: { kind: "private", userId: "10000001" },
          text: "外部事件触发",
          routeText: "外部事件触发",
          time: Math.floor(Date.now() / 1000),
          mentionedSelf: false,
          replyToId: null,
          imageCount: 0,
          kind: "event",
        });
        expect(accepted).toBe("accepted");
        await expect.poll(() => thread.eventOutcome("evt_test_1")).toBe("silent");
      });
      expect(eventSeen.requests[0]!.tools).toEqual(ownerSeen.requests[0]!.tools);
      expect(eventSeen.outputs[0]).toContain("event_turn_readonly");
      expect(eventSeen.outputs[1]).toContain("denied");
    });
  
    it("验证内层 ops_denied、SQL 层 excludeTurnId 分页不跳页、跨会话 summaryOnly 隔离与未知会话保护", async () => {
      const audits: { tool: string; result: string }[] = [];
      const deniedExt = createOpsExtension({
        env,
        allowed: async () => false,
        currentTurnId: async () => undefined,
        audit: async detail => { audits.push(detail); },
      });
      const deniedHealth = await deniedExt.tools!.find(t => t.name === "ops_health")!.execute({} as never, {} as ToolExecutionApi, {} as Context);
      expect(deniedHealth.isError).toBe(true);
      expect(JSON.stringify(deniedHealth.output)).toContain("ops_denied");
      expect(audits).toEqual([{ tool: "ops_health", result: "denied" }]);
  
      const now = Date.now();
      const store = env.REQUESTS.getByName("main");
      // 插入 5 条请求，其中第 4 条属于当前回合 turn:self，验证 limit=2 两页遍历不丢记录。
      for (let i = 1; i <= 5; i++) {
        const isSelf = i === 4;
        const isGroup = i === 1;
        await store.record({
          request: {
            id: `00000000-0000-4000-8000-00000000000${i}`,
            startedAt: now - (10 - i) * 1000,
            endedAt: now - (10 - i) * 1000 + 200,
            durationMs: 200,
            thread: isGroup ? "group:200000001" : "owner",
            binding: { turnId: isSelf ? "turn:self" : `turn:t${i}`, inputId: `msg:${i}`, generation: 0 },
            actor: "thread",
            purpose: "conversation",
            provider: "faux",
            model: "test",
            status: "done",
            inputTokens: 10,
            outputTokens: 5,
            cacheRead: null,
            cacheWrite: null,
            reasoningTokens: null,
            contextWindow: 32000,
          },
          context: snapshot({ messages: [{ role: "user", content: isGroup ? "群内未受信全文内容" : "主人消息", timestamp: now }] }),
        });
      }
  
      const allowedExt = createOpsExtension({
        env,
        allowed: async () => true,
        currentTurnId: async () => "turn:self",
        audit: async () => {},
      });
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await allowedExt.tools!.find(t => t.name === name)!.execute(args as never, {} as ToolExecutionApi, {} as Context);
        return res.structuredOutput as Record<string, unknown>;
      };
  
      const p1 = await call("ops_requests", { hours: 1, limit: 2 });
      const p2 = await call("ops_requests", { hours: 1, limit: 2, before: p1.next });
      const seenIds = [...(p1.requests as { id: string }[]), ...(p2.requests as { id: string }[])].map(r => r.id.at(-1));
      expect(seenIds).toEqual(["5", "3", "2", "1"]);
      expect(p2.next).toBeUndefined();
  
      // 跨会话请求即使指定 summaryOnly: false 也必须强制仅返回摘要，不泄露群消息正文。
      const crossInspect = await call("ops_inspect", { kind: "request", id: "00000000-0000-4000-8000-000000000001", summaryOnly: false });
      expect(crossInspect).toMatchObject({ found: true, bodyDeferred: true, crossThreadRedacted: true });
      expect(JSON.stringify(crossInspect)).not.toContain("群内未受信全文内容");
  
      // 未知非 owner 会话不实例化空视图，直接返回 found: false。
      const unknownAudit = await call("ops_logs", { source: "audit", thread: "group:999999999" });
      expect(unknownAudit).toEqual({ source: "audit", thread: "group:999999999", found: false, events: [] });
    });

    it("ops_* 支持安全分页截断（不跳项）、严格跨会话脱敏、全工具自排除以及 ops_traces / ops_context", async () => {
      const store = env.REQUESTS.getByName("main");
      const now = Date.now();

      // 1. 插入 18 条大载荷请求，触发 okResult 体积裁切并验证 next 游标与末项对齐。
      const bulkIds: string[] = [];
      const bigTools = Array.from({ length: 45 }, (_, j) => ({ id: `tc_${j}_${"x".repeat(32)}`, name: "read_file" }));
      for (let i = 0; i < 18; i++) {
        const id = `00000000-0000-4000-8000-${String(100 + i).padStart(12, "0")}`;
        bulkIds.push(id);
        await store.record({
          request: {
            id,
            startedAt: now - (30 - i) * 1000,
            endedAt: now - (30 - i) * 1000 + 100,
            durationMs: 100,
            thread: "owner",
            actor: "thread",
            binding: { turnId: `turn:bulk-${i}`, inputId: `msg:bulk-${i}`, generation: 0 },
            purpose: "conversation",
            provider: "faux",
            model: "bulk-model",
            status: "done",
            inputTokens: 10,
            outputTokens: 5,
            cacheRead: 0,
            cacheWrite: 0,
            reasoningTokens: 0,
            error: "E:".repeat(1500),
            toolCalls: bigTools,
            contextWindow: 32000,
          },
          context: snapshot({ messages: [{ role: "user", content: `bulk-${i}`, timestamp: now }] }),
        });
      }

      // 2. 插入一条含敏感 error 与工具预览的非 owner（group:200000001）记录，以及一条当前回合 turn:self 记录。
      const groupReqId = "00000000-0000-4000-9000-000000000001";
      const groupToolId = "00000000-0000-4000-9000-000000000002";
      await store.record({
        request: {
          id: groupReqId,
          startedAt: now - 500,
          endedAt: now - 400,
          durationMs: 100,
          thread: "group:200000001",
          actor: "thread",
          binding: { turnId: "turn:group-secret", inputId: "msg:g1", generation: 0 },
          purpose: "conversation",
          provider: "faux",
          model: "secret-model",
          status: "error",
          inputTokens: 30,
          outputTokens: 0,
          cacheRead: 0,
          cacheWrite: 0,
          reasoningTokens: null,
          error: "群内私密报错正文不可跨会话暴露",
          contextWindow: 32000,
        },
        context: snapshot({ messages: [{ role: "user", content: "群内敏感提问内容", timestamp: now }] }),
      });
      await store.recordTool({
        id: groupToolId,
        thread: "group:200000001",
        actor: "thread",
        binding: { turnId: "turn:group-secret", inputId: "msg:g1", generation: 0 },
        callId: "c-g1",
        name: "read_file",
        argumentPreview: "群内工具敏感参数预览",
        startedAt: now - 480,
        endedAt: now - 450,
        status: "done",
        arguments: { text: "{\"path\":\"群内机密\"}", chars: 15, truncated: false },
        result: { text: "群内文件内容", chars: 6, truncated: false },
      });

      // 当前回合数据：应当在 ops_usage、ops_logs(diag+audit)、ops_traces 默认查询中排除。
      await store.record({
        request: {
          id: "00000000-0000-4000-9000-000000000099",
          startedAt: now - 200,
          endedAt: now - 100,
          durationMs: 100,
          thread: "owner",
          actor: "thread",
          binding: { turnId: "turn:self", inputId: "msg:self", generation: 0 },
          purpose: "conversation",
          provider: "faux",
          model: "self-model",
          status: "done",
          inputTokens: 9999,
          outputTokens: 100,
          cacheRead: 0,
          cacheWrite: 0,
          reasoningTokens: 0,
          contextWindow: 32000,
        },
        context: snapshot({ messages: [{ role: "user", content: "self", timestamp: now }] }),
      });
      await store.recordDiag({ at: now - 150, level: "error", event: "self_turn_diag", thread: "owner", turnId: "turn:self", code: "err_self" });
      await store.recordDiag({ at: now - 350, level: "error", event: "prior_turn_diag", thread: "owner", turnId: "turn:bulk-0", code: "err_prior" });

      await runInDurableObject(env.BRIDGE.getByName("napcat"), async (_instance, state) => {
        state.storage.sql.exec("INSERT OR REPLACE INTO threads (key, seen_at) VALUES (?, ?)", "group:200000001", now);
      });
      await runInDurableObject(env.THREAD.getByName("owner"), async (instance, state) => {
        await instance.syncAdminView("owner");
        await state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES(?, 'runtime_ops', ?)", now - 120, JSON.stringify({ tool: "ops_logs", result: "ok", turnId: "turn:self" }));
        await state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES(?, 'runtime_ops', ?)", now - 320, JSON.stringify({ tool: "ops_health", result: "ok", turnId: "turn:bulk-0" }));
        await instance.syncAdminView("owner");
      });
      await runInDurableObject(env.THREAD.getByName("group:200000001"), async (instance, state) => {
        await instance.syncAdminView("group:200000001");
        await state.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES(?, 'coding_exec', ?)", now - 300, JSON.stringify({ result: "error", reason: "群里私密报错细节", command: "cat secret.txt" }));
        await instance.syncAdminView("group:200000001");
      });

      const ext = createOpsExtension({
        env,
        allowed: async () => true,
        currentTurnId: async () => "turn:self",
        audit: async () => {},
      });
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await ext.tools!.find(t => t.name === name)!.execute(args as never, {} as ToolExecutionApi, {} as Context);
        expect(res.isError).toBeFalsy();
        return res.structuredOutput as Record<string, unknown>;
      };

      // 验证分页安全截断：limit=18 时因超 48KB 缩减，next 必须等于第 returnedCount 项 seq，翻页零漏项。
      const p1 = await call("ops_requests", { thread: "owner", model: "faux/bulk-model", limit: 18 });
      expect(p1.truncated).toBe(true);
      const page1Reqs = p1.requests as Array<{ id: string; seq: number }>;
      expect(p1.totalFetched).toBe(18);
      expect(p1.returnedCount).toBe(page1Reqs.length);
      expect(page1Reqs.length).toBeLessThan(18);
      expect(p1.next).toBe(page1Reqs.at(-1)!.seq);
      const p2 = await call("ops_requests", { thread: "owner", model: "faux/bulk-model", limit: 18, before: p1.next });
      const page2Reqs = p2.requests as Array<{ id: string; seq: number }>;
      const combined = [...page1Reqs, ...page2Reqs].map(r => r.id);
      expect(combined).toHaveLength(18);
      expect(new Set(combined)).toEqual(new Set(bulkIds));

      // 验证跨会话严格脱敏（ops_requests / ops_inspect / ops_logs(audit) / ops_traces / ops_context）。
      const groupReqs = await call("ops_requests", { thread: "group:200000001", limit: 5 });
      expect(JSON.stringify(groupReqs)).not.toContain("群内私密报错正文");
      const inspectedTool = await call("ops_inspect", { kind: "tool", id: groupToolId, summaryOnly: false });
      expect(inspectedTool.crossThreadRedacted).toBe(true);
      expect(JSON.stringify(inspectedTool)).not.toContain("群内工具敏感参数预览");
      const groupAudit = await call("ops_logs", { source: "audit", thread: "group:200000001", limit: 5 });
      expect(groupAudit.crossThreadRedacted).toBe(true);
      expect(JSON.stringify(groupAudit)).not.toContain("群里私密报错细节");
      expect(JSON.stringify(groupAudit)).not.toContain("cat secret.txt");

      // 验证全工具自排除。
      const usageExcl = await call("ops_usage", { hours: 1, thread: "owner" });
      expect((usageExcl.summary as { inputTokens: number }).inputTokens).toBe(180);
      const diagExcl = await call("ops_logs", { source: "diag", hours: 1, thread: "owner" });
      expect((diagExcl.logs as Array<{ event: string }>).map(l => l.event)).toEqual(["prior_turn_diag"]);
      const ownerAuditExcl = await call("ops_logs", { source: "audit", thread: "owner", limit: 10 });
      expect((ownerAuditExcl.events as Array<{ detail: { turnId?: string } }>).some(e => e.detail.turnId === "turn:self")).toBe(false);

      // 验证 ops_traces（列表自排除 + 详情分析 + 跨会话脱敏）与 ops_context（时间线 + 单次检查跨会话脱敏）。
      const traceList = await call("ops_traces", { hours: 1 });
      const roots = (traceList.traces as Array<{ root: string }>).map(t => t.root);
      expect(roots).not.toContain("turn:self");
      expect(roots).toContain("turn:group-secret");
      const groupTraceDetail = await call("ops_traces", { thread: "group:200000001", root: "turn:group-secret" });
      expect(groupTraceDetail.crossThreadRedacted).toBe(true);
      expect(JSON.stringify(groupTraceDetail)).not.toContain("群内私密报错正文");

      const ctxTimeline = await call("ops_context", { thread: "group:200000001", actor: "thread" });
      expect((ctxTimeline.points as unknown[]).length).toBeGreaterThanOrEqual(1);
      const ctxInspect = await call("ops_context", { requestId: groupReqId });
      expect(ctxInspect.crossThreadRedacted).toBe(true);
      expect(JSON.stringify(ctxInspect)).not.toContain("群内敏感提问内容");
      expect((ctxInspect.analysis as { metrics: { messageCount: number }; items: unknown[] }).metrics.messageCount).toBe(1);
      expect((ctxInspect.analysis as { items: unknown[] }).items).toEqual([]);

      // 验证 ops_context timeline 截断时保留尾部最新项并把 next 指向保留窗口最旧首项，翻页不丢最新、不重复旧项。
      const timelineIds: string[] = [];
      const denseTags = Object.fromEntries(Array.from({ length: 20 }, (_, k) => [`p${k}`, "z".repeat(320)]));
      for (let i = 0; i < 10; i++) {
        const id = `00000000-0000-4000-a000-${String(200 + i).padStart(12, "0")}`;
        timelineIds.push(id);
        await store.record({
          request: {
            id,
            startedAt: now - (20 - i) * 1000,
            endedAt: now - (20 - i) * 1000 + 50,
            durationMs: 50,
            thread: "owner",
            actor: "ctx-tail-test",
            binding: { turnId: `turn:ctx-${i}`, inputId: `msg:ctx-${i}`, generation: 0 },
            purpose: "conversation",
            provider: "faux",
            model: "ctx-model",
            status: "done",
            inputTokens: 10,
            outputTokens: 5,
            cacheRead: 0,
            cacheWrite: 0,
            reasoningTokens: 0,
            contextMetrics: denseTags as never,
            contextWindow: 32000,
          },
          context: snapshot({ messages: [{ role: "user", content: `ctx-${i}`, timestamp: now }] }),
        });
      }
      const tp1 = await call("ops_context", { thread: "owner", actor: "ctx-tail-test" });
      expect(tp1.truncated).toBe(true);
      expect(tp1.totalFetched).toBe(10);
      const tp1Points = tp1.points as Array<{ id: string; startedAt: number }>;
      expect(tp1Points.length).toBeLessThan(10);
      expect(tp1.returnedCount).toBe(tp1Points.length);
      expect(tp1Points.at(-1)!.id).toBe(timelineIds.at(-1));
      expect(JSON.parse(tp1.next as string)).toEqual({ at: tp1Points[0]!.startedAt, id: tp1Points[0]!.id });
      const tp2 = await call("ops_context", { thread: "owner", actor: "ctx-tail-test", cursor: tp1.next as string });
      const tp2Points = tp2.points as Array<{ id: string; startedAt: number }>;
      expect([...tp2Points, ...tp1Points].map(p => p.id)).toEqual(timelineIds);

      // 验证 ops_requests({ includeTopology: true }) 剥离跨会话子任务摘要与描述正文，保留 owner。
      await store.recordAgent({
        thread: "owner",
        actor: "sub:owner:1",
        summary: "主人子任务摘要",
        description: { kind: "progress", text: "主人进度详情", updatedAt: now },
        status: "running",
        version: 1,
        updatedAt: now,
      });
      await store.recordAgent({
        thread: "group:200000001",
        actor: "sub:group:1",
        summary: "群内子任务敏感摘要",
        description: { kind: "result", text: "群内敏感结果详情", updatedAt: now },
        status: "done",
        version: 1,
        updatedAt: now,
      });
      const withTopo = await call("ops_requests", { limit: 1, includeTopology: true });
      expect(JSON.stringify(withTopo)).not.toContain("群内子任务敏感摘要");
      expect(JSON.stringify(withTopo)).not.toContain("群内敏感结果详情");
      const nodes = (withTopo.topology as { nodes: Array<{ thread: string; kind: string; actor?: string; summary?: string | null; description?: unknown }> }).nodes;
      expect(nodes.find(n => n.kind === "subagent" && n.thread === "owner" && n.actor === "sub:owner:1")).toMatchObject({ summary: "主人子任务摘要" });
      expect(nodes.find(n => n.kind === "subagent" && n.thread === "group:200000001" && n.actor === "sub:group:1")).toMatchObject({ summary: null, description: null });
    });
  });
});
