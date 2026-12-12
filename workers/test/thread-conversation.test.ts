import { abortAllDurableObjects, env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import * as models from "../src/models";
import {
  TEST_GROUP,
  TOKEN,
  admin,
  connect,
  action,
  event,
  extractTurnContextSection,
  gate,
  input,
  reply,
  rows,
  sandboxRuntimeFixture,
  scriptedModel,
  spawn,
  thread,
  threadView,
  twoModels,
} from "./helpers";
import { MESSAGE_SCHEMA, recall, recordMessage, withReplyContext } from "../src/context";
import { BridgeDO } from "../src/bridge";
import { MediaRepository } from "../src/media/repository";
import { ModelAlarm } from "../src/models";
import { PI_SAFETY_RULE } from "../src/prompt";
import { ThreadDO } from "../src/thread";
import worker from "../src/index";

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

describe("context & FTS recall", () => {
  it("isolates messages per scope, formats reply context, and sanitizes FTS queries", async () => {
    await runInDurableObject(thread("owner"), async (_i, s) => {
      const db = new DurableObjectSqliteDatabase(s.storage);
      await db.exec(MESSAGE_SCHEMA);
      await recordMessage(db, input(1, "部署 Cloudflare Workers 注意绑定", 10000001));
      await recordMessage(db, { ...input(2, "已收到绑定清单，异常记录共 3 条，最大单笔金额 92300.00", 10000001), replyToId: "1" }, true);
      await recordMessage(db, input(3, "群聊秘密讨论", 10000003, 200000001));
      await recordMessage(db, input(4, '请检索 92300 "OR" NEAR/2 (办公) 和 完全不存在的火星词 92300', 10000001));

      const ctx = await withReplyContext(db, "private:10000001", "2", "继续看看");
      expect(ctx).toContain("引用消息");
      expect(ctx).toContain("message_id");
      expect(ctx).toContain("继续看看");

      const hit = await recall(db, "private:10000001", { query: "Cloudflare" });
      expect(hit).toContain("部署 Cloudflare Workers");
      expect(hit).not.toContain("群聊秘密讨论");
      expect(await recall(db, "private:10000001", { query: "部署 Workers 绑定" })).toContain("部署 Cloudflare Workers");
      expect(await recall(db, "private:10000001", { query: "异常记录 最大单笔金额 92300" })).toContain("92300.00");
      expect(await recall(db, "private:10000001", { query: "部署 Cloudflare" })).toContain("部署 Cloudflare Workers");
      expect(await recall(db, "private:10000001", { query: "部署 绑定" })).toContain("部署 Cloudflare Workers");
      expect(await recall(db, "private:10000001", { query: "不存在关键词 Cloudflare" })).toContain("部署 Cloudflare Workers");
      const fallbackHit = await recall(db, "private:10000001", { query: "完全不存在的火星词 92300" }, { excludeMessageIds: ["4"] });
      expect(fallbackHit).toContain("92300.00");
      expect(fallbackHit).not.toContain("请检索");
      const escapedHit = await recall(db, "private:10000001", { query: '92300 "OR" NEAR/2 (办公)' }, { excludeMessageIds: ["4"] });
      expect(escapedHit).toContain("92300.00");
      expect(escapedHit).not.toContain("请检索");
      expect(await recall(db, "private:10000001", { message_id: "4" }, { excludeMessageIds: ["4"] })).toContain("请检索");
      expect(await recall(db, "private:10000001", { limit: 10 }, { excludeMessageIds: ["4"] })).toContain("请检索");
      expect(await recall(db, "private:10000001", { query: "NEAR/2 OR *" })).toContain("未找到");
      expect(await recall(db, TEST_GROUP, { query: "Cloudflare" })).toContain("未找到");
    });
  });
});

describe("thread lifecycle, read-only views, stop, reset & legacy cleanup", () => {
  it("handles QQ + web turns, reads SQLite views without opening Harness, and keeps stop non-destructive", async () => {
    const { socket, frames } = await connect(sockets);
    const seen = scriptedModel([
      { name: "send_message", args: { text: "QQ 回复完成", final: true } },
      { name: "send_message", args: { text: "网页回复完成", final: true } },
    ]);

    const t = thread("owner");
    const qqRun = t.submit(input(1, "QQ 第一问", 10000001));
    const frame = await action(frames, 0, "send_private_msg");
    reply(socket, frame.echo);
    expect(await qqRun).toEqual({ status: "done" });

    const webId = crypto.randomUUID();
    await t.submitWeb("owner", webId, "网页第二问");
    await expect.poll(async () => (await threadView("owner").chatView("owner")).active, { timeout: 8_000 }).toBe(0);

    // Read-only views must NOT open Pi Harness or models
    const openSpy = vi.spyOn(ThreadDO.prototype as unknown as { open(): unknown }, "open");
    const chat = await threadView("owner").chatView("owner");
    expect(chat.messages.some(m => m.source === "web" && m.text === "网页回复完成")).toBe(true);
    expect(chat.messages.some(m => m.source === "qq" && m.text.includes("QQ 第一问"))).toBe(true);
    const stats = await threadView("owner").stats();
    expect(stats.inbound.done).toBeGreaterThanOrEqual(2);
    expect(await runInDurableObject(threadView("owner"), async i => (await i.events({ limit: 10 })).events)).toBeInstanceOf(Array);
    const history = await threadView("owner").sessionHistory("owner");
    expect(history.entries.length).toBeGreaterThan(0);
    expect((await (await admin("GET", "/admin/mind/memories")).json<{ items: unknown[] }>()).items).toBeInstanceOf(Array);
    expect(await threadView("owner").mcpToolCounts()).toEqual({});
    expect(await threadView("owner").mcpHealth()).toEqual({});
    expect(await threadView("owner").subagentList()).toEqual([]);
    expect(await threadView("owner").subagentHistory("11111111-1111-4111-8111-111111111111")).toBeUndefined();
    expect((await admin("GET", "/admin/mcp/approvals?scope=owner")).status).toBe(404);
    expect(openSpy).not.toHaveBeenCalled();

    // ThreadDO.stop() marks active/queued inbound revoked=1 WITHOUT wiping history or bumping generation
    await runInDurableObject(t, async (_i, s) => {
      s.storage.sql.exec("INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES('queued-pending','qp','10000001','10000000','待中止',?,'queued','private','10000001','主','','message','qq',0)", Date.now());
    });
    await t.stop();
    const afterStop = await runInDurableObject(t, (_i, s) => ({
      revokedDone: s.storage.sql.exec<{ n: number }>("SELECT count(*) n FROM inbound WHERE revoked=1 AND message_id IN ('web:'||?, 'queued-pending')", webId).one().n,
      gen: s.storage.sql.exec<{ generation: number }>("SELECT generation FROM session_state WHERE id=1").one().generation,
      entries: s.storage.sql.exec<{ n: number }>("SELECT count(*) n FROM pi_entries").one().n,
    }));
    expect(afterStop.revokedDone).toBe(2);
    expect(afterStop.gen).toBe(0);
    expect(afterStop.entries).toBeGreaterThan(0);
    expect(seen.requests.length).toBe(2);
  });

  it("resets session cleanly, increments generation, cancels queued deliveries, and rejects conflicts", async () => {
    twoModels([{ text: "首轮完成" }, { text: "新代次对话" }], []);
    const t = thread("owner");
    expect(await t.submit(input(1, "归档前内容", 10000001))).toEqual({ status: "done" });

    const cancelSpy = vi.spyOn(BridgeDO.prototype, "cancelQueued").mockResolvedValue({ cancelled: 0 });
    const resetRes = await t.resetSession("owner", "req-1", "阶段归档");
    expect(resetRes).toEqual({ status: "reset", generation: 1 });
    expect(cancelSpy).toHaveBeenCalledWith({ thread: "owner", generation: 0 });

    // Idempotent same requestId, conflict on different label
    expect(await t.resetSession("owner", "req-1", "阶段归档")).toEqual({ status: "reset", generation: 1 });
    expect(await t.resetSession("owner", "req-1", "改名冲突")).toEqual({ error: "request_conflict" });

    const history = await t.sessionHistory("owner");
    expect(history.entries.some(e => e.reset && e.archive?.label === "阶段归档")).toBe(true);

    // Compact & reset via Admin HTTP + replyGuard continuation when send_message is omitted
    const compactRes = await worker.fetch(new Request("https://test/admin/threads/owner/compact", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ instructions: "保留结论" }),
    }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(compactRes.status).toBe(202);
    await expect.poll(async () => (await t.sessionHistory("owner")).compacting, { timeout: 6_000 }).toBe(false);

    const resetHttp = await worker.fetch(new Request("https://test/admin/threads/owner/reset", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ requestId: crypto.randomUUID(), label: "管理台归档" }),
    }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(resetHttp.status).toBe(200);
    expect(await resetHttp.json()).toMatchObject({ status: "reset", generation: 2 });

    expect(await t.submit(input(2, "新会话消息", 10000001))).toEqual({ status: "done" });
    const genRows = await rows<{ session_generation: number }>("owner", "SELECT session_generation FROM inbound ORDER BY rowid");
    expect(genRows.map(r => r.session_generation)).toEqual([0, 2]);

    // replyGuard injects continuation prompt when model outputs bare text without send_message
    const sSnap = await (await admin("GET", "/admin/settings")).json<{ value: Record<string, unknown>; revision: string }>();
    await worker.fetch(new Request("https://test/admin/settings", {
      method: "PUT", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: sSnap.revision, value: { ...sSnap.value, replyGuard: true } }),
    }), { ...env, ADMIN_TOKEN: TOKEN });
    await evictDurableObject(t);
    const guardSeen = twoModels([{ text: "裸输出未发送" }, { tool: "send_message", args: { text: "补充正式发送", final: true } }], []);
    await t.submit(input(3, "触发回复保护", 10000001));
    expect(guardSeen.seen.parent.some(r => r.user.includes("系统提示：你刚才直接输出的文字用户看不到"))).toBe(true);
    expect((await rows<{ kind: string }>("owner", "SELECT kind FROM events WHERE kind='reply_guard'"))).toHaveLength(1);
  });

  it("places dynamic/optional sections after static sections, omits schedules from turn-context, injects turn-media hints, and clears steps on final send_message", async () => {
    const { socket, frames } = await connect(sockets);
    await env.SCHEDULE.getByName("main").create({
      name: "日报提醒", prompt: "汇总今日进展", conversation: "owner",
      rule: { kind: "rrule", rrule: "FREQ=DAILY;BYHOUR=20;BYMINUTE=0;BYSECOND=0", dtstart: Date.now() },
    }, "qq:10000001");
    await env.MIND.getByName("main").updateOwnerProfile({ summary: "主人长期档案" });
    await env.MIND.getByName("main").remember({ domain: "owner", visibility: "owner_private", kind: "fact", text: "常驻北京", trust: "owner_direct", sourceThread: "owner", author: "dashboard" });
    await env.REGISTRY.getByName("main").skillPublish({ name: "demo-skill", description: "示例技能", body: "---\nname: demo-skill\ndescription: 示例技能\n---\n步骤" }, "absent");

    const { seen } = twoModels([
      { tool: "update_steps", args: { steps: [{ title: "整理进度", status: "in_progress" }, { title: "汇报结果", status: "pending" }] } },
      { tool: "send_message", args: { text: "已完成并发送", final: true } },
      { tool: "send_message", args: { text: "第二轮回复", final: true } },
      { tool: "send_message", args: { text: "已看到图片", final: true } },
      { tool: "send_message", args: { text: "收到消息", final: true } },
    ], []);

    const t = thread("owner");
    const firstRun = t.submit(input(1, "执行多步任务", 10000001));
    reply(socket, (await action(frames, 0, "send_private_msg")).echo);
    expect(await firstRun).toEqual({ status: "done" });

    const sectionOrder = Object.keys(seen.parent[0]!.sections);
    expect(sectionOrder).not.toContain("schedule");
    expect(sectionOrder.indexOf("codemode")).toBeGreaterThan(-1);
    expect(sectionOrder.indexOf("skills")).toBeGreaterThan(sectionOrder.indexOf("codemode"));
    expect(extractTurnContextSection(seen.parent[0]!.user, "schedules")).toBe("");
    expect(extractTurnContextSection(seen.parent[0]!.user, "turn-media")).toBe("");
    expect(extractTurnContextSection(seen.parent[0]!.user, "mind-owner")).toContain("主人长期档案");
    expect(extractTurnContextSection(seen.parent[0]!.user, "mind-memory")).toContain("常驻北京");

    const secondRun = t.submit(input(2, "新一轮话题", 10000001));
    reply(socket, (await action(frames, 1, "send_private_msg")).echo);
    expect(await secondRun).toEqual({ status: "done" });
    expect(extractTurnContextSection(seen.parent[2]!.user, "turn-steps")).toBe("");

    // Owner QQ image turn injects message_id and qq_read(kind="image") hint
    const ownerImageRun = t.submit({ ...input(3, "[image]", 10000001), imageCount: 1, media: [{ kind: "image", ordinal: 1, url: "https://example.test/pic.png" }] });
    reply(socket, (await action(frames, 2, "send_private_msg")).echo);
    expect(await ownerImageRun).toEqual({ status: "done" });
    const ownerMediaHint = extractTurnContextSection(seen.parent[3]!.user, "turn-media");
    expect(ownerMediaHint).toContain("message_id: 3");
    expect(ownerMediaHint).toContain('qq_read(kind="image", message_id="3")');

    // External group image turn allows qq_read(kind="image") by default, and suppresses it when qq_read is disabled in toolPolicy
    const grpImageRun = t.submit({ ...input(4, "[image]", 10000004, 200000001, true), imageCount: 1, media: [{ kind: "image", ordinal: 1, url: "https://example.test/grp.png" }] });
    reply(socket, (await action(frames, 0, "send_group_msg")).echo);
    expect(await grpImageRun).toEqual({ status: "done" });
    const grpMediaHint = extractTurnContextSection(seen.parent[4]!.user, "turn-media");
    expect(grpMediaHint).toContain("message_id: 4");
    expect(grpMediaHint).toContain('qq_read(kind="image", message_id="4")');

    const polSnap = await env.REGISTRY.getByName("main").toolPolicy();
    await env.REGISTRY.getByName("main").putToolPolicy({ ...polSnap.value, external: polSnap.value.external.filter(id => id !== "qq_read") }, polSnap.revision);
    const grpRestrictedRun = t.submit({ ...input(5, "[image]", 10000004, 200000001, true), imageCount: 1, media: [{ kind: "image", ordinal: 1, url: "https://example.test/grp2.png" }] });
    reply(socket, (await action(frames, 0, "send_group_msg")).echo);
    expect(await grpRestrictedRun).toEqual({ status: "done" });
    const grpRestrictedHint = extractTurnContextSection(seen.parent[5]!.user, "turn-media");
    expect(grpRestrictedHint).toContain("message_id: 5");
    expect(grpRestrictedHint).toContain("已关闭图片/附件提取");
    expect(grpRestrictedHint).not.toContain('qq_read(kind="image"');
  });

  it("dispatches ModelAlarm on first line of alarm() and drops legacy admin_projection triggers/tables", async () => {
    const t = thread("owner");
    // Pre-seed legacy admin_projection_* metadata & triggers before ThreadDO initialize() runs
    await runInDurableObject(t, async (_i, s) => {
      s.storage.sql.exec(`
        CREATE TABLE inbound (message_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, text TEXT NOT NULL, received_at INTEGER NOT NULL, status TEXT NOT NULL);
        CREATE TABLE admin_projection_tables (name TEXT PRIMARY KEY);
        CREATE TABLE admin_projection_changes (id INTEGER PRIMARY KEY);
        INSERT INTO admin_projection_tables VALUES ('inbound'), ('custom_legacy');
        CREATE TRIGGER admin_projection_inbound_insert AFTER INSERT ON inbound BEGIN INSERT INTO admin_projection_changes VALUES (NULL); END;
        CREATE TRIGGER admin_projection_custom_legacy_delete AFTER DELETE ON inbound BEGIN INSERT INTO admin_projection_changes VALUES (NULL); END;
      `);
      await s.storage.setAlarm(Date.now() + 60_000);
    });

    const order: string[] = [];
    const dispatchSpy = vi.spyOn(ModelAlarm.prototype, "dispatch").mockImplementation(() => { order.push("dispatch"); return false; });
    const origInit = (ThreadDO.prototype as unknown as { initialize: () => Promise<void> }).initialize;
    vi.spyOn(ThreadDO.prototype as unknown as { initialize(): Promise<void> }, "initialize").mockImplementation(async function (this: ThreadDO) {
      order.push("initialize");
      return origInit.call(this);
    });

    expect(await runDurableObjectAlarm(t)).toBe(true);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe("dispatch");
    expect(order[1]).toBe("initialize");

    const leftovers = await runInDurableObject(t, (_i, s) =>
      s.storage.sql.exec<{ name: string; type: string }>(
        "SELECT name, type FROM sqlite_master WHERE name LIKE 'admin_projection_%'",
      ).toArray(),
    );
    expect(leftovers).toEqual([]);
  });

  it("exposes group events over WebSocket ingestion cleanly", async () => {
    const { socket, frames } = await connect(sockets);
    scriptedModel([{ name: "send_message", args: { text: "收到群消息", final: true } }]);
    socket.send(JSON.stringify(event(10, "大家好", 10000004, 200000001, true)));
    const frame = await action(frames, 0, "send_group_msg");
    expect(frame.params.group_id).toBe("200000001");
    reply(socket, frame.echo);
    await expect.poll(async () => (await threadView("owner").stats()).inbound.done, { timeout: 8_000 }).toBe(1);
  });

  it("ThreadDO.pump() fails queued non-busy revoked rows and settles waiters while keeping when_busy active rows queued", async () => {
    const t = thread("owner");
    const hold = { resolve: () => {} };
    const gatePromise = new Promise<void>(r => { hold.resolve = r; });
    let running: Promise<unknown> | undefined, busyWait: Promise<unknown> | undefined;
    try {
      twoModels([{ text: "首轮阻塞", after: gatePromise }, { text: "后续完成" }], []);
      running = t.submit(input(1, "首轮占用", 10000001));
      await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE platform_message_id='1'"))[0]?.status, { timeout: 5_000 }).toBe("queued");

      busyWait = t.submit(input(2, "busy排队", 10000001));
      await expect.poll(async () => (await rows<{ when_busy: string | null }>("owner", "SELECT when_busy FROM inbound WHERE platform_message_id='2'"))[0]?.when_busy ?? null, { timeout: 5_000 }).not.toBeNull();

      // Inject a revoked when_busy IS NULL queued row and register a waiter in ThreadDO.waiters before pump()
      const revokedOutcome = await runInDurableObject(t, async (inst, state) => {
        state.storage.sql.exec("INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,revoked,when_busy) VALUES('revoked-q','rq','10000001','10000000','被撤回',?,'queued','private','10000001','主','','message','qq',0,1,NULL)", Date.now());
        const host = inst as unknown as {
          waiters: Map<string, (admission: unknown) => void>;
          pump(): Promise<void>;
        };
        const waiter = new Promise<unknown>(resolve => host.waiters.set("revoked-q", resolve));
        await host.pump();
        return await waiter;
      });
      expect(revokedOutcome).toBeUndefined();
      expect(await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id='revoked-q'")).toEqual([{ status: "failed" }]);
      expect(await rows<{ status: string; when_busy: string | null }>("owner", "SELECT status, when_busy FROM inbound WHERE platform_message_id='2'")).toEqual([{ status: "queued", when_busy: "steer" }]);

      hold.resolve();
      expect(await running).toEqual({ status: "done" });
      expect(await busyWait).toEqual({ status: "done" });
    } finally {
      hold.resolve();
      await Promise.allSettled([running, busyWait].filter(Boolean));
    }
  });

  it("keeps active thread_steps across send_message(final:true) while subagents run, emits newlyDone hints only for mid-task transitions, and clears after children finish", async () => {
    const { socket, frames } = await connect(sockets);
    const childHold = gate();
    try {
      const { seen, outputs } = twoModels([
        { tool: "update_steps", args: { steps: [{ title: "收集背景", status: "in_progress" }, { title: "核对配置", status: "pending" }, { title: "整理答复", status: "pending" }] } },
        spawn("后台收集资料"),
        { tool: "send_message", args: { text: "已派出后台任务", final: true } },
        { tool: "send_message", args: { text: "顺便回答", final: true } },
        { tool: "update_steps", args: { steps: [{ title: "收集背景", status: "done" }, { title: "核对配置", status: "in_progress" }, { title: "整理答复", status: "pending" }] } },
        { tool: "send_message", args: { text: "[步骤 1/3 ✓] 收集背景\n已完成资料收集，下一步核对配置。", final: false } },
        { tool: "update_steps", args: { steps: [{ title: "收集背景", status: "done" }, { title: "核对配置", status: "done" }, { title: "整理答复", status: "done" }] } },
        { tool: "send_message", args: { text: "全部完成", final: true } },
        { text: "清理后回合" },
      ], [
        { text: "子任务完成", after: childHold.promise },
      ]);

      const t = thread("owner");
      const r1 = t.submit(input(10, "启动三步任务", 10000001));
      reply(socket, (await action(frames, 0, "send_private_msg")).echo);
      expect(await r1).toEqual({ status: "done" });
      expect(JSON.parse(outputs.parent[0]!)).not.toHaveProperty("hint");

      // Unrelated quick turn with send_message(final:true) must NOT wipe steps while subagent is still running
      const r2 = t.submit(input(11, "顺便问一句", 10000001));
      reply(socket, (await action(frames, 1, "send_private_msg")).echo);
      expect(await r2).toEqual({ status: "done" });
      expect(extractTurnContextSection(seen.parent.at(-1)!.user, "turn-steps")).toContain("收集背景");

      // Release subagent; report turn advances step 1 -> done (emits hint), then finishes all steps -> done (no hint) and clears on final:true
      childHold.open();
      reply(socket, (await action(frames, 2, "send_private_msg")).echo);
      reply(socket, (await action(frames, 3, "send_private_msg")).echo);
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(1), { timeout: 8_000 });

      const midUpdate = JSON.parse(outputs.parent.find(o => o.includes("newlyDone"))!);
      expect(midUpdate.newlyDone).toEqual(["收集背景"]);
      expect(midUpdate.hint).toContain("[步骤 已完成/总数 ✓]");

      const finalUpdate = JSON.parse(outputs.parent.filter(o => o.includes('"total":3')).at(-1)!);
      expect(finalUpdate.open).toBe(0);
      expect(finalUpdate.hint).toBeUndefined();

      expect(await t.submit(input(12, "确认已清空", 10000001))).toEqual({ status: "done" });
      expect(extractTurnContextSection(seen.parent.at(-1)!.user, "turn-steps")).toBe("");
    } finally {
      childHold.open();
    }
  });

  it("guards thread_steps against parallel tool races, queued subagent reports, non-step event turns, and web hint emission", async () => {
    const { socket, frames } = await connect(sockets);
    const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    const seenUsers: string[] = [];
    const stepOutputs: Record<string, unknown>[] = [];
    const captured = new Set<string>();
    const sub2Gate = gate();
    const r2BeforeSendGate = gate();
    let r2Entered = false;
    let phase = 0;
    const respond: FauxResponseFactory = async transcript => {
      faux.setResponses([respond]);
      for (const m of transcript.messages) if (m.role === "toolResult" && !captured.has(m.toolCallId)) {
        captured.add(m.toolCallId);
        const text = m.content.filter(b => b.type === "text").map(b => b.text).join("");
        if (text.includes('"completed"')) stepOutputs.push(JSON.parse(text));
      }
      const user = transcript.messages.findLast(m => m.role === "user");
      const userText = typeof user?.content === "string" ? user.content : user?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "";
      seenUsers.push(userText);
      const lastRole = transcript.messages.findLast(m => m.role !== "system")?.role;
      if (lastRole !== "user" && lastRole !== "toolResult") return fauxAssistantMessage("done");
      if (transcript.messages.some(m => m.role === "system" && m.sections?.subagent)) {
        if (userText.includes("第二个子任务")) await sub2Gate.promise;
        return fauxAssistantMessage("子任务处理完");
      }
      if (userText.includes("[子 agent 完成]")) return fauxAssistantMessage("收到子任务");

      if (phase === 0 && userText.includes("同轮并行")) {
        phase = 1;
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "第一步", status: "in_progress" }, { title: "第二步", status: "pending" }] }),
          fauxToolCall("subagent", { action: "spawn", task: "第一个子任务", summary: "检查状态" }),
          fauxToolCall("send_message", { text: "已同步派出", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (lastRole === "toolResult") return fauxAssistantMessage("done");
      if (phase === 1 && userText.includes("外部事件")) {
        phase = 2;
        return fauxAssistantMessage(fauxToolCall("send_message", { text: "事件已处理", final: true }), { stopReason: "toolUse" });
      }
      if (phase === 2 && userText.includes("再派一个子任务")) {
        phase = 3;
        return fauxAssistantMessage([
          fauxToolCall("subagent", { action: "spawn", task: "第二个子任务", summary: "准备入队窗口" }),
          fauxToolCall("send_message", { text: "已派出第二个", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (phase === 3 && userText.includes("插话但有排队汇报")) {
        phase = 4;
        r2Entered = true;
        await r2BeforeSendGate.promise;
        return fauxAssistantMessage(fauxToolCall("send_message", { text: "插话已回复", final: true }), { stopReason: "toolUse" });
      }
      if (phase === 4 && userText.includes("网页推进")) {
        phase = 5;
        return fauxAssistantMessage(fauxToolCall("update_steps", { steps: [{ title: "第一步", status: "done" }, { title: "第二步", status: "in_progress" }] }), { stopReason: "toolUse" });
      }
      if (phase === 5 && userText.includes("收尾")) {
        phase = 6;
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "第一步", status: "done" }, { title: "第二步", status: "done" }] }),
          fauxToolCall("send_message", { text: "全部完成", final: true }),
        ], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("ok");
    };
    faux.setResponses([respond]);
    vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
      const registry = createModels({ credentials });
      registry.setProvider(faux.provider);
      return registry;
    });

    const t = thread("owner");
    try {
      // 1) Parallel update_steps + subagent(spawn) + send_message(final:true) in one round keeps thread_steps
      const r1 = t.submit(input(20, "同轮并行启动", 10000001));
      reply(socket, (await action(frames, 0, "send_private_msg")).echo);
      expect(await r1).toEqual({ status: "done" });
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(1), { timeout: 8_000 });

      // 2) Non-step event turn send_message(final:true) must NOT wipe active thread_steps
      const evtRun = t.submit({ ...input(21, "外部事件告警", 10000001), kind: "event" });
      reply(socket, (await action(frames, 1, "send_private_msg")).echo);
      expect(await evtRun).toEqual({ status: "done" });

      // 3) Queued subagent report window: child finishes (no running subagents) and report sits queued in inbound while r2 calls send_message(final:true)
      const rSpawn2 = t.submit(input(22, "再派一个子任务", 10000001));
      reply(socket, (await action(frames, 2, "send_private_msg")).echo);
      expect(await rSpawn2).toEqual({ status: "done" });

      const r2 = t.submit(input(23, "插话但有排队汇报", 10000001));
      await vi.waitFor(() => expect(r2Entered).toBe(true), { timeout: 8_000 });
      sub2Gate.open();
      await vi.waitFor(async () => {
        const running = await rows("owner", "SELECT 1 FROM subagents WHERE status='running'");
        const queuedReports = await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='queued'");
        expect(running).toHaveLength(0);
        expect(queuedReports).toHaveLength(1);
      }, { timeout: 8_000 });
      r2BeforeSendGate.open();
      reply(socket, (await action(frames, 3, "send_private_msg")).echo);
      expect(await r2).toEqual({ status: "done" });
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(2), { timeout: 8_000 });

      // 4) Web turn advancing steps preserves <turn-steps> from prior rounds and omits QQ hint
      const webRes = await t.submitWeb("owner", crypto.randomUUID(), "网页推进第二步");
      expect(webRes).toMatchObject({ status: "queued" });
      await vi.waitFor(() => expect(stepOutputs).toHaveLength(2), { timeout: 8_000 });
      expect(seenUsers.some(u => extractTurnContextSection(u, "turn-steps").includes("第一步"))).toBe(true);
      expect(stepOutputs.at(-1)).toMatchObject({ newlyDone: ["第一步"] });
      expect(stepOutputs.at(-1)).not.toHaveProperty("hint");

      // 5) Final clean turn finishes steps and clears when no pending subagent exists
      const r3 = t.submit(input(24, "收尾结束", 10000001));
      reply(socket, (await action(frames, 4, "send_private_msg")).echo);
      expect(await r3).toEqual({ status: "done" });
      expect(await t.submit(input(25, "检查已清空", 10000001))).toEqual({ status: "done" });
      expect(extractTurnContextSection(seenUsers.at(-1)!, "turn-steps")).toBe("");
    } finally {
      sub2Gate.open();
      r2BeforeSendGate.open();
    }
  });

  it("clears thread_steps on the final kind='subagent' send_message(final:true) without update_steps while preserving when another report is queued", async () => {
    const { socket, frames } = await connect(sockets);
    const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    const seenUsers: string[] = [];
    const subAGate = gate();
    const subBGate = gate();
    const reportABeforeSendGate = gate();
    let reportAEntered = false;
    let reportCount = 0;
    let reportBUserText = "";
    let spawned = false;

    const respond: FauxResponseFactory = async transcript => {
      faux.setResponses([respond]);
      const user = transcript.messages.findLast(m => m.role === "user");
      const userText = typeof user?.content === "string" ? user.content : user?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "";
      const isSubagent = transcript.messages.some(m => m.role === "system" && m.sections?.subagent);
      if (!isSubagent) seenUsers.push(userText);

      const lastRole = transcript.messages.findLast(m => m.role !== "system")?.role;
      if (lastRole !== "user" && lastRole !== "toolResult") return fauxAssistantMessage("done");
      if (isSubagent) {
        if (userText.includes("子任务甲")) await subAGate.promise;
        else if (userText.includes("子任务乙")) await subBGate.promise;
        return fauxAssistantMessage("子任务结果");
      }
      if (lastRole === "toolResult") return fauxAssistantMessage("done");

      if (!spawned && userText.includes("双子任务")) {
        spawned = true;
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "核查甲", status: "in_progress" }, { title: "核查乙", status: "pending" }] }),
          fauxToolCall("subagent", { action: "spawn", task: "子任务甲", summary: "甲检查" }),
          fauxToolCall("subagent", { action: "spawn", task: "子任务乙", summary: "乙检查" }),
          fauxToolCall("send_message", { text: "已启动两个子任务", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (userText.includes("[子 agent 完成]")) {
        if (reportCount === 0) {
          reportCount = 1;
          reportAEntered = true;
          await reportABeforeSendGate.promise;
          return fauxAssistantMessage(fauxToolCall("send_message", { text: "第一个子任务汇报", final: true }), { stopReason: "toolUse" });
        }
        reportCount = 2;
        reportBUserText = userText;
        return fauxAssistantMessage(fauxToolCall("send_message", { text: "最后一个子任务汇报", final: true }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("ok");
    };
    faux.setResponses([respond]);
    vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
      const registry = createModels({ credentials });
      registry.setProvider(faux.provider);
      return registry;
    });

    const t = thread("owner");
    try {
      const r1 = t.submit(input(30, "启动双子任务", 10000001));
      reply(socket, (await action(frames, 0, "send_private_msg")).echo);
      expect(await r1).toEqual({ status: "done" });

      // Finish child A first so report A enters, then finish child B while report A is paused before send_message(final:true)
      subAGate.open();
      await vi.waitFor(() => expect(reportAEntered).toBe(true), { timeout: 8_000 });
      subBGate.open();
      await vi.waitFor(async () => {
        const running = await rows("owner", "SELECT 1 FROM subagents WHERE status='running'");
        const queuedReports = await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='queued'");
        expect(running).toHaveLength(0);
        expect(queuedReports).toHaveLength(2);
      }, { timeout: 8_000 });

      // Report A finishes via send_message(final:true) without update_steps: must keep steps because report B is still queued
      reportABeforeSendGate.open();
      reply(socket, (await action(frames, 1, "send_private_msg")).echo);
      // Report B is now the sole queued kind='subagent' row and calls send_message(final:true) without update_steps: must clear steps
      reply(socket, (await action(frames, 2, "send_private_msg")).echo);
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(2), { timeout: 8_000 });

      expect(extractTurnContextSection(reportBUserText, "turn-steps")).toContain("核查甲");

      expect(await t.submit(input(31, "确认最终子任务汇报已清空", 10000001))).toEqual({ status: "done" });
      expect(extractTurnContextSection(seenUsers.at(-1)!, "turn-steps")).toBe("");
      await vi.waitFor(async () => {
        const page = await env.REQUESTS.getByName("main").list({ since: 0, until: Date.now() + 60_000, limit: 50 });
        const convReqs = page.requests.filter(r => r.thread === "owner" && r.actor === "thread" && r.purpose === "conversation");
        expect(convReqs.length).toBeGreaterThanOrEqual(3);
        expect(convReqs.every(r => typeof r.binding?.turnId === "string" && r.binding.turnId.startsWith("turn:"))).toBe(true);
      }, { timeout: 5_000 });
    } finally {
      subAGate.open();
      subBGate.open();
      reportABeforeSendGate.open();
    }
  });

  it("requires explicit final on send_message and injects dynamic capability rules on external turns", async () => {
    const { socket, frames } = await connect(sockets);
    const { seen, outputs } = twoModels([
      // External turn: omitting final is rejected by schema; final:false continues; final:true terminates cleanly
      { tool: "send_message", args: { text: "漏掉final" } },
      { tool: "send_message", args: { text: "先同步一句", final: false } },
      { tool: "send_message", args: { text: "隔离模式回复完成", final: true } },
    ], []);

    const t = thread("owner");
    const run = t.submit(input(40, "你能帮我做什么？", 10000004));
    reply(socket, (await action(frames, 0, "send_private_msg")).echo);
    reply(socket, (await action(frames, 1, "send_private_msg")).echo);
    expect(await run).toEqual({ status: "done" });

    expect(seen.parent).toHaveLength(3);
    expect(outputs.parent[0]).toMatch(/final|required/i);
    expect(JSON.parse(outputs.parent[1]!)).toMatchObject({ status: "sent" });
    const identity = extractTurnContextSection(seen.parent[0]!.user, "turn-identity");
    expect(identity).toContain("send_message(final:true)");
    expect(identity).toContain("ext:<scope>");
    expect(identity).toContain("严禁访问主人私有工作区");
    expect(PI_SAFETY_RULE).toContain("外部通道受限模式");
  });

  it("allows qq_read(kind='image'|'attachment') on group chats in owner thread and isolates assets/files to ext:<scope>", async () => {
    const { socket, frames } = await connect(sockets);
    for (const name of ["owner", `ext:${TEST_GROUP}`]) {
      await runInDurableObject(env.SANDBOX.getByName(name), instance => {
        const host = sandboxRuntimeFixture();
        Object.assign((instance as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, {
          runtime: host.client, runtimeReady: host.ready, resetRuntime: host.reset,
        });
      });
    }
    const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    vi.spyOn(BridgeDO.prototype, "getImage").mockResolvedValue({ bytes: pngBytes, name: "grp-pic.png" });
    vi.spyOn(BridgeDO.prototype, "getFileAttachment").mockResolvedValue({ bytes: new TextEncoder().encode("GROUP_ATTACH_BODY"), name: "grp.txt" });

    const { outputs } = twoModels([
      { tool: "qq_read", args: { kind: "image", message_id: "45", ordinal: 1 } },
      { tool: "qq_read", args: { kind: "attachment", message_id: "45", ordinal: 2, path: "/scratch/grp-attach.txt" } },
      { tool: "send_message", args: { text: "已读取群图片和附件", final: true } },
    ], []);

    const t = thread("owner");
    const run = t.submit({
      ...input(45, "[image][file]", 10000004, 200000001, true),
      media: [
        { kind: "image", ordinal: 1, file: "grp-pic.png" },
        { kind: "file", ordinal: 2, fileId: "file-grp-2", name: "grp.txt", size: 17 },
      ],
    });
    reply(socket, (await action(frames, 0, "send_group_msg")).echo);
    expect(await run).toEqual({ status: "done" });

    const imgResult = JSON.parse(outputs.parent[0]!) as { id?: string; scope?: string };
    expect(imgResult.id).toMatch(/^[a-f0-9]{64}$/);
    expect(imgResult.scope).toBe(`ext:${TEST_GROUP}`);
    const extRepo = new MediaRepository({ bucket: env.ASSETS, scope: `ext:${TEST_GROUP}` });
    const ownerRepo = new MediaRepository({ bucket: env.ASSETS, scope: "owner" });
    expect((await extRepo.get(imgResult.id!)).bytes).toEqual(pngBytes);
    await expect(ownerRepo.get(imgResult.id!).catch(() => null)).resolves.toBeNull();

    const attachResult = JSON.parse(outputs.parent[1]!) as { path: string };
    expect(attachResult.path).toBe("/scratch/grp-attach.txt");
    const extBytes = (await env.SANDBOX.getByName(`ext:${TEST_GROUP}`).readBlob("/scratch/grp-attach.txt")).bytes;
    expect(new TextDecoder().decode(extBytes)).toBe("GROUP_ATTACH_BODY");
    const ownerCheck = await env.SANDBOX.getByName("owner").run({ operationId: "grp-no-leak", operation: { kind: "read", path: "/scratch/grp-attach.txt" } });
    expect(JSON.stringify(ownerCheck)).not.toContain("GROUP_ATTACH_BODY");
  });

  it("drains all queued steer bursts into the active turn (steeringMode=all) and excludes current turn messages from qq_read query", async () => {
    const { socket, frames } = await connect(sockets);
    const hold = gate();
    const { seen, outputs } = twoModels([
      { tool: "send_message", args: { text: "历史已记录", final: true } },
      { tool: "qq_read", args: { kind: "context", query: "完全不存在的火星词 92300" }, after: hold.promise },
      { tool: "send_message", args: { text: "四连发合并终回", final: true } },
    ], []);

    const t = thread("owner");
    const histRun = t.submit(input(50, "历史异常记录 92300.00 办公", 10000001));
    reply(socket, (await action(frames, 0, "send_private_msg")).echo);
    expect(await histRun).toEqual({ status: "done" });

    try {
      const r1 = t.submit(input(51, "请检索 完全不存在的火星词 92300", 10000001));
      await vi.waitFor(async () => expect(seen.parent.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });

      const r2 = t.submit(input(52, "停，追加条件A", 10000001));
      const r3 = t.submit(input(53, "再加条件B", 10000001));
      const r4 = t.submit(input(54, "合并成唯一一条最终回复", 10000001));
      await vi.waitFor(async () => {
        const steered = await rows("owner", "SELECT 1 FROM inbound WHERE platform_message_id IN ('52','53','54') AND when_busy='steer'");
        expect(steered).toHaveLength(3);
      }, { timeout: 5_000 });

      hold.open();
      reply(socket, (await action(frames, 1, "send_private_msg")).echo);
      expect(await Promise.all([r1, r2, r3, r4])).toEqual([
        { status: "done" }, { status: "done" }, { status: "done" }, { status: "done" },
      ]);

      expect(outputs.parent[1]).toContain("历史异常记录 92300.00 办公");
      expect(outputs.parent[1]).not.toContain("请检索 完全不存在的火星词");
      expect(frames.filter(f => (f as { action?: string }).action === "send_private_msg")).toHaveLength(2);
      const burstRows = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE platform_message_id IN ('51','52','53','54')");
      expect(burstRows).toHaveLength(4);
      expect(new Set(burstRows.map(r => r.turn_id)).size).toBe(1);
    } finally {
      hold.open();
    }
  });
});
