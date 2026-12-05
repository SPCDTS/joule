import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ADMIN_ASSETS, ADMIN_ENTRY_PATH, ADMIN_PAGE_HTML, JOULE_PNG_BASE64, JOULE_PNG_PATH } from "../src/admin/app.generated.ts";
import { bundleModule } from "../test/browser-harness.mjs";
import { openChrome } from "./test-support/chrome.mjs";

const workers = fileURLToPath(new URL("../", import.meta.url));
const bundleScript = contents => build({ stdin: { contents, resolveDir: workers }, platform: "browser", target: "es2022", bundle: true, write: false })
  .then(result => result.outputFiles[0].text);
const [agentScript, { renderEventInput }] = await Promise.all([
  bundleScript('import "./browser/ui-sdk-core"; import "./browser/main"; import {createAgent} from "@ui-sdk/web/agent"; window.qaAgent = createAgent();'),
  bundleModule("src/events/model.ts"),
]);
const files = {
  "/admin/": ["text/html; charset=utf-8", ADMIN_PAGE_HTML],
  "/admin/app.js": ["text/javascript; charset=utf-8", ADMIN_ASSETS[ADMIN_ENTRY_PATH]],
  "/admin/?agent-test": ["text/html; charset=utf-8", ADMIN_PAGE_HTML
    .replaceAll(/<link rel="modulepreload" href="[^"]+">\n?/g, "")
    .replace(`type="module" src="${ADMIN_ENTRY_PATH}"`, 'src="/admin/test-agent.js"')],
  "/admin/test-agent.js": ["text/javascript; charset=utf-8", agentScript],
  "/joule.png": ["image/png", Buffer.from(JOULE_PNG_BASE64, "base64")],
  [JOULE_PNG_PATH]: ["image/png", Buffer.from(JOULE_PNG_BASE64, "base64")],
};
for (const [assetPath, assetCode] of Object.entries(ADMIN_ASSETS)) {
  files[assetPath] = ["text/javascript; charset=utf-8", assetCode];
}
const server = createServer((req, res) => {
  const file = files[req.url];
  if (!file) { res.writeHead(404).end(); return; }
  res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'");
  res.writeHead(200, { "content-type": file[0] }).end(file[1]);
});

function eventMessages() {
  const at = Date.UTC(2026, 11, 1, 2, 30);
  return [
    ["gmail", "m-demo-42", "管理台键盘验收记录", "设计组", "桌面与手机的会话切换已完成验收。"],
    ["github", "https://github.com/example/project/pull/42", "example/project: 适配管理台会话导航", "reviewer", "opened"],
  ].map(([source, ref, title, actor, summary], i) => {
    const occurredAt = at + i * 60_000;
    const event = { source, ref, title, actor, summary, occurredAt, kind: "notice", externalId: ref };
    return { id: ref, role: "user", source, name: "", text: renderEventInput(source, [event], 0, occurredAt).split("\n[说明]")[0],
      at: occurredAt, status: null, turnId: null, assets: [] };
  });
}
function fixtures(messages) {
  sessionStorage.setItem("joule-admin-token", "synthetic-browser-test");
  window.qaCalls = [];
  window.qaConfirmations = [];
  window.confirm = message => { window.qaConfirmations.push(message); return false; };
  window.fetch = async (url, init = {}) => {
    const path = String(url).split("?")[0], method = init.method || "GET";
    window.qaCalls.push({ path, method });
    if (path === "/admin/permissions") return Response.json({user:"qq:10000003",scope:"private:10000003",isOwner:false,caps:["workspace"],
      targets:[],expiresAt:null,devices:[],skills:["shop"],mcp:[]});
    if (path === "/admin/overview") return Response.json({
      commit: "preview", bridge: { connected: true, ignored: 0 }, model: { provider: "demo", id: "演示模型" }, sendRules: [], mcp: [],
      configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 },
      threads: ["owner", "group:demo"].map((key, i) => ({ key, kind: i ? "group" : "owner", name: i ? "演示会话" : "主人会话", stats: { error: "view_pending" } })),
    });
    if (path === "/admin/health") return Response.json({
      overall: "ready",
      sampledAt: Date.now(),
      commit: "preview",
      components: { worker: "ready", bridge: "ready", model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready" },
      alerts: { active: 0, unacked: 0 },
      requests: { detailBytes: 1024, maxDetailBytes: 128 * 1024 * 1024, detailUtilization: 0.001, recentErrors1h: 0, recentWarns1h: 0, latencyMs: 2 },
      r2: { status: "ready" },
    });
    if (path === "/admin/logs") return Response.json({ logs: [] });
    if (path === "/admin/alerts") return Response.json({ alerts: [] });
    if (path.startsWith("/admin/alerts/") && (path.endsWith("/ack") || path.endsWith("/resolve"))) {
      return Response.json({ alert: { id: "demo", kind: "model_auth", scope: "owner", origin: "web", message: "ok", status: path.endsWith("/ack") ? "acked" : "resolved", updatedAt: Date.now(), closedAt: path.endsWith("/resolve") ? Date.now() : null, ackedAt: Date.now(), occurrences: 1, lastSeenAt: Date.now() } });
    }
    if (path.endsWith("/chat")) return Response.json({ messages, revision: 1, delta: false, active: 0 });
    if (path.startsWith("/admin/agent-traces")) {
      const thread = "owner", root = "turn:demo", started = Date.UTC(2026, 11, 1, 2, 32);
      if (path === "/admin/agent-traces") return Response.json({traces:[{
        thread, root, started, last:started+1200, running:0, failures:2, requests:1, tools:2, children:0,
        input:420, output:28, cached:0, cacheInput:420, measured:1, cost:null, priced:0,
      }]});
      if (path === "/admin/agent-traces/detail") {
        const model = {id:"demo-model",kind:"model",actor:"thread",turn:root,inputId:"demo-input",label:"demo/model",status:"done",
          started,ended:started+650,input:420,output:28,cached:0,written:null,cost:null,firstEvent:120,alarmWait:null,reasoning:null,
          callId:"",calls:["demo-read","demo-send"],parentCall:"",dispatch:""};
        const rows = [model,
          {...model,id:"demo-read",kind:"tool",label:"read_file",callId:"demo-read",started:started+660,ended:started+730},
          {...model,id:"demo-send",kind:"tool",label:"send_message",callId:"demo-send",status:"error",started:started+750,ended:started+1150},
          {...model,id:"demo-input",kind:"turn",label:"qq",status:"failed",ended:started+1200},
        ];
        const onlyIssues = new URL(url,location.origin).searchParams.get("outcome") === "error";
        return Response.json({observations: onlyIssues ? rows.filter(row=>row.status!=="done") : rows});
      }
    }
    if (path === "/admin/threads/owner/subagents") return Response.json([{ id: "sample-child", summary: "检查样例", task: "查看测试结果", status: "running", createdAt: 1, lastActiveAt: Date.now() }]);
    if (path.endsWith("/subagents") || path === "/admin/schedules") return Response.json([]);
    if (path === "/admin/agent-topology") return new Promise(resolve => {
      window.qaFinishTopology = text => {
        const now = Date.now();
        const node = { id: "sample-child", parentId: "owner", kind: "subagent", thread: "owner", actor: "sample-child",
          activity: "active", status: "running", summary: "检查样例", description: { kind: "progress", text, updatedAt: now }, lastActiveAt: now };
        resolve(Response.json({ nodes: [node], since: 0, sampledAt: now }));
      };
    });
    if (path === "/admin/subagents/sample-child/history") return Response.json({ summary: "检查样例", status: "running", syncedAt: 2, entries: [] });
    if (path === "/admin/mailboxes") {
      if (method === "POST") { window.qaMailbox = JSON.parse(init.body).local + "@example.test"; return Response.json({ address: window.qaMailbox }); }
      return Response.json({ configured: true, domain: "example.test", addresses: window.qaMailbox ? [window.qaMailbox] : [] });
    }
    if (path.startsWith("/admin/mail/")) {
      const mail = { id: "a".repeat(64), seq: 1, mailbox: window.qaMailbox, recipient: window.qaMailbox,
        sender: "Alice@Example.test", replyTo: "Alice@Example.test", subject: "进度", at: Date.now(), status: "received" };
      if (path === "/admin/mail/messages") return Response.json({ messages: [mail], next: null });
      if (path === "/admin/mail/messages/" + mail.id) return Response.json({message: mail, text: "请查收", attachments: []});
      if (path === "/admin/mail/send") {
        window.qaReply = JSON.parse(init.body);
        return Response.json({...mail, status: "sent"});
      }
    }
    if (path.endsWith("/history")) return Response.json({ entries: [] });
    if (method === "POST" && path === "/admin/threads/owner/compact") {
      return new Promise(resolve => { window.qaFinishCompact = () => resolve(Response.json({})); });
    }
    // 本次验收只操作控件，其他服务读取保持未完成以隔离后端、外部连接和轮询时序。
    return new Promise(() => {});
  };
}

async function test({ call, evaluate, errors }) {
  const locate = selector => evaluate(s => !!document.querySelector(s)?.checkVisibility(), selector);
  const waitVisibility = (selector, visible) => evaluate(async (s, expected) => {
    const until = performance.now() + 2000;
    while (!!document.querySelector(s)?.checkVisibility() !== expected) {
      if (performance.now() >= until) throw Error("等待元素" + (expected ? "显示" : "隐藏") + "超时：" + s);
      await new Promise(requestAnimationFrame);
    }
  }, selector, visible);
  const assertClosed = async (trigger, panel, attribute = "aria-expanded") => {
    const value = await evaluate((s, name) => document.querySelector(s).getAttribute(name), trigger, attribute);
    assert.equal(value, "false", trigger + " 应更新 " + attribute);
    // SDK 会先关闭控件，再在退出动画完成后隐藏仍挂载的内容。
    await waitVisibility(panel, false);
  };
  const click = selector => evaluate(s => document.querySelector(s).click(), selector);
  const point = async selector => {
    const { x, y } = await evaluate(s => {
      const el = document.querySelector(s);
      if (!el?.checkVisibility()) throw Error("找不到可点击的元素：" + s);
      el.scrollIntoView({ block: "nearest" });
      const rect = el.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }, selector);
    await call("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x, y });
    await call("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x, y }); await settle();
  };
  const focus = selector => evaluate(s => document.querySelector(s).focus(), selector);
  const active = () => evaluate(() => document.activeElement?.getAttribute("value") || document.activeElement?.id || document.activeElement?.textContent.trim());
  const settle = () => evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const selected = () => evaluate(() => [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].find(n => n.checkVisibility())?.textContent.trim());
  const count = path => evaluate(p => window.qaCalls.filter(c => c.path === p).length, path);
  const visibleEntries = () => evaluate(() => window.qaAgent.snapshot().filter(x => !x.offPage && x.component !== "more" && x.component !== "closed"));
  const perform = async (ref, action, args = []) => {
    const result = await evaluate((ref, action, args) => window.qaAgent.act({ steps: [{ ref, action, args }] }), ref, action, args);
    assert.equal(result.ok, true, JSON.stringify(result.error)); await settle();
  };
  const keys = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, Enter: 13, Escape: 27 };
  const key = async name => {
    const params = { key: name, code: name, windowsVirtualKeyCode: keys[name] };
    await call("Input.dispatchKeyEvent", { type: name === "Enter" ? "keyDown" : "rawKeyDown", text: name === "Enter" ? "\r" : "", ...params });
    await call("Input.dispatchKeyEvent", { type: "keyUp", ...params });
    await settle();
  };
  const viewport = (width, height) => call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  const screenshot = async (name, selector) => {
    if (!process.env.ADMIN_UI_SCREENSHOTS) return;
    const clip = selector && await evaluate(s => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { x:r.x + scrollX, y:r.y + scrollY, width:r.width, height:r.height, scale:1 };
    }, selector);
    const { data } = await call("Page.captureScreenshot", { format: "png", clip });
    await mkdir(process.env.ADMIN_UI_SCREENSHOTS, { recursive: true });
    await writeFile(join(process.env.ADMIN_UI_SCREENSHOTS, name + ".png"), Buffer.from(data, "base64"));
  };
  await call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + fixtures.toString() + ")(" + JSON.stringify(eventMessages()) + ")" });
  await viewport(1440, 960);
  const navigate = async path => {
    await call("Page.navigate", { url: "http://127.0.0.1:" + server.address().port + path });
    await evaluate(async () => { if (document.readyState !== "complete") await new Promise(r => addEventListener("load", r, { once: true })); });
    await settle(); assert.ok(await locate("#app")); assert.deepEqual(errors, []);
  };
  const more = 'button[aria-label="更多操作"]';
  await navigate("/admin/");
  assert.equal(await evaluate(() => typeof window.qaAgent), "undefined");
  await point('[data-view="models"]');
  await waitVisibility('[data-management="models"] [role="tab"][aria-selected="true"]', true);
  await focus('[data-management="models"] [role="tab"][aria-selected="true"]');
  const first = await selected();
  await key("ArrowRight"); assert.equal(await selected(), first);
  await key("Enter"); assert.notEqual(await selected(), first);
  await point('[data-view="chat"]');
  await waitVisibility(more, true);
  await focus(more); await key("ArrowDown");
  assert.equal(await active(), "executions"); await key("Escape");
  assert.ok(await evaluate(s => document.activeElement.matches(s), more));
  await assertClosed(more, '[role="menu"]');

  await navigate("/admin/?agent-test");

  const views = { models: 4, memory: 4, operations: 4, access: 4 };
  for (const [view, expected] of Object.entries(views)) {
    await click('[data-view="' + view + '"]'); await settle();
    const labels = await evaluate(() => [...document.querySelectorAll('[role="tab"]')].filter(el => el.checkVisibility()).map(el => el.textContent.trim()));
    assert.equal(labels.length, expected, view);
    assert.equal(await selected(), labels[0]);
    await evaluate(() => [...document.querySelectorAll('[role="tab"]')].find(n => n.checkVisibility() && n.getAttribute("aria-selected") === "true").focus());
    const before = await count("/admin/cua/devices");
    await key("ArrowRight");
    assert.equal(await selected(), labels[0], "方向键移动不能加载新的面板");
    if (view === "models") {
      await key("ArrowRight");
      assert.equal(await evaluate(() => document.activeElement.textContent.trim()), labels[2]);
      assert.equal(await count("/admin/cua/devices"), before);
      await key("Enter");
      assert.equal(await selected(), labels[2], view);
      assert.equal(await count("/admin/cua/devices"), before + 1);
    } else {
      assert.equal(await evaluate(() => document.activeElement.textContent.trim()), labels[1]);
      await key("Enter");
      assert.equal(await selected(), labels[1], view);
    }
    const linked = await evaluate(() => {
      const tab = [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].find(el => el.checkVisibility());
      const panel = document.getElementById(tab.getAttribute("aria-controls"));
      return panel?.checkVisibility() && panel.getAttribute("aria-labelledby") === tab.id;
    });
    assert.ok(linked, "活动标签必须关联可见面板");
    const entries = await visibleEntries();
    for (const entry of entries) assert.ok(entry.label, "缺少名称：" + JSON.stringify(entry));
    const tabs = entries.find(x => x.component === "tabs");
    assert.ok(tabs, "Agent 应能发现当前标签组");
    if (view === "access") {
      await perform(tabs.ref, "setValue", ["授权总览"]);
      await evaluate(() => { document.getElementById("permission-user").value = "10000003"; });
      await focus("#permission-user"); await key("Enter");
      await waitVisibility("#permission-result strong", true);
      assert.match(await evaluate(() => document.getElementById("permission-result").textContent), /qq:10000003.*shop/);
    }
    if (view === "operations") {
      await perform(tabs.ref, "setValue", ["Joule 邮箱"]);
      await focus("#mail-local"); await key("Enter"); await settle();
      assert.equal(await evaluate(() => document.querySelector("#mail-address").value), "joule@example.test");
      assert.ok(await locate("#mail-list"));
      await click("#mail-list button"); await settle();
      await evaluate(() => [...document.querySelectorAll("#mail-detail button")].find(b => b.textContent === "回复来信").click());
      await evaluate(() => {
        document.querySelector("#mail-to").value = "alice@example.test";
        document.querySelector("#mail-text").value = "收到";
        document.querySelector("#mail-send").requestSubmit();
      });
      await settle();
      assert.equal(await evaluate(() => window.qaReply.replyToId), "a".repeat(64));
    }
    await perform(tabs.ref, "setValue", [labels.at(-1)]);
    assert.equal(await selected(), labels.at(-1));
  }
  await screenshot("desktop-management");

  const nav = (await visibleEntries()).find(x => x.component === "button" && x.label === "会话对话");
  assert.ok(nav, "Agent 应可找到侧栏导航"); await perform(nav.ref, "press");
  assert.ok(await locate("#view-chat"));
  assert.ok(await locate("article .mail-item"));
  assert.ok(await locate('article a[href="https://github.com/example/project/pull/42"]'));
  await screenshot("desktop-chat");
  const owner = 'ui-tree-item[value="owner"]', childValue = "subagent:owner/sample-child";
  const child = 'ui-tree-item[value="' + childValue + '"]', group = 'ui-tree-item[value="group:demo"]';
  const chatTitle = () => evaluate(() => document.getElementById("chat-title").textContent);
  await focus(owner); await key("ArrowDown");
  assert.equal(await active(), childValue, "方向键应移动到子 agent");
  assert.equal(await chatTitle(), "主人会话");
  assert.equal(await evaluate(s => document.querySelector(s).getAttribute("aria-selected"), owner), "true");
  await evaluate(() => window.qaFinishTopology("正在检查")); await settle();
  assert.equal(await active(), childValue, "异步刷新后应保持当前子 agent 的键盘焦点");
  await key("Enter"); assert.equal(await chatTitle(), "检查样例", "Enter 应激活当前子 agent");
  await point(owner + " .chat-thread-title"); assert.equal(await chatTitle(), "主人会话", "鼠标应可激活父会话");
  await focus(owner);
  await evaluate(s => {
    document.getElementById("chat-reload").click();
    // 节点还在退出时到达拓扑更新，运行中子任务的状态动画不能撑开已关闭的分支。
    document.querySelector(s).closest("ui-tree").addEventListener("expandedchange", () => window.qaFinishTopology("即将完成"), { once: true });
  }, owner);
  await key("ArrowLeft"); await assertClosed(owner, child);
  assert.equal(await evaluate(s => document.querySelector(s + " .chat-child-desc").textContent, child), "即将完成");
  await key("ArrowDown"); assert.equal(await active(), "group:demo"); assert.equal(await chatTitle(), "主人会话");
  await key("Enter"); assert.equal(await chatTitle(), "演示会话");
  await point(owner + " .chat-thread-title"); assert.equal(await chatTitle(), "主人会话");
  assert.ok(await locate(child));
  const tree = (await visibleEntries()).find(x => x.component === "tree" && x.label === "会话与子 agent");
  assert.ok(tree, "Agent 应可找到会话与子 agent 树");
  for (const name of ["检查样例", "主人会话"]) {
    const item = tree.items.find(item => item.label.startsWith(name));
    assert.ok(item, "Agent 应列出 " + name);
    await perform(tree.ref, "setValue", [item.label]); assert.equal(await chatTitle(), name);
  }
  assert.equal(await count("/admin/context-timeline"), 0);
  await click("#chat-inspector-ctx"); await settle();
  assert.ok(await locate("#chat-inspector")); assert.equal(await count("/admin/context-timeline"), 1);
  await click("#chat-inspector-close"); await settle();
  assert.equal(await active(), "chat-inspector-ctx"); await assertClosed("#chat-inspector-ctx", "#chat-inspector", "aria-pressed");
  await focus(more); await key("ArrowDown");
  assert.equal(await active(), "executions");
  await key("ArrowDown"); assert.equal(await active(), "history");
  await screenshot("desktop-menu");
  await key("Escape");
  assert.ok(await evaluate(selector => document.activeElement.matches(selector), more));
  await assertClosed(more, '[role="menu"]');
  await focus(more); await key("ArrowDown"); await key("End"); await key("Enter");
  assert.equal(await evaluate(() => window.qaConfirmations.length), 1);
  assert.equal(await count("/admin/threads/owner/reset"), 0);
  const menu = (await visibleEntries()).find(x => x.component === "menu");
  assert.ok(menu);
  const deny = await evaluate(ref => window.qaAgent.act({ steps: [{ ref, action: "press", args: ["归档重置"] }] }), menu.ref);
  assert.equal(deny.ok, false, "Agent 选择归档重置须先经用户确认");
  assert.equal(await evaluate(() => window.qaConfirmations.length), 1);
  assert.equal(await count("/admin/threads/owner/reset"), 0);
  await perform(menu.ref, "press", ["归档历史"]);
  assert.ok(await locate("#session-history[open]")); await key("Escape");

  await point(more); assert.ok(await locate('[role="menu"]'));
  await point("#chat-title"); await assertClosed(more, '[role="menu"]');
  await point(more); assert.ok(await locate('[role="menu"]'));
  const anotherView = (await visibleEntries()).find(x => x.component === "button" && x.label === "会话与记忆");
  assert.ok(anotherView); await perform(anotherView.ref, "press");
  await point('[data-view="chat"]');
  await assertClosed(more, '[role="menu"]');

  const compact = 'ui-menu-item[value="compact"]';
  await point(more); await point(compact); await point(compact);
  assert.equal(await count("/admin/threads/owner/compact"), 1, "多次选择同一项应只发起一次压缩");
  await point(child + " .chat-child-title");
  assert.equal(await evaluate(() => document.getElementById("chat-title").textContent), "检查样例");
  await assertClosed(more, '[role="menu"]');
  await point(more);
  assert.equal(await locate(compact), false, "只读子会话不能压缩上下文");
  await point(owner + " .chat-thread-title"); await point(more); await point(compact);
  assert.equal(await count("/admin/threads/owner/compact"), 1, "切回同一会话仍应复用进行中的压缩");
  await evaluate(() => window.qaFinishCompact()); await settle();
  await key("Escape");
  if (await locate("#status")) await point("#status");

  for (const width of [390, 320]) {
    await viewport(width, 844); await settle();
    for (const [trigger, panel] of [["chat-switcher", "chat-thread-list"], ["chat-tools-toggle", "chat-tools"]]) {
      assert.ok(await locate("#" + trigger)); await assertClosed("#" + trigger, "#" + panel);
      await focus("#" + trigger); await key("Enter"); assert.ok(await locate("#" + panel));
      await key("Enter"); await assertClosed("#" + trigger, "#" + panel);
      const label = await evaluate(id => document.getElementById(id).textContent.trim(), trigger);
      const disclosure = (await visibleEntries()).find(x => x.label === label && x.component === "collapsible");
      assert.ok(disclosure, "Agent 应可找到 " + label);
      await perform(disclosure.ref, "open"); assert.ok(await locate("#" + panel));
      await perform(disclosure.ref, "close"); await assertClosed("#" + trigger, "#" + panel);
    }
    await screenshot("mobile-chat-" + width);
    assert.equal(await evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await point("#chat-switcher");
    await point(group + " .chat-thread-title"); assert.equal(await chatTitle(), "演示会话");
    await assertClosed("#chat-switcher", "#chat-thread-list"); assert.equal(await active(), "chat-switcher");
    await point("#chat-switcher"); await point(owner + " .chat-thread-title");
    if (width === 320) {
      await point('[data-view="access"]');
      assert.ok(await evaluate(() => {
        const tabs = document.querySelector('[data-management="access"] [role="tablist"]');
        return getComputedStyle(tabs).overflowX === "auto" && tabs.clientWidth <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
      }), "窄屏权限页标签栏应支持内部横向滚动且不撑宽整页");
      await point('[data-view="chat"]');
    }
  }
  await viewport(1440, 960); await settle();
  await focus(more); await key("ArrowDown"); await key("ArrowDown"); await key("Enter");
  assert.ok(await evaluate(() => document.getElementById("session-history").contains(document.activeElement)), "历史弹窗应接管焦点");
  await key("Escape"); assert.ok(await evaluate(s => document.activeElement.matches(s), more), "关闭历史后应回到更多操作");
  await key("ArrowDown"); await key("ArrowDown"); await key("Enter");
  await point("#session-history-close"); assert.ok(await evaluate(s => document.activeElement.matches(s), more));
  await point('[data-view="executions"]');
  const failedTool = '[data-observation="demo-send"]';
  await waitVisibility('[data-observation="demo-read"]', true);
  assert.match(await evaluate(s=>document.querySelector(s).textContent, failedTool), /send_message调用失败/);
  const issueToggle = (await visibleEntries()).find(x => x.component === "toggle" && x.label === "只看异常");
  assert.ok(issueToggle);
  await focus(".execution-tree-head button"); await key("Enter");
  assert.equal(await locate('[data-observation="demo-read"]'), false);
  await point(failedTool);
  assert.ok(await locate(".execution-evidence code"));
  await screenshot("execution-issues", ".execution-inspector");
  await viewport(320, 844); await settle();
  assert.ok(await evaluate(s => {
    const row = document.querySelector(s).getBoundingClientRect();
    const badge = document.querySelector(s + " .execution-issue").getBoundingClientRect();
    return badge.left >= row.left && badge.right <= row.right && row.right <= innerWidth;
  }, failedTool), "窄屏调用名称和失败标签应在节点内可见");
  assert.deepEqual(await evaluate(() => window.qaCalls.filter(c => c.method !== "GET" && c.path !== "/admin/live/ticket")), [
    { path: "/admin/mailboxes", method: "POST" },
    { path: "/admin/mail/send", method: "POST" },
    { path: "/admin/threads/owner/compact", method: "POST" },
  ]);
  assert.deepEqual(errors, []);
}

try {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  await openChrome(test);
  console.log("管理台桌面与窄屏、键盘、焦点、控件关联和 UI SDK Agent 回归通过。");
} finally {
  server.closeAllConnections(); server.close();
}
