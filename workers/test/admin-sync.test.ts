import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_CSRF_HEADER, api, writeToken } from "../browser/api";
import { createInitialState, type D7State } from "../browser/d7-state";
import { createD7Sync } from "../browser/d7-sync";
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
  const sync = createD7Sync(state, {
    getOpenModule: () => currentMod,
    renderOpenModule: () => {},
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
  return { state, sync, toasts, calls, getHudCommit: () => hudCommit, setOpenModule: (m: string | null) => { currentMod = m; } };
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

  it("登录立即写入完整 SHA，首屏只请求核心接口，打开记忆模块才按需读取承诺", async () => {
    const sha = "1234567890abcdef1234567890abcdef12345678";
    const probe = Promise.withResolvers<Response>(), health = Promise.withResolvers<Response>(), overview = Promise.withResolvers<Response>();
    const { sync, state, calls, getHudCommit, setOpenModule } = setupHarness(null, key => {
      if (key === "POST /admin/session") return Response.json({ ok: true, session: "same-id", commit: sha });
      if (key === "GET /admin/session") return probe.promise;
      if (key === "GET /admin/health") return health.promise;
      if (key === "GET /admin/overview") return overview.promise;
      if (key === "GET /admin/skills") return new Response("down", { status: 503 });
      if (key === "GET /admin/mind/commitments") return Response.json({ commitments: [{ id: "c1", title: "按时交付", status: "active" }] });
      if (key.startsWith("GET /admin/mind/memories")) return Response.json({ items: [], page: 1, total: 0, limit: 10 });
      if (key === "GET /admin/mind/overview") return Response.json({ self: {}, owner: {}, counts: {} });
      if (key === "GET /admin/mind/people") return Response.json({ people: [] });
      if (key === "GET /admin/skill-runtime") return Response.json({ skills: [] });
      if (key === "GET /admin/persona") return Response.json({ text: "", revision: "r1" });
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
      state.memory.subtab = "commitments";
      await sync.loadModuleData("memory");
      expect(state.memory.commitments.map(c => c.title)).toContain("按时交付");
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

  it("总览直接填充六域与可见性精确计数，记忆筛选仅请求单接口，支持跨年承诺编辑重开与联系人合并解绑", async () => {
    const due2027 = Date.UTC(2027, 0, 15, 1, 30);
    let savedCommitmentBody: Record<string, unknown> | null = null;
    let mergeBody: Record<string, unknown> | null = null;
    let unlinkBody: Record<string, unknown> | null = null;
    const mindOverviewPayload = {
      self: { name: "Joule", persona: "独立个人助手", boundaries: "信息墙", style: "克制" },
      owner: { summary: "工程师画像", preferences: "结论先行" },
      counts: { people: 2, memories: 245, commitmentsActive: 1, inboxUnread: 1, proposalsPending: 2, conversations: 3 },
      byDomain: { self: 5, owner: 80, person: 20, world: 30, project: 105, commitment: 5 },
      byVisibility: { owner_private: 215, shared_with_person: 25, public_self: 5 },
      byKind: { fact: 160, preference: 40, rule: 25, episode: 20 },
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
            kind: "rule",
            text: "源码禁止写注释",
            subjectPersonId: null,
            sourceThread: "owner",
            author: "dashboard",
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
      if (key === "GET /admin/mind/commitments") {
        return Response.json({
          commitments: [{ id: "c-2027", title: "跨年域名续费", detail: "核对账单", status: "done", dueAt: due2027 }],
        });
      }
      if (key === "GET /admin/skills") return Response.json({ skills: [] });
      if (key === "GET /admin/skill-runtime") return Response.json({ skills: [] });
      if (key === "GET /admin/persona") return Response.json({ text: "", revision: "r1" });
      if (key === "PUT /admin/mind/commitments/c-2027") {
        savedCommitmentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return Response.json({ id: "c-2027", title: "跨年域名续费", detail: "核对账单", status: "done", dueAt: due2027 });
      }
      if (key === "POST /admin/mind/commitments/c-2027/reopen") return Response.json({ id: "c-2027", status: "active" });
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
      expect(state.memory.domains.find(d => d.id === "project")?.count).toBe(105);
      expect(state.memory.commitments[0]?.dueAt).toBe("2027-01-15 09:30");

      calls.length = 0;
      state.memory.kindFilter = "rule";
      state.memory.statusFilter = "forgotten";
      await sync.loadMemoryEntries();
      expect(calls.map(c => c.key)).toEqual(["GET /admin/mind/memories?status=forgotten&page=1&limit=10&kind=rule"]);
      expect(state.memory.items[0]?.forgottenReason).toBe("superseded");

      await sync.saveCommitment({ title: "跨年域名续费", detail: "核对账单", dueAtRaw: state.memory.commitments[0]!.dueAt }, "c-2027");
      expect(savedCommitmentBody).toEqual({ title: "跨年域名续费", detail: "核对账单", dueAt: due2027 });
      await sync.reopenCommitment("c-2027");
      expect(calls.some(c => c.key === "POST /admin/mind/commitments/c-2027/reopen")).toBe(true);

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
});
