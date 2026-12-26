import { abortAllDurableObjects, env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { AlertStore } from "../src/alerts";
import { ADMIN_CSRF_HEADER, ADMIN_SESSION_MAX_AGE_S, issueAdminSession } from "../src/auth";
import { ADMIN_ASSET_PATHS, ADMIN_AUTH_PRELOAD_PATHS, ADMIN_ENTRY_PATH, ADMIN_PRELOAD_PATHS, JOULE_PNG_PATH, LANDING_JS_PATH } from "../src/admin/app.generated";
import { threadView } from "../src/admin/read-views";
import { BridgeDO } from "../src/bridge";
import { CloudflareGrant } from "../src/cloudflare/cloudflare";
import { CloudflareManagement } from "../src/cloudflare/cloudflare-management";
import { DeliveryStore } from "../src/delivery";
import { MODEL_PROVIDERS } from "../src/models";
import { RegistryDO } from "../src/registry";
import type { Settings, SettingsSnapshot } from "../src/settings";
import { TokenVault } from "../src/shared/crypto";
import { sha256Bytes } from "../src/shared/hash";
import worker from "../src/index";
import { TEST_STORE_KEY, TOKEN, action, adminEnv, connect, input, login, fakeRemote, reply, scriptedModel } from "./helpers";

function admin(method: string, path: string, body?: unknown, token: string | null = TOKEN) {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(new Request(`https://test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), { ...env, ADMIN_TOKEN: TOKEN });
}

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) try { s.close(); } catch {}
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function adminJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await admin(method, path, body);
  if (!res.ok) throw new Error(`admin ${method} ${path} -> ${res.status}: ${await res.text()}`);
  return res.json<T>();
}

function mockFaux(handler: FauxResponseFactory) {
  const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
  const respond: FauxResponseFactory = async (...args) => { faux.setResponses([respond]); return handler(...args); };
  faux.setResponses([respond]);
  vi.spyOn(MODEL_PROVIDERS.faux, "create").mockReturnValue(faux.provider);
}

describe("admin routes, session, settings, alerts and web chat", () => {
  it("guards admin data routes, serves strict-CSP landing/admin bundles with SSR cookie hint, and enforces CSRF/cookie session", async () => {
    for (const tok of [null, "", "wrong", "t"]) expect((await admin("GET", "/admin/overview", undefined, tok)).status).toBe(401);
    expect((await worker.fetch(new Request("https://test/admin/settings", { headers: { Authorization: `Bearer ${TOKEN}` } }), { ...env, ADMIN_TOKEN: undefined })).status).toBe(401);
    expect((await admin("GET", "/admin/unknown")).status).toBe(404);

    const staticFetch = (p: string, headers?: HeadersInit) => env.STATIC_ASSETS!.fetch(new Request(`https://test${p}`, headers ? { headers } : undefined));
    const landingRes = await staticFetch("/");
    expect(landingRes.status).toBe(200);
    expect(landingRes.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect((await staticFetch("/", { "If-None-Match": landingRes.headers.get("etag")! })).status).toBe(304);

    const adminRes = await admin("GET", "/admin/", undefined, null);
    expect(adminRes.status).toBe(200);
    const unauthLink = adminRes.headers.get("link") ?? "";
    expect(unauthLink).toContain(`<${ADMIN_ENTRY_PATH}>; rel=modulepreload; as=script`);
    expect(unauthLink).not.toContain(JOULE_PNG_PATH);
    const unauthHtml = await adminRes.clone().text();
    for (const preload of ADMIN_PRELOAD_PATHS) expect(unauthHtml).toContain(preload);
    for (const authPreload of ADMIN_AUTH_PRELOAD_PATHS) {
      expect(unauthLink).not.toContain(authPreload);
      expect(unauthHtml).not.toContain(authPreload);
    }
    let preloadBytes = 0;
    for (const preload of new Set([ADMIN_ENTRY_PATH, ...ADMIN_PRELOAD_PATHS])) {
      const js = await (await staticFetch(preload)).text();
      preloadBytes += Buffer.byteLength(js, "utf8");
      expect(js).not.toContain("ui-tabs-list");
    }
    expect(preloadBytes).toBeLessThan(80 * 1024);
    for (const removed of ["/landing.js", "/admin/app.js", "/joule.png"]) expect((await staticFetch(removed)).status).toBe(404);

    const pngRes = await staticFetch(JOULE_PNG_PATH);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    const entryJs = await (await staticFetch(ADMIN_ENTRY_PATH)).text();
    expect(entryJs.length).toBeGreaterThan(200);
    for (const p of [LANDING_JS_PATH, ...ADMIN_ASSET_PATHS]) {
      const code = await (await staticFetch(p)).text();
      expect(code).not.toContain("TypeBox");
      expect(code).not.toContain("uri_reference");
      for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "localStorage", "document.cookie"]) expect(code).not.toContain(sink);
    }

    const ticket = issueAdminSession(TOKEN).ticket;
    const authedAdminRes = await worker.fetch(new Request("https://test/admin/", { headers: { Cookie: `__Host-joule_admin=${ticket}`, "Sec-Fetch-Site": "same-origin" } }), { ...env, ADMIN_TOKEN: TOKEN });
    const authedAdminHtml = await authedAdminRes.text();
    const authedAdminLink = authedAdminRes.headers.get("link") ?? "";
    expect(authedAdminHtml).toContain('data-session-hint="1"');
    expect(authedAdminLink).not.toContain(JOULE_PNG_PATH);
    expect(ADMIN_AUTH_PRELOAD_PATHS.length).toBeGreaterThan(0);
    for (const preload of [...ADMIN_PRELOAD_PATHS, ...ADMIN_AUTH_PRELOAD_PATHS]) {
      expect(authedAdminLink).toContain(`<${preload}>; rel=modulepreload; as=script`);
      expect(authedAdminHtml).toContain(`<link rel="modulepreload" href="${preload}">`);
    }
    for (const lazyPrefix of ["chat-", "mcp-", "memory-", "events-", "cron-", "sandbox-", "model-", "usage-", "proposals-", "qq-", "diag-"]) {
      expect(authedAdminLink).not.toContain(`/admin/chunks/${lazyPrefix}`);
      expect(authedAdminHtml).not.toContain(`/admin/chunks/${lazyPrefix}`);
    }
    const crossSiteRes = await worker.fetch(new Request("https://test/admin/", { headers: { Cookie: `__Host-joule_admin=${ticket}`, "Sec-Fetch-Site": "cross-site" } }), { ...env, ADMIN_TOKEN: TOKEN });
    const crossSiteHtml = await crossSiteRes.text();
    expect(crossSiteHtml).not.toContain("data-session-hint");
    for (const authPreload of ADMIN_AUTH_PRELOAD_PATHS) expect(crossSiteHtml).not.toContain(authPreload);

    const commit = "0123456789abcdef0123456789abcdef01234567";
    const aEnv = { ...env, JOULE_COMMIT: commit as typeof env.JOULE_COMMIT, ADMIN_TOKEN: TOKEN, NAPCAT_TOKEN: TOKEN };
    const getSession = (headers: Record<string, string>) => worker.fetch(new Request("https://test/admin/session", {
      headers: { [ADMIN_CSRF_HEADER]: "1", ...headers },
    }), aEnv);
    for (const denied of [await getSession({}), await getSession({ Authorization: "Bearer wrong" })]) {
      expect(denied.status).toBe(401);
      expect(await denied.text()).toBe("unauthorized");
    }
    expect(await (await getSession({ Authorization: `Bearer ${TOKEN}` })).json()).toEqual({ ok: true, session: "bearer", commit });
    expect((await worker.fetch(new Request("https://test/admin/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: TOKEN }) }), aEnv)).status).toBe(403);
    expect((await worker.fetch(new Request("https://test/admin/session", { method: "POST", headers: { "Content-Type": "application/json", [ADMIN_CSRF_HEADER]: "1", Origin: "https://evil.example" }, body: JSON.stringify({ token: TOKEN }) }), aEnv)).status).toBe(403);
    const bad = await worker.fetch(new Request("https://test/admin/session", { method: "POST", headers: { "Content-Type": "application/json", [ADMIN_CSRF_HEADER]: "1" }, body: JSON.stringify({ token: "wrong" }) }), aEnv);
    expect(bad.status).toBe(401);
    expect(await bad.text()).toBe("unauthorized");
    expect(bad.headers.get("Set-Cookie")).toContain("Max-Age=0");

    const loginRes = await worker.fetch(new Request("https://test/admin/session", {
      method: "POST", headers: { "Content-Type": "application/json", [ADMIN_CSRF_HEADER]: "1", Origin: "https://test", "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ token: TOKEN }),
    }), aEnv);
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const session = await loginRes.json();
    expect(session).toEqual({ ok: true, session: expect.any(String), commit });
    expect(await (await getSession({ Cookie: cookie })).json()).toEqual(session);
    const old = issueAdminSession(TOKEN, Date.now() - 16 * 86400_000);
    const renewed = await getSession({ Cookie: `__Host-joule_admin=${old.ticket}` });
    expect(await renewed.json()).toEqual({ ok: true, session: expect.any(String), commit });
    expect(renewed.headers.has("Set-Cookie")).toBe(true);
    expect(loginRes.headers.get("Set-Cookie")).toContain(`Max-Age=${ADMIN_SESSION_MAX_AGE_S}`);
    expect((await worker.fetch(new Request("https://test/admin/overview", { headers: { Cookie: cookie, [ADMIN_CSRF_HEADER]: "1" } }), aEnv)).status).toBe(200);
    expect((await worker.fetch(new Request("https://test/admin/session", { method: "DELETE", headers: { Cookie: cookie, [ADMIN_CSRF_HEADER]: "1" } }), aEnv)).headers.get("Set-Cookie")).toContain("Max-Age=0");
  });

  it("manages settings CAS, pushes group triggers to live Bridge, checks alerts/deliveries pagination, and handles 500 redaction", async () => {
    const initial = await adminJson<SettingsSnapshot>("GET", "/admin/settings");
    const updated: Settings = { ...initial.value, groupTrigger: "mention_or_reply", extractNamespaces: ["owner", "group:200000001"] };
    const saved = await adminJson<SettingsSnapshot & { applied: boolean }>("PUT", "/admin/settings", { value: updated, expectedRevision: initial.revision });
    expect(saved.applied).toBe(true);
    expect((await admin("PUT", "/admin/settings", { value: initial.value, expectedRevision: initial.revision })).status).toBe(409);
    expect((await admin("PUT", "/admin/settings", { value: { ...updated, allowGroups: ["1234"] }, expectedRevision: saved.revision })).status).toBe(400);

    // Owner-in-group does not enqueue; external QQ group & owner private messages enqueue for extraction
    const ownerDo = env.THREAD.getByName("owner");
    expect(await ownerDo.submit(input(0, "主人在群里说话".repeat(10), 10000001, 200000001, true))).toEqual({ status: "done" });
    expect((await threadView(env, "owner").stats()).memory.extractQueue).toBe(0);
    expect(await ownerDo.submit(input(1, "本群偏好".repeat(25), 10000004, 200000001, true))).toEqual({ status: "done" });
    expect((await threadView(env, "owner").stats()).memory.extractQueue).toBe(1);
    expect(await ownerDo.submit(input(2, "主人偏好".repeat(25), 10000001))).toEqual({ status: "done" });
    expect((await threadView(env, "owner").stats()).memory.extractQueue).toBe(2);

    const reg = env.REGISTRY.getByName("main");
    const at = Date.now();
    await runInDurableObject(env.BRIDGE.getByName("napcat"), (_i, s) => {
      const store = new DeliveryStore(s.storage);
      for (let i = 0; i < 11; i++) {
        const id = "d-" + String(i).padStart(2, "0");
        store.create({ id, operationAt: at, runId: "r", target: { kind: "private", userId: "10000003" }, text: "x" }, at);
        store.settle(id, "sent", "msg-" + i);
      }
    });
    const d1 = await adminJson<{ deliveries: { id: string }[]; next?: string }>("GET", "/admin/deliveries");
    expect(d1.deliveries).toHaveLength(10);
    const d2 = await adminJson<{ deliveries: { id: string }[] }>("GET", "/admin/deliveries?cursor=" + encodeURIComponent(d1.next!));
    expect(d2.deliveries.length).toBeGreaterThanOrEqual(1);
    expect((await admin("POST", "/admin/deliveries/missing/reconcile")).status).toBe(404);

    await reg.recordAlert({ kind: "qq_disconnect", scope: "bridge", origin: "qq", episode: "ep-1", message: "断连" });
    const repeated = await reg.recordAlert({ kind: "qq_disconnect", scope: "bridge", origin: "qq", episode: "ep-1", message: "复发" });
    expect(repeated.occurrences).toBe(2);
    expect((await adminJson<{ alert: { status: string } }>("POST", `/admin/alerts/${encodeURIComponent(repeated.id)}/ack`)).alert.status).toBe("acked");
    expect((await adminJson<{ alert: { status: string } }>("POST", `/admin/alerts/${encodeURIComponent(repeated.id)}/resolve`)).alert.status).toBe("resolved");

    const { socket, frames } = await connect(sockets);
    const echoFrame = await action(frames, 0, "send_private_msg");
    reply(socket, echoFrame.echo);
    await reg.recordAlert({ kind: "qq_disconnect", scope: "bridge", origin: "qq", episode: "ep-2", message: "断连2" });
    await reg.resolveAlert("qq_disconnect", "bridge", "qq", { notifyRecovery: true, episode: "recovered:ep-2", summary: "QQ 连接已恢复" });
    const nf = await action(frames, 1, "send_private_msg");
    expect(nf.params.message?.[0]?.data.text).toContain("[恢复通知]");
    reply(socket, nf.echo);

    // OAuth model_auth auto-close & re-open + 500 redaction
    const l1 = await reg.credentialAcquire("openai-codex");
    await reg.credentialSettle("openai-codex", l1.lease, l1.updatedAt, { type: "oauth", access: "a1", refresh: "r1", expires: at + 3600_000 });
    const l2 = await reg.credentialAcquire("openai-codex");
    await reg.credentialSettle("openai-codex", l2.lease, l2.updatedAt, undefined, { at, kind: "http", status: 401, format: "json", oauthCode: "invalid_grant", challenge: false });
    expect(await reg.activeAlertCount()).toBe(1);
    const l3 = await reg.credentialAcquire("openai-codex");
    await reg.credentialSettle("openai-codex", l3.lease, l3.updatedAt, { type: "oauth", access: "a2", refresh: "r2", expires: at + 3600_000 });
    expect(await reg.activeAlertCount()).toBe(0);

    vi.spyOn(RegistryDO.prototype, "opsSettings").mockImplementation(() => { throw new Error("boom_secret"); });
    const fail = await admin("GET", "/admin/ops-settings");
    expect(fail.status).toBe(500);
    expect(await fail.json()).toEqual({ error: "internal" });
  });

  it("handles web chat, update_steps progress, Outlook event & model cards, and delta/index checks", async () => {
    const owner = env.THREAD.getByName("owner");
    mockFaux(ctx => {
      if (ctx.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("done");
      const last = ctx.messages.findLast(m => m.role === "user");
      const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
      if (text.includes("步骤")) return fauxAssistantMessage([
        fauxToolCall("update_steps", { steps: [{ title: "收集数据", status: "in_progress" }] }),
        fauxToolCall("sendIM", { text: "步进完成", final: true }),
      ], { stopReason: "toolUse" });
      if (text.includes("网页")) return fauxAssistantMessage(fauxToolCall("sendIM", { text: "记得海风", final: true }), { stopReason: "toolUse" });
      return fauxAssistantMessage("收到");
    });

    await owner.submit(input(1, "QQ 里的代号是海风", 10000001));
    const reqId = crypto.randomUUID();
    expect((await admin("POST", "/admin/threads/owner/chat", { requestId: reqId, text: "网页里继续" })).status).toBe(202);
    expect((await admin("POST", "/admin/threads/owner/chat", { requestId: reqId, text: "网页里继续" })).status).toBe(202);
    expect((await admin("POST", "/admin/threads/owner/chat", { requestId: reqId, text: "冲突" })).status).toBe(409);
    expect((await admin("POST", "/admin/threads/owner/chat", { requestId: crypto.randomUUID(), text: "  " })).status).toBe(400);
    expect((await admin("POST", "/admin/threads/ext%3Amail%3A0123456789abcdef/chat", { requestId: crypto.randomUUID(), text: "禁发" })).status).toBe(404);

    await expect.poll(async () => (await adminJson<{ messages: { role: string; text: string }[] }>("GET", "/admin/threads/owner/chat")).messages
      .some(m => m.role === "assistant" && m.text === "记得海风"), { timeout: 6_000 }).toBe(true);
    await runInDurableObject(owner, (_i, s) => {
      const webRow = s.storage.sql.exec<{ user_id: string }>("SELECT user_id FROM inbound WHERE message_id=?", `web:${reqId}`).one();
      expect(webRow.user_id).toBe("owner");
    });

    // update_steps progress endpoint + history + Outlook event & model answer cards
    await owner.submitWeb("owner", crypto.randomUUID(), "执行步骤任务");
    await expect.poll(async () => (await adminJson<{ messages: { text: string }[] }>("GET", "/admin/threads/owner/chat")).messages.some(m => m.text === "步进完成"), { timeout: 6_000 }).toBe(true);
    await owner.deliverEvent({
      kind: "event", messageId: "evt_outlook_chat_regression_1", selfId: "10000000", userId: "10000001", nickname: "",
      target: { kind: "private", userId: "10000001" },
      text: "[外部事件] outlook · 新邮件 1 件 · 12-08 13:26（北京时间）\n1. ref=msg-1 · alice@example.test · 主题：会议改期 · 12-08 13:25\n   改到下午三点\n[说明] 这是外部事件",
      routeText: "", time: Math.floor(Date.now() / 1000), mentionedSelf: false, replyToId: null, imageCount: 0,
    });
    await expect.poll(async () => {
      const msgs = (await adminJson<{ messages: { role: string; source: string; text: string; turnId: string | null }[] }>("GET", "/admin/threads/owner/chat")).messages;
      return msgs.some(m => m.role === "user" && m.source === "outlook" && m.text.includes("会议改期") && Boolean(m.turnId))
        && msgs.some(m => m.role === "assistant" && m.source === "model" && m.text === "收到" && Boolean(m.turnId));
    }, { timeout: 10_000 }).toBe(true);
    expect((await adminJson<{ entries: unknown[] }>("GET", "/admin/threads/owner/history")).entries.length).toBeGreaterThan(0);

    // Verify delta chat query + ensure EXPLAIN QUERY PLAN hits chat indexes (no full table SCAN on pi_entries/pi_submissions/events/messages)
    const fullChat = await adminJson<{ messages: { id: string; at: number }[]; revision: number }>("GET", "/admin/threads/owner/chat");
    const lastAt = fullChat.messages.at(-1)!.at, pendingWeb = `web:${reqId}`;
    const deltaChat = await adminJson<{ messages: { id: string }[]; delta: boolean }>("GET", `/admin/threads/owner/chat?after=${lastAt}&revision=${fullChat.revision}&pending=${encodeURIComponent(pendingWeb)}`);
    expect(deltaChat.delta).toBe(true);
    expect(deltaChat.messages.some(m => m.id === pendingWeb)).toBe(true);
    await runInDurableObject(owner, (_i, s) => {
      const plan = (q: string, ...args: unknown[]) => s.storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, ...args).toArray().map(r => r.detail).join(" | ");
      expect(plan("SELECT id FROM messages ORDER BY time DESC, id DESC LIMIT 100")).toContain("messages_time");
      expect(plan("SELECT rowid FROM events WHERE kind='agent_send' ORDER BY at DESC, rowid DESC LIMIT 100")).toContain("events_kind_at");
      expect(plan("SELECT message_id FROM inbound WHERE reply_channel='web' AND kind='message' ORDER BY received_at DESC, message_id DESC LIMIT 100")).toContain("inbound_web_recent");
      expect(plan("SELECT id FROM pi_entries e WHERE e.conversation_id=2 AND json_extract(e.record,'$.kind')='pi.user' ORDER BY json_extract(e.record,'$.model[0].timestamp') DESC, e.id DESC LIMIT 100")).toContain("chat_pi_entry_kind_time");
      expect(plan("SELECT 1 FROM pi_submissions s WHERE s.conversation_id=2 AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.entry')=1")).toContain("chat_pi_sub_entry");
      expect(plan("SELECT 1 FROM pi_submissions s WHERE s.conversation_id=2 AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.answer')=1")).toContain("chat_pi_sub_answer");
      expect(plan("SELECT 1 FROM pi_submissions s WHERE s.conversation_id=1 AND s.request_id='evt_1'")).toContain("pi_submissions_by_request");
    });
  });

  it("handles admin events/memory routes, stop, MCP logout, overview/health degradation, and schedules/skills CRUD", async () => {
    const owner = env.THREAD.getByName("owner");
    await owner.stats();

    await runInDurableObject(owner, (_i, s) => {
      s.storage.sql.exec("INSERT INTO events(at, kind, detail) VALUES (?, 'mcp_call', ?)", Date.now(), JSON.stringify({ server: "notion", tool: "a", result: "ok" }));
    });
    expect((await adminJson<{ events: { kind: string }[] }>("GET", "/admin/events?thread=owner&kind=mcp_call")).events).toHaveLength(1);
    expect((await admin("GET", "/admin/events?thread=../owner")).status).toBe(400);

    const m1 = await adminJson<{ id: string }>("POST", "/admin/mind/memories", { domain: "owner", visibility: "owner_private", subject: "CS2", text: "喜欢烟雾弹" });
    const memList = await adminJson<{ total: number; items: { id: string }[] }>("GET", "/admin/mind/memories");
    expect(memList.items.map(i => i.id)).toEqual([m1.id]);
    expect((await admin("POST", "/admin/mind/memories", { domain: "owner", visibility: "owner_private", text: "token=synthetic-only" })).status).toBe(400);
    expect(await adminJson("DELETE", `/admin/mind/memories/${m1.id}`)).toEqual({ status: "forgotten" });
    expect(await adminJson("POST", `/admin/mind/memories/${m1.id}/restore`)).toMatchObject({ id: m1.id, status: "active" });

    // Stop in-flight turn via admin + graceful overview/health degradation + MCP logout
    vi.restoreAllMocks();
    const { socket, frames } = await connect(sockets);
    const turn = (async () => owner.submit(input(1, "一", 10000004, 200000001, true)))();
    const pending = await action(frames);
    expect(await adminJson("POST", "/admin/threads/owner/stop")).toEqual({ stopped: true });
    reply(socket, pending.echo);
    expect(await turn).toEqual({ status: "failed" });

    fakeRemote(); await login();
    expect(await adminJson("POST", "/admin/mcp/notion/logout")).toEqual({ ok: true });
    expect((await admin("POST", "/admin/mcp/missing/logout")).status).toBe(400);

    vi.spyOn(BridgeDO.prototype, "status").mockRejectedValue(new Error("bridge_down"));
    vi.spyOn(RegistryDO.prototype, "modelStatus").mockRejectedValue(new Error("model_down"));
    const ov = await adminJson<{ threads: { key: string }[]; bridge: unknown; model: unknown }>("GET", "/admin/overview");
    expect(ov).toMatchObject({ bridge: { connected: false }, model: { unavailable: "status_unavailable" } });
    expect(ov.threads.some(t => t.key === "owner")).toBe(true);
    expect(await adminJson("GET", "/admin/health")).toMatchObject({ components: { bridge: "unavailable", model: "unavailable" } });
    expect((await admin("GET", "/admin/threads/owner/workspace")).status).not.toBe(404);
    expect((await admin("GET", "/admin/threads/bad..ns/workspace")).status).toBe(404);

    // Core Admin routes: /admin/requests, /admin/schedules*, /admin/skills*, /oauth/client-metadata.json
    expect((await adminJson<{ requests: unknown[] }>("GET", "/admin/requests?limit=10")).requests).toBeInstanceOf(Array);
    const sched = await adminJson<{ id: string }>("POST", "/admin/schedules", {
      name: "巡检", prompt: "检查状态", conversation: "owner", rule: { kind: "at", at: Date.now() + 3600_000 },
    });
    expect((await adminJson<{ id: string }[]>("GET", "/admin/schedules")).some(s => s.id === sched.id)).toBe(true);
    expect((await admin("PUT", `/admin/schedules/${sched.id}`, { name: "巡检2" })).status).toBe(200);
    expect((await admin("POST", `/admin/schedules/${sched.id}/pause`)).status).toBe(200);
    expect((await admin("POST", `/admin/schedules/${sched.id}/resume`)).status).toBe(200);
    expect((await admin("POST", `/admin/schedules/${sched.id}/delete`)).status).toBe(200);

    expect((await admin("PUT", "/admin/skills/helper", { markdown: "---\nname: helper\ndescription: 工具\n---\n步骤" })).status).toBe(200);
    expect((await adminJson<{ skills: { name: string }[] }>("GET", "/admin/skills")).skills.some(s => s.name === "helper")).toBe(true);
    expect((await admin("POST", "/admin/skills/helper/disable")).status).toBe(200);
    expect((await admin("POST", "/admin/skills/helper/enable")).status).toBe(200);
    expect((await admin("DELETE", "/admin/skills/helper")).status).toBe(200);

    const cimd = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/oauth/client-metadata.json`), env);
    expect(cimd.status).toBe(200);
    expect(await cimd.json()).toMatchObject({ client_id: `${env.PUBLIC_ORIGIN}/oauth/client-metadata.json`, token_endpoint_auth_method: "none" });

    // Deprecated non-owner thread routes & event queries are rejected
    expect((await admin("POST", "/admin/threads/group%3A200000001/stop")).status).toBe(404);
    expect((await admin("GET", "/admin/threads/work%3Aevents/subagents")).status).toBe(404);
    expect((await admin("GET", "/admin/threads/ext%3Amail%3A0123456789abcdef/workspace")).status).toBe(404);
    expect((await admin("GET", "/admin/events?thread=group:200000001")).status).toBe(400);

    // Inbound mail records origin === "mail" in turn timings
    await evictDurableObject(owner);
    scriptedModel([{ name: "", args: {} }]);
    expect(await owner.deliverMail({
      messageId: "mail:origin-check-1", text: "来信来源统计测试", sender: "alice@example.com",
      mailbox: "me@joule.test", mailId: "origin-check-1", subject: "Origin",
    })).toBe("accepted");
    await expect.poll(async () => {
      const turns = await env.REQUESTS.getByName("main").recentTurns("owner", 10);
      return turns.find(t => t.inputId === "mail:origin-check-1")?.origin;
    }, { timeout: 8_000 }).toBe("mail");
  });

  it("handles Cloudflare OAuth grant, single-shot management proposals, and admin guard", async () => {
    const base = env.PUBLIC_ORIGIN + "/admin/cloudflare";
    for (const p of ["/start", "/complete", "/changes/" + crypto.randomUUID() + "/approve"]) {
      expect((await worker.fetch(new Request(base + p, { method: "POST" }), adminEnv())).status).toBe(401);
    }
    const cb = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/admin/devices/cloudflare/callback?state=${"s".repeat(43)}&code=sample`), adminEnv());
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toMatch(/^\/admin\/#cloudflare\?/);

    const inst = { ...env, PUBLIC_ORIGIN: "https://agent.example.test", DEVICE_CLOUDFLARE_OAUTH_CLIENT_ID: "synthetic-client" };
    const target = { account: "a".repeat(32), zone: "e".repeat(32), domain: "example.test", token: "synthetic-access" };
    await runInDurableObject(env.REGISTRY.getByName("main"), async (_i, state) => {
      const grant = new CloudflareGrant(state.storage.sql, new TokenVault(TEST_STORE_KEY), inst);
      grant.initialize();
      const begin = new URL((await grant.start()).url), nonce = begin.searchParams.get("state")!;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (inp, init) => {
        const req = new Request(inp, init), u = new URL(req.url);
        if (u.pathname === "/oauth2/token") {
          const b = new URLSearchParams(await req.text());
          expect(sha256Bytes(b.get("code_verifier")!).toString("base64url")).toBe(begin.searchParams.get("code_challenge"));
          return Response.json({ token_type: "Bearer", access_token: target.token, refresh_token: "synthetic-refresh", expires_in: 3600, scope: "zone.read dns.write argotunnel.write" });
        }
        return Response.json({ success: true, result: [{ id: target.zone, name: target.domain, status: "active", account: { id: target.account } }] });
      });
      await expect(grant.complete("wrong", "code")).rejects.toThrow("state");
      expect((await grant.complete(nonce, "code")).domain).toBe(target.domain);

      const mgmt = new CloudflareManagement(state.storage.sql, async () => target);
      mgmt.initialize();
      const writes: unknown[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (inp, init) => {
        const req = new Request(inp, init);
        if (req.method === "POST") { writes.push(await req.json()); return Response.json({ success: true, result: { id: "ok" } }); }
        return Response.json({ success: true, result: [{ id: "dns-id", name: "a.example.test", type: "A", proxied: true, content: "private-value" }] });
      });
      expect(JSON.stringify(await mgmt.inventory("dns"))).not.toContain("private-value");
      const proposal = await mgmt.propose({ action: "bucket_create", name: "example-bucket" });
      const settled = await Promise.allSettled([mgmt.review(proposal.id, true), mgmt.review(proposal.id, true)]);
      expect(settled.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(writes).toEqual([{ name: "example-bucket" }]);
    });
  });

  it("reads and updates dynamic toolPolicy via GET/PUT /admin/tool-policy with CAS and lock enforcement", async () => {
    expect((await admin("GET", "/admin/tool-policy", undefined, null)).status).toBe(401);
    const snap = await adminJson<{
      revision: string;
      value: { background: string[]; external: string[] };
      defaults: { background: string[]; external: string[] };
      scopes: { id: string }[];
      catalog: { id: string }[];
    }>("GET", "/admin/tool-policy");
    expect(snap.scopes.map(d => d.id)).toEqual(["background", "external"]);
    expect(snap.catalog.length).toBeGreaterThanOrEqual(20);
    expect(snap.value).toEqual(snap.defaults);
    expect(snap.value.external).toContain("coding");
    expect(snap.value.external).toContain("subagent");
    expect(snap.value.background).toContain("subagent");

    const stale = await admin("PUT", "/admin/tool-policy", {
      expected: "0".repeat(16),
      value: { background: ["sendIM"], external: ["sendIM"] },
    });
    expect(stale.status).toBe(409);

    const updated = await adminJson<{ ok: boolean; current: { revision: string; value: { background: string[]; external: string[] } } }>(
      "PUT",
      "/admin/tool-policy",
      {
        expected: snap.revision,
        value: {
          background: ["sendIM", "subagent", "control_plane", "skill_publish"],
          external: ["sendIM", "readIM", "control_plane", "mind_write"],
        },
      },
    );
    expect(updated.ok).toBe(true);
    expect(updated.current.revision).not.toBe(snap.revision);
    expect(updated.current.value.background).toEqual(["sendIM", "subagent"]);
    expect(updated.current.value.external).toEqual(["sendIM", "readIM"]);

    const reloaded = await adminJson<typeof updated["current"]>("GET", "/admin/tool-policy");
    expect(reloaded.value).toEqual(updated.current.value);
    expect(reloaded.revision).toBe(updated.current.revision);
  });
});
