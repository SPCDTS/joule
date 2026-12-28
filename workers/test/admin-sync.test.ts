import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_CSRF_HEADER, api, writeToken } from "../browser/api";
import { createInitialState, type ChatMessageItem, type D7State, type McpServerView } from "../browser/d7-state";
import { createD7Sync } from "../browser/d7-sync";
import { renderMcp } from "../browser/modules/mcp";
import type { ModCtx } from "../browser/modules/shared";
import {
  formatChatProse,
  parseChatCard,
  parseExternalEventBatch,
  parseGitHubRef,
  summarizeArchiveEntry,
} from "../browser/modules/chat-cards";
import {
  extractCodemodeCall,
  formatStyledProse,
  highlightJson,
  parseSystemPromptSections,
  parseTurnContextMessage,
  renderDeclaredToolsView,
  renderSystemPromptView,
} from "../browser/modules/trace-format";
import { runtimeHooks } from "../browser/state";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  readonly sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(url: string) { this.url = url; MockWebSocket.instances.push(this); }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set<(ev: unknown) => void>();
    set.add(fn);
    this.listeners.set(type, set);
  }
  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
    for (const fn of this.listeners.get("open") ?? []) fn({});
  }
  emitMessage(data: string): void {
    const ev = { data };
    this.onmessage?.(ev);
    for (const fn of this.listeners.get("message") ?? []) fn(ev);
  }
  send(data: string): void { this.sent.push(data); if (data === "ping") this.emitMessage("pong"); }
  close(): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    const ev = { code: 1000 };
    this.onclose?.(ev);
    for (const fn of this.listeners.get("close") ?? []) fn(ev);
  }
}

interface FakeDoc extends EventTarget {
  visibilityState: "visible" | "hidden";
  body: { dataset: Record<string, string> };
}

const createFakeDoc = (): FakeDoc => {
  const props: { visibilityState: "visible" | "hidden"; body: { dataset: Record<string, string> } } = { visibilityState: "visible", body: { dataset: {} } };
  return Object.assign(new EventTarget(), props);
};

const createMemoryStorage = (initial?: string): Storage => {
  const map = new Map<string, string>(initial ? [["joule-admin-token", initial]] : []);
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: k => map.get(k) ?? null,
    key: i => [...map.keys()][i] ?? null,
    removeItem: k => { map.delete(k); },
    setItem: (k, v) => { map.set(k, String(v)); },
  };
};

const flushAsync = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>(resolve => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
      ch.port2.postMessage(null);
    });
  }
};

const readyComponents = { worker: "ready", bridge: "ready", model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready" };
const healthJson = (commit: string) => Response.json({ overall: "ready", sampledAt: 1, commit, components: readyComponents, alerts: null, requests: null, r2: null });
const overviewJson = (commit: string, selfId: string | null = "new") => Response.json({
  commit, bridge: { connected: true, selfId, ignored: 0 }, model: { provider: "faux", id: "test" },
  threads: [{ key: "owner", kind: "owner", stats: {} }], sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 },
});

function setupHarness(
  openModule: string | null,
  respond: (key: string, init: RequestInit | undefined, path: string) => Response | Promise<Response> | undefined,
) {
  const state: D7State = createInitialState();
  let currentMod = openModule;
  let hudCommit = "dev";
  const toasts: Array<{ msg: string; isErr: boolean }> = [];
  const calls: Array<{ key: string; url: string; csrf: string | null; signal?: AbortSignal | null }> = [];
  const renders: string[] = [];
  const sync = createD7Sync(state, {
    getOpenModule: () => currentMod,
    renderOpenModule: (forceId) => { renders.push(forceId ?? currentMod ?? ""); },
    syncAuthUI: () => {},
    syncHudAndTopology: () => { hudCommit = state.commit; },
    showToast: (msg, isError) => { toasts.push({ msg, isErr: Boolean(isError) }); },
    pulseEdge: () => {},
    popEventChip: () => {},
    setLiveState: () => {},
    setEnvSimAvailable: () => {},
    flashCore: () => {},
  });
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    const key = `${init?.method ?? "GET"} ${path}`;
    calls.push({ key, url: path, csrf: new Headers(init?.headers).get(ADMIN_CSRF_HEADER), signal: init?.signal });
    const custom = respond(key, init, path);
    if (custom) return custom;
    if (key === "POST /admin/session" || key === "GET /admin/session") return Response.json({ ok: true, session: "same-id" });
    if (key === "DELETE /admin/session") return Response.json({ ok: true });
    if (key === "POST /admin/live/ticket") return Response.json({ ticket: "a".repeat(64), expiresAt: Date.now() + 30_000 });
    if (path.endsWith("/subagents") || path.includes("/progress")) return Response.json([]);
    throw new Error("unexpected " + key);
  };
  return { state, sync, toasts, calls, renders, getHudCommit: () => hudCommit, setOpenModule: (m: string | null) => { currentMod = m; } };
}

describe("admin d7-sync and api session state machine", () => {
  const orig = { fetch: globalThis.fetch, ws: globalThis.WebSocket, doc: globalThis.document, loc: globalThis.location, hist: globalThis.history, storage: globalThis.sessionStorage };
  let fakeDoc: FakeDoc;

  beforeEach(() => {
    MockWebSocket.instances = [];
    fakeDoc = createFakeDoc();
    Object.defineProperty(globalThis, "WebSocket", { value: MockWebSocket, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: createMemoryStorage("synthetic-admin-live"), configurable: true, writable: true });
    Object.defineProperty(globalThis, "history", { value: { replaceState() {}, pushState() {} }, configurable: true, writable: true });
    Object.defineProperty(globalThis, "location", {
      value: { hostname: "staging.example.test", protocol: "https:", host: "staging.example.test", origin: "https://staging.example.test", pathname: "/admin/", search: "", hash: "", href: "https://staging.example.test/admin/", assign() {} },
      configurable: true, writable: true,
    });
    runtimeHooks.showLogin = undefined;
    writeToken("synthetic-admin-live");
  });

  afterEach(() => {
    vi.useRealTimers();
    writeToken(null);
    runtimeHooks.showLogin = undefined;
    globalThis.fetch = orig.fetch;
    Object.defineProperty(globalThis, "WebSocket", { value: orig.ws, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: orig.doc, configurable: true, writable: true });
    Object.defineProperty(globalThis, "location", { value: orig.loc, configurable: true, writable: true });
    Object.defineProperty(globalThis, "history", { value: orig.hist, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: orig.storage, configurable: true, writable: true });
  });

  it("登录立即写入完整 SHA，首屏只请求核心接口，打开记忆模块才按需读取记忆数据", async () => {
    const sha = "1234567890abcdef1234567890abcdef12345678";
    const probe = Promise.withResolvers<Response>(), health = Promise.withResolvers<Response>(), overview = Promise.withResolvers<Response>();
    const { sync, state, calls, getHudCommit, setOpenModule } = setupHarness(null, key => {
      if (key === "POST /admin/session") return Response.json({ ok: true, session: "same-id", commit: sha });
      if (key === "GET /admin/session") return probe.promise;
      if (key === "GET /admin/health") return health.promise;
      if (key === "GET /admin/overview") return overview.promise;
      if (key === "GET /admin/skills") return new Response("down", { status: 503 });
      if (key.startsWith("GET /admin/mind/memories")) return Response.json({ items: [], page: 1, total: 0, limit: 10 });
      if (key === "GET /admin/mind/overview") return Response.json({ self: {}, owner: {}, counts: {} });
      if (key === "GET /admin/mind/people") return Response.json({ people: [{ id: "p1", displayName: "木木", relationship: "同事", notes: "", identities: [] }] });
      if (key === "GET /admin/skill-runtime") return Response.json({ skills: [] });
    });
    try {
      const login = sync.submitLogin("good-token");
      await flushAsync();
      expect(getHudCommit()).toBe(sha);
      expect(state.authenticated).toBe(true);
      probe.resolve(Response.json({ ok: true, session: "same-id" }));
      expect(await login).toBe(true);
      expect(calls.map(c => c.key).sort()).toEqual(["GET /admin/health", "GET /admin/overview", "GET /admin/session", "POST /admin/live/ticket", "POST /admin/session"]);
      setOpenModule("memory");
      state.memory.subtab = "mind";
      await sync.loadModuleData("memory");
      expect(state.memory.people.map(p => p.name)).toContain("木木");
      health.resolve(healthJson("dev"));
      overview.resolve(overviewJson("b".repeat(40)));
      await flushAsync();
      expect(getHudCommit()).toBe(sha);
      expect(state.qq.selfId).toBe("new");
    } finally {
      await sync.performLogout();
    }
  });

  it("Cookie 探测返回 401 时，首屏并发请求自动回退携带 Bearer 重试", async () => {
    const probe = Promise.withResolvers<Response>(), sha = "e".repeat(40);
    const { sync, state, calls } = setupHarness(null, (key, init) => {
      if (key === "POST /admin/session") return Response.json({ ok: true, session: "s1", commit: sha });
      if (key === "GET /admin/session") return probe.promise;
      if (key === "POST /admin/live/ticket" || key.startsWith("DELETE")) return;
      if (new Headers(init?.headers).get("Authorization") !== "Bearer good-token") return new Response(null, { status: 401 });
      if (key === "GET /admin/health") return healthJson(sha);
      if (key === "GET /admin/overview") return overviewJson(sha);
    });
    try {
      await sync.submitLogin("good-token");
      await flushAsync();
      probe.resolve(new Response(null, { status: 401 }));
      await flushAsync();
      expect(state.authenticated).toBe(true);
      expect(state.qq.selfId).toBe("new");
      expect(calls.filter(c => c.key === "GET /admin/health")).toHaveLength(2);
    } finally {
      await sync.performLogout();
    }
  });

  it("会话、健康或总览任一先返回完整 SHA 即锁定显示，对话加载不等待慢请求", async () => {
    const firstOrder: Array<"session" | "health" | "overview" | "probe" | "slow-probe"> = ["session", "health", "overview", "probe", "slow-probe"];
    for (const first of firstOrder) {
      writeToken("synthetic-admin-live");
      const sha = "b".repeat(40), isLogin = first.endsWith("probe");
      const probe = Promise.withResolvers<Response>(), health = Promise.withResolvers<Response>(), overview = Promise.withResolvers<Response>();
      const { sync, state, getHudCommit } = setupHarness("chat", key => {
        if (isLogin && key === "GET /admin/session") return probe.promise;
        if (key === "GET /admin/session") return Response.json({ ok: true, session: "bearer", commit: first === "session" ? sha : undefined });
        if (key === "GET /admin/health") return health.promise;
        if (key === "GET /admin/overview") return overview.promise;
        if (key.startsWith("GET /admin/threads/owner/chat")) return Response.json({ active: 0, delta: false, messages: [{ id: "1", source: "web", role: "user", text: "当前会话", at: 1, assets: [] }] });
      });
      try {
        if (isLogin) await sync.submitLogin("good-token"); else await sync.bootSession();
        if (first === "probe") probe.resolve(Response.json({ ok: true, session: "same-id", commit: sha }));
        if (first === "health" || first === "slow-probe") health.resolve(healthJson(sha));
        if (first === "overview") overview.resolve(overviewJson(sha));
        await flushAsync();
        expect(state.authenticated).toBe(true);
        expect(getHudCommit()).toBe(sha);
        expect(state.chat.messagesByThread.owner?.some(m => m.text?.includes("当前会话"))).toBe(true);
        probe.resolve(Response.json({ ok: true, session: "same-id", commit: "a".repeat(40) }));
        health.resolve(new Response(null, { status: 503 }));
        overview.resolve(new Response(null, { status: 503 }));
        await flushAsync();
        expect(getHudCommit()).toBe(sha);
      } finally {
        await sync.performLogout();
      }
    }
  });

  it("登出中止在途请求并清空草稿，重新登录后忽略旧会话慢响应与 401，当前会话 401 则清理状态", async () => {
    const health = Promise.withResolvers<Response>(), overview = Promise.withResolvers<Response>(), chat = Promise.withResolvers<Response>(), streamBody = Promise.withResolvers<string>();
    let oldSession = true;
    const sha = "c".repeat(40);
    const { sync, state, calls, getHudCommit } = setupHarness("chat", key => {
      if (key === "GET /admin/health") return oldSession ? health.promise : healthJson(sha);
      if (key === "GET /admin/overview") return oldSession ? overview.promise : overviewJson(sha);
      if (key.startsWith("GET /admin/threads/owner/chat")) return oldSession ? chat.promise : Response.json({ active: 0, delta: false, messages: [] });
      if (key === "GET /admin/expired") return new Response(null, { status: 401 });
      if (key === "GET /admin/schedules") return new Response(new ReadableStream({ async start(c) { c.enqueue(new TextEncoder().encode(await streamBody.promise)); c.close(); } }));
    });
    try {
      await sync.submitLogin("good-token");
      await flushAsync();
      const firstWave = calls.slice();
      state.chat.drafts.owner = "私有草稿";
      await sync.performLogout();
      expect(firstWave.every(c => c.signal?.aborted)).toBe(true);
      expect(state.chat.drafts.owner).toBe("");
      expect(getHudCommit()).toBe("dev");

      oldSession = false;
      await sync.submitLogin("good-token");
      await flushAsync();
      expect(getHudCommit()).toBe(sha);
      const revision = state.chat.revision;
      health.resolve(new Response(null, { status: 401 }));
      overview.resolve(overviewJson("d".repeat(40), "old"));
      chat.resolve(Response.json({ active: 1, delta: false, messages: [] }));
      await flushAsync();
      expect(state.authenticated).toBe(true);
      expect(state.qq.selfId).toBe("new");
      expect(state.chat.revision).toBe(revision);
      expect(getHudCommit()).toBe(sha);

      let loginPrompted = "";
      const origShowLogin = runtimeHooks.showLogin;
      runtimeHooks.showLogin = msg => { loginPrompted = msg; origShowLogin?.(msg); };
      const schedulesPromise = sync.loadSchedules();
      await flushAsync();
      await expect(api("GET", "/admin/expired")).rejects.toThrow(/api 401/);
      expect(loginPrompted).toMatch(/口令无效/);
      streamBody.resolve(JSON.stringify([{ id: "old", name: "旧任务", runs: [], rule: { kind: "at", at: 1 } }]));
      await schedulesPromise;
      expect(state.cron.schedules).toEqual([]);
      expect(state.authenticated).toBe(false);
      expect(state.qq.selfId).toBeNull();
      expect(getHudCommit()).toBe("dev");
    } finally {
      await sync.performLogout();
    }
  });

  it("非本机域名跳过 /__dev/sim，WebSocket invalidate 刷新会话，且取消子任务提示未知副作用告警", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let chatCalls = 0;
    const { sync, state, calls, toasts } = setupHarness("chat", key => {
      if (key === "GET /admin/overview") return overviewJson("a".repeat(40), null);
      if (key === "GET /admin/health") return healthJson("a".repeat(40));
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        chatCalls++;
        return Response.json({ messages: chatCalls >= 2 ? [{ id: "qq:10", source: "qq", role: "user", name: "测试", text: "WS 新消息", assets: [], at: 500, status: null, turnId: null }] : [], active: 0, revision: chatCalls, delta: false });
      }
      if (key === "POST /admin/subagents/11111111-1111-4111-8111-111111111111/cancel?thread=owner") {
        return Response.json({ id: "11111111-1111-4111-8111-111111111111", status: "cancelled", cancellation: { cancelScheduling: true, abortRequested: true, confirmation: "unknown", stage: "executing", status: "abort_requested_unknown", mayHaveSideEffects: true, message: "未收到执行端终止确认，仍可能有副作用" } });
      }
    });
    try {
      await sync.bootSession();
      await flushAsync();
      expect(calls.some(c => c.url === "/__dev/sim")).toBe(false);
      expect(calls.every(c => c.csrf === "1")).toBe(true);
      MockWebSocket.instances[0]!.open();
      expect(state.liveConnected).toBe(true);
      const beforeChat = chatCalls;
      MockWebSocket.instances[0]!.emitMessage(JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() }));
      await vi.advanceTimersByTimeAsync(150);
      await flushAsync();
      expect(chatCalls).toBe(beforeChat + 1);
      expect(state.chat.messagesByThread.owner?.some(m => m.text === "WS 新消息")).toBe(true);
      await sync.cancelSubagent("11111111-1111-4111-8111-111111111111", "owner");
      expect(toasts.some(t => t.isErr && t.msg.includes("未收到执行端终止确认"))).toBe(true);
    } finally {
      await sync.performLogout();
    }
  });

  it("WS 票据失败时启动回退轮询，页面隐藏时暂停定时器，恢复可见后立即重连并停止轮询", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let healthCount = 0, overviewCount = 0, liveTicketOk = false;
    const { sync, state } = setupHarness(null, key => {
      if (key === "POST /admin/live/ticket") return liveTicketOk ? Response.json({ ticket: "b".repeat(64), expiresAt: Date.now() + 30_000 }) : new Response("down", { status: 503 });
      if (key === "GET /admin/health") { healthCount++; return healthJson("a".repeat(40)); }
      if (key === "GET /admin/overview") { overviewCount++; return overviewJson("a".repeat(40), null); }
    });
    state.authenticated = true;
    try {
      sync.reconnectLive();
      await flushAsync();
      expect(state.liveConnected).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      await flushAsync();
      expect(overviewCount).toBeGreaterThan(0);
      expect(healthCount).toBeGreaterThan(0);

      fakeDoc.visibilityState = "hidden";
      fakeDoc.dispatchEvent(new Event("visibilitychange"));
      await flushAsync();
      const ovHidden = overviewCount, hlHidden = healthCount;
      await vi.advanceTimersByTimeAsync(65_000);
      await flushAsync();
      expect(overviewCount).toBe(ovHidden);
      expect(healthCount).toBe(hlHidden);

      liveTicketOk = true;
      fakeDoc.visibilityState = "visible";
      fakeDoc.dispatchEvent(new Event("visibilitychange"));
      await flushAsync();
      expect(healthCount).toBeGreaterThan(hlHidden);
      MockWebSocket.instances.at(-1)!.open();
      expect(state.liveConnected).toBe(true);
      const ovConnected = overviewCount;
      await vi.advanceTimersByTimeAsync(10_000);
      await flushAsync();
      expect(overviewCount).toBe(ovConnected);
    } finally {
      sync.disconnectLive();
    }
  });

  it("总览直接填充五域与可见性精确计数，记忆筛选仅请求单接口，支持联系人合并解绑", async () => {
    let mergeBody: Record<string, unknown> | null = null;
    let unlinkBody: Record<string, unknown> | null = null;
    const mindOverviewPayload = {
      self: { persona: "独立个人助手" },
      owner: { summary: "工程师画像", preferences: "结论先行" },
      counts: { people: 2, memories: 245, inboxUnread: 1, proposalsPending: 2, conversations: 3 },
      byDomain: { self: 5, owner: 85, person: 20, world: 30, project: 105 },
      byVisibility: { owner_private: 215, shared_with_person: 25, public_self: 5 },
    };
    const { sync, state, calls } = setupHarness("memory", (key, init, path) => {
      if (key === "GET /admin/health") return healthJson("a".repeat(40));
      if (key === "GET /admin/overview") {
        return Response.json({
          commit: "a".repeat(40),
          bridge: { connected: true, selfId: "10000", ignored: 0 },
          model: { provider: "faux", id: "test" },
          threads: [{ key: "owner", kind: "owner", stats: {} }],
          sendRules: [],
          mcp: [],
          configured: {},
          schedule: { active: 0, paused: 0 },
          events: { held: 0 },
          mind: mindOverviewPayload,
        });
      }
      if (key === "GET /admin/mind/overview") return Response.json(mindOverviewPayload);
      if (path.startsWith("/admin/mind/memories")) {
        return Response.json({
          items: [{
            id: "m-rule-1",
            domain: "owner",
            visibility: "owner_private",
            trust: "owner_direct",
            subject: "cs-agent",
            text: "源码禁止写注释",
            subjectPersonId: null,
            sourceThread: "owner",
            author: "dashboard",
            validFrom: null,
            validUntil: 1_900_000_000_000,
            status: "forgotten",
            forgottenReason: "superseded",
            createdAt: 1000,
            updatedAt: 2000,
          }],
          page: 1,
          total: 1,
          limit: 10,
        });
      }
      if (key === "GET /admin/mind/people") {
        return Response.json({
          people: [
            { id: "p-1", displayName: "木木", relationship: "同事", notes: "", identities: [{ id: "id-1", personId: "p-1", channel: "qq", externalId: "30001", createdAt: 1 }] },
            { id: "p-2", displayName: "木木小号", relationship: "", notes: "", identities: [] },
          ],
        });
      }
      if (key === "GET /admin/skills") return Response.json({ skills: [] });
      if (key === "GET /admin/skill-runtime") return Response.json({ skills: [] });
      if (key === "DELETE /admin/mind/people/p-1/identities") {
        unlinkBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return Response.json({ ok: true });
      }
      if (key === "POST /admin/mind/people/merge") {
        mergeBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return Response.json({ id: "p-1", displayName: "木木" });
      }
      if (key === "DELETE /admin/mind/people/p-2") return Response.json({ ok: true });
    });

    try {
      await sync.bootSession();
      await flushAsync();
      expect(calls.some(c => c.url.includes("limit=100"))).toBe(false);
      expect(state.memory.overview.counts.memories).toBe(245);
      expect(state.memory.overview.byVisibility).toEqual({ owner_private: 215, shared_with_person: 25, public_self: 5 });
      expect(state.memory.domains).toHaveLength(5);
      expect(state.memory.domains.find(d => d.id === "project")?.count).toBe(105);

      calls.length = 0;
      state.memory.visFilter = "owner_private";
      state.memory.statusFilter = "forgotten";
      await sync.loadMemoryEntries();
      expect(calls.map(c => c.key)).toEqual(["GET /admin/mind/memories?status=forgotten&page=1&limit=10&visibility=owner_private"]);
      expect(state.memory.items[0]?.forgottenReason).toBe("superseded");
      expect(state.memory.items[0]?.subjectLabel).toBe("cs-agent");
      expect(state.memory.items[0]?.validUntil).toBe(1_900_000_000_000);

      await sync.unlinkPersonIdentity("p-1", "qq", "30001");
      expect(unlinkBody).toEqual({ channel: "qq", externalId: "30001" });
      await sync.mergePerson("p-2", "p-1");
      expect(mergeBody).toEqual({ sourceId: "p-2", targetId: "p-1" });
      await sync.deletePerson("p-2");
      expect(calls.some(c => c.key === "DELETE /admin/mind/people/p-2")).toBe(true);
    } finally {
      await sync.performLogout();
    }
  });

  it("维护会话首屏 loadedThreads 状态，sendChat 立即插入乐观消息并在失败时回滚草稿", async () => {
    const initialLoad = Promise.withResolvers<Response>();
    const postReq = Promise.withResolvers<Response>();
    let chatFetchRound = 0;
    let shouldFailPost = false;

    const { sync, state, toasts, calls } = setupHarness("chat", (key) => {
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        chatFetchRound++;
        if (chatFetchRound === 1) return initialLoad.promise;
        if (chatFetchRound === 2) {
          return Response.json({
            active: 0,
            delta: false,
            messages: [{ id: "srv:0", source: "web", role: "user", name: "主人 (Web)", text: "历史消息", at: 1000, assets: [], status: "done", turnId: "t0" }],
          });
        }
        return Response.json({
          active: 1,
          delta: false,
          messages: [
            { id: "srv:0", source: "web", role: "user", name: "主人 (Web)", text: "历史消息", at: 1000, assets: [], status: "done", turnId: "t0" },
            { id: "web:authoritative", source: "web", role: "user", name: "主人 (Web)", text: "立即发射", at: 2000, assets: [], status: "queued", turnId: "t1" },
          ],
        });
      }
      if (key === "POST /admin/threads/owner/chat") {
        if (shouldFailPost) return new Response(JSON.stringify({ error: "busy" }), { status: 409, headers: { "Content-Type": "application/json" } });
        return postReq.promise;
      }
    });

    expect(state.chat.loadedThreads.owner).toBeUndefined();
    expect(state.chat.loadingThread).toBeNull();

    const firstLoad = sync.loadChatThread("owner");
    expect(state.chat.loadingThread).toBe("owner");
    initialLoad.resolve(
      Response.json({
        active: 0,
        delta: false,
        messages: [{ id: "srv:0", source: "web", role: "user", name: "主人 (Web)", text: "历史消息", at: 1000, assets: [], status: "done", turnId: "t0" }],
      }),
    );
    await firstLoad;
    expect(state.chat.loadedThreads.owner).toBe(true);
    expect(state.chat.loadingThread).toBeNull();
    expect(state.chat.messagesByThread.owner).toHaveLength(1);

    state.chat.drafts.owner = "  立即发射  ";
    state.chat._scrollToBottom = false;
    state.chat._followBottom = false;

    const sendPromise = sync.sendChat("  立即发射  ");
    expect(state.chat.sending).toBe(true);
    expect(state.chat.drafts.owner).toBe("");
    expect(state.chat.turnRunning).toBe(true);
    expect(state.chat._scrollToBottom).toBe(true);
    expect(state.chat._followBottom).toBe(true);
    const optMsg = state.chat.messagesByThread.owner?.at(-1);
    expect(optMsg).toMatchObject({
      source: "web",
      role: "user",
      name: "主人 (Web)",
      status: "sending",
      text: "立即发射",
      optimistic: true,
    });
    expect(optMsg?.id.startsWith("opt:")).toBe(true);

    await sync.sendChat("并发重复点击应被忽略");
    expect(calls.filter((c) => c.key === "POST /admin/threads/owner/chat")).toHaveLength(1);

    await sync.loadChatThread("owner");
    expect(state.chat.messagesByThread.owner?.map((m) => m.text)).toEqual(["历史消息", "立即发射"]);
    expect(state.chat.messagesByThread.owner?.some((m) => m.optimistic)).toBe(true);

    postReq.resolve(Response.json({ accepted: true }, { status: 202 }));
    await sendPromise;
    expect(state.chat.sending).toBe(false);
    expect(state.chat.messagesByThread.owner?.some((m) => m.optimistic)).toBe(false);
    expect(state.chat.messagesByThread.owner?.map((m) => m.id)).toEqual(["srv:0", "web:authoritative"]);

    shouldFailPost = true;
    state.chat.turnRunning = false;
    const prevRestoreSeq = state.chat.draftRestoreSeq;
    await sync.sendChat("失败需恢复草稿");
    expect(state.chat.sending).toBe(false);
    expect(state.chat.drafts.owner).toBe("失败需恢复草稿");
    expect(state.chat.draftRestoreSeq).toBe(prevRestoreSeq + 1);
    expect(state.chat.turnRunning).toBe(false);
    expect(state.chat.messagesByThread.owner?.some((m) => m.optimistic)).toBe(false);
    expect(toasts.some((t) => t.isErr)).toBe(true);
  });

  it("保护在途新输入草稿不被失败回滚覆盖，保留 POST 成功但跟进拉取失败的已发消息，并处理首屏失败重试与子任务归档互斥", async () => {
    let failInitialChatGet = true;
    let failFollowUpChatGet = false;
    let pendingPost = Promise.withResolvers<Response>();
    let authoritativeTexts = ["已有消息"];

    const { sync, state } = setupHarness("chat", (key) => {
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        if (failInitialChatGet || failFollowUpChatGet) {
          return new Response(JSON.stringify({ error: "unavailable" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return Response.json({
          active: 0,
          delta: false,
          messages: authoritativeTexts.map((txt, idx) => ({
            id: `srv:${idx}`,
            source: "web",
            role: "user",
            name: "主人 (Web)",
            text: txt,
            at: 1000 + idx * 100,
            assets: [],
            status: "done",
            turnId: `t${idx}`,
          })),
        });
      }
      if (key === "POST /admin/threads/owner/chat") {
        return pendingPost.promise;
      }
      if (key === "GET /admin/subagents/sub-12345678/history?thread=owner") {
        return Response.json({
          status: "done",
          summary: "检查子任务",
          syncedAt: Date.now(),
          entries: [{ id: 1, kind: "pi.assistant", reset: false, messages: [{ role: "assistant", text: "子任务输出" }] }],
        });
      }
    });

    await sync.loadChatThread("owner");
    expect(state.chat.loadedThreads.owner).toBeUndefined();
    expect(state.chat.loadFailedThreads.owner).toBe(true);
    expect(state.chat.loadingThread).toBeNull();

    failInitialChatGet = false;
    await sync.loadChatThread("owner");
    expect(state.chat.loadedThreads.owner).toBe(true);
    expect(state.chat.loadFailedThreads.owner).toBeUndefined();
    expect(state.chat.messagesByThread.owner?.map((m) => m.text)).toEqual(["已有消息"]);

    const seqBeforeInFlightEdit = state.chat.draftRestoreSeq;
    const failedSendWithNewDraft = sync.sendChat("旧请求A");
    expect(state.chat.drafts.owner).toBe("");
    state.chat.drafts.owner = "在途新草稿B";
    pendingPost.resolve(
      new Response(JSON.stringify({ error: "unavailable" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await failedSendWithNewDraft;
    expect(state.chat.drafts.owner).toBe("在途新草稿B");
    expect(state.chat.draftRestoreSeq).toBe(seqBeforeInFlightEdit);
    expect(state.chat.messagesByThread.owner?.some((m) => m.optimistic)).toBe(false);

    pendingPost = Promise.withResolvers<Response>();
    failFollowUpChatGet = true;
    const postOkGetFail = sync.sendChat("已送达服务端消息");
    pendingPost.resolve(Response.json({ accepted: true }, { status: 200 }));
    await postOkGetFail;
    const retainedOpt = state.chat.messagesByThread.owner?.find((m) => m.optimistic);
    expect(retainedOpt).toMatchObject({
      text: "已送达服务端消息",
      status: "sent",
      optimistic: true,
    });
    expect(state.chat.drafts.owner).toBe("");

    failFollowUpChatGet = false;
    authoritativeTexts = ["已有消息", "已送达服务端消息"];
    await sync.loadChatThread("owner");
    expect(state.chat.messagesByThread.owner?.some((m) => m.optimistic)).toBe(false);
    expect(state.chat.messagesByThread.owner?.map((m) => m.text)).toEqual(["已有消息", "已送达服务端消息"]);

    state.chat.historyOpen = true;
    await sync.openSubagent("sub-12345678", "owner");
    expect(state.chat.historyOpen).toBe(false);
    expect(state.chat.viewingSubagentId).toBe("sub-12345678");
  });

  it("按需拉取并缓存轨迹中 LLM 请求与工具调用详情，支持错误重试并跳过非 UUID 节点", async () => {
    const reqId = "11111111-2222-4333-8444-555555555555";
    const toolId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    let failTool = true;
    let reqHits = 0;
    let toolHits = 0;

    const { sync, state } = setupHarness("chat", (key) => {
      if (key.startsWith("GET /admin/threads/owner/trace?turn=t-trace")) {
        return Response.json({
          thread: "owner",
          turnId: "t-trace",
          started: 10_000,
          last: 12_500,
          requests: 1,
          tools: 1,
          children: 0,
          failures: 0,
          running: 0,
          input: 1200,
          output: 180,
          cached: 800,
          cacheInput: 1200,
          cost: 0.012,
          truncated: false,
          observations: [
            {
              id: reqId,
              kind: "model",
              actor: "thread",
              turn: "t-trace",
              inputId: "web:1",
              label: "openai-codex/gpt-5",
              status: "done",
              started: 10_050,
              ended: 11_400,
              input: 1200,
              output: 180,
              cached: 800,
              written: 0,
              reasoning: 40,
              cost: 0.012,
              firstEvent: 210,
              firstToken: 280,
              alarmWait: 30,
              stopReason: "toolUse",
              callId: "",
              calls: ["call-1"],
              parentCall: "",
              dispatch: "",
            },
            {
              id: toolId,
              kind: "tool",
              actor: "thread",
              turn: "t-trace",
              inputId: "web:1",
              label: "codemode",
              status: "done",
              started: 11_450,
              ended: 12_200,
              input: null,
              output: null,
              cached: null,
              written: null,
              reasoning: null,
              cost: null,
              firstEvent: null,
              firstToken: null,
              alarmWait: null,
              callId: "call-1",
              calls: [],
              parentCall: "",
              dispatch: "",
            },
          ],
        });
      }
      if (key === `GET /admin/requests/${reqId}`) {
        reqHits += 1;
        return Response.json({
          detailAvailable: true,
          responseAvailable: true,
          request: {
            id: reqId,
            thread: "owner",
            actor: "thread",
            purpose: "conversation",
            startedAt: 10_050,
            endedAt: 11_400,
            provider: "openai-codex",
            model: "gpt-5",
            status: "done",
            inputTokens: 1200,
            outputTokens: 180,
            cacheRead: 800,
            cacheWrite: 0,
            reasoningTokens: 40,
            costUsd: 0.012,
            ttftMs: 280,
            firstEventMs: 210,
            alarmWaitMs: 30,
            durationMs: 1350,
            contextWindow: 128_000,
            stopReason: "toolUse",
            toolCalls: [{ id: "call-1", name: "codemode" }],
          },
          context: {
            system: {
              text: "You are Joule.",
              chars: 14,
              truncated: false,
              sections: [{ key: "rules", start: 0, end: 14, chars: 14 }],
            },
            messages: [
              {
                role: "user",
                text: "查一下轨迹详情",
                chars: 7,
                truncated: false,
                blocks: [{ kind: "text", start: 0, end: 7 }],
              },
            ],
            tools: [{ name: "codemode", text: "{\"type\":\"object\"}", chars: 17, truncated: false }],
            messageCount: 1,
            toolCount: 1,
            omittedMessages: 0,
            truncated: false,
            chars: { system: 14, messages: 7, tools: 17 },
          },
          response: {
            text: "正在执行脚本查询",
            chars: 8,
            truncated: false,
            blocks: [{ kind: "text", start: 0, end: 8 }],
          },
          tools: [{ id: toolId, callId: "call-1", name: "codemode", status: "done", detailAvailable: true }],
        });
      }
      if (key === `GET /admin/tools/${toolId}`) {
        toolHits += 1;
        if (failTool) {
          return new Response(JSON.stringify({ error: "unavailable" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return Response.json({
          id: toolId,
          name: "codemode",
          status: "done",
          actor: "thread",
          callId: "call-1",
          startedAt: 11_450,
          endedAt: 12_200,
          detailAvailable: true,
          arguments: { text: "{\"code\":\"return 42;\"}", chars: 21, truncated: false },
          result: { text: "42", chars: 2, truncated: false },
        });
      }
    });

    await sync.openTurnTrace("t-trace", "owner");
    expect(state.chat.selectedSpanId).toBeNull();
    expect(state.chat.traceDetailExpanded).toBe(false);
    expect(reqHits).toBe(0);

    await sync.loadTraceSpanDetail(reqId, "model");
    expect(reqHits).toBe(1);
    const modelEntry = state.chat.traceSpanDetails[reqId];
    expect(modelEntry).toMatchObject({
      kind: "model",
      status: "loaded",
      detailAvailable: true,
      system: "You are Joule.",
      systemSections: [{ key: "rules", start: 0, end: 14, chars: 14 }],
      responseText: "正在执行脚本查询",
      messageCount: 1,
      messages: [{ role: "user", text: "查一下轨迹详情", blocks: [{ kind: "text", start: 0, end: 7 }] }],
      tools: [{ id: toolId, name: "codemode", status: "done" }],
    });

    await sync.loadTraceSpanDetail(reqId, "model");
    expect(reqHits).toBe(1);

    await sync.loadTraceSpanDetail("tool-unk", "tool");
    expect(state.chat.traceSpanDetails["tool-unk"]).toBeUndefined();

    await sync.loadTraceSpanDetail(toolId, "tool");
    expect(toolHits).toBe(1);
    expect(state.chat.traceSpanDetails[toolId]).toMatchObject({
      kind: "tool",
      status: "error",
    });

    failTool = false;
    await sync.loadTraceSpanDetail(toolId, "tool", true);
    expect(toolHits).toBe(2);
    expect(state.chat.traceSpanDetails[toolId]).toMatchObject({
      kind: "tool",
      status: "loaded",
      detailAvailable: true,
      name: "codemode",
      argumentsText: "{\"code\":\"return 42;\"}",
      resultText: "42",
      durationMs: 750,
    });
  });

  it("快速切换 A→B→A 与 force 重试时不被旧请求的取消回调清掉或卡死在加载态，并限制缓存容量", async () => {
    const idA = "10000000-0000-4000-8000-000000000001";
    const idB = "10000000-0000-4000-8000-000000000002";
    let aCalls = 0;
    let bCalls = 0;
    const makeToolJson = (id: string, out: string) =>
      Response.json({
        id,
        name: "codemode",
        status: "done",
        actor: "thread",
        callId: `c-${id.slice(-4)}`,
        startedAt: 1000,
        endedAt: 1200,
        detailAvailable: true,
        arguments: { text: "{}", chars: 2, truncated: false },
        result: { text: out, chars: out.length, truncated: false },
      });

    const { sync, state } = setupHarness("chat", (key, init) => {
      if (key === `GET /admin/tools/${idA}`) {
        aCalls += 1;
        const attempt = aCalls;
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          signal?.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve(makeToolJson(idA, `A-result-${attempt}`));
          }, 15);
        });
      }
      if (key === `GET /admin/tools/${idB}`) {
        bCalls += 1;
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          signal?.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve(makeToolJson(idB, `B-result-${bCalls}`));
          }, 15);
        });
      }
      if (key.startsWith("GET /admin/tools/20000000-0000-4000-8000-")) {
        const id = key.slice("GET /admin/tools/".length);
        return makeToolJson(id, `ok-${id.slice(-2)}`);
      }
    });

    const pA1 = sync.loadTraceSpanDetail(idA, "tool");
    const pB1 = sync.loadTraceSpanDetail(idB, "tool");
    const pA2 = sync.loadTraceSpanDetail(idA, "tool");
    await Promise.all([pA1, pB1, pA2]);
    expect(aCalls).toBe(2);
    expect(bCalls).toBe(1);
    expect(state.chat.traceSpanDetails[idA]).toMatchObject({
      kind: "tool",
      status: "loaded",
      resultText: "A-result-2",
    });
    expect(state.chat.traceSpanDetails[idB]).toBeUndefined();

    const pForce1 = sync.loadTraceSpanDetail(idA, "tool", true);
    const pB2 = sync.loadTraceSpanDetail(idB, "tool");
    const pForce2 = sync.loadTraceSpanDetail(idA, "tool", true);
    await Promise.all([pForce1, pB2, pForce2]);
    expect(aCalls).toBe(4);
    expect(state.chat.traceSpanDetails[idA]).toMatchObject({
      kind: "tool",
      status: "loaded",
      resultText: "A-result-4",
    });

    for (let i = 1; i <= 36; i++) {
      const id = `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      await sync.loadTraceSpanDetail(id, "tool");
    }
    expect(Object.keys(state.chat.traceSpanDetails).length).toBeLessThanOrEqual(32);
    expect(state.chat.traceSpanDetails["20000000-0000-4000-8000-000000000036"]).toMatchObject({
      status: "loaded",
      resultText: "ok-36",
    });
    expect(state.chat.traceSpanDetails[idA]).toBeUndefined();
  });

  it("openRequestDetail 保留首尾空白以维持 systemSections 与 blocks 偏移对齐，空 system 不挂旧 sections", async () => {
    const reqId = "22222222-3333-4444-8555-666666666666";
    const emptyId = "33333333-4444-4555-8666-777777777777";
    const rawSys = "  <rules>\n规则正文\n</rules>  ";
    const rawMsg = "  hello world  ";
    const { sync, state } = setupHarness("usage", (key) => {
      if (key === `GET /admin/requests/${reqId}`) {
        return Response.json({
          detailAvailable: true,
          request: {
            id: reqId,
            thread: "owner",
            actor: "thread",
            purpose: "conversation",
            startedAt: 10_000,
            endedAt: 11_000,
            provider: "openai-codex",
            model: "gpt-5",
            status: "done",
            inputTokens: 10,
            outputTokens: 5,
            cacheRead: 0,
            durationMs: 1000,
            contextWindow: 128_000,
          },
          context: {
            system: {
              text: rawSys,
              chars: rawSys.length,
              truncated: false,
              sections: [{ key: "rules", start: 2, end: rawSys.length - 2, chars: rawSys.length - 4 }],
            },
            messages: [
              {
                role: "assistant",
                text: rawMsg,
                chars: rawMsg.length,
                truncated: false,
                blocks: [{ kind: "text", start: 2, end: rawMsg.length - 2 }],
              },
            ],
            tools: [],
            messageCount: 1,
            toolCount: 0,
            omittedMessages: 0,
            truncated: false,
            chars: { system: rawSys.length, messages: rawMsg.length, tools: 0 },
          },
        });
      }
      if (key === `GET /admin/requests/${emptyId}`) {
        return Response.json({
          detailAvailable: true,
          request: {
            id: emptyId,
            thread: "owner",
            actor: "thread",
            purpose: "conversation",
            startedAt: 12_000,
            endedAt: 12_500,
            provider: "openai-codex",
            model: "gpt-5",
            status: "done",
            inputTokens: 1,
            outputTokens: 1,
            cacheRead: 0,
            durationMs: 500,
            contextWindow: 128_000,
          },
          context: {
            system: {
              text: "   ",
              chars: 3,
              truncated: false,
              sections: [{ key: "rules", start: 0, end: 3, chars: 3 }],
            },
            messages: [],
            tools: [],
            messageCount: 0,
            toolCount: 0,
            omittedMessages: 0,
            truncated: false,
            chars: { system: 3, messages: 0, tools: 0 },
          },
        });
      }
    });
    state.usage.requests = [
      {
        id: reqId, bucket: "当前", at: "10:00:00", thread: "owner", actor: "thread", purpose: "conversation",
        model: "openai-codex/gpt-5", status: "done", ttftMs: 0, alarmWaitMs: 0, durMs: 1000,
        inTok: 10, outTok: 5, cacheRead: 0, costUsd: null, turnId: null, tools: [], io: "", system: "", rawMessages: 0,
      },
      {
        id: emptyId, bucket: "当前", at: "10:00:02", thread: "owner", actor: "thread", purpose: "conversation",
        model: "openai-codex/gpt-5", status: "done", ttftMs: 0, alarmWaitMs: 0, durMs: 500,
        inTok: 1, outTok: 1, cacheRead: 0, costUsd: null, turnId: null, tools: [], io: "", system: "", rawMessages: 0,
      },
    ];

    await sync.openRequestDetail(reqId);
    const loaded = state.usage.requests[0]!;
    expect(loaded.system).toBe(rawSys);
    expect(loaded.system.slice(loaded.systemSections![0]!.start, loaded.systemSections![0]!.end)).toBe("<rules>\n规则正文\n</rules>");
    expect(loaded.contextMessages?.[0]?.text).toBe(rawMsg);
    expect(loaded.contextMessages?.[0]?.text.slice(2, rawMsg.length - 2)).toBe("hello world");

    await sync.openRequestDetail(emptyId);
    const emptyLoaded = state.usage.requests[1]!;
    expect(emptyLoaded.system).toBe("(未保留系统提示词快照)");
    expect(emptyLoaded.systemSections).toBeUndefined();
  });

  it("resetChat 清空当前消息流、写入 lastResetByThread 并清理轨迹展开态与归档缓存", async () => {
    const resetAt = Date.UTC(2026, 11, 22, 9, 0, 0);
    const { state, sync } = setupHarness("chat", (key) => {
      if (key === "POST /admin/threads/owner/reset") {
        return Response.json({ status: "reset", generation: 3 });
      }
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        return Response.json({
          messages: [],
          revision: 3,
          delta: false,
          active: 0,
          lastReset: { label: "手动归档 17:00", at: resetAt, generation: 3 },
        });
      }
      if (key === "GET /admin/threads/owner/subagents") {
        return Response.json([]);
      }
      return Response.json({ ok: true });
    });
    state.chat.messagesByThread.owner = [
      { id: "m-old", source: "web", role: "user", at: "16:59", text: "归档前消息" },
    ];
    state.chat.historyByThread.owner = {
      entries: [{ id: 1, kind: "pi.user", reset: false, messages: [{ role: "user", text: "旧缓存" }] }],
    };
    state.chat.viewingSubagentId = "sub-1";
    state.chat.activeTraceTurnId = "turn:old";
    state.chat.selectedSpanId = "span-1";
    state.chat.traceDetailExpanded = true;
    state.chat.historyOpen = true;

    await sync.resetChat("owner");

    expect(state.chat.messagesByThread.owner).toEqual([]);
    expect(state.chat.lastResetByThread.owner).toMatchObject({
      label: "手动归档 17:00",
      generation: 3,
      atMs: resetAt,
    });
    expect(state.chat.historyByThread.owner).toBeUndefined();
    expect(state.chat.viewingSubagentId).toBeNull();
    expect(state.chat.activeTraceTurnId).toBeNull();
    expect(state.chat.selectedSpanId).toBeNull();
    expect(state.chat.traceDetailExpanded).toBe(false);
    expect(state.chat.historyOpen).toBe(false);
  });

  it("在 chatProgress 在途期间收到 WebSocket invalidate 时中止旧进度并重拉最新回复与附件", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const progressGate = Promise.withResolvers<Response>();
    let chatWave = 0;
    let progressCalls = 0;
    let firstProgressSignal: AbortSignal | undefined;
    const { sync, state } = setupHarness("chat", (key, init) => {
      if (key === "GET /admin/overview") return overviewJson("a".repeat(40), null);
      if (key === "GET /admin/health") return healthJson("a".repeat(40));
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        chatWave++;
        if (chatWave === 1) {
          return Response.json({
            active: 1,
            delta: false,
            messages: [{ id: "web:u1", source: "web", role: "user", text: "导出文件", at: 1000, assets: [], status: "queued", turnId: "t1" }],
          });
        }
        return Response.json({
          active: 0,
          delta: false,
          messages: [
            { id: "web:u1", source: "web", role: "user", text: "导出文件", at: 1000, assets: [], status: "done", turnId: "t1" },
            { id: "web:a1", source: "web", role: "assistant", text: "已导出", at: 2000, assets: [{ scope: "owner", id: "asset-1", name: "report.txt", bytes: 42 }], status: "done", turnId: "t1" },
          ],
        });
      }
      if (key.includes("/admin/threads/owner/progress")) {
        progressCalls++;
        if (progressCalls === 1) {
          firstProgressSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
            void progressGate.promise.then(resolve, reject);
          });
        }
        return Response.json([]);
      }
    });
    try {
      await sync.bootSession();
      await flushAsync();
      expect(chatWave).toBe(1);
      expect(progressCalls).toBe(1);
      expect(firstProgressSignal?.aborted).toBe(false);
      MockWebSocket.instances[0]!.open();

      MockWebSocket.instances[0]!.emitMessage(JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() }));
      expect(firstProgressSignal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(150);
      await flushAsync();

      expect(chatWave).toBeGreaterThanOrEqual(2);
      expect(state.chat.turnRunning).toBe(false);
      expect(state.chat.messagesByThread.owner?.some(m => m.assets?.some(a => a.name === "report.txt"))).toBe(true);
    } finally {
      progressGate.resolve(Response.json([]));
      await sync.performLogout();
    }
  });

  it("WebSocket 断线重连后立即补拉当前已打开对话模块以追平离线期间错过的回复", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let replyReady = false;
    let chatCalls = 0;
    const { sync, state } = setupHarness("chat", key => {
      if (key === "GET /admin/overview") return overviewJson("a".repeat(40), null);
      if (key === "GET /admin/health") return healthJson("a".repeat(40));
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        chatCalls++;
        return Response.json({
          active: replyReady ? 0 : 1,
          delta: false,
          messages: replyReady
            ? [
                { id: "web:u1", source: "web", role: "user", text: "问候", at: 1000, assets: [], status: "done", turnId: "t1" },
                { id: "web:a1", source: "web", role: "assistant", text: "断线期间送达", at: 2000, assets: [], status: "done", turnId: "t1" },
              ]
            : [{ id: "web:u1", source: "web", role: "user", text: "问候", at: 1000, assets: [], status: "queued", turnId: "t1" }],
        });
      }
    });
    try {
      await sync.bootSession();
      await flushAsync();
      MockWebSocket.instances[0]!.open();
      expect(state.liveConnected).toBe(true);

      MockWebSocket.instances[0]!.close();
      expect(state.liveConnected).toBe(false);
      replyReady = true;
      await vi.advanceTimersByTimeAsync(1_300);
      await flushAsync();
      const beforeOpenCalls = chatCalls;
      MockWebSocket.instances.at(-1)!.open();
      await flushAsync();

      expect(chatCalls).toBeGreaterThan(beforeOpenCalls);
      expect(state.chat.messagesByThread.owner?.some(m => m.text === "断线期间送达")).toBe(true);
      expect(state.chat.turnRunning).toBe(false);
    } finally {
      await sync.performLogout();
    }
  });

  it("WS 在线但回合持续运行时启用活跃回合低频保底刷新，并在回合结束后自动停止", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let finished = false;
    let chatCalls = 0;
    const { sync, state } = setupHarness("chat", key => {
      if (key === "GET /admin/overview") return overviewJson("a".repeat(40), null);
      if (key === "GET /admin/health") return healthJson("a".repeat(40));
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        chatCalls++;
        return Response.json({
          active: finished ? 0 : 1,
          delta: false,
          messages: finished
            ? [
                { id: "web:u1", source: "web", role: "user", text: "长任务", at: 1000, assets: [], status: "done", turnId: "t1" },
                { id: "web:a1", source: "web", role: "assistant", text: "保底拉回", at: 2000, assets: [], status: "done", turnId: "t1" },
              ]
            : [{ id: "web:u1", source: "web", role: "user", text: "长任务", at: 1000, assets: [], status: "queued", turnId: "t1" }],
        });
      }
    });
    try {
      await sync.bootSession();
      await flushAsync();
      MockWebSocket.instances[0]!.open();
      await flushAsync();
      expect(state.liveConnected).toBe(true);
      expect(state.chat.turnRunning).toBe(true);

      finished = true;
      const beforeWatchdog = chatCalls;
      await vi.advanceTimersByTimeAsync(10_500);
      await flushAsync();

      expect(chatCalls).toBe(beforeWatchdog + 1);
      expect(state.chat.turnRunning).toBe(false);
      expect(state.chat.messagesByThread.owner?.some(m => m.text === "保底拉回")).toBe(true);

      const afterDoneCalls = chatCalls;
      await vi.advanceTimersByTimeAsync(30_000);
      await flushAsync();
      expect(chatCalls).toBe(afterDoneCalls);
    } finally {
      await sync.performLogout();
    }
  });

  it("renderMcp 为 managed HTTP 与反向 WS 服务渲染凭据表单并允许 ARC 别名留空", () => {
    const fakeModCtx = (sync: ReturnType<typeof createD7Sync>): ModCtx => ({
      replies: {},
      sync,
      refresh: () => {},
      rehydrate: () => {},
      refreshIfActive: () => {},
      isModuleActive: () => true,
      setSubtab: () => {},
      navigate: () => {},
      sendOwnerMessage: () => {},
      setQQHealth: () => {},
      syncHub: () => {},
      pulseCore: () => {},
      burst: () => {},
      toast: () => {},
      springNum: () => {},
    });
    const renderHtml = (state: D7State, sync: ReturnType<typeof createD7Sync>) => {
      const prevElement = (globalThis as Record<string, unknown>).Element;
      (globalThis as Record<string, unknown>).Element = class {};
      try {
        let captured = "";
        const el = {
          dataset: {},
          firstChild: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          replaceChildren: () => {},
          querySelector: () => null,
          querySelectorAll: () => [],
          ownerDocument: {
            addEventListener: () => {},
            createRange: () => ({
              createContextualFragment: (html: string) => {
                captured = html;
                return { childNodes: [], querySelectorAll: () => [] };
              },
            }),
          },
        } as unknown as HTMLElement;
        renderMcp(el, state, fakeModCtx(sync));
        return captured;
      } finally {
        if (prevElement === undefined) delete (globalThis as Record<string, unknown>).Element;
        else (globalThis as Record<string, unknown>).Element = prevElement;
      }
    };
    const { state, sync } = setupHarness("mcp", () => undefined);
    const makeSrv = (id: string, transport: string, auth: string): McpServerView => ({
      id,
      transport,
      url: transport === "reverse-websocket" ? "(reverse-websocket)" : "https://mcp.example.test/mcp",
      auth,
      credentialKind: auth,
      credentialSet: false,
      enabled: false,
      online: true,
      status: "已停用",
      tone: "ok",
      revision: "rev-1",
      tools: [],
      resourceAllow: "",
    });

    state.mcp.subtab = "servers";
    state.mcp.selectedServerId = "http-managed";
    state.mcp.servers = [makeSrv("http-managed", "streamable-http", "managed")];
    const httpHtml = renderHtml(state, sync);
    expect(httpHtml).toContain('id="mcp-secret-form"');
    expect(httpHtml).not.toContain('id="mcp-secret-hdr" value="Authorization" placeholder="Header" readonly');

    state.mcp.selectedServerId = "rev-managed";
    state.mcp.servers = [makeSrv("rev-managed", "reverse-websocket", "managed")];
    const revHtml = renderHtml(state, sync);
    expect(revHtml).toContain('id="mcp-secret-form"');
    expect(revHtml).toContain('id="mcp-secret-hdr" value="Authorization" placeholder="Header" readonly');
    expect(revHtml).toContain("输入 32~256 位 Bearer 令牌…");

    state.mcp.selectedServerId = "srv-none";
    state.mcp.servers = [makeSrv("srv-none", "streamable-http", "none")];
    expect(renderHtml(state, sync)).not.toContain('id="mcp-secret-form"');

    state.mcp.selectedServerId = "srv-oauth";
    state.mcp.servers = [makeSrv("srv-oauth", "streamable-http", "oauth")];
    expect(renderHtml(state, sync)).not.toContain('id="mcp-secret-form"');

    state.mcp.subtab = "cua";
    const cuaHtml = renderHtml(state, sync);
    const arcNameInput = /<input[^>]*id="arc-in-name"[^>]*>/.exec(cuaHtml)?.[0] ?? "";
    expect(arcNameInput).not.toBe("");
    expect(arcNameInput).not.toMatch(/\brequired\b/);
  });

  it("cuaSetup 区分首次启用与令牌轮换，并展示 tools_rejected 与 ARC 能力明细", async () => {
    const requests: Array<{ key: string; body: unknown }> = [];
    const { state, sync, toasts } = setupHarness("mcp", (key, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ key, body });
      if (key === "GET /admin/mcp/servers") return Response.json({ servers: [] });
      if (key === "GET /admin/cua/devices") return Response.json({ configured: true, setupState: "managed", devices: [], tools: [], revision: "cua-dir-1" });
      if (key === "GET /admin/agent-peers") return Response.json({ peers: [] });
      if (key === "GET /admin/cloudflare") return Response.json({ authorized: false });
      if (key === "GET /admin/cloudflare/changes") return Response.json({ changes: [] });
      if (key === "PUT /admin/cua/setup") return Response.json({ saved: true });
      if (key === "PUT /admin/mcp/servers/cua/credentials") return Response.json({ saved: true });
      if (key === "POST /admin/mcp/manage") {
        return Response.json(
          { error: "tools_rejected", rejectedTools: [{ name: "bad_tool", reason: "unknown_keyword" }] },
          { status: 400 },
        );
      }
      if (key === "POST /admin/cua/android/devices/android%3Apixel/test") {
        return Response.json({ ok: true, totalTools: 9, supportedTools: 7, byCap: { screen: 2, interaction: 4, sensitive: 1 } });
      }
      return undefined;
    });

    const token = "t".repeat(32);
    state.mcp.cua.setupState = "new";
    state.mcp.cua.configured = false;
    expect(await sync.cuaSetup(token)).toBe(true);
    expect(requests.find((r) => r.key === "PUT /admin/cua/setup")?.body).toEqual({ token });
    expect(toasts.at(-1)?.msg).toBe("Cua 桥令牌已保存");

    requests.length = 0;
    state.mcp.cua.setupState = "managed";
    state.mcp.cua.configured = true;
    state.mcp.servers = [{
      id: "cua",
      transport: "reverse-websocket",
      url: "(reverse-websocket)",
      auth: "managed",
      credentialKind: "managed",
      credentialSet: true,
      enabled: true,
      online: true,
      status: "已启用",
      tone: "ok",
      revision: "rev-cua-42",
      tools: [],
      resourceAllow: "",
    }];
    expect(await sync.cuaSetup(token)).toBe(true);
    expect(requests.some((r) => r.key === "PUT /admin/cua/setup")).toBe(false);
    expect(requests.find((r) => r.key === "PUT /admin/mcp/servers/cua/credentials")?.body).toEqual({
      expectedRevision: "rev-cua-42",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(toasts.at(-1)?.msg).toContain("已轮换");

    await sync.mcpManageAction("activate", { id: "demo", expectedRevision: "r1", allow: ["bad_tool"] });
    expect(toasts.at(-1)).toMatchObject({ isErr: true });
    expect(toasts.at(-1)?.msg).toContain("bad_tool: unknown_keyword");

    await sync.cuaTestDevice("android:pixel");
    expect(toasts.at(-1)).toEqual({
      msg: "ARC 连通（受管 7/9：读屏 2 / 交互 4 / 敏感 1）",
      isErr: false,
    });
  });

  it("loadMcp 兼容精简后的 discovered 工具名投影，且记忆模块仅在切到 skills 子标签时拉取 skill-runtime 与 SKILL.md 正文", async () => {
    let gateMemories: Promise<Response> | null = null;
    const { state, sync, calls, renders, setOpenModule } = setupHarness("mcp", (key) => {
      if (key === "GET /admin/mcp/servers") {
        return Response.json({
          servers: [{
            server: {
              id: "github",
              enabled: true,
              transport: { kind: "streamable-http", url: "https://mcp.github.test/mcp", headers: {} },
              credential: { kind: "oauth" },
              resourceAllow: ["repo://main"],
              access: { revision: "acc-1" },
              tools: { allow: ["search_code"], readOnly: ["search_code"] },
            },
            revision: "rev-gh-1",
            credentialSet: true,
            discovered: [{ name: "search_code" }, { name: "create_issue" }],
          }],
        });
      }
      if (key === "GET /admin/cua/devices") return Response.json({ configured: false, online: false, enabled: false, available: false, devices: [], revision: "r0" });
      if (key === "GET /admin/cloudflare") return Response.json({ available: false, scopes: [] });
      if (key === "GET /admin/cloudflare/changes") return Response.json([]);
      if (key === "GET /admin/agent-peers") return Response.json({ endpoint: "https://staging.example.test/mcp/peer", peers: [] });
      if (key.startsWith("GET /admin/mind/memories")) {
        return gateMemories ?? Response.json({ items: [], page: 1, total: 0, limit: 10 });
      }
      if (key === "GET /admin/mind/overview") return Response.json({ self: { persona: "", updatedAt: 1 }, owner: { summary: "", updatedAt: 1 }, counts: { people: 0, memories: 0, inboxUnread: 0, proposalsPending: 0, conversations: 1 } });
      if (key === "GET /admin/mind/people") return Response.json({ people: [] });
      if (key === "GET /admin/skills") {
        return Response.json({
          skills: [
            { name: "boss-zhipin", description: "招聘自动化", files: ["SKILL.md", "watch.mjs"], enabled: true },
            { name: "ego-browser", description: "浏览器控制", files: ["SKILL.md"], enabled: false },
          ],
        });
      }
      if (key === "GET /admin/skill-runtime") {
        return Response.json({
          skills: [{
            skill: "boss-zhipin",
            description: "招聘自动化",
            enabled: true,
            deps: null,
            state: { skill: "boss-zhipin", updatedAt: 100, totalBytes: 2048, fileCount: 2, files: [{ path: "cookies.json", bytes: 2048 }] },
          }],
        });
      }
      if (key === "GET /admin/skills/boss-zhipin") {
        return Response.json({
          name: "boss-zhipin",
          body: "---\nname: boss-zhipin\ndescription: 招聘自动化\n---\n完整大体积技能正文",
          files: {},
        });
      }
      return undefined;
    });

    await sync.loadMcp();
    expect(state.mcp.servers[0]?.tools).toEqual([
      { name: "search_code", allow: true, readOnly: true },
      { name: "create_issue", allow: false, readOnly: false },
    ]);

    calls.length = 0;
    renders.length = 0;
    expect(state.memory.subtab).toBe("entries");
    await sync.loadModuleData("memory");
    expect(calls.some((c) => c.url.includes("/admin/skill-runtime"))).toBe(false);
    expect(calls.some((c) => c.url.startsWith("/admin/skills/"))).toBe(false);
    expect(state.memory.skills).toHaveLength(2);
    expect(state.memory.skills[0]?.loadedDetail).toBe(false);

    calls.length = 0;
    state.memory.subtab = "skills";
    await flushAsync();
    expect(calls.map((c) => c.key).sort()).toEqual([
      "GET /admin/skill-runtime",
      "GET /admin/skills/boss-zhipin",
    ]);
    expect(state.memory.skills[0]).toMatchObject({
      name: "boss-zhipin",
      runtimeKeys: 2,
      runtimeBytes: "2.0 KB",
      loadedDetail: true,
    });
    expect(state.memory.skills[0]?.md).toContain("完整大体积技能正文");
    expect(renders).toContain("memory");

    calls.length = 0;
    state.memory.subtab = "entries";
    state.memory.subtab = "skills";
    await flushAsync();
    expect(calls).toHaveLength(0);

    await sync.performLogout();
    writeToken("synthetic-admin-live");
    calls.length = 0;
    state.memory.subtab = "skills";
    await sync.loadModuleData("memory");
    expect(calls.filter((c) => c.key === "GET /admin/skills")).toHaveLength(1);
    expect(calls.some((c) => c.key === "GET /admin/skill-runtime")).toBe(true);
    expect(calls.some((c) => c.key === "GET /admin/skills/boss-zhipin")).toBe(true);
    expect(state.memory.skills[0]?.loadedDetail).toBe(true);

    await sync.performLogout();
    writeToken("synthetic-admin-live");
    setOpenModule("memory");
    const slowMemories = Promise.withResolvers<Response>();
    gateMemories = slowMemories.promise;
    calls.length = 0;
    expect(state.memory.subtab).toBe("entries");
    const midLoadTask = sync.loadModuleData("memory");
    await flushAsync();
    expect(calls.filter((c) => c.key === "GET /admin/skills")).toHaveLength(1);
    expect(calls.some((c) => c.key === "GET /admin/skill-runtime")).toBe(false);
    expect(calls.some((c) => c.key === "GET /admin/skills/boss-zhipin")).toBe(false);

    state.memory.subtab = "skills";
    await flushAsync();
    expect(calls.filter((c) => c.key === "GET /admin/skills")).toHaveLength(1);
    expect(calls.filter((c) => c.key === "GET /admin/skill-runtime")).toHaveLength(1);
    expect(calls.filter((c) => c.key === "GET /admin/skills/boss-zhipin")).toHaveLength(1);
    expect(state.memory.skills[0]).toMatchObject({
      name: "boss-zhipin",
      runtimeKeys: 2,
      loadedDetail: true,
    });
    expect(state.memory.skills[0]?.md).toContain("完整大体积技能正文");

    slowMemories.resolve(Response.json({ items: [], page: 1, total: 0, limit: 10 }));
    gateMemories = null;
    await midLoadTask;
    expect(calls.filter((c) => c.key === "GET /admin/skills")).toHaveLength(1);
    expect(calls.filter((c) => c.key === "GET /admin/skill-runtime")).toHaveLength(1);
    expect(calls.filter((c) => c.key === "GET /admin/skills/boss-zhipin")).toHaveLength(1);
  });

  it("chat 首屏在 chat?limit=40 返回后立即渲染消息，不阻塞于慢速 subagents 与 progress，并用代次守卫丢弃过期 progress", async () => {
    const subagentsGate = Promise.withResolvers<Response>();
    const progressGate1 = Promise.withResolvers<Response>();
    const progressGate2 = Promise.withResolvers<Response>();
    let chatRound = 0;
    let progressRound = 0;

    const { state, sync, renders } = setupHarness("chat", (key) => {
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        chatRound += 1;
        if (chatRound === 1) {
          return Response.json({
            active: 1,
            delta: false,
            messages: [
              { id: "m-u1", source: "web", role: "user", name: "主人", text: "第一轮提问", at: 1000, assets: [], status: "done", turnId: "turn-1" },
              { id: "m-a1", source: "web", role: "assistant", name: "Joule", text: "第一轮回复", at: 1100, assets: [], status: "done", turnId: "turn-1" },
            ],
          });
        }
        return Response.json({
          active: 0,
          delta: false,
          messages: [
            { id: "m-u2", source: "web", role: "user", name: "主人", text: "第二轮提问", at: 2000, assets: [], status: "done", turnId: "turn-2" },
            { id: "m-a2", source: "web", role: "assistant", name: "Joule", text: "第二轮回复", at: 2100, assets: [], status: "done", turnId: "turn-2" },
          ],
        });
      }
      if (key === "GET /admin/threads/owner/subagents") {
        return subagentsGate.promise;
      }
      if (key.startsWith("GET /admin/threads/owner/progress")) {
        progressRound += 1;
        return progressRound === 1 ? progressGate1.promise : progressGate2.promise;
      }
      return undefined;
    });

    const loadTask = sync.loadModuleData("chat");
    await flushAsync();
    expect(state.chat.loadedThreads.owner).toBe(true);
    expect(state.chat.messagesByThread.owner?.map((m) => m.text)).toEqual(["第一轮提问", "第一轮回复"]);
    expect(renders).toContain("chat");
    expect(progressRound).toBe(1);

    const reloadPromise = sync.loadChatThread("owner");
    subagentsGate.resolve(
      Response.json([{ id: "sub-01", task: "后台检索", summary: "后台检索摘要", status: "running", createdAt: 1500, lastActiveAt: 1600 }]),
    );
    await Promise.all([loadTask, reloadPromise]);
    expect(state.chat.messagesByThread.owner?.map((m) => m.text)).toEqual(["第二轮提问", "第二轮回复"]);
    expect(state.chat.threads[0]?.subagents.map((s) => s.id)).toEqual(["sub-01"]);

    progressGate1.resolve(
      Response.json([{ turnId: "turn-1", active: false, steps: [{ title: "过期步骤不应写入", status: "done" }] }]),
    );
    await flushAsync();
    expect(state.chat.messagesByThread.owner?.every((m) => m.steps === undefined)).toBe(true);

    const rendersBeforeProg2 = renders.length;
    progressGate2.resolve(
      Response.json([{ turnId: "turn-2", active: false, steps: [{ title: "最新步骤已水合", status: "done" }] }]),
    );
    await flushAsync();
    expect(state.chat.messagesByThread.owner?.find((m) => m.id === "m-a2")?.steps).toEqual([
      { title: "最新步骤已水合", status: "done" },
    ]);
    expect(renders.length).toBeGreaterThan(rendersBeforeProg2);
  });

  it("对 overview/health/settings/ops-settings 实施实例级 5000ms 短缓存与在途合并，并在写操作、WS 推送、手动探测与登出时立即失效", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
    let overviewHits = 0;
    let healthHits = 0;
    let settingsHits = 0;
    let opsHits = 0;

    const baseSettings = () => ({
      revision: `rev-s-${settingsHits}`,
      value: {
        groupTrigger: "mention_or_reply",
        allowGroups: [],
        allowUsers: [],
        extractNamespaces: ["owner"],
        replyGuard: true,
        model: { provider: "faux", id: "test" },
      },
      defaults: {
        groupTrigger: "mention_or_reply",
        allowGroups: [],
        allowUsers: [],
        extractNamespaces: ["owner"],
        replyGuard: true,
        model: { provider: "faux", id: "test" },
      },
      overrides: null,
    });

    const baseOps = () => ({
      revision: `rev-ops-${opsHits}`,
      value: {
        defaults: { rawDays: 30, rawHardMaxDays: 90, summaryDays: 365, eventsDays: 30, consolidate: true },
        sendLimits: { perChatMinute: 6, perChatHour: 60, chatBreakerMinutes: 60, globalMinute: 30, globalBreakerMinutes: 10 },
        alertOwner: true,
        alertThrottleMinutes: 10,
        ownerAlertThrottleMinutes: 30,
        threads: {},
      },
    });

    const responder = (key: string) => {
      if (key === "GET /admin/overview") { overviewHits += 1; return overviewJson("a".repeat(40), `bot-${overviewHits}`); }
      if (key === "GET /admin/health") { healthHits += 1; return healthJson("a".repeat(40)); }
      if (key === "GET /admin/settings") { settingsHits += 1; return Response.json(baseSettings()); }
      if (key === "GET /admin/ops-settings") { opsHits += 1; return Response.json(baseOps()); }
      if (key === "GET /admin/deliveries?limit=25") return Response.json({ deliveries: [] });
      if (key === "GET /admin/model") {
        return Response.json({
          revision: "rev-m-1",
          current: { provider: "faux", id: "test" },
          providers: [{ id: "faux", name: "Faux", available: true, models: [{ id: "test", name: "Test" }] }],
          codex: { status: "logged_out", loggedIn: false, hasCredential: false, accounts: [] },
        });
      }
      if (key.startsWith("GET /admin/logs")) return Response.json({ logs: [] });
      if (key === "GET /admin/tool-policy") {
        return Response.json({
          revision: "rev-tp-1",
          updatedAt: null,
          value: { background: [], external: [] },
          defaults: { background: [], external: [] },
          scopes: [],
          categories: [],
          catalog: [],
        });
      }
      if (key.startsWith("GET /admin/alerts")) return Response.json({ alerts: [] });
      if (key === "GET /admin/schedules") return Response.json([]);
      if (key === "PUT /admin/settings") return Response.json(baseSettings());
      return undefined;
    };

    const h1 = setupHarness(null, responder);
    try {
      await h1.sync.bootSession();
      await flushAsync();
      MockWebSocket.instances[0]!.open();
      expect(overviewHits).toBe(1);
      expect(healthHits).toBe(1);

      vi.advanceTimersByTime(1_200);
      h1.setOpenModule("qq");
      await h1.sync.loadModuleData("qq");
      expect(overviewHits).toBe(1);
      expect(settingsHits).toBe(1);

      vi.advanceTimersByTime(800);
      h1.setOpenModule("model");
      await h1.sync.loadModuleData("model");
      expect(settingsHits).toBe(1);

      vi.advanceTimersByTime(800);
      h1.setOpenModule("diag");
      await h1.sync.loadModuleData("diag");
      expect(healthHits).toBe(1);
      expect(opsHits).toBe(1);

      vi.advanceTimersByTime(800);
      h1.setOpenModule("cron");
      await h1.sync.loadModuleData("cron");
      expect(opsHits).toBe(1);

      await h1.sync.probeHealth();
      expect(healthHits).toBe(2);

      await h1.sync.toggleReplyGuard(false);
      expect(settingsHits).toBe(2);
      expect(overviewHits).toBe(2);
      expect(h1.state.qq.selfId).toBe("bot-2");

      MockWebSocket.instances[0]!.emitMessage(JSON.stringify({ type: "invalidate", topics: ["health"], at: Date.now() }));
      await vi.advanceTimersByTimeAsync(120);
      await flushAsync();
      expect(healthHits).toBe(3);
      expect(overviewHits).toBe(3);

      const h2 = setupHarness("qq", responder);
      writeToken("synthetic-admin-live");
      await h2.sync.loadModuleData("qq");
      expect(overviewHits).toBe(4);
      expect(settingsHits).toBe(3);

      vi.advanceTimersByTime(5_100);
      await h1.sync.probeHealth();
      expect(healthHits).toBe(4);

      vi.advanceTimersByTime(15_100);
      const slowHealth = Promise.withResolvers<Response>();
      let gateNextHealth = true;
      let failLogsOnce = true;
      globalThis.fetch = async (input, init) => {
        const path = String(input);
        const key = `${init?.method ?? "GET"} ${path}`;
        if (key === "GET /admin/health" && gateNextHealth) {
          gateNextHealth = false;
          healthHits += 1;
          return slowHealth.promise;
        }
        if (key.startsWith("GET /admin/logs") && failLogsOnce) {
          failLogsOnce = false;
          return new Response(JSON.stringify({ error: "unavailable" }), { status: 503, headers: { "Content-Type": "application/json" } });
        }
        const custom = responder(key);
        if (custom) return custom;
        if (key === "DELETE /admin/session") return Response.json({ ok: true });
        throw new Error("unexpected " + key);
      };
      h1.setOpenModule("diag");
      const staleLoad = h1.sync.loadModuleData("diag");
      await flushAsync();
      expect(healthHits).toBe(5);
      await h1.sync.probeHealth();
      expect(healthHits).toBe(6);
      expect(h1.state.qqHealth).toBe("ready");
      slowHealth.resolve(Response.json({
        overall: "degraded",
        sampledAt: 1,
        commit: "a".repeat(40),
        components: { ...readyComponents, bridge: "degraded" },
        alerts: null,
        requests: null,
        r2: null,
      }));
      await staleLoad;
      expect(h1.state.qqHealth).toBe("ready");
      await h1.sync.loadModuleData("diag");
      expect(healthHits).toBe(6);
      expect(h1.state.qqHealth).toBe("ready");
    } finally {
      await h1.sync.performLogout();
    }
  });

  it("skills 分页在 GET /admin/skills 早期失败或登出中止时不会由并发 skill-runtime 触发未处理拒绝", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const proc = (globalThis as unknown as {
      process?: {
        on(ev: string, fn: (r: unknown) => void): void;
        off(ev: string, fn: (r: unknown) => void): void;
      };
    }).process;
    proc?.on("unhandledRejection", onUnhandled);
    try {
      const skillsGate = Promise.withResolvers<Response>();
      const runtimeGate = Promise.withResolvers<Response>();
      const { state, sync } = setupHarness("memory", (key) => {
        if (key === "GET /admin/skills") return skillsGate.promise;
        if (key === "GET /admin/skill-runtime") return runtimeGate.promise;
        if (key.startsWith("GET /admin/mind/memories")) return Response.json({ items: [], page: 1, total: 0, limit: 10 });
        if (key === "GET /admin/mind/overview") return Response.json({ self: { persona: "Joule", updatedAt: 1 }, owner: { summary: "主人", updatedAt: 1 }, counts: { people: 0, memories: 0, inboxUnread: 0, proposalsPending: 0, conversations: 0 } });
        if (key === "GET /admin/mind/people") return Response.json({ people: [] });
        return undefined;
      });
      state.memory.subtab = "skills";
      const loadTask = sync.loadModuleData("memory");
      await flushAsync();
      skillsGate.resolve(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } }));
      runtimeGate.resolve(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } }));
      await loadTask.catch(() => {});
      await flushAsync();
      expect(unhandled).toEqual([]);
    } finally {
      proc?.off("unhandledRejection", onUnhandled);
    }
  });

  it("chat 增量同步复用 revision/after/pending，跳过无变更 progress 请求，并在服务端回退全量或归档重置后正确刷新", async () => {
    const chatUrls: string[] = [];
    const progressUrls: string[] = [];
    let round = 0;

    const { state, sync } = setupHarness("chat", (key) => {
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        chatUrls.push(key);
        round += 1;
        if (round === 1) {
          return Response.json({
            active: 0,
            revision: 3,
            limit: 40,
            delta: false,
            messages: [
              { id: "qq:1", source: "qq", role: "user", name: "主人", text: "旧提问", at: 10_000, assets: [], status: "done", turnId: "turn:1" },
              { id: "qq:2", source: "qq", role: "assistant", name: "Joule", text: "旧回复", at: 12_000, assets: [], status: "done", turnId: "turn:1" },
              { id: `web:${"a".repeat(8)}`, source: "web", role: "user", name: "主人", text: "排队中消息", at: 15_000, assets: [], status: "queued", turnId: "turn:2" },
            ],
          });
        }
        if (round === 2) {
          return Response.json({
            active: 0,
            revision: 3,
            limit: 40,
            delta: true,
            messages: [],
          });
        }
        if (round === 3) {
          return Response.json({
            active: 0,
            revision: 3,
            limit: 40,
            delta: true,
            messages: [
              { id: `web:${"a".repeat(8)}`, source: "web", role: "user", name: "主人", text: "排队中消息", at: 15_000, assets: [], status: "done", turnId: "turn:2" },
              { id: "qq:3", source: "qq", role: "assistant", name: "Joule", text: "增量新回复", at: 16_000, assets: [], status: "done", turnId: "turn:2" },
            ],
          });
        }
        if (round === 4) {
          return Response.json({
            active: 0,
            revision: 4,
            limit: 40,
            delta: false,
            messages: [
              { id: "qq:9", source: "qq", role: "user", name: "主人", text: "远端重置后消息", at: 20_000, assets: [], status: "done", turnId: "turn:9" },
            ],
          });
        }
        return Response.json({
          active: 0,
          revision: 5,
          limit: 40,
          delta: false,
          messages: [],
        });
      }
      if (key === "GET /admin/threads/owner/subagents") return Response.json([]);
      if (key.startsWith("GET /admin/threads/owner/progress")) {
        progressUrls.push(key);
        const u = new URL(key.slice(4), "https://test");
        const turns = u.searchParams.getAll("turn");
        return Response.json(turns.map((turnId) => ({ turnId, active: false, steps: [{ title: `步骤:${turnId}`, status: "done" }] })));
      }
      if (key === "POST /admin/threads/owner/reset") return Response.json({ status: "reset", generation: 5 });
      if (key === "GET /admin/mind/memories?status=active&page=1&limit=10") return Response.json({ items: [], total: 0, page: 1, limit: 10 });
      if (key === "GET /admin/mind/overview") return Response.json({ counts: { memories: 0, people: 0, inboxUnread: 0 }, owner: { summary: "", revision: "r1" }, self: { summary: "", revision: "r1" }, domainCounts: {}, visibilityCounts: {} });
      if (key === "GET /admin/mind/people") return Response.json({ items: [] });
      return undefined;
    });

    await sync.loadChatThread("owner");
    await flushAsync();
    expect(chatUrls[0]).toBe("GET /admin/threads/owner/chat?limit=40");
    expect(progressUrls).toHaveLength(1);
    expect(state.chat.messagesByThread.owner?.find((m) => m.id === "qq:2")?.steps).toEqual([{ title: "步骤:turn:1", status: "done" }]);

    await sync.loadChatThread("owner");
    await flushAsync();
    expect(chatUrls[1]).toContain("limit=40");
    expect(chatUrls[1]).toContain("after=10000");
    expect(chatUrls[1]).toContain("revision=3");
    expect(chatUrls[1]).toContain(`pending=web%3A${"a".repeat(8)}`);
    expect(progressUrls).toHaveLength(1);
    expect(state.chat.messagesByThread.owner?.map((m) => m.id)).toEqual(["qq:1", "qq:2", `web:${"a".repeat(8)}`]);

    await sync.loadChatThread("owner");
    await flushAsync();
    expect(state.chat.messagesByThread.owner?.map((m) => m.id)).toEqual(["qq:1", "qq:2", `web:${"a".repeat(8)}`, "qq:3"]);
    expect(state.chat.messagesByThread.owner?.find((m) => m.id === `web:${"a".repeat(8)}`)?.status).toBe("done");
    expect(state.chat.messagesByThread.owner?.find((m) => m.id === "qq:2")?.steps).toEqual([{ title: "步骤:turn:1", status: "done" }]);
    expect(progressUrls).toHaveLength(2);
    expect(progressUrls[1]).toBe("GET /admin/threads/owner/progress?turn=turn%3A2");

    await sync.loadChatThread("owner");
    await flushAsync();
    expect(state.chat.messagesByThread.owner?.map((m) => m.id)).toEqual(["qq:9"]);

    await sync.loadMemoryThreads();
    expect(chatUrls[4]).toBe("GET /admin/threads/owner/chat?limit=1");

    await sync.resetChat("owner");
    expect(chatUrls[5]).toBe("GET /admin/threads/owner/chat?limit=40");
    expect(state.chat.messagesByThread.owner).toEqual([]);
  });

  it("chat 增量同步在 progress 被 WS 中断或活跃回合步骤未完成且无新消息时仍补拉步骤进度", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const progressGate1 = Promise.withResolvers<Response>();
    const progressUrls: string[] = [];
    let chatRound = 0;
    let progressRound = 0;
    let firstSignal: AbortSignal | undefined;

    const { state, sync } = setupHarness("chat", (key, init) => {
      if (key === "GET /admin/overview") return overviewJson("a".repeat(40), null);
      if (key === "GET /admin/health") return healthJson("a".repeat(40));
      if (key.startsWith("GET /admin/threads/owner/chat")) {
        chatRound += 1;
        if (chatRound === 1) {
          return Response.json({
            active: 1,
            revision: 1,
            limit: 40,
            delta: false,
            messages: [
              { id: "qq:10", source: "qq", role: "user", name: "主人", text: "启动任务", at: 10_000, assets: [], status: "done", turnId: "turn:10" },
              { id: "qq:11", source: "qq", role: "assistant", name: "Joule", text: "执行中回复", at: 11_000, assets: [], status: "done", turnId: "turn:10" },
              { id: "web:pendingnext", source: "web", role: "user", name: "主人", text: "后续无 turnId 排队消息", at: 12_000, assets: [], status: "queued", turnId: null },
            ],
          });
        }
        if (chatRound === 2 || chatRound === 3) {
          return Response.json({ active: 0, revision: 1, limit: 40, delta: true, messages: [] });
        }
        return Response.json({ active: 1, revision: 1, limit: 40, delta: true, messages: [] });
      }
      if (key === "GET /admin/threads/owner/subagents") return Response.json([]);
      if (key.startsWith("GET /admin/threads/owner/progress")) {
        progressUrls.push(key);
        progressRound += 1;
        if (progressRound === 1) {
          firstSignal = init?.signal ?? undefined;
          return progressGate1.promise;
        }
        if (progressRound === 2) {
          return Response.json([{ turnId: "turn:10", active: true, steps: [{ title: "步骤A", status: "in_progress" }] }]);
        }
        return Response.json([{ turnId: "turn:10", active: false, steps: [{ title: "步骤A", status: "done" }] }]);
      }
      return undefined;
    });

    try {
      await sync.bootSession();
      await flushAsync();
      expect(progressRound).toBe(1);
      expect(firstSignal?.aborted).toBe(false);

      MockWebSocket.instances[0]!.open();
      MockWebSocket.instances[0]!.emitMessage(JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() }));
      expect(firstSignal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(150);
      await flushAsync();
      expect(progressRound).toBe(2);
      expect(progressUrls[1]).toBe("GET /admin/threads/owner/progress?turn=turn%3A10");
      expect(state.chat.messagesByThread.owner?.find((m) => m.id === "qq:11")?.steps).toEqual([{ title: "步骤A", status: "in_progress" }]);

      await sync.loadChatThread("owner");
      await flushAsync();
      expect(progressRound).toBe(3);
      expect(state.chat.messagesByThread.owner?.find((m) => m.id === "qq:11")?.steps).toEqual([{ title: "步骤A", status: "done" }]);

      await sync.loadChatThread("owner");
      await flushAsync();
      expect(progressRound).toBe(4);
      expect(progressUrls[3]).toBe("GET /admin/threads/owner/progress?turn=turn%3A10");
    } finally {
      progressGate1.resolve(Response.json([]));
      await sync.performLogout();
    }
  });

  it("refreshes Google model catalog, reports added count, and surfaces errors without dropping existing models", async () => {
    const calls: string[] = [];
    let mode: "ok" | "missing" | "failed" = "ok";
    let googleModels = [{ id: "gemini-helium", name: "Gemini Helium" }];
    const responder = (key: string) => {
      calls.push(key);
      if (key === "GET /admin/overview") return overviewJson("a".repeat(40), "bot-1");
      if (key === "GET /admin/health") return healthJson("a".repeat(40));
      if (key === "GET /admin/settings") {
        const s = { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: ["owner"], replyGuard: true, model: { provider: "google", id: "gemini-helium" } };
        return Response.json({ revision: "rev-s-1", value: s, defaults: s });
      }
      if (key === "GET /admin/model") {
        return Response.json({
          revision: "rev-m-1",
          current: { provider: "google", id: "gemini-helium" },
          providers: [{ id: "google", name: "Gemini", available: true, models: googleModels }],
          codex: { status: "logged_out", loggedIn: false, hasCredential: false, accounts: [] },
        });
      }
      if (key === "POST /admin/model/providers/google/catalog") {
        if (mode === "missing") return Response.json({ error: "missing_gemini_key" }, { status: 400 });
        if (mode === "failed") return Response.json({ error: "google_catalog_failed" }, { status: 400 });
        googleModels = [
          { id: "gemini-helium", name: "Gemini Helium" },
          { id: "gemini-5-nova", name: "Gemini 5 Nova" },
        ];
        return Response.json({
          revision: "rev-m-1",
          current: { provider: "google", id: "gemini-helium" },
          providers: [{ id: "google", name: "Gemini", available: true, models: googleModels }],
          codex: { status: "logged_out", loggedIn: false, hasCredential: false, accounts: [] },
        });
      }
      return undefined;
    };

    const h = setupHarness("model", responder);
    try {
      await h.sync.bootSession();
      await flushAsync();
      await h.sync.loadModuleData("model");
      expect(h.state.model.providers.find((p) => p.id === "google")?.models.map((m) => m.id)).toEqual(["gemini-helium"]);

      await h.sync.refreshGoogleCatalog();
      expect(calls).toContain("POST /admin/model/providers/google/catalog");
      expect(h.state.model.providers.find((p) => p.id === "google")?.models.map((m) => m.id)).toEqual(["gemini-helium", "gemini-5-nova"]);
      expect(h.toasts.at(-1)).toEqual({ msg: "Gemini 目录已刷新（共 2 个，新增 1 个）", isErr: false });

      mode = "missing";
      await h.sync.refreshGoogleCatalog();
      expect(h.toasts.at(-1)).toEqual({ msg: "未配置 GEMINI_API_KEY，无法刷新 Gemini 模型列表", isErr: true });
      expect(h.state.model.providers.find((p) => p.id === "google")?.models.map((m) => m.id)).toEqual(["gemini-helium", "gemini-5-nova"]);

      mode = "failed";
      await h.sync.refreshGoogleCatalog();
      expect(h.toasts.at(-1)).toEqual({ msg: "刷新 Gemini 模型列表失败，保留当前目录，请稍后重试", isErr: true });
      expect(h.state.model.providers.find((p) => p.id === "google")?.models.map((m) => m.id)).toEqual(["gemini-helium", "gemini-5-nova"]);
    } finally {
      await h.sync.performLogout();
    }
  });
});

describe("chat-cards parsers, prose formatter, and archive summarizer", () => {
  const makeMsg = (overrides: Partial<ChatMessageItem>): ChatMessageItem => ({
    id: "m-1",
    source: "web",
    role: "user",
    at: "12:00:00",
    text: "",
    ...overrides,
  });

  it("解析 GitHub 引用 URL 并拒绝非法路径段", () => {
    expect(parseGitHubRef("https://github.com/SPCDTS/joule/pull/300")).toEqual({
      repo: "SPCDTS/joule",
      kind: "pull",
      numberOrSha: "300",
      label: "SPCDTS/joule · PR #300",
      url: "https://github.com/SPCDTS/joule/pull/300",
    });
    expect(parseGitHubRef("https://github.com/SPCDTS/joule/issues/293#issuecomment-100")).toEqual({
      repo: "SPCDTS/joule",
      kind: "issues",
      numberOrSha: "293",
      commentKind: "讨论评论",
      label: "SPCDTS/joule · Issue #293 · 讨论评论",
      url: "https://github.com/SPCDTS/joule/issues/293#issuecomment-100",
    });
    expect(parseGitHubRef("https://github.com/SPCDTS/joule/pull/300#pullrequestreview-55")?.commentKind).toBe("评审");
    expect(parseGitHubRef("https://github.com/SPCDTS/joule/pull/300#discussion_r77")?.commentKind).toBe("行内评论");
    expect(parseGitHubRef("https://github.com/SPCDTS/joule/actions/runs/987654")).toMatchObject({
      kind: "runs",
      numberOrSha: "987654",
      label: "SPCDTS/joule · Run #987654",
    });
    expect(parseGitHubRef("https://github.com/SPCDTS/joule/commit/5f3a501890abcdef1234567890abcdef12345678")).toMatchObject({
      kind: "commit",
      numberOrSha: "5f3a501",
      label: "SPCDTS/joule · Commit 5f3a501",
    });
    expect(parseGitHubRef("https://github.com/SPCDTS/joule/releases")).toMatchObject({
      kind: "releases",
      label: "SPCDTS/joule · Releases",
    });
    expect(parseGitHubRef("https://github.com/SPCDTS/joule")).toMatchObject({
      kind: "repo",
      label: "SPCDTS/joule",
    });
    expect(parseGitHubRef("https://github.com/SPCDTS/..")).toBeUndefined();
    expect(parseGitHubRef("https://github.com/./joule")).toBeUndefined();
    expect(parseGitHubRef("http://github.com/SPCDTS/joule/pull/1")).toBeUndefined();
    expect(parseGitHubRef("https://evil.example/SPCDTS/joule/pull/1")).toBeUndefined();
  });

  it("支持全角与半角外部事件批次解析，折叠长邮件 ID 并剥离尾部说明", () => {
    const ghText = [
      "[外部事件] github · 事件 3 件 · 12-08 13:26（北京时间）",
      "1. ref=https://github.com/SPCDTS/joule/pull/300 · octocat · 主题：SPCDTS/joule: Upgrade chat · 12-08 13:25",
      "   opened",
      "2. ref=https://github.com/SPCDTS/joule/pull/300#pullrequestreview-12 · reviewer · 主题：SPCDTS/joule: Upgrade chat · 12-08 13:24",
      "   submitted changes_requested: 请补充边界单测",
      "3. ref=https://github.com/SPCDTS/joule/commit/5f3a501890abcdef · octocat · 主题：Push refs/heads/main · 12-08 13:20",
      "   Repository push",
      "[另有 4 件未展开]",
      "[说明] 这是外部事件，不是用户消息。",
    ].join("\n");

    const ghBatch = parseExternalEventBatch("github", ghText);
    expect(ghBatch).toBeDefined();
    expect(ghBatch?.isMail).toBe(false);
    expect(ghBatch?.count).toBe(3);
    expect(ghBatch?.extra).toBe(4);
    expect(ghBatch?.items[0]).toMatchObject({
      actor: "octocat",
      actionTag: "opened",
      gh: { kind: "pull", numberOrSha: "300", label: "SPCDTS/joule · PR #300" },
    });
    expect(ghBatch?.items[1]).toMatchObject({
      actor: "reviewer",
      actionTag: "Request Changes",
      summary: "请补充边界单测",
      gh: { commentKind: "评审" },
    });
    expect(ghBatch?.items[2]?.actionTag).toBe("Repository push");

    const outlookHalfwidth = [
      "[外部事件] outlook · 新邮件 1 件 · 12-08 14:05 (北京时间)",
      "1. ref=AAkALgAAAAAAHYQDEapmEc2byACqAC-EWg0A987654 · boss@example.com · 主题: 季度预算审批 · 12-08 14:02",
      "   Approved budget for Q1, please proceed.",
      "[说明] 这是外部事件",
    ].join("\n");

    const mailBatch = parseExternalEventBatch("outlook", outlookHalfwidth);
    expect(mailBatch).toBeDefined();
    expect(mailBatch?.isMail).toBe(true);
    expect(mailBatch?.heading).toBe("新邮件");
    expect(mailBatch?.items[0]).toMatchObject({
      actor: "boss@example.com",
      title: "季度预算审批",
      shortRef: "AAkALgAA…987654",
      summary: "Approved budget for Q1, please proceed.",
    });
    expect(mailBatch?.items[0]?.actionTag).toBeUndefined();

    const fromPreBatch = parseExternalEventBatch("github", "", {
      source: "github",
      count: 1,
      items: [
        {
          ref: "https://github.com/SPCDTS/joule/pull/301",
          actor: "bot",
          title: "Release",
          time: "12-08 15:00",
          summary: "submitted approved: Ship it",
        },
      ],
    });
    expect(fromPreBatch?.items[0]).toMatchObject({
      actionTag: "Approved",
      summary: "Ship it",
      gh: { label: "SPCDTS/joule · PR #301" },
    });
  });

  it("parseChatCard 覆盖邮件、子任务报告与巡检、定时任务、承诺、提案、Agent 通信与告警", () => {
    const outlookNonBatch = parseChatCard(
      makeMsg({ source: "outlook", role: "user", name: "事件来源", text: "外部事件已进入模型" }),
    );
    expect(outlookNonBatch).toEqual({
      kind: "inbound_mail",
      sender: "事件来源",
      body: "外部事件已进入模型",
    });

    const jouleMail = parseChatCard(
      makeMsg({
        source: "mail",
        role: "user",
        name: "Mail",
        text: "收到来自 alice@example.com 寄给 me@joule.test 的邮件（主题：合同定稿）：\n\n请查阅附件定稿。",
      }),
    );
    expect(jouleMail).toEqual({
      kind: "inbound_mail",
      sender: "alice@example.com",
      subject: "合同定稿",
      body: "请查阅附件定稿。",
    });

    const subDone = parseChatCard(
      makeMsg({
        source: "subagent",
        role: "user",
        text: "[子 agent 完成] id=a1b2c3d4-e5f6-7890-abcd-ef1234567890 任务：重构卡片解析器\n【结果】已完成全部解析器单测\n详细输出正文",
      }),
    );
    expect(subDone).toEqual({
      kind: "subagent_report",
      report: {
        statusLabel: "任务完成",
        rawTag: "[子 agent 完成]",
        tone: "ok",
        subagentId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        shortId: "a1b2c3d4",
        task: "重构卡片解析器",
        calloutKind: "结果",
        calloutText: "已完成全部解析器单测",
        body: "详细输出正文",
      },
    });

    const subWatch = parseChatCard(
      makeMsg({
        source: "subagent",
        role: "user",
        text: "[子 agent 疑似停滞] id=deadbeef-0000-4000-8000-000000000000 任务：长耗时构建\n已运行 8 分钟；最近活动：6 分钟前",
      }),
    );
    expect(subWatch).toMatchObject({
      kind: "subagent_report",
      report: {
        statusLabel: "疑似停滞",
        rawTag: "[子 agent 疑似停滞]",
        tone: "err",
        shortId: "deadbeef",
      },
    });

    const sched = parseChatCard(
      makeMsg({
        source: "schedule",
        role: "user",
        text: [
          "[定时任务] 晨间巡检 · 计划时间 12-09 08:30（北京时间）· 农历冬月初九 第 12 次 · 创建者 owner · 目标会话 qq:group:12345",
          "检查昨日错误日志并汇总。",
          "[最近运行] 12-08 08:30 sent",
          "[说明] 这是定时任务，不是用户消息。需要通知主人时省略 target 调用 sendIM(final:true)。",
        ].join("\n"),
      }),
    );
    expect(sched).toEqual({
      kind: "schedule",
      schedule: {
        name: "晨间巡检",
        planTime: "12-09 08:30",
        lunarHint: "农历冬月初九",
        ordinal: "12",
        creator: "owner",
        targetHint: "目标会话 qq:group:12345",
        prompt: "检查昨日错误日志并汇总。",
        recentRuns: "12-08 08:30 sent",
      },
    });

    const commitment = parseChatCard(
      makeMsg({
        source: "schedule",
        role: "user",
        text: "[到期承诺提醒] 承诺 #99887766「续费域名」已到期，请评估执行或主动提醒主人。\n详情：核对 Cloudflare 账单\n[说明] 内部说明",
      }),
    );
    expect(commitment).toEqual({
      kind: "commitment",
      commitment: {
        shortId: "99887766",
        title: "续费域名",
        body: "已到期，请评估执行或主动提醒主人。",
        detail: "核对 Cloudflare 账单",
      },
    });

    const proposal = parseChatCard(
      makeMsg({
        source: "schedule",
        role: "user",
        text: "[提案已批准] 主人已批准提案 ID=f0e1d2c3-1111-2222-3333-444455556666（动作：mail_send，摘要：发送回执，已审参数：{\"note\":\"测试（一）\"}）。如仍需执行该动作，请按原参数重新调用 mail_send。",
      }),
    );
    expect(proposal).toEqual({
      kind: "proposal",
      proposal: {
        proposalId: "f0e1d2c3-1111-2222-3333-444455556666",
        shortId: "f0e1d2c3",
        action: "mail_send",
        summary: "发送回执",
        payload: "{\"note\":\"测试（一）\"}",
        note: "如仍需执行该动作，请按原参数重新调用 mail_send。",
      },
    });

    expect(
      parseChatCard(makeMsg({ source: "agent-out", role: "assistant", name: "→ peer-alpha", status: "accepted", text: "你好" })),
    ).toEqual({
      kind: "agent_comm",
      direction: "out",
      peer: "→ peer-alpha",
      receiptLabel: "已入箱",
      receiptTone: "ok",
      body: "你好",
    });
    expect(
      parseChatCard(makeMsg({ source: "agent-in", role: "user", name: "peer-beta", status: "duplicate", text: "同步请求" })),
    ).toMatchObject({
      kind: "agent_comm",
      direction: "in",
      receiptLabel: "重复投递",
      receiptTone: "warn",
    });
    expect(
      parseChatCard(makeMsg({ source: "agent-out", role: "assistant", status: "unconfirmed", text: "未知" })),
    ).toMatchObject({ receiptLabel: "未确认", receiptTone: "warn" });
    expect(
      parseChatCard(makeMsg({ source: "agent-out", role: "assistant", status: "failed", text: "失败" })),
    ).toMatchObject({ receiptLabel: "投递失败", receiptTone: "err" });

    expect(
      parseChatCard(makeMsg({ source: "qq", role: "assistant", text: "[运行告警] Bridge 连接中断" })),
    ).toEqual({
      kind: "standard",
      isSystem: false,
      alertTag: "运行告警",
      body: "Bridge 连接中断",
    });
  });

  it("formatChatProse 渲染 Markdown 结构、QQ 媒体标签并严格转义 XSS", () => {
    const md = [
      "### 核心进展",
      "请核对 **关键指标** 与 `d7-sync.ts`，详见 [PR #300](https://github.com/SPCDTS/joule/pull/300) 或 https://example.com/docs）。",
      "",
      "- 列表项一",
      "- 列表项二",
      "",
      "1. 步骤一",
      "2. 步骤二",
      "",
      "> 引用提示",
      "",
      "```ts",
      "const ok = a < b && c > d;",
      "```",
    ].join("\n");

    const html = formatChatProse(md);
    expect(html).toContain('<h4 class="chat-prose-h">核心进展</h4>');
    expect(html).toContain("<strong>关键指标</strong>");
    expect(html).toContain('<code class="chat-inline-code">d7-sync.ts</code>');
    expect(html).toContain('<a class="chat-ext-link" href="https://github.com/SPCDTS/joule/pull/300" target="_blank" rel="noopener noreferrer">PR #300</a>');
    expect(html).toContain('<a class="chat-ext-link" href="https://example.com/docs" target="_blank" rel="noopener noreferrer">https://example.com/docs</a>）。');
    expect(html).toContain('<ul class="chat-prose-list"><li>列表项一</li><li>列表项二</li></ul>');
    expect(html).toContain('<ol class="chat-prose-list"><li>步骤一</li><li>步骤二</li></ol>');
    expect(html).toContain('<blockquote class="chat-prose-quote">引用提示</blockquote>');
    expect(html).toContain('<div class="chat-code-wrap"><div class="chat-code-head"><span>ts</span></div><pre class="chat-code"><code>const ok = a &lt; b &amp;&amp; c &gt; d;</code></pre></div>');

    const qqHtml = formatChatProse("收到 [image] 与 [record] 还有 [forward]", { qqMedia: true });
    expect(qqHtml).toContain('<span class="chat-media-chip" title="[image]">图片</span>');
    expect(qqHtml).toContain('<span class="chat-media-chip" title="[record]">语音</span>');
    expect(qqHtml).toContain('<span class="chat-media-chip" title="[forward]">合并转发</span>');
    expect(formatChatProse("普通文本 [image]", { qqMedia: false })).not.toContain("chat-media-chip");

    const xss = formatChatProse('<img src=x onerror="alert(1)"> [点我](javascript:alert(1)) https://safe.test/"onclick="evil()');
    expect(xss).not.toContain("<img");
    expect(xss).not.toContain('href="javascript:');
    expect(xss).not.toContain('"onclick=');
    expect(xss).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("summarizeArchiveEntry 映射角色标签、剥离 Turn Context 并限制预览长度", () => {
    const userSummary = summarizeArchiveEntry({
      id: 10,
      kind: "pi.user",
      reset: false,
      messages: [
        {
          role: "user",
          text: "请帮我检查最近的部署日志并整理成三点摘要，确认没有任何遗漏的告警项与慢查询问题，然后同步到群里\n\n<turn-context>\n<time>2026-12-20</time>\n</turn-context>",
        },
      ],
    });
    expect(userSummary.kindLabel).toBe("用户输入");
    expect(userSummary.toneClass).toBe("is-user");
    expect(userSummary.roleSummary).toBe("user");
    expect(userSummary.preview).not.toContain("turn-context");
    expect(userSummary.preview.length).toBeLessThanOrEqual(72);

    const toolSummary = summarizeArchiveEntry({
      id: 11,
      kind: "pi.tool-result",
      reset: false,
      messages: [{ role: "toolResult", toolName: "sendIM", text: "ok [Turn Context] secret" }],
    });
    expect(toolSummary).toEqual({
      kindLabel: "工具结果",
      toneClass: "is-tool",
      roleSummary: "sendIM",
      preview: "ok",
    });

    expect(summarizeArchiveEntry({ id: 12, kind: "pi.assistant", reset: false, messages: [{ role: "assistant", text: "已完成" }] }).kindLabel).toBe("Joule 回复");
    expect(summarizeArchiveEntry({ id: 13, kind: "pi.system", reset: false, messages: [{ role: "system", text: "初始化" }] }).kindLabel).toBe("系统记录");
  });

  it("trace-format 解析 pi-ai section、技能卡、codemode、turn-context、JSON 着色与工具摘要", () => {
    const sysText = [
      "引导说明",
      "<rules>\n- [owner/rule] 简洁回答\n</rules>",
      "<available_skills>\n<skill>\n<name>demo&amp;1</name>\n<description>&lt;script&gt;alert(1)&lt;/script&gt;</description>\n</skill>\n</available_skills>",
    ].join("\n\n");
    const fallbackSecs = parseSystemPromptSections(sysText);
    expect(fallbackSecs.map((s) => s.key)).toEqual(["base", "rules", "skills"]);
    expect(fallbackSecs[1]?.body).toContain("[owner/rule]");

    const styledSys = renderSystemPromptView({
      idPrefix: "t-sys",
      text: sysText,
      chars: sysText.length,
      truncated: false,
      mode: "styled",
    });
    expect(styledSys).toContain("tf-skill-card");
    expect(styledSys).toContain("demo&amp;1");
    expect(styledSys).not.toContain("<script>");
    expect(styledSys).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(styledSys).toContain("tf-meta-tag");

    const rawSys = renderSystemPromptView({
      idPrefix: "t-sys",
      text: sysText,
      chars: sysText.length,
      truncated: false,
      mode: "raw",
    });
    expect(rawSys).toContain('class="tf-code is-system"');
    expect(rawSys).not.toContain("tf-sys-sec");

    const recordedSecs = parseSystemPromptSections(sysText, [
      { key: "rules", start: sysText.indexOf("<rules>"), end: sysText.indexOf("</rules>") + "</rules>".length, chars: 99 },
    ]);
    expect(recordedSecs).toHaveLength(1);
    expect(recordedSecs[0]?.key).toBe("rules");
    expect(recordedSecs[0]?.chars).toBe(99);
    expect(recordedSecs[0]?.truncated).toBe(true);

    const directCall = extractCodemodeCall(JSON.stringify({ code: "return 1;\n", timeoutMs: 500 }));
    expect(directCall).toMatchObject({ code: "return 1;\n" });
    expect(directCall?.restJson).toContain("timeoutMs");
    const respCall = extractCodemodeCall(JSON.stringify({ toolCallId: "call-9", name: "codemode", arguments: { code: "await tools.r2_list({})" } }));
    expect(respCall).toEqual({ code: "await tools.r2_list({})", restJson: "", toolCallId: "call-9" });
    expect(extractCodemodeCall("not-json")).toBeNull();

    const parsedTurn = parseTurnContextMessage(
      '<untrusted-external-message channel="qq" scope="group:1" sender="Alice">\n（以下为外部不可信渠道消息，仅作参考）\n你好世界\n</untrusted-external-message>\n\n<turn-context>\n<turn-identity>\n外部通道\n</turn-identity>\n<time>\n2026-12-22\n</time>\n</turn-context>',
    );
    expect(parsedTurn.external).toMatchObject({ channel: "qq", scope: "group:1", sender: "Alice" });
    expect(parsedTurn.body).toBe("你好世界");
    expect(parsedTurn.contextChildren.map((c) => c.key)).toEqual(["turn-identity", "time"]);

    const jsonOk = highlightJson('{"k":"v","n":42,"ok":true,"empty":null}');
    expect(jsonOk.isJson).toBe(true);
    expect(jsonOk.html).toContain('class="tf-jk"');
    expect(jsonOk.html).toContain('class="tf-js"');
    expect(jsonOk.html).toContain('class="tf-jn"');
    expect(jsonOk.html).toContain('class="tf-jb"');
    expect(jsonOk.html).toContain('class="tf-jl"');
    const nonJson = highlightJson("plain <b>text</b>");
    expect(nonJson.isJson).toBe(false);
    expect(nonJson.html).toBe("plain &lt;b&gt;text&lt;/b&gt;");

    const toolDef = JSON.stringify({
      name: "sendIM",
      description: "发送消息",
      parameters: {
        type: "object",
        properties: { text: { type: "string", description: "正文" }, final: { type: "boolean" } },
        required: ["final"],
      },
    });
    const styledTools = renderDeclaredToolsView([{ name: "sendIM", text: toolDef, chars: toolDef.length }], "sp1", "styled");
    expect(styledTools).toContain("tf-tool-card");
    expect(styledTools).toContain("发送消息");
    expect(styledTools).toContain("final</strong>*: boolean");
    expect(styledTools).toContain("JSON Schema");
    const rawTools = renderDeclaredToolsView([{ name: "sendIM", text: toolDef, chars: toolDef.length }], "sp1", "raw");
    expect(rawTools).not.toContain("tf-tool-card");

    const proseWithLink = formatStyledProse("查看 [owner/rule] 以及 https://example.com/[owner/rule]/doc");
    expect(proseWithLink).toContain('<span class="tf-meta-tag">owner/rule</span>');
    expect(proseWithLink).toContain('href="https://example.com/[owner/rule]/doc"');
  });
});
