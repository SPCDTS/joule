import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

const d7Bundle = await bundleModule({
  contents: [
    'export * from "./browser/d7-state";',
    'export * from "./browser/d7-sync";',
    'export { renderUsage } from "./browser/modules/usage";',
    'export { renderChat } from "./browser/modules/chat";',
    'export { setHtml } from "./browser/modules/shared";',
    'export * as apiMod from "./browser/api";',
    'export { runtimeHooks } from "./browser/state";',
  ].join("\n"),
});

function setupStage(document, renderFn, initialMod = "usage") {
  const stage = document.getElementById("module-stage");
  const state = d7Bundle.createInitialState();
  const toasts = [];
  const navigations = [];
  const rehydrates = [];
  let currentMod = initialMod;
  const ctx = {
    replies: {},
    sync: null,
    refresh: () => renderFn(stage, state, ctx),
    rehydrate: (id) => { rehydrates.push(id); },
    refreshIfActive: (id) => { if (id === currentMod) renderFn(stage, state, ctx); },
    isModuleActive: (id) => id === currentMod,
    setSubtab: () => {},
    navigate: (id, subtab, opts) => { navigations.push({ id, subtab, opts }); },
    sendOwnerMessage: (raw) => void ctx.sync.sendChat(raw),
    setQQHealth: () => {},
    syncHub: () => {},
    pulseCore: () => {},
    burst: () => {},
    toast: (msg, isErr) => { toasts.push({ msg, isErr: Boolean(isErr) }); },
    springNum: (el, v, fmt) => { if (el) el.textContent = fmt ? fmt(v) : String(v); },
  };
  const sync = d7Bundle.createD7Sync(state, {
    getOpenModule: () => currentMod,
    renderOpenModule: (id) => { if (!id || id === currentMod) ctx.refresh(); },
    syncAuthUI: () => {},
    syncHudAndTopology: () => {},
    showToast: (msg, isErr) => { toasts.push({ msg, isErr: Boolean(isErr) }); },
    pulseEdge: () => {},
    popEventChip: () => {},
    setLiveState: () => {},
    setEnvSimAvailable: () => {},
    flashCore: () => {},
  });
  ctx.sync = sync;
  return { stage, state, sync, ctx, toasts, navigations, rehydrates, setCurrentMod: (m) => { currentMod = m; }, render: () => renderFn(stage, state, ctx) };
}

function installMockWs() {
  const OriginalWs = globalThis.WebSocket;
  const instances = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url; this.readyState = 0; this.sent = []; this.listeners = new Map();
      instances.push(this);
    }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
    emit(type, ev = {}) {
      this["on" + type]?.(ev);
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    open() { this.readyState = 1; this.emit("open", {}); }
    send(data) { this.sent.push(data); if (data === "ping") this.emit("message", { data: "pong" }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close", { code: 1000 }); }
  }
  MockWebSocket.OPEN = 1;
  globalThis.WebSocket = MockWebSocket;
  return { instances, restore: () => { globalThis.WebSocket = OriginalWs; } };
}

test("usage 模块加载统计、波形图、请求明细、异常筛选与按需详情拉取", async () => {
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  globalThis.fetch = async (path, opts) => {
    const url = String(path);
    calls.push([opts?.method ?? "GET", url]);
    if (url.startsWith("/admin/usage")) {
      return Response.json({
        summary: { requests: 2, failed: 1, running: 0, measured: 2, inputTokens: 1000, outputTokens: 250, reasoningTokens: 40, cacheRead: 200, cacheInputTokens: 1000, cacheMeasured: 2, costUsd: 0.012, doneCount: 1, avgDuration: 500, avgTtft: 120, avgFirstEvent: 120, durationP50: 450, durationP95: 550 },
        series: [{ at: Date.now() - 3600_000, requests: 2, inputTokens: 1000, outputTokens: 250 }],
        models: [{ model: "faux/test", requests: 2, inputTokens: 1000, outputTokens: 250, costUsd: 0.012 }],
        choices: ["faux/test"], bucket: 3600_000, retainedSince: Date.now() - 3600_000,
      });
    }
    if (url.startsWith("/admin/requests?")) {
      const sp = new URL(url, "http://test").searchParams;
      const errOnly = sp.get("status") === "error";
      const rows = [
        { seq: 2, id: "req-1", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.now(), endedAt: Date.now(), provider: "faux", model: "test", status: "done", alarmWaitMs: 32, inputTokens: 800, outputTokens: 200, cacheRead: 200, cacheWrite: 0, reasoningTokens: 40, durationMs: 500, contextWindow: 8192, detailAvailable: true, binding: { turnId: "turn:1" } },
        { seq: 1, id: "req-err", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.now() - 60_000, endedAt: Date.now() - 59_000, provider: "faux", model: "test", status: "error", alarmWaitMs: 0, inputTokens: 200, outputTokens: 50, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0, durationMs: 300, contextWindow: 8192, detailAvailable: true },
      ];
      return Response.json({ requests: errOnly ? rows.filter(r => r.status === "error") : rows });
    }
    if (url === "/admin/requests/req-1" || url === "/admin/requests/req-err") {
      return Response.json({
        request: { id: url.split("/").pop(), thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.now(), endedAt: Date.now(), provider: "faux", model: "test", status: "done", inputTokens: 800, outputTokens: 200, cacheRead: 200, cacheWrite: 0, reasoningTokens: 40, durationMs: 500, contextWindow: 8192, toolCalls: [{ id: "call_1", name: "codemode" }] },
        tools: [{ id: "11111111-2222-4333-8444-555555555555", callId: "call_1", name: "codemode", status: "done", detailAvailable: true }],
        context: {
          system: { text: "sys-prompt-ok", chars: 13, truncated: false },
          messages: Array.from({ length: 45 }, (_, i) => ({ role: "user", text: `hello ${i}`, chars: 8, truncated: false })),
          tools: [{ name: "codemode", text: "{}", chars: 2, truncated: false }],
          messageCount: 45, toolCount: 1, omittedMessages: 0, chars: { system: 13, messages: 360, tools: 2 }, truncated: false,
        },
        response: { text: "完成答复", chars: 4, truncated: false },
        detailAvailable: true,
      });
    }
    throw new Error("unexpected " + url);
  };

  const { stage, state, sync, render, navigations, rehydrates } = setupStage(document, d7Bundle.renderUsage, "usage");
  await sync.loadModuleData("usage");
  render();
  await settle();

  assert.equal(state.usage.requests[0].alarmWaitMs, 32);
  assert.equal(stage.querySelector("#u-in").textContent, "1,000");
  assert.equal(stage.querySelector("#u-out").textContent, "250");
  assert.ok(stage.querySelectorAll(".u-wave-svg rect").length > 0);
  assert.equal(stage.querySelectorAll(".u-req-item").length, 2);
  assert.match(stage.querySelector(".u-reader-card").textContent, /sys-prompt-ok/);
  assert.match(stage.querySelector(".u-reader-card").textContent, /完成答复/);

  await click(stage.querySelector("#u-ctx-more"));
  await settle();
  assert.equal(rehydrates.includes("usage"), true);

  // morphAttributes 应保留 [data-port-dock] 上的 data-bound-click 属性
  const host = document.createElement("div");
  d7Bundle.setHtml(host, '<button type="button" data-port-dock="chat">dock</button>');
  const dockBtn = host.querySelector("[data-port-dock]");
  dockBtn.dataset.boundClick = "1";
  d7Bundle.setHtml(host, '<button type="button" data-port-dock="chat" class="is-on">dock</button>');
  assert.equal(host.querySelector("[data-port-dock]")?.dataset.boundClick, "1");

  await click(stage.querySelector('[data-req-locate]'));
  assert.equal(navigations.at(-1)?.id, "chat");
  assert.equal(navigations.at(-1)?.opts?.thread, "owner");
  assert.ok(navigations.at(-1)?.opts?.turnId);

  await click(stage.querySelector("#u-err-only"));
  await settle();
  assert.ok(calls.some(([, p]) => p.startsWith("/admin/usage?") && p.includes("status=error")));
  assert.equal(stage.querySelectorAll(".u-req-item").length, 1);
});

test("chat 模块渲染对话、IM 徽章、步骤卡、附件下载、执行轨迹、非主人只读及归档历史分页", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  let capturedDownload = null;
  const origCreateObjUrl = URL.createObjectURL;
  const origRevokeObjUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:test-asset";
  URL.revokeObjectURL = () => {};
  const origClick = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function () { capturedDownload = { href: this.href, download: this.download }; };

  try {
    globalThis.fetch = async (path, opts) => {
      const url = String(path);
      calls.push([opts?.method ?? "GET", url]);
      if (url.startsWith("/admin/threads/owner/chat")) {
        return Response.json({
          messages: [
            { id: "qq:1", role: "user", source: "qq", name: "成员", text: "你好", at: 1700000000000, status: "done", turnId: "turn:1", assets: [] },
            { id: "web-out:1", role: "assistant", source: "web", name: "助手", text: "收到 **结果**", at: 1700000001000, status: "done", turnId: "turn:1", assets: [{ scope: "web", id: "a".repeat(64), name: "report.txt", bytes: 12 }] },
          ],
          queued: 0, active: 0, limit: 40, revision: 1, delta: false, syncedAt: Date.now(),
        });
      }
      if (url.startsWith("/admin/threads/group%3Atest/chat")) {
        return Response.json({
          messages: [{ id: "qq:2", role: "user", source: "qq", name: "群友", text: "群内消息", at: 1700000002000, status: "done", turnId: null, assets: [] }],
          queued: 0, active: 0, limit: 40, revision: 1, delta: false, syncedAt: Date.now(),
        });
      }
      if (url.startsWith("/admin/threads/owner/progress")) {
        return Response.json([{ turnId: "turn:1", active: false, steps: [{ title: "检查状态", status: "done" }] }]);
      }
      if (url.startsWith("/admin/threads/group%3Atest/progress")) return Response.json([]);
      if (url === "/admin/threads/owner/subagents") {
        return Response.json([{ id: "11111111-1111-4111-8111-111111111111", task: "子任务", summary: "排查日志", status: "done", createdAt: Date.now() - 1000, lastActiveAt: Date.now() }]);
      }
      if (url === "/admin/threads/group%3Atest/subagents") return Response.json([]);
      if (url.startsWith("/admin/subagents/11111111-1111-4111-8111-111111111111/history")) {
        return Response.json({ entries: [{ id: 1, kind: "pi.user", reset: false, messages: [{ role: "user", text: "核查上下文" }, { role: "assistant", text: "已确认正常" }] }], status: "done", summary: "排查日志", syncedAt: Date.now() });
      }
      if (url === "/admin/threads/owner/trace?turn=turn%3A1") {
        return Response.json({
          thread: "owner", turnId: "turn:1", started: 1700000000000, last: 1700000001200, requests: 1, tools: 1, children: 0, failures: 1, running: 0,
          input: 100, output: 20, cached: 50, cacheInput: 100, cost: 0.003, truncated: false,
          observations: [
            { id: "req-1", kind: "model", actor: "thread", turn: "turn:1", inputId: "web:1", label: "faux/test", status: "done", started: 1700000000000, ended: 1700000000500, input: 100, output: 20, cached: 50, written: 0, reasoning: 0, cost: 0.003, firstEvent: 50, firstToken: 60, alarmWait: 0, callId: "", calls: ["c1"], parentCall: "", dispatch: "" },
            { id: "tool-err", kind: "tool", actor: "thread", turn: "turn:1", inputId: "web:1", label: "skill_bash", status: "error", started: 1700000000100, ended: 1700000000400, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c1", calls: [], parentCall: "", dispatch: "", error: "timeout" },
            { id: "tool-unk", kind: "tool", actor: "11111111-1111-4111-8111-111111111111", turn: "turn:sub:1", inputId: "task", label: "bash", status: "aborted", started: 1700000000200, ended: 1700000000350, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c2", calls: [], parentCall: "", dispatch: "", cancellation: { cancelScheduling: true, abortRequested: true, confirmation: "unknown", stage: "executing", status: "abort_requested_unknown", mayHaveSideEffects: true, message: "结果未知，仍可能有副作用" } },
          ],
        });
      }
      if (url === "/admin/subagents/11111111-1111-4111-8111-111111111111/cancel?thread=owner" && opts?.method === "POST") {
        return Response.json({
          id: "11111111-1111-4111-8111-111111111111",
          status: "cancelled",
          cancellation: { cancelScheduling: true, abortRequested: true, confirmation: "unknown", stage: "executing", status: "abort_requested_unknown", mayHaveSideEffects: true, message: "未收到执行端终止确认，仍可能有副作用" },
        });
      }
      if (url === "/admin/threads/group%3Atest/history") {
        return Response.json({ entries: [{ id: 10, kind: "pi.user", reset: false, messages: [{ role: "user", text: "第一页归档" }] }], next: "cur-2" });
      }
      if (url === "/admin/threads/group%3Atest/history?cursor=cur-2") {
        return Response.json({ entries: [{ id: 9, kind: "pi.user", reset: false, messages: [{ role: "user", text: "第二页归档" }] }], next: null });
      }
      if (url.startsWith("/media/assets/web/")) {
        return new Response("raw-bytes", { status: 200 });
      }
      throw new Error("unexpected " + url);
    };

    const { stage, state, sync, render } = setupStage(document, d7Bundle.renderChat, "chat");
    state.chat.threads = [
      { key: "owner", name: "主人会话", kind: "owner", queued: 0, done: 1, failed: 0, outbound: 0, memCount: 0, profileBytes: 0, runningSubagents: 0, lastSent: "—", subagents: [] },
      { key: "group:test", name: "测试群", kind: "group", queued: 0, done: 0, failed: 0, outbound: 0, memCount: 0, profileBytes: 0, runningSubagents: 0, lastSent: "—", subagents: [] },
    ];
    await sync.loadModuleData("chat");
    render();
    await settle();

    // IM badge, semantic hooks, step card, attachment download
    assert.match(stage.querySelector(".chat-src-badge.is-qq").textContent, /^IM$/);
    assert.ok(stage.querySelector('.chat-turn[data-turn="turn:1"]'));
    assert.ok(stage.querySelector('.chat-message.assistant[data-source="web"] .chat-body'));
    assert.match(stage.querySelector(".chat-step-summary").textContent, /1\/1 步骤/);
    await click(stage.querySelector('button[aria-label="下载 report.txt"]'));
    await settle();
    assert.deepEqual(capturedDownload, { href: "blob:test-asset", download: "report.txt" });

    // Trace drawer + issues filter + close (includes unconfirmed cancellation spans)
    await click(stage.querySelector('.chat-turn[data-turn="turn:1"] .chat-turn-link'));
    await settle();
    assert.equal(stage.querySelectorAll("#trace-tree .execution-node").length, 3);
    await click(stage.querySelector("#trace-issues"));
    assert.equal(stage.querySelectorAll("#trace-tree .execution-node").length, 2);
    await click(stage.querySelector('[data-trace-node="tool-unk"]'));
    assert.match(stage.querySelector(".trace-detail-pane").textContent, /mayHaveSideEffects/);
    await click(stage.querySelector("#trace-close"));
    assert.equal(stage.querySelector("#trace-tree"), null);

    // Subagent cancel surfaces server cancellation confirmation / side-effects toast
    await sync.cancelSubagent("11111111-1111-4111-8111-111111111111", "owner");
    assert.ok(calls.some(([m, u]) => m === "POST" && u === "/admin/subagents/11111111-1111-4111-8111-111111111111/cancel?thread=owner"));

    // Subagent inspection
    await click(stage.querySelector('[data-sub-pick="11111111-1111-4111-8111-111111111111"]'));
    await settle();
    assert.match(stage.textContent, /已确认正常/);
    await click(stage.querySelector("#chat-back-parent"));

    // Non-owner thread is read-only & supports archived history pagination
    await click(stage.querySelector('[data-thread-pick="group:test"]'));
    await settle();
    assert.equal(stage.querySelector("#chat-input").disabled, true);
    assert.equal(stage.querySelector("#chat-send").disabled, true);
    assert.match(stage.textContent, /群内消息/);

    await click(stage.querySelector("#chat-history-btn"));
    await settle();
    assert.match(stage.textContent, /第一页归档/);
    await click(stage.querySelector("#chat-history-older"));
    await settle();
    assert.match(stage.textContent, /第二页归档/);
  } finally {
    URL.createObjectURL = origCreateObjUrl;
    URL.revokeObjectURL = origRevokeObjUrl;
    window.HTMLAnchorElement.prototype.click = origClick;
  }
});

test("d7-sync WebSocket 实时推送刷新对话、非本机跳过 /__dev/sim 及 api.ts 会话与 401 处理", async t => {
  const wsEnv = installMockWs();
  const { document, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-live" });
  const prevLoc = globalThis.location;
  globalThis.history = { replaceState() {}, pushState() {} };

  let chatCalls = 0;
  const fetched = [];
  globalThis.fetch = async (path, opts) => {
    const url = String(path);
    fetched.push({ method: opts?.method ?? "GET", url, headers: opts?.headers ?? {} });
    if (url === "/admin/session" && (opts?.method ?? "GET") === "GET") {
      return Response.json({ ok: true, session: "bearer" });
    }
    if (url === "/admin/session" && opts?.method === "POST") {
      const body = JSON.parse(opts.body);
      return body.token === "good-token" ? Response.json({ ok: true, session: "s1" }) : new Response("unauthorized", { status: 401 });
    }
    if (url === "/admin/session" && opts?.method === "DELETE") return Response.json({ ok: true });
    if (url === "/admin/live/ticket") return Response.json({ ticket: "a".repeat(64), expiresAt: Date.now() + 30000 });
    if (url.startsWith("/admin/threads/owner/chat")) {
      chatCalls++;
      return Response.json({
        messages: chatCalls >= 2 ? [{ id: "qq:10", source: "qq", role: "user", name: "测试", text: "WS 新消息", assets: [], at: 500, status: null, turnId: null }] : [],
        active: 0, revision: chatCalls, delta: false,
      });
    }
    if (url.startsWith("/admin/threads/owner/progress")) return Response.json([]);
    if (url === "/admin/threads/owner/subagents") return Response.json([]);
    if (url === "/admin/overview") return Response.json({ commit: "a".repeat(40), bridge: { connected: true, selfId: null, ignored: 0 }, model: { provider: "faux", id: "test" }, threads: [{ key: "owner", kind: "owner", stats: {} }], sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 } });
    if (url === "/admin/health") return Response.json({ overall: "ready", sampledAt: 1, commit: "a".repeat(40), components: { worker: "ready", bridge: "unconfigured", model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready" }, alerts: null, requests: null, r2: null });
    if (url === "/admin/usage" || url.startsWith("/admin/usage?")) return Response.json({ summary: { inputTokens: 0, outputTokens: 0, requests: 0, failed: 0, running: 0, measured: 0, cacheRead: 0, cacheInputTokens: 0, cacheMeasured: 0, avgDuration: null }, series: [], models: [], choices: [], bucket: 3600000, retainedSince: null });
    if (url.startsWith("/admin/requests?")) return Response.json({ requests: [] });
    if (url === "/admin/settings") return Response.json({ revision: "r1", value: { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: [] }, defaults: { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: [] } });
    if (url === "/admin/model") return Response.json({ revision: "r1", current: { provider: "faux", id: "test" }, providers: [], codex: { status: "logged_out", loggedIn: false, needsReauth: false, hasCredential: false, accounts: [] } });
    if (url === "/admin/deliveries?limit=25") return Response.json({ deliveries: [] });
    if (url === "/admin/alerts?limit=30") return Response.json({ alerts: [] });
    if (url.startsWith("/admin/mind/memories")) return Response.json({ items: [], total: 0, page: 1, limit: 25 });
    if (url === "/admin/mind/overview") return Response.json({ self: { name: "Joule", persona: "", boundaries: "", style: "", updatedAt: 1 }, owner: { summary: "", preferences: "", updatedAt: 1 }, counts: { people: 0, memories: 0, commitmentsActive: 0, inboxUnread: 0, proposalsPending: 0, conversations: 1 } });
    if (url === "/admin/mind/people") return Response.json({ people: [] });
    if (url === "/admin/mind/commitments") return Response.json({ commitments: [] });
    if (url === "/admin/skills") return Response.json({ skills: [] });
    if (url === "/admin/skill-runtime") return Response.json({ skills: [] });
    if (url === "/admin/persona") return Response.json({ text: "", revision: "r1" });
    if (url === "/admin/event-sources") return Response.json({ sources: [], watch: { topic: false }, runs: [], github: { connections: { configured: false, slug: "demo", identities: [], installations: [] }, configured: false, revision: "r1", count: 0, capacity: 0, pendingCapacity: 0, value: { repositoryIds: [], selections: [], paused: false, settings: { intervalS: 60, mergeWindowS: 30, budgetPerHour: 10, filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] } } }, receipts: [] } });
    if (url === "/admin/mailboxes") return Response.json({ configured: false, domain: "", addresses: [] });
    if (url.startsWith("/admin/events?")) return Response.json({ events: [] });
    if (url === "/admin/schedules") return Response.json([]);
    if (url === "/admin/threads/owner/workspace/resources") return Response.json({ assignedSandboxId: "owner", capacity: 256, resources: [] });
    if (url === "/admin/threads/owner/workspace") return Response.json({ container: "stopped", scratch: { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null }, objects: { files: [], totalBytes: 0, truncated: false } });
    if (url === "/admin/mcp/servers") return Response.json({ servers: [] });
    if (url === "/admin/cua/devices") return Response.json({ revision: "r1", devices: [] });
    if (url === "/admin/cloudflare") return Response.json({ available: false, scopes: [] });
    if (url === "/admin/cloudflare/changes") return Response.json([]);
    if (url === "/admin/proposals" || url.startsWith("/admin/proposals?")) return Response.json({ proposals: [] });
    if (url === "/admin/mind/inbox") return Response.json({ items: [] });
    if (url.startsWith("/admin/logs?")) return Response.json({ logs: [] });
    if (url === "/admin/tool-policy") return Response.json({ revision: "r1", value: { owner: [], autonomous: [], external: [] }, defaults: { owner: [], autonomous: [], external: [] }, domains: [], categories: [], catalog: [] });
    if (url === "/admin/ops-settings") return Response.json({ revision: "r1", value: { sendLimits: { perChatMinute: 6, perChatHour: 60, chatBreakerMinutes: 10, globalMinute: 30, globalBreakerMinutes: 5 }, alertOwner: true, alertThrottleMinutes: 10, ownerAlertThrottleMinutes: 10, defaults: { rawDays: 7, rawHardMaxDays: 30, summaryDays: 30, eventsDays: 7, consolidate: true }, threads: {} } });
    if (url === "/admin/secret-check") return new Response("unauthorized", { status: 401 });
    throw new Error("unexpected " + url);
  };

  t.after(() => {
    globalThis.location = prevLoc;
    wsEnv.restore();
  });

  // 1. 非 localhost 域名不请求 /__dev/sim
  globalThis.location = { hostname: "staging.example.test", protocol: "https:", host: "staging.example.test", origin: "https://staging.example.test", pathname: "/admin/", search: "", hash: "", href: "https://staging.example.test/admin/", assign() {} };
  const { stage, state, sync } = setupStage(document, d7Bundle.renderChat, "chat");
  t.after(() => sync.performLogout());
  await sync.bootSession();
  assert.equal(fetched.some(f => f.url === "/__dev/sim"), false);
  assert.equal(state.commit, "a".repeat(40));

  // 2. WebSocket live 连接与 invalidate 触发 chat 重载
  assert.equal(wsEnv.instances.length, 1);
  wsEnv.instances[0].open();
  assert.equal(state.liveConnected, true);

  const beforeChat = chatCalls;
  wsEnv.instances[0].emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() }) });
  await new Promise(r => setTimeout(r, 120));
  await settle();
  assert.equal(chatCalls, beforeChat + 1);
  assert.match(stage.textContent, /WS 新消息/);

  // 3. api.ts CSRF header 与 401 退回登录
  let loginPrompted = "";
  d7Bundle.runtimeHooks.showLogin = msg => { loginPrompted = msg; };
  await assert.rejects(() => d7Bundle.apiMod.api("GET", "/admin/secret-check"), /api 401/);
  assert.match(loginPrompted, /口令无效/);
  const secretCall = fetched.find(f => f.url === "/admin/secret-check");
  assert.equal(secretCall.headers["X-Joule-Admin"], "1");
});

test("d7-sync WS 断线回退轮询、可见周期健康检查与隐藏暂停", async t => {
  const wsEnv = installMockWs();
  const { window, document } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-live" });
  const prevLoc = globalThis.location;
  let healthCount = 0;
  let overviewCount = 0;
  let liveTicketOk = false;

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => {
    t.mock.timers.reset();
    globalThis.location = prevLoc;
    wsEnv.restore();
  });

  globalThis.fetch = async (path) => {
    const url = String(path);
    if (url === "/admin/live/ticket") {
      return liveTicketOk ? Response.json({ ticket: "b".repeat(64), expiresAt: Date.now() + 30000 }) : new Response("down", { status: 503 });
    }
    if (url === "/admin/health") {
      healthCount++;
      return Response.json({ overall: "ready", sampledAt: 1, commit: "a".repeat(40), components: { worker: "ready", bridge: "unconfigured", model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready" }, alerts: null, requests: null, r2: null });
    }
    if (url === "/admin/overview") {
      overviewCount++;
      return Response.json({ commit: "a".repeat(40), bridge: { connected: true, selfId: null, ignored: 0 }, model: { provider: "faux", id: "test" }, threads: [{ key: "owner", kind: "owner", stats: {} }], sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 } });
    }
    throw new Error("unexpected " + url);
  };

  globalThis.location = { hostname: "staging.example.test", protocol: "https:", host: "staging.example.test", origin: "https://staging.example.test", pathname: "/admin/", search: "", hash: "", href: "https://staging.example.test/admin/", assign() {} };
  const state = d7Bundle.createInitialState();
  state.authenticated = true;
  const sync = d7Bundle.createD7Sync(state, {
    getOpenModule: () => null,
    renderOpenModule: () => {},
    syncAuthUI: () => {},
    syncHudAndTopology: () => {},
    showToast: () => {},
    pulseEdge: () => {},
    popEventChip: () => {},
    setLiveState: () => {},
    setEnvSimAvailable: () => {},
    flashCore: () => {},
  });
  t.after(() => sync.disconnectLive());

  const flush = async () => {
    for (let i = 0; i < 15; i++) await Promise.resolve();
  };

  // 触发 reconnectLive：ticket 返回 503，启动回退轮询与 60s 健康定时器
  sync.reconnectLive();
  await flush();
  assert.equal(state.liveConnected, false);

  const ovBefore = overviewCount;
  const hlBefore = healthCount;
  t.mock.timers.tick(2600);
  await flush();
  assert.ok(overviewCount > ovBefore);
  assert.ok(healthCount > hlBefore);

  // 页面隐藏后停止回退轮询与健康定时器
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  document.dispatchEvent(new window.Event("visibilitychange"));
  await flush();
  const ovHidden = overviewCount;
  const hlHidden = healthCount;
  t.mock.timers.tick(65_000);
  await flush();
  assert.equal(overviewCount, ovHidden);
  assert.equal(healthCount, hlHidden);

  // 恢复可见立即检查健康并恢复 WS；WS 连接成功后停止回退轮询
  liveTicketOk = true;
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  document.dispatchEvent(new window.Event("visibilitychange"));
  await flush();
  assert.ok(healthCount > hlHidden);
  assert.ok(wsEnv.instances.length >= 1);
  wsEnv.instances.at(-1).open();
  assert.equal(state.liveConnected, true);
  const ovConnected = overviewCount;
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(overviewCount, ovConnected);
});

test("chat 顶部状态栏区分显示 压缩中 / 切换模型压缩中 / 回复中，并在发起压缩时更新按钮与提示", async () => {
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const toasts = [];
  let chatResponse = { messages: [], queued: 0, active: 0, compacting: false, switchCompacting: false, limit: 40, revision: 1, delta: false, syncedAt: 1 };
  globalThis.fetch = async (path, opts) => {
    const url = String(path);
    if (url.startsWith("/admin/threads/owner/chat")) return Response.json(chatResponse);
    if (url === "/admin/threads/owner/subagents") return Response.json([]);
    if (url === "/admin/threads/owner/compact" && opts?.method === "POST") {
      chatResponse = { ...chatResponse, compacting: true, revision: 2 };
      return Response.json({ status: "started", taskId: 7 });
    }
    throw new Error("unexpected " + url);
  };

  const { stage, state, sync, render } = setupStage(document, d7Bundle.renderChat, "chat");
  const origToast = sync;
  void origToast;
  const stageCtx = d7Bundle.createD7Sync(state, {
    renderOpenModule: (id) => { if (!id || id === "chat") d7Bundle.renderChat(stage, state, { ...mockCtx(state, stage, toasts), sync: stageCtx }); },
    syncAuthUI: () => {},
    syncHudAndTopology: () => {},
    showToast: (msg) => { toasts.push(msg); },
    pulseEdge: () => {},
    popEventChip: () => {},
    setLiveState: () => {},
    setEnvSimAvailable: () => {},
    flashCore: () => {},
  });
  function mockCtx(st, stg, toastArr) {
    return {
      replies: {}, sync: stageCtx, refresh: () => d7Bundle.renderChat(stg, st, mockCtx(st, stg, toastArr)),
      rehydrate: () => {}, refreshIfActive: () => {}, isModuleActive: () => true, setSubtab: () => {}, navigate: () => {},
      sendOwnerMessage: () => {}, setQQHealth: () => {}, syncHub: () => {}, pulseCore: () => {}, burst: () => {},
      toast: (msg) => { toastArr.push(msg); }, springNum: () => {},
    };
  }
  state.liveConnected = true;

  // 1. 点击压缩按钮 -> POST 返回 202 后进入「压缩中」，按钮禁用并弹出「已发起上下文压缩」
  d7Bundle.renderChat(stage, state, mockCtx(state, stage, toasts));
  await click(stage.querySelector("#chat-compact"));
  await settle();
  assert.ok(toasts.includes("已发起上下文压缩"));
  assert.match(stage.querySelector("#chat-status-pill").textContent, /压缩中/);
  assert.equal(stage.querySelector("#chat-compact").disabled, true);
  assert.match(stage.querySelector(".m-title-row .p-pip")?.className ?? "", /amber/);

  // 2. 切模型阻塞期间即便 active > 0，优先展示「切换模型压缩中」
  chatResponse = { ...chatResponse, active: 1, compacting: true, switchCompacting: true, revision: 3 };
  await stageCtx.loadChatThread("owner");
  await settle();
  assert.match(stage.querySelector("#chat-status-pill").textContent, /切换模型压缩中/);
  assert.equal(stage.querySelector("#chat-compact").disabled, true);
  assert.match(stage.querySelector("#chat-compact").textContent, /切模型压缩中/);

  // 3. 切模型压缩结束、队列消息进入推理 -> 回落展示「回复中」
  chatResponse = { ...chatResponse, active: 1, compacting: false, switchCompacting: false, revision: 4 };
  await stageCtx.loadChatThread("owner");
  await settle();
  assert.match(stage.querySelector("#chat-status-pill").textContent, /回复中/);
  assert.equal(stage.querySelector("#chat-compact").disabled, false);
  assert.match(stage.querySelector(".m-title-row .p-pip")?.className ?? "", /amber/);
});

test("chat 模块初始贴底、切换线程贴底与上翻后轮询/WS 刷新保持当前位置", async t => {
  const wsEnv = installMockWs();
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-scroll" });
  const prevLoc = globalThis.location;
  globalThis.history = { replaceState() {}, pushState() {} };
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

  const ownerMsgs = Array.from({ length: 12 }, (_, i) => ({
    id: `m-${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    source: i % 2 === 0 ? "qq" : "web",
    name: i % 2 === 0 ? "成员" : "Joule",
    text: `消息 ${i}`,
    at: 1700000000000 + i * 1000,
    status: "done",
    turnId: `turn:${Math.floor(i / 2)}`,
    assets: [],
  }));
  const groupMsgs = Array.from({ length: 10 }, (_, i) => ({
    id: `g-${i}`,
    role: "user",
    source: "qq",
    name: "群友",
    text: `群消息 ${i}`,
    at: 1700000100000 + i * 1000,
    status: "done",
    turnId: null,
    assets: [],
  }));

  const installStreamLayout = (stream) => {
    if (!stream || stream._layoutHooked) return;
    stream._layoutHooked = true;
    let rawTop = Number(stream.scrollTop) || 0;
    Object.defineProperty(stream, "clientHeight", { configurable: true, get: () => 600 });
    Object.defineProperty(stream, "scrollHeight", {
      configurable: true,
      get: () => {
        const count = stream.querySelectorAll(".chat-msg").length;
        return count > 0 ? Math.max(600, count * 220) : 600;
      },
    });
    Object.defineProperty(stream, "scrollTop", {
      configurable: true,
      get: () => Math.max(0, Math.min(rawTop, Math.max(0, stream.scrollHeight - stream.clientHeight))),
      set: (v) => {
        const max = Math.max(0, stream.scrollHeight - stream.clientHeight);
        rawTop = Math.max(0, Math.min(Number(v) || 0, max));
      },
    });
  };

  let sentCount = 0;
  let ticketOk = true;
  globalThis.fetch = async (path, opts) => {
    const url = String(path);
    if (url === "/admin/live/ticket") {
      return ticketOk ? Response.json({ ticket: "c".repeat(64), expiresAt: Date.now() + 30000 }) : new Response("down", { status: 503 });
    }
    if (url === "/admin/health") return Response.json({ overall: "ready", sampledAt: 1, commit: "a".repeat(40), components: { worker: "ready", bridge: "unconfigured", model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready" }, alerts: null, requests: null, r2: null });
    if (url === "/admin/overview") return Response.json({ commit: "a".repeat(40), bridge: { connected: true, selfId: null, ignored: 0 }, model: { provider: "faux", id: "test" }, threads: [{ key: "owner", kind: "owner", stats: {} }, { key: "group:test", kind: "group", stats: {} }], sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 } });
    if (url.startsWith("/admin/threads/owner/chat") && (opts?.method ?? "GET") === "GET") {
      return Response.json({ messages: ownerMsgs, active: 0, revision: ownerMsgs.length, delta: false });
    }
    if (url === "/admin/threads/owner/chat" && opts?.method === "POST") {
      sentCount++;
      ownerMsgs.push({ id: `sent-${sentCount}`, role: "user", source: "web", name: "我", text: "新发送", at: Date.now(), status: "done", turnId: null, assets: [] });
      return Response.json({ ok: true });
    }
    if (url.startsWith("/admin/threads/group%3Atest/chat")) {
      return Response.json({ messages: groupMsgs, active: 0, revision: groupMsgs.length, delta: false });
    }
    if (url.startsWith("/admin/threads/") && url.includes("/progress")) return Response.json([]);
    if (url.endsWith("/subagents")) return Response.json([]);
    if (url.startsWith("/admin/usage")) return Response.json({ summary: { inputTokens: 0, outputTokens: 0, requests: 0, failed: 0, running: 0, measured: 0, cacheRead: 0, cacheInputTokens: 0, cacheMeasured: 0, avgDuration: null }, series: [], models: [], choices: [], bucket: 3600000, retainedSince: null });
    if (url.startsWith("/admin/requests?")) return Response.json({ requests: [] });
    throw new Error("unexpected " + url);
  };

  t.after(() => {
    t.mock.timers.reset();
    globalThis.location = prevLoc;
    wsEnv.restore();
  });
  globalThis.location = { hostname: "staging.example.test", protocol: "https:", host: "staging.example.test", origin: "https://staging.example.test", pathname: "/admin/", search: "", hash: "", href: "https://staging.example.test/admin/", assign() {} };

  const { stage, state, sync, ctx } = setupStage(document, d7Bundle.renderChat, "chat");
  state.authenticated = true;
  t.after(() => sync.disconnectLive());
  const baseRender = ctx.refresh;
  const renderWithLayout = () => {
    baseRender();
    installStreamLayout(stage.querySelector("#chat-stream-box"));
  };
  ctx.refresh = renderWithLayout;
  state.chat.threads = [
    { key: "owner", name: "主人会话", kind: "owner", queued: 0, done: 1, failed: 0, outbound: 0, memCount: 0, profileBytes: 0, runningSubagents: 0, lastSent: "—", subagents: [] },
    { key: "group:test", name: "测试群", kind: "group", queued: 0, done: 0, failed: 0, outbound: 0, memCount: 0, profileBytes: 0, runningSubagents: 0, lastSent: "—", subagents: [] },
  ];

  // 1. 首次渲染（先空态再载入消息）应稳定停在底部
  renderWithLayout();
  await sync.loadModuleData("chat");
  renderWithLayout();
  let stream = stage.querySelector("#chat-stream-box");
  assert.equal(stream.scrollTop + stream.clientHeight, stream.scrollHeight);
  assert.ok(stream.scrollTop > 0);

  // 2. 用户主动上翻后，WS 推送与断线回退轮询到达新消息均不得拉回底部
  stream.scrollTop = 200;
  stream.dispatchEvent(new window.Event("scroll"));
  assert.equal(state.chat._followBottom, false);

  ownerMsgs.push({ id: "m-new-1", role: "assistant", source: "web", name: "Joule", text: "推送消息", at: 1700000050000, status: "done", turnId: "turn:new", assets: [] });
  sync.reconnectLive();
  await settle();
  wsEnv.instances.at(-1).open();
  wsEnv.instances.at(-1).emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() }) });
  t.mock.timers.tick(100);
  await settle();
  stream = stage.querySelector("#chat-stream-box");
  assert.match(stage.textContent, /推送消息/);
  assert.equal(stream.scrollTop, 200);
  assert.equal(state.chat._scrollToBottom ?? false, false);

  // 断线触发真实回退轮询，新消息渲染后仍保持用户当前滚动偏移
  ticketOk = false;
  ownerMsgs.push({ id: "m-new-2", role: "assistant", source: "web", name: "Joule", text: "轮询消息", at: 1700000060000, status: "done", turnId: "turn:poll", assets: [] });
  wsEnv.instances.at(-1).close();
  await settle();
  t.mock.timers.tick(2600);
  await settle();
  assert.match(stage.textContent, /轮询消息/);
  assert.equal(stage.querySelector("#chat-stream-box").scrollTop, 200);

  // 3. 切换线程（首次无缓存先渲染空态，再异步加载消息）应贴底
  await click(stage.querySelector('[data-thread-pick="group:test"]'));
  await settle();
  stream = stage.querySelector("#chat-stream-box");
  assert.equal(stream.scrollTop + stream.clientHeight, stream.scrollHeight);
  assert.ok(stream.scrollTop > 0);

  // 4. 切回 owner 后在上翻状态下发送消息应贴底
  await click(stage.querySelector('[data-thread-pick="owner"]'));
  await settle();
  stream = stage.querySelector("#chat-stream-box");
  assert.equal(stream.scrollTop + stream.clientHeight, stream.scrollHeight);
  stream.scrollTop = 180;
  stream.dispatchEvent(new window.Event("scroll"));
  const input = stage.querySelector("#chat-input");
  input.value = "继续";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  stage.querySelector("#chat-send-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  t.mock.timers.tick(700);
  await settle();
  stream = stage.querySelector("#chat-stream-box");
  assert.match(stage.textContent, /新发送/);
  assert.equal(stream.scrollTop + stream.clientHeight, stream.scrollHeight);
});
