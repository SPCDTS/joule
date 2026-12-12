import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

test("usage 视图加载统计、图表、请求列表并打开请求与工具详情弹窗", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  globalThis.fetch = async (path, opts) => {
    calls.push([opts?.method ?? "GET", String(path)]);
    if (String(path).startsWith("/admin/usage")) {
      return Response.json({
        summary: { requests: 2, failed: 0, running: 0, measured: 2, inputTokens: 1000, outputTokens: 250, reasoningTokens: 40, cacheRead: 200, cacheInputTokens: 1000, cacheMeasured: 2, costUsd: 0.012, doneCount: 2, avgDuration: 500, avgTtft: 120, avgFirstEvent: 120, durationP50: 450, durationP95: 550 },
        series: [{ at: Date.now() - 3600_000, requests: 2, inputTokens: 1000, outputTokens: 250 }],
        models: [{ model: "faux/test", requests: 2, inputTokens: 1000, outputTokens: 250, costUsd: 0.012 }],
        choices: ["faux/test"], bucket: 3600_000, retainedSince: Date.now() - 3600_000,
        retention: { metadataDays: 30, detailsDays: 7, maxRequests: 20000, maxDetailBytes: 128 * 1024 * 1024 },
      });
    }
    if (String(path).startsWith("/admin/requests?")) {
      return Response.json({ requests: [{ id: "req-1", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.now(), endedAt: Date.now(), provider: "faux", model: "test", status: "done", inputTokens: 1000, outputTokens: 250, cacheRead: 200, cacheWrite: 0, reasoningTokens: 40, durationMs: 500, contextWindow: 8192, detailAvailable: true }] });
    }
    if (String(path) === "/admin/requests/req-1") {
      const callText = JSON.stringify({ arguments: { x: 1 } });
      return Response.json({
        request: { id: "req-1", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.now(), endedAt: Date.now(), provider: "faux", model: "test", status: "done", inputTokens: 1000, outputTokens: 250, cacheRead: 200, cacheWrite: 0, reasoningTokens: 40, durationMs: 500, contextWindow: 8192, toolCalls: [{ id: "call_mock_1", name: "codemode" }, { id: "call_legacy_missing", name: "legacy_tool" }] },
        tools: [{ id: "11111111-2222-4333-8444-555555555555", callId: "call_mock_1", name: "codemode", status: "done", detailAvailable: true }],
        context: {
          system: { text: "sys", chars: 3, truncated: false },
          messages: [
            { role: "assistant", text: callText, blocks: [{ kind: "toolCall", id: "call_mock_1", name: "codemode", start: 0, end: callText.length }], chars: callText.length, truncated: false },
            { role: "toolResult", toolCallId: "call_mock_1", toolName: "codemode", text: "paired-result-42", chars: 16, truncated: false },
          ],
          tools: [{ name: "codemode", text: "{}", chars: 2, truncated: false }], messageCount: 2, toolCount: 1, omittedMessages: 0, chars: { system: 3, messages: callText.length + 16, tools: 2 }, truncated: false,
        },
        response: { text: "完成", chars: 2, truncated: false }, detailAvailable: true,
      });
    }
    if (String(path) === "/admin/tools/11111111-2222-4333-8444-555555555555") {
      return Response.json({
        id: "11111111-2222-4333-8444-555555555555", thread: "owner", binding: { turnId: "turn:1", inputId: "web:1", generation: 0 }, callId: "call_mock_1", name: "codemode",
        startedAt: Date.now(), endedAt: Date.now(), status: "done", detailAvailable: true,
        arguments: { text: JSON.stringify({ code: "return 42;" }), chars: 20, truncated: false },
        result: { text: JSON.stringify({ ok: true }), chars: 11, truncated: false },
      });
    }
    throw new Error("unexpected " + path);
  };

  const usage = await bundleModule("browser/usage.ts");
  usage.initUsage();
  await usage.loadUsage();
  await settle();
  assert.equal(document.getElementById("metric-requests").textContent, "2");
  assert.match(document.getElementById("requests-list").textContent, /faux\/test/);
  assert.ok(document.getElementById("token-chart").querySelectorAll("rect").length > 0);

  await usage.openRequest("req-1");
  assert.equal(document.getElementById("request-detail").open, true);
  assert.match(document.getElementById("detail-body").textContent, /系统提示/);

  // Paired toolCall result inside lazy context message block + clickable tool pill -> openTool(tools[].id UUID); unrecorded calls degrade to plain span
  const msgSummary = [...document.querySelectorAll("#detail-body summary")].find(s => s.textContent.includes("上下文消息"));
  msgSummary.parentElement.open = true;
  msgSummary.parentElement.dispatchEvent(new window.Event("toggle"));
  const firstMsg = [...msgSummary.parentElement.querySelectorAll("details")][0];
  firstMsg.open = true;
  firstMsg.dispatchEvent(new window.Event("toggle"));
  assert.match(firstMsg.textContent, /paired-result-42/);

  const unrecordedSpan = [...document.querySelectorAll("#detail-body span.pill")].find(s => s.textContent === "legacy_tool");
  assert.ok(unrecordedSpan);
  const toolPill = [...document.querySelectorAll("#detail-body button.pill")].find(b => b.textContent === "codemode");
  assert.ok(toolPill);
  await click(toolPill);
  assert.match(document.getElementById("detail-body").textContent, /return 42;/);
  assert.ok(calls.some(([, p]) => p === "/admin/tools/11111111-2222-4333-8444-555555555555"));
  assert.ok(!calls.some(([, p]) => p === "/admin/tools/call_mock_1"));

  await usage.openTool("11111111-2222-4333-8444-555555555555");
  assert.match(document.getElementById("detail-body").textContent, /return 42;/);
  assert.ok(calls.some(([, p]) => p.startsWith("/admin/requests?")));
});

test("chat 与 chat-navigation 渲染对话、步骤进度、子会话历史及导航树", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const requests = [], usageCalls = [];
  globalThis.fetch = async (path, opts) => {
    requests.push([opts?.method ?? "GET", String(path)]);
    if (String(path).startsWith("/admin/usage")) {
      usageCalls.push(String(path));
      return Response.json({
        summary: { requests: 1, failed: 0, running: 0, measured: 1, inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cacheRead: 0, cacheInputTokens: 0, cacheMeasured: 0, costUsd: 0, doneCount: 1, avgDuration: 100, avgTtft: 50, avgFirstEvent: 50, durationP50: 100, durationP95: 100 },
        series: [{ at: Date.now(), requests: 1, inputTokens: 10, outputTokens: 5 }],
        models: [{ model: "faux/test", requests: 1, inputTokens: 10, outputTokens: 5, costUsd: 0 }],
        choices: ["faux/test"], bucket: 3600_000, retainedSince: Date.now(),
        retention: { metadataDays: 30, detailsDays: 7, maxRequests: 20000, maxDetailBytes: 128 * 1024 * 1024 },
      });
    }
    if (String(path).startsWith("/admin/requests?")) {
      usageCalls.push(String(path));
      return Response.json({ requests: [{ id: "req-sub-1", thread: "group:test", actor: "11111111-1111-4111-8111-111111111111", purpose: "subagent", startedAt: Date.now(), endedAt: Date.now(), provider: "faux", model: "test", status: "done", inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0, durationMs: 100, contextWindow: 8192, detailAvailable: true }] });
    }
    if (String(path).startsWith("/admin/threads/owner/chat")) {
      return Response.json({
        messages: [
          { id: "qq:1", role: "user", source: "qq", name: "成员", text: "[image] 你好", at: 1700000000000, status: "done", turnId: "turn:1", assets: [] },
          { id: "web-out:1", role: "assistant", source: "web", name: "助手", text: "收到 **结果**\n\n- 第一条", at: 1700000001000, status: null, turnId: "turn:1", assets: [] },
          { id: "internal:a", role: "user", source: "github", name: "GitHub", text: "[外部事件] github · 事件 1 件 · 10-27 16:20（北京时间）\n1. ref=https://github.com/SPCDTS/cs_agent/pull/1 · 主题：SPCDTS/cs_agent: PR · 10-27 16:20\n   merged", at: 1700000002000, status: "done", turnId: null, assets: [] },
        ],
        queued: 0, active: 0, limit: 100, revision: 0, delta: false, syncedAt: Date.now(),
      });
    }
    if (String(path).startsWith("/admin/threads/owner/progress")) {
      return Response.json([{ turnId: "turn:1", active: false, steps: [{ title: "检查状态", status: "done" }] }]);
    }
    if (String(path) === "/admin/threads/group%3Atest/subagents") {
      return Response.json([{ id: "11111111-1111-4111-8111-111111111111", task: "子任务", summary: "排查日志", status: "done", createdAt: Date.now() - 1000, lastActiveAt: Date.now() }]);
    }
    if (String(path).startsWith("/admin/subagents/")) {
      return Response.json({ entries: [{ id: 1, kind: "pi.user", reset: false, messages: [{ role: "user", text: "核查上下文" }, { role: "assistant", text: "已确认正常" }] }], status: "done", summary: "排查日志", syncedAt: Date.now() });
    }
    if (String(path) === "/admin/tools/tool-nest") {
      const payload = { ok: false, code: null, timedOut: true, truncated: false, rolledBack: true, stateRevision: "rev-0", stdout: "", stderr: "timeout", outputs: [], message: "Command timed out after 1s; container reset and skill state rolled back to revision rev-0" };
      return Response.json({ id: "tool-nest", name: "skill_bash", status: "error", startedAt: 1700000000200, endedAt: 1700000000400, arguments: { text: JSON.stringify({ skill: "shop", command: "sleep 5", timeoutSec: 1 }), chars: 48, truncated: false }, result: { text: JSON.stringify(payload), chars: 180, truncated: false }, structuredResult: { text: JSON.stringify(payload, null, 2), chars: 200, truncated: false }, detailAvailable: true });
    }
    if (String(path) === "/admin/threads/owner/trace?turn=turn%3A1") {
      const subId = "22222222-2222-4222-8222-222222222222";
      return Response.json({
        thread: "owner", turnId: "turn:1", started: 1700000000000, last: 1700000001200, requests: 2, tools: 2, children: 1, failures: 1, running: 0,
        input: 120, output: 30, cached: 60, cacheInput: 120, cost: 0.004, truncated: false,
        observations: [
          { id: "req-locate", kind: "model", actor: "thread", turn: "turn:1", inputId: "web:1", label: "faux/test", status: "done", started: 1700000000000, ended: 1700000000500, input: 100, output: 20, cached: 60, written: 0, reasoning: 0, cost: 0.003, firstEvent: 50, firstToken: 60, alarmWait: 5, callId: "", calls: ["c1"], parentCall: "", dispatch: "" },
          { id: "tool-outer", kind: "tool", actor: "thread", turn: "turn:1", inputId: "web:1", label: "codemode", status: "done", started: 1700000000100, ended: 1700000000450, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c1", calls: [], parentCall: "", dispatch: "" },
          { id: "tool-nest", kind: "tool", actor: "thread", turn: "turn:1", inputId: "web:1", label: "skill_bash", status: "error", started: 1700000000200, ended: 1700000000400, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c2", calls: [], parentCall: "c1", dispatch: "" },
          { id: "req-child", kind: "model", actor: subId, turn: "turn:sub", inputId: "task", label: "faux/sub", status: "done", started: 1700000000600, ended: 1700000001000, input: 20, output: 10, cached: 0, written: 0, reasoning: 0, cost: 0.001, firstEvent: 40, firstToken: 40, alarmWait: 0, callId: "", calls: [], parentCall: "", dispatch: "tool-outer" },
          { id: "turn-end", kind: "turn", actor: "thread", turn: "turn:1", inputId: "web:1", label: "web", status: "done", started: 1699999999990, ended: 1700000001200, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "", calls: [], parentCall: "", dispatch: "", timing: { queue: 10, firstVisible: 900, delivery: 0 } },
        ],
      });
    }
    if (String(path) === "/admin/requests/req-locate") {
      return Response.json({ request: { id: "req-locate", thread: "owner", actor: "thread", purpose: "conversation", startedAt: Date.now(), endedAt: Date.now(), provider: "faux", model: "test", status: "done", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0, durationMs: 1, contextWindow: 8192, binding: { turnId: "turn:1", inputId: "web:1", generation: 0 } }, detailAvailable: false });
    }
    throw new Error("unexpected " + path);
  };

  const { runtimeHooks, state, cs, chat, nav, usage, turnTrace } = await bundleModule({
    contents: 'export { runtimeHooks, state, cs } from "./browser/state"; export * as chat from "./browser/chat"; export * as nav from "./browser/chat-navigation"; export * as usage from "./browser/usage"; export * as turnTrace from "./browser/turn-trace";',
  });
  state.overview = { threads: [{ key: "owner", name: "主人会话", kind: "owner", stats: {} }, { key: "group:test", name: "测试群", kind: "group", stats: {} }], commit: "abc", bridge: { connected: true, selfId: "1", ignored: 0 }, model: { provider: "faux", id: "test" }, sendRules: [], schedule: { active: 0, paused: 0 }, events: { held: 0 }, mcp: [], configured: {} };
  cs.view = "chat";
  runtimeHooks.consoleView = view => {
    cs.view = view;
    document.getElementById("view-requests").hidden = view !== "usage";
    document.getElementById("view-chat").hidden = view !== "chat";
    if (view === "usage") void usage.loadUsage();
    else if (view === "chat") void chat.loadChat();
  };
  turnTrace.initTurnTrace();
  usage.initUsage();
  const composerReady = () => ["chat-input", "chat-send"].map(id => !document.getElementById(id).hasAttribute("disabled"));
  assert.deepEqual(composerReady(), [false, false]);
  chat.initChat();
  assert.deepEqual(composerReady(), [true, true]);
  nav.renderChatNavigation();
  await settle();
  await chat.loadChat();
  await settle();

  const msgs = document.getElementById("chat-messages");
  assert.match(msgs.textContent, /1\/1 steps/);
  assert.match(msgs.textContent, /第一条/);
  assert.match(msgs.innerHTML, /chat-media-label/);
  assert.match(msgs.textContent, /PR #1/);

  // Turn header "查看执行轨迹 →" opens Langfuse waterfall trace dialog, renders tree/tool payload & issues filter
  const turnBtn = msgs.querySelector('.chat-turn[data-turn="turn:1"] .chat-turn-link');
  assert.ok(turnBtn);
  await click(turnBtn);
  await settle();
  const traceDialog = document.getElementById("turn-trace-dialog");
  assert.equal(traceDialog.open, true);
  assert.match(document.getElementById("trace-summary").textContent, /1 项异常/);
  assert.match(document.getElementById("trace-tree").textContent, /子 agent · 22222222/);
  assert.match(document.getElementById("trace-inspect").textContent, /调用失败/);
  assert.match(document.getElementById("trace-inspect").textContent, /rolledBack/);
  assert.match(document.getElementById("trace-inspect").textContent, /rev-0/);
  await click(document.querySelector('#trace-tree .execution-node.model'));
  await settle();
  assert.match(document.getElementById("trace-inspect").textContent, /100 \/ 20/);
  await click(document.getElementById("trace-issues-only"));
  await settle();
  assert.equal(document.querySelectorAll("#trace-tree .execution-node.tool").length, 2); // outer codemode ancestor + failing skill_bash
  await click(document.getElementById("trace-close"));
  assert.equal(traceDialog.open, false);

  await click(document.querySelector('ui-tree-item[value="group:test"] ui-tree-item-indicator'));
  assert.match(document.getElementById("chat-thread-list").textContent, /排查日志/);

  chat.chooseSubagent("group:test", "11111111-1111-4111-8111-111111111111", "排查日志");
  await settle();
  assert.match(document.getElementById("chat-messages").textContent, /已确认正常/);
  assert.ok(requests.some(([, p]) => p.includes("/admin/subagents/")));

  // Subagent #chat-actions keeps "requests" item visible while hiding thread-only items, and navigates to scoped usage
  const chatActions = document.getElementById("chat-actions");
  assert.equal(chatActions.hidden, false);
  const subMenuValues = [...document.querySelectorAll("#chat-actions-content ui-menu-item")].map(el => el.getAttribute("value"));
  assert.deepEqual(subMenuValues, ["requests"]);
  chatActions.dispatchEvent(new window.CustomEvent("action", { detail: { value: "requests", waitUntil() {} } }));
  await settle();
  assert.equal(document.getElementById("req-actor-scope").hidden, false);
  assert.match(document.getElementById("req-actor-label").textContent, /111111/);
  assert.ok(usageCalls.some(p => p.startsWith("/admin/usage?") && p.includes("actor=11111111-1111-4111-8111-111111111111") && p.includes("purpose=subagent")));
  assert.ok(usageCalls.some(p => p.startsWith("/admin/requests?") && p.includes("actor=11111111-1111-4111-8111-111111111111")));
  await click(document.getElementById("req-actor-clear"));
  await settle();
  assert.equal(document.getElementById("req-actor-scope").hidden, true);
  assert.ok(usageCalls.at(-1).startsWith("/admin/") && !usageCalls.at(-1).includes("actor="));

  // Fallback: when menu has zero items, renderChatHeader hides #chat-actions instead of leaving an empty popover
  document.getElementById("chat-actions-content").replaceChildren();
  chat.renderChatHeader();
  assert.equal(chatActions.hidden, true);

  // "定位到对话" preserves locateTurn across chooseChat and scrolls to the turn section
  let scrolledTurn = null;
  await usage.openRequest("req-locate");
  const origScroll = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function () { scrolledTurn = this.dataset?.turn ?? null; };
  try {
    await click([...document.querySelectorAll("#detail-body button")].find(b => b.textContent === "定位到对话"));
    await settle();
    assert.equal(scrolledTurn, "turn:1");
  } finally {
    window.HTMLElement.prototype.scrollIntoView = origScroll;
  }

  // chatProse renders 4-backtick outer fence containing nested 3-backtick fence as one block
  const prose = chat.chatProse("````markdown\n```ts\nconst x = 1;\n```\n````");
  assert.equal(prose.querySelectorAll("pre").length, 1);
  assert.match(prose.querySelector("pre code").textContent, /```ts\nconst x = 1;\n```/);
});

test("执行轨迹正确挂载子任务超时后续回合并支持直接定位到对话或独立轨迹", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-trace-timeout" });
  const subId = "33333333-3333-4333-8333-333333333333";
  const subEmptyId = "44444444-4444-4444-8444-444444444444";
  const timeoutReportKey = `subagent-report:${subId}:timeout@1700000002000`;
  const calls = [];

  globalThis.fetch = async path => {
    calls.push(String(path));
    if (String(path).startsWith("/admin/threads/owner/chat")) {
      return Response.json({
        messages: [
          { id: "web:1", role: "user", source: "web", name: "主人 (Web)", text: "派出限时任务", at: 1700000000000, status: "done", turnId: "turn:1", assets: [] },
          { id: "web-out:1", role: "assistant", source: "web", name: "助手", text: "已派出任务", at: 1700000000400, status: null, turnId: "turn:1", assets: [] },
          { id: "internal:timeout", role: "user", source: "subagent", name: "子 agent", text: `[子 agent 超时] id=${subId} 任务：耗时检查\n已取消`, at: 1700000002000, status: "done", turnId: "turn:timeout-1", assets: [] },
          { id: "web-out:2", role: "assistant", source: "web", name: "助手", text: "最终超时通知：任务已取消", at: 1700000002500, status: null, turnId: "turn:timeout-1", assets: [] },
        ],
        queued: 0, active: 0, limit: 100, revision: 1, delta: false, syncedAt: Date.now(),
      });
    }
    if (String(path).startsWith("/admin/threads/owner/progress")) return Response.json([]);
    if (String(path) === "/admin/threads/owner/trace?turn=turn%3A1") {
      return Response.json({
        thread: "owner", turnId: "turn:1", started: 1700000000000, last: 1700000002600, requests: 3, tools: 2, children: 1, failures: 1, running: 0,
        input: 120, output: 30, cached: 0, cacheInput: 0, cost: null, truncated: false,
        observations: [
          { id: "req-1", kind: "model", actor: "thread", turn: "turn:1", inputId: "web:1", label: "faux/test", status: "done", started: 1700000000000, ended: 1700000000300, input: 60, output: 10, cached: 0, written: 0, reasoning: 0, cost: null, firstEvent: 20, firstToken: 20, alarmWait: 0, callId: "", calls: ["c-spawn"], parentCall: "", dispatch: "" },
          { id: "tool-spawn", kind: "tool", actor: "thread", turn: "turn:1", inputId: "web:1", label: "subagent", status: "done", started: 1700000000100, ended: 1700000000200, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c-spawn", calls: [], parentCall: "", dispatch: "", dispatchActor: subId },
          { id: "req-child", kind: "model", actor: subId, turn: `turn:sub:${subId}:1`, inputId: "task", label: "faux/sub", status: "aborted", started: 1700000000500, ended: 1700000001900, input: 30, output: 5, cached: 0, written: 0, reasoning: 0, cost: null, firstEvent: 20, firstToken: 20, alarmWait: 0, callId: "", calls: [], parentCall: "", dispatch: "tool-spawn" },
          { id: timeoutReportKey, kind: "turn", actor: "thread", turn: "turn:timeout-1", inputId: timeoutReportKey, label: "web", status: "done", started: 1700000002000, ended: 1700000002600, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "", calls: [], parentCall: "", dispatch: timeoutReportKey, timing: { queue: 5, firstVisible: 400, delivery: 0 } },
          { id: "req-timeout", kind: "model", actor: "thread", turn: "turn:timeout-1", inputId: timeoutReportKey, label: "faux/test", status: "done", started: 1700000002010, ended: 1700000002400, input: 30, output: 15, cached: 0, written: 0, reasoning: 0, cost: null, firstEvent: 20, firstToken: 20, alarmWait: 0, callId: "", calls: ["c-send"], parentCall: "", dispatch: timeoutReportKey },
          { id: "tool-send-timeout", kind: "tool", actor: "thread", turn: "turn:timeout-1", inputId: timeoutReportKey, label: "send_message", status: "done", started: 1700000002200, ended: 1700000002350, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c-send", calls: [], parentCall: "", dispatch: timeoutReportKey },
        ],
      });
    }
    if (String(path) === "/admin/threads/owner/trace?turn=turn%3Atimeout-1") {
      return Response.json({
        thread: "owner", turnId: "turn:timeout-1", started: 1700000002000, last: 1700000002600, requests: 1, tools: 1, children: 0, failures: 0, running: 0,
        input: 30, output: 15, cached: 0, cacheInput: 0, cost: null, truncated: false,
        observations: [
          { id: "req-timeout", kind: "model", actor: "thread", turn: "turn:timeout-1", inputId: timeoutReportKey, label: "faux/test", status: "done", started: 1700000002010, ended: 1700000002400, input: 30, output: 15, cached: 0, written: 0, reasoning: 0, cost: null, firstEvent: 20, firstToken: 20, alarmWait: 0, callId: "", calls: ["c-send"], parentCall: "", dispatch: "" },
        ],
      });
    }
    if (String(path) === "/admin/requests/req-timeout") {
      return Response.json({ request: { id: "req-timeout", thread: "owner", actor: "thread", purpose: "conversation", startedAt: 1700000002010, endedAt: 1700000002400, provider: "faux", model: "test", status: "done", inputTokens: 30, outputTokens: 15, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0, durationMs: 390, contextWindow: 8192 }, detailAvailable: false });
    }
    if (String(path) === "/admin/tools/tool-send-timeout") {
      return Response.json({ id: "tool-send-timeout", name: "send_message", status: "done", startedAt: 1700000002200, endedAt: 1700000002350, arguments: { text: JSON.stringify({ text: "最终超时通知：任务已取消", final: true }), chars: 36, truncated: false }, result: { text: JSON.stringify({ status: "sent" }), chars: 17, truncated: false }, detailAvailable: true });
    }
    throw new Error("unexpected " + path);
  };

  const { state, cs, chat, turnTrace } = await bundleModule({
    contents: 'export { runtimeHooks, state, cs } from "./browser/state"; export * as chat from "./browser/chat"; export * as turnTrace from "./browser/turn-trace";',
  });
  state.overview = { threads: [{ key: "owner", name: "主人会话", kind: "owner", stats: {} }], commit: "abc", bridge: { connected: true, selfId: "1", ignored: 0 }, model: { provider: "faux", id: "test" }, sendRules: [], schedule: { active: 0, paused: 0 }, events: { held: 0 }, mcp: [], configured: {} };
  cs.view = "chat";
  turnTrace.initTurnTrace();
  chat.initChat();
  await chat.loadChat();
  await settle();

  // Verify pure buildTraceNodes nesting for zero-child fallback & same-turn coalesced reports (no cycle)
  const fallbackNodes = turnTrace.buildTraceNodes([
    { id: "r0", kind: "model", actor: "thread", turn: "turn:0", inputId: "web:0", label: "faux/test", status: "done", started: 100, ended: 150, input: 10, output: 5, cached: 0, written: 0, reasoning: 0, cost: null, firstEvent: 10, firstToken: 10, alarmWait: 0, callId: "", calls: ["c0"], parentCall: "", dispatch: "" },
    { id: "t0", kind: "tool", actor: "thread", turn: "turn:0", inputId: "web:0", label: "subagent", status: "done", started: 110, ended: 120, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c0", calls: [], parentCall: "", dispatch: "", dispatchActor: subEmptyId },
    { id: "r1", kind: "model", actor: "thread", turn: "turn:0", inputId: `subagent-report:${subEmptyId}:timeout@500`, label: "faux/test", status: "done", started: 500, ended: 550, input: 10, output: 5, cached: 0, written: 0, reasoning: 0, cost: null, firstEvent: 10, firstToken: 10, alarmWait: 0, callId: "", calls: [], parentCall: "", dispatch: `subagent-report:${subEmptyId}:timeout@500` },
  ]);
  const rootGroup = fallbackNodes.get(JSON.stringify(["thread", "turn:0"]));
  const timeoutFallbackGroup = fallbackNodes.get(JSON.stringify(["thread", "turn:0", `subagent-report:${subEmptyId}:timeout@500`]));
  assert.equal(rootGroup?.parent, undefined);
  assert.equal(timeoutFallbackGroup?.parent, "tool/t0");
  assert.equal(timeoutFallbackGroup?.title, "主 agent · 报告回合（超时）");

  const msgs = document.getElementById("chat-messages");
  await click(msgs.querySelector('.chat-turn[data-turn="turn:1"] .chat-turn-link'));
  await settle();

  const treeText = document.getElementById("trace-tree").textContent;
  assert.match(treeText, /主 agent · 报告回合（超时）/);
  assert.match(treeText, /send_message/);

  // Inspecting send_message shows delivered web text; inspecting follow-up turn node offers standalone trace & chat jump
  const sendNode = [...document.querySelectorAll("#trace-tree .execution-node.tool")].find(n => n.textContent.includes("send_message"));
  assert.ok(sendNode);
  await click(sendNode);
  await settle();
  assert.match(document.getElementById("trace-inspect").textContent, /最终超时通知：任务已取消/);

  const timeoutAgentNode = [...document.querySelectorAll("#trace-tree .execution-node.agent")].find(n => n.textContent.includes("主 agent · 报告回合（超时）"));
  assert.ok(timeoutAgentNode);
  await click(timeoutAgentNode);
  await settle();
  const inspectBtns = [...document.querySelectorAll("#trace-inspect button")];
  const traceJump = inspectBtns.find(b => b.textContent === "查看该回合轨迹");
  const chatJump = inspectBtns.find(b => b.textContent === "定位到对话回合");
  assert.ok(traceJump);
  assert.ok(chatJump);

  // Jump to standalone follow-up turn trace
  await click(traceJump);
  await settle();
  assert.equal(document.getElementById("trace-meta").textContent, "turn:timeout-1");
  assert.ok(calls.includes("/admin/threads/owner/trace?turn=turn%3Atimeout-1"));

  // Re-open original turn trace and jump straight to the follow-up chat turn
  await click(msgs.querySelector('.chat-turn[data-turn="turn:1"] .chat-turn-link'));
  await settle();
  await click([...document.querySelectorAll("#trace-tree .execution-node.agent")].find(n => n.textContent.includes("主 agent · 报告回合（超时）")));
  await settle();

  let scrolledTurn = null;
  const origScroll = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function () { scrolledTurn = this.dataset?.turn ?? null; };
  try {
    await click([...document.querySelectorAll("#trace-inspect button")].find(b => b.textContent === "定位到对话回合"));
    await settle();
    assert.equal(document.getElementById("turn-trace-dialog").open, false);
    assert.equal(scrolledTurn, "turn:timeout-1");
  } finally {
    window.HTMLElement.prototype.scrollIntoView = origScroll;
  }
  clearTimeout(cs.timer);
});

function installMockWs() {
  const OriginalWs = globalThis.WebSocket;
  const instances = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url; this.readyState = 0; this.sent = []; this.listeners = new Map();
      instances.push(this);
    }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
    emit(type, ev = {}) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    open() { this.readyState = 1; this.emit("open"); }
    send(data) { this.sent.push(data); if (data === "ping") this.emit("message", { data: "pong" }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close", { code: 1000 }); }
  }
  globalThis.WebSocket = MockWebSocket;
  return { instances, restore: () => { globalThis.WebSocket = OriginalWs; } };
}

test("实时推送在空闲态通过防抖合并刷新对话并支持子 agent 与未知会话刷新", async () => {
  const wsEnv = installMockWs();
  const { document, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-live" });
  const mod = await bundleModule({
    contents: 'export { runtimeHooks, state, cs } from "./browser/state"; export * as chat from "./browser/chat"; export * as nav from "./browser/chat-navigation"; export * as live from "./browser/live";',
  });
  mod.live.liveTimings.debounceMs = 5; mod.live.liveTimings.heartbeatMs = 5000; mod.live.liveTimings.pongTimeoutMs = 1000; mod.live.liveTimings.baseBackoffMs = 10; mod.live.liveTimings.maxBackoffMs = 40;
  let chatCalls = 0, subCalls = 0, overviewCalls = 0;
  globalThis.fetch = async path => {
    if (path === "/admin/live/ticket") return Response.json({ ticket: "a".repeat(64), expiresAt: Date.now() + 30000 });
    if (String(path).startsWith("/admin/threads/owner/chat")) {
      chatCalls++;
      const rows = chatCalls === 1 ? [] : [{ id: "qq:10", source: "qq", role: "user", name: "测试", text: "空闲推送新消息", assets: [], at: 500, status: null, turnId: null }];
      return Response.json({ messages: rows, active: 0, revision: chatCalls, delta: false });
    }
    if (String(path) === "/admin/threads/owner/subagents") { subCalls++; return Response.json([]); }
    if (String(path).startsWith("/admin/threads/owner/progress")) return Response.json([]);
    throw new Error("unexpected " + path);
  };
  mod.runtimeHooks.loadOverview = async () => { overviewCalls++; };
  try {
    mod.state.overview = { commit: "test", bridge: { connected: true, selfId: null, ignored: 0 }, model: { unavailable: "test" }, threads: [{ key: "owner", kind: "owner", stats: {} }], sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 } };
    mod.cs.view = "chat";
    mod.chat.initChat();
    mod.nav.expandChatThread("owner");
    await mod.chat.loadChat();
    await settle();

    mod.live.startLive();
    await settle();
    assert.equal(wsEnv.instances.length, 1);
    assert.equal(wsEnv.instances[0].url, "wss://test/admin/live?ticket=" + "a".repeat(64));

    wsEnv.instances[0].open();
    assert.equal(mod.live.isLiveConnected(), true);
    assert.match(document.getElementById("chat-state").textContent, /实时推送已连接/);

    const beforeChat = chatCalls;
    for (let i = 0; i < 3; i++) {
      wsEnv.instances[0].emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", actor: "thread", at: Date.now() + i }) });
    }
    await new Promise(r => setTimeout(r, 25));
    await settle();
    assert.equal(chatCalls, beforeChat + 1);
    assert.match(document.getElementById("chat-messages").textContent, /空闲推送新消息/);

    const beforeSub = subCalls;
    wsEnv.instances[0].emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["subagents"], thread: "owner", actor: "child-1", at: Date.now() }) });
    await new Promise(r => setTimeout(r, 25));
    await settle();
    assert.equal(subCalls, beforeSub + 1);

    wsEnv.instances[0].emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "group:200000001", at: Date.now() }) });
    await new Promise(r => setTimeout(r, 25));
    await settle();
    assert.equal(overviewCalls, 1);

    mod.live.stopLive();
    assert.equal(mod.live.isLiveConnected(), false);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(wsEnv.instances.length, 1);
    clearTimeout(mod.cs.timer);
  } finally {
    mod.live.stopLive();
    wsEnv.restore();
  }
});

test("在飞刷新期间收到的推送信号会在完成后补拉，不会丢失通知", async () => {
  const wsEnv = installMockWs();
  const { document, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-live" });
  const mod = await bundleModule({
    contents: 'export { runtimeHooks, cs } from "./browser/state"; export * as chat from "./browser/chat"; export * as live from "./browser/live";',
  });
  mod.live.liveTimings.debounceMs = 5; mod.live.liveTimings.heartbeatMs = 5000;
  let chatCalls = 0, releaseSecond;
  globalThis.fetch = async path => {
    if (path === "/admin/live/ticket") return Response.json({ ticket: "b".repeat(64), expiresAt: Date.now() + 30000 });
    if (String(path).startsWith("/admin/threads/owner/chat")) {
      chatCalls++;
      if (chatCalls === 2) await new Promise(r => { releaseSecond = r; });
      return Response.json({
        messages: chatCalls >= 3 ? [{ id: "qq:20", source: "qq", role: "user", name: "测试", text: "不丢通知", assets: [], at: 900, status: null, turnId: null }] : [],
        active: 0, revision: chatCalls, delta: false,
      });
    }
    return Response.json([]);
  };
  try {
    mod.cs.view = "chat";
    mod.chat.initChat();
    await mod.chat.loadChat();
    await settle();
    mod.live.startLive();
    await settle();
    wsEnv.instances[0].open();

    const loadingPromise = mod.chat.loadChat();
    await settle();
    assert.equal(chatCalls, 2);
    wsEnv.instances[0].emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() }) });
    await new Promise(r => setTimeout(r, 25));
    releaseSecond();
    await loadingPromise;
    await settle();
    assert.equal(chatCalls, 3);
    assert.match(document.getElementById("chat-messages").textContent, /不丢通知/);
    clearTimeout(mod.cs.timer);
  } finally {
    mod.live.stopLive();
    wsEnv.restore();
  }
});

test("首屏启动不预拉 chat/model，切换仅看异常与快捷键 r 刷新用量生效", async t => {
  const wsEnv = installMockWs();
  const page = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-perf" });
  const el = id => page.document.getElementById(id);
  const paths = [];
  t.mock.method(globalThis, "fetch", async path => {
    paths.push(String(path));
    if (path === "/admin/live/ticket") return Response.json({ ticket: "c".repeat(64), expiresAt: Date.now() + 30000 });
    if (path === "/admin/overview") return Response.json({ commit: "test", bridge: { connected: true, ignored: 0 }, model: { unavailable: "test" }, threads: [], sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 } });
    if (path === "/admin/health") return Response.json({ overall: "ready", sampledAt: 1, commit: "test", components: { worker: "ready", bridge: "unconfigured", model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready" }, alerts: null, requests: null, r2: null });
    if (String(path).startsWith("/admin/usage?")) return Response.json({ summary: { inputTokens: 0, outputTokens: 0, requests: 0, failed: 0, running: 0, measured: 0, cacheRead: 0, cacheInputTokens: 0, cacheMeasured: 0, avgDuration: null }, series: [], models: [], choices: [], bucket: 3600000, retainedSince: null });
    if (String(path).startsWith("/admin/requests?")) return Response.json({ requests: [] });
    return new Promise(() => {});
  });
  const mod = await bundleModule({ contents: 'import "./browser/main"; export { cs, state } from "./browser/state"; export { stopLive } from "./browser/live";' });
  t.after(() => {
    mod.stopLive(true);
    wsEnv.restore();
    clearTimeout(mod.cs.timer);
    clearInterval(mod.state.healthTimer);
  });
  await page.settle(20);

  assert.ok(paths.some(p => p.startsWith("/admin/usage?")));
  assert.ok(paths.includes("/admin/overview"));
  assert.equal(document.getElementById("health-qq").textContent, "QQ 未配置");
  assert.ok(!paths.some(p => p.includes("/chat")));
  assert.ok(!paths.includes("/admin/model"));

  await page.click(el("req-errors-only").querySelector("button"));
  await page.settle(10);
  assert.equal(el("req-status").value, "error");
  assert.ok(paths.some(p => p.startsWith("/admin/usage?") && p.includes("status=error")));

  const beforeUsage = paths.filter(p => p.startsWith("/admin/usage?")).length;
  const ev = new page.window.Event("keydown", { bubbles: true, cancelable: true });
  ev.key = "r";
  page.document.body.dispatchEvent(ev);
  await page.settle(15);
  assert.equal(paths.filter(p => p.startsWith("/admin/usage?")).length, beforeUsage + 1);
});

test("在 ui-sdk 尚未注册前切换仅看异常，会同时写入宿主 pressed 与 aria-pressed 并可正常关闭", async t => {
  const page = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-toggle", sdk: false });
  const el = id => page.document.getElementById(id);
  const paths = [];
  t.mock.method(globalThis, "fetch", async path => {
    paths.push(String(path));
    if (String(path).startsWith("/admin/usage?")) {
      return Response.json({ summary: { inputTokens: 0, outputTokens: 0, requests: 0, failed: 0, running: 0, measured: 0, cacheRead: 0, cacheInputTokens: 0, cacheMeasured: 0, avgDuration: null }, series: [], models: [], choices: [], bucket: 3600000, retainedSince: null });
    }
    if (String(path).startsWith("/admin/requests?")) return Response.json({ requests: [] });
    return Response.json({});
  });
  const mod = await bundleModule({ contents: 'export { initUsage } from "./browser/usage"; export { cs } from "./browser/state";' });
  t.after(() => clearTimeout(mod.cs.timer));
  assert.equal(globalThis.customElements.get("ui-toggle"), undefined);
  mod.initUsage();

  const toggle = el("req-errors-only");
  const btnEl = toggle.querySelector("button");
  await page.click(btnEl);
  assert.equal(el("req-status").value, "error");
  assert.equal(toggle.pressed, true);
  assert.equal(btnEl.getAttribute("aria-pressed"), "true");
  assert.equal(paths.filter(p => p.startsWith("/admin/usage?") && p.includes("status=error")).length, 1);

  await page.click(btnEl);
  assert.equal(el("req-status").value, "");
  assert.equal(toggle.pressed, false);
  assert.equal(btnEl.getAttribute("aria-pressed"), "false");
  assert.equal(paths.filter(p => p.startsWith("/admin/usage?")).length, 2);
});

test("已被后续回合更新的历史未完成步骤卡自动折叠为可展开快照", async () => {
  const { document, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-steps" });
  globalThis.fetch = async path => {
    if (String(path).startsWith("/admin/threads/owner/chat")) {
      return Response.json({
        messages: [
          { id: "qq:1", role: "user", source: "qq", name: "成员", text: "开始", at: 1000, status: "done", turnId: "turn:1", assets: [] },
          { id: "web-out:1", role: "assistant", source: "web", name: "助手", text: "第一步完成", at: 1100, status: null, turnId: "turn:1", assets: [] },
          { id: "qq:2", role: "user", source: "qq", name: "成员", text: "继续", at: 2000, status: "done", turnId: "turn:2", assets: [] },
          { id: "web-out:2", role: "assistant", source: "web", name: "助手", text: "全部完成", at: 2100, status: null, turnId: "turn:2", assets: [] },
        ],
        queued: 0, active: 0, limit: 100, revision: 1, delta: false, syncedAt: Date.now(),
      });
    }
    if (String(path).startsWith("/admin/threads/owner/progress")) {
      return Response.json([
        { turnId: "turn:1", active: false, steps: [{ title: "检查配置", status: "done" }, { title: "验证输出", status: "in_progress" }] },
        { turnId: "turn:2", active: false, steps: [{ title: "检查配置", status: "done" }, { title: "验证输出", status: "done" }] },
      ]);
    }
    throw new Error("unexpected " + path);
  };
  const { state, cs, chat } = await bundleModule({
    contents: 'export { state, cs } from "./browser/state"; export * as chat from "./browser/chat";',
  });
  state.overview = { threads: [{ key: "owner", name: "主人会话", kind: "owner", stats: {} }], commit: "abc", bridge: { connected: true, selfId: "1", ignored: 0 }, model: { provider: "faux", id: "test" }, sendRules: [], schedule: { active: 0, paused: 0 }, events: { held: 0 }, mcp: [], configured: {} };
  cs.view = "chat";
  chat.initChat();
  await chat.loadChat();
  await settle();

  const oldCard = document.querySelector('.chat-turn[data-turn="turn:1"] .trace-steps');
  assert.equal(oldCard.tagName, "DETAILS");
  assert.equal(oldCard.hasAttribute("open"), false);
  assert.equal(oldCard.dataset.entry, "steps:turn:1");
  assert.ok(oldCard.classList.contains("is-superseded"));
  assert.match(oldCard.querySelector("summary").textContent, /1\/2 steps/);
  assert.match(oldCard.querySelector("summary").textContent, /已在后续回合更新/);

  // Manually expand old collapsed card and verify live reload preserves open state via data-entry
  oldCard.setAttribute("open", "");
  await chat.loadChat();
  await settle();
  const reloadedOldCard = document.querySelector('.chat-turn[data-turn="turn:1"] .trace-steps');
  assert.equal(reloadedOldCard.hasAttribute("open"), true);

  const latestCard = document.querySelector('.chat-turn[data-turn="turn:2"] .trace-steps');
  assert.equal(latestCard.tagName, "DIV");
  assert.match(latestCard.textContent, /2\/2 steps/);
  assert.match(latestCard.textContent, /已完成/);
  clearTimeout(cs.timer);
});

test("read_skill 部分失败回合在执行轨迹弹窗保留成功与失败节点，且「只看异常」仅展示失败调用及原因", async t => {
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-read-skill" });
  const toolDetails = {
    "tool-ok": {
      id: "tool-ok", name: "read_skill", status: "done", startedAt: 1700000000100, endedAt: 1700000000120,
      arguments: { text: JSON.stringify({ name: "read-test", path: "notes.txt" }), chars: 42, truncated: false },
      result: { text: "attachment-v2", chars: 13, truncated: false },
      detailAvailable: true,
    },
    "tool-err": {
      id: "tool-err", name: "read_skill", status: "error", startedAt: 1700000000130, endedAt: 1700000000150,
      arguments: { text: JSON.stringify({ name: "read-test", path: "missing.txt" }), chars: 44, truncated: false },
      result: { text: "技能 read-test 没有文件 missing.txt。可用文件：notes.txt", chars: 41, truncated: false },
      detailAvailable: true,
    },
  };
  t.mock.method(globalThis, "fetch", async path => {
    const p = String(path);
    if (p === "/admin/threads/owner/trace?turn=turn%3Aread-mix") {
      return Response.json({
        thread: "owner", turnId: "turn:read-mix", started: 1700000000000, last: 1700000000400,
        requests: 1, tools: 2, children: 0, failures: 1, running: 0,
        input: 80, output: 20, cached: 0, cacheInput: 0, cost: null, truncated: false,
        observations: [
          { id: "req-1", kind: "model", actor: "thread", turn: "turn:read-mix", inputId: "web:mix", label: "faux/test", status: "done", started: 1700000000000, ended: 1700000000200, input: 80, output: 20, cached: 0, written: 0, reasoning: 0, cost: null, firstEvent: 20, firstToken: 20, alarmWait: 0, callId: "", calls: ["c-ok", "c-err"], parentCall: "", dispatch: "" },
          { id: "tool-ok", kind: "tool", actor: "thread", turn: "turn:read-mix", inputId: "web:mix", label: "read_skill", status: "done", started: 1700000000100, ended: 1700000000120, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c-ok", calls: [], parentCall: "", dispatch: "" },
          { id: "tool-err", kind: "tool", actor: "thread", turn: "turn:read-mix", inputId: "web:mix", label: "read_skill", status: "error", started: 1700000000130, ended: 1700000000150, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "c-err", calls: [], parentCall: "", dispatch: "" },
          { id: "turn-1", kind: "turn", actor: "thread", turn: "turn:read-mix", inputId: "web:mix", label: "web", status: "done", started: 1699999999990, ended: 1700000000400, input: null, output: null, cached: null, written: null, reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null, callId: "", calls: [], parentCall: "", dispatch: "", timing: { queue: 10, firstVisible: 300, delivery: 0 } },
        ],
      });
    }
    if (p.startsWith("/admin/tools/")) return Response.json(toolDetails[p.slice("/admin/tools/".length)]);
    if (p === "/admin/requests/req-1") {
      return Response.json({ request: { id: "req-1", thread: "owner", actor: "thread", purpose: "conversation", startedAt: 1700000000000, endedAt: 1700000000200, provider: "faux", model: "test", status: "done", inputTokens: 80, outputTokens: 20, cacheRead: 0, cacheWrite: 0, reasoningTokens: 0, durationMs: 200, contextWindow: 8192, binding: { turnId: "turn:read-mix", inputId: "web:mix", generation: 0 } }, detailAvailable: false });
    }
    throw new Error("unexpected " + p);
  });

  const { state, cs, turnTrace } = await bundleModule({
    contents: 'export { state, cs } from "./browser/state"; export * as turnTrace from "./browser/turn-trace";',
  });
  t.after(() => clearTimeout(cs.timer));
  state.overview = { threads: [{ key: "owner", name: "主人会话", kind: "owner", stats: {} }], commit: "abc", bridge: { connected: true, selfId: "1", ignored: 0 }, model: { provider: "faux", id: "test" }, sendRules: [], schedule: { active: 0, paused: 0 }, events: { held: 0 }, mcp: [], configured: {} };
  turnTrace.initTurnTrace();
  await turnTrace.openTurnTrace("owner", "turn:read-mix");
  await settle();

  assert.match(document.getElementById("trace-summary").textContent, /1 项异常/);
  const allTools = [...document.querySelectorAll("#trace-tree .execution-node.tool")];
  assert.equal(allTools.length, 2);
  assert.equal(allTools.filter(n => n.dataset.issue === "error").length, 1);
  assert.match(document.getElementById("trace-inspect").textContent, /返回结果 · 错误/);
  assert.match(document.getElementById("trace-inspect").textContent, /技能 read-test 没有文件 missing\.txt/);

  await click(allTools.find(n => n.dataset.obs === "tool-ok"));
  await settle();
  assert.match(document.getElementById("trace-inspect").textContent, /返回结果 · 完成/);
  assert.match(document.getElementById("trace-inspect").textContent, /attachment-v2/);

  await click(document.getElementById("trace-issues-only"));
  await settle();
  assert.doesNotMatch(document.getElementById("trace-tree").textContent, /该回合没有异常记录/);
  const issueTools = [...document.querySelectorAll("#trace-tree .execution-node.tool")];
  assert.equal(issueTools.length, 1);
  assert.equal(issueTools[0].dataset.obs, "tool-err");
  assert.match(issueTools[0].textContent, /调用失败/);
  assert.match(document.getElementById("trace-inspect").textContent, /技能 read-test 没有文件 missing\.txt/);
});
