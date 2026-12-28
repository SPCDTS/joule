import { abortAllDurableObjects, env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, type CompactionStatus } from "@earendil-works/pi-durable";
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
import { MESSAGE_SCHEMA, markMessageRecalled, recall, recentGroupAmbientContext, recordMessage, withReplyContext } from "../src/context";
import { BridgeDO } from "../src/bridge";
import { EventsDO } from "../src/events/do";
import { MediaRepository } from "../src/media/repository";
import { ModelAlarm } from "../src/models";
import { PI_SAFETY_RULE } from "../src/prompt";
import { SandboxDO } from "../src/sandbox/do";
import { defaultSandboxLifecyclePolicy } from "../src/sandbox/lifecycle";
import { ThreadDO } from "../src/thread";
import { AGENT_WAKE, RUNTIME_WAKE } from "../src/thread/model";
import type { Runtime } from "../src/thread/runtime";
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

      await recordMessage(db, input(5, "这条群消息马上撤回", 10000004, 200000001));
      await markMessageRecalled(db, TEST_GROUP, "5");
      await recordMessage(db, { ...input(6, "[@你] 怎么看", 10000003, 200000001, true), replyToId: "3" });
      expect(await recentGroupAmbientContext(db, {
        groupId: "200000001",
        currentInboundKey: "k6",
        currentPlatformMessageId: "6",
        receivedAt: 1700000006,
        sessionGeneration: 1,
      })).toBeUndefined();

      await recordMessage(db, input(7, "补充说明：需要支持批量写入", 10000004, 200000001));
      await recordMessage(db, input(8, "[@你] 现在给个方案", 10000003, 200000001, true));
      const grpAmbient = await recentGroupAmbientContext(db, {
        groupId: "200000001",
        currentInboundKey: "k8",
        currentPlatformMessageId: "8",
        receivedAt: 1700000008,
        sessionGeneration: 1,
      });
      expect(grpAmbient).toContain("群聊秘密讨论");
      expect(grpAmbient).toContain("需要支持批量写入");
      expect(grpAmbient).not.toContain("这条群消息马上撤回");
      expect(grpAmbient).not.toContain("部署 Cloudflare Workers");
    });
  });
});

describe("thread lifecycle, read-only views, stop, reset & legacy cleanup", () => {
  it("handles QQ + web turns, reads SQLite views without opening Harness, and keeps stop non-destructive", async () => {
    const { socket, frames } = await connect(sockets);
    const seen = scriptedModel([
      { name: "sendIM", args: { text: "QQ 回复完成", final: true } },
      { name: "sendIM", args: { text: "网页回复完成", final: true } },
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

    const preResetSec = Math.floor(Date.now() / 1000);
    await runInDurableObject(t, (_i, s) => {
      s.storage.sql.exec("INSERT INTO messages (scope, message_id, time, user_id, nickname, is_self, text) VALUES ('private:10000001', 'unlinked-pre-reset', ?, '10000000', 'Joule', 1, '同秒归档前无关联')", preResetSec);
    });

    const cancelSpy = vi.spyOn(BridgeDO.prototype, "cancelQueued").mockResolvedValue({ cancelled: 0 });
    const resetRes = await t.resetSession("owner", "req-1", "阶段归档");
    expect(resetRes).toEqual({ status: "reset", generation: 1 });
    expect(cancelSpy).toHaveBeenCalledWith({ thread: "owner", generation: 0 });

    const archivedView = await t.chatView("owner");
    expect(archivedView.messages).toEqual([]);
    expect(archivedView.lastReset).toMatchObject({ label: "阶段归档", generation: 1, at: expect.any(Number) });

    await runInDurableObject(t, (_i, s) => {
      s.storage.sql.exec("INSERT INTO messages (scope, message_id, time, user_id, nickname, is_self, text) VALUES ('private:10000001', 'unlinked-post-reset', ?, '10000000', 'Joule', 1, '同秒归档后回显')", Math.floor(archivedView.lastReset!.at / 1000));
    });
    const sameSecView = await t.chatView("owner");
    expect(sameSecView.messages.some(m => m.text === "同秒归档后回显")).toBe(true);
    expect(sameSecView.messages.some(m => m.text === "同秒归档前无关联")).toBe(false);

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
    const postResetView = await t.chatView("owner");
    expect(postResetView.lastReset).toMatchObject({ label: "管理台归档", generation: 2 });
    expect(postResetView.messages.some(m => m.text.includes("新会话消息"))).toBe(true);
    expect(postResetView.messages.some(m => m.text.includes("归档前内容"))).toBe(false);

    // replyGuard injects continuation prompt when model outputs bare text without send_message
    const sSnap = await (await admin("GET", "/admin/settings")).json<{ value: Record<string, unknown>; revision: string }>();
    await worker.fetch(new Request("https://test/admin/settings", {
      method: "PUT", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: sSnap.revision, value: { ...sSnap.value, replyGuard: true } }),
    }), { ...env, ADMIN_TOKEN: TOKEN });
    await evictDurableObject(t);
    const guardSeen = twoModels([{ text: "裸输出未发送" }, { tool: "sendIM", args: { text: "补充正式发送", final: true } }], []);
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
    await env.MIND.getByName("main").remember({ domain: "owner", visibility: "owner_private", text: "常驻北京", trust: "owner_direct", sourceThread: "owner", author: "dashboard" });
    await env.REGISTRY.getByName("main").skillPublish({ name: "demo-skill", description: "示例技能", body: "---\nname: demo-skill\ndescription: 示例技能\n---\n步骤" }, "absent");

    const { seen } = twoModels([
      { tool: "update_steps", args: { steps: [{ title: "整理进度", status: "in_progress" }, { title: "汇报结果", status: "pending" }] } },
      { tool: "sendIM", args: { text: "已完成并发送", final: true } },
      { tool: "sendIM", args: { text: "第二轮回复", final: true } },
      { tool: "sendIM", args: { text: "已看到图片", final: true } },
      { tool: "sendIM", args: { text: "收到消息", final: true } },
      { tool: "sendIM", args: { text: "紧接追问回复", final: true } },
      { tool: "sendIM", args: { text: "增量补充回复", final: true } },
      { tool: "sendIM", args: { text: "受限回复", final: true } },
    ], []);

    const t = thread("owner");
    const firstRun = t.submit(input(1, "执行多步任务", 10000001));
    reply(socket, (await action(frames, 0, "send_private_msg")).echo);
    expect(await firstRun).toEqual({ status: "done" });

    const sectionOrder = Object.keys(seen.parent[0]!.sections);
    expect(sectionOrder).not.toContain("schedule");
    expect(sectionOrder.indexOf("codemode")).toBeGreaterThan(-1);
    expect(sectionOrder.indexOf("mind-owner")).toBeGreaterThan(sectionOrder.indexOf("codemode"));
    expect(sectionOrder.indexOf("skills")).toBeGreaterThan(sectionOrder.indexOf("codemode"));
    expect(seen.parent[0]!.sections["mind-owner"]).toContain("主人长期档案");
    expect(seen.parent[0]!.sections["mind-owner"]).toContain("常驻北京");
    expect(extractTurnContextSection(seen.parent[0]!.user, "schedules")).toBe("");
    expect(extractTurnContextSection(seen.parent[0]!.user, "turn-media")).toBe("");
    expect(extractTurnContextSection(seen.parent[0]!.user, "mind-owner")).toBe("");
    expect(extractTurnContextSection(seen.parent[0]!.user, "mind-memory")).toBe("");

    const secondRun = t.submit(input(2, "新一轮话题", 10000001));
    reply(socket, (await action(frames, 1, "send_private_msg")).echo);
    expect(await secondRun).toEqual({ status: "done" });
    expect(extractTurnContextSection(seen.parent[2]!.user, "turn-steps")).toBe("");

    // Owner QQ image turn injects message_id and qq_read(kind="image") hint
    const ownerImageRun = t.submit({ ...input(3, "[image]", 10000001), imageCount: 1, media: [{ kind: "image", ordinal: 1, url: "https://example.test/pic.png" }] });
    reply(socket, (await action(frames, 2, "send_private_msg")).echo);
    expect(await ownerImageRun).toEqual({ status: "done" });
    const ownerMediaHint = extractTurnContextSection(seen.parent[3]!.user, "turn-media");
    expect(ownerMediaHint).toContain("messageId: 3");
    expect(ownerMediaHint).toContain('readIM(action="media", messageId="3", kind="image")');

    await t.ingest(input(31, "群友甲：我们在测 Cloudflare D1 事务", 10000003, 200000001));
    await t.ingest(input(32, "群友乙：这条已撤回不该被看到", 10000005, 200000001));
    await t.markRecalled("group:200000001", "32");
    const grpImageRun = t.submit({ ...input(33, "[image]", 10000004, 200000001, true), imageCount: 1, media: [{ kind: "image", ordinal: 1, url: "https://example.test/grp.png" }] });
    reply(socket, (await action(frames, 0, "send_group_msg")).echo);
    expect(await grpImageRun).toEqual({ status: "done" });
    const grpMediaHint = extractTurnContextSection(seen.parent[4]!.user, "turn-media");
    expect(grpMediaHint).toContain("messageId: 33");
    expect(grpMediaHint).toContain('readIM(action="media", messageId="33", kind="image")');
    const grpAmbientFirst = extractTurnContextSection(seen.parent[4]!.user, "group-context");
    expect(grpAmbientFirst).toContain("我们在测 Cloudflare D1 事务");
    expect(grpAmbientFirst).not.toContain("这条已撤回不该被看到");

    const grpFollowUpNoBystander = t.submit(input(34, "[@你] 那怎么规避锁冲突", 10000004, 200000001, true));
    reply(socket, (await action(frames, 1, "send_group_msg")).echo);
    expect(await grpFollowUpNoBystander).toEqual({ status: "done" });
    expect(extractTurnContextSection(seen.parent[5]!.user, "group-context")).toBe("");

    await t.ingest(input(35, "群友丙：刚才试了 batch API 可以跑通", 10000003, 200000001));
    const grpIncrementalRun = t.submit(input(36, "[@你] 那错误处理呢", 10000004, 200000001, true));
    reply(socket, (await action(frames, 2, "send_group_msg")).echo);
    expect(await grpIncrementalRun).toEqual({ status: "done" });
    const grpAmbientDelta = extractTurnContextSection(seen.parent[6]!.user, "group-context");
    expect(grpAmbientDelta).toContain("刚才试了 batch API 可以跑通");
    expect(grpAmbientDelta).not.toContain("我们在测 Cloudflare D1 事务");

    await t.ingest(input(37, "群友丁：刚才关了 readIM 后这句旁白不应注入", 10000003, 200000001));
    const polSnap = await env.REGISTRY.getByName("main").toolPolicy();
    await env.REGISTRY.getByName("main").putToolPolicy({ ...polSnap.value, external: polSnap.value.external.filter(id => id !== "readIM") }, polSnap.revision);
    const grpRestrictedRun = t.submit({ ...input(38, "[image]", 10000004, 200000001, true), imageCount: 1, media: [{ kind: "image", ordinal: 1, url: "https://example.test/grp2.png" }] });
    reply(socket, (await action(frames, 3, "send_group_msg")).echo);
    expect(await grpRestrictedRun).toEqual({ status: "done" });
    const grpRestrictedHint = extractTurnContextSection(seen.parent[7]!.user, "turn-media");
    expect(grpRestrictedHint).toContain("messageId: 38");
    expect(grpRestrictedHint).toContain("已关闭图片/附件提取");
    expect(grpRestrictedHint).not.toContain('readIM(action="media"');
    expect(extractTurnContextSection(seen.parent[7]!.user, "group-context")).toBe("");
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
    scriptedModel([{ name: "sendIM", args: { text: "收到群消息", final: true } }]);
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
        { tool: "sendIM", args: { text: "已派出后台任务", final: true } },
        { tool: "sendIM", args: { text: "顺便回答", final: true } },
        { tool: "update_steps", args: { steps: [{ title: "收集背景", status: "done" }, { title: "核对配置", status: "in_progress" }, { title: "整理答复", status: "pending" }] } },
        { tool: "sendIM", args: { text: "[步骤 1/3 ✓] 收集背景\n已完成资料收集，下一步核对配置。", final: false } },
        { tool: "update_steps", args: { steps: [{ title: "收集背景", status: "done" }, { title: "核对配置", status: "done" }, { title: "整理答复", status: "done" }] } },
        { tool: "sendIM", args: { text: "全部完成", final: true } },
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
          fauxToolCall("sendIM", { text: "已同步派出", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (lastRole === "toolResult") return fauxAssistantMessage("done");
      if (phase === 1 && userText.includes("外部事件")) {
        phase = 2;
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "事件已处理", final: true }), { stopReason: "toolUse" });
      }
      if (phase === 2 && userText.includes("再派一个子任务")) {
        phase = 3;
        return fauxAssistantMessage([
          fauxToolCall("subagent", { action: "spawn", task: "第二个子任务", summary: "准备入队窗口" }),
          fauxToolCall("sendIM", { text: "已派出第二个", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (phase === 3 && userText.includes("插话但有排队汇报")) {
        phase = 4;
        r2Entered = true;
        await r2BeforeSendGate.promise;
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "插话已回复", final: true }), { stopReason: "toolUse" });
      }
      if (phase === 4 && userText.includes("网页推进")) {
        phase = 5;
        return fauxAssistantMessage(fauxToolCall("update_steps", { steps: [{ title: "第一步", status: "done" }, { title: "第二步", status: "in_progress" }] }), { stopReason: "toolUse" });
      }
      if (phase === 5 && userText.includes("收尾")) {
        phase = 6;
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "第一步", status: "done" }, { title: "第二步", status: "done" }] }),
          fauxToolCall("sendIM", { text: "全部完成", final: true }),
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
          fauxToolCall("sendIM", { text: "已启动两个子任务", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (userText.includes("[子 agent 完成]")) {
        if (reportCount === 0) {
          reportCount = 1;
          reportAEntered = true;
          await reportABeforeSendGate.promise;
          return fauxAssistantMessage(fauxToolCall("sendIM", { text: "第一个子任务汇报", final: true }), { stopReason: "toolUse" });
        }
        reportCount = 2;
        reportBUserText = userText;
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "最后一个子任务汇报", final: true }), { stopReason: "toolUse" });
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

      // Inject short coalesce window so report A wakes deterministically ahead of child B without waiting 2.5s
      await runInDurableObject(t, instance => {
        (instance as unknown as { subagentCoalesceMs: number }).subagentCoalesceMs = 80;
      });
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
      { tool: "sendIM", args: { text: "漏掉final" } },
      { tool: "sendIM", args: { text: "先同步一句", final: false } },
      { tool: "sendIM", args: { text: "隔离模式回复完成", final: true } },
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
    expect(identity).toContain("sendIM(final:true)");
    expect(identity).toContain("ext:<scope>");
    expect(identity).toContain("严禁访问主人私有工作区");
    expect(PI_SAFETY_RULE).toContain("外部通道受限模式");
  });

  it("allows readIM(action='media') on group chats in owner thread and isolates R2/files to ext:<scope>", async () => {
    const { socket, frames } = await connect(sockets);
    for (const name of ["owner", `ext:${TEST_GROUP}`]) {
      await runInDurableObject(env.SANDBOX.getByName(name), instance => {
        const host = sandboxRuntimeFixture();
        Object.assign((instance as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, {
          runtime: host.client,
          runtimeReady: host.ready,
          resetRuntime: host.reset,
          layerfsConfig: async () => ({ storeKey: "0".repeat(32), endpoint: "https://test", token: "tok", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000 }),
        });
      });
    }
    const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    vi.spyOn(BridgeDO.prototype, "getImage").mockResolvedValue({ bytes: pngBytes, name: "grp-pic.png" });
    vi.spyOn(BridgeDO.prototype, "getFileAttachment").mockResolvedValue({ bytes: new TextEncoder().encode("GROUP_ATTACH_BODY"), name: "grp.txt" });

    const { outputs } = twoModels([
      { tool: "readIM", args: { action: "media", messageId: "45", kind: "image", ordinal: 1 } },
      { tool: "readIM", args: { action: "media", messageId: "45", ordinal: 2, saveTo: "/workspace/grp-attach.txt" } },
      { tool: "sendIM", args: { text: "已读取群图片和附件", final: true } },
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

    const imgResult = JSON.parse(outputs.parent[0]!) as { path?: string; kind?: string };
    expect(imgResult.path).toMatch(/^r2:\/\/\.tmp\/\d{13}\/attachments\//);
    expect(imgResult.kind).toBe("image");
    expect(await env.SANDBOX.getByName(`ext:${TEST_GROUP}`).readObject(imgResult.path!)).toEqual(pngBytes);
    await expect(env.SANDBOX.getByName("owner").readObject(imgResult.path!).catch(() => null)).resolves.toBeNull();

    const attachResult = JSON.parse(outputs.parent[1]!) as { path: string; savedTo: string };
    expect(attachResult.path).toMatch(/^r2:\/\/\.tmp\/\d{13}\/attachments\//);
    expect(attachResult.savedTo).toBe("/workspace/grp-attach.txt");
    const extBytes = (await env.SANDBOX.getByName(`ext:${TEST_GROUP}`).readBlob("/workspace/grp-attach.txt")).bytes;
    expect(new TextDecoder().decode(extBytes)).toBe("GROUP_ATTACH_BODY");
    const ownerCheck = await env.SANDBOX.getByName("owner").run({ operationId: "grp-no-leak", operation: { kind: "read", path: "/workspace/grp-attach.txt" } });
    expect(JSON.stringify(ownerCheck)).not.toContain("GROUP_ATTACH_BODY");
  });

  it("drains all queued steer bursts into the active turn (steeringMode=all) and excludes current turn messages from readIM history query", async () => {
    const { socket, frames } = await connect(sockets);
    const hold = gate();
    const { seen, outputs } = twoModels([
      { tool: "sendIM", args: { text: "历史已记录", final: true } },
      { tool: "readIM", args: { action: "history", query: "完全不存在的火星词 92300" }, after: hold.promise },
      { tool: "sendIM", args: { text: "四连发合并终回", final: true } },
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

  it("allows owner QQ steer past queued external event and other-chat barrier while preserving their turn isolation", async () => {
    const { socket, frames } = await connect(sockets);
    const hold = gate();
    const { seen } = twoModels([
      { tool: "sendIM", args: { text: "准备执行", final: false }, after: hold.promise },
      { tool: "sendIM", args: { text: "已收到插话并完成", final: true } },
      { text: "静默跳过事件" },
      { tool: "sendIM", args: { text: "回复其他会话", final: true } },
    ], []);

    const t = thread("owner");
    let r1: Promise<unknown> | undefined;
    let rOther: Promise<unknown> | undefined;
    let rSteer: Promise<unknown> | undefined;
    try {
      r1 = t.submit(input(501, "开始长任务", 10000001));
      await vi.waitFor(async () => expect(seen.parent.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });

      expect(await t.deliverEvent({
        ...input(502, "[外部事件] gmail · 新邮件提醒", 10000001),
        kind: "event",
        messageId: "evt_gmail_steer_test_1",
      })).toBe("accepted");
      rOther = t.submit(input(503, "其他会话消息", 10000003));
      await vi.waitFor(async () => {
        const queued = await rows<{ message_id: string; status: string; when_busy: string | null }>(
          "owner",
          "SELECT message_id, status, when_busy FROM inbound WHERE message_id='evt_gmail_steer_test_1' OR platform_message_id='503'",
        );
        expect(queued).toHaveLength(2);
        expect(queued.every(r => r.status === "queued" && r.when_busy === null)).toBe(true);
      }, { timeout: 5_000 });

      rSteer = t.submit(input(504, "你看看你，插话能进来吗", 10000001));
      await vi.waitFor(async () => {
        const steered = await rows<{ when_busy: string | null }>("owner", "SELECT when_busy FROM inbound WHERE platform_message_id='504'");
        expect(steered[0]?.when_busy).toBe("steer");
      }, { timeout: 5_000 });
      const stillBlocked = await rows<{ status: string; when_busy: string | null }>(
        "owner",
        "SELECT status, when_busy FROM inbound WHERE message_id='evt_gmail_steer_test_1' OR platform_message_id='503'",
      );
      expect(stillBlocked).toEqual([
        { status: "queued", when_busy: null },
        { status: "queued", when_busy: null },
      ]);

      hold.open();
      reply(socket, (await action(frames, 0, "send_private_msg")).echo);
      reply(socket, (await action(frames, 1, "send_private_msg")).echo);
      reply(socket, (await action(frames, 2, "send_private_msg")).echo);
      expect(await Promise.all([r1, rOther, rSteer])).toEqual([
        { status: "done" }, { status: "done" }, { status: "done" },
      ]);
      await vi.waitFor(async () => {
        const ev = await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id='evt_gmail_steer_test_1'");
        expect(ev[0]?.status).toBe("done");
      }, { timeout: 5_000 });

      const turnRows = await rows<{ message_id: string; turn_id: string }>(
        "owner",
        "SELECT message_id, turn_id FROM inbound WHERE platform_message_id IN ('501','503','504') OR message_id='evt_gmail_steer_test_1'",
      );
      const byId = new Map(turnRows.map(r => [r.message_id, r.turn_id]));
      const id501 = turnRows.find(r => r.message_id.endsWith(":501"))!.turn_id;
      const id503 = turnRows.find(r => r.message_id.endsWith(":503"))!.turn_id;
      const id504 = turnRows.find(r => r.message_id.endsWith(":504"))!.turn_id;
      const idEvt = byId.get("evt_gmail_steer_test_1")!;
      expect(id504).toBe(id501);
      expect(idEvt).not.toBe(id501);
      expect(id503).not.toBe(id501);
    } finally {
      hold.open();
      await Promise.allSettled([r1, rOther, rSteer].filter(Boolean));
    }
  });

  it("keeps distinct turn_ids in group chat when member B queues followUp before member A sends A2 and A1 finishes with final:true", async () => {
    const { socket, frames } = await connect(sockets);
    const hold = gate();
    const { seen } = twoModels([
      { tool: "sendIM", args: { text: "回复A1", final: true }, after: hold.promise },
      { tool: "sendIM", args: { text: "回复B1", final: true } },
      { tool: "sendIM", args: { text: "回复A2", final: true } },
    ], []);

    const t = thread("owner");
    let rA1: Promise<unknown> | undefined;
    let rB1: Promise<unknown> | undefined;
    let rA2: Promise<unknown> | undefined;
    try {
      rA1 = t.submit(input(601, "A1提问", 10000001, 200000001, true));
      await vi.waitFor(async () => expect(seen.parent.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });

      rB1 = t.submit(input(602, "B1提问", 10000003, 200000001, true));
      await vi.waitFor(async () => {
        const b1 = await rows<{ when_busy: string | null }>("owner", "SELECT when_busy FROM inbound WHERE platform_message_id='602'");
        expect(b1[0]?.when_busy).toBe("followUp");
      }, { timeout: 5_000 });

      rA2 = t.submit(input(603, "A2追问", 10000001, 200000001, true));
      await vi.waitFor(async () => {
        const a2 = await rows<{ when_busy: string | null }>("owner", "SELECT when_busy FROM inbound WHERE platform_message_id='603'");
        expect(a2[0]?.when_busy).toBe("followUp");
      }, { timeout: 5_000 });

      hold.open();
      reply(socket, (await action(frames, 0, "send_group_msg")).echo);
      reply(socket, (await action(frames, 1, "send_group_msg")).echo);
      reply(socket, (await action(frames, 2, "send_group_msg")).echo);
      expect(await Promise.all([rA1, rB1, rA2])).toEqual([
        { status: "done" }, { status: "done" }, { status: "done" },
      ]);

      const turnRows = await rows<{ message_id: string; turn_id: string }>(
        "owner",
        "SELECT message_id, turn_id FROM inbound WHERE platform_message_id IN ('601','602','603')",
      );
      const idA1 = turnRows.find(r => r.message_id.endsWith(":601"))!.turn_id;
      const idB1 = turnRows.find(r => r.message_id.endsWith(":602"))!.turn_id;
      const idA2 = turnRows.find(r => r.message_id.endsWith(":603"))!.turn_id;
      expect(idB1).not.toBe(idA1);
      expect(idA2).not.toBe(idA1);
      expect(idA2).not.toBe(idB1);
    } finally {
      hold.open();
      await Promise.allSettled([rA1, rB1, rA2].filter(Boolean));
    }
  });

  it("terminates mixed safe rounds in 1 model turn while preserving tool-result turns on query/list/error tools", async () => {
    const { socket, frames } = await connect(sockets);
    await env.REGISTRY.getByName("main").skillPublish({
      name: "term-skill",
      description: "终止测试技能",
      body: "---\nname: term-skill\ndescription: 终止测试技能\n---\n技能正文",
    }, "absent");

    const seenParent: { lastRole: string | undefined; text: string }[] = [];
    const childHold = gate();
    let scenario = 0;

    const respond: FauxResponseFactory = async transcript => {
      faux.setResponses([respond]);
      const isSubagent = transcript.messages.some(m => m.role === "system" && m.sections?.subagent);
      const lastMsg = transcript.messages.findLast(m => m.role !== "system");
      if (isSubagent) {
        await childHold.promise;
        return fauxAssistantMessage("child ok");
      }
      const user = transcript.messages.findLast(m => m.role === "user");
      const userText = typeof user?.content === "string" ? user.content : user?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "";
      seenParent.push({ lastRole: lastMsg?.role, text: userText });
      if (lastMsg?.role === "toolResult") {
        // Safety guard cases reach toolResult and then finish cleanly
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "读取后回复", final: true }), { stopReason: "toolUse" });
      }
      if (scenario === 0) {
        scenario = 1;
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "第一步", status: "done" }, { title: "第二步", status: "done" }] }),
          fauxToolCall("sendIM", { text: "网页一次完结", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (scenario === 1) {
        scenario = 2;
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "派出子任务", status: "in_progress" }, { title: "汇总答复", status: "pending" }] }),
          fauxToolCall("subagent", { action: "spawn", task: "子任务检查", summary: "检查" }),
          fauxToolCall("sendIM", { text: "已并行派出", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (scenario === 2) {
        scenario = 3;
        return fauxAssistantMessage([
          fauxToolCall("read_skill", { name: "term-skill" }),
          fauxToolCall("sendIM", { text: "不应提前结束", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (scenario === 3) {
        scenario = 4;
        return fauxAssistantMessage([
          fauxToolCall("subagent", { action: "list" }),
          fauxToolCall("sendIM", { text: "列出后需看结果", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (scenario === 4) {
        scenario = 5;
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "   ", status: "done" }] }),
          fauxToolCall("sendIM", { text: "步骤校验失败", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (scenario === 5) {
        scenario = 6;
        return fauxAssistantMessage([
          fauxToolCall("sendIM", { text: "附件已一并发送", attachments: [{ path: "r2://ok.txt" }], final: true }),
        ], { stopReason: "toolUse" });
      }
      if (scenario === 6) {
        scenario = 7;
        return fauxAssistantMessage([
          fauxToolCall("sendIM", { attachments: [{ path: "r2://ok.txt" }], target: "qq:private:10000001", final: false }),
          fauxToolCall("sendIM", { text: "附件待核对状态", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (scenario === 7) {
        scenario = 8;
        return fauxAssistantMessage([
          fauxToolCall("sendIM", { text: "跨通道试发", target: "qq:private:10000001", final: false }),
          fauxToolCall("sendIM", { text: "网页同步结果", final: true }),
        ], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(fauxToolCall("sendIM", { text: "收尾汇报", final: true }), { stopReason: "toolUse" });
    };
    const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    faux.setResponses([respond]);
    vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
      const registry = createModels({ credentials });
      registry.setProvider(faux.provider);
      return registry;
    });

    const t = thread("owner");
    try {
      // 1) Web [update_steps(done), send_message(final:true)] completes in 1 parent model request and clears steps
      const webReq = crypto.randomUUID();
      await t.submitWeb("owner", webReq, "网页并行收尾");
      await expect.poll(async () => (await threadView("owner").chatView("owner")).active, { timeout: 5_000 }).toBe(0);
      expect(seenParent.filter(s => s.lastRole === "toolResult")).toHaveLength(0);
      expect(seenParent).toHaveLength(1);
      expect(await rows("owner", "SELECT text FROM web_outputs WHERE input_id=?", `web:${webReq}`)).toEqual([{ text: "网页一次完结" }]);

      // 2) QQ [update_steps(open), subagent(spawn), send_message(final:true)] completes in 1 request while keeping steps
      const qqSpawn = t.submit(input(70, "并行派工", 10000001));
      reply(socket, (await action(frames, 0, "send_private_msg")).echo);
      expect(await qqSpawn).toEqual({ status: "done" });
      expect(seenParent).toHaveLength(2);
      expect(seenParent.filter(s => s.lastRole === "toolResult")).toHaveLength(0);
      expect(extractTurnContextSection(seenParent[1]!.text, "turn-steps")).toBe("");

      // 3) Safety gates (via Web): read_skill + send_message(final:true) does NOT terminate before toolResult
      const rReadId = crypto.randomUUID();
      await t.submitWeb("owner", rReadId, "混入read_skill");
      await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", `web:${rReadId}`))[0]?.status, { timeout: 5_000 }).toBe("done");
      expect(extractTurnContextSection(seenParent[2]!.text, "turn-steps")).toContain("派出子任务");
      expect(seenParent.filter(s => s.lastRole === "toolResult")).toHaveLength(1);

      // 4) Safety gates: subagent(list) + send_message(final:true) does NOT terminate before toolResult
      const rListId = crypto.randomUUID();
      await t.submitWeb("owner", rListId, "混入list");
      await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", `web:${rListId}`))[0]?.status, { timeout: 5_000 }).toBe("done");
      expect(seenParent.filter(s => s.lastRole === "toolResult")).toHaveLength(2);

      // 5) Safety gates: errored update_steps + send_message(final:true) does NOT terminate before toolResult
      const rErrId = crypto.randomUUID();
      await t.submitWeb("owner", rErrId, "混入失败update_steps");
      await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", `web:${rErrId}`))[0]?.status, { timeout: 5_000 }).toBe("done");
      expect(seenParent.filter(s => s.lastRole === "toolResult")).toHaveLength(3);

      // 6) Positive: send_file(sent) + send_message(final:true) terminates in 1 parent model turn
      await env.SANDBOX.getByName("owner").writeObject("r2://ok.txt", new TextEncoder().encode("FILE_OK"));
      const rFileOkId = crypto.randomUUID();
      await t.submitWeb("owner", rFileOkId, "附带成功文件发送");
      await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", `web:${rFileOkId}`))[0]?.status, { timeout: 5_000 }).toBe("done");
      expect(seenParent.filter(s => s.lastRole === "toolResult")).toHaveLength(3);

      // 7) Safety gates: non-'sent' send_file or sibling send_message does NOT terminate early
      const deliverSpy = vi.spyOn(BridgeDO.prototype, "deliver");
      deliverSpy.mockResolvedValueOnce({ id: "d-queued", state: "queued", payloadHash: "h1", createdAt: Date.now(), updatedAt: Date.now() });
      const rFileQueuedId = crypto.randomUUID();
      await t.submitWeb("owner", rFileQueuedId, "附带入队文件发送");
      await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", `web:${rFileQueuedId}`))[0]?.status, { timeout: 5_000 }).toBe("done");
      expect(seenParent.filter(s => s.lastRole === "toolResult")).toHaveLength(4);

      deliverSpy.mockResolvedValueOnce({ id: "d-failed", state: "failed", error: "bridge_err", payloadHash: "h2", createdAt: Date.now(), updatedAt: Date.now() });
      const rSiblingFailId = crypto.randomUUID();
      await t.submitWeb("owner", rSiblingFailId, "混入失败跨通道发送");
      await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", `web:${rSiblingFailId}`))[0]?.status, { timeout: 5_000 }).toBe("done");
      expect(seenParent.filter(s => s.lastRole === "toolResult")).toHaveLength(5);

      childHold.open();
      reply(socket, (await action(frames, 1, "send_private_msg")).echo);
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(1), { timeout: 5_000 });
    } finally {
      childHold.open();
    }
  });

  it("wakes a trailing report after two batches and background compaction without another web input", async () => {
    const t = thread("owner"), children = Array.from({ length: 4 }, gate), previous = gate();
    const { seen } = twoModels([
      ...children.map((_, i) => spawn(`保密任务${i}`)), { text: "" }, { text: "" }, { text: "", after: previous.promise },
      { tool: "sendIM", args: { text: "唯一汇总", final: true } },
    ], children.map((g, i) => ({ text: `保密结果${i}`, after: g.promise })));
    const waitReports = (count: number, filter: string) => vi.waitFor(async () => {
      expect(await rows("owner", `SELECT 1 FROM inbound WHERE kind='subagent' AND ${filter}`)).toHaveLength(count);
    }, { timeout: 8_000 });
    const waitForSettling = () => runInDurableObject(t, async inst => {
      const settling = inst["settling"];
      while (settling.size) await Promise.allSettled([...settling.values()].map(a => a.completion));
    });
    const expireWindow = () => runInDurableObject(t, async (inst, { storage }) => {
      const host = inst as unknown as { rearmAlarm(): Promise<void> };
      const until = await storage.get<number>("subagent_coalesce_until");
      expect(until).toBeGreaterThan(Date.now());
      await host.rearmAlarm();
      expect(await storage.getAlarm()).toBe(until);
      await storage.put("subagent_coalesce_until", Date.now());
      await storage.setAlarm(Date.now());
    });
    const compacting = (active: boolean) => runInDurableObject(t, async (inst, { storage }) => {
      const host = inst as unknown as { runtime: Promise<Runtime>; runtimeWake(wake: { active: boolean }): Promise<void>; switchCompacting?: Promise<void> };
      const { harness, root } = await host.runtime;
      await harness.commit(async tx => {
        const live = await tx.doc(LiveDoc, root.id);
        if (active) live.compactions = [{ taskId: 999 as CompactionStatus["taskId"], trigger: "threshold", blocking: false, attempt: 1 }];
        else delete live.compactions;
      }, BACKGROUND_CONTEXT);
      if (!active) {
        expect(await storage.get(AGENT_WAKE)).toBeUndefined();
        host.switchCompacting = Promise.resolve();
        await host.runtimeWake({ active: false });
        expect(await storage.getAlarm()).toBeGreaterThan(Date.now());
        host.switchCompacting = undefined;
        await host.runtimeWake({ active: false });
        expect(await storage.get(RUNTIME_WAKE)).toBeUndefined();
        expect(await storage.getAlarm()).toBeLessThanOrEqual(Date.now());
      }
    });
    try {
      await runInDurableObject(t, inst => { (inst as unknown as { subagentCoalesceMs: number }).subagentCoalesceMs = 2_000; });
      await t.submitWeb("owner", crypto.randomUUID(), "等待全部结果");
      await vi.waitFor(() => expect(seen.child).toHaveLength(4), { timeout: 10_000 });
      await vi.waitFor(async () => expect((await t.chatView("owner")).active).toBe(0), { timeout: 8_000 });
      await waitForSettling();
      await runInDurableObject(t, (_, { storage }) => { storage.sql.exec("DELETE FROM extract_queue"); });
      children[0]!.open();
      children[1]!.open();
      await waitReports(2, "when_busy IS NULL");
      await expireWindow();
      await waitReports(2, "status='done'");
      await waitForSettling();
      await runInDurableObject(t, (_, { storage }) => { storage.sql.exec("DELETE FROM extract_queue"); });
      children[2]!.open();
      await waitReports(1, "when_busy IS NULL");
      await expireWindow();
      await vi.waitFor(() => expect(seen.parent.at(-1)?.user).toContain("保密结果2"), { timeout: 8_000 });
      await compacting(true);
      children[3]!.open();
      await waitReports(1, "when_busy IS NULL");
      previous.open();
      await waitReports(3, "status='done'");
      await waitForSettling();
      await runInDurableObject(t, async (inst, { storage }) => {
        const host = inst as unknown as { runtime: Promise<Runtime>; idleWait?: Promise<void> };
        await host.idleWait;
        const wait = vi.spyOn((await host.runtime).harness, "waitForIdle").mockRejectedValueOnce(new Error("closed"));
        await storage.put(AGENT_WAKE, true);
        await inst.alarm();
        expect(wait).toHaveBeenCalled();
        expect(host.idleWait).toBeUndefined();
        expect(await storage.getAlarm()).toBeGreaterThan(Date.now());
      });
      await compacting(false);
      await waitReports(4, "status='done'");
      expect(await t.chatView("owner")).toMatchObject({ queued: 0, active: 0, compacting: false });
      expect(await rows("owner", "SELECT text FROM web_outputs")).toEqual([{ text: "唯一汇总" }]);
      expect(await rows("owner", "SELECT json_extract(record,'$.model[0].toolName') tool, COUNT(*) n FROM pi_entries WHERE json_extract(record,'$.kind')='pi.tool-result' GROUP BY tool ORDER BY tool")).toEqual([{ tool: "sendIM", n: 1 }, { tool: "subagent", n: 4 }]);
      expect(seen.child).toHaveLength(4);
      expect(seen.parent.at(-1)?.user).toContain("保密结果3");
      const { events } = await runInDurableObject(t, inst => inst.events({ kind: "subagent_wake", limit: 20 }));
      const details = events.reverse().map(e => e.detail as { phase: string; alarmAt?: number; coalesceAt?: number | null; size?: number });
      const queued = details.filter(d => d.phase === "enqueue");
      expect(queued).toHaveLength(4);
      expect(queued[0]!.coalesceAt).toBe(queued[1]!.coalesceAt);
      expect(queued.slice(0, 3).every(d => d.alarmAt === d.coalesceAt)).toBe(true);
      expect(queued[3]!.coalesceAt).toBeNull();
      expect(details.filter(d => d.phase === "release")).toHaveLength(2);
      expect(details.filter(d => d.phase === "admit").map(d => d.size)).toEqual([2, 1, 1]);
      expect(details.some(d => d.phase === "rearm" && d.alarmAt! >= queued[3]!.alarmAt!)).toBe(true);
      for (const { phase, ...timing } of details) {
        expect(["enqueue", "release", "rearm", "admit"]).toContain(phase);
        expect(Object.entries(timing).every(([k, v]) => ["coalesceAt", "alarmAt", "size"].includes(k) && (v === null || Number.isInteger(v)))).toBe(true);
      }
    } finally {
      previous.open();
      children.forEach(g => g.open());
    }
  });

  it("does not immediately rearm for a GitHub permit wait", async () => {
    const claim = vi.spyOn(EventsDO.prototype, "claimGitHubRun").mockReturnValue("wait");
    const t = thread("owner");
    await t.chatView("owner");
    await runInDurableObject(t, async (inst, { storage }) => {
      storage.sql.exec("INSERT INTO inbound(message_id,user_id,text,received_at,status,kind) VALUES('evt_github_wait','','',?,'queued','event')", Date.now());
      await inst.alarm();
      expect(claim).toHaveBeenCalledTimes(1);
      expect(await storage.getAlarm()).toBeNull();
    });
  });

  it("coalesces sibling subagent reports into one parent turn and annotates still-running siblings after coalesce deadline", async () => {
    const t = thread("owner");
    const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    const subAGate = gate();
    const subBGate = gate();
    const slowAGate = gate();
    const slowBGate = gate();
    const reportPrompts: { round: number; user: string; identity: string; steps: string }[] = [];
    let parentTurn = 0;

    const respond: FauxResponseFactory = async transcript => {
      faux.setResponses([respond]);
      const isSubagent = transcript.messages.some(m => m.role === "system" && m.sections?.subagent);
      const user = transcript.messages.findLast(m => m.role === "user");
      const userText = typeof user?.content === "string" ? user.content : user?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "";
      const lastMsg = transcript.messages.findLast(m => m.role !== "system");

      if (isSubagent) {
        if (userText.includes("核验甲仓")) { await subAGate.promise; return fauxAssistantMessage("甲仓温度 4.0°C，签发码 A-1"); }
        if (userText.includes("核验乙仓")) { await subBGate.promise; return fauxAssistantMessage("乙仓温度 4.1°C，签发码 A-1"); }
        if (userText.includes("慢甲任务")) { await slowAGate.promise; return fauxAssistantMessage("慢甲完成"); }
        if (userText.includes("慢乙任务")) { await slowBGate.promise; return fauxAssistantMessage("慢乙完成"); }
        return fauxAssistantMessage("ok");
      }

      parentTurn++;
      if (lastMsg?.role === "toolResult") {
        // Silent empty end after parallel spawn — must NOT produce web_outputs or trigger reply_guard
        return fauxAssistantMessage("");
      }
      if (userText.includes("核验甲乙两仓")) {
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "核验甲仓", status: "in_progress" }, { title: "核验乙仓", status: "in_progress" }, { title: "汇总结论", status: "pending" }] }),
          fauxToolCall("subagent", { action: "spawn", task: "核验甲仓 cargo", summary: "核验甲仓" }),
          fauxToolCall("subagent", { action: "spawn", task: "核验乙仓 cargo", summary: "核验乙仓" }),
        ], { stopReason: "toolUse" });
      }
      if (userText.includes("[子 agent 完成]")) {
        reportPrompts.push({
          round: parentTurn,
          user: userText,
          identity: extractTurnContextSection(userText, "turn-identity"),
          steps: extractTurnContextSection(userText, "turn-steps"),
        });
        if (userText.includes("慢甲完成") && !userText.includes("慢乙完成")) {
          // Sibling slowB still running: yield empty silently until slowB finishes
          return fauxAssistantMessage("");
        }
        if (userText.includes("慢乙完成")) {
          return fauxAssistantMessage([
            fauxToolCall("update_steps", { steps: [{ title: "慢甲", status: "done" }, { title: "慢乙", status: "done" }] }),
            fauxToolCall("sendIM", { text: "双慢汇总完成", final: true }),
          ], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "核验甲仓", status: "done" }, { title: "核验乙仓", status: "done" }, { title: "汇总结论", status: "done" }] }),
          fauxToolCall("sendIM", { text: JSON.stringify({ allow: true, code: "A-1" }), final: true }),
        ], { stopReason: "toolUse" });
      }
      if (userText.includes("过期窗口测试")) {
        return fauxAssistantMessage([
          fauxToolCall("update_steps", { steps: [{ title: "慢甲", status: "in_progress" }, { title: "慢乙", status: "in_progress" }] }),
          fauxToolCall("subagent", { action: "spawn", task: "慢甲任务", summary: "慢甲核验" }),
          fauxToolCall("subagent", { action: "spawn", task: "慢乙任务", summary: "慢乙核验" }),
        ], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(fauxToolCall("sendIM", { text: "fallback", final: true }), { stopReason: "toolUse" });
    };
    faux.setResponses([respond]);
    vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
      const registry = createModels({ credentials });
      registry.setProvider(faux.provider);
      return registry;
    });

    try {
      // Part 1: Parallel subagents finish near each other -> coalesced into ONE parent wake, single Web delivery
      const req1 = crypto.randomUUID();
      await t.submitWeb("owner", req1, "核验甲乙两仓");
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM subagents WHERE status='running'")).toHaveLength(2), { timeout: 5_000 });
      await vi.waitFor(() => expect(parentTurn).toBe(2), { timeout: 5_000 });

      // Child A finishes first while child B is still running -> held in coalesce window without waking parent
      subAGate.open();
      await vi.waitFor(async () => {
        expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='queued'")).toHaveLength(1);
        expect(await rows("owner", "SELECT 1 FROM subagents WHERE status='running'")).toHaveLength(1);
      }, { timeout: 5_000 });
      expect(parentTurn).toBe(2);

      // Child B finishes -> cancels coalesce delay immediately and combines A+B into 1 parent turn + 1 final send
      subBGate.open();
      await expect.poll(async () => (await threadView("owner").chatView("owner")).active, { timeout: 5_000 }).toBe(0);

      expect(reportPrompts).toHaveLength(1);
      expect(reportPrompts[0]!.user).toContain("甲仓温度 4.0°C");
      expect(reportPrompts[0]!.user).toContain("乙仓温度 4.1°C");
      expect(parentTurn).toBe(3);

      const webOut1 = await rows<{ text: string; input_id: string }>("owner", "SELECT text, input_id FROM web_outputs ORDER BY rowid");
      expect(webOut1).toHaveLength(1);
      expect(webOut1[0]!.text).toBe(JSON.stringify({ allow: true, code: "A-1" }));
      expect(webOut1[0]!.input_id).toMatch(/^subagent-report:/);
      const batchRows = await rows<{ turn_id: string | null; coalesced_into: string | null; status: string }>(
        "owner", "SELECT turn_id, coalesced_into, status FROM inbound WHERE kind='subagent' ORDER BY rowid",
      );
      expect(batchRows).toHaveLength(2);
      expect(batchRows.every(r => r.status === "done" && r.turn_id && r.turn_id === batchRows[0]!.turn_id)).toBe(true);
      expect(batchRows.filter(r => r.coalesced_into !== null)).toHaveLength(1);

      const view1 = await threadView("owner").chatView("owner");
      expect(view1.messages.some(m => m.text === "尚无入模记录")).toBe(false);

      // Part 2: Sibling B exceeds coalesce deadline -> report A wakes with sibling identity annotation, then B finishes
      await runInDurableObject(t, instance => {
        (instance as unknown as { subagentCoalesceMs: number }).subagentCoalesceMs = 80;
      });
      const req2 = crypto.randomUUID();
      await t.submitWeb("owner", req2, "过期窗口测试");
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM subagents WHERE status='running'")).toHaveLength(2), { timeout: 5_000 });
      await vi.waitFor(() => expect(parentTurn).toBe(5), { timeout: 5_000 });

      slowAGate.open();
      await vi.waitFor(() => expect(reportPrompts).toHaveLength(2), { timeout: 5_000 });
      expect(reportPrompts[1]!.identity).toContain("同批仍有 1 个并行子 agent 运行中");
      expect(reportPrompts[1]!.identity).toContain("慢乙核验");
      expect(parentTurn).toBe(6);

      slowBGate.open();
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(4), { timeout: 5_000 });
      await expect.poll(async () => (await threadView("owner").chatView("owner")).active, { timeout: 5_000 }).toBe(0);
      expect(reportPrompts).toHaveLength(3);
      expect(reportPrompts[2]!.user).toContain("慢乙完成");
      const webOuts2 = await rows<{ text: string }>("owner", "SELECT text FROM web_outputs ORDER BY rowid");
      expect(webOuts2.map(r => r.text)).toEqual([JSON.stringify({ allow: true, code: "A-1" }), "双慢汇总完成"]);
    } finally {
      subAGate.open();
      subBGate.open();
      slowAGate.open();
      slowBGate.open();
    }
  });

  it.each([
    { first: "autonomous", second: "owner" },
    { first: "owner", second: "autonomous" },
  ] as const)(
    "isolates subagent report turns across distinct sourceInputId and execution domains ($first finishes before $second)",
    async ({ first, second }) => {
      const { socket, frames } = await connect(sockets);
      const t = thread("owner");
      const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
      type ReportSource = "autonomous" | "owner";
      type ReportTurnRecord = {
        source: ReportSource | "mixed" | "unknown";
        user: string;
        allowManage: boolean | undefined;
      };
      const busyGate = gate();
      const childGates: Record<ReportSource, ReturnType<typeof gate>> = {
        autonomous: gate(),
        owner: gate(),
      };
      const seenReportTurns = new Map<string, ReportTurnRecord>();
      const reportTurnOrder: ReportTurnRecord[] = [];
      let busyEntered = false;
      let nextFrameIdx = 0;
      const replyNextPrivateMsg = async () => {
        const frame = await action(frames, nextFrameIdx++, "send_private_msg");
        reply(socket, frame.echo);
        return frame.params.message?.map(seg => seg.data.text ?? "").join("") ?? "";
      };

      // Give QQ owner & autonomous schedule distinct policy domains via toolPolicy while sharing identical QQ channel/user/generation
      const polSnap = await env.REGISTRY.getByName("main").toolPolicy();
      await env.REGISTRY.getByName("main").putToolPolicy({
        ...polSnap.value,
        background: polSnap.value.background.filter(id => id !== "coding"),
      }, polSnap.revision);

      const respond: FauxResponseFactory = async transcript => {
        faux.setResponses([respond]);
        const isSubagent = transcript.messages.some(m => m.role === "system" && m.sections?.subagent);
        const user = transcript.messages.findLast(m => m.role === "user");
        const userText = typeof user?.content === "string" ? user.content : user?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "";
        const lastMsg = transcript.messages.findLast(m => m.role !== "system");

        if (isSubagent) {
          if (userText.includes("定时子任务")) { await childGates.autonomous.promise; return fauxAssistantMessage("定时任务输出"); }
          if (userText.includes("主人子任务")) { await childGates.owner.promise; return fauxAssistantMessage("主人任务输出"); }
          return fauxAssistantMessage("ok");
        }
        if (userText.includes("[子 agent 完成]")) {
          const hasSched = userText.includes("定时任务输出");
          const hasOwner = userText.includes("主人任务输出");
          const source: ReportTurnRecord["source"] = hasSched && hasOwner ? "mixed" : hasSched ? "autonomous" : hasOwner ? "owner" : "unknown";
          if (lastMsg?.role === "toolResult") {
            const lastResText = lastMsg.content.filter(b => b.type === "text").map(b => b.text).join("");
            const record = seenReportTurns.get(userText);
            if (record) {
              record.allowManage = !lastResText.includes("unavailable") && !lastResText.includes("denied") && !lastResText.includes("is not a function");
            }
            return fauxAssistantMessage(fauxToolCall("sendIM", { text: `完成:${source}`, final: true }), { stopReason: "toolUse" });
          }
          const record: ReportTurnRecord = { source, user: userText, allowManage: undefined };
          seenReportTurns.set(userText, record);
          reportTurnOrder.push(record);
          // Probe domain-sensitive codemode r2_list to confirm autonomous report doesn't inherit owner coding permission
          return fauxAssistantMessage([
            fauxToolCall("codemode", { code: "return await tools.r2_list({});" }),
          ], { stopReason: "toolUse" });
        }
        if (lastMsg?.role === "toolResult") {
          if (userText.includes("自主派工请求")) return fauxAssistantMessage("");
          return fauxAssistantMessage(fauxToolCall("sendIM", { text: "完成", final: true }), { stopReason: "toolUse" });
        }
        if (userText.includes("自主派工请求")) {
          return fauxAssistantMessage([
            fauxToolCall("subagent", { action: "spawn", task: "定时子任务", summary: "定时检查" }),
          ], { stopReason: "toolUse" });
        }
        if (userText.includes("主人派工请求")) {
          return fauxAssistantMessage([
            fauxToolCall("subagent", { action: "spawn", task: "主人子任务", summary: "主人检查" }),
            fauxToolCall("sendIM", { text: "主人已派出", final: true }),
          ], { stopReason: "toolUse" });
        }
        if (userText.includes("占位阻塞回合")) {
          busyEntered = true;
          await busyGate.promise;
          return fauxAssistantMessage(fauxToolCall("sendIM", { text: "占位结束", final: true }), { stopReason: "toolUse" });
        }
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "ok", final: true }), { stopReason: "toolUse" });
      };
      faux.setResponses([respond]);
      vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
        const registry = createModels({ credentials });
        registry.setProvider(faux.provider);
        return registry;
      });

      try {
        // 1) Spawn an autonomous schedule subagent (QQ channel) and an owner QQ subagent (same channel/user/generation, distinct sourceInputId & domain)
        expect(await t.deliverAutonomous({ messageId: "schedule:run_isolate_1", text: "自主派工请求" })).toBe("accepted");
        await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM subagents WHERE status='running'")).toHaveLength(1), { timeout: 5_000 });
        await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id='schedule:run_isolate_1'"))[0]?.status, { timeout: 5_000 }).toBe("done");

        const rOwnerSpawn = t.submit(input(81, "主人派工请求", 10000001));
        expect(await replyNextPrivateMsg()).toMatch(/^主人已派出\n\n⏳ 状态：后台运行中(?:（2 个子任务）)?$/);
        expect(await rOwnerSpawn).toEqual({ status: "done" });
        await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM subagents WHERE status='running'")).toHaveLength(2), { timeout: 5_000 });

        // 2) Hold a busy parent turn, then open each child gate sequentially so completion order in inbound is deterministic
        const rBusy = t.submit(input(82, "占位阻塞回合", 10000001));
        await vi.waitFor(() => expect(busyEntered).toBe(true), { timeout: 5_000 });

        childGates[first].open();
        await vi.waitFor(async () => {
          expect(await rows("owner", "SELECT 1 FROM subagents WHERE status='running'")).toHaveLength(1);
          expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='queued'")).toHaveLength(1);
        }, { timeout: 5_000 });

        childGates[second].open();
        await vi.waitFor(async () => {
          expect(await rows("owner", "SELECT 1 FROM subagents WHERE status='running'")).toHaveLength(0);
          expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='queued'")).toHaveLength(2);
        }, { timeout: 5_000 });

        // 3) Release busy turn -> both queued subagent reports MUST run as TWO separate isolated turns (distinct turn_id, coalesced_into=NULL)
        busyGate.open();
        expect(await replyNextPrivateMsg()).toBe("占位结束\n\n⏳ 状态：后台运行中");
        expect(await rBusy).toEqual({ status: "done" });

        const deliveredFirst = await replyNextPrivateMsg();
        const deliveredSecond = await replyNextPrivateMsg();
        await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(2), { timeout: 5_000 });

        const reportRows = await rows<{ turn_id: string | null; coalesced_into: string | null; text: string }>(
          "owner", "SELECT turn_id, coalesced_into, text FROM inbound WHERE kind='subagent' ORDER BY rowid",
        );
        expect(reportRows).toHaveLength(2);
        expect(reportRows.every(r => r.coalesced_into === null && r.turn_id !== null)).toBe(true);
        expect(new Set(reportRows.map(r => r.turn_id)).size).toBe(2);

        const expectedText = { autonomous: "定时任务输出", owner: "主人任务输出" } as const;
        expect(reportRows[0]!.text).toContain(expectedText[first]);
        expect(reportRows[0]!.text).not.toContain(expectedText[second]);
        expect(reportRows[1]!.text).toContain(expectedText[second]);
        expect(reportRows[1]!.text).not.toContain(expectedText[first]);

        expect(reportTurnOrder).toHaveLength(2);
        expect(reportTurnOrder.map(r => r.source)).toEqual([first, second]);
        expect(deliveredFirst).toBe(`完成:${first}\n\n⏳ 状态：后台运行中`);
        expect(deliveredSecond).toBe(`完成:${second}\n\n✓ 状态：已结束`);

        const schedTurn = reportTurnOrder.find(r => r.source === "autonomous");
        const ownerTurn = reportTurnOrder.find(r => r.source === "owner");
        expect(schedTurn).toBeDefined();
        expect(ownerTurn).toBeDefined();
        expect(schedTurn!.user).toContain("定时任务输出");
        expect(schedTurn!.user).not.toContain("主人任务输出");
        expect(ownerTurn!.user).toContain("主人任务输出");
        expect(ownerTurn!.user).not.toContain("定时任务输出");
        // Autonomous domain had 'coding' removed -> denied; owner domain keeps coding access
        expect(schedTurn!.allowManage).toBe(false);
        expect(ownerTurn!.allowManage).toBe(true);
      } finally {
        busyGate.open();
        childGates.autonomous.open();
        childGates.owner.open();
      }
    },
  );

  it("triggers non-blocking targeted prewarm during inference without delaying model dispatch, skips plain/r2 chat, and cancels on reset", async () => {
    const pwGate = gate();
    try {
      const reg = env.REGISTRY.getByName("main");
      const opsSnap = await reg.opsSettings();
      const policy = defaultSandboxLifecyclePolicy();
      policy.prewarm.enabled = true;
      await reg.putOpsSettings({ ...opsSnap.value, sandbox: policy }, opsSnap.revision);

      const dispatchSpy = vi.spyOn(ModelAlarm.prototype, "dispatch");
      const prewarmSpy = vi.spyOn(SandboxDO.prototype, "prewarm").mockImplementation(async () => {
        await pwGate.promise;
        return { status: "warmed" as const, mode: "mounted" as const };
      });
      const cancelSpy = vi.spyOn(SandboxDO.prototype, "cancelPrewarm").mockResolvedValue({ cancelled: true, reset: false });

      twoModels([
        { tool: "sendIM", args: { text: "你好", final: true } },
        { tool: "sendIM", args: { text: "只查 R2", final: true } },
        { tool: "sendIM", args: { text: "准备检查", final: true } },
      ], []);

      const t = thread("owner");
      // 1. Plain chat & r2:// requests never invoke prewarm
      expect(await t.submit(input(901, "你好，今天过得怎么样？", 10000001))).toEqual({ status: "done" });
      expect(await t.submit(input(902, "帮我读取 r2://home/notes.md", 10000001))).toEqual({ status: "done" });
      expect(prewarmSpy).not.toHaveBeenCalled();

      // 2. Targeted workspace turn schedules non-blocking prewarm while model completes even if pwGate is still closed
      expect(await t.submit(input(903, "用 bash 检查 /workspace/src/main.ts", 10000001))).toEqual({ status: "done" });
      expect(dispatchSpy).toHaveBeenCalled();
      await vi.waitFor(() => expect(prewarmSpy).toHaveBeenCalledTimes(1), { timeout: 3_000 });
      expect(prewarmSpy.mock.calls[0]?.[0]).toMatchObject({ threadId: "owner", reason: "explicit_workspace_path" });
      pwGate.open();

      // 3. Session reset cancels tracked prewarm targets
      expect(await t.resetSession("owner", "req-pw-reset-1", "测试重置")).toMatchObject({ status: "reset" });
      expect(cancelSpy).toHaveBeenCalled();
    } finally {
      pwGate.open();
    }
  });

  it("exposes compacting and switchCompacting state in read-only chatView without opening Harness", async () => {
    const compactGate = gate();
    try {
      const { openModels, remoteCredentials } = models;
      const store = remoteCredentials(() => env.REGISTRY.getByName("main"));
      await store.modify("google", async () => ({ type: "api_key", key: "synthetic-gemini" }));
      const gMod = openModels(env, store).getModels("google")[0]!;

      const testAuth = { apiKey: { resolve: () => ({ auth: { apiKey: "synthetic" } }), check: () => ({ source: "env" as const, type: "api_key" as const }) } };
      const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
      const respond: FauxResponseFactory = t => {
        faux.setResponses([respond]);
        const isCompaction = t.messages.some(m => m.role === "system" && typeof m.content === "string" && m.content.includes("context summarization assistant"));
        if (isCompaction) {
          return (async () => {
            await compactGate.promise;
            return fauxAssistantMessage("## Goal\n切换摘要");
          })() as never;
        }
        const lastRole = t.messages.findLast(m => m.role !== "system")?.role;
        return lastRole === "toolResult"
          ? fauxAssistantMessage("done")
          : fauxAssistantMessage(fauxToolCall("sendIM", { text: "已回复", final: true }), { stopReason: "toolUse" });
      };
      faux.setResponses([respond]);

      const fauxG = fauxProvider({ provider: "google", models: [{ id: gMod.id }], tokensPerSecond: Infinity });
      const gRespond: FauxResponseFactory = t => {
        fauxG.setResponses([gRespond]);
        const lastRole = t.messages.findLast(m => m.role !== "system")?.role;
        return lastRole === "toolResult"
          ? fauxAssistantMessage("done")
          : fauxAssistantMessage(fauxToolCall("sendIM", { text: "新模型完成", final: true }), { stopReason: "toolUse" });
      };
      fauxG.setResponses([gRespond]);

      vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
        const registry = createModels({ credentials });
        registry.setProvider({ ...faux.provider, auth: testAuth } as never);
        registry.setProvider({ ...fauxG.provider, auth: testAuth } as never);
        return registry;
      });

      const t = thread("owner");
      await t.submitWeb("owner", crypto.randomUUID(), "积累上下文 " + "文".repeat(45_000));
      await expect.poll(async () => (await threadView("owner").chatView("owner")).active, { timeout: 6_000 }).toBe(0);
      await t.submitWeb("owner", crypto.randomUUID(), "积累上下文 " + "文".repeat(45_000));
      await expect.poll(async () => (await threadView("owner").chatView("owner")).active, { timeout: 6_000 }).toBe(0);

      // Verify active pi.compaction task row makes chatView report compacting=true without open()
      await runInDurableObject(t, (_i, s) => {
        s.storage.sql.exec("INSERT INTO pi_tasks(id,conversation_id,kind,status,abort_requested,background,record) VALUES(999,1,'pi.compaction','running',0,0,'{}')");
      });
      const openSpy = vi.spyOn(ThreadDO.prototype as unknown as { open(): unknown }, "open");
      const taskView = await threadView("owner").chatView("owner");
      expect(taskView.compacting).toBe(true);
      expect(taskView.switchCompacting).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();
      await runInDurableObject(t, (_i, s) => {
        s.storage.sql.exec("DELETE FROM pi_tasks WHERE id=999");
      });
      openSpy.mockRestore();

      // Switch model -> submit turn -> syncModel enters switchCompacting until compactGate opens
      const reg = env.REGISTRY.getByName("main");
      const mv = await reg.modelView();
      await reg.updateModels({ model: { provider: "google", id: gMod.id } });
      expect(mv.current.provider).toBe("faux");

      await t.submitWeb("owner", crypto.randomUUID(), "切换模型时消息");
      await expect.poll(async () => await threadView("owner").chatView("owner"), { timeout: 6_000 }).toMatchObject({
        compacting: true,
        switchCompacting: true,
      });
      expect((await threadView("owner").chatView("owner")).active).toBeGreaterThanOrEqual(1);

      compactGate.open();
      await expect.poll(async () => await threadView("owner").chatView("owner"), { timeout: 6_000 }).toMatchObject({
        active: 0,
        compacting: false,
        switchCompacting: false,
      });
      const finalChat = await threadView("owner").chatView("owner");
      expect(finalChat.messages.some(m => m.text === "新模型完成")).toBe(true);
    } finally {
      compactGate.open();
    }
  });

  it("counts per-workspace firstOpCount across multiple sandboxes in a single turn without double-counting warm same-turn ops", async () => {
    const wireSandbox = async (name: string) => {
      const sbx = env.SANDBOX.getByName(name);
      const host = sandboxRuntimeFixture();
      let running = false;
      let resolveMonitor: ((code?: unknown) => void) | null = null;
      const fakeContainer = {
        images: { sandbox_layerfs: "basic" },
        get running() { return running; },
        start() { running = true; },
        monitor() { return new Promise(resolve => { resolveMonitor = resolve; }); },
        async setInactivityTimeout() {},
        async destroy() { running = false; resolveMonitor?.(0); resolveMonitor = null; },
      };
      await runInDurableObject(sbx, (inst, state) => {
        Object.defineProperty(state, "container", { configurable: true, get: () => fakeContainer });
        const client = {
          ...host.client,
          async layerfsMount(cfg: Parameters<NonNullable<typeof host.client.layerfsMount>>[0], opts?: Parameters<NonNullable<typeof host.client.layerfsMount>>[1]) {
            await (inst as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
            return host.client.layerfsMount!(cfg, opts);
          },
          async exec(cmd: string, opts: Parameters<typeof host.client.exec>[1]) {
            await (inst as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
            return host.client.exec(cmd, opts);
          },
          async readFile(path: string, opts?: Parameters<typeof host.client.readFile>[1]) {
            await (inst as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
            return host.client.readFile(path, opts);
          },
        };
        Object.assign((inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, {
          runtime: client,
          runtimeReady: () => running,
          resetRuntime: async () => { running = false; resolveMonitor?.(0); resolveMonitor = null; return host.reset(); },
          layerfsConfig: async () => ({ storeKey: "0".repeat(32), endpoint: "https://test", token: "tok", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000 }),
        });
      });
      return sbx;
    };

    const createIso = async (label: string) => {
      const res = await worker.fetch(new Request("https://test/admin/threads/owner/workspace/resources", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ label }),
      }), { ...env, ADMIN_TOKEN: TOKEN, LAYERFS_STORE: { fetch: async () => Response.json({ ok: true }) } as unknown as Fetcher, LAYERFS_STORE_TOKEN: "tok", LAYERFS_SIGNING_KEY: "sign" });
      expect(res.status).toBe(201);
      return await res.json() as { id: string; name: string };
    };

    const iso1 = await createIso("store-1");
    const iso2 = await createIso("store-2");
    const ownerSbx = await wireSandbox("owner");
    const iso1Sbx = await wireSandbox(iso1.name);
    const iso2Sbx = await wireSandbox(iso2.name);

    twoModels([
      // Turn 1: serial coding ops across owner + iso1 + iso2 (with repeated ops on owner & iso1)
      { tool: "codemode", args: { code: `text(await tools.bash({ command: "echo owner-1" }));` } },
      { tool: "codemode", args: { code: `text(await tools.bash({ command: "echo owner-2" }));` } },
      { tool: "codemode", args: { code: `text(await tools.bash({ command: "echo iso1-1", sandboxId: ${JSON.stringify(iso1.id)} }));` } },
      { tool: "codemode", args: { code: `text(await tools.bash({ command: "echo iso2-1", sandboxId: ${JSON.stringify(iso2.id)} }));` } },
      { tool: "codemode", args: { code: `text(await tools.bash({ command: "echo iso1-2", sandboxId: ${JSON.stringify(iso1.id)} }));` } },
      { tool: "sendIM", args: { text: "多工作区检查完成", final: true } },
      // Turn 2: subsequent turn touching warm iso1 increments iso1 firstOpCount cleanly
      { tool: "codemode", args: { code: `text(await tools.bash({ command: "echo iso1-turn2", sandboxId: ${JSON.stringify(iso1.id)} }));` } },
      { tool: "sendIM", args: { text: "回合二完成", final: true } },
    ], []);

    const t = thread("owner");
    const sub1 = await t.submitWeb("owner", crypto.randomUUID(), "第一轮跨工作区执行");
    expect("id" in sub1 && sub1.id).toBeTruthy();
    await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", (sub1 as { id: string }).id))[0]?.status, { timeout: 6_000 }).toBe("done");

    const ownerAfterTurn1 = await ownerSbx.lifecycleStatus();
    const iso1AfterTurn1 = await iso1Sbx.lifecycleStatus();
    const iso2AfterTurn1 = await iso2Sbx.lifecycleStatus();
    expect(ownerAfterTurn1.firstOpCount).toBe(1);
    expect(ownerAfterTurn1.workspaceOpCount).toBe(2);
    expect(ownerAfterTurn1.coldStartCount).toBe(1);
    expect(ownerAfterTurn1.warmHitCount).toBe(1);

    expect(iso1AfterTurn1.firstOpCount).toBe(1);
    expect(iso1AfterTurn1.workspaceOpCount).toBe(2);
    expect(iso1AfterTurn1.coldStartCount).toBe(1);
    expect(iso1AfterTurn1.warmHitCount).toBe(1);

    expect(iso2AfterTurn1.firstOpCount).toBe(1);
    expect(iso2AfterTurn1.workspaceOpCount).toBe(1);
    expect(iso2AfterTurn1.coldStartCount).toBe(1);

    const sub2 = await t.submitWeb("owner", crypto.randomUUID(), "第二轮复用 store-1");
    expect("id" in sub2 && sub2.id).toBeTruthy();
    await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", (sub2 as { id: string }).id))[0]?.status, { timeout: 6_000 }).toBe("done");

    const iso1AfterTurn2 = await iso1Sbx.lifecycleStatus();
    expect(iso1AfterTurn2.coldStartCount).toBe(1);
    expect(iso1AfterTurn2.warmHitCount).toBe(2);
    expect(iso1AfterTurn2.firstOpCount).toBe(2);
  });

  it("handles sendIM mixed attachments on Web (1 row) and QQ group (auto-split without @ on file upload), readIM actions, and external r2://.tmp roundtrip when coding is disabled", async () => {
    const { socket, frames } = await connect(sockets);
    const pngBytes = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
      0, 0, 0, 10, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);
    const ownerSbx = env.SANDBOX.getByName("owner");
    await ownerSbx.writeObject("r2://home/pic.png", pngBytes);
    await ownerSbx.writeObject("r2://home/note.txt", "TEXT_ATTACHMENT_BODY");
    await ownerSbx.writeObject("r2://home/blocked.txt", "DURABLE_SECRET");
    const extSbx = env.SANDBOX.getByName(`ext:${TEST_GROUP}`);
    await extSbx.writeObject("r2://home/pic.png", pngBytes);
    await extSbx.writeObject("r2://home/note.txt", "TEXT_ATTACHMENT_BODY");
    await extSbx.writeObject("r2://home/blocked.txt", "EXT_DURABLE_SECRET");

    const { CODEX_BASE_URL, CODEX_PROVIDER } = await import("../src/models/providers/codex");
    const pngB64 = Buffer.from(pngBytes).toString("base64");
    vi.spyOn(BridgeDO.prototype, "getImage").mockResolvedValue({ bytes: pngBytes, name: "in.png" });
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (reqInput, init) => {
      const url = typeof reqInput === "string" ? reqInput : reqInput instanceof URL ? reqInput.toString() : reqInput.url;
      if (url === `${CODEX_BASE_URL}/images/edits`) {
        return Response.json({ data: [{ b64_json: pngB64 }] });
      }
      return origFetch(reqInput, init);
    });

    const seen = twoModels([
      { tool: "sendIM", args: { text: "网页混合消息", attachments: [{ path: "r2://home/pic.png" }, { path: "r2://home/note.txt" }, { path: "r2://home/pic.png", as: "file", name: "raw.png" }], final: true } },
      { tool: "sendIM", args: { text: "群聊混合消息", attachments: [{ path: "r2://home/pic.png" }, { path: "r2://home/note.txt" }, { path: "r2://home/pic.png", as: "file", name: "raw.png" }], final: true } },
      { tool: "readIM", args: { action: "history", target: `qq:${TEST_GROUP}` } },
      { tool: "readIM", args: { action: "message", messageId: "701", target: `qq:${TEST_GROUP}` } },
      { tool: "readIM", args: { action: "history", messageId: "701" } },
      { tool: "sendIM", args: { text: "ok", final: true } },
    ], []);

    const t = thread("owner");
    const webId = crypto.randomUUID();
    await t.submitWeb("owner", webId, "测试网页混合发送");
    await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", `web:${webId}`))[0]?.status, { timeout: 6_000 }).toBe("done");
    const webRows = await rows<{ text: string; assets_json: string }>("owner", "SELECT text, assets_json FROM web_outputs WHERE input_id=?", `web:${webId}`);
    expect(webRows).toHaveLength(1);
    expect(webRows[0]!.text).toBe("网页混合消息");
    const webAssets = JSON.parse(webRows[0]!.assets_json) as Array<{ kind: string; name: string }>;
    expect(webAssets.map(a => a.kind)).toEqual(["image", "file", "file"]);
    expect(webAssets[2]!.name).toBe("raw.png");

    const grpRun = t.submit(input(701, "群聊测试混合发送", 10000001, 200000001, true));
    const msgFrame = await action(frames, 0, "send_group_msg");
    reply(socket, msgFrame.echo);
    const fileFrame0 = await action(frames, 0, "upload_group_file");
    reply(socket, fileFrame0.echo);
    const fileFrame1 = await action(frames, 1, "upload_group_file");
    reply(socket, fileFrame1.echo);
    expect(await grpRun).toEqual({ status: "done" });
    const msgSegments = msgFrame.params.message as Array<{ type: string }>;
    expect(msgSegments.some(s => s.type === "at")).toBe(true);
    expect(msgSegments.some(s => s.type === "text")).toBe(true);
    expect(msgSegments.some(s => s.type === "image")).toBe(true);
    expect((fileFrame0.params as { name?: string }).name).toBe("note.txt");
    expect((fileFrame1.params as { name?: string }).name).toBe("raw.png");
    expect(JSON.stringify(fileFrame0.params)).not.toContain("\"at\"");
    expect(JSON.stringify(fileFrame1.params)).not.toContain("\"at\"");

    const readRun = t.submit(input(703, "读取群消息", 10000001));
    reply(socket, (await action(frames, 0, "send_private_msg")).echo);
    expect(await readRun).toEqual({ status: "done" });
    expect(seen.outputs.parent.slice(2, 5).join("\n")).toContain("群聊测试混合发送");
    expect(seen.outputs.parent[4]).toContain("invalid_request");

    const polSnap = await env.REGISTRY.getByName("main").toolPolicy();
    await env.REGISTRY.getByName("main").putToolPolicy({ ...polSnap.value, external: polSnap.value.external.filter(id => id !== "coding") }, polSnap.revision);
    await evictDurableObject(t);

    let extStep = 0;
    let savedTmpPath = "";
    let generatedPath = "";
    const { isMemoryExtractPrompt } = await import("../src/memory/extractor");
    const { isOutboundPrivacyGuardPrompt } = await import("../src/mind/privacy-guard");
    const fauxExt = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    const respondExt: FauxResponseFactory = transcript => {
      fauxExt.setResponses([respondExt]);
      if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isMemoryExtractPrompt(m.content))) return fauxAssistantMessage("[]");
      if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isOutboundPrivacyGuardPrompt(m.content))) return fauxAssistantMessage('{"allow":true}');
      const last = transcript.messages.findLast(m => m.role === "toolResult");
      if (extStep === 0) {
        extStep = 1;
        return fauxAssistantMessage(fauxToolCall("readIM", { action: "media", messageId: "702", kind: "image", ordinal: 1 }), { stopReason: "toolUse" });
      }
      if (extStep === 1 && last?.role === "toolResult") {
        extStep = 2;
        const txt = last.content.filter(b => b.type === "text").map(b => b.text).join("");
        savedTmpPath = (JSON.parse(txt.slice(txt.indexOf("{"))) as { path: string }).path;
        return fauxAssistantMessage(fauxToolCall("codemode", { code: `const r = await tools.generate_image({ prompt: "edit it", images: [${JSON.stringify(savedTmpPath)}] }); text(typeof r === "string" ? r : JSON.stringify(r));` }), { stopReason: "toolUse" });
      }
      if (extStep === 2 && last?.role === "toolResult") {
        extStep = 3;
        const txt = last.content.filter(b => b.type === "text").map(b => b.text).join("");
        generatedPath = (JSON.parse(txt.slice(txt.indexOf("{"))) as { path: string }).path;
        return fauxAssistantMessage([
          fauxToolCall("sendIM", { attachments: [{ path: "r2://home/blocked.txt" }], final: false }),
          fauxToolCall("sendIM", { text: "修好了", attachments: [{ path: generatedPath }], final: true }),
        ], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("done");
    };
    fauxExt.setResponses([respondExt]);
    vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
      const registry = createModels({ credentials });
      registry.setProvider(fauxExt.provider);
      const origGetAuth = registry.getAuth.bind(registry);
      vi.spyOn(registry, "getAuth").mockImplementation((async (target: unknown) => {
        const provider = typeof target === "string" ? target : target && typeof target === "object" && "provider" in target ? target.provider : undefined;
        return provider === CODEX_PROVIDER ? { auth: { apiKey: "tok", baseUrl: CODEX_BASE_URL, headers: {} } } : origGetAuth(target as never);
      }) as typeof registry.getAuth);
      return registry;
    });

    const extRun = t.submit({ ...input(702, "[image] 帮我修图", 10000004, 200000001, true), media: [{ kind: "image", ordinal: 1, file: "in.png" }] });
    reply(socket, (await action(frames, 1, "send_group_msg")).echo);
    expect(await extRun).toEqual({ status: "done" });
    expect(savedTmpPath).toMatch(/^r2:\/\/\.tmp\/\d{13}\/attachments\//);
    expect(generatedPath).toMatch(/^r2:\/\/\.tmp\/\d{13}\/images\//);
    const toolTexts = await rows<{ body: string }>("owner", "SELECT json_extract(record,'$.model[0].content[0].text') body FROM pi_entries WHERE json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolName')='sendIM'");
    expect(toolTexts.some(r => r.body?.includes("permission_denied"))).toBe(true);
    expect(toolTexts.some(r => r.body?.includes("\"status\":\"sent\""))).toBe(true);
  });

  it("aggregates non-sent sendIM receipts without early termination, short-circuits after terminal failure, and rejects empty attachment name", async () => {
    const pngBytes = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
      0, 0, 0, 10, 73, 68, 65, 84, 120, 156, 99, 0, 1, 0, 0, 5, 0, 1, 13, 10, 45, 180, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);
    const extSbx = env.SANDBOX.getByName(`ext:${TEST_GROUP}`);
    await extSbx.writeObject("r2://home/pic.png", pngBytes);
    await extSbx.writeObject("r2://home/note.txt", "TEXT_ATTACHMENT_BODY");

    const aggSteps: Array<{ lastRole: string; resultText: string }> = [];
    let aggPhase = 0;
    const { isMemoryExtractPrompt } = await import("../src/memory/extractor");
    const fauxAgg = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    const respondAgg: FauxResponseFactory = transcript => {
      fauxAgg.setResponses([respondAgg]);
      if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isMemoryExtractPrompt(m.content))) return fauxAssistantMessage("[]");
      const last = transcript.messages.at(-1);
      const resultText = last?.role === "toolResult" ? last.content.filter(b => b.type === "text").map(b => b.text).join("") : "";
      aggSteps.push({ lastRole: last?.role ?? "", resultText });
      if (aggPhase === 0) {
        aggPhase = 1;
        return fauxAssistantMessage(fauxToolCall("sendIM", { attachments: [{ path: "r2://home/pic.png", name: "" }], final: false }), { stopReason: "toolUse" });
      }
      if (aggPhase === 1) {
        aggPhase = 2;
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "queued first", attachments: [{ path: "r2://home/note.txt" }], final: true }), { stopReason: "toolUse" });
      }
      if (aggPhase === 2) {
        aggPhase = 3;
        return fauxAssistantMessage("queued done");
      }
      if (aggPhase === 3) {
        aggPhase = 4;
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "fail short-circuit", attachments: [{ path: "r2://home/note.txt" }, { path: "r2://home/pic.png", as: "file", name: "second.png" }], final: true }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("fail done");
    };
    fauxAgg.setResponses([respondAgg]);
    vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
      const registry = createModels({ credentials });
      registry.setProvider(fauxAgg.provider);
      return registry;
    });
    const deliverSpy = vi.spyOn(BridgeDO.prototype, "deliver");
    deliverSpy
      .mockResolvedValueOnce({ id: "d-agg-queued", state: "queued", payloadHash: "hq", createdAt: Date.now(), updatedAt: Date.now() })
      .mockResolvedValueOnce({ id: "d-agg-sent", state: "sent", messageId: "m-agg-1", payloadHash: "hs", createdAt: Date.now(), updatedAt: Date.now() });

    const t = thread("owner");
    const queuedRun = t.submit(input(704, "测试queued聚合", 10000001, 200000001, true));
    expect(await queuedRun).toEqual({ status: "done" });
    expect(deliverSpy).toHaveBeenCalledTimes(2);
    expect(aggSteps[1]?.lastRole).toBe("toolResult");
    expect(aggSteps[1]?.resultText).toMatch(/minLength|must NOT have fewer than 1|at least 1|Validation failed|invalid/i);
    expect(aggSteps[2]?.lastRole).toBe("toolResult");
    const queuedPayload = JSON.parse(aggSteps[2]!.resultText) as { status: string; receipts: Array<{ status: string }> };
    expect(queuedPayload.status).toBe("queued");
    expect(queuedPayload.receipts.map(r => r.status)).toEqual(["queued", "sent"]);

    deliverSpy.mockClear();
    deliverSpy
      .mockResolvedValueOnce({ id: "d-agg-failed", state: "failed", error: "upload_boom", payloadHash: "hf", createdAt: Date.now(), updatedAt: Date.now() });
    const failRun = t.submit(input(705, "测试failed短路", 10000001, 200000001, true));
    expect(await failRun).toEqual({ status: "done" });
    expect(deliverSpy).toHaveBeenCalledTimes(1);
    expect(aggSteps[4]?.lastRole).toBe("toolResult");
    const failPayload = JSON.parse(aggSteps[4]!.resultText) as { status: string };
    expect(failPayload.status).toBe("failed");

    const aggResults = await rows<{ status: string; body: string }>(
      "owner",
      "SELECT json_extract(record,'$.model[0].details.status') status, json_extract(record,'$.model[0].content[0].text') body FROM pi_entries WHERE json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolName')='sendIM' ORDER BY id DESC LIMIT 3",
    );
    expect(aggResults.some(r => r.status === "queued" && r.body?.includes('"status":"queued"'))).toBe(true);
    expect(aggResults.some(r => r.status === "failed" && r.body?.includes('"status":"failed"'))).toBe(true);
  });

  it("appends scoped QQ status footers for running, background, stopped, and 4000-char replies without affecting Web or cross-channel pushes", async () => {
    const { socket, frames } = await connect(sockets);
    const childGate = gate();
    const { isMemoryExtractPrompt } = await import("../src/memory/extractor");
    const { isOutboundPrivacyGuardPrompt } = await import("../src/mind/privacy-guard");
    const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
    const longText = "长".repeat(3995);
    const respond: FauxResponseFactory = async transcript => {
      faux.setResponses([respond]);
      if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isMemoryExtractPrompt(m.content))) return fauxAssistantMessage("[]");
      if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isOutboundPrivacyGuardPrompt(m.content))) return fauxAssistantMessage('{"allow":true}');
      const isSubagent = transcript.messages.some(m => m.role === "system" && m.sections?.subagent);
      const user = transcript.messages.findLast(m => m.role === "user");
      const userText = typeof user?.content === "string" ? user.content : user?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "";
      const last = transcript.messages.findLast(m => m.role !== "system");
      if (isSubagent) {
        await childGate.promise;
        return fauxAssistantMessage("后台任务完成");
      }
      if (userText.includes("[子 agent 完成]")) {
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "后台汇总结束", final: true }), { stopReason: "toolUse" });
      }
      if (userText.includes("多步私聊")) {
        if (last?.role === "toolResult") {
          return fauxAssistantMessage(fauxToolCall("sendIM", { text: "第二步已完成", final: true }), { stopReason: "toolUse" });
        }
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "第一步处理中", final: false }), { stopReason: "toolUse" });
      }
      if (userText.includes("并行派发背景任务")) {
        return fauxAssistantMessage([
          fauxToolCall("subagent", { action: "spawn", task: "慢速背景子任务", summary: "背景任务" }),
          fauxToolCall("sendIM", { text: "已派给后台", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (userText.includes("群里独立问答")) {
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: "群聊独立完成", final: true }), { stopReason: "toolUse" });
      }
      if (userText.includes("网页跨通道推送")) {
        return fauxAssistantMessage([
          fauxToolCall("sendIM", { text: "跨通道直推正文", target: "qq:private:10000001", final: false }),
          fauxToolCall("sendIM", { text: "网页回执正文", final: true }),
        ], { stopReason: "toolUse" });
      }
      if (userText.includes("超长私聊回复")) {
        return fauxAssistantMessage(fauxToolCall("sendIM", { text: longText, final: true }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(fauxToolCall("sendIM", { text: "默认完成", final: true }), { stopReason: "toolUse" });
    };
    faux.setResponses([respond]);
    vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
      const registry = createModels({ credentials });
      registry.setProvider(faux.provider);
      return registry;
    });

    const t = thread("owner");
    let nextPrivIdx = 0;
    const takePriv = async () => {
      const f = await action(frames, nextPrivIdx++, "send_private_msg");
      reply(socket, f.echo);
      return f.params.message?.map(seg => seg.data.text ?? "").join("") ?? "";
    };

    const multiRun = t.submit(input(810, "多步私聊", 10000001));
    expect(await takePriv()).toBe("第一步处理中\n\n⏳ 状态：运行中");
    expect(await takePriv()).toBe("第二步已完成\n\n✓ 状态：已结束");
    expect(await multiRun).toEqual({ status: "done" });

    const bgRun = t.submit(input(811, "并行派发背景任务", 10000001));
    expect(await takePriv()).toMatch(/^已派给后台\n\n⏳ 状态：后台运行中(?:（1 个子任务）)?$/);
    expect(await bgRun).toEqual({ status: "done" });
    await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM subagents WHERE status='running'")).toHaveLength(1), { timeout: 5_000 });

    const grpRun = t.submit(input(812, "群里独立问答", 10000004, 200000001, true));
    const grpFrame = await action(frames, 0, "send_group_msg");
    reply(socket, grpFrame.echo);
    expect(await grpRun).toEqual({ status: "done" });
    expect(grpFrame.params.message?.map(seg => seg.data.text ?? "").join("") ?? "").toBe("群聊独立完成\n\n✓ 状态：已结束");

    childGate.open();
    expect(await takePriv()).toBe("后台汇总结束\n\n✓ 状态：已结束");
    await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(1), { timeout: 5_000 });

    const webId = crypto.randomUUID();
    await t.submitWeb("owner", webId, "网页跨通道推送");
    expect(await takePriv()).toBe("跨通道直推正文");
    await expect.poll(async () => (await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id=?", `web:${webId}`))[0]?.status, { timeout: 5_000 }).toBe("done");
    expect(await rows<{ text: string }>("owner", "SELECT text FROM web_outputs WHERE input_id=?", `web:${webId}`)).toEqual([{ text: "网页回执正文" }]);

    const longRun = t.submit(input(813, "超长私聊回复", 10000001));
    const deliveredLong = await takePriv();
    expect(await longRun).toEqual({ status: "done" });
    expect(deliveredLong.length).toBeLessThanOrEqual(4000);
    expect(deliveredLong.endsWith("…\n\n✓ 状态：已结束")).toBe(true);
  });

  it("honors chat limit bounds, serves inverted pi_submissions queries across delta/reset, and creates chat and backfill partial indexes", async () => {
    const { socket, frames } = await connect(sockets);
    twoModels([
      { tool: "sendIM", args: { text: "第一轮回复", final: true } },
      { text: "第二轮模型直出答案" },
      { tool: "sendIM", args: { text: "归档后回复", final: true } },
    ], []);

    const t = thread("owner");
    const run1 = t.submit(input(901, "第一轮私聊", 10000001));
    const f1 = await action(frames, 0, "send_private_msg");
    reply(socket, f1.echo);
    expect(await run1).toEqual({ status: "done" });

    const webId1 = crypto.randomUUID();
    await t.submitWeb("owner", webId1, "第二轮网页提问");
    await expect.poll(async () => (await threadView("owner").chatView("owner")).active, { timeout: 8_000 }).toBe(0);

    for (const bad of ["0", "101", "abc", "-1"]) {
      expect((await admin("GET", `/admin/threads/owner/chat?limit=${bad}`)).status).toBe(400);
    }

    const fullRes = await admin("GET", "/admin/threads/owner/chat?limit=10");
    expect(fullRes.status).toBe(200);
    const full = await fullRes.json<{ messages: { id: string; source: string; text: string; at: number }[]; limit: number; revision: number; delta: boolean }>();
    expect(full.limit).toBe(10);
    expect(full.delta).toBe(false);
    expect(full.messages.some(m => m.source === "qq" && m.text.includes("第一轮私聊"))).toBe(true);
    expect(full.messages.some(m => m.source === "qq" && m.text.includes("第一轮回复"))).toBe(true);
    expect(full.messages.some(m => m.source === "web" && m.text === "第二轮网页提问")).toBe(true);
    expect(full.messages.some(m => m.source === "model" && m.text.includes("第二轮模型直出答案"))).toBe(true);

    const limitedRes = await admin("GET", "/admin/threads/owner/chat?limit=2");
    expect(limitedRes.status).toBe(200);
    const limited = await limitedRes.json<{ messages: { id: string; at: number }[]; limit: number }>();
    expect(limited.limit).toBe(2);
    expect(limited.messages).toHaveLength(2);
    expect(limited.messages.map(m => m.id)).toEqual(full.messages.slice(-2).map(m => m.id));

    const lastAt = full.messages.at(-1)!.at;
    const deltaRes = await admin("GET", `/admin/threads/owner/chat?limit=10&after=${lastAt}&revision=${full.revision}&pending=${encodeURIComponent(`web:${webId1}`)}`);
    expect(deltaRes.status).toBe(200);
    const deltaView = await deltaRes.json<{ messages: { id: string }[]; delta: boolean; limit: number }>();
    expect(deltaView.delta).toBe(true);
    expect(deltaView.limit).toBe(10);
    expect(deltaView.messages.some(m => m.id === `web:${webId1}`)).toBe(true);

    const schemaInfo = await runInDurableObject(t, (_i, s) => ({
      indexCount: s.storage.sql.exec<{ n: number }>("SELECT count(*) n FROM sqlite_master WHERE type='index' AND name IN ('chat_pi_sub_entry','chat_pi_sub_answer','chat_pi_entry_kind_id','chat_pi_entry_kind_time','chat_pi_entry_agent_send','inbound_empty_chat_id','inbound_empty_platform_id','subagents_unrevoked')").one().n,
    }));
    expect(schemaInfo).toEqual({ indexCount: 8 });

    await evictDurableObject(t);
    const afterEvict = await threadView("owner").chatView("owner", undefined, 10);
    expect(afterEvict.messages.map(m => m.id)).toEqual(full.messages.map(m => m.id));
    expect(await threadView("owner").subagentList()).toEqual([]);

    vi.spyOn(BridgeDO.prototype, "cancelQueued").mockResolvedValue({ cancelled: 0 });
    expect(await t.resetSession("owner", crypto.randomUUID(), "限额归档")).toMatchObject({ status: "reset", generation: 1 });
    const postResetRun = t.submit(input(902, "归档后新提问", 10000001));
    const f2 = await action(frames, 1, "send_private_msg");
    reply(socket, f2.echo, 90000002);
    expect(await postResetRun).toEqual({ status: "done" });

    const resetView = await threadView("owner").chatView("owner", undefined, 10);
    expect(resetView.messages.some(m => m.text.includes("归档后新提问"))).toBe(true);
    expect(resetView.messages.some(m => m.text.includes("归档后回复"))).toBe(true);
    expect(resetView.messages.some(m => m.text.includes("第一轮私聊"))).toBe(false);
    expect(resetView.messages.some(m => m.text.includes("第二轮模型直出答案"))).toBe(false);

    await evictDurableObject(t);
    const directSteps = [1, 2, 3, 4, 5].map(n => ({ text: `直出回复#${n}` }));
    twoModels(directSteps, []);
    for (let n = 1; n <= 5; n++) {
      await t.submitWeb("owner", crypto.randomUUID(), `直出提问#${n}`);
      await expect.poll(async () => (await threadView("owner").chatView("owner", undefined, 1)).active, { timeout: 8_000 }).toBe(0);
    }
    const latestAnswers = await (await admin("GET", "/admin/threads/owner/chat?limit=2")).json<{ messages: { source: string; text: string }[] }>();
    expect(latestAnswers.messages).toHaveLength(2);
    expect(latestAnswers.messages.some(m => m.source === "model" && m.text.includes("直出回复#5"))).toBe(true);
    const directOnly = await (await admin("GET", "/admin/threads/owner/chat?limit=4")).json<{ messages: { source: string; text: string }[] }>();
    expect(directOnly.messages.filter(m => m.source === "model").map(m => m.text)).toEqual(["直出回复#4", "直出回复#5"]);
    const nanFallback = await threadView("owner").chatView("owner", undefined, Number.NaN);
    expect(nanFallback.limit).toBe(100);
  });
});
