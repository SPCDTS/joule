import { env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEST_GROUP,
  admin,
  adminStatus,
  child,
  createSubagentFixture,
  gate,
  idOf,
  input,
  login,
  onlySubagent,
  reports,
  rows,
  sandboxRuntimeFixture,
  seedThreadInput,
  spawn,
  thread,
  threadView,
  twoModels,
  fakeRemote,
} from "./helpers";
import { ModelAlarm } from "../src/models";
import { SandboxDO } from "../src/sandbox/do";
import { SubagentDO } from "../src/subagent/do";
import { reportText } from "../src/subagent/model";
import type { ParentSubagents } from "../src/subagent/parent";
import { ThreadDO } from "../src/thread";
import type { SubagentView } from "../src/subagent/parent";

afterEach(async () => {
  await reset();
  vi.restoreAllMocks();
});

describe("SubagentDO lifecycle, steer, timeout, and read-only views", () => {
  it("spawns, runs, reports back, continues multi-step delegation, and reads history without opening Harness", async () => {
    const ready = gate();
    const { seen, outputs } = twoModels([
      spawn("第一阶段核对", { summary: "核对目标仓库状态" }),
      { text: "已派出" },
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[0]), text: "阶段二：继续追问" } }),
      { text: "已追问" },
      { text: "全部完成" },
    ], [
      { tool: "qq_context", args: {} },
      { text: "阶段一完成", after: ready.promise },
      { text: "阶段二完成" },
    ]);

    expect(await thread("owner").submit(input(1, "启动多步子任务", 10000001))).toEqual({ status: "done" });
    const sub = await onlySubagent("owner");
    await vi.waitFor(() => expect(seen.child).toHaveLength(2), { timeout: 8_000 });

    const subOpenSpy = vi.spyOn(SubagentDO.prototype as unknown as { open(): unknown }, "open");
    const running = await child("owner", sub.id).subagentConversation();
    expect(running?.status).toBe("running");
    expect(subOpenSpy).not.toHaveBeenCalled();

    ready.open();
    const delivered = await reports("owner", 2);
    expect(delivered).toHaveLength(2);
    await expect.poll(async () => (await child("owner", sub.id).status())?.meta.status, { timeout: 5_000 }).toBe("done");
    expect(outputs.parent[1]).toContain("已把消息交给子 agent");
    expect(outputs.parent.join("\n")).not.toContain("agent_child_identity_denied");

    const reportTurn = seen.parent.find(r => r.user.startsWith("[子 agent 完成]"));
    expect(reportTurn?.identity).toContain("可直接调用 subagent(message/steer/spawn)");

    // Read-only admin conversation view & secret redaction without waking execution DOs
    const pat = "ghp_1234567890abcdefghij1234567890";
    expect(reportText("done", "s1", "x".repeat(72) + " " + pat, "ok")).toContain("[令牌已隐藏]");
    const openThreadSpy = vi.spyOn(ThreadDO.prototype as unknown as { open(): unknown }, "open");
    subOpenSpy.mockClear();
    const page = await (await admin("GET", `/admin/subagents/${sub.id}/history?thread=owner`)).json<{ entries: unknown[]; status: string }>();
    expect(page.status).toBe("done");
    expect(page.entries.length).toBeGreaterThan(0);
    expect(openThreadSpy).not.toHaveBeenCalled();
    expect(subOpenSpy).not.toHaveBeenCalled();
    openThreadSpy.mockRestore();
    subOpenSpy.mockRestore();
  });

  it("validates mode=steer bounds, persists when_busy=steer, and wakes an idle child normally", async () => {
    const { seen, outputs } = twoModels([
      spawn("任务一", { mode: "steer" }),
      spawn("任务一"),
      { text: "已派出" },
      { text: "收到首次汇报" },
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[1]), text: "切模型", mode: "steer", model: { provider: "faux", id: "test" } } }),
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[1]), text: "改为只检查 B", mode: "steer" } }),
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
    expect(seen.child.some(r => r.user.includes("改为只检查 B"))).toBe(true);
  });

  it("cancels timed-out subagent on parent alarm and exposes admin subagents list", async () => {
    const hold = gate();
    twoModels([spawn("超时任务", { timeoutMs: 1000 })], [{ text: "迟到结果", after: hold.promise }]);
    const group = TEST_GROUP;
    try {
      expect(await thread(group).submit(input(1, "派个慢的", 10000003, 200000001, true))).toEqual({ status: "done" });
      const sub = await onlySubagent(group);

      await rows(group, "UPDATE subagents SET deadline=? WHERE id=?", Date.now() - 1, sub.id);
      await runDurableObjectAlarm(thread(group));
      expect((await threadView(group).subagentList())[0]?.status).toBe("timeout");

      const [report] = await reports(group, 1);
      expect(report?.text).toMatch(/^\[子 agent 超时\] id=/);
      const list = await (await admin("GET", `/admin/threads/${group}/subagents`)).json<SubagentView[]>();
      expect(list[0]?.id).toBe(sub.id);
    } finally {
      hold.open();
    }
  });

  it("dispatches ModelAlarm on first line of SubagentDO.alarm() and drops legacy admin_projection triggers/tables", async () => {
    const sub = child("owner", "22222222-2222-4222-8222-222222222222");
    await runInDurableObject(sub, async (_i, s) => {
      s.storage.sql.exec("CREATE TABLE IF NOT EXISTS inbox (request_id TEXT PRIMARY KEY, text TEXT NOT NULL, received_at INTEGER NOT NULL, status TEXT NOT NULL); CREATE TABLE IF NOT EXISTS admin_projection_tables (name TEXT PRIMARY KEY); INSERT OR IGNORE INTO admin_projection_tables VALUES ('inbox'); CREATE TRIGGER IF NOT EXISTS admin_projection_inbox_insert AFTER INSERT ON inbox BEGIN SELECT 1; END;");
      await s.storage.setAlarm(Date.now() + 60_000);
    });
    const dispatchSpy = vi.spyOn(ModelAlarm.prototype, "dispatch");
    expect(await runDurableObjectAlarm(sub)).toBe(true);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    await runInDurableObject(sub, (_i, s) => {
      expect(s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'admin_projection_%'").toArray()).toEqual([]);
    });
  });
});

describe("subagent sandbox coding, MCP scoping, and isolation", () => {
  it("delegates coding + r2:// files, scopes MCP per child, revokes on inbound.revoked, and isolates group members", async () => {
    fakeRemote();
    await login();
    const group = TEST_GROUP;
    const ownerSandbox = (await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").list("owner")).assignedSandboxId;
    const targets: string[] = [];

    // Install fake sandbox runtime for group sandbox
    await runInDurableObject(env.SANDBOX.getByName(group), instance => {
      const host = sandboxRuntimeFixture();
      Object.assign((instance as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, {
        runtime: host.client,
        runtimeReady: host.ready,
        resetRuntime: host.reset,
      });
    });
    const runSpy = vi.spyOn(SandboxDO.prototype, "run").mockImplementation(async function (this: SandboxDO, req) {
      targets.push((this as unknown as { ctx: DurableObjectState }).ctx.id.toString());
      if (req.operation.kind === "exec") return { status: "committed", result: { stdout: "sandbox-ok", stderr: "", code: 0, timedOut: false, truncated: false } };
      return { status: "committed", result: { bytes: 4 } };
    });

    const revokeGate = gate();
    const { outputs } = twoModels([
      spawn("越权沙箱检查", { sandboxId: ownerSandbox }),
      spawn("受限 MCP 与编码", { mcpTools: [] }),
      { text: "已派出" },
      spawn("全能力并检查撤销"),
      { text: "已续派" },
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[1]), text: "成员 B 越权插话" } }),
      { text: "已拦截" },
    ], [
      { tool: "codemode", args: { code: 'text(JSON.stringify(ALL_TOOLS.map(t=>t.name))); text(await tools.bash({command:"pwd",timeout:120})); text(JSON.stringify(await tools.r2_write({key:"out.txt",content:"ok"})));' } },
      { text: "子 1 完成" },
      { tool: "codemode", args: { code: 'text(JSON.stringify(ALL_TOOLS.map(t=>t.name))); text(await tools.bash({command:"id"}));' } },
      { tool: "codemode", after: revokeGate.promise, args: { code: 'text(await tools.bash({command:"after-revoke"}));' } },
      { text: "子 2 完成" },
    ]);

    // Owner MCP works on owner thread; first test group member spawn isolation & denied owner sandboxId
    expect(await thread(group).submit(input(1, "群内多步编码", 10000003, 200000001, true))).toEqual({ status: "done" });
    expect(outputs.parent[0]).toContain("sandbox_not_assigned");

    await vi.waitFor(() => expect(outputs.child.length).toBeGreaterThanOrEqual(2), { timeout: 8_000 });
    expect(outputs.child[0]).not.toContain("mcp_notion_");
    expect(outputs.child[0]).toContain("sandbox-ok");
    expect(outputs.child[0]).toContain("r2://out.txt");
    expect(new TextDecoder().decode(await env.SANDBOX.getByName(group).readObject("r2://out.txt"))).toBe("ok");

    // Revoking source inbound immediately denies child coding access and ignores subsequent reports
    await rows(group, "UPDATE inbound SET revoked=1 WHERE kind='message'");
    revokeGate.open();
    await expect.poll(() => outputs.child.at(-1), { timeout: 5_000 }).toContain("denied");
    expect(await reports(group, 1)).toHaveLength(1);
    expect(runSpy).toHaveBeenCalled();
    expect(targets.every(t => t === env.SANDBOX.idFromName(group).toString())).toBe(true);

    // Another member cannot message/hijack member 10000003's child
    await rows(group, "UPDATE inbound SET revoked=0 WHERE kind='message'");
    expect(await thread(group).submit(input(2, "换成员插话", 10000004, 200000001, true))).toEqual({ status: "done" });
    expect(outputs.parent.at(-1)).toContain("agent_child_identity_denied");
  });

  it("blocks stale remote or missing sandbox IDs for subagentCoding", async () => {
    twoModels([spawn("历史任务"), { text: "已派出" }], [{ text: "完成" }]);
    await thread("owner").submit(input(1, "分配任务", 10000001));
    await reports("owner", 1);

    const sub = await onlySubagent("owner");
    const fakeOldId = "sbx:" + "a".repeat(64);
    const [{ origin_json }] = await rows<{ origin_json: string }>("owner", "SELECT origin_json FROM subagents WHERE id=?", sub.id);
    const patched = JSON.parse(origin_json);
    patched.capabilities = { ...patched.capabilities, sandboxId: fakeOldId };
    await rows("owner", "UPDATE subagents SET origin_json=? WHERE id=?", JSON.stringify(patched), sub.id);

    const runSpy = vi.spyOn(SandboxDO.prototype, "run");
    const res = await runInDurableObject(thread("owner"), i => i.subagentCoding(sub.id, { kind: "read", operationId: "test", path: "file" }));
    expect(res.isError).toBe(true);
    expect(runSpy).not.toHaveBeenCalled();
  });

  it("ThreadDO.stop() revokes all inbound & subagents, blocks all child surfaces, and fails closed on missing sourceInputId", async () => {
    const hold = gate();
    try {
      const { outputs } = twoModels(
        [spawn("已完成子任务"), { text: "已派出1" }, { text: "收到1" }, spawn("运行中子任务"), { text: "已派出2" }],
        [{ text: "子任务完成" }, { text: "运行中子任务完成", after: hold.promise }],
      );
      await thread("owner").submit(input(1, "派出第一个", 10000001));
      await reports("owner", 1);
      const doneId = idOf(outputs.parent[0]);
      expect(await thread("owner").agentChildAllowed(doneId)).toBe(true);

      await thread("owner").submit(input(2, "派出第二个", 10000001));
      const runRows = await rows<{ id: string }>("owner", "SELECT id FROM subagents WHERE status='running'");
      expect(runRows).toHaveLength(1);
      const runningId = runRows[0]!.id;

      // Seed unrevoked failed inbound + failed subagent to prove stop() revokes all unrevoked rows
      const failedSubId = "33333333-3333-4333-8333-333333333333";
      await createSubagentFixture("owner", { cid: failedSubId, withSource: true });
      await rows("owner", "UPDATE subagents SET status='failed' WHERE id=?", failedSubId);
      await rows("owner", "INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES('failed-in','fi','10000001','10000000','失败输入',?,'failed','private','10000001','主','','message','qq',0)", Date.now());

      await thread("owner").stop();
      expect(await rows<{ revoked: number }>("owner", "SELECT revoked FROM subagents WHERE id IN (?,?,?) ORDER BY id", doneId, runningId, failedSubId)).toEqual([{ revoked: 1 }, { revoked: 1 }, { revoked: 1 }]);
      expect(await rows<{ revoked: number }>("owner", "SELECT revoked FROM inbound WHERE message_id='failed-in'")).toEqual([{ revoked: 1 }]);

      expect(await thread("owner").agentChildAllowed(runningId)).toBe(false);
      expect(await thread("owner").agentChildAllowed(doneId)).toBe(false);
      expect(await thread("owner").validateSubagentAccess(runningId)).toBeUndefined();
      expect(await thread("owner").validateSubagentAccess(doneId)).toBeUndefined();
      await expect((async () => await thread("owner").agentChildNarrow(runningId))()).rejects.toThrow("agent_session_revoked");
      await expect((async () => await thread("owner").agentChildWake(doneId))()).rejects.toThrow("agent_session_revoked");
      await expect((async () => await thread("owner").subagentImportFile(doneId, `r2://agent-files/${"0".repeat(64)}/1-a.txt`, new Uint8Array([1])))()).rejects.toThrow("delegation_denied");
      await expect((async () => await thread("owner").subagentContext(runningId, { query: "测试" }))()).rejects.toThrow("subagent_unknown");
      expect(await thread("owner").subagentMemory(runningId, { query: "测试" })).toMatchObject({ error: true });

      const caller = {
        identity: { turn: "message" as const, as: { userId: "10000001", nickname: "主", owner: true } },
        origin: { sourceInputId: "10000000:private::10000001:1", generation: 0, target: { kind: "private" as const, userId: "10000001" }, selfId: "10000000", scopeName: "私聊" },
      };
      await runInDurableObject(thread("owner"), async i => {
        const host = i as unknown as {
          subagentHost: { subagentAccess(id: string, completed?: boolean): Promise<unknown>; subagentReport(report: unknown): Promise<string> };
          subagents: ParentSubagents;
        };
        expect(await host.subagentHost.subagentReport({ subagentId: doneId, requestId: "r-stop", text: "late", outcome: "done", state: { status: "done", version: 9 }, identity: { turn: "subagent", as: { userId: "10000001", nickname: "主", owner: true } } })).toBe("ignored");
        expect(await host.subagentHost.subagentAccess(doneId, true)).toBeUndefined();
        expect(await host.subagents.message(caller, doneId, "追问", "seed-msg")).toMatchObject({ error: true });
        expect(await host.subagents.setModel(caller, doneId, { provider: "faux", id: "test" }, "seed-mdl")).toMatchObject({ error: true });
      });

      // Missing origin.sourceInputId fails closed immediately AND ThreadDO.initialize() revokes legacy rows on reload
      const missingSrcId = "44444444-4444-4444-8444-444444444444";
      await seedThreadInput("owner", 10000001, 9);
      await createSubagentFixture("owner", { cid: missingSrcId, withSource: false });
      await runInDurableObject(thread("owner"), async i => {
        const host = (i as unknown as { subagentHost: { subagentAccess(id: string, completed?: boolean): Promise<unknown> }; subagents: ParentSubagents });
        expect(await host.subagentHost.subagentAccess(missingSrcId, true)).toBeUndefined();
        expect(await host.subagents.message(caller, missingSrcId, "无源追问", "seed-ns")).toMatchObject({ error: true });
      });
      await runInDurableObject(thread("owner"), async i => {
        const t = i as unknown as { initialized?: Promise<void>; initialize(): Promise<void> };
        t.initialized = undefined;
        await t.initialize();
      });
      expect(await rows<{ revoked: number }>("owner", "SELECT revoked FROM subagents WHERE id=?", missingSrcId)).toEqual([{ revoked: 1 }]);

      // Enqueueing a fresh input after stop keeps revoked=0 intact
      await rows("owner", "INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES('fresh-after-stop','fas','10000001','10000000','新输入',?,'queued','private','10000001','主','','message','qq',0)", Date.now());
      expect(await rows<{ revoked: number }>("owner", "SELECT revoked FROM inbound WHERE message_id='fresh-after-stop'")).toEqual([{ revoked: 0 }]);
    } finally {
      hold.open();
    }
  });
});
