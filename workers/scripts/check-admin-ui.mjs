import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ADMIN_ASSET_PATHS, ADMIN_PAGE_HTML, JOULE_PNG_PATH } from "../src/admin/app.generated.ts";
import { openChrome } from "./test-support/chrome.mjs";

const workers = fileURLToPath(new URL("../", import.meta.url));
const files = {
  "/admin/": ["text/html; charset=utf-8", ADMIN_PAGE_HTML],
  [JOULE_PNG_PATH]: ["image/png", await readFile(join(workers, "public", JOULE_PNG_PATH.slice(1)))],
};
for (const p of ADMIN_ASSET_PATHS) {
  files[p] = [p.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8", await readFile(join(workers, "public", p.slice(1)), "utf8")];
}

const server = createServer((req, res) => {
  const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
  const f = files[pathname];
  if (!f) { res.writeHead(404).end(); return; }
  res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' blob:");
  res.setHeader("cache-control", "no-store");
  res.writeHead(200, { "content-type": f[0] }).end(f[1]);
});

const fullCommit = "0123456789abcdef0123456789abcdef01234567";

const eventMessages = () => [
  ...Array.from({ length: 18 }, (_, i) => ({
    id: `hist-${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    source: i % 2 === 0 ? "qq" : "web",
    name: i % 2 === 0 ? "成员" : "Joule",
    at: Date.UTC(2026, 11, 1, 2, i),
    status: "done",
    turnId: `turn:hist:${Math.floor(i / 2)}`,
    assets: [],
    text: `历史消息 #${i + 1}\n` + Array.from({ length: 5 }, (__, line) => `第 ${line + 1} 行：用于撑高聊天流内容验证自动贴底。`).join("\n"),
  })),
  { id: "m-demo-42", role: "user", source: "gmail", name: "", at: Date.UTC(2026, 11, 1, 2, 30), status: null, turnId: "turn:demo", assets: [],
    text: "[外部事件] gmail · 新邮件 1 件 · 12-01 10:30（北京时间）\n1. ref=m-demo-42 · 设计组 · 主题：管理台键盘验收记录 · 12-01 10:30\n   桌面与手机的会话切换已完成验收。" },
  { id: "web-out:demo", role: "assistant", source: "web", name: "Joule", at: Date.UTC(2026, 11, 1, 2, 30, 5), status: "done", turnId: "turn:demo", assets: [],
    text: "桌面与手机端回归核验已记录。" },
  { id: "https://github.com/example/project/pull/42", role: "user", source: "github", name: "", at: Date.UTC(2026, 11, 1, 2, 31), status: null, turnId: null, assets: [],
    text: "[外部事件] github · 事件 1 件 · 12-01 10:31（北京时间）\n1. ref=https://github.com/example/project/pull/42 · reviewer · 主题：example/project: 适配管理台会话导航 · 12-01 10:31\n   opened" },
];

const groupDemoMessages = () => Array.from({ length: 16 }, (_, i) => ({
  id: `group-msg-${i}`,
  role: "user",
  source: "qq",
  name: `群友${i}`,
  at: Date.UTC(2026, 11, 1, 3, i),
  status: "done",
  turnId: null,
  assets: [],
  text: `演示群消息 #${i + 1}\n` + Array.from({ length: 5 }, (__, line) => `群消息细节第 ${line + 1} 行：验证切换线程自动贴底。`).join("\n"),
}));

function fixtures(messages, groupMessages, commitSha) {
  sessionStorage.setItem("joule-admin-token", "synthetic-browser-test");
  const degraded = new URLSearchParams(location.search).has("degraded");
  window.qaCalls = [];
  const bootstrap = new Promise(resolve => { window.qaResumeBootstrap = resolve; });
  window.qaLiveSockets = [];
  window.qaOwnerMessages = messages;
  window.qaGroupMessages = groupMessages;
  window.qaMailbox = "";
  window.qaReply = null;
  window.qaPolicyUpdate = null;
  window.confirm = () => true;

  window.WebSocket = class MockWebSocket {
    constructor(url) {
      this.url = url; this.readyState = 0; this.listeners = new Map();
      window.qaLiveSockets.push(this);
      queueMicrotask(() => { if (this.readyState !== 0) return; this.readyState = 1; this.dispatch("open", {}); });
    }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
    dispatch(type, ev = {}) {
      this["on" + type]?.(ev);
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    send(data) { if (data === "ping") this.dispatch("message", { data: "pong" }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatch("close", { code: 1000 }); }
    emitNotice(payload) { this.dispatch("message", { data: JSON.stringify(payload) }); }
  };

  const reqRows = [
    { seq: 2, id: "req-done", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.UTC(2026, 11, 1, 2, 30), endedAt: Date.UTC(2026, 11, 1, 2, 31), provider: "demo", model: "demo-model", status: "done", inputTokens: 800, outputTokens: 200, cacheRead: 100, cacheWrite: 0, durationMs: 420, contextWindow: 128000, detailAvailable: true },
    { seq: 1, id: "req-err", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.UTC(2026, 11, 1, 2, 20), endedAt: Date.UTC(2026, 11, 1, 2, 21), provider: "demo", model: "demo-model", status: "error", inputTokens: 400, outputTokens: 100, cacheRead: 100, cacheWrite: 0, durationMs: 660, contextWindow: 128000, error: "upstream error", detailAvailable: true },
  ];
  const wsDefaultId = "sbx:" + "1".repeat(64);
  const wsExtraId = "sbx:" + "2".repeat(64);

  window.qaCompactState = { compacting: false, switchCompacting: false };
  window.fetch = async (url, init = {}) => {
    const u = new URL(String(url), location.origin);
    const path = u.pathname;
    const method = init.method || "GET";
    window.qaCalls.push({ path, method });

    if (path === "/__dev/sim") return new Response("", { status: 404 });
    if (path === "/admin/session") return Response.json({ ok: true, session: "bearer", commit: commitSha });
    if (path === "/admin/health" || path === "/admin/overview") await bootstrap;
    if (path === "/admin/live/ticket") return Response.json({ ticket: "a".repeat(64), expiresAt: Date.now() + 30000 });
    if (path === "/admin/health") {
      const overall = degraded ? "degraded" : "ready";
      return Response.json({
        overall, sampledAt: Date.now(), commit: commitSha,
        components: { worker: "ready", bridge: overall, model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: overall },
        alerts: { active: 0, unacked: 0 },
        requests: { detailBytes: 1024, maxDetailBytes: 134217728, detailUtilization: 0.001, recentErrors1h: 0, recentWarns1h: 0, latencyMs: 2 },
        r2: { status: "ready" },
      });
    }
    if (path === "/admin/overview") {
      return Response.json({
        commit: commitSha,
        bridge: { connected: !degraded, selfId: "10001", ignored: 0 },
        model: { provider: "demo", id: "demo-model" },
        sendRules: [], mcp: [], configured: degraded ? { NAPCAT_TOKEN: true, QQ_OWNER: true } : {},
        schedule: { active: 1, paused: 0 }, events: { held: 0 },
        threads: [
          { key: "owner", kind: "owner", name: "主人会话", stats: { inbound: { queued: 0, done: 1, failed: 0 }, outbox: 0, memory: { active: 1, profileBytes: 120 }, subagents: { running: 1 }, lastSentAt: null } },
          { key: "group:demo", kind: "group", name: "演示会话", stats: { inbound: { queued: 0, done: 0, failed: 0 }, outbox: 0, memory: { active: 0, profileBytes: 0 }, subagents: { running: 0 }, lastSentAt: null } },
        ],
      });
    }
    if (path === "/admin/settings") {
      return Response.json({
        revision: "0123456789abcdef",
        value: { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: [], model: { provider: "demo", id: "demo-model" } },
        defaults: { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: [], model: { provider: "demo", id: "demo-model" } },
      });
    }
    if (path === "/admin/model") {
      return Response.json({
        revision: "0123456789abcdef",
        current: { provider: "demo", id: "demo-model" },
        providers: [{ id: "demo", name: "Demo", available: true, models: [{ id: "demo-model", name: "Demo Model" }] }],
        codex: { status: "logged_out", loggedIn: false, needsReauth: false, hasCredential: false, accounts: [] },
      });
    }
    if (path === "/admin/usage") {
      return Response.json({
        summary: { inputTokens: 1200, outputTokens: 300, requests: 2, failed: 1, running: 0, measured: 2, cacheRead: 200, cacheInputTokens: 1200, cacheMeasured: 2, avgDuration: 540, doneCount: 1 },
        series: [{ at: Date.UTC(2026, 11, 1, 2, 0), inputTokens: 1200, outputTokens: 300 }],
        models: [{ model: "demo/demo-model", inputTokens: 1200, outputTokens: 300, requests: 2 }],
        choices: ["demo/demo-model"], bucket: 3600000, retainedSince: Date.UTC(2026, 11, 1, 0, 0),
      });
    }
    if (path === "/admin/requests") return Response.json({ requests: reqRows });
    if (path.startsWith("/admin/requests/")) {
      return Response.json({
        request: reqRows[0], detailAvailable: true, responseAvailable: true,
        context: { system: { text: "sys" }, messages: [], tools: [], messageCount: 0, toolCount: 0, omittedMessages: 0, truncated: false, chars: { system: 3, messages: 0, tools: 0 } },
        response: { text: "模型回复正文" },
      });
    }
    if (path === "/admin/tools/tool-demo") {
      return Response.json({ id: "tool-demo", name: "web_search", status: "done", startedAt: 1700000000100, endedAt: 1700000000500, arguments: { text: "{\"q\":\"demo\"}", chars: 12, truncated: false }, result: { text: "ok", chars: 2, truncated: false }, detailAvailable: true });
    }
    if (path.endsWith("/chat")) {
      const threadMsgs = path.includes("group%3Ademo") ? window.qaGroupMessages : window.qaOwnerMessages;
      const st = window.qaCompactState;
      return Response.json({
        messages: threadMsgs,
        revision: threadMsgs.length,
        delta: false,
        active: st.switchCompacting ? 1 : 0,
        compacting: st.compacting || st.switchCompacting,
        switchCompacting: st.switchCompacting,
      });
    }
    if (path.endsWith("/progress")) return Response.json([]);
    if (path === "/admin/threads/owner/trace") {
      return Response.json({
        thread: "owner", turnId: u.searchParams.get("turn") || "turn:demo", started: 1700000000000, last: 1700000000800,
        requests: 1, tools: 1, children: 0, failures: 0, running: 0, input: 100, output: 20, cached: 50, cacheInput: 100, cost: 0.002, truncated: false,
        observations: [
          { id: "req-done", kind: "model", actor: "thread", turn: "turn:demo", inputId: "web:demo", label: "demo/demo-model", status: "done", started: 1700000000000, ended: 1700000000600, input: 100, output: 20, cached: 50, written: 0, reasoning: 0, cost: 0.002, firstEvent: 80, firstToken: 90, alarmWait: 0, callId: "", calls: ["call-1"], parentCall: "", dispatch: "" },
          { id: "tool-demo", kind: "tool", actor: "thread", turn: "turn:demo", inputId: "web:demo", label: "web_search", status: "done", started: 1700000000100, ended: 1700000000500, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "call-1", calls: [], parentCall: "", dispatch: "" },
        ],
      });
    }
    if (path === "/admin/threads/owner/subagents") {
      return Response.json([{
        id: "sample-child",
        summary: "检查样例",
        task: "查看测试结果",
        status: "running",
        createdAt: 1,
        lastActiveAt: Date.now(),
        workspace: {
          parentSandboxId: wsDefaultId,
          mode: "branch",
          placement: "shared",
          storageKind: "layerfs",
          project: "workspace",
          branch: "sa-sample-child",
          mergeStatus: "pending",
          reclaimStatus: "active",
        },
      }]);
    }
    if (path.endsWith("/subagents")) return Response.json([]);
    if (path === "/admin/subagents/sample-child/history") return Response.json({ summary: "检查样例", status: "running", syncedAt: 2, entries: [] });
    if (path.endsWith("/history")) return Response.json({ entries: [] });
    if (method === "POST" && path === "/admin/threads/owner/compact") {
      window.qaCompactState.compacting = true;
      return Response.json({ status: "started", taskId: 1 });
    }

    if (path === "/admin/cua/devices") return Response.json({ setup: "managed", configured: true, online: true, enabled: true, available: true, revision: "r1", devices: [] });
    if (path === "/admin/mcp/servers") return Response.json({ servers: [] });
    if (path === "/admin/cloudflare") return Response.json({ available: false, domain: null, scopes: [] });
    if (path === "/admin/cloudflare/changes") return Response.json([]);

    if (path === "/admin/threads/owner/workspace/resources") {
      return Response.json({
        assignedSandboxId: wsDefaultId, capacity: 256,
        resources: [
          { id: wsDefaultId, owner: "owner", createdAt: 0, kind: "cloudflare", providerId: "cloudflare", name: "owner", isDefault: true, runningSubagents: 0, storage: "scratch" },
          { id: wsExtraId, owner: "owner", createdAt: Date.UTC(2026, 11, 1, 2, 0), kind: "cloudflare", providerId: "cloudflare", name: "resource:" + "2".repeat(64), label: "代码审计", isDefault: false, runningSubagents: 0, storage: "layerfs" },
        ],
      });
    }
    if (path === "/admin/threads/owner/workspace") {
      if (u.searchParams.get("sandboxId") === wsExtraId) {
        return Response.json({
          container: "running", storage: "layerfs",
          instance: { active: "basic", configured: "basic", configuredScratch: "lite", inlineCommit: true, restartRequired: false },
          resources: { capturedAt: Date.UTC(2026, 11, 1, 2, 11), cgroupMemoryBytes: 128 * 1024 * 1024, cgroupMemoryPeakBytes: 192 * 1024 * 1024, cgroupMemoryLimitBytes: 1024 * 1024 * 1024, cgroupCpuUsageMs: 420, cgroupPidsCurrent: 6, daemonPid: 102, daemonRssKb: 32768, daemonHwmKb: 49152, daemonThreads: 4 },
          subMounts: [{ mountKey: "sub:sample-child", mountPath: "/workspaces/m/001122334455", branch: "sa-sample-child", readOnly: false }],
          scratch: { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null },
          layerfs: {
            configured: true, objects: 3, bytes: 2048, maxBytes: 1048576, truncated: false,
            lastColdStart: {
              startedAt: Date.UTC(2026, 11, 1, 2, 10), operation: "exec", totalMs: 412,
              phases: { reset: 8, credentials: 6, mount: 310, execute: 52, commit: 36 },
              helper: { ms: 295, startupMs: 45, containerMs: 4, execRequestMs: 6, ipcMs: 10, steps: [{ name: "mount", ms: 180, spans: [] }] },
              executeDetail: { containerMs: 1, execRequestMs: 4, ipcMs: 7, startupMs: 28, helperMs: 12, commandMs: 8 },
              commitDetail: { containerMs: 1, execRequestMs: 3, ipcMs: 5, startupMs: 22, helperMs: 5, cliMs: 27, cliSteps: { dispatchMs: 1, byNameMs: 3, recordsMs: 2, hostArgsMs: 1, storeOpenMs: 5, commitRpcMs: 12, closeStoresMs: 1, closeSessionsMs: 2 }, daemonMs: 14 },
              commitStatus: "unchanged", committed: false, commitMode: "inline", samplingOverheadMs: 1,
            },
            warm: {
              updatedAt: Date.UTC(2026, 11, 1, 2, 11), windowSize: 128, totalOps: 5, coldStarts: 1,
              commitCounts: { committed: 2, unchanged: 1, skipped: 2, failed: 0, unknown: 0 },
              coldCommitCounts: { committed: 0, unchanged: 1, skipped: 0, failed: 0, unknown: 0 },
              commitModes: { inline: 1, separate: 2, skipped: 2 },
              byOperation: {
                read: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { committed: 0, unchanged: 0, skipped: 2, failed: 0, unknown: 0 }, totalMs: { count: 2, windowCount: 2, p50: 14, p95: 18, min: 10, max: 18, avg: 14 }, executeMs: { count: 2, windowCount: 2, p50: 13, p95: 17, min: 9, max: 17, avg: 13 }, breakdown: { ioMs: { count: 2, windowCount: 2, p50: 3, p95: 4, min: 2, max: 4, avg: 3 } } },
                exec: { count: 1, windowCount: 1, failedCount: 0, commitCounts: { committed: 0, unchanged: 1, skipped: 0, failed: 0, unknown: 0 }, totalMs: { count: 1, windowCount: 1, p50: 38, p95: 38, min: 38, max: 38, avg: 38 }, executeMs: { count: 1, windowCount: 1, p50: 18, p95: 18, min: 18, max: 18, avg: 18 }, commitMs: { count: 1, windowCount: 1, p50: 19, p95: 19, min: 19, max: 19, avg: 19 }, breakdown: { cliMs: { count: 1, windowCount: 1, p50: 15, p95: 15, min: 15, max: 15, avg: 15 }, storeOpenMs: { count: 1, windowCount: 1, p50: 4, p95: 4, min: 4, max: 4, avg: 4 }, commitRpcMs: { count: 1, windowCount: 1, p50: 9, p95: 9, min: 9, max: 9, avg: 9 } } },
                mutate: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { committed: 2, unchanged: 0, skipped: 0, failed: 0, unknown: 0 }, totalMs: { count: 2, windowCount: 2, p50: 44, p95: 52, min: 36, max: 52, avg: 44 }, executeMs: { count: 2, windowCount: 2, p50: 16, p95: 20, min: 12, max: 20, avg: 16 }, commitMs: { count: 2, windowCount: 2, p50: 27, p95: 31, min: 23, max: 31, avg: 27 }, breakdown: { cliMs: { count: 2, windowCount: 2, p50: 21, p95: 25, min: 17, max: 25, avg: 21 }, daemonMs: { count: 2, windowCount: 2, p50: 11, p95: 13, min: 9, max: 13, avg: 11 } } },
              },
              byCommitStatus: {
                committed: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { committed: 2, unchanged: 0, skipped: 0, failed: 0, unknown: 0 }, totalMs: { count: 2, windowCount: 2, p50: 44, p95: 52, min: 36, max: 52, avg: 44 }, commitMs: { count: 2, windowCount: 2, p50: 27, p95: 31, min: 23, max: 31, avg: 27 }, breakdown: {} },
                unchanged: { count: 1, windowCount: 1, failedCount: 0, commitCounts: { committed: 0, unchanged: 1, skipped: 0, failed: 0, unknown: 0 }, totalMs: { count: 1, windowCount: 1, p50: 38, p95: 38, min: 38, max: 38, avg: 38 }, commitMs: { count: 1, windowCount: 1, p50: 19, p95: 19, min: 19, max: 19, avg: 19 }, breakdown: {} },
                skipped: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { committed: 0, unchanged: 0, skipped: 2, failed: 0, unknown: 0 }, totalMs: { count: 2, windowCount: 2, p50: 14, p95: 18, min: 10, max: 18, avg: 14 }, breakdown: {} },
              },
              samplingOverheadMs: { count: 5, windowCount: 5, p50: 0, p95: 1, min: 0, max: 1, avg: 0.2 },
            },
          },
          objects: { files: [], totalBytes: 0, truncated: false },
        });
      }
      return Response.json({
        container: "stopped", storage: "scratch",
        scratch: { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null },
        layerfs: { configured: true, objects: 0, bytes: 0, maxBytes: 1048576 },
        objects: {
          files: [
            { key: "home/notes/demo.md", bytes: 24, uploadedAt: Date.UTC(2026, 11, 1, 2, 10) },
            { key: "home/projects/app.ts", bytes: 42, uploadedAt: Date.UTC(2026, 11, 1, 2, 12) },
          ],
          totalBytes: 66, truncated: false,
        },
      });
    }
    if (path === "/admin/threads/owner/workspace/file") {
      return new Response("# 示例笔记\n持久文件正文", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }

    if (path === "/admin/logs") return Response.json({ logs: [] });
    if (path === "/admin/alerts") return Response.json({ alerts: [] });
    if (path === "/admin/deliveries") return Response.json({ deliveries: degraded ? [
      { id: "delivery-ok", state: "sent", messageId: "42", createdAt: Date.now() },
      { id: "delivery-failed", state: "failed", error: "IM 断线", createdAt: Date.now() },
    ] : [] });
    if (path === "/admin/mind/overview") return Response.json({ self: { name: "Joule", persona: "独立个人助手", boundaries: "信息墙", style: "简洁", updatedAt: Date.now() }, owner: { summary: "Owner", preferences: "简洁", updatedAt: Date.now() }, counts: { people: 1, memories: 1, commitmentsActive: 1, inboxUnread: 1, proposalsPending: 1, conversations: 2 } });
    if (path === "/admin/mind/people") return Response.json({ people: [{ id: "p1", displayName: "Alice", relationship: "同事", notes: "", updatedAt: Date.now(), identities: [{ channel: "email", externalId: "alice@example.test" }] }] });
    if (path === "/admin/mind/commitments") return Response.json({ commitments: [{ id: "c1111111-1111-4111-8111-111111111111", title: "跟进验收", detail: "", status: "active", dueAt: null, thread: "owner", personId: null, firedAt: null, createdAt: Date.now(), updatedAt: Date.now() }] });
    if (path === "/admin/mind/memories") return Response.json({ items: [], total: 0, page: 1, limit: 25 });
    if (path === "/admin/mind/inbox") return Response.json({ items: [{ id: "i1111111-1111-4111-8111-111111111111", channel: "email", sourceThread: "owner", senderId: "alice@example.test", senderLabel: "Alice", summary: "进度询问", rawExcerpt: "请查收", status: "unread", createdAt: Date.now(), updatedAt: Date.now() }] });
    if (path === "/admin/skills") return Response.json({ skills: [{ name: "demo-skill", description: "示例技能", enabled: true, files: 1 }] });
    if (path === "/admin/skills/demo-skill") return Response.json({ name: "demo-skill", body: "---\nname: demo-skill\ndescription: 示例技能\n---\n", files: {} });
    if (path === "/admin/skill-runtime") return Response.json({ skills: [] });
    if (path === "/admin/proposals") return Response.json({ proposals: [{ id: "p1111111-1111-4111-8111-111111111111", tier: 2, action: "mail_send", summary: "外发邮件", payloadJson: "{}", sourceThread: "owner", status: "pending", resultJson: null, createdAt: Date.now(), decidedAt: null }] });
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
          { id: "external", label: "外部通道", badge: "沙箱与媒体隔离", summary: "外部 IM", isolation: "ext:<scope>" },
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
    if (path === "/admin/event-sources") {
      const settings = { intervalS: 60, mergeWindowS: 30, budgetPerHour: 60, filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] } };
      return Response.json({
        sources: [{
          id: "github", configured: true, paused: false, cursor: null, lastPollAt: null, settings,
          held: 0, budget: { used: 25, perHour: 60 }, degraded: false, failures: 0, lastErrorCode: null,
        }],
        watch: { topic: false }, runs: [],
        github: { connections: { configured: true, slug: "demo", identities: [], installations: [] }, configured: true, revision: "r1", count: 2052, capacity: 5000, pendingCapacity: 200, value: { repositoryIds: [], selections: [], paused: false, settings }, receipts: [] },
      });
    }
    if (path === "/admin/schedules") {
      return Response.json([
        { id: "11111111-1111-4111-8111-111111111111", name: "农历中秋", prompt: "祝节日快乐", conversation: "owner", status: "active", rule: { kind: "lunar", freq: "yearly", month: 8, day: 15, hour: 9, minute: 0, leap: "skip" }, runs: [], failures: 0, next_fire_at: Date.UTC(2030, 8, 12, 1, 0) },
      ]);
    }
    if (path === "/admin/mailboxes") {
      if (method === "POST") {
        window.qaMailbox = JSON.parse(init.body).local + "@example.test";
        return Response.json({ address: window.qaMailbox });
      }
      return Response.json({ configured: true, domain: "example.test", addresses: window.qaMailbox ? [window.qaMailbox] : [] });
    }
    if (path.startsWith("/admin/mail/")) {
      const mail = { id: "a".repeat(64), seq: 1, mailbox: window.qaMailbox || "joule@example.test", recipient: window.qaMailbox || "joule@example.test", sender: "Alice@Example.test", replyTo: "Alice@Example.test", subject: "进度", at: Date.now(), status: "received" };
      if (path === "/admin/mail/messages") return Response.json({ messages: [mail], next: null });
      if (path === "/admin/mail/messages/" + mail.id) return Response.json({ message: mail, text: "请查收", attachments: [] });
      if (path === "/admin/mail/send") {
        window.qaReply = JSON.parse(init.body);
        return Response.json({ ...mail, id: "b".repeat(64), status: "sent" });
      }
    }
    return Response.json({ ok: true });
  };
}

async function test({ call, evaluate, errors }) {
  const settle = () => evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const waitFor = (fn, ...args) => evaluate(async (src, a) => {
    const pred = new Function("...args", "return (" + src + ")(...args)");
    const end = performance.now() + 4000;
    while (!pred(...a)) {
      if (performance.now() >= end) throw Error("等待条件超时：" + src);
      await new Promise(requestAnimationFrame);
    }
  }, fn.toString(), args);
  const click = s => evaluate(sel => {
    const el = document.querySelector(sel);
    if (!el) throw Error("元素不存在：" + sel);
    el.click();
  }, s);
  const fill = (s, val) => evaluate((sel, v) => {
    const el = document.querySelector(sel);
    if (!el) throw Error("输入框不存在：" + sel);
    el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, s, val);
  const keys = { Escape: 27, Enter: 13 };
  const key = async name => {
    const p = { key: name, code: name, windowsVirtualKeyCode: keys[name] };
    await call("Input.dispatchKeyEvent", { type: name === "Enter" ? "keyDown" : "rawKeyDown", text: name === "Enter" ? "\r" : "", ...p });
    await call("Input.dispatchKeyEvent", { type: "keyUp", ...p });
    await settle();
  };
  const viewport = (width, height) => call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  const screenshot = async (name) => {
    if (!process.env.ADMIN_UI_SCREENSHOTS) return;
    const { data } = await call("Page.captureScreenshot", { format: "png" });
    await mkdir(process.env.ADMIN_UI_SCREENSHOTS, { recursive: true });
    await writeFile(join(process.env.ADMIN_UI_SCREENSHOTS, name + ".png"), Buffer.from(data, "base64"));
  };
  const navigate = async path => {
    await call("Page.navigate", { url: "http://127.0.0.1:" + server.address().port + path });
    await evaluate(async () => {
      if (document.readyState !== "complete") await new Promise(r => addEventListener("load", r, { once: true }));
    });
    await settle();
  };
  const assertNoOverflow = async (label) => {
    const dims = await evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
    assert.ok(dims.scroll <= dims.inner, `${label} 横向溢出: scrollWidth=${dims.scroll} > innerWidth=${dims.inner}`);
  };
  const count = path => evaluate(p => window.qaCalls.filter(c => c.path === p).length, path);
  const waitForModuleReady = id => waitFor(
    mod => document.body.classList.contains("in-module")
      && document.getElementById("module-stage")?.dataset.module === mod
      && Boolean(document.querySelector("#module-stage .m-title")?.textContent?.trim()),
    id,
  );

  await call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + fixtures.toString() + ")(" + JSON.stringify(eventMessages()) + "," + JSON.stringify(groupDemoMessages()) + "," + JSON.stringify(fullCommit) + ")" });
  await viewport(1440, 960);
  await navigate("/admin/");

  // 1. Hub render & auth HUD
  await waitFor(() => document.querySelectorAll("#nodes-layer .node").length === 9);
  await waitFor(() => !document.getElementById("logout").hidden && document.getElementById("login-form").hidden);
  assert.equal(await evaluate(() => document.getElementById("command-box").hidden), false);
  assert.equal(await evaluate(() => document.getElementById("env-pop").hidden), true);
  assert.equal(await evaluate(() => document.getElementById("commit").textContent), fullCommit);
  assert.deepEqual(await evaluate(() => window.qaCalls.map(c => c.path).sort()), [
    "/__dev/sim", "/admin/health", "/admin/live/ticket", "/admin/overview", "/admin/session",
  ]);
  await evaluate(() => window.qaResumeBootstrap());
  await settle();
  const commitWidth = await evaluate(() => document.getElementById("commit").getBoundingClientRect().width);
  assert.ok(commitWidth > 0 && commitWidth < 90, `commit 应裁剪至约 7ch 宽度，实际 ${commitWidth}`);
  await assertNoOverflow("desktop-1440-hub");
  await screenshot("desktop-hub");

  // 2. IM routes (#v=im & #v=qq) + Escape return to Hub
  for (const hash of ["#v=im", "#v=qq"]) {
    await evaluate(h => { location.hash = h; }, hash);
    await waitForModuleReady("qq");
    assert.match(await evaluate(() => document.querySelector("#module-stage .m-title")?.textContent || ""), /^IM$/);
    await key("Escape");
    await waitFor(() => !document.body.classList.contains("in-module"));
  }

  // 3. Visit all 11 modules via Hub clicks & test subtab switching
  const hubModules = [
    ["#joule-wrap", "chat"],
    ['.node[data-id="qq"] .pixel-obj', "qq"],
    ['.node[data-id="model"] .pixel-obj', "model"],
    ['.node[data-id="usage"] .pixel-obj', "usage"],
    ['.node[data-id="memory"] .pixel-obj', "memory"],
    ['.node[data-id="events"] .pixel-obj', "events"],
    ['.node[data-id="cron"] .pixel-obj', "cron"],
    ['.node[data-id="sandbox"] .pixel-obj', "sandbox"],
    ['.node[data-id="mcp"] .pixel-obj', "mcp"],
    ['.node[data-id="proposals"] .pixel-obj', "proposals"],
    ["#core-status-pill", "diag"],
  ];
  const subtabChecks = {
    memory: ["data-mtab", ["entries", "mind", "commitments", "skills", "threads"]],
    events: ["data-etab", ["sources", "mail", "audit"]],
    mcp: ["data-mcptab", ["servers", "cua", "cf"]],
    proposals: ["data-ptab", ["proposals", "inbox"]],
    diag: ["data-dtab", ["health", "policy", "alerts", "ops"]],
  };
  const assertChatAtBottom = async (label) => {
    await waitFor(() => {
      const b = document.getElementById("chat-stream-box");
      return Boolean(b && b.clientHeight > 0 && b.scrollHeight > b.clientHeight + 200);
    });
    await evaluate(() => new Promise((r) => setTimeout(r, 120)));
    const dims = await evaluate(() => {
      const b = document.getElementById("chat-stream-box");
      return b ? { st: b.scrollTop, ch: b.clientHeight, sh: b.scrollHeight } : null;
    });
    assert.ok(dims && dims.st > 200 && dims.st + dims.ch >= dims.sh - 2, `${label} 未贴底: ${JSON.stringify(dims)}`);
  };

  for (const [trigger, modId] of hubModules) {
    await click(trigger);
    await waitForModuleReady(modId);
    if (modId === "chat") {
      await assertChatAtBottom("首次从总览进入会话");
      const cv = await evaluate(() => getComputedStyle(document.querySelector(".chat-turn")).contentVisibility);
      assert.equal(cv, "visible");
    }
    await assertNoOverflow(`desktop-1440-${modId}`);
    if (subtabChecks[modId]) {
      const [attr, tabs] = subtabChecks[modId];
      for (const tab of tabs) {
        await click(`[${attr}="${tab}"]`);
        await waitFor((a, t) => document.querySelector(`[${a}="${t}"]`)?.classList.contains("is-on"), attr, tab);
        if (modId === "events" && tab === "sources") {
          await waitFor(() => document.querySelector('[data-es-sel="gh"]'));
          const gh = await evaluate(() => {
            const card = document.querySelector('[data-es-sel="gh"]');
            const queue = card.querySelector(".hw-chip");
            return { text: card.textContent, queue: queue.textContent, warn: queue.classList.contains("is-warn") };
          });
          assert.match(gh.text, /25 \/ 60/);
          assert.doesNotMatch(gh.text, /2052 \/ 5000|\b200\b/);
          assert.equal(gh.queue, "合并队列 0");
          assert.equal(gh.warn, false);
        }
        await assertNoOverflow(`desktop-1440-${modId}-${tab}`);
      }
    }
    if (modId === "cron") {
      await waitFor(() => /农历中秋|每年农历八月十五/.test(document.getElementById("module-stage")?.textContent || ""));
    }
    await key("Escape");
    await waitFor(() => !document.body.classList.contains("in-module"));
  }

  // 3b. 返回总览后再重进会话仍稳定贴底
  await click("#joule-wrap");
  await waitForModuleReady("chat");
  await assertChatAtBottom("返回总览后重进会话");
  await key("Escape");
  await waitFor(() => !document.body.classList.contains("in-module"));

  // 4. Events -> Joule 邮箱: mailbox create & mail reply POST
  await evaluate(() => { location.hash = "#v=events/mail"; });
  await waitFor(() => Boolean(document.querySelector("#mail-mb-create")));
  await fill("#mail-new-local", "joule");
  await evaluate(() => document.querySelector("#mail-mb-create").requestSubmit());
  await waitFor(() => window.qaMailbox === "joule@example.test");
  await waitFor(() => Boolean(document.querySelector('[data-mail-pick]')));
  await click('[data-mail-pick]');
  await waitFor(() => Boolean(document.querySelector("#mail-reply-btn")));
  await click("#mail-reply-btn");
  await waitFor(() => Boolean(document.querySelector("#mail-send-form")));
  await fill("#mail-to", "alice@example.test");
  await fill("#mail-body", "收到");
  await evaluate(() => document.querySelector("#mail-send-form").requestSubmit());
  await waitFor(() => window.qaReply?.replyToId === "a".repeat(64));

  // 5. Diag -> 权限: tool-policy PUT
  await evaluate(() => { location.hash = "#v=diag/policy"; });
  await waitFor(() => Boolean(document.querySelector("#pol-q")));
  await fill("#pol-q", "subagent");
  await waitFor(() => Boolean(document.querySelector('[data-pol="auto:subagent"]')));
  await click('[data-pol="auto:subagent"]');
  await waitFor(() => Boolean(document.querySelector("#pol-save")));
  await click("#pol-save");
  await waitFor(() => Boolean(window.qaPolicyUpdate && Array.isArray(window.qaPolicyUpdate.value?.autonomous)));

  // 6. Sandbox: pool switcher + file tree + preview + LayerFS commit/timing diagnostics
  await evaluate(() => { location.hash = "#v=sandbox"; });
  await waitFor(() => Boolean(document.querySelector('[data-sb-file="home/notes/demo.md"]')));
  assert.match(await evaluate(() => document.getElementById("module-stage").textContent), /代码审计/);
  await click('[data-sb-file="home/notes/demo.md"]');
  await waitFor(() => (document.getElementById("sb-editor")?.value || "").includes("示例笔记"));
  await click(`[data-ws="sbx:${"2".repeat(64)}"]`);
  await waitFor(() => Boolean(document.querySelector(".sb-layerfs-diag")));
  assert.match(await evaluate(() => document.querySelector(".sb-layerfs-diag").textContent), /实际提交 2/);
  assert.match(await evaluate(() => document.querySelector(".sb-layerfs-diag").textContent), /无变更 2/);
  assert.match(await evaluate(() => document.querySelector(".sb-layerfs-diag").textContent), /内联 exec\+commit/);
  assert.match(await evaluate(() => document.querySelector(".sb-layerfs-diag").textContent), /daemon #102/);
  assert.match(await evaluate(() => document.querySelector(".sb-layerfs-diag").textContent), /byName 3 ms/);
  assert.match(await evaluate(() => document.querySelector(".sb-layerfs-diag").textContent), /storeOpen 5 ms/);
  assert.match(await evaluate(() => document.querySelector(".sb-layerfs-diag").textContent), /commitRpc\(余\) 12 ms/);
  await assertNoOverflow("desktop-sandbox-layerfs");

  // 7. Chat: trace drawer, compact POST, WS live invalidation, scroll-up preservation & thread switch bottom pinning
  await evaluate(() => { location.hash = "#v=chat"; });
  await waitFor(() => Boolean(document.querySelector('.chat-turn[data-turn="turn:demo"] .chat-turn-link')));
  await assertChatAtBottom("路由重进会话");
  await click('.chat-turn[data-turn="turn:demo"] .chat-turn-link');
  await waitFor(() => Boolean(document.querySelector("#trace-tree .execution-node")));
  await click("#trace-close");
  await waitFor(() => !document.querySelector("#trace-tree"));

  await click("#chat-compact");
  await waitFor(() => window.qaCalls.some(c => c.path === "/admin/threads/owner/compact" && c.method === "POST"));
  await waitFor(() => /压缩中/.test(document.querySelector("#chat-status-pill")?.textContent || ""));
  assert.equal(await evaluate(() => Boolean(document.querySelector("#chat-compact")?.disabled)), true);
  assert.ok(await evaluate(() => window.qaCalls.some(c => c.method === "POST" && c.path === "/admin/live/ticket")));
  assert.ok(await evaluate(() => window.qaLiveSockets.some(s => s.url.includes("/admin/live?ticket="))));

  const chatBeforeSwitch = await count("/admin/threads/owner/chat");
  await evaluate(() => {
    window.qaCompactState.switchCompacting = true;
    window.qaLiveSockets.at(-1).emitNotice({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() });
  });
  await waitFor(prev => window.qaCalls.filter(c => c.path === "/admin/threads/owner/chat").length > prev, chatBeforeSwitch);
  await waitFor(() => /切换模型压缩中/.test(document.querySelector("#chat-status-pill")?.textContent || ""));
  await assertNoOverflow("desktop-chat-switch-compacting");

  // 用户主动上翻后，后续 WS 推送（含新消息与压缩状态恢复）不得把视口拉回底部
  await evaluate(() => {
    const b = document.getElementById("chat-stream-box");
    b.scrollTop = 180;
    b.dispatchEvent(new Event("scroll"));
    window.qaOwnerMessages = [
      ...window.qaOwnerMessages,
      { id: "ws-new-msg", role: "assistant", source: "web", name: "Joule", at: Date.UTC(2026, 11, 1, 2, 32), status: "done", turnId: "turn:ws-new", assets: [], text: "上翻后到达的新回复\n".repeat(4) },
    ];
  });
  const chatBeforeWs = await count("/admin/threads/owner/chat");
  await evaluate(() => {
    window.qaCompactState = { compacting: false, switchCompacting: false };
    window.qaLiveSockets.at(-1).emitNotice({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() });
  });
  await waitFor(prev => window.qaCalls.filter(c => c.path === "/admin/threads/owner/chat").length > prev, chatBeforeWs);
  await waitFor(() => !/压缩中/.test(document.querySelector("#chat-status-pill")?.textContent || ""));
  await waitFor(() => Boolean(document.querySelector('[data-chat-turn="turn:ws-new"]')));
  await settle();
  const afterScrollUpTop = await evaluate(() => document.getElementById("chat-stream-box").scrollTop);
  assert.ok(Math.abs(afterScrollUpTop - 180) <= 2, `用户上翻位置被刷新覆盖: scrollTop=${afterScrollUpTop}`);

  // 切换线程及切回主人线程均应自动定位到底部
  await click('[data-thread-pick="group:demo"]');
  await waitFor(() => document.querySelectorAll("#chat-stream-box .chat-msg").length === 16);
  await assertChatAtBottom("切换到演示群线程");
  await click('[data-thread-pick="owner"]');
  await waitFor(() => Boolean(document.querySelector('[data-chat-turn="turn:ws-new"]')));
  await assertChatAtBottom("切回主人线程");
  await screenshot("desktop-chat");

  // 8. 1920x1080 desktop + 390x844 & 320x844 mobile zero horizontal overflow
  await viewport(1920, 1080);
  await settle();
  await assertNoOverflow("desktop-1920-chat");
  await key("Escape");
  await waitFor(() => !document.body.classList.contains("in-module"));
  await assertNoOverflow("desktop-1920-hub");

  for (const width of [390, 320]) {
    await viewport(width, 844);
    await settle();
    await assertNoOverflow(`mobile-${width}-hub`);
    await evaluate(() => { location.hash = "#v=chat"; });
    await waitForModuleReady("chat");
    await assertNoOverflow(`mobile-${width}-chat`);
    await evaluate(() => { location.hash = "#v=diag/policy"; });
    await waitForModuleReady("diag");
    await assertNoOverflow(`mobile-${width}-diag-policy`);
    await evaluate(() => { location.hash = "#v=sandbox"; });
    await waitForModuleReady("sandbox");
    await click(`[data-ws="sbx:${"2".repeat(64)}"]`);
    await waitFor(() => Boolean(document.querySelector(".sb-layerfs-diag")));
    await assertNoOverflow(`mobile-${width}-sandbox-layerfs`);
    await key("Escape");
    await waitFor(() => !document.body.classList.contains("in-module"));
  }

  assert.deepEqual(await evaluate(() => window.qaCalls.filter(c => c.method !== "GET" && c.path !== "/admin/live/ticket")), [
    { path: "/admin/mailboxes", method: "POST" },
    { path: "/admin/mail/send", method: "POST" },
    { path: "/admin/tool-policy", method: "PUT" },
    { path: "/admin/threads/owner/compact", method: "POST" },
  ]);

  await viewport(1440, 960);
  await navigate("/admin/?degraded");
  await evaluate(() => window.qaResumeBootstrap());
  await waitFor(() => document.querySelector("body.degraded #core-status-text")?.textContent === "7/9 · IM");

  const danger = "rgb(255, 90, 54)";
  const diagAccent = "rgb(56, 189, 248)";
  const assertColor = async (selector, expected, { property = "backgroundColor", pseudo = null, count } = {}) => {
    const colors = await evaluate((sel, prop, part) =>
      Array.from(document.querySelectorAll(sel), el => getComputedStyle(el, part)[prop]), selector, property, pseudo);
    assert.ok(colors.length, selector);
    if (count !== undefined) assert.equal(colors.length, count, selector);
    for (const color of colors) assert.equal(color, expected, `${selector}${pseudo ?? ""} ${property}`);
  };

  await click("#core-status-pill");
  await waitForModuleReady("diag");
  await assertColor(".diag-beacon.is-err", danger, { count: 2 });
  const ok = await evaluate(() => getComputedStyle(document.querySelector(".diag-beacon.is-ok")).backgroundColor);
  assert.notEqual(ok, danger, "IM 降级时就绪组件不应显示故障红色");
  await assertColor(".diag-beacon.is-ok", ok, { count: 7 });
  await assertColor("#diag-probe", diagAccent);

  await click('[data-dtab="policy"]');
  await waitFor(() => document.querySelector(".diag-cov-seg.is-enabled"));
  await assertColor(".diag-cov-seg.is-enabled", diagAccent);
  await click('[data-dtab="alerts"]');
  await waitFor(() => document.querySelector(".diag-alerts-split .px-badge.ok"));
  await assertColor(".diag-alerts-split .px-badge.ok", ok, { pseudo: "::before" });
  await click('[data-dtab="ops"]');
  await waitFor(() => document.querySelector("#ops-save-btn"));
  await assertColor("#ops-save-btn", diagAccent);
  await assertColor(".px-switch.is-on", "rgba(56, 189, 248, 0.14)");
  await assertColor(".px-switch.is-on", diagAccent, { property: "borderTopColor" });
  await assertColor(".px-switch.is-on", diagAccent, { pseudo: "::after" });

  await evaluate(() => { location.hash = "#v=im"; });
  await waitForModuleReady("qq");
  await waitFor(() => document.querySelectorAll(".qq-deliv-item").length === 2);
  await assertColor("#q-add-form .px-btn.accent", "rgb(7, 187, 209)");
  await assertColor(".qq-pipeline-kicker .px-badge.err", danger, { pseudo: "::before" });
  await assertColor(".qq-pipe-node.is-err", "rgba(255, 90, 54, 0.56)", { property: "borderTopColor" });
  await assertColor(".qq-pipe-link.is-err", danger, { property: "color", count: 2 });
  await assertColor(".qq-deliv-item:not(.is-err)", ok, { property: "borderLeftColor" });
  await assertColor(".qq-deliv-item:not(.is-err) .p-pip", ok);
  await assertColor(".qq-deliv-item:not(.is-err) .px-badge.ok", ok, { pseudo: "::before" });
  await assertColor(".qq-deliv-item.is-err", danger, { property: "borderLeftColor" });
  await assertColor(".qq-deliv-item.is-err .p-pip.red", danger);
  await assertColor(".qq-deliv-item.is-err .px-badge.err", danger, { pseudo: "::before" });
  assert.deepEqual(errors, []);
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await openChrome(test);
  console.log("D7 空间管理台桌面/窄屏、11 模块、Subtab、WS 推送与交互回归通过。");
} finally {
  server.closeAllConnections();
  server.close();
}
