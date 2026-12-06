import {test} from "node:test";
import assert from "node:assert/strict";
import {ADMIN_PAGE_HTML} from "../src/admin/app.generated.ts";
import {bundleModule,mountDom} from "./browser-harness.mjs";

test("会话对话和刷新使用相同来源标签、待入模项原位更新而非追加",async()=>{
  const {document,click}=mountDom(ADMIN_PAGE_HTML,{token:"synthetic-admin-test"});
  const {initConsole,loadChat,cs}=await bundleModule({contents:
    'export {initConsole} from "./browser/console";export {cs} from "./browser/state";export {loadChat} from "./browser/trace";'});
  const card=(id,source,text,status=null)=>({id,source,text,status,role:source==="agent-out"?"assistant":"user",name:"合成",assets:[],at:123,turnId:null});
  let requests=0,paths=[];
  globalThis.fetch=async path=>{
    if(path.startsWith("/admin/threads/owner/chat")){
      paths.push(path);requests++;
      const rows=[card("internal:1","agent-in",requests===1?"尚无入模记录":"已进入模型",requests===1?"waiting":"done"),
        card("agent-out:4","agent-out","合成发件","accepted"),card("internal:3","github","合成事件")];
      return Response.json({messages:rows,active:0,revision:7,delta:path.includes("?")});
    }
    return Response.json([]);
  };
  initConsole();await click(document.querySelector('[data-view="chat"]'));
  for (const id of ["chat-switcher", "chat-tools-toggle"]) {
    const toggle = document.getElementById(id);
    assert.ok(document.getElementById(toggle.getAttribute("aria-controls")));
    await click(toggle); assert.equal(toggle.getAttribute("aria-expanded"), "true");
    await click(toggle); assert.equal(toggle.getAttribute("aria-expanded"), "false");
  }
  const panel=document.getElementById("chat-messages"),labels=()=>[...panel.querySelectorAll(".message-meta")].map(el=>el.textContent);
  assert.ok(panel.textContent.includes("等待进入模型"));
  await loadChat();assert.match(paths[1],/revision=7/);assert.match(paths[1],/pending=internal%3A1/);
  assert.ok(panel.textContent.includes("已进入模型"));assert.equal(panel.querySelectorAll("article").length,3);
  assert.ok(labels().some(s=>s.includes("Agent 发件")&&s.includes("对端已入箱（非已读）")));
  assert.ok(labels().some(s=>s.includes("GitHub 事件")));assert.ok(labels().every(s=>!s.includes("QQ")));
  const before=panel.textContent;await click(document.getElementById("chat-reload"));
  assert.equal(paths.at(-1),"/admin/threads/owner/chat");assert.equal(panel.textContent,before);
  clearTimeout(cs.timer);
});

test("会话操作菜单随父子会话切换，归档重置只在确认后提交", async () => {
  const {document, window, settle} = mountDom(ADMIN_PAGE_HTML, {token:"synthetic-admin-test"});
  const {cs, initConsole, renderChatHeader} = await bundleModule({contents: 'export {cs} from "./browser/state"; export {initConsole, renderChatHeader} from "./browser/console";'});
  const requests = [];
  const confirmations = [];
  let approve = false;
  let completeRequest;
  globalThis.fetch = async (path, options) => {
    requests.push([path, options.method]);
    await new Promise(resolve => { completeRequest = resolve; });
    return Response.json({});
  };
  const originalConfirm = globalThis.confirm;
  globalThis.confirm = message => { confirmations.push(message); return approve; };
  try {
    initConsole();
    await settle();
    const menu = document.getElementById("chat-actions");
    const items = () => [...document.querySelectorAll("#chat-actions-content ui-menu-item")].map(item => item.getAttribute("value"));
    const select = async value => {
      const pending = [];
      menu.dispatchEvent(new window.CustomEvent("action", {detail:{value, waitUntil: task => pending.push(task)}}));
      await Promise.all(pending);
    };
    const parent = {kind:"thread", thread:"owner"};
    cs.chat = parent;
    renderChatHeader();
    assert.deepEqual(items(), ["executions", "history", "compact", "reset"]);
    await select("reset");
    assert.match(confirmations[0], /归档并重置 owner/);
    assert.deepEqual(requests, []);
    cs.chat = {kind:"subagent", thread:"owner", id:"sub-test", summary:"子任务"};
    renderChatHeader();
    assert.deepEqual(items(), ["executions"]);
    await select("reset");
    await select("compact");
    assert.equal(confirmations.length, 1);
    assert.deepEqual(requests, []);
    cs.chat = parent;
    renderChatHeader();
    renderChatHeader();
    assert.deepEqual(items(), ["executions", "history", "compact", "reset"]);
    approve = true;
    const firstReset = select("reset");
    cs.chat = {kind:"subagent", thread:"owner", id:"sub-test", summary:"子任务"};
    renderChatHeader();
    cs.chat = parent;
    renderChatHeader();
    const secondReset = select("reset");
    assert.equal(confirmations.length, 2);
    assert.deepEqual(requests, [["/admin/threads/owner/reset", "POST"]]);
    completeRequest();
    await Promise.all([firstReset, secondReset]);
  } finally {
    globalThis.confirm = originalConfirm;
    clearTimeout(cs.timer);
  }
});

test("会话卡片直接呈现消息内容，合批展开状态随刷新保留", async () => {
  const { document } = mountDom(ADMIN_PAGE_HTML);
  const { renderChatMessages } = await bundleModule("browser/trace.ts");
  const { renderEventInput } = await bundleModule("src/events/model.ts");
  const at = Date.UTC(2026, 10, 26, 2, 30);
  const event = (source, ref, title, actor, summary) => ({ source, ref, title, actor, summary, occurredAt: at, kind: "notice", externalId: ref });
  const batch = (source, items, extra = 0) => renderEventInput(source, items, extra, at).split("\n[说明]")[0];
  const row = (id, source, text, role = "user") => ({ id, source, text, role, name: "示例", at, assets: [], status: null, turnId: null });
  const mail = batch("gmail", [
    event("gmail", "m1", "预览 <img src=x>", "设计组 · 通知", "请核对布局"),
    event("gmail", "m2", "", "", ""),
    event("gmail", "m3", "补充材料", "通知", "这是第三封"),
  ], 3);
  const github = batch("github", [event("github", "https://github.com/example/project/pull/42", "example/project: 会话排版", "reviewer", "opened")]);
  const rows = [{ ...row("mail", "gmail", mail), at: at + 60_000 }, row("gh", "github", github), row("user", "web", mail),
    row("old", "github", "旧版事件摘要"), row("partial", "gmail", mail.slice(0, mail.indexOf("2. ref=") + 6)),
    row("unsafe", "github", github.replace("https://github.com/example/project/pull/42", "https://github.com.example.test/story")),
    row("qq", "qq", "看图[image]"), row("future", "future", "新类型的消息"),
    { ...row("model", "model", "## 检查结果\n- **布局**正常\n```txt\n<sample>\n```", "assistant"),
      assets: [{ scope: "owner", id: "asset-id", name: "布局.txt", bytes: 42 }] },
    row("other", "event", batch("calendar", [event("calendar", "r1", "例会", "团队", "周五")])),
    row("report", "subagent", "[子 agent 失败] id=abc 任务：生成预览\n任务已超时"),
    row("empty", "gmail", batch("gmail", [], 4))];
  renderChatMessages(rows);
  const cards = () => [...document.querySelectorAll("#chat-messages article")];
  const [inbox, repo, web, old, partial, unsafe, qq, future, model, other, report, empty] = cards();
  assert.deepEqual([...inbox.querySelectorAll("h4")].map(n => n.textContent), ["预览 <img src=x>", "（无主题）", "补充材料"]);
  assert.equal(inbox.querySelector("img"), null);
  for (const [card, source] of [[inbox, "gmail"], [repo, "github"], [qq, "qq"]]) {
    const ref = card.querySelector(".message-source use").getAttribute("href");
    assert.equal(ref, "#chat-logo-" + source);
    assert.ok(document.querySelector(ref + " path"));
  }
  assert.equal(web.querySelector(".source-logo"), null);
  assert.match(inbox.querySelector(".event-items").textContent, /设计组 · 通知/);
  assert.match(inbox.textContent, /另有 3 件未展开/);
  assert.equal(inbox.textContent.match(/请核对布局/g)?.length, 1);
  assert.equal(inbox.querySelector(".message-meta time").textContent, "批次 11-26 10:30 · 记录 10:31");
  for (const [i, item] of [...inbox.querySelectorAll(".event-item")].entries()) assert.ok(item.textContent.includes("邮件 ID m" + (i + 1)));
  assert.match(inbox.querySelector(".event-more").textContent, /这是第三封/);
  assert.match(empty.textContent, /0 封邮件.*另有 4 件未展开/);
  assert.equal(repo.querySelector("h4").textContent, "会话排版");
  assert.equal(repo.querySelector(".event-action").textContent, "已打开");
  assert.equal(repo.querySelector("a").getAttribute("href"), "https://github.com/example/project/pull/42");
  assert.equal(unsafe.querySelector("a"), null);
  assert.equal(web.querySelector(".event-items"), null);
  assert.equal(web.querySelector(".chat-literal").textContent, mail);
  assert.equal(old.querySelector(".chat-literal").textContent, "旧版事件摘要");
  assert.equal(partial.querySelectorAll(".event-item").length, 1);
  assert.match(partial.querySelector(".event-remainder").textContent, /2\. ref/);
  assert.equal(qq.querySelector(".chat-media-label").textContent, "图片");
  assert.equal(qq.querySelector("button"), null);
  assert.match(future.textContent, /新类型的消息/);
  assert.equal(model.querySelector("li strong").textContent, "布局");
  assert.equal(model.querySelector("pre code").textContent, "<sample>");
  assert.equal(model.querySelector("figcaption").textContent, "txt");
  assert.equal(model.querySelector("button").getAttribute("aria-label"), "下载 布局.txt");
  assert.equal(other.querySelector("h4").textContent, "例会");
  assert.equal(report.querySelector(".report-error").textContent, "任务失败");
  assert.match(report.textContent, /任务 ID abc/);
  assert.equal(report.querySelector("h4").textContent, "生成预览");
  assert.equal(report.querySelector("p").textContent, "任务已超时");
  assert.deepEqual([...document.querySelectorAll("#chat-messages details")], [inbox.querySelector(".event-more")]);
  assert.equal(inbox.querySelector(".event-more[open]"), null);
  inbox.querySelector(".event-more").setAttribute("open", "");
  renderChatMessages(rows);
  assert.ok(cards()[0].querySelector(".event-more[open]"));
  const anchors = ["issuecomment-11", "pullrequestreview-12", "discussion_r13"];
  renderChatMessages(anchors.map(anchor => row(anchor, "github", github.replace("/pull/42", "/pull/42#" + anchor))));
  assert.deepEqual(cards().map(card => card.querySelector(".event-item a").textContent),
    ["example/project · PR #42 · 讨论评论", "example/project · PR #42 · 评审", "example/project · PR #42 · 行内评论"]);
});

test("子会话的格式化回复只展示一次，工具参数仍可展开", async () => {
  const { document } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin" });
  const { cs, loadChat } = await bundleModule({ contents: 'import "./browser/subagent-chat"; export { cs } from "./browser/state"; export { loadChat } from "./browser/trace";' });
  cs.chat = { kind: "subagent", id: "child", thread: "owner", summary: "检查排版" };
  globalThis.fetch = async () => Response.json({ summary: "检查排版", status: "done", syncedAt: 123,
    entries: [{ id: 1, kind: "pi.assistant", reset: false, messages: [{ role: "assistant", text: "**缺失字段已补齐**",
      toolCalls: [{ id: "t1", name: "inspect", arguments: "{}" }] }] }] });
  await loadChat();
  const panel = document.getElementById("chat-messages");
  assert.equal(panel.querySelector("article .chat-body").textContent, "缺失字段已补齐");
  assert.equal(panel.querySelector("article details"), null);
  assert.equal(panel.querySelector("details pre").textContent, "{}");
});

test("回合执行区将多次 update_steps 收敛为单张实时步骤卡片，区分执行中、挂起等待与完成态",async()=>{
  const {document,click}=mountDom(ADMIN_PAGE_HTML,{token:"synthetic-admin-test"});
  const {initConsole,loadChat,cs}=await bundleModule({contents:
    'export {initConsole} from "./browser/console";export {cs} from "./browser/state";export {loadChat} from "./browser/trace";'});
  let phase=1;
  const turnId="turn:step-demo";
  const paths=[];
  globalThis.fetch=async path=>{
    paths.push(path);
    if(path.startsWith("/admin/threads/owner/chat")){
      return Response.json({
        messages:[{id:"web:1",role:"user",source:"web",name:"管理员",text:"并行检查并汇报",at:1000,status:phase<3?"queued":"done",turnId,assets:[]}],
        active:phase===1?1:0,
        revision:1,
        delta:false,
      });
    }
    if(path.startsWith("/admin/threads/owner/progress")){
      return Response.json([{turnId,active:phase===1,steps:[
        {title:"派发子任务检查服务",status:phase===3?"done":"in_progress"},
        {title:"核对日志与指标",status:phase===3?"skipped":"pending"},
        {title:"向用户汇报结论",status:phase===3?"done":"pending"},
      ]}]);
    }
    if(path.startsWith("/admin/agent-traces?"))return Response.json({traces:[]});
    return Response.json([]);
  };

  initConsole();await click(document.querySelector('[data-view="chat"]'));
  const panel=document.getElementById("chat-messages");
  // 阶段 1：运行中显示 0/3 steps · 执行中，in_progress 步为活跃态，且不重复渲染 update_steps 折叠块
  assert.equal(panel.querySelectorAll(".trace-steps").length,1);
  assert.equal(panel.querySelector(".trace-steps-count").textContent,"0/3 steps");
  assert.equal(panel.querySelector(".trace-steps-state").textContent,"执行中");
  assert.ok(panel.querySelector(".trace-step.is-in_progress"));
  assert.equal(panel.querySelectorAll("details[data-tool]").length,0);

  // 阶段 2：回合让出等待子任务唤醒，in_progress 步切换为 paused 等待态（‖）
  phase=2;await loadChat();
  assert.equal(panel.querySelector(".trace-steps-state").textContent,"等待继续");
  assert.equal(panel.querySelector(".trace-step.is-paused .trace-step-icon").textContent,"‖");

  // 阶段 3：后续 update_steps 全量覆盖为完成/跳过，展示 3/3 steps · 已完成
  phase=3;await loadChat();
  assert.equal(panel.querySelectorAll(".trace-steps").length,1);
  assert.equal(panel.querySelector(".trace-steps-count").textContent,"3/3 steps");
  assert.equal(panel.querySelector(".trace-steps-state").textContent,"已完成");
  await click(panel.querySelector("[data-turn] button"));
  const query=new URL(paths.find(p=>p.startsWith("/admin/agent-traces?")), "https://local").searchParams;
  assert.equal(query.get("turn"),turnId);assert.equal(query.get("thread"),"owner");
  assert.ok(!paths.some(p=>p.includes("/trace?")||p.startsWith("/admin/requests?")));
  clearTimeout(cs.timer);
});

test("用量页只查聚合，打开链路时传递原筛选并支持清除",async()=>{
  const {document,click}=mountDom(ADMIN_PAGE_HTML,{token:"synthetic-admin-test"});
  const {initConsole,initExecutions}=await bundleModule({contents:
    'export {initConsole} from "./browser/console";export {initExecutions} from "./browser/executions";'});
  const paths=[];
  globalThis.fetch=async path=>{
    paths.push(path);
    if(path.startsWith("/admin/agent-traces?"))return Response.json({traces:[]});
    return Response.json({summary:{requests:0,failed:0,running:0,measured:0,inputTokens:0,outputTokens:0,cacheRead:0,cacheInputTokens:0,cacheMeasured:0,avgDuration:null},
      series:[],models:[],choices:["faux/test"],bucket:3600000,retainedSince:null});
  };
  initConsole();initExecutions();await click(document.querySelector('[data-view="usage"]'));
  assert.equal(paths.length,1);assert.match(paths[0],/^\/admin\/usage\?/);
  document.querySelector("#req-model").value="faux/test";document.querySelector("#req-purpose").value="subagent";
  document.querySelector("#req-status").value="error";document.querySelector("#req-range").value="168";
  await click(document.querySelector("#usage-executions"));
  const q=new URL(paths.at(-1),"https://local").searchParams;
  assert.equal(q.get("model"),"faux/test");assert.equal(q.get("purpose"),"subagent");assert.equal(q.get("status"),"error");
  assert.equal(Number(q.get("until"))-Number(q.get("since")),168*3600000);
  await click(document.querySelector("#execution-scope-clear"));
  assert.ok(!new URL(paths.at(-1),"https://local").searchParams.has("purpose"));assert.equal(document.querySelector("#request-rows"),null);
});

test("执行链路从根回合展开子任务，可筛选 Pi 调用并导出相同的父子边",async()=>{
  const {document,click,settle}=mountDom(ADMIN_PAGE_HTML,{token:"synthetic-admin-test"});
  const {initConsole,initExecutions,openExecutions,exportExecution}=await bundleModule({contents:
    'export {initConsole} from "./browser/console";export {initExecutions,openExecutions} from "./browser/executions";export {exportExecution} from "./browser/execution-tree";'});
  const summary={thread:"owner",root:"turn:3",started:100,last:180,running:0,failures:0,requests:2,tools:1,children:1,input:100,output:12,cost:null,priced:0,cached:40,cacheInput:80,measured:1};
  const base={id:"m1",kind:"model",actor:"thread",turn:"turn:3",inputId:"qq:1",label:"faux/root",status:"done",started:100,ended:110,input:80,output:10,cached:40,written:null,cost:null,firstEvent:5,alarmWait:null,reasoning:null,callId:"",calls:["c1"],parentCall:"",dispatch:""};
  const tool={...base,id:"t1",kind:"tool",label:"subagent",callId:"c1",calls:[],started:110,ended:120};
  const child={...base,id:"m2",actor:"child-a",turn:"turn:sub:a:1",inputId:"task",label:"faux/child",dispatch:"t1",calls:[],started:121,ended:180};
  const rows=[base,tool,child],paths=[];let paginate=false;
  globalThis.fetch=async path=>{
    paths.push(path);
    if(path.startsWith("/admin/agent-traces/detail"))return Response.json(!paginate?{observations:rows}:path.includes("cursor=")?{observations:[tool,child]}:{observations:[base],next:"page2"});
    if(path.startsWith("/admin/agent-traces/runtime"))return Response.json({spans:[]});
    return Response.json({traces:[summary,{...summary,root:"turn:other"}]});
  };
  initConsole();initExecutions();await click(document.querySelector('[data-view="executions"]'));await settle();
  assert.match(document.querySelector("#execution-detail").textContent,/50.0%/);
  const row=[...document.querySelectorAll(".execution-node")].find(x=>x.textContent.includes("faux/child"));assert.ok(row);await click(row);
  await click([...document.querySelectorAll(".execution-evidence button")].find(x=>x.textContent.includes("原生 span")));
  assert.ok(paths.at(-1).includes("input=task")&&paths.at(-1).includes("request=m2"));
  paginate=true;openExecutions({record:"t1"});await settle();
  assert.equal(document.querySelector('.execution-node[aria-current="true"]').dataset.observation,"t1");
  assert.match(document.querySelector(".execution-evidence").textContent,/subagent/);
  const beforeSwitch=paths.length;
  await click(document.querySelectorAll(".execution-item")[1]);
  const switched=paths.slice(beforeSwitch).map(path=>new URL(path,"https://local").searchParams);
  assert.equal(switched.length,1);
  assert.equal(switched[0].get("root"),"turn:other");
  assert.equal(switched[0].has("cursor"),false);
  assert.equal(document.querySelector('.execution-node[aria-current="true"]'),null);
  const native={trace:"1".repeat(32),id:"2".repeat(16),parent:"3".repeat(16),actor:"child-a",inputId:"task",
    name:"pi.ai.request",started:122,ended:175,status:"ok",attrs:{"request.id":"m2"},
    events:[{name:"pi.ai.first_chunk",at:130,attrs:{index:1}}],links:[{trace:"4".repeat(32),id:"5".repeat(16)}],omitted:0};
  const packet=await exportExecution(summary,rows,[native]), scopes=packet.resourceSpans[0].scopeSpans, spans=scopes[0].spans;
  assert.equal(new Set(spans.map(s=>s.traceId)).size,1);
  assert.ok(spans.every(s=>/^[a-f0-9]{16}$/.test(s.spanId)&&/^[a-f0-9]{32}$/.test(s.traceId)));
  const childSpan=spans.find(s=>s.name==="chat faux/child"),childAgent=spans.find(s=>s.spanId===childSpan.parentSpanId);
  assert.equal(spans.find(s=>s.spanId===childAgent.parentSpanId).name,"execute_tool subagent");
  const pi=scopes[1].spans[0];
  assert.equal(pi.traceId,native.trace);assert.equal(pi.parentSpanId,native.parent);
  assert.equal(pi.events[0].timeUnixNano,"130000000");
  assert.deepEqual(pi.links,[{traceId:native.links[0].trace,spanId:native.links[0].id},{traceId:childSpan.traceId,spanId:childSpan.spanId}]);
});

test("异常回合直接显示具体调用，切换筛选后迟到的完整页不会覆盖异常结果", async () => {
  const {document, click, settle} = mountDom(ADMIN_PAGE_HTML, {token:"synthetic-admin-test"});
  const {openExecutions} = await bundleModule({ contents: 'import "./browser/console.ts"; export { openExecutions } from "./browser/executions.ts";' });
  const summary = {thread:"owner",root:"turn:example",started:100,last:190,running:0,failures:4,requests:3,tools:1,
    children:0,input:null,output:null,cost:null,priced:0,cached:null,cacheInput:null,measured:0};
  const model = {kind:"model",id:"m1",label:"demo/model",actor:"thread",turn:summary.root,inputId:"input",status:"done",
    started:100,ended:110,input:null,output:null,cached:null,written:null,cost:null,firstEvent:null,alarmWait:null,reasoning:null,
    callId:"",calls:["c1"],parentCall:"",dispatch:""};
  const tool = {...model,kind:"tool",id:"t1",callId:"c1",calls:[],label:"read_file",status:"error"};
  const turn = {...model,kind:"turn",id:"input",label:"qq",status:"failed",ended:190};
  let issues = [tool,{...model,id:"m2",status:"interrupted"},{...model,id:"m3",status:"aborted"},turn];
  let finishFull;
  let delayFull = true;
  globalThis.fetch = async path => {
    if (path.startsWith("/admin/agent-traces?")) return Response.json({traces:[summary]});
    const params = new URL(path, "https://local").searchParams;
    if (params.get("outcome") === "error") return Response.json({observations:issues});
    if (delayFull) await new Promise(resolve => { finishFull = resolve; });
    return Response.json({observations:[model,...issues]});
  };
  openExecutions({thread:"owner",turn:summary.root}); await settle();
  const node = id => document.querySelector(`.execution-node[data-observation="${id}"]`);
  const toggle = () => document.querySelector(".execution-tree-head button");
  assert.equal(toggle().getAttribute("aria-pressed"),"true");
  assert.equal(node("m1"),null);
  assert.match(node("t1").textContent,/工具 · read_file调用失败/);
  assert.match(node("m2").textContent,/采集未完成/);
  assert.match(node("m3").textContent,/已取消/);
  assert.match(node("input").textContent,/结算失败/);
  assert.equal(document.querySelector(".execution-node.agent .execution-issue"),null);
  await click(node("t1"));
  assert.match(document.querySelector(".execution-evidence").textContent,/调用 ID c1/);
  await click(toggle());
  assert.ok(finishFull);
  await click(toggle());
  finishFull(); await settle();
  assert.equal(node("m1"),null);
  delayFull = false;
  await click(toggle()); assert.ok(node("m1")); assert.match(node("t1").textContent,/调用失败/);
  issues = [turn];
  await click(toggle());
  assert.match(document.querySelector(".execution-tree").textContent,/仅记录到回合结算失败/);
});

function installMockWs(protocol = "https:", host = "example.test") {
  const prevWs = globalThis.WebSocket;
  const prevLoc = globalThis.location;
  const instances = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.listeners = new Map();
      instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, event = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
    open() { this.readyState = 1; this.emit("open", {}); }
    send(data) { this.sent.push(data); }
    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit("close", { code, reason });
    }
  }
  globalThis.WebSocket = MockWebSocket;
  globalThis.location = { protocol, host };
  return {
    instances,
    restore() {
      globalThis.WebSocket = prevWs;
      globalThis.location = prevLoc;
    },
  };
}

test("实时推送在空闲态通过防抖合并刷新对话并支持未知会话刷新", async () => {
  const wsEnv = installMockWs();
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-live" });
  const mod = await bundleModule({ contents: 'import "./browser/overview"; export {initConsole} from "./browser/console"; export {loadChat} from "./browser/trace"; export {startLive,stopLive,isLiveConnected,liveTimings} from "./browser/live"; export {state,cs} from "./browser/state";' });
  mod.liveTimings.debounceMs = 5;
  mod.liveTimings.heartbeatMs = 5000;
  mod.liveTimings.pongTimeoutMs = 1000;
  mod.liveTimings.baseBackoffMs = 10;
  mod.liveTimings.maxBackoffMs = 40;
  let chatCalls = 0, overviewCalls = 0;
  globalThis.fetch = async path => {
    if (path === "/admin/live/ticket") return Response.json({ ticket: "a".repeat(64), expiresAt: Date.now() + 30000 });
    if (path.startsWith("/admin/threads/owner/chat")) {
      chatCalls++;
      const rows = chatCalls === 1 ? [] : [{ id: "qq:10", source: "qq", role: "user", name: "测试", text: "空闲推送新消息", assets: [], at: 500, status: null, turnId: null }];
      return Response.json({ messages: rows, active: 0, revision: chatCalls, delta: false });
    }
    if (path === "/admin/overview") {
      overviewCalls++;
      return Response.json({
        commit: "test", bridge: { connected: true, selfId: null, ignored: 0 },
        model: { unavailable: "test" }, threads: [{ key: "owner", kind: "owner", seenAt: 1, stats: { inbound: { queued: 0, done: 0, failed: 0 }, outbox: 0, memory: { active: 0, profileBytes: 0 }, subagents: { running: 0 }, lastSentAt: null } }],
        sendRules: [], mcp: [], configured: [], schedule: { active: 0, paused: 0 }, events: { held: 0 },
      });
    }
    return Response.json([]);
  };
  try {
    mod.state.overview = { commit: "test", bridge: { connected: true, selfId: null, ignored: 0 }, model: { unavailable: "test" }, threads: [{ key: "owner", kind: "owner", seenAt: 1, stats: { error: "view_pending" } }], sendRules: [], mcp: [], configured: [], schedule: { active: 0, paused: 0 }, events: { held: 0 } };
    mod.initConsole();
    await click(document.querySelector('[data-view="chat"]'));
    await settle();
    mod.startLive();
    await settle();
    assert.equal(wsEnv.instances.length, 1);
    assert.equal(wsEnv.instances[0].url, "wss://example.test/admin/live?ticket=" + "a".repeat(64));
    assert.ok(!wsEnv.instances[0].url.includes("synthetic-admin-live"));

    wsEnv.instances[0].open();
    assert.equal(mod.isLiveConnected(), true);
    assert.match(document.getElementById("chat-state").textContent, /实时推送已连接/);

    const beforeChat = chatCalls;
    for (let i = 0; i < 3; i++) {
      wsEnv.instances[0].emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() + i }) });
    }
    await new Promise(resolve => setTimeout(resolve, 25));
    await settle();
    assert.equal(chatCalls, beforeChat + 1);
    assert.ok(document.getElementById("chat-messages").textContent.includes("空闲推送新消息"));

    wsEnv.instances[0].emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "group:200000001", at: Date.now() }) });
    await new Promise(resolve => setTimeout(resolve, 25));
    await settle();
    assert.equal(overviewCalls, 1);

    mod.stopLive();
    assert.equal(mod.isLiveConnected(), false);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(wsEnv.instances.length, 1);
    clearTimeout(mod.cs.timer);
  } finally {
    mod.stopLive();
    wsEnv.restore();
  }
});

test("在飞刷新期间收到的推送信号会在完成后补拉，不会丢失通知", async () => {
  const wsEnv = installMockWs();
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-live" });
  const mod = await bundleModule({ contents: 'export {initConsole} from "./browser/console"; export {cs} from "./browser/state"; export {loadChat} from "./browser/trace"; export {startLive,stopLive,liveTimings} from "./browser/live";' });
  mod.liveTimings.debounceMs = 5;
  mod.liveTimings.heartbeatMs = 5000;
  let chatCalls = 0, releaseSecond;
  globalThis.fetch = async path => {
    if (path === "/admin/live/ticket") return Response.json({ ticket: "b".repeat(64), expiresAt: Date.now() + 30000 });
    if (path.startsWith("/admin/threads/owner/chat")) {
      chatCalls++;
      if (chatCalls === 2) {
        await new Promise(resolve => { releaseSecond = resolve; });
      }
      return Response.json({
        messages: chatCalls >= 3 ? [{ id: "qq:20", source: "qq", role: "user", name: "测试", text: "不丢通知", assets: [], at: 900, status: null, turnId: null }] : [],
        active: 0, revision: chatCalls, delta: false,
      });
    }
    return Response.json([]);
  };
  try {
    mod.initConsole();
    await click(document.querySelector('[data-view="chat"]'));
    await settle();
    mod.startLive();
    await settle();
    wsEnv.instances[0].open();

    const loadingPromise = mod.loadChat();
    await settle();
    assert.equal(chatCalls, 2);
    wsEnv.instances[0].emit("message", { data: JSON.stringify({ type: "invalidate", topics: ["chat"], thread: "owner", at: Date.now() }) });
    await new Promise(resolve => setTimeout(resolve, 25));
    releaseSecond();
    await loadingPromise;
    await settle();
    assert.equal(chatCalls, 3);
    assert.ok(document.getElementById("chat-messages").textContent.includes("不丢通知"));
    clearTimeout(mod.cs.timer);
  } finally {
    mod.stopLive();
    wsEnv.restore();
  }
});

test("定时任务支持中文规则、按状态筛选、展开指令与历史及表单新建", async () => {
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-ops" });
  const mod = await bundleModule({
    contents: 'export { initApp } from "./browser/app.ts"; export { renderSchedules } from "./browser/events-schedules.ts"; export { state } from "./browser/state.ts";',
  }, {
    "./console": 'export const cs = { view: "operations", chat: { kind: "thread", thread: "owner" } }, consoleView = () => {}, renderConsoleThreads = () => {}, resetConsole = () => {}, startConsole = () => {}, chooseSubagent = () => {};',
    "./management": 'export const loadManagement = () => Promise.resolve(), managementPages = {}, showManagement = () => {};',
  });
  const requests = [];
  globalThis.fetch = async (path, init = {}) => {
    requests.push({ path, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : undefined });
    if (path === "/admin/schedules" && init.method === "POST") return Response.json({ id: "s-new", ...JSON.parse(init.body) }, { status: 201 });
    if (path.startsWith("/admin/schedules/") && init.method === "PUT") return Response.json({ id: "sched-3", ...JSON.parse(init.body) });
    if (path === "/admin/schedules") return Response.json([]);
    if (path === "/admin/overview") return Response.json({
      commit: "test", bridge: { connected: true, selfId: null, ignored: 0 }, model: { unavailable: "test" },
      threads: [{ key: "owner", name: "主人会话", kind: "owner", stats: { error: "view_pending" } }],
      sendRules: [], mcp: [], configured: {}, schedule: { active: 1, paused: 0 }, events: { held: 0 },
    });
    return Response.json({});
  };
  mod.initApp();
  await settle();

  const items = [
    {
      id: "sched-1",
      name: "晨间简报",
      prompt: "检查昨晚重要邮件",
      conversation: "owner",
      status: "active",
      rule: { kind: "rrule", rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=0" },
      next_fire_at: Date.now() + 3600_000,
      failures: 0,
      runs: [{ status: "sent", fire_at: 1_700_000_000_000, started_at: 1_700_000_000_000, ended_at: 1_700_000_001_500, note: "投递成功" }],
    },
    {
      id: "sched-2",
      name: "告警巡检",
      prompt: "汇总失败告警",
      conversation: "group:200000001",
      status: "paused",
      pause_reason: "failures",
      rule: { kind: "rrule", rrule: "FREQ=MINUTELY;INTERVAL=30" },
      next_fire_at: null,
      failures: 2,
      runs: [],
    },
    {
      id: "sched-3",
      name: "半点打卡",
      prompt: "提醒休息",
      conversation: "owner",
      status: "active",
      rule: { kind: "rrule", rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=0,30", dtstart: 1_700_000_000_000 },
      next_fire_at: Date.now() + 1800_000,
      failures: 0,
      runs: [],
    },
    {
      id: "sched-4",
      name: "一次性提醒",
      prompt: "发一份确认",
      conversation: "owner",
      status: "completed",
      rule: { kind: "at", at: 1_700_000_000_000 },
      next_fire_at: null,
      failures: 0,
      runs: [],
    },
  ];
  mod.renderSchedules(items);
  const tbody = document.getElementById("schedules");
  assert.ok(tbody.textContent.includes("每天 08:00"));
  assert.ok(tbody.textContent.includes("FREQ=DAILY;BYHOUR=8;BYMINUTE=0,30"));

  await click([...document.querySelectorAll("#schedule-filters button")].find(b => b.textContent.startsWith("有失败")));
  assert.equal(tbody.querySelectorAll("tr").length, 1);
  assert.ok(tbody.textContent.includes("告警巡检"));
  assert.ok(tbody.textContent.includes("失败 2/3"));

  await click([...document.querySelectorAll("#schedule-filters button")].find(b => b.textContent.startsWith("全部")));
  const titleBtn = [...tbody.querySelectorAll("button.cell-title-btn")].find(b => b.textContent === "晨间简报");
  await click(titleBtn);
  assert.ok(tbody.textContent.includes("检查昨晚重要邮件"));
  assert.ok(tbody.textContent.includes("投递成功"));

  // 编辑多值 RRULE 且仅改标题：保留 custom 且 PUT 不发送 rule，不重置 dtstart
  const sched3Row = [...tbody.querySelectorAll("tr")].find(r => r.textContent.includes("半点打卡"));
  await click([...sched3Row.querySelectorAll("button")].find(b => b.textContent === "编辑"));
  assert.equal(document.getElementById("sched-kind").value, "custom");
  assert.equal(document.getElementById("sched-rrule").value, "FREQ=DAILY;BYHOUR=8;BYMINUTE=0,30");
  document.getElementById("sched-name").value = "半点打卡 v2";
  document.getElementById("schedule-form").dispatchEvent(new window.Event("submit"));
  await settle();
  const updated = requests.find(r => r.path === "/admin/schedules/sched-3" && r.method === "PUT");
  assert.ok(updated);
  assert.equal(updated.body.name, "半点打卡 v2");
  assert.equal("rule" in updated.body, false);

  // 已结束任务只渲染「复用新建」且弹窗内展示校验错误
  mod.renderSchedules(items);
  const sched4Row = [...tbody.querySelectorAll("tr")].find(r => r.textContent.includes("一次性提醒"));
  assert.equal([...sched4Row.querySelectorAll("button")].some(b => b.textContent === "编辑"), false);
  await click([...sched4Row.querySelectorAll("button")].find(b => b.textContent === "复用新建"));
  assert.equal(document.getElementById("schedule-dialog-title").textContent, "复用新建定时任务");
  document.getElementById("sched-name").value = "   ";
  document.getElementById("schedule-form").dispatchEvent(new window.Event("submit"));
  await settle();
  assert.equal(document.getElementById("sched-error").hidden, false);
  assert.match(document.getElementById("sched-error").textContent, /不能为空/);
  document.getElementById("schedule-dialog").close();

  await click(document.getElementById("schedule-new"));
  assert.equal(document.getElementById("schedule-dialog").open, true);
  assert.equal(document.getElementById("sched-error").hidden, true);
  document.getElementById("sched-name").value = "周报汇总";
  document.getElementById("sched-time").value = "10:15";
  document.getElementById("sched-prompt").value = "整理本周进度";
  document.getElementById("schedule-form").dispatchEvent(new window.Event("submit"));
  await settle();
  const created = requests.find(r => r.path === "/admin/schedules" && r.method === "POST");
  assert.ok(created);
  assert.equal(created.body.name, "周报汇总");
  assert.equal(created.body.rule.rrule, "FREQ=DAILY;BYHOUR=10;BYMINUTE=15");
});

test("审计事件支持结果筛选、中文类型展示与点击展开原始 JSON", async () => {
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-ops" });
  const mod = await bundleModule({
    contents: 'export { initApp } from "./browser/app.ts"; export { loadEvents } from "./browser/events-schedules.ts";',
  }, {
    "./console": 'export const cs = { view: "operations", chat: { kind: "thread", thread: "owner" } }, consoleView = () => {}, renderConsoleThreads = () => {}, resetConsole = () => {}, startConsole = () => {}, chooseSubagent = () => {};',
    "./management": 'export const loadManagement = () => Promise.resolve(), managementPages = {}, showManagement = () => {};',
  });
  const paths = [];
  globalThis.fetch = async path => {
    paths.push(path);
    if (path.startsWith("/admin/events")) {
      return Response.json({
        events: [{ id: 12, at: 1_700_000_000_000, kind: "coding_exec", detail: { commandLength: 24, code: 1, ms: 320, result: "error", extra: "stderr detail" } }],
      });
    }
    return Response.json({});
  };
  mod.initApp();
  await settle();
  const resultSelect = document.getElementById("ev-result");
  resultSelect.value = "error";
  resultSelect.dispatchEvent(new window.Event("change"));
  await settle();
  assert.match(paths.at(-1), /result=error/);
  const eventsBody = document.getElementById("events");
  assert.ok(eventsBody.textContent.includes("沙箱命令"));
  await click([...eventsBody.querySelectorAll("button")].find(b => b.textContent === "详情"));
  assert.ok(eventsBody.textContent.includes('"extra": "stderr detail"'));
});

test("OTLP v1.1 导出固定浮点费率、标记 aborted 为 ERROR、聚合 agent/root 状态并映射 Pi span 锚点", async () => {
  const { exportExecution } = await bundleModule("browser/execution-tree.ts");
  const now = 1_700_000_000_000;
  const summary = {
    thread: "owner", root: "turn:t1", started: now, last: now + 500, running: 0, failures: 1,
    requests: 2, tools: 1, children: 0, input: 100, output: 20, cost: 0, priced: 1, cached: 0, cacheInput: 100, measured: 1,
  };
  const rows = [
    {
      id: "m1", kind: "model", actor: "thread", turn: "turn:t1", inputId: "in-1", label: "openai/gpt-5",
      status: "done", started: now, ended: now + 200, input: 100, output: 20, cached: 0, written: 0,
      cost: 0, firstEvent: 30, firstToken: 45, alarmWait: null, reasoning: 0, stopReason: "stop",
      callId: "", calls: [], parentCall: "", dispatch: "",
    },
    {
      id: "m2", kind: "model", actor: "thread", turn: "turn:t1", inputId: "in-steer", label: "openai/gpt-5",
      status: "aborted", started: now + 250, ended: now + 500, input: null, output: null, cached: null, written: null,
      cost: null, firstEvent: null, firstToken: null, alarmWait: null, reasoning: null,
      error: "aborted by user", errorCode: "aborted", stopReason: "aborted",
      callId: "", calls: [], parentCall: "", dispatch: "",
    },
  ];
  const native = [{
    trace: "1".repeat(32), id: "2".repeat(16), parent: "", actor: "thread", inputId: "in-steer",
    name: "pi.ai.request", started: now + 260, ended: now + 490, status: "ok",
    attrs: {}, events: [], links: [], omitted: 0,
  }];
  const packet = await exportExecution(summary, rows, native);
  const execSpans = packet.resourceSpans[0].scopeSpans[0].spans;
  const rootSpan = execSpans.find(s => s.name === "agent execution");
  const agentSpan = execSpans.find(s => s.name.startsWith("invoke_agent"));
  const m1Span = execSpans.find(s => s.attributes.some(a => a.key === "joule.record_id" && a.value.stringValue === "m1"));
  const m2Span = execSpans.find(s => s.attributes.some(a => a.key === "joule.record_id" && a.value.stringValue === "m2"));

  assert.equal(m1Span.attributes.find(a => a.key === "joule.cost_usd").value.doubleValue, 0);
  assert.equal(m2Span.status.code, 2);
  assert.equal(m2Span.status.message, "aborted by user");
  assert.equal(m2Span.attributes.find(a => a.key === "error.type").value.stringValue, "aborted");
  assert.equal(agentSpan.status.code, 2);
  assert.equal(rootSpan.status.code, 2);
  const piSpan = packet.resourceSpans[0].scopeSpans[1].spans[0];
  assert.equal(piSpan.links.at(-1).spanId, agentSpan.spanId);
});

test("管理台接入 Health Dock、诊断日志、告警 Ack/Resolve、用量指标、503 重试与唯一 visibilitychange", async () => {
  const { document, click, settle, window } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-p3" });
  const mod = await bundleModule({
    contents: [
      'import "./browser/topology.ts";',
      'export { initApp } from "./browser/app.ts";',
      'export { describe } from "./browser/ui-utils.ts";',
      'export { loadHealth, loadOverview } from "./browser/overview.ts";',
      'export { loadEvents } from "./browser/events-schedules.ts";',
      'export { initAccess, loadAccessAlerts, loadDiagLogs } from "./browser/access.ts";',
      'export { initConsole, loadUsage } from "./browser/console.ts";',
      'export { cs } from "./browser/state.ts";',
      'export { initManagement } from "./browser/management.ts";',
      'export { loadChat, resetChatTrace } from "./browser/trace.ts";',
      'export { initLive } from "./browser/live.ts";',
    ].join("\n"),
  });

  // describe 区分超时与契约失败
  assert.equal(mod.describe(new Error("invalid_admin_response: /admin/health")), "返回数据格式校验失败，请刷新页面重试");
  const abortErr = new Error("aborted"); abortErr.name = "TimeoutError";
  assert.equal(mod.describe(abortErr), "请求超时，请稍后重试");

  const calls = [];
  let alertsData = [
    { id: "a-open", kind: "model_auth", scope: "owner", origin: "web", message: "模型失效", status: "panel", updatedAt: 1_700_000_000_000, lastSeenAt: 1_700_000_060_000, closedAt: null, ackedAt: null, occurrences: 3 },
    { id: "a-rec", kind: "qq_disconnect", scope: "bridge", origin: "qq", message: "[恢复通知] QQ 已重连", status: "resolved", updatedAt: 1_700_000_000_000, lastSeenAt: 1_700_000_000_000, closedAt: 1_700_000_000_000, ackedAt: null, occurrences: 1 },
  ];
  let failChat503 = false;

  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).split("?")[0], method = init.method || "GET";
    calls.push({ url: String(url), path, method });
    if (path === "/admin/health") {
      return Response.json({
        overall: "degraded", sampledAt: Date.now(), commit: "abc1234",
        components: { worker: "ready", bridge: "degraded", model: "ready", requests: "degraded", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "degraded" },
        alerts: { active: 1, unacked: 1 },
        requests: { detailBytes: 1024, maxDetailBytes: 128 * 1024 * 1024, detailUtilization: 0.5, recentErrors1h: 2, recentWarns1h: 1, latencyMs: 5 },
        r2: { status: "ready" },
        mcp: [
          { server: "github", enabled: true, login: "ok", tools: 29, issue: "not_started:auth_failed", health: { calls: 8, failed: 8, lastCallOk: false, consecutiveFailures: 8, lastError: "not_started:auth_failed" } },
          { server: "cs2-workshop", enabled: true, login: "ok", tools: 9, issue: "transport_error", health: { calls: 0, failed: 0, catalogStatus: "error", catalogCode: "transport_error" } },
        ],
      });
    }
    if (path === "/admin/usage") {
      return Response.json({
        summary: {
          requests: 10, failed: 1, running: 0, measured: 9, doneCount: 8,
          inputTokens: 1000, outputTokens: 200, reasoningTokens: 45, cacheRead: 500, cacheInputTokens: 1000, cacheMeasured: 9,
          costUsd: 1.25, avgDuration: 400, durationP50: 300, durationP95: 900, avgFirstEvent: 50, avgTtft: 80,
        },
        series: [],
        models: Array.from({ length: 6 }, (_, i) => ({ model: `p/m${i}`, requests: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.2 })),
        choices: ["p/m0"], bucket: 3600_000, retainedSince: 1_700_000_000_000,
        retention: { metadataDays: 30, detailsDays: 7, maxRequests: 20000, maxDetailBytes: 128 * 1024 * 1024 },
      });
    }
    if (path === "/admin/logs") {
      return Response.json({
        logs: [{ seq: 9, at: 1_700_000_000_000, level: "error", event: "upstream_failed", subsystem: "model", code: "rate_limited", site: "capture.ts:40", fingerprint: "fp123456", thread: "owner", turnId: "turn:abc", detail: { status: 429 } }],
      });
    }
    if (path === "/admin/alerts") return Response.json({ alerts: alertsData });
    if (path === "/admin/alerts/a-open/ack" && method === "POST") {
      alertsData = [{ ...alertsData[0], ackedAt: Date.now(), status: "acked" }, alertsData[1]];
      return Response.json({ alert: alertsData[0] });
    }
    if (path === "/admin/alerts/a-open/resolve" && method === "POST") {
      alertsData = [{ ...alertsData[0], closedAt: Date.now(), status: "resolved" }, alertsData[1]];
      return Response.json({ alert: alertsData[0] });
    }
    if (path === "/admin/threads/owner/chat" && failChat503) {
      return Response.json({ error: "view_pending" }, { status: 503 });
    }
    if (path === "/admin/agent-topology") return Response.json({ nodes: [], since: 0, sampledAt: Date.now() });
    if (path === "/admin/events") return Response.json({ events: [] });
    if (path === "/admin/threads/owner/chat") return Response.json({ messages: [], revision: 1, delta: false, active: 0 });
    return Response.json({ commit: "abc", bridge: { connected: true, ignored: 0 }, model: { provider: "p", id: "m" }, threads: [], sendRules: [], schedule: { active: 0, paused: 0 }, events: { held: 0 }, mcp: [], configured: {} });
  };

  mod.initConsole();
  mod.initManagement();
  mod.initAccess();
  mod.initLive();

  // Health Dock + renderOverview 不覆写 + Usage metrics + >5 模型折叠
  await mod.loadHealth();
  assert.equal(document.getElementById("health").textContent, "部分降级");
  assert.equal(document.getElementById("health").className, "pill warn");
  assert.equal(document.getElementById("health-qq").textContent, "QQ 降级");
  assert.equal(document.getElementById("health-qq").className, "pill warn");
  assert.equal(document.getElementById("health-alerts").textContent, "1 条未确认告警");
  assert.ok(document.getElementById("health-components").textContent.includes("账本 DO 降级"));
  assert.ok(document.getElementById("health-components").textContent.includes("MCP 降级"));
  assert.match(document.getElementById("diag-health-grid").textContent, /github: not_started:auth_failed · cs2-workshop: transport_error/);
  globalThis.location = { host: "example.test", hostname: "example.test", origin: "https://example.test", protocol: "https:", pathname: "/admin/", search: "", href: "https://example.test/admin/" };
  try {
    await mod.loadOverview();
  } finally {
    delete globalThis.location;
  }
  assert.equal(document.getElementById("health").textContent, "部分降级");
  assert.equal(document.getElementById("health").className, "pill warn");
  assert.equal(document.getElementById("health-qq").textContent, "QQ 降级");
  assert.equal(document.getElementById("health-qq").className, "pill warn");

  await mod.loadUsage();
  assert.equal(document.getElementById("metric-cost").textContent, "$1.25");
  assert.match(document.getElementById("metric-output-note").textContent, /其中推理 45/);
  assert.match(document.getElementById("metric-measured").textContent, /8 \/ 10 条已完成.*P50 300 ms \/ P95 900 ms/);
  assert.match(document.getElementById("request-retention").textContent, /128 MiB/);
  const expandBtn = document.querySelector(".model-more-btn");
  assert.equal(expandBtn.textContent, "+1 个模型（点击展开）");
  await click(expandBtn);
  assert.equal(document.querySelectorAll("#model-breakdown .model-item").length, 6);

  // 告警 Ack / Resolve + 次数 + 恢复通知
  await mod.loadAccessAlerts(true);
  const alertsBody = document.getElementById("access-alerts");
  assert.match(alertsBody.textContent, /×3/);
  assert.match(alertsBody.textContent, /恢复通知/);
  await click([...alertsBody.querySelectorAll("button")].find(b => b.textContent === "确认"));
  assert.match(alertsBody.textContent, /已确认/);
  await click([...alertsBody.querySelectorAll("button")].find(b => b.textContent === "关闭"));
  assert.equal([...alertsBody.querySelectorAll("button")].some(b => b.textContent === "关闭"), false);

  // 诊断日志筛选与指纹点击
  await mod.loadDiagLogs(true);
  const diagBody = document.getElementById("diag-logs");
  assert.ok(diagBody.textContent.includes("upstream_failed"));
  await click(diagBody.querySelector(".diag-fp-chip"));
  assert.equal(document.getElementById("diag-fingerprint").value, "fp123456");
  assert.ok(calls.some(c => c.url.includes("fingerprint=fp123456")));

  // resetChatTrace 清理 locateTurn
  mod.cs.locateTurn = "turn:stale";
  mod.resetChatTrace();
  assert.equal(mod.cs.locateTurn, null);

  // visibilitychange 唯一入口不双倍发 /admin/agent-topology
  mod.cs.view = "chat";
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  const beforeVis = calls.filter(c => c.path === "/admin/agent-topology").length;
  document.dispatchEvent(new window.Event("visibilitychange"));
  await settle();
  const afterVis = calls.filter(c => c.path === "/admin/agent-topology").length;
  assert.equal(afterVis - beforeVis, 1);

  // 503 view_pending 自动退避文案而非抛红错
  failChat503 = true;
  await mod.loadChat();
  assert.match(document.getElementById("chat-state").textContent, /视图数据正在同步，将在 .*s 后自动重试/);
  clearTimeout(mod.cs.timer);
});
