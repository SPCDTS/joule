import { abortAllDurableObjects, createExecutionContext, createScheduledController, env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { threadView } from "../src/admin/read-views";
import { MAINTENANCE_CRON, type MaintenanceJob } from "../src/maintenance";
import { MediaRepository } from "../src/media/repository";
import { beijingUtcMsToLunar } from "../src/shared/lunar";
import { nextFireAt, parseBeijingTime as bj, validateRule } from "../src/schedule/model";
import type { ScheduleRule } from "../src/schedule/model";
import { ThreadDO } from "../src/thread";
import worker from "../src/index";
import { action, adminHealth, connect, input, reply, scriptedModel, TOKEN, twoModels } from "./helpers";

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) try { s.close(); } catch {}
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const directory = () => env.SCHEDULE.getByName("main");
const daily: ScheduleRule = { kind: "rrule", rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=0;BYSECOND=0", dtstart: Date.now() };
async function find(id: string) {
  const s = (await directory().list()).find(item => item.id === id);
  if (!s) throw new Error("schedule_missing");
  return s;
}

describe("schedules, chat tools and maintenance cron", () => {
  it("computes Beijing-time RRULE / at fire times, rejects invalid rules, skips overlap, and pauses on 3 failures", async () => {
    const start = bj("2026-10-29 09:00");
    expect(nextFireAt({ ...daily, dtstart: start }, start)).toBe(bj("2026-10-30 08:00"));
    const weekly: ScheduleRule = { kind: "rrule", rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=7;BYMINUTE=30;BYSECOND=0", dtstart: start };
    expect(nextFireAt(weekly, start)).toBe(bj("2026-10-30 07:30"));
    expect(nextFireAt(weekly, bj("2026-10-30 07:30"))).toBe(bj("2026-11-02 07:30"));
    expect(nextFireAt({ kind: "at", at: bj("2026-10-30 15:00") }, bj("2026-10-30 15:00"))).toBeNull();
    expect(() => validateRule({ kind: "rrule", rrule: "FREQ=MINUTELY;INTERVAL=2", dtstart: start }, start)).toThrow("5 分钟");
    expect(() => validateRule({ kind: "rrule", rrule: "FREQ=DAILY\nRRULE:FREQ=HOURLY", dtstart: start }, start)).toThrow("RRULE 正文");

    const { socket, frames } = await connect(sockets);
    const created = await directory().create({ name: "早报", prompt: "生成早报", conversation: "owner", rule: daily }, "qq:10000001");
    await runInDurableObject(directory(), (_i, s) => { s.storage.sql.exec("UPDATE schedules SET next_fire_at=? WHERE id=?", Date.now() - 1000, created.id); });
    await runDurableObjectAlarm(directory());
    const first = await action(frames, 0, "send_private_msg");
    expect(await directory().runNow(created.id, "qq:10000001")).toMatchObject({ status: "skipped", reason: "overlap" });
    reply(socket, first.echo);
    await expect.poll(async () => (await find(created.id)).runs[0]?.status, { timeout: 10_000 }).toBe("sent");

    // 3 failures -> pause & alert owner once
    const failTask = await directory().create({ name: "总失败", prompt: "x", conversation: "owner", rule: daily }, "qq:10000001");
    const failed = (at: number) => ({ fire_key: `${failTask.id}@${at}`, fire_at: at, status: "failed" as const, reason: "backend_failed" as const, ended_at: Date.now() });
    await directory().recordRun(failTask.id, failed(1));
    await directory().recordRun(failTask.id, failed(2));
    const third = directory().recordRun(failTask.id, failed(3));
    const alert = await action(frames, 1, "send_private_msg");
    expect(alert.params.message?.[0]?.data.text).toContain("「总失败」连续 3 次运行失败");
    reply(socket, alert.echo);
    await third;
    expect(await find(failTask.id)).toMatchObject({ status: "paused", pause_reason: "failures", next_fire_at: null });
  });

  it("exposes schedule/schedule_control to owner and denies non-owner schedule calls on owner session", async () => {
    const seen = scriptedModel([
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.schedule({ action: "create", name: "晨报", prompt: "整理安排", rule: { rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=0;BYSECOND=0" } })));' } },
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.schedule({ action: "list" })));' } },
      { name: "codemode", args: { code: 'try { text(JSON.stringify(await tools.schedule({ action: "create", name: "缺字段" }))); } catch (e) { text(String(e)); }' } },
    ]);
    await env.THREAD.getByName("owner").submit(input(1, "每天八点晨报", 10000001));
    expect(seen.outputs[0]).toContain("晨报");
    expect(seen.outputs[2]).toContain("create 需要字段：prompt、rule");
    expect((await directory().list("owner"))[0]).toMatchObject({ name: "晨报", conversation: "owner" });

    // Non-owner private message in owner session is blocked by turn-level IAM
    await evictDurableObject(env.THREAD.getByName("owner"));
    const denied = scriptedModel([{ name: "codemode", args: { code: 'try { text(JSON.stringify(await tools.schedule({ action: "list" }))); } catch (e) { text(String(e)); }' } }]);
    await env.THREAD.getByName("owner").submit(input(2, "查看定时", 10000003));
    expect(denied.outputs[0]).toContain("external_turn_denied");
  });

  it("denies non-owner schedule creation and runs schedule self-pause on owner thread alongside queued QQ messages", async () => {
    try {
      await directory().create({ name: "越权任务", prompt: "x", conversation: "owner", rule: daily }, "qq:10000003");
      expect.unreachable();
    } catch (e) {
      expect(String(e)).toContain("定时任务仅限主人管理");
    }
    try {
      await directory().create({ name: "非法会话", prompt: "x", conversation: "private:10000003" as "owner", rule: daily }, "qq:10000001");
      expect.unreachable();
    } catch (e) {
      expect(String(e)).toContain("定时任务字段无效");
    }

    const stub = env.THREAD.getByName("owner");
    const seen = scriptedModel([
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.schedule_control({ action: "pause", reason: "任务结束" })));' } },
      { name: "", args: {} },
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.schedule({ action: "list" })));' } },
    ]);
    const created = await directory().create({ name: "自停检查", prompt: "暂停本任务", conversation: "owner", rule: daily }, "admin:web");
    const fireAt = Date.now(), fireKey = `${created.id}@${fireAt}`;
    await directory().recordRun(created.id, { fire_key: fireKey, fire_at: fireAt, status: "queued" });
    await stub.ingest(input(1, "初始化", 10000001));
    await runInDurableObject(stub, (_i, state) => {
      const put = (k: string, kind: string, u: string, body: string) => state.storage.sql.exec(
        "INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,kind,reply_channel,session_generation) VALUES(?,?,?,'10000000',?,?,'queued','private','10000001',?,'qq',(SELECT generation FROM session_state WHERE id=1))",
        k, k, u, body, fireAt, kind);
      put("run_" + fireKey, "schedule", "admin:web", "暂停本任务");
      put("qq-after", "message", "10000001", "列出");
      return state.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(stub);
    await expect.poll(async () => (await find(created.id)).status, { timeout: 8_000 }).toBe("paused");
    await expect.poll(() => seen.outputs[0], { timeout: 8_000 }).toContain("paused");
  });

  it("runs aging, memory consolidation, audit retention, and scheduled maintenance sweep resiliently", async () => {
    const owner = env.THREAD.getByName("owner");
    await owner.stats();
    const DAY = 86_400, now = Date.now();
    await runInDurableObject(owner, async (_i, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run("INSERT INTO events(at, kind, detail) VALUES (?, 'memory_extract', '{}'), (?, 'memory_extract', '{}')", now - 31 * DAY * 1000, now - DAY * 1000);
    });
    const mind = env.MIND.getByName("main");
    await mind.overview();
    await runInDurableObject(mind, (_i, s) => {
      s.storage.sql.exec(
        "INSERT INTO memories(id,domain,visibility,trust,subject,text,subject_person_id,source_thread,author,valid_from,valid_until,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,'active',?,?),(?,?,?,?,?,?,?,?,?,?,NULL,'active',?,?)",
        "dup-1", "owner", "owner_private", "owner_direct", null, "早上喝咖啡", null, "owner", "extractor", null, now - 10_000, now - 10_000,
        "dup-2", "owner", "owner_private", "owner_direct", null, "早上喝咖啡。", null, "owner", "extractor", null, now - 5_000, now - 5_000,
      );
    });
    expect(await owner.maintain({ kind: "consolidate", now })).toMatchObject({ status: "ok", dedup: 1 });
    expect(await owner.maintain({ kind: "retention", now })).toMatchObject({ kind: "retention", events: 1 });

    // Owner schedule creation via unified "owner" actor & web-delivered schedule run count as sent
    const webSched = await directory().create({ name: "Web 晨报", prompt: "生成无QQ晨报", conversation: "owner", rule: daily }, "owner");
    expect(webSched.conversation).toBe("owner");
    scriptedModel([{ name: "send_message", args: { text: "Web 定时完成", final: true } }]);
    const ownerThread = env.THREAD.getByName("owner"), fk = `${webSched.id}@${Date.now()}`;
    await directory().recordRun(webSched.id, { fire_key: fk, fire_at: Date.now(), status: "queued" });
    await ownerThread.submit({
      messageId: `run_${fk}`, selfId: "", userId: "owner", nickname: "定时任务",
      target: { kind: "private", userId: "owner" }, text: "执行无QQ定时", routeText: "执行无QQ定时",
      time: Math.floor(Date.now() / 1000), mentionedSelf: false, replyToId: null, imageCount: 0,
      kind: "schedule", replyChannel: "web", meta: { fireKey: fk },
    });
    await expect.poll(async () => (await ownerThread.scheduleRunOutcome(`run_${fk}`)).sent, { timeout: 8_000 }).toBeGreaterThanOrEqual(1);

    // owner schedule runs with schedule_control + attachment source; legacy group schedules can be paused/deleted by owner
    const { socket: workSock, frames: workFrames } = await connect(sockets);
    const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    const savedImg = await new MediaRepository({ bucket: env.ASSETS, scope: "owner" }).put({ bytes: pngBytes, mime: "image/png", name: "report.png", kind: "image" });
    const workSched = await directory().create({ name: "后台工作流", prompt: "执行后台检查并汇报", conversation: "owner", rule: daily }, "owner");
    await evictDurableObject(ownerThread);
    scriptedModel([
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.schedule_control({ action: "pause", reason: "检查完成自动暂停" })));' } },
      { name: "send_message", args: { text: "后台检查已完成", images: [savedImg.id], final: true } },
    ]);
    expect(await directory().runNow(workSched.id, "owner")).toMatchObject({ status: "queued" });
    const workNotice = await action(workFrames, 0, "send_private_msg");
    expect(JSON.stringify(workNotice.params.message)).toContain("image");
    reply(workSock, workNotice.echo);
    await expect.poll(async () => await find(workSched.id), { timeout: 8_000 }).toMatchObject({ status: "paused", pause_reason: "检查完成自动暂停" });
    await expect.poll(async () => (await find(workSched.id)).runs[0]?.status, { timeout: 8_000 }).toBe("sent");

    const legacyId = crypto.randomUUID();
    await runInDurableObject(directory(), (_i, s) => {
      s.storage.sql.exec(
        "INSERT INTO schedules(id,revision,name,prompt,conversation,rule_json,status,next_fire_at,failures,created_by,created_at,updated_at,fire_count) VALUES(?,1,?,?,?,?,?,?,?,?,?,?,0)",
        legacyId, "旧群任务", "x", "group:200000001", JSON.stringify(daily), "active", null, 0, "qq:10000001", now, now,
      );
    });
    expect((await directory().setStatus(legacyId, "paused", "迁移暂停", "owner")).status).toBe("paused");
    await directory().remove(legacyId, "owner");
    expect((await directory().list()).some(s => s.id === legacyId)).toBe(false);

    // Cron sweeps owner serially and continues through remaining kinds after a single failure
    const maintainSpy = vi.spyOn(ThreadDO.prototype, "maintain").mockImplementationOnce(async () => { throw new Error("synthetic"); });
    const cronNow = bj("2026-10-24 03:30"), ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: MAINTENANCE_CRON, scheduledTime: cronNow }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(maintainSpy.mock.calls.map(([job]: [MaintenanceJob]) => job.kind)).toEqual(["aging", "consolidate", "retention"]);
    expect((await threadView(env, "owner").stats()).maintenance.agingLastRun).toBeNull();
  });

  it("reports schedule health ready for manual pauses and degraded only for abnormal auto-pauses", async () => {
    const manualTask = await directory().create({ name: "手动停用任务", prompt: "test", conversation: "owner", rule: daily }, "admin");
    await directory().setStatus(manualTask.id, "paused", undefined, "admin");
    const customPauseTask = await directory().create({ name: "自主暂停任务", prompt: "test", conversation: "owner", rule: daily }, "owner");
    await directory().setStatus(customPauseTask.id, "paused", "检查完成自动暂停", "owner");

    expect(await directory().status()).toMatchObject({ active: 0, paused: 2, abnormalPaused: 0 });
    expect((await (await adminHealth()).json<{ components: { schedule: string } }>()).components.schedule).toBe("ready");

    const failTask = await directory().create({ name: "异常失败任务", prompt: "fail", conversation: "owner", rule: daily }, "admin");
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      await directory().recordRun(failTask.id, { fire_key: `${failTask.id}@${now + i}`, fire_at: now + i, status: "failed", ended_at: now + i });
    }
    expect(await find(failTask.id)).toMatchObject({ status: "paused", pause_reason: "failures" });
    expect(await directory().status()).toMatchObject({ active: 0, paused: 3, abnormalPaused: 1 });
    expect((await (await adminHealth()).json<{ components: { schedule: string } }>()).components.schedule).toBe("degraded");

    await directory().setStatus(failTask.id, "active", undefined, "admin");
    expect(await directory().status()).toMatchObject({ active: 1, paused: 2, abnormalPaused: 0 });
    expect((await (await adminHealth()).json<{ components: { schedule: string } }>()).components.schedule).toBe("ready");
  });

  it("allows owner schedule_run to read target group context and deliver redacted message to group", async () => {
    const { socket, frames } = await connect(sockets);
    const ownerThread = env.THREAD.getByName("owner");
    await ownerThread.ingest(input(50, "昨日群聊已播报内容", 10000004, 200000001));
    const sched = await directory().create({ name: "群早报", prompt: "读取群历史并发送早报", conversation: "owner", rule: daily }, "qq:10000001");
    const seen = scriptedModel([
      { name: "qq_read", args: { kind: "context", target: "group:200000001" } },
      { name: "send_message", args: { target: "qq:group:200000001", text: "今日早报 sk-test-secret-1234567890abcdef", final: true } },
    ]);

    expect(await directory().runNow(sched.id, "qq:10000001")).toMatchObject({ status: "queued" });
    const frame = await action(frames, 0, "send_group_msg");
    expect(frame.params.group_id).toBe("200000001");
    const sentText = JSON.stringify(frame.params.message);
    expect(sentText).toContain("今日早报");
    expect(sentText).toContain("[已隐藏]");
    expect(sentText).not.toContain("sk-test-secret-1234567890abcdef");
    reply(socket, frame.echo);

    await expect.poll(async () => (await find(sched.id)).runs[0], { timeout: 8_000 }).toMatchObject({ status: "sent", sent: 1 });
    expect(seen.outputs[0]).toContain("昨日群聊已播报内容");
  });

  it("creates, updates, triggers, and completes lunar schedules via tools.schedule, admin HTTP, and ScheduleDO alarm", async () => {
    const seen = scriptedModel([
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.schedule({ action: "create", name: "农历生日", prompt: "祝主人生日快乐", rule: { lunar: { freq: "yearly", month: 8, day: 15, time: "09:00" } } })));' } },
      { name: "codemode", args: { code: 'const list = await tools.schedule({ action: "list" }); const id = list.split(" ")[0]; text(JSON.stringify(await tools.schedule({ action: "update", id, rule: { lunar: { freq: "monthly", day: 1, time: "08:30", leap: "skip" } } })));' } },
    ]);
    await env.THREAD.getByName("owner").submit(input(60, "设置农历任务", 10000001));
    expect(seen.outputs[0]).toContain("每年农历八月十五 09:00");
    expect(seen.outputs[1]).toContain("每月农历初一 08:30（跳过闰月）");

    // Admin HTTP API creates a one-shot lunar schedule and returns 400 for impossible leap month
    const adminEnvObj = { ...env, ADMIN_TOKEN: TOKEN };
    const badRes = await worker.fetch(new Request("https://test.local/admin/schedules", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "非法闰月", prompt: "test", conversation: "owner", rule: { kind: "lunar", freq: "once", year: 2026, month: 6, day: 1, is_leap: true, hour: 9, minute: 0 } }),
    }), adminEnvObj);
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toMatchObject({ error: expect.stringContaining("没有闰六月") });

    const createdRes = await worker.fetch(new Request("https://test.local/admin/schedules", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "元旦过后除夕", prompt: "准备年夜饭", conversation: "owner", rule: { kind: "lunar", freq: "once", year: 2050, month: 1, day: 1, hour: 9, minute: 0 } }),
    }), adminEnvObj);
    expect(createdRes.status).toBe(201);
    const onceSched = await createdRes.json<{ id: string; next_fire_at: number; status: string }>();
    expect(onceSched.status).toBe("active");
    expect(onceSched.next_fire_at).toBe(Date.parse("2050-01-23T09:00:00+08:00"));

    // Firing the due one-shot lunar schedule delivers lunar date context and transitions status to completed
    await evictDurableObject(env.THREAD.getByName("owner"));
    const { socket, frames } = await connect(sockets);
    const fired = scriptedModel([{ name: "send_message", args: { text: "年夜提醒已送达", final: true } }]);
    await runInDurableObject(directory(), (_i, s) => {
      const yesterday = beijingUtcMsToLunar(Date.now() - 86_400_000)!;
      const pastRule = JSON.stringify({ kind: "lunar", freq: "once", year: yesterday.year, month: yesterday.month, day: yesterday.day, ...(yesterday.isLeap ? { is_leap: true } : {}), hour: 9, minute: 0 });
      s.storage.sql.exec("UPDATE schedules SET rule_json = ?, next_fire_at = ? WHERE id = ?", pastRule, Date.now() - 1000, onceSched.id);
    });
    await runDurableObjectAlarm(directory());
    const msg = await action(frames, 0, "send_private_msg");
    reply(socket, msg.echo);
    await expect.poll(async () => (await find(onceSched.id)).status, { timeout: 8_000 }).toBe("completed");
    expect((await find(onceSched.id)).next_fire_at).toBeNull();
    expect(fired.requests[0]?.user).toContain("农历");
  });
});
