import { env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { Errors } from "typebox/value";
import type { RequestsDO } from "../src/requests/do";
import * as C from "../browser/contracts";
type HistoryPage = Awaited<ReturnType<RequestsDO["subagentConversation"]>>;
import { ThreadDO } from "../src/thread";
import type { SubagentView } from "../src/subagent/parent";
import { reportText } from "../src/subagent/model";
import { responseDescription, shortSummary } from "../src/subagent/activity";
import { action, connect, input, reply, syncedView } from "./helpers";
import { admin, adminStatus, child, gate, idOf, onlySubagent, reports, rows, spawn, thread, twoModels, type Step } from "./subagent-fixture";

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await reset();
  vi.restoreAllMocks();
});

describe("subagents as child Durable Objects", () => {
  it("publishes task, progress and result summaries from the existing model turns", async () => {
    const answered = gate(), summary = "排查引用图片的读取链路";
    const { seen } = twoModels([spawn("读取最近消息，检查引用的图片能否读取。完整任务不进入拓扑。", { summary }), { text: "已派出" }, { text: "收到" }],
      [{ tool: "qq_context", args: {}, progress: "【进度】正在核对引用消息中的图片\n这里是详细说明，不进入概览。" },
        { text: "【结果】已确认引用消息可正常读取\n完整检查结果。", after: answered.promise }]);
    await thread("owner").submit(input(1, "检查图片", 10000001));
    const sub = await onlySubagent("owner"), store = env.REQUESTS.getByName("main");
    expect(sub.summary).toBe(summary);
    await vi.waitFor(async () => expect((await child("owner", sub.id).status())?.meta.progress?.text).toBe("正在核对引用消息中的图片"), { timeout: 5_000 });
    const activity = async () => runInDurableObject(store, (_instance, state) => {
      const row = state.storage.sql.exec<{ record: string }>("SELECT record FROM agent_activity WHERE actor=?", sub.id).one();
      return JSON.parse(row.record);
    });
    await vi.waitFor(async () => expect(await activity()).toMatchObject({ summary, status: "running", description: { kind: "progress", text: "正在核对引用消息中的图片" } }), { timeout: 5_000 });
    expect(JSON.stringify(await activity())).not.toMatch(/完整任务|详细说明/);
    answered.open();
    const [report] = await reports("owner", 1);
    expect(report.text).toContain("已确认引用消息可正常读取\n完整检查结果。");
    expect(report.text).not.toContain("【结果】");
    await vi.waitFor(async () => expect(await activity()).toMatchObject({ status: "done", description: { kind: "result", text: "已确认引用消息可正常读取" } }), { timeout: 5_000 });
    expect(seen.child).toHaveLength(2);
    expect(seen.child[0].tools).not.toContain("update_progress");
  });

  it("falls back to task text without inventing progress or exposing credentials", () => {
    expect(shortSummary("检查图片。完整操作说明")).toBe("检查图片");
    expect(shortSummary("Authorization: Bearer secret-value")).not.toContain("secret-value");
    expect(responseDescription(fauxAssistantMessage("普通完整回答"), 1)).toBeUndefined();
    expect(responseDescription(fauxAssistantMessage("【进度】调用工具", { stopReason: "stop" }), 1)).toBeUndefined();
  });

  it("runs the task in its own DO with read-only tools and wakes the owner thread with the report", async () => {
    const { socket, frames } = await connect(sockets);
    const answered = gate();
    const { seen } = twoModels(
      [spawn("查一下 A 与 B 的区别"), { text: "已派出子 agent" }, { tool: "send_message", args: { text: "子 agent 查到了：A 更快" } }],
      [{ text: "调研结果：A 比 B 快", after: answered.promise }]);
    expect(await thread("owner").submit(input(1, "帮我查 A 和 B", 10000001))).toEqual({ status: "done" });
    answered.open();

    reply(socket, (await action(frames, 0, "send_private_msg")).echo);
    const [report] = await reports("owner", 1);
    const sub = await onlySubagent("owner");
    expect(report!.message_id).toBe(`subagent-report:${sub.id}:task`);
    expect(report!.text).toMatch(/^\[子 agent 完成\] id=[0-9a-f-]{36} 任务：查一下 A 与 B 的区别\n调研结果：A 比 B 快$/);
    const wake = seen.parent.find(request => request.user.startsWith("[子 agent 完成]"));
    expect(wake?.identity).toContain("本回合是子 agent 的汇报");
    expect(wake?.identity).toContain("派出者是 owner");

    // 汇报不进消息库，回合不参与记忆抽取；派出那一回合照常入抽取队列。
    expect(JSON.stringify(await rows("owner", "SELECT text FROM messages"))).not.toContain("调研结果");
    const extract = (await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM extract_queue UNION SELECT turn_id FROM extract_receipts")).map(row => row.turn_id);
    expect(extract).not.toContain(report!.turn_id);
    const [spawnTurn] = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE kind = 'message'");
    expect(extract).toContain(spawnTurn!.turn_id);

    const tools = seen.child[0]!.tools;
    expect(tools).toEqual(expect.arrayContaining(["web_page", "qq_context", "mem_search"]));
    for (const name of ["send_message", "subagent", "generate_image", "mem_remember", "schedule", "gmail_send", "skill_inspect", "skill_publish"]) expect(tools).not.toContain(name);
    expect(seen.parent[0]!.tools).toContain("subagent");

    await vi.waitFor(async () => expect((await child("owner", sub.id).status())?.meta).toMatchObject({ status: "done", reportCount: 1 }), { timeout: 5_000 });
    expect(sub).toMatchObject({ status: "done", spawner: "owner 10000001" });
    const audit = await rows<{ kind: string; detail: string }>("owner", "SELECT kind, detail FROM events WHERE kind LIKE 'subagent_%' ORDER BY kind");
    expect(audit.map(event => event.kind)).toEqual(["subagent_report", "subagent_spawn"]);
    expect(JSON.stringify(audit)).not.toMatch(/A 与 B|调研结果/);
  });

  it("agent_send uses the child inbox while busy and child replies use the same communication path", async () => {
    const first = gate();
    const { seen, outputs } = twoModels(
      [spawn("先处理第一项"), { text: "已派出" },
        out => ({tool:"agent_send",args:{to:"sub:owner:" + idOf(out[0]),text:"第二项"}}), {text:"已入箱"},
        {text:"收到第一项"}, {text:"收到子会话通信"}, {text:"收到第二项"}],
      [{text:"第一项完成",after:first.promise},
        {tool:"agent_send",args:{to:"owner",text:"子会话主动回复"}}, {text:"第二项完成"}]);
    await thread("owner").submit(input(1,"开始",10000001));
    const sub = await onlySubagent("owner");
    await vi.waitFor(async () => expect((await child("owner",sub.id).status())?.inbox.running).toBe(1), { timeout: 5_000 });
    await thread("owner").submit(input(2,"给子会话追加",10000001));
    expect((await child("owner",sub.id).status())?.inbox).toMatchObject({running:1,queued:1});
    expect(outputs.parent.some(value=>value.includes('"status":"accepted"'))).toBe(true);
    first.open();
    await reports("owner",2);
    await vi.waitFor(async () => expect(await rows("owner","SELECT 1 FROM inbound WHERE kind='agent' AND status='done'")).toHaveLength(1), { timeout: 5_000 });
    const peer = await rows<{user_id:string;agent_from:string}>("owner","SELECT user_id,agent_from FROM inbound WHERE kind='agent'");
    expect(peer[0]).toMatchObject({user_id:"",agent_from:"sub:owner:"+sub.id});
    expect(seen.child[0]?.tools).toContain("agent_send");
    expect(await rows("owner","SELECT 1 FROM outgoing_intents")).toHaveLength(0);
  });

  it("blocks credentials in automatic results without losing the completion notification", async () => {
    twoModels([spawn("检查"), {text:"已派出"}, {text:"已收到拒传提示"}],
      [{text:"Authorization: Bearer synthetic-credential-for-test-only"}]);
    await thread("owner").submit(input(1,"检查",10000001));
    const [report] = await reports("owner",1);
    expect(report?.text).toContain("已隐藏");
    expect(report?.text).toContain("[子 agent 完成]");
    expect(report?.text).not.toContain("synthetic-credential-for-test-only");
  });

  it("delivers follow-up messages and processes each child request id once", async () => {
    twoModels(
      [spawn("先查 A"), { text: "已派出" }, { text: "收到第一轮" },
        outputs => ({ tool: "subagent", args: { action: "message", id: idOf(outputs[0]), text: "再查 C" } }), { text: "已追加" }],
      [{ text: "第一轮：A 很快" }, { text: "第二轮：C 最慢" }, { text: "第三轮：直接追加的回答" }]);
    expect(await thread("owner").submit(input(1, "查 A", 10000001))).toEqual({ status: "done" });
    await reports("owner", 1);
    expect(await thread("owner").submit(input(2, "再让它查 C", 10000001))).toEqual({ status: "done" });
    const second = await reports("owner", 2);
    expect(second[1]!.text).toContain("第二轮：C 最慢");

    const sub = await onlySubagent("owner"), stub = child("owner", sub.id);
    const ledger=env.REQUESTS.getByName("main");
    const traces=await ledger.agentTraces({since:0,until:Date.now()+1000,search:sub.id});
    expect(traces.traces).toHaveLength(2);
    const assignments=await Promise.all(traces.traces.map(async t=>(await ledger.agentTraceDetail("owner",t.root)).observations
      .filter(node=>node.kind==="model" && node.actor===sub.id).map(node=>node.inputId)));
    expect(assignments.every(ids=>ids.length===1)).toBe(true);
    expect(new Set(assignments.flat()).size).toBe(2);
    expect(sub.deadline).toBeNull();
    await runInDurableObject(stub, async instance => {
      expect((await (instance as any).message("dup-1", "直接追加")).result).toBe("accepted");
      expect((await (instance as any).message("dup-1", "直接追加")).result).toBe("duplicate");
    });
    const third = await reports("owner", 3);
    expect(third.filter(row => row.message_id.endsWith(":dup-1"))).toHaveLength(1);
    expect((await stub.status())?.inbox).toEqual({ reported: 3 });
  });

  it("wakes with the spawner's rights: owner tools only when the owner sent the task", async () => {
    const { outputs, seen } = twoModels([
      spawn("成员的任务"), { text: "好" }, { tool: "schedule", args: { action: "create", name: "提醒", prompt: "提醒喝水", rule: { at: "2030-01-01 08:00" } } }, { text: "完" },
      spawn("主人的任务"), { text: "好" }, { tool: "schedule", args: { action: "create", name: "提醒", prompt: "提醒喝水", rule: { at: "2030-01-01 08:00" } } }, { text: "完" },
      spawn("私聊主人的任务"), { text: "好" }, { tool: "mem_remember", args: { text: "主人喜欢简洁的回复", kind: "preference" } }, { text: "私聊收尾" }],
      [{ text: "成员任务的结果" }, { text: "主人任务的结果" }, { text: "私聊任务的结果" }]);
    const group = "group:200000001";
    expect(await thread(group).submit(input(1, "派个子 agent", 10000003, 200000001, true))).toEqual({ status: "done" });
    await reports(group, 1);
    expect(outputs.parent[1]).toContain("定时管理授权");
    await onlySubagent(group);
    expect(seen.parent.find(request => request.user.includes("成员任务的结果"))?.identity).toContain("派出者是 群成员");

    expect(await thread(group).submit(input(2, "我也派一个", 10000001, 200000001, true))).toEqual({ status: "done" });
    await reports(group, 2);
    expect(outputs.parent[3]).toMatch(/^[0-9a-f-]{36} · 提醒 · 状态：启用/);

    expect(await thread("owner").submit(input(3, "私聊派一个", 10000001))).toEqual({ status: "done" });
    await reports("owner", 1);
    expect(outputs.parent[5]).toContain("已记住");
  });

  it("cancels the child at the deadline from the parent alarm and wakes the parent with a timeout report", async () => {
    twoModels([spawn("慢任务", { timeoutMs: 1000 })], ["hang"]);
    const group = "group:200000001";
    expect(await thread(group).submit(input(1, "派个慢的", 10000003, 200000001, true))).toEqual({ status: "done" });
    const sub = await onlySubagent(group);
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(thread(group));
      expect((await (await syncedView(group)).subagentList())[0]?.status).toBe("timeout");
    }, { timeout: 10_000, interval: 300 });
    expect((await child(group, sub.id).status())?.meta.status).toBe("cancelled");
    const [report] = await reports(group, 1);
    expect(report!.text).toMatch(/^\[子 agent 超时\] id=/);
    expect(report!.user_id).toBe("10000003");
  });

  it("allows concurrent tasks without default deadlines and preserves explicit long deadlines", async () => {
    const { outputs } = twoModels([spawn("任务 1"), spawn("任务 2"), spawn("任务 3"), spawn("长任务", { timeoutMs: 7 * 3600_000 })], ["hang", "hang", "hang", "hang"]);
    expect(await thread("owner").submit(input(1, "派四个", 10000001))).toEqual({ status: "done" });
    expect(outputs.parent).toHaveLength(4);
    expect(outputs.parent.every(output => output.startsWith("已派出子 agent"))).toBe(true);
    const list = await (await syncedView("owner")).subagentList();
    expect(list.filter(sub => sub.deadline === null)).toHaveLength(3);
    const limited = list.find(sub => sub.task === "长任务")!;
    expect(limited.deadline! - limited.createdAt).toBe(7 * 3600_000);
    await runDurableObjectAlarm(thread("owner"));
    expect((await (await syncedView("owner")).stats()).subagents).toEqual({ running: 4 });
    for (const sub of list) await thread("owner").cancelSubagent(sub.id);
  });

  it("continues beyond 24 model calls and ten minutes of task age", async () => {
    const ready = gate();
    const { seen } = twoModels([spawn("持续整理上下文"), { text: "已派出" }], [
      ...Array.from({ length: 25 }, (_, i): Step => ({ tool: "qq_context", args: {}, ...(i === 0 ? { after: ready.promise } : {}) })),
      { text: "整理完成" },
    ]);
    await thread("owner").submit(input(1, "持续整理", 10000001));
    await onlySubagent("owner");
    await expect.poll(() => seen.child.length).toBe(1);
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + 20 * 60_000);
    ready.open();
    await expect.poll(async () => (await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent'")).length, { timeout: 10_000 }).toBe(1);
    // 本测试只改了 Date.now，workerd 的真实闹钟时钟没有前进；显式交付已排定的回报唤醒。
    await runDurableObjectAlarm(thread("owner"));
    expect((await reports("owner", 1))[0].text).toContain("整理完成");
    expect(seen.child).toHaveLength(26);
    expect((await onlySubagent("owner")).deadline).toBeNull();
  });

  it("lists, inspects and cancels subagents through the authenticated admin API", async () => {
    twoModels([spawn("面板任务")], ["hang"]);
    expect(await thread("owner").submit(input(1, "派一个", 10000001))).toEqual({ status: "done" });
    const sub = await onlySubagent("owner");
    expect(await adminStatus("GET", "/admin/threads/owner/subagents", null)).toBe(401);
    expect(await adminStatus("POST", `/admin/subagents/${sub.id}/cancel?thread=owner`, "wrong")).toBe(401);
    // 展示副本主动异步同步，任务创建成功不代表展示批次已送达。
    await vi.waitFor(async () => {
      const response = await admin("GET", "/admin/threads/owner/subagents");
      if (response.status !== 200) await response.text();
      expect(response.status).toBe(200);
      expect(await response.json<SubagentView[]>()).toEqual([expect.objectContaining({ id: sub.id, task: "面板任务", status: "running" })]);
    }, { timeout: 5_000 });

    await vi.waitFor(async () => {
      const transcript = await (await admin("GET", `/admin/subagents/${sub.id}/history?thread=owner`)).json<{entries:{messages:{text:string}[]}[]}>();
      expect(transcript.entries.some(entry => entry.messages.some(message=>message.text.includes("面板任务")))).toBe(true);
    }, { timeout: 5_000 });
    expect(await adminStatus("POST", `/admin/subagents/${sub.id}/cancel`)).toBe(400);
    expect(await adminStatus("POST", `/admin/subagents/${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}/cancel?thread=owner`)).toBe(404);
    expect(await (await admin("POST", `/admin/subagents/${sub.id}/cancel?thread=owner`)).json()).toEqual({ id: sub.id, status: "cancelled" });
    expect((await child("owner", sub.id).status())?.meta.status).toBe("cancelled");
    expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind = 'subagent'")).toEqual([]);
  });

  it("管理台可分页查看子会话正文与工具记录，且读取不唤醒执行 DO", async () => {
    const task = "需要逐项核对的任务。".repeat(35) + "任务末尾", answer = "这是核对后的结果。".repeat(35) + "结果末尾";
    const ready = gate();
    const { seen } = twoModels([spawn(task)], [...Array.from({ length: 6 }, (): Step => ({ tool: "qq_context", args: {} })), { text: answer, after: ready.promise }]);
    await thread("owner").submit(input(1, "查看子会话", 10000001));
    const sub = await onlySubagent("owner");
    await vi.waitFor(() => expect(seen.child).toHaveLength(7), { timeout: 5_000 });
    await thread("owner").syncAdminView("owner");
    await child("owner", sub.id).syncAdminView();
    const running = await admin("GET", "/admin/subagents/" + sub.id + "/history?thread=owner");
    expect(running.status).toBe(200);
    const active = await running.json<HistoryPage>();
    expect([...Errors(C.SubagentConversationSchema, active)]).toEqual([]);
    expect(active.status).toBe("running");
    expect(active.syncedAt).toBeGreaterThan(0);
    ready.open();
    await reports("owner", 1);
    await thread("owner").syncAdminView("owner");
    await child("owner", sub.id).syncAdminView();
    await thread("group:200000001").syncAdminView("group:200000001");
    const execution = vi.spyOn(ThreadDO.prototype, "syncAdminView").mockRejectedValue(new Error("execution_read_forbidden"));
    const path = "/admin/subagents/" + sub.id + "/history?thread=owner";
    expect(await adminStatus("GET", path, null)).toBe(401);
    expect(await adminStatus("GET", path + "&cursor=!!!")).toBe(400);
    expect(await adminStatus("GET", "/admin/subagents/" + sub.id + "/history")).toBe(400);
    expect(await adminStatus("GET", path.replace("thread=owner", "thread=group:200000001"))).toBe(404);
    const entries: HistoryPage["entries"] = [];
    let cursor: string | undefined;
    do {
      const response = await admin("GET", path + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
      expect(response.status).toBe(200);
      const page = await response.json<HistoryPage>();
      expect([...Errors(C.SubagentConversationSchema, page)]).toEqual([]);
      expect(page.status).toBe("done");
      expect(page.summary).toBeTruthy();
      if (!cursor) { expect(page.entries).toHaveLength(10); expect(page.next).toBeTruthy(); }
      entries.push(...page.entries); cursor = page.next;
    } while (cursor);
    expect(new Set(entries.map(entry => entry.id)).size).toBe(entries.length);
    const messages = entries.flatMap(entry => entry.messages);
    expect(messages.some(message => message.role === "user" && message.text.includes(task))).toBe(true);
    expect(messages.some(message => message.role === "assistant" && message.text.includes(answer))).toBe(true);
    expect(messages.some(message => message.toolName === "qq_context")).toBe(true);
    const calls = messages.flatMap(message => message.toolCalls ?? []);
    expect(calls).toHaveLength(6);
    expect(calls.every(call => call.name === "qq_context" && JSON.parse(call.arguments))).toBe(true);
    expect(messages.filter(message => message.toolCalls?.length).every(message => !message.text.includes("qq_context"))).toBe(true);
    expect(execution).not.toHaveBeenCalled();
    execution.mockRestore();
    await rows("owner", "UPDATE subagents SET ended_at=? WHERE id=?", Date.now() - 15 * 86400_000, sub.id);
    await thread("owner").syncAdminView("owner");
    expect(await adminStatus("GET", path)).toBe(404);
  });

  it("continues multi-step delegation from [子 agent 完成] turns without duplicate agent_send echo", async () => {
    const { seen, outputs } = twoModels([
      spawn("阶段一", { summary: "执行第一阶段" }),
      { text: "等待阶段一" },
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[0]), text: "阶段二：继续追问" } }),
      outs => ({ tool: "agent_send", args: { to: "sub:owner:" + idOf(outs[0]), text: "阶段二补充指令" } }),
      spawn("阶段三并行检查", { summary: "并行执行阶段三" }),
      { text: "已续派阶段二与阶段三" },
      { text: "收到汇报一" },
      { text: "收到汇报二" },
      { text: "全部完成" },
    ], [
      { text: "阶段一完成" },
      { text: "续步完成" },
      { text: "续步完成" },
      { text: "续步完成" },
    ]);

    expect(await thread("owner").submit(input(1, "完成多步任务", 10000001))).toEqual({ status: "done" });
    const allReports = await reports("owner", 4);
    expect(allReports).toHaveLength(4);

    // 汇报回合中的 subagent(message)、agent_send 与 subagent(spawn) 均放行，不再被误拦
    expect(outputs.parent[1]).toContain("已把消息交给子 agent");
    expect(outputs.parent[2]).toContain('"status":"accepted"');
    expect(outputs.parent[3]).toContain("已派出子 agent");
    expect(outputs.parent.join("\n")).not.toContain("agent_child_identity_denied");
    expect(outputs.parent.join("\n")).not.toContain("只能在用户");

    // 汇报回合的 turn-identity 与 system prompt 包含持续推进提示和 DELEGATION_RULE
    const reportSeen = seen.parent.find(item => item.user.startsWith("[子 agent 完成]"));
    expect(reportSeen?.identity).toContain("可直接调用 subagent(message/steer/spawn)");

    // 子 agent 收到父会话 follow-up 时不注入“回复来源 Agent 使用 agent_send”提示
    const followupInputs = seen.child.filter(item => item.user.includes("阶段二"));
    expect(followupInputs).toHaveLength(2);
    for (const item of followupInputs) expect(item.user).not.toContain("回复来源 Agent 使用 agent_send");

    // 检查请求快照里的 delegation 规则与子 agent <agent-session> 提示
    const store = env.REQUESTS.getByName("main");
    await vi.waitFor(async () => {
      const page = await store.list({ since: 0, until: Date.now() + 1000, limit: 30 });
      const parentReportReq = page.requests.find(r => r.actor === "thread" && r.binding?.inputId.startsWith("subagent-report:"));
      const childReq = page.requests.find(r => r.actor !== "thread" && r.purpose === "subagent");
      expect(parentReportReq).toBeDefined();
      expect(childReq).toBeDefined();
      const parentSnap = await store.requestSnapshot(parentReportReq!.id);
      const childSnap = await store.requestSnapshot(childReq!.id);
      expect(parentSnap?.context?.system?.text).toContain("不要每完成一个小步就暂停等用户催促");
      expect(childSnap?.context?.system?.text).toContain("不要再用 agent_send 向父会话重复发文本汇报");
    }, { timeout: 5_000 });
  });

  it("injects mode=steer mid-run at the next tool boundary and produces a single report", async () => {
    const toolStarted = gate(), toolGate = gate();
    const subagentContextSpy = vi.spyOn(ThreadDO.prototype, "subagentContext").mockImplementation(async () => {
      toolStarted.open();
      await toolGate.promise;
      return "context-ok";
    });
    const { seen, outputs } = twoModels([
      spawn("先查 A", { summary: "执行可纠偏任务" }),
      { text: "已派出" },
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[0]), text: "改为只检查 B", mode: "steer" } }),
      { text: "已发送即时纠偏" },
      { text: "收到最终结果" },
    ], [
      { tool: "qq_context", args: {} },
      { text: "已按纠偏仅检查 B" },
    ]);

    expect(await thread("owner").submit(input(1, "先查 A", 10000001))).toEqual({ status: "done" });
    const sub = await onlySubagent("owner");
    await toolStarted.promise;

    expect(await thread("owner").submit(input(2, "立刻改查 B", 10000001))).toEqual({ status: "done" });
    expect(outputs.parent[1]).toContain("已设为即时纠偏");
    await vi.waitFor(async () => expect((await child("owner", sub.id).status())?.inbox).toMatchObject({ running: 2 }), { timeout: 5_000 });

    toolGate.open();
    const delivered = await reports("owner", 1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toContain("已按纠偏仅检查 B");
    expect(seen.child).toHaveLength(2);
    expect(seen.child[1]!.user).toContain("改为只检查 B");

    await vi.waitFor(async () => {
      const status = await child("owner", sub.id).status();
      expect(status?.meta).toMatchObject({ status: "done", reportCount: 1 });
      expect(status?.inbox).toEqual({ reported: 2 });
    }, { timeout: 5_000 });
    expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind = 'subagent'")).toHaveLength(1);
    subagentContextSpy.mockRestore();
  });

  it("validates mode=steer bounds and wakes an idle child normally", async () => {
    const { outputs } = twoModels([
      spawn("任务一", { mode: "steer" }),
      spawn("任务一"),
      { text: "已派出" },
      { text: "收到首次汇报" },
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[1]), text: "切模型", mode: "steer", model: { provider: "faux", id: "test" } } }),
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[1]), text: "空闲时也可发送", mode: "steer" } }),
      { text: "已发送" },
      { text: "收到二次汇报" },
    ], [
      { text: "首次完成" },
      { text: "空闲唤醒完成" },
    ]);

    expect(await thread("owner").submit(input(1, "测试 steer 参数", 10000001))).toEqual({ status: "done" });
    expect(outputs.parent[0]).toContain("mode 只用于 message");
    await reports("owner", 1);
    expect(await thread("owner").submit(input(2, "再次发送", 10000001))).toEqual({ status: "done" });
    expect(outputs.parent[2]).toContain("不能与 model 切换同用");
    expect(outputs.parent[3]).toContain("已设为即时纠偏");
    const all = await reports("owner", 2);
    expect(all[1]!.text).toContain("空闲唤醒完成");
  });

  it("preserves MissionLease when own child sends files back so parent forwards to sibling without agent_child_identity_denied", async () => {
    await env.SANDBOX.getByName("owner").writeObject("r2://contract.md", new TextEncoder().encode("CONTRACT_V1"));
    const childAGate = gate(), childBGate = gate();
    const { seen, outputs } = twoModels([
      spawn("生成契约并交回"),
      spawn("等待接收契约"),
      { text: "已派出两个并行子任务" },
      outs => {
        const received = seen.parent.findLast(item => item.user.includes("已保存到私有对象"))?.user ?? "";
        const filePath = /r2:\/\/agent-files\/[0-9a-f]{64}\/\d+-contract\.md/.exec(received)?.[0] ?? "r2://contract.md";
        return { tool: "agent_send", args: { to: "sub:owner:" + idOf(outs[1]), text: "转发兄弟契约", files: [filePath] } };
      },
      { text: "已转发给兄弟子任务" },
      { text: "子任务完成" },
      { text: "子任务完成" },
      { text: "全部完成" },
    ], [
      { tool: "agent_send", args: { to: "owner", text: "契约就绪", files: ["r2://contract.md"] } },
      { text: "子任务 B 首轮等待", after: childBGate.promise },
      { text: "子任务 A 完成", after: childAGate.promise },
      { text: "子任务 B 收到转发契约" },
    ]);

    expect(await thread("owner").submit(input(1, "协作测试", 10000001))).toEqual({ status: "done" });
    await vi.waitFor(async () => expect(outputs.parent).toHaveLength(3), { timeout: 10_000 });
    expect(outputs.parent[2]).toContain('"status":"accepted"');
    expect(outputs.parent.join("\n")).not.toContain("agent_child_identity_denied");

    childBGate.open();
    childAGate.open();
    await reports("owner", 3);
    expect(seen.child.some(item => item.user.includes("转发兄弟契约") && item.user.includes("contract.md"))).toBe(true);
  });

  it("routes own-child agent_send back to web in pure web threads without leaking to QQ", async () => {
    const childDone = gate();
    const { seen, outputs } = twoModels([
      spawn("网页任务派出子代理"),
      { text: "已派出" },
      { tool: "send_message", args: { text: "尝试越界发QQ", target: "qq:private:10000001" } },
      { tool: "send_message", args: { text: "网页阶段答复" } },
      { text: "已同步网页进度" },
      { text: "收到最终汇报" },
    ], [
      { tool: "agent_send", args: { to: "owner", text: "网页任务阶段进展" } },
      { text: "子任务完成", after: childDone.promise },
    ]);

    const requestId = crypto.randomUUID();
    await thread("owner").submitWeb("owner", requestId, "请在网页启动子任务");
    await vi.waitFor(async () => expect(outputs.parent.some(item => item.includes("网页阶段答复") || item.includes('"status":"sent"'))).toBe(true), { timeout: 10_000 });
    expect(outputs.child[0]).toContain('"status":"accepted"');
    expect(outputs.parent.join("\n")).toContain("web_reply_only");

    const agentTurn = seen.parent.find(item => item.user.includes("网页任务阶段进展"));
    expect(agentTurn?.identity).toContain("当前回复入口为管理台网页");

    childDone.open();
    await reports("owner", 1);

    const view = await (await syncedView("owner")).chatView("owner");
    expect(view.messages.some(msg => msg.source === "web" && msg.text === "网页阶段答复")).toBe(true);
    expect(await rows("owner", "SELECT 1 FROM outgoing_intents")).toHaveLength(0);
    const agentRows = await rows<{ reply_channel: string; agent_authority: string | null; mission_id: string | null }>(
      "owner", "SELECT reply_channel, agent_authority, mission_id FROM inbound WHERE kind = 'agent'",
    );
    const [webRow] = await rows<{ mission_id: string | null }>("owner", "SELECT mission_id FROM inbound WHERE message_id = ?", "web:" + requestId);
    expect(agentRows).toHaveLength(1);
    expect(agentRows[0]).toEqual({ reply_channel: "web", agent_authority: null, mission_id: webRow?.mission_id ?? null });
  });

  it("redacts subagent task across the 80-char report boundary and in admin subagentList", async () => {
    const pat = "ghp_1234567890abcdefghij1234567890";
    const task = "x".repeat(72) + " " + pat + " tail";
    const report = reportText("done", "sub-1", task, "ok");
    expect(report).not.toContain("ghp_");
    expect(report).toContain("[令牌已隐藏]");

    twoModels([spawn(`核查 ${pat}`)], ["hang"]);
    expect(await thread("owner").submit(input(1, "派个带令牌的", 10000001))).toEqual({ status: "done" });
    await vi.waitFor(async () => {
      const response = await admin("GET", "/admin/threads/owner/subagents");
      if (response.status !== 200) await response.text();
      expect(response.status).toBe(200);
      const list = await response.json<SubagentView[]>();
      expect(list).toHaveLength(1);
      expect(list[0]!.task).not.toContain(pat);
      expect(list[0]!.task).toContain("[令牌已隐藏]");
    }, { timeout: 5_000 });
    const sub = await onlySubagent("owner");
    await thread("owner").cancelSubagent(sub.id);
  });
});
