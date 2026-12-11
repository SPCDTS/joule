import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ADMIN_ASSET_PATHS, ADMIN_ENTRY_PATH, ADMIN_PAGE_HTML, JOULE_PNG_PATH } from "../src/admin/app.generated.ts";
import { openChrome } from "./test-support/chrome.mjs";

const workers = fileURLToPath(new URL("../", import.meta.url));
const bundleScript = contents => build({ stdin: { contents, resolveDir: workers }, platform: "browser", target: "es2022", bundle: true, write: false }).then(r => r.outputFiles[0].text);
const agentScript = await bundleScript('import "./browser/ui-sdk"; import "./browser/main"; import {createAgent} from "@ui-sdk/web/agent"; window.qaAgent = createAgent();');
const files = {
  "/admin/": ["text/html; charset=utf-8", ADMIN_PAGE_HTML],
  "/admin/?agent-test": ["text/html; charset=utf-8", ADMIN_PAGE_HTML.replaceAll(/<link rel="modulepreload" href="[^"]+">\n?/g, "").replace(`type="module" src="${ADMIN_ENTRY_PATH}"`, 'src="/admin/test-agent.js"')],
  "/admin/test-agent.js": ["text/javascript; charset=utf-8", agentScript],
  [JOULE_PNG_PATH]: ["image/png", await readFile(join(workers, "public", JOULE_PNG_PATH.slice(1)))],
};
let holdSdk = false, releaseSdk = null;
for (const p of ADMIN_ASSET_PATHS) files[p] = ["text/javascript; charset=utf-8", await readFile(join(workers, "public", p.slice(1)), "utf8")];
const server = createServer(async (req, res) => {
  const f = files[req.url];
  if (!f) { res.writeHead(404).end(); return; }
  if (holdSdk && /\/ui-sdk-[^/]+\.js$/.test(req.url)) await new Promise(resolve => { releaseSdk = resolve; });
  res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' blob:");
  res.setHeader("cache-control", "no-store");
  res.writeHead(200, { "content-type": f[0] }).end(f[1]);
});

const eventMessages = () => [
  { id: "m-demo-42", role: "user", source: "gmail", name: "", at: Date.UTC(2026, 11, 1, 2, 30), status: null, turnId: "turn:demo", assets: [],
    text: "[外部事件] gmail · 新邮件 1 件 · 12-01 10:30（北京时间）\n1. ref=m-demo-42 · 设计组 · 主题：管理台键盘验收记录 · 12-01 10:30\n   桌面与手机的会话切换已完成验收。" },
  { id: "https://github.com/example/project/pull/42", role: "user", source: "github", name: "", at: Date.UTC(2026, 11, 1, 2, 31), status: null, turnId: null, assets: [],
    text: "[外部事件] github · 事件 1 件 · 12-01 10:31（北京时间）\n1. ref=https://github.com/example/project/pull/42 · reviewer · 主题：example/project: 适配管理台会话导航 · 12-01 10:31\n   opened" },
];

function fixtures(messages) {
  sessionStorage.setItem("joule-admin-token", "synthetic-browser-test");
  window.qaCalls = []; window.qaConfirmations = []; window.qaLiveSockets = [];
  window.confirm = message => { window.qaConfirmations.push(message); return false; };
  window.WebSocket = class MockWebSocket {
    constructor(url) {
      this.url = url; this.readyState = 0; this.listeners = new Map();
      window.qaLiveSockets.push(this);
      queueMicrotask(() => { if (this.readyState !== 0) return; this.readyState = 1; this.dispatch("open", {}); });
    }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
    dispatch(type, ev = {}) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    send(data) { if (data === "ping") this.dispatch("message", { data: "pong" }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatch("close", { code: 1000 }); }
    emitNotice(payload) { this.dispatch("message", { data: JSON.stringify(payload) }); }
  };
  const reqRows = [
    { seq: 2, id: "req-done", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.UTC(2026, 11, 1, 2, 30), endedAt: Date.UTC(2026, 11, 1, 2, 31), provider: "demo", model: "demo-model", status: "done", inputTokens: 800, outputTokens: 200, cacheRead: 100, cacheWrite: 0, durationMs: 420, contextWindow: 128000, detailAvailable: true },
    { seq: 1, id: "req-err", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.UTC(2026, 11, 1, 2, 20), endedAt: Date.UTC(2026, 11, 1, 2, 21), provider: "demo", model: "demo-model", status: "error", inputTokens: 400, outputTokens: 100, cacheRead: 100, cacheWrite: 0, durationMs: 660, contextWindow: 128000, error: "upstream error", detailAvailable: true },
  ];
  window.fetch = async (url, init = {}) => {
    const u = new URL(String(url), location.origin), path = u.pathname, method = init.method || "GET";
    window.qaCalls.push({ path, method });
    if (path === "/admin/live/ticket") return Response.json({ ticket: "a".repeat(64), expiresAt: Date.now() + 30000 });
    if (path === "/admin/usage" || path === "/admin/requests") { window.qaUsageQueries = window.qaUsageQueries || []; window.qaUsageQueries.push(u.pathname + u.search); }
    if (path === "/admin/usage") return Response.json({ summary: { inputTokens: 1200, outputTokens: 300, requests: 2, failed: 1, running: 0, measured: 2, cacheRead: 200, cacheInputTokens: 1200, cacheMeasured: 2, avgDuration: 540, doneCount: 1 }, series: [{ at: Date.UTC(2026, 11, 1, 2, 0), inputTokens: 1200, outputTokens: 300 }], models: [{ model: "demo/demo-model", inputTokens: 1200, outputTokens: 300, requests: 2 }], choices: ["demo/demo-model"], bucket: 3600000, retainedSince: Date.UTC(2026, 11, 1, 0, 0) });
    if (path === "/admin/requests") return Response.json({ requests: u.searchParams.get("status") === "error" ? reqRows.filter(r => r.status === "error") : reqRows });
    if (path === "/admin/requests/req-err" || path === "/admin/requests/req-done") return Response.json({ request: reqRows.find(r => path.endsWith(r.id)) || reqRows[0], detailAvailable: true, responseAvailable: true, context: { system: { text: "sys" }, messages: [], tools: [], messageCount: 0, toolCount: 0, omittedMessages: 0, truncated: false, chars: { system: 3, messages: 0, tools: 0 } }, response: { text: "模型回复正文" } });
    if (path === "/admin/permissions") return Response.json({ user: "qq:10000003", scope: "private:10000003", isOwner: false, caps: ["workspace"], targets: [], expiresAt: null, devices: [], skills: ["shop"], mcp: [] });
    if (path === "/admin/overview") return Response.json({ commit: "preview", bridge: { connected: true, ignored: 0 }, model: { provider: "demo", id: "演示模型" }, sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 }, threads: ["owner", "group:demo"].map((key, i) => ({ key, kind: i ? "group" : "owner", name: i ? "演示会话" : "主人会话", stats: { inbound: { queued: 0, done: 1, failed: 0 }, outbox: 0, memory: { active: 0, profileBytes: 0 }, subagents: { running: i ? 0 : 1 }, lastSentAt: null } })) });
    if (path === "/admin/health") return Response.json({ overall: "ready", sampledAt: Date.now(), commit: "preview", components: { worker: "ready", bridge: "ready", model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready" }, alerts: { active: 0, unacked: 0 }, requests: { detailBytes: 1024, maxDetailBytes: 134217728, detailUtilization: 0.001, recentErrors1h: 0, recentWarns1h: 0, latencyMs: 2 }, r2: { status: "ready" } });
    if (path === "/admin/cua/devices") return Response.json({ setup: "managed", configured: true, online: true, enabled: true, available: true, revision: "r1", devices: [], grants: [], threads: [{ key: "owner", name: "主人会话" }] });
    const wsDefaultId = "sbx:" + "1".repeat(64), wsExtraId = "sbx:" + "2".repeat(64);
    if (path === "/admin/threads/owner/workspace/resources") return Response.json({
      assignedSandboxId: wsDefaultId, capacity: 256,
      resources: [
        { id: wsDefaultId, owner: "owner", createdAt: 0, kind: "cloudflare", providerId: "cloudflare", name: "owner", isDefault: true, runningSubagents: 0 },
        { id: wsExtraId, owner: "owner", createdAt: Date.UTC(2026, 11, 1, 2, 0), kind: "cloudflare", providerId: "cloudflare", name: "resource:" + "2".repeat(64), label: "代码审计", isDefault: false, runningSubagents: 0 },
      ],
    });
    if (path === "/admin/threads/owner/workspace") {
      if (u.searchParams.get("sandboxId") === wsExtraId) {
        return Response.json({ container: "stopped", scratch: { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null }, objects: { files: [], totalBytes: 0, truncated: false } });
      }
      const wsFiles = [
        { key: "home/notes/demo.md", bytes: 24, uploadedAt: Date.UTC(2026, 11, 1, 2, 10) },
        { key: "home/projects/app.ts", bytes: 42, uploadedAt: Date.UTC(2026, 11, 1, 2, 12) },
        ...Array.from({ length: 18 }, (_, i) => ({
          key: `drafts/cs2-news-brief/20261207-html-${String(i + 1).padStart(2, "0")}/index.html`,
          bytes: 1200 + i * 37,
          uploadedAt: Date.UTC(2026, 11, 7, 10, i),
        })),
        ...Array.from({ length: 8 }, (_, i) => ({
          key: `reports/2026-12/day-${String(i + 1).padStart(2, "0")}.md`,
          bytes: 640 + i * 19,
          uploadedAt: Date.UTC(2026, 11, 8, 9, i),
        })),
      ];
      return Response.json({
        container: "stopped",
        scratch: { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null },
        objects: { files: wsFiles, totalBytes: wsFiles.reduce((s, f) => s + f.bytes, 0), truncated: false },
      });
    }
    if (path === "/admin/threads/owner/workspace/file") {
      return new Response("# 示例笔记\n持久文件正文", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    if (path === "/admin/logs") return Response.json({ logs: [] });
    if (path === "/admin/alerts") return Response.json({ alerts: [] });
    if (path === "/admin/deliveries") return Response.json({ deliveries: [] });
    if (path === "/admin/mind/overview") return Response.json({ self: { name: "Joule", persona: "独立个人助手", boundaries: "信息墙", style: "简洁", updatedAt: Date.now() }, owner: { summary: "Owner", preferences: "简洁", updatedAt: Date.now() }, counts: { people: 1, memories: 1, commitmentsActive: 1, inboxUnread: 1, proposalsPending: 1, conversations: 2 } });
    if (path === "/admin/mind/people") return Response.json({ people: [{ id: "p1", displayName: "Alice", relationship: "同事", notes: "", updatedAt: Date.now(), identities: [{ channel: "email", externalId: "alice@example.test" }] }] });
    if (path === "/admin/mind/commitments") return Response.json({ commitments: [{ id: "c1111111-1111-4111-8111-111111111111", title: "跟进验收", detail: "", status: "active", dueAt: null, thread: "owner", personId: null, firedAt: null, createdAt: Date.now(), updatedAt: Date.now() }] });
    if (path === "/admin/mind/memories") return Response.json({ items: [], total: 0, page: 1, limit: 25 });
    if (path === "/admin/mind/inbox") return Response.json({ items: [{ id: "i1111111-1111-4111-8111-111111111111", channel: "email", sourceThread: "owner", senderId: "alice@example.test", senderLabel: "Alice", summary: "进度询问", rawExcerpt: "请查收", status: "unread", createdAt: Date.now(), updatedAt: Date.now() }] });
    if (path === "/admin/proposals") return Response.json({ proposals: [{ id: "p1111111-1111-4111-8111-111111111111", tier: 2, action: "mail_send", summary: "外发邮件", payloadJson: "{}", sourceThread: "owner", status: "pending", resultJson: null, createdAt: Date.now(), decidedAt: null }] });
    if (path === "/admin/proposals/p1111111-1111-4111-8111-111111111111/approve") return Response.json({ id: "p1111111-1111-4111-8111-111111111111", status: "approved" });
    if (path === "/admin/mind/inbox/i1111111-1111-4111-8111-111111111111/ack") return Response.json({ id: "i1111111-1111-4111-8111-111111111111", status: "acked" });
    if (path === "/admin/grants") return Response.json({ grants: [] });
    if (path === "/admin/ops-settings") return Response.json({ revision: "r1", value: { sendLimits: { perChatMinute: 6, perChatHour: 60, chatBreakerMinutes: 10, globalMinute: 30, globalBreakerMinutes: 5 }, alertOwner: true, alertThrottleMinutes: 10, ownerAlertThrottleMinutes: 10, defaults: { rawDays: 7, rawHardMaxDays: 30, summaryDays: 30, eventsDays: 7, consolidate: true }, threads: {} } });
    if (path === "/admin/persona") return Response.json({ text: "", revision: "r1" });
    if (path === "/admin/tool-policy") {
      if (method === "PUT") {
        window.qaPolicyUpdate = JSON.parse(init.body);
        const current = { ...window.qaPolicyFixture, revision: "pol-r2", updatedAt: Date.now(), value: window.qaPolicyUpdate.value };
        window.qaPolicyFixture = current;
        return Response.json({ ok: true, current });
      }
      window.qaPolicyFixture = window.qaPolicyFixture || {
        revision: "pol-r1", updatedAt: null,
        value: { owner: ["send_message", "coding", "subagent", "control_plane"], autonomous: ["send_message", "subagent"], external: ["send_message", "coding", "subagent"] },
        defaults: { owner: ["send_message", "coding", "subagent", "control_plane"], autonomous: ["send_message", "subagent"], external: ["send_message", "coding", "subagent"] },
        domains: [
          { id: "owner", label: "主人直连", badge: "全能力", summary: "主人交互", isolation: "使用 owner 主工作区" },
          { id: "autonomous", label: "后台自主", badge: "Tier 2 审批", summary: "定时任务", isolation: "Tier 2 审批" },
          { id: "external", label: "外部通道", badge: "沙箱与媒体隔离", summary: "外部 QQ", isolation: "ext:<scope>" },
        ],
        categories: [
          { id: "messaging", label: "消息、媒体与生图", description: "回复" },
          { id: "sandbox", label: "代码沙箱与存储", description: "编码" },
          { id: "orchestration", label: "子任务与步骤卡", description: "子任务" },
          { id: "admin", label: "技能态与控制面", description: "管理" },
        ],
        catalog: [
          { id: "send_message", category: "messaging", label: "发送消息与图片", description: "回复", tools: ["send_message"], defaultOwner: true, defaultAutonomous: true, defaultExternal: true, ownerLocked: true, externalIsolated: true },
          { id: "coding", category: "sandbox", label: "编码沙箱与文件", description: "沙箱", tools: ["bash", "read"], codemode: true, defaultOwner: true, defaultAutonomous: true, defaultExternal: true, externalIsolated: true },
          { id: "subagent", category: "orchestration", label: "派发异步子任务", description: "派生子 agent", tools: ["subagent"], defaultOwner: true, defaultAutonomous: true, defaultExternal: true, externalIsolated: true },
          { id: "control_plane", category: "admin", label: "系统运维、模型与配对", description: "管理", tools: ["model_manage"], codemode: true, defaultOwner: true, defaultAutonomous: false, defaultExternal: false, autonomousLocked: true, externalLocked: true, lockReason: "仅主人" },
        ],
      };
      return Response.json(window.qaPolicyFixture);
    }
    if (path === "/admin/events") return Response.json({ events: [] });
    if (path === "/admin/event-sources") return Response.json({ sources: [], watch: { topic: false }, runs: [], github: { connections: { configured: false, slug: "demo", identities: [], installations: [] }, configured: false, revision: "r1", count: 0, capacity: 0, pendingCapacity: 0, value: { repositoryIds: [], selections: [], paused: false, settings: { intervalS: 60, mergeWindowS: 30, budgetPerHour: 10, filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] } } }, receipts: [] } });
    if (path.endsWith("/chat")) return Response.json({ messages, revision: 1, delta: false, active: 0 });
    if (path === "/admin/threads/owner/progress") return Response.json([]);
    if (path === "/admin/threads/owner/trace") return Response.json({
      thread: "owner", turnId: u.searchParams.get("turn") || "turn:demo", started: 1700000000000, last: 1700000000800,
      requests: 1, tools: 1, children: 0, failures: 0, running: 0, input: 100, output: 20, cached: 50, cacheInput: 100, cost: 0.002, truncated: false,
      observations: [
        { id: "req-done", kind: "model", actor: "thread", turn: "turn:demo", inputId: "web:demo", label: "demo/demo-model", status: "done", started: 1700000000000, ended: 1700000000600, input: 100, output: 20, cached: 50, written: 0, reasoning: 0, cost: 0.002, firstEvent: 80, firstToken: 90, alarmWait: 0, callId: "", calls: ["call-1"], parentCall: "", dispatch: "" },
        { id: "tool-demo", kind: "tool", actor: "thread", turn: "turn:demo", inputId: "web:demo", label: "web_search", status: "done", started: 1700000000100, ended: 1700000000500, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "call-1", calls: [], parentCall: "", dispatch: "" },
      ],
    });
    if (path === "/admin/tools/tool-demo") return Response.json({ id: "tool-demo", name: "web_search", status: "done", startedAt: 1700000000100, endedAt: 1700000000500, arguments: { text: "{\"q\":\"demo\"}", chars: 12, truncated: false }, result: { text: "ok", chars: 2, truncated: false }, detailAvailable: true });
    if (path === "/admin/threads/owner/subagents") return Response.json([{ id: "sample-child", summary: "检查样例", task: "查看测试结果", status: "running", createdAt: 1, lastActiveAt: Date.now() }]);
    if (path.endsWith("/subagents") || path === "/admin/schedules") return Response.json([]);
    if (path === "/admin/subagents/sample-child/history") return Response.json({ summary: "检查样例", status: "running", syncedAt: 2, entries: [] });
    if (path === "/admin/mailboxes") { if (method === "POST") { window.qaMailbox = JSON.parse(init.body).local + "@example.test"; return Response.json({ address: window.qaMailbox }); } return Response.json({ configured: true, domain: "example.test", addresses: window.qaMailbox ? [window.qaMailbox] : [] }); }
    if (path.startsWith("/admin/mail/")) {
      const mail = { id: "a".repeat(64), seq: 1, mailbox: window.qaMailbox, recipient: window.qaMailbox, sender: "Alice@Example.test", replyTo: "Alice@Example.test", subject: "进度", at: Date.now(), status: "received" };
      if (path === "/admin/mail/messages") return Response.json({ messages: [mail], next: null });
      if (path === "/admin/mail/messages/" + mail.id) return Response.json({ message: mail, text: "请查收", attachments: [] });
      if (path === "/admin/mail/send") { window.qaReply = JSON.parse(init.body); return Response.json({ ...mail, status: "sent" }); }
    }
    if (path.endsWith("/history")) return Response.json({ entries: [] });
    if (method === "POST" && path === "/admin/threads/owner/compact") return new Promise(resolve => { window.qaFinishCompact = () => resolve(Response.json({})); });
    return new Promise(() => {});
  };
}

async function test({ call, evaluate, errors }) {
  const locate = s => evaluate(sel => !!document.querySelector(sel)?.checkVisibility(), s);
  const waitVisibility = (s, vis) => evaluate(async (sel, exp) => { const end = performance.now() + 2000; while (!!document.querySelector(sel)?.checkVisibility() !== exp) { if (performance.now() >= end) throw Error("超时：" + sel); await new Promise(requestAnimationFrame); } }, s, vis);
  const assertClosed = async (trig, panel, attr = "aria-expanded") => { assert.equal(await evaluate((s, n) => document.querySelector(s).getAttribute(n), trig, attr), "false"); await waitVisibility(panel, false); };
  const settle = () => evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const click = s => evaluate(sel => document.querySelector(sel).click(), s);
  const focus = s => evaluate(sel => document.querySelector(sel).focus(), s);
  const active = () => evaluate(() => document.activeElement?.getAttribute("value") || document.activeElement?.id || document.activeElement?.textContent.trim());
  const selected = () => evaluate(() => [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].find(n => n.checkVisibility())?.textContent.trim());
  const count = path => evaluate(p => window.qaCalls.filter(c => c.path === p).length, path);
  const visibleEntries = () => evaluate(() => window.qaAgent.snapshot().filter(x => !x.offPage && x.component !== "more" && x.component !== "closed"));
  const perform = async (ref, action, args = []) => { const r = await evaluate((ref, action, args) => window.qaAgent.act({ steps: [{ ref, action, args }] }), ref, action, args); assert.equal(r.ok, true, JSON.stringify(r.error)); await settle(); };
  const point = async s => { const { x, y } = await evaluate(sel => { const e = document.querySelector(sel); if (!e?.checkVisibility()) throw Error("不可见：" + sel); e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, s); await call("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x, y }); await call("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x, y }); await settle(); };
  const keys = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, Enter: 13, Escape: 27 };
  const key = async name => { const p = { key: name, code: name, windowsVirtualKeyCode: keys[name] }; await call("Input.dispatchKeyEvent", { type: name === "Enter" ? "keyDown" : "rawKeyDown", text: name === "Enter" ? "\r" : "", ...p }); await call("Input.dispatchKeyEvent", { type: "keyUp", ...p }); await settle(); };
  const viewport = (width, height) => call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  const screenshot = async (name, s) => { if (!process.env.ADMIN_UI_SCREENSHOTS) return; const clip = s && await evaluate(sel => { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height, scale: 1 }; }, s); const { data } = await call("Page.captureScreenshot", { format: "png", clip }); await mkdir(process.env.ADMIN_UI_SCREENSHOTS, { recursive: true }); await writeFile(join(process.env.ADMIN_UI_SCREENSHOTS, name + ".png"), Buffer.from(data, "base64")); };
  const navigate = async path => { await call("Page.navigate", { url: "http://127.0.0.1:" + server.address().port + path }); await evaluate(async () => { if (document.readyState !== "complete") await new Promise(r => addEventListener("load", r, { once: true })); }); await settle(); assert.ok(await locate("#app")); assert.deepEqual(errors, []); };

  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + fixtures.toString() + ")(" + JSON.stringify(eventMessages()) + ")" });
  await viewport(1440, 960);
  const more = 'button[aria-label="更多操作"]';
  holdSdk = true;
  await navigate("/admin/");
  assert.equal(await evaluate(() => typeof window.qaAgent), "undefined");
  await waitVisibility("#requests-list tr", true);
  assert.equal(await evaluate(() => customElements.get("ui-toggle")), undefined);
  await click("#req-errors-only button");
  await settle();
  assert.deepEqual(await evaluate(() => ({
    pressedProp: document.getElementById("req-errors-only").pressed,
    ariaPressed: document.querySelector("#req-errors-only button").getAttribute("aria-pressed"),
    status: document.getElementById("req-status").value,
    rows: document.querySelectorAll("#requests-list tr").length,
  })), { pressedProp: true, ariaPressed: "true", status: "error", rows: 1 });
  holdSdk = false;
  releaseSdk?.();
  releaseSdk = null;
  await evaluate(() => customElements.whenDefined("ui-toggle"));
  await settle();
  assert.deepEqual(await evaluate(() => {
    const toggle = document.getElementById("req-errors-only");
    return {
      isPressed: toggle.api?.isPressed?.(),
      ariaPressed: toggle.querySelector("button")?.getAttribute("aria-pressed"),
      status: document.getElementById("req-status").value,
      rows: document.querySelectorAll("#requests-list tr").length,
    };
  }), { isPressed: true, ariaPressed: "true", status: "error", rows: 1 });
  await click("#req-errors-only button");
  await settle();
  assert.deepEqual(await evaluate(() => {
    const toggle = document.getElementById("req-errors-only");
    return {
      isPressed: toggle.api?.isPressed?.(),
      ariaPressed: toggle.querySelector("button")?.getAttribute("aria-pressed"),
      status: document.getElementById("req-status").value,
      rows: document.querySelectorAll("#requests-list tr").length,
    };
  }), { isPressed: false, ariaPressed: "false", status: "", rows: 2 });
  await click("#requests-list button"); await waitVisibility("#request-detail[open]", true);
  await click("#detail-close"); await waitVisibility("#request-detail[open]", false);
  await point('[data-view="models"]'); await waitVisibility('[data-management="models"] [role="tab"][aria-selected="true"]', true);
  await focus('[data-management="models"] [role="tab"][aria-selected="true"]'); const first = await selected();
  await key("ArrowRight"); assert.equal(await selected(), first); await key("Enter"); assert.notEqual(await selected(), first);
  await point('[data-view="chat"]'); await waitVisibility(more, true);
  await focus(more); await key("ArrowDown"); assert.equal(await active(), "requests"); await key("ArrowDown"); assert.equal(await active(), "history");
  await key("Escape"); assert.ok(await evaluate(s => document.activeElement.matches(s), more)); await assertClosed(more, '[role="menu"]');

  await navigate("/admin/?agent-test");
  const errToggle = (await visibleEntries()).find(x => x.component === "toggle" && x.label === "仅看异常");
  assert.ok(errToggle); await perform(errToggle.ref, "toggle");
  assert.equal(await evaluate(() => document.querySelectorAll("#requests-list tr").length), 1);

  for (const [view, expected] of Object.entries({ inbox: 2, models: 4, memory: 5, operations: 4, access: 4 })) {
    await click('[data-view="' + view + '"]'); await settle();
    const labels = await evaluate(() => [...document.querySelectorAll('[role="tab"]')].filter(el => el.checkVisibility()).map(el => el.textContent.trim()));
    assert.equal(labels.length, expected, view); assert.equal(await selected(), labels[0]);
    if (view === "memory") {
      assert.equal(await evaluate(() => document.getElementById("mem-filter-panel").hidden), true);
      await click('[data-filter-toggle="mem-filter-panel"]');
      assert.equal(await evaluate(() => document.getElementById("mem-filter-panel").hidden), false);
      await click('[data-filter-toggle="mem-filter-panel"]');
      assert.equal(await evaluate(() => document.getElementById("mem-filter-panel").hidden), true);
    }
    await evaluate(() => [...document.querySelectorAll('[role="tab"]')].find(n => n.checkVisibility() && n.getAttribute("aria-selected") === "true").focus());
    const before = await count("/admin/cua/devices");
    await key("ArrowRight"); assert.equal(await selected(), labels[0]);
    if (view === "models") { await key("ArrowRight"); assert.equal(await count("/admin/cua/devices"), before); await key("Enter"); assert.equal(await selected(), labels[2]); assert.equal(await count("/admin/cua/devices"), before + 1); }
    else { await key("Enter"); assert.equal(await selected(), labels[1]); }
    assert.ok(await evaluate(() => { const tab = [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].find(el => el.checkVisibility()); const p = document.getElementById(tab.getAttribute("aria-controls")); return p?.checkVisibility() && p.getAttribute("aria-labelledby") === tab.id; }));
    const entries = await visibleEntries();
    for (const e of entries) assert.ok(e.label, "缺少名称：" + JSON.stringify(e));
    const tabs = entries.find(x => x.component === "tabs"); assert.ok(tabs);
    if (view === "inbox") {
      await perform(tabs.ref, "setValue", ["外部收件箱"]); await waitVisibility("#external-inbox-list tr", true);
      assert.match(await evaluate(() => document.getElementById("external-inbox-list").textContent), /进度询问/);
    }
    if (view === "operations") {
      await perform(tabs.ref, "setValue", ["Joule 邮箱"]); await focus("#mail-local"); await key("Enter"); await settle();
      assert.equal(await evaluate(() => document.querySelector("#mail-address").value), "joule@example.test");
      await click("#mail-list button"); await settle();
      await evaluate(() => [...document.querySelectorAll("#mail-detail button")].find(b => b.textContent === "回复来信").click());
      await evaluate(() => { document.querySelector("#mail-to").value = "alice@example.test"; document.querySelector("#mail-text").value = "收到"; document.querySelector("#mail-send").requestSubmit(); });
      await settle(); assert.equal(await evaluate(() => window.qaReply.replyToId), "a".repeat(64));
    }
    if (view === "access") {
      await perform(tabs.ref, "setValue", ["权限与工具"]); await waitVisibility("#policy-root .policy-domain-card", true);
      assert.ok(await locate("#policy-search"));
      await evaluate(() => { const inp = document.querySelector("#policy-search"); inp.value = "subagent"; inp.dispatchEvent(new Event("input", { bubbles: true })); });
      await settle();
      await focus(".policy-row[data-cap-id='subagent'] .policy-switch[data-domain='autonomous']");
      await key("Enter");
      assert.equal(await evaluate(() => document.activeElement?.matches?.(".policy-row[data-cap-id='subagent'] .policy-switch[data-domain='autonomous']") ?? false), true);
      await waitVisibility("#policy-save", true);
      await click("#policy-save");
      await settle();
      assert.ok(await evaluate(() => window.qaPolicyUpdate && Array.isArray(window.qaPolicyUpdate.value.autonomous)));
      await evaluate(() => { const inp = document.querySelector("#policy-search"); inp.value = ""; inp.dispatchEvent(new Event("input", { bubbles: true })); });
      await settle();
    }
    await perform(tabs.ref, "setValue", [labels.at(-1)]); assert.equal(await selected(), labels.at(-1));
    if (view === "models") {
      await waitVisibility('#settings-section .kv-form[data-synced="1"]', true);
      assert.equal(await evaluate(() => document.getElementById("edit-dock").hidden), true);
      const prevGroups = await evaluate(() => document.getElementById("s-groups").value);
      await evaluate(() => {
        const el = document.getElementById("s-groups");
        el.value = "12345";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await settle();
      assert.equal(await evaluate(() => document.getElementById("edit-dock").hidden), false);
      assert.match(await evaluate(() => document.getElementById("edit-dock-count").textContent), /1/);
      await click("#edit-dock-undo");
      await settle();
      assert.equal(await evaluate(() => document.getElementById("s-groups").value), prevGroups);
      assert.equal(await evaluate(() => document.getElementById("edit-dock").hidden), true);
    }
  }
  await click('[data-view="workspace"]'); await waitVisibility("#workspace-current", true);
  assert.match(await evaluate(() => document.getElementById("workspace-current").textContent), /owner/);
  assert.match(await evaluate(() => document.getElementById("workspace-switcher").textContent), /代码审计/);
  await click("#workspace-tree-toggle"); await settle();
  const minTreeRowHeight = await evaluate(() => Math.min(...[...document.querySelectorAll(".ws-tree-dir,.ws-file-row")].filter(el => el.checkVisibility()).map(el => el.getBoundingClientRect().height)));
  assert.ok(minTreeRowHeight >= 24, "树节点行高不能被 flex 挤压塌陷：" + minTreeRowHeight);
  await click(".ws-file-row"); await waitVisibility("#workspace-file-preview", true);
  assert.match(await evaluate(() => document.getElementById("workspace-file-preview").textContent), /示例笔记/);
  await screenshot("desktop-management");

  await click("#palette-open");
  await waitVisibility("#palette[open]", true);
  await evaluate(() => {
    const inp = document.getElementById("palette-input");
    inp.value = "QQ 响应";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
  assert.ok(await evaluate(() => document.querySelectorAll("#palette-list [role='option']").length > 0));
  await focus("#palette-input");
  await key("Enter");
  await waitVisibility("#palette[open]", false);
  assert.equal(await selected(), "QQ 响应与状态");

  const nav = (await visibleEntries()).find(x => x.component === "button" && x.label === "与 Joule 对话");
  assert.ok(nav); await perform(nav.ref, "press");
  assert.ok(await locate("#view-chat")); assert.ok(await locate("article .mail-item"));
  assert.ok(await locate('article a[href="https://github.com/example/project/pull/42"]'));
  await point(".chat-turn-link"); await waitVisibility("#turn-trace-dialog[open]", true);
  assert.ok(await locate("#trace-tree .execution-node.model"));
  await point("#trace-tree .execution-node.tool"); await waitVisibility("#trace-inspect .tool-pair", true);
  await point("#trace-close"); await waitVisibility("#turn-trace-dialog[open]", false);
  await screenshot("desktop-chat");
  const owner = 'ui-tree-item[value="owner"]', childValue = "subagent:owner/sample-child", child = `ui-tree-item[value="${childValue}"]`, group = 'ui-tree-item[value="group:demo"]';
  const chatTitle = () => evaluate(() => document.getElementById("chat-title").textContent);
  await focus(owner); await key("ArrowDown"); assert.equal(await active(), childValue); assert.equal(await chatTitle(), "主人会话");
  await key("Enter"); assert.equal(await chatTitle(), "检查样例");
  await point(owner + " .chat-thread-title"); assert.equal(await chatTitle(), "主人会话");
  await focus(owner); await key("ArrowLeft"); await assertClosed(owner, child);
  await key("ArrowDown"); assert.equal(await active(), "group:demo"); await key("Enter"); assert.equal(await chatTitle(), "演示会话");
  await point(owner + " .chat-thread-title"); assert.equal(await chatTitle(), "主人会话"); assert.ok(await locate(child));
  const tree = (await visibleEntries()).find(x => x.component === "tree" && x.label === "会话与子 agent"); assert.ok(tree);
  for (const name of ["检查样例", "主人会话"]) { const item = tree.items.find(i => i.label.startsWith(name)); assert.ok(item); await perform(tree.ref, "setValue", [item.label]); assert.equal(await chatTitle(), name); }

  await focus(more); await key("ArrowDown"); await key("ArrowDown"); assert.equal(await active(), "history");
  await screenshot("desktop-menu"); await key("Escape"); assert.ok(await evaluate(s => document.activeElement.matches(s), more)); await assertClosed(more, '[role="menu"]');
  await focus(more); await key("ArrowDown"); await key("End"); await key("Enter");
  assert.equal(await evaluate(() => window.qaConfirmations.length), 1); assert.equal(await count("/admin/threads/owner/reset"), 0);
  const menu = (await visibleEntries()).find(x => x.component === "menu"); assert.ok(menu);
  assert.equal((await evaluate(ref => window.qaAgent.act({ steps: [{ ref, action: "press", args: ["归档重置"] }] }), menu.ref)).ok, false);
  await perform(menu.ref, "press", ["归档历史"]); assert.ok(await locate("#session-history[open]")); await key("Escape");

  const compact = 'ui-menu-item[value="compact"]', requestsItem = 'ui-menu-item[value="requests"]';
  await point(more); await point(compact); await point(compact); assert.equal(await count("/admin/threads/owner/compact"), 1);
  await point(child + " .chat-child-title"); assert.equal(await chatTitle(), "检查样例"); await assertClosed(more, '[role="menu"]');
  await point(more); assert.equal(await locate(compact), false); assert.equal(await locate(requestsItem), true);
  await point(owner + " .chat-thread-title"); await point(more); await point(compact); assert.equal(await count("/admin/threads/owner/compact"), 1);
  await evaluate(() => window.qaFinishCompact()); await settle(); await key("Escape");
  if (await locate("#status")) await point("#status");

  for (const width of [390, 320]) {
    await viewport(width, 844); await settle();
    for (const [trigger, panel] of [["chat-switcher", "chat-thread-list"], ["chat-tools-toggle", "chat-tools"]]) {
      assert.ok(await locate("#" + trigger)); await assertClosed("#" + trigger, "#" + panel);
      await focus("#" + trigger); await key("Enter"); assert.ok(await locate("#" + panel)); await key("Enter"); await assertClosed("#" + trigger, "#" + panel);
      const label = await evaluate(id => document.getElementById(id).textContent.trim(), trigger);
      const disc = (await visibleEntries()).find(x => x.label === label && x.component === "collapsible"); assert.ok(disc);
      await perform(disc.ref, "open"); assert.ok(await locate("#" + panel)); await perform(disc.ref, "close"); await assertClosed("#" + trigger, "#" + panel);
    }
    await screenshot("mobile-chat-" + width); assert.equal(await evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await point("#chat-switcher"); await point(group + " .chat-thread-title"); assert.equal(await chatTitle(), "演示会话");
    await assertClosed("#chat-switcher", "#chat-thread-list"); assert.equal(await active(), "chat-switcher");
    await point("#chat-switcher"); await point(owner + " .chat-thread-title");
    if (width === 320) {
      await point('[data-view="access"]');
      assert.ok(await evaluate(() => { const tabs = document.querySelector('[data-management="access"] [role="tablist"]'); return getComputedStyle(tabs).overflowX === "auto" && tabs.clientWidth <= innerWidth && document.documentElement.scrollWidth <= innerWidth; }));
      await point('[data-view="chat"]');
    }
  }
  await viewport(1440, 960); await settle();
  await focus(more); await key("ArrowDown"); await key("ArrowDown"); await key("Enter");
  assert.ok(await evaluate(() => document.getElementById("session-history").contains(document.activeElement)));
  await key("Escape"); assert.ok(await evaluate(s => document.activeElement.matches(s), more));
  await key("ArrowDown"); await key("ArrowDown"); await key("Enter"); await point("#session-history-close"); assert.ok(await evaluate(s => document.activeElement.matches(s), more));
  assert.deepEqual(await evaluate(() => window.qaCalls.filter(c => c.method !== "GET" && c.path !== "/admin/live/ticket")), [
    { path: "/admin/mailboxes", method: "POST" },
    { path: "/admin/mail/send", method: "POST" },
    { path: "/admin/tool-policy", method: "PUT" },
    { path: "/admin/threads/owner/compact", method: "POST" },
  ]);
  assert.ok(await evaluate(() => window.qaCalls.some(c => c.method === "POST" && c.path === "/admin/live/ticket")));
  assert.ok(await evaluate(() => window.qaLiveSockets.some(s => s.url.includes("/admin/live?ticket="))));
  await point(owner + " .chat-thread-title"); assert.equal(await chatTitle(), "主人会话");
  assert.match(await evaluate(() => document.getElementById("chat-state").textContent), /实时推送已连接/);
  const chatBeforeWs = await count("/admin/threads/owner/chat");
  await evaluate(() => window.qaLiveSockets.at(-1).emitNotice({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() }));
  await new Promise(r => setTimeout(r, 320)); await settle();
  assert.ok((await count("/admin/threads/owner/chat")) > chatBeforeWs);
  await point(child + " .chat-child-title"); assert.equal(await chatTitle(), "检查样例");
  await point(more); assert.equal(await locate(requestsItem), true); await point(requestsItem);
  await waitVisibility('[aria-label="清除子任务筛选"]', true);
  assert.ok(await evaluate(() => (window.qaUsageQueries || []).some(q => q.includes("actor=sample-child") && q.includes("purpose=subagent"))));
  await point('[aria-label="清除子任务筛选"]'); await waitVisibility('[aria-label="清除子任务筛选"]', false);
  const hiddenPanelDisplay = await evaluate(() => getComputedStyle(document.querySelector('[data-management="models"] ui-tabs-panel[value="models-mcp"]')).display);
  assert.equal(hiddenPanelDisplay, "none");
  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  await viewport(1440, 960); await navigate("/admin/"); await waitVisibility("#requests-list tr", true);
  const fx = await evaluate(() => ({
    view: getComputedStyle(document.querySelector("#view-requests > .console-head")).animationName,
    ambient: getComputedStyle(document.body, "::before").content,
    canvas: !!document.getElementById("login-joule"),
    toggle: !!document.getElementById("motion-toggle"),
  }));
  assert.notEqual(fx.view, "none");
  assert.equal(fx.ambient, "none");
  assert.equal(fx.canvas, true);
  assert.equal(fx.toggle, false);
  await click("#req-filter-toggle"); await settle();
  assert.equal(await evaluate(() => document.getElementById("req-filter-panel").hidden), false);
  await click('.seg-btn[data-range="168"]'); await settle();
  assert.equal(await evaluate(() => document.getElementById("req-range").value), "168");
  assert.ok(await evaluate(() => (window.qaUsageQueries || []).some(q => q.startsWith("/admin/usage"))));
  assert.deepEqual(errors, []);
}

try { server.listen(0, "127.0.0.1"); await once(server, "listening"); await openChrome(test); console.log("管理台桌面与窄屏、键盘、焦点、控件关联和 UI SDK Agent 回归通过。"); }
finally { server.closeAllConnections(); server.close(); }
