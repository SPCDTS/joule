import { env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEST_GROUP,
  TOKEN,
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
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry } from "@earendil-works/pi-durable";
import { Check } from "typebox/value";
import { installDelegatedCapabilities } from "../src/mcp/delegated";
import { workspaceExecutionEnv } from "../src/sandbox/execution-env";
import { deriveLayerfsBranchId, isValidLayerfsBranchName, isValidLayerfsCommitOrBranchRef, isValidLayerfsCommitRef } from "../src/sandbox/layerfs-identity";
import { SandboxToolCreateSchema } from "../src/sandbox/resources";
import { sha256Hex } from "../src/shared/hash";
import { createSubagentCapabilityHost } from "../src/mcp/delegated";
import { ModelAlarm } from "../src/models";
import { toolNames } from "../src/mcp/config";
import { SandboxError } from "../src/sandbox/client";
import { SandboxDO } from "../src/sandbox/do";
import { WorkspaceManager } from "../src/sandbox/workspace";
import { defaultSandboxLifecyclePolicy } from "../src/sandbox/lifecycle";
import { CloudflareWorkspaceResourcesDO, defaultSandboxId } from "../src/sandbox/resources";
import { SubagentDO } from "../src/subagent/do";
import { PROGRESS_NUDGE_MS, STALL_THRESHOLD_MS, WATCH_INTERVAL_MS, reportText } from "../src/subagent/model";
import { ThreadSubagentRuntime } from "../src/thread/subagent";
import type { ParentSubagents } from "../src/subagent/parent";
import { ThreadDO } from "../src/thread";
import type { SubagentView } from "../src/subagent/parent";
import worker from "../src/index";

afterEach(async () => {
  await reset();
  vi.restoreAllMocks();
});


describe("SubagentDO lifecycle, steer, timeout, and read-only views", () => {
  it("批量回收先校验整批参数和权限，单项抛错后继续执行", async () => {
    await seedThreadInput("owner");
    await runInDurableObject(thread("owner"), async (inst, state) => {
      const { subagents, subagentHost } = inst as unknown as { subagents: ParentSubagents; subagentHost: ThreadSubagentRuntime };
      const reclaim = vi.spyOn(subagentHost, "reclaimSubagentWorkspace");
      const [id, second] = [crypto.randomUUID(), crypto.randomUUID()];
      const makeTool = (owner: boolean, external = false) => subagents.tool(async () => ({
        identity: { turn: "message", as: { userId: "10000001", owner, nickname: "" } },
        origin: { target: { kind: "private", userId: "10000001" }, selfId: "1", scopeName: "", domain: external ? "external" : "owner" },
      }), async () => ({ provider: "faux", id: "test" }));
      const tool = makeTool(true);
      const api = { conversationId: "conv:batch", taskId: "batch" } as unknown as Parameters<typeof tool.execute>[1];
      const ctx = {} as Parameters<typeof tool.execute>[2];
      const args = { action: "reclaim" as const, ids: [id, second] };
      expect(Check(tool.parameters, args)).toBe(true);
      for (const ids of [[], [id, id], ["bad"], Array.from({ length: 17 }, () => crypto.randomUUID())]) {
        expect(Check(tool.parameters, { ...args, ids })).toBe(false);
        expect((await tool.execute({ ...args, ids }, api, ctx)).isError).toBe(true);
      }
      expect((await tool.execute({ ...args, id }, api, ctx)).isError).toBe(true);
      expect((await tool.execute({ action: "reclaim" }, api, ctx)).isError).toBe(true);
      expect((await tool.execute({ ...args, action: "list" }, api, ctx)).isError).toBe(true);
      for (const blocked of [makeTool(false), makeTool(true, true)]) {
        expect((await blocked.execute(args, api, ctx)).isError).toBe(true);
      }
      expect(reclaim).not.toHaveBeenCalled();
      reclaim.mockRejectedValueOnce(new Error("private_failure"));
      const res = await tool.execute(args, api, ctx);
      expect(res.isError).toBe(true);
      expect(res.details).toMatchObject({ total: 2, failed: 2, items: [{ id, ok: false }, { id: second, ok: false }] });
      expect(JSON.stringify(res)).not.toContain("private_failure");
      const audit = state.storage.sql.exec<{ detail: string }>("SELECT detail FROM events WHERE kind='subagent_reclaim'").one();
      expect(JSON.parse(audit.detail)).toMatchObject({ id: second, status: "failed", timing: { historyQueueWaitMs: 0, totalMs: expect.any(Number) } });
    });
  });

  it("spawns, runs, reports back, continues multi-step delegation, and reads history without opening Harness", async () => {
    const ready = gate();
    const { seen, outputs } = twoModels([
      spawn("第一阶段核对", { summary: "核对目标仓库状态" }),
      { text: "已派出" },
      outs => ({ tool: "subagent", args: { action: "message", id: idOf(outs[0]), text: "阶段二：继续追问" } }),
      { text: "已追问" },
      { text: "全部完成" },
    ], [
      { tool: "readIM", args: { action: "history" } },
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
    try {
      expect(await thread("owner").submit(input(1, "派个慢的", 10000001))).toEqual({ status: "done" });
      const sub = await onlySubagent("owner");

      await rows("owner", "UPDATE subagents SET deadline=? WHERE id=?", Date.now() - 1, sub.id);
      await runDurableObjectAlarm(thread("owner"));
      expect((await threadView("owner").subagentList())[0]?.status).toBe("timeout");

      const [report] = await reports("owner", 1);
      expect(report?.text).toMatch(/^\[子 agent 超时\] id=/);
      const list = await (await admin("GET", `/admin/threads/owner/subagents`)).json<SubagentView[]>();
      expect(list[0]?.id).toBe(sub.id);
    } finally {
      hold.open();
    }
  });

  it("includes final web notification turns in initial dispatch turn trace for both normal completion and timeout", async () => {
    const hold = gate();
    twoModels([
      spawn("正常完成的网页只读子任务", { summary: "正常完成轨迹验证" }),
      { tool: "sendIM", args: { text: "已派出正常子任务", final: true } },
      { tool: "sendIM", args: { text: "正常结果已交付：42", final: true } },
      spawn("短期限超时网页只读子任务", { summary: "超时轨迹验证", timeoutMs: 1000 }),
      { tool: "sendIM", args: { text: "已派出限时子任务", final: true } },
      { tool: "sendIM", args: { text: "超时结果已交付：任务超时已取消", final: true } },
    ], [
      { tool: "readIM", args: { action: "history" } },
      { text: "子任务核对答案 42" },
      { text: "迟到的子任务回答", after: hold.promise },
    ]);

    try {
      // 1) Normal completion from web chat
      const webReq1 = crypto.randomUUID();
      await thread("owner").submitWeb("owner", webReq1, "请派只读子任务并等完成后告知结果");
      await vi.waitFor(async () => {
        const chat = await threadView("owner").chatView("owner");
        expect(chat.messages.some(m => m.source === "web" && m.role === "assistant" && m.text.includes("正常结果已交付：42"))).toBe(true);
      }, { timeout: 10_000 });

      const sub1 = await onlySubagent("owner");
      const [turn1Row] = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE message_id=?", `web:${webReq1}`);
      const [report1Row] = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE message_id=?", `subagent-report:${sub1.id}:task`);
      expect(turn1Row?.turn_id).toMatch(/^turn:/);
      expect(report1Row?.turn_id).toMatch(/^turn:/);
      expect(report1Row!.turn_id).not.toBe(turn1Row!.turn_id);

      let sendTool1Id = "";
      await vi.waitFor(async () => {
        const trace = await (await admin("GET", `/admin/threads/owner/trace?turn=${encodeURIComponent(turn1Row!.turn_id)}`)).json<{
          observations: { id: string; kind: string; actor: string; turn: string; label: string; dispatch: string }[];
        }>();
        const hasChild = trace.observations.some(o => o.actor === sub1.id);
        const sendObs = trace.observations.find(o => o.kind === "tool" && o.actor === "thread" && o.turn === report1Row!.turn_id && o.label === "sendIM");
        expect(hasChild).toBe(true);
        expect(sendObs).toBeDefined();
        sendTool1Id = sendObs!.id;
      }, { timeout: 5_000 });
      const tool1Detail = await (await admin("GET", `/admin/tools/${sendTool1Id}`)).json<{ arguments?: { text: string } }>();
      expect(tool1Detail.arguments?.text).toContain("正常结果已交付：42");

      // 2) Short-deadline timeout from web chat
      const webReq2 = crypto.randomUUID();
      await thread("owner").submitWeb("owner", webReq2, "请派一个短期限只读子任务并在超时后告知结果");
      await vi.waitFor(async () => {
        const chat = await threadView("owner").chatView("owner");
        expect(chat.messages.some(m => m.source === "web" && m.role === "assistant" && m.text.includes("已派出限时子任务"))).toBe(true);
      }, { timeout: 10_000 });
      const sub2 = (await threadView("owner").subagentList()).find(s => s.id !== sub1.id)!;
      expect(sub2.status).toBe("running");
      await vi.waitFor(async () => {
        const reqs = await env.REQUESTS.getByName("main").list({ since: 0, until: Date.now() + 60_000, thread: "owner", actor: sub2.id, limit: 10 });
        expect(reqs.requests.length).toBeGreaterThan(0);
      }, { timeout: 5_000 });

      await rows("owner", "UPDATE subagents SET deadline=? WHERE id=?", Date.now() - 1, sub2.id);
      await runDurableObjectAlarm(thread("owner"));
      await vi.waitFor(async () => {
        const list = await (await admin("GET", "/admin/threads/owner/subagents")).json<SubagentView[]>();
        expect(list.find(s => s.id === sub2.id)?.status).toBe("timeout");
        const chat = await threadView("owner").chatView("owner");
        expect(chat.messages.some(m => m.source === "web" && m.role === "assistant" && m.text.includes("超时结果已交付：任务超时已取消"))).toBe(true);
      }, { timeout: 10_000 });

      const [turn2Row] = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE message_id=?", `web:${webReq2}`);
      const sub2Prefix = `subagent-report:${sub2.id}:timeout@`;
      const [timeoutRow] = await rows<{ message_id: string; turn_id: string }>("owner", "SELECT message_id, turn_id FROM inbound WHERE message_id >= ? AND message_id < ?", sub2Prefix, `subagent-report:${sub2.id}:timeoutA`);
      expect(turn2Row?.turn_id).toMatch(/^turn:/);
      expect(timeoutRow?.turn_id).toMatch(/^turn:/);
      expect(timeoutRow!.turn_id).not.toBe(turn2Row!.turn_id);

      let sendTool2Id = "";
      await vi.waitFor(async () => {
        const trace = await (await admin("GET", `/admin/threads/owner/trace?turn=${encodeURIComponent(turn2Row!.turn_id)}`)).json<{
          observations: { id: string; kind: string; actor: string; turn: string; label: string; dispatch: string }[];
        }>();
        const hasChild = trace.observations.some(o => o.actor === sub2.id);
        const sendObs = trace.observations.find(o => o.kind === "tool" && o.actor === "thread" && o.turn === timeoutRow!.turn_id && o.label === "sendIM");
        expect(hasChild).toBe(true);
        expect(sendObs?.dispatch).toBe(timeoutRow!.message_id);
        sendTool2Id = sendObs!.id;
      }, { timeout: 5_000 });
      const tool2Detail = await (await admin("GET", `/admin/tools/${sendTool2Id}`)).json<{ arguments?: { text: string } }>();
      expect(tool2Detail.arguments?.text).toContain("超时结果已交付：任务超时已取消");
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
  it("delegates coding + r2:// files, scopes MCP per child, revokes on inbound.revoked, and denies group subagents", async () => {
    fakeRemote();
    await login();
    const group = TEST_GROUP;
    const targets: string[] = [];

    await runInDurableObject(env.SANDBOX.getByName("owner"), instance => {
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
      spawn("群越权检查"),
      { text: "群无子任务权" },
      spawn("受限 MCP 与编码", { mcpTools: [] }),
      { text: "已派出" },
      spawn("全能力并检查撤销"),
      { text: "已续派" },
    ], [
      { tool: "codemode", args: { code: 'text(JSON.stringify(ALL_TOOLS.map(t=>t.name))); text(await tools.bash({command:"pwd",timeout:120})); text(JSON.stringify(await tools.write({path:"r2://out.txt",content:"ok"})));' } },
      { text: "子 1 完成" },
      { tool: "codemode", args: { code: 'text(JSON.stringify(ALL_TOOLS.map(t=>t.name))); text(await tools.bash({command:"id"}));' } },
      { tool: "codemode", after: revokeGate.promise, args: { code: 'text(await tools.bash({command:"after-revoke"}));' } },
      { text: "子 2 完成" },
    ]);

    // When subagent capability is toggled off for external, non-owner group message on owner session is blocked by toolPolicy
    const initPolicy = await env.REGISTRY.getByName("main").toolPolicy();
    const narrowed = await env.REGISTRY.getByName("main").putToolPolicy({ ...initPolicy.value, external: initPolicy.value.external.filter(id => id !== "subagent") }, initPolicy.revision);
    expect(await thread("owner").submit(input(1, "群内尝试派子任务", 10000003, 200000001, true))).toEqual({ status: "done" });
    expect(outputs.parent[0]).toContain("external_turn_denied");
    if (narrowed.ok) await env.REGISTRY.getByName("main").putToolPolicy(initPolicy.defaults, narrowed.current.revision);

    // Owner thread delegates coding + r2:// files and restricts MCP tools per child
    expect(await thread("owner").submit(input(1, "多步编码", 10000001))).toEqual({ status: "done" });
    await vi.waitFor(() => expect(outputs.child.length).toBeGreaterThanOrEqual(2), { timeout: 8_000 });
    expect(outputs.child[0]).not.toContain("mcp_notion_");
    expect(outputs.child[0]).toContain("sandbox-ok");
    expect(outputs.child[0]).toContain("r2://out.txt");
    expect(new TextDecoder().decode(await env.SANDBOX.getByName("owner").readObject("r2://out.txt"))).toBe("ok");

    // Revoking source inbound immediately denies child coding access and ignores subsequent reports
    await rows("owner", "UPDATE inbound SET revoked=1 WHERE kind='message'");
    revokeGate.open();
    await expect.poll(() => outputs.child.at(-1), { timeout: 5_000 }).toContain("denied");
    expect(await reports("owner", 1)).toHaveLength(1);
    expect(runSpy).toHaveBeenCalled();
    expect(targets.every(t => t === env.SANDBOX.idFromName("owner").toString())).toBe(true);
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

  it("ThreadDO.stop() revokes all inbound & subagents and blocks all child surfaces", async () => {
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

      await rows("owner", "INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES('fresh-after-stop','fas','10000001','10000000','新输入',?,'queued','private','10000001','主','','message','qq',0)", Date.now());
      expect(await rows<{ revoked: number }>("owner", "SELECT revoked FROM inbound WHERE message_id='fresh-after-stop'")).toEqual([{ revoked: 0 }]);
    } finally {
      hold.open();
    }
  });

  it("fails closed on missing origin.sourceInputId and revokes legacy rows on ThreadDO.initialize()", async () => {
    const caller = {
      identity: { turn: "message" as const, as: { userId: "10000001", nickname: "主", owner: true } },
      origin: { sourceInputId: "10000000:private::10000001:1", generation: 0, target: { kind: "private" as const, userId: "10000001" }, selfId: "10000000", scopeName: "私聊" },
    };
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
  });

  it("exposes live tool activity in status()/list and drives progress nudge, milestone reset, and stall detection via alarm", async () => {
    const toolGate = gate();
    const stallHold = gate();
    const ctxSpy = vi.spyOn(ThreadSubagentRuntime.prototype, "subagentContext").mockImplementation(async () => {
      await toolGate.promise;
      return "上下文片段";
    });
    const { seen, outputs } = twoModels([
      spawn("长耗时测试任务", { summary: "核对实时进度与看门狗" }),
      { text: "已派出" },
      { tool: "subagent", args: { action: "list" } },
      { text: "已查实时列表" },
      { text: "已同步进度" },
      { text: "收到阶段通信" },
      { text: "收到最终汇报" },
      spawn("停滞检测任务"),
      { text: "已派出停滞测试" },
      { text: "收到停滞告警" },
    ], [
      { tool: "readIM", args: { action: "history" }, progress: "【进度】正在核对上下文快照" },
      { tool: "agent_send", args: { to: "owner", text: "阶段一已完成，继续下一阶段" } },
      { text: "任务最终完成" },
      { text: "不会返回", after: stallHold.promise },
    ]);

    try {
      expect(await thread("owner").submit(input(1, "启动长耗时任务", 10000001))).toEqual({ status: "done" });
      const sub = await onlySubagent("owner");
      await vi.waitFor(() => expect(ctxSpy).toHaveBeenCalledTimes(1), { timeout: 8_000 });

      const subOpenSpy = vi.spyOn(SubagentDO.prototype as unknown as { open(): unknown }, "open");
      const liveStatus = await child("owner", sub.id).status();
      expect(subOpenSpy).not.toHaveBeenCalled();
      expect(liveStatus?.live?.phase).toBe("tool");
      expect(liveStatus?.live?.toolName).toBe("readIM");
      expect(liveStatus?.live?.toolStartedAt).toBeTypeOf("number");
      subOpenSpy.mockRestore();

      expect(await thread("owner").submit(input(2, "啥进度", 10000001))).toEqual({ status: "done" });
      const listOut = outputs.parent.find(o => o.includes("当前阶段：执行工具 readIM"));
      expect(listOut).toBeDefined();
      expect(listOut).toContain("最近活动：");

      // 1) Alive child silent past PROGRESS_NUDGE_MS -> parent wakes with [子 agent 进度巡检] and cools down
      const now = Date.now();
      await rows("owner", "UPDATE subagents SET created_at=?, last_progress_at=?, last_watch_at=? WHERE id=?", now - PROGRESS_NUDGE_MS - 1_000, now - PROGRESS_NUDGE_MS - 1_000, now - WATCH_INTERVAL_MS - 1_000, sub.id);
      await runDurableObjectAlarm(thread("owner"));
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND status='done'")).toHaveLength(1), { timeout: 8_000 });
      const firstWatch = (await rows<{ text: string }>("owner", "SELECT text FROM inbound WHERE kind='subagent' ORDER BY rowid"))[0]!;
      expect(firstWatch.text).toMatch(/^\[子 agent 进度巡检\] id=/);
      expect(firstWatch.text).toContain("执行工具 readIM");

      // Immediate second checkWatch within cooldown does not duplicate alert
      await rows("owner", "UPDATE subagents SET last_watch_at=? WHERE id=?", now - WATCH_INTERVAL_MS - 1_000, sub.id);
      await runDurableObjectAlarm(thread("owner"));
      expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent'")).toHaveLength(1);

      // 2) Child sends milestone via agent_send -> updates last_progress_at and parent receives stage communication
      const beforeMilestone = Date.now();
      await rows("owner", "UPDATE subagents SET last_progress_at=? WHERE id=?", beforeMilestone - 10_000, sub.id);
      toolGate.open();
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='agent' AND status='done'")).toHaveLength(1), { timeout: 8_000 });
      const stageTurn = seen.parent.find(s => s.user.includes("阶段一已完成，继续下一阶段"));
      expect(stageTurn?.identity).toContain("sendIM");
      const afterMilestone = (await rows<{ last_progress_at: number | null }>("owner", "SELECT last_progress_at FROM subagents WHERE id=?", sub.id))[0]!;
      expect(afterMilestone.last_progress_at).toBeGreaterThanOrEqual(beforeMilestone);

      await reports("owner", 2);

      const persistedLive = await runInDurableObject(child("owner", sub.id), async inst => {
        const s = inst as unknown as { liveStatsLoaded: boolean; liveStats: { modelCalls: number; toolCalls: number }; status(): Promise<{ live?: { modelCalls?: number; toolCalls?: number; lastToolName?: string; lastToolAt?: number } } | undefined> };
        s.liveStatsLoaded = false;
        s.liveStats = { modelCalls: 0, toolCalls: 0 };
        return (await s.status())?.live;
      });
      expect(persistedLive?.modelCalls).toBeGreaterThanOrEqual(2);
      expect(persistedLive?.toolCalls).toBeGreaterThanOrEqual(2);
      expect(persistedLive?.lastToolName).toBe("agent_send");
      expect(persistedLive?.lastToolAt).toBeTypeOf("number");

      // 3) Hung child inactive >= STALL_THRESHOLD_MS -> triggers [子 agent 疑似停滞]
      expect(await thread("owner").submit(input(3, "派出可能卡死的任务", 10000001))).toEqual({ status: "done" });
      const runningRows = await rows<{ id: string }>("owner", "SELECT id FROM subagents WHERE status='running'");
      expect(runningRows).toHaveLength(1);
      const stuckId = runningRows[0]!.id;
      await vi.waitFor(async () => expect((await child("owner", stuckId).status())?.live?.phase).toBe("model"), { timeout: 5_000 });

      const staleAt = Date.now() - STALL_THRESHOLD_MS - 5_000;
      await runInDurableObject(child("owner", stuckId), (inst, state) => {
        (inst as unknown as { lastEventAt: number }).lastEventAt = staleAt;
        const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key='subagent'").one().value);
        state.storage.sql.exec("UPDATE meta SET value=? WHERE key='subagent'", JSON.stringify({ ...meta, createdAt: staleAt, activityAt: staleAt }));
      });
      await rows("owner", "UPDATE subagents SET created_at=?, last_progress_at=?, last_watch_at=? WHERE id=?", staleAt, staleAt, staleAt, stuckId);
      await runDurableObjectAlarm(thread("owner"));
      await vi.waitFor(async () => expect(await rows("owner", "SELECT 1 FROM inbound WHERE kind='subagent' AND text LIKE '[子 agent 疑似停滞]%' AND status='done'")).toHaveLength(1), { timeout: 8_000 });

      // Revoked source inbound causes checkWatch() to mark running child revoked=1 and clear nextWatch()
      await rows("owner", "UPDATE inbound SET revoked=1 WHERE kind='message'");
      await rows("owner", "UPDATE subagents SET last_watch_at=? WHERE id=?", staleAt, stuckId);
      await runDurableObjectAlarm(thread("owner"));
      expect(await rows<{ revoked: number }>("owner", "SELECT revoked FROM subagents WHERE id=?", stuckId)).toEqual([{ revoked: 1 }]);
      const nextWatchAt = await runInDurableObject(thread("owner"), i => (i as unknown as { subagents: ParentSubagents }).subagents.nextWatch());
      expect(nextWatchAt).toBeUndefined();
    } finally {
      toolGate.open();
      stallHold.open();
    }
  });

  it("allows allowlisted external QQ to spawn isolated ext:<scope> subagents with filtered mind_recall and blocks owner files", async () => {
    await env.MIND.getByName("main").remember({
      domain: "owner", visibility: "owner_private", trust: "owner_direct",
      text: "OWNER_PRIVATE_SECRET_MEMORY", sourceThread: "owner", author: "owner",
    });
    await env.MIND.getByName("main").remember({
      domain: "self", visibility: "public_self", trust: "owner_direct",
      text: "PUBLIC_SELF_BOT_FACT", sourceThread: "owner", author: "owner",
    });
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
    await env.SANDBOX.getByName("owner").writeFile("/workspace/owner-only-sub.txt", "SECRET_IN_OWNER_SANDBOX");

    const { outputs } = twoModels([
      spawn("外部群隔离调研与写入", { summary: "外部隔离子任务测试" }),
      { text: "已派出隔离子任务" },
      { text: "外部主回合总结完成" },
    ], [
      { tool: "mind_recall", args: {} },
      { tool: "codemode", args: { code: 'let out = ""; try { out += await tools.read({ path: "owner-only-sub.txt" }); } catch (e) { out += String(e); } await tools.write({ path: "ext-sub.txt", content: "FROM_EXT_SUBAGENT" }); text(out);' } },
      { text: "子任务隔离验证结束" },
    ]);

    expect(await thread("owner").submit(input(50, "请派子任务查公开记忆和写隔离文件", 10000004, 200000001, true))).toEqual({ status: "done" });
    await reports("owner", 1);

    const childMem = outputs.child[0] ?? "";
    expect(childMem).toContain("PUBLIC_SELF_BOT_FACT");
    expect(childMem).not.toContain("OWNER_PRIVATE_SECRET_MEMORY");
    expect(outputs.child[1] ?? "").not.toContain("SECRET_IN_OWNER_SANDBOX");

    const extBytes = (await env.SANDBOX.getByName(`ext:${TEST_GROUP}`).readBlob("/workspace/ext-sub.txt")).bytes;
    expect(new TextDecoder().decode(extBytes)).toBe("FROM_EXT_SUBAGENT");
    const ownerReadExt = await env.SANDBOX.getByName("owner").run({ operationId: "verify-no-leak-sub", operation: { kind: "read", path: "/workspace/ext-sub.txt" } });
    expect(JSON.stringify(ownerReadExt)).not.toContain("FROM_EXT_SUBAGENT");
  });

  it("allows owner autonomous subagents to invoke allowed MCP tools when mcp_tools is enabled and blocks them when disabled", async () => {
    const remote = fakeRemote();
    await login();
    const reg = env.REGISTRY.getByName("main");
    const notion = (await reg.mcpServersList()).find(s => s.server.id === "notion")!;
    await reg.mcpServerActivate("notion", notion.revision, { allow: ["notion-search", "notion-fetch"], readOnly: ["notion-search"] });

    const { outputs } = twoModels([
      spawn("自主 MCP 子任务", { summary: "核对自主子任务继承已启用 MCP 工具" }),
      { text: "已派出自主子任务" },
      { text: "自主汇总完成" },
      spawn("禁用 MCP 后的自主子任务", { summary: "核对关闭 mcp_tools 后子任务无 MCP" }),
      { text: "已派出第二次自主子任务" },
      { text: "第二次自主汇总完成" },
    ], [
      { tool: "codemode", args: { code: 'const names = ALL_TOOLS.map(t => t.name); const ft = names.find(n => n.includes("notion_fetch")); const res = ft ? await tools[ft]({}) : null; text(JSON.stringify({ names, res }));' } },
      { text: "子任务已完成 MCP 查询" },
      { tool: "codemode", args: { code: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } },
      { text: "子任务无 MCP 工具" },
    ]);

    expect(await thread("owner").deliverAutonomous({ messageId: "schedule:sub-mcp:1", text: "派一个子任务查 MCP" })).toBe("accepted");
    await reports("owner", 1);

    const first = outputs.child[0] ?? "";
    expect(first).toContain("mcp_notion_notion_search");
    expect(first).toContain("notion_fetch");
    expect(first).toContain("service-result:{}");
    expect(remote.state.calls).toBe(1);

    const pol = await reg.toolPolicy();
    const disabled = await reg.putToolPolicy({ ...pol.value, background: pol.value.background.filter(x => x !== "mcp_tools") }, pol.revision);
    expect(disabled.ok).toBe(true);
    await runInDurableObject(thread("owner"), i => {
      (i as unknown as { toolPolicyCache?: unknown }).toolPolicyCache = undefined;
    });

    expect(await thread("owner").deliverAutonomous({ messageId: "schedule:sub-mcp:2", text: "关闭 MCP 后再派子任务" })).toBe("accepted");
    await reports("owner", 2);

    const second = outputs.child[1] ?? "";
    expect(second).not.toContain("mcp_notion_notion_search");
    expect(second).not.toContain("notion_fetch");
    expect(remote.state.calls).toBe(1);
  });

  it("exposes r2_list to coding subagents without waking container and isolates external ext:<scope> and cross-workspace access", async () => {
    await env.SANDBOX.getByName("owner").writeObject("inbox-notes/doc-x19.txt", "内容A");
    await env.SANDBOX.getByName("owner").writeObject("inbox-notes/备注.md", "内容B");
    await env.SANDBOX.getByName("owner").writeObject("inbox-notes-2/other.txt", "无关");
    await env.SANDBOX.getByName("group:200000001").writeObject("group-secret.txt", "群文件");
    await env.SANDBOX.getByName(`ext:${TEST_GROUP}`).writeObject("notes/ext-item.txt", "外部子任务文件");

    const runSpy = vi.spyOn(SandboxDO.prototype, "run");
    const { outputs } = twoModels([
      spawn("清点子任务 r2 目录"),
      { text: "已派出" },
      { text: "主人汇总完成" },
      spawn("外部隔离子任务 r2 目录"),
      { text: "已派出外部" },
      { text: "外部汇总完成" },
    ], [
      {
        tool: "codemode",
        args: {
          code: [
            'const hasR2List = ALL_TOOLS.some(t => t.name === "r2_list");',
            'const listed = await tools.r2_list({ prefix: "inbox-notes/" });',
            'const bodies = await Promise.all(listed.files.map(f => tools.read({ path: f.path })));',
            'const r2Bodies = await Promise.all(listed.files.map(f => tools.read({ path: f.path })));',
            'let dirErr = "", wsErr = "", sbxErr = "";',
            'try { await tools.read({ path: "r2://inbox-notes/" }); } catch (e) { dirErr = String(e); }',
            'try { await tools.r2_list({ workspace: "qq:group:200000001" }); } catch (e) { wsErr = String(e); }',
            'try { await tools.r2_list({ sandboxId: "sbx:11111111-1111-4111-8111-111111111111" }); } catch (e) { sbxErr = String(e); }',
            'text(JSON.stringify({ hasR2List, keys: listed.files.map(f => f.key), texts: bodies.map(b => JSON.parse(b.text).result.text), r2Texts: r2Bodies.map(b => JSON.parse(b.text).result.text), dirErr, wsErr, sbxErr }));',
          ].join("\n"),
        },
      },
      { text: "主人子任务清点完成" },
      {
        tool: "codemode",
        args: {
          code: [
            'const listed = await tools.r2_list({});',
            'let wsErr = "";',
            'try { await tools.r2_list({ workspace: "qq:group:200000001" }); } catch (e) { wsErr = String(e); }',
            'text(JSON.stringify({ keys: listed.files.map(f => f.key), wsErr }));',
          ].join("\n"),
        },
      },
      { text: "外部子任务清点完成" },
    ]);

    expect(await thread("owner").submit(input(701, "派子任务清点 inbox-notes/", 10000001))).toEqual({ status: "done" });
    await reports("owner", 1);
    const ownerChildOut = JSON.parse(outputs.child[0]!.slice(outputs.child[0]!.indexOf("{"), outputs.child[0]!.lastIndexOf("}") + 1)) as {
      hasR2List: boolean;
      keys: string[];
      texts: string[];
      r2Texts: string[];
      dirErr: string;
      wsErr: string;
      sbxErr: string;
    };
    expect(ownerChildOut.hasR2List).toBe(true);
    expect(ownerChildOut.keys).toEqual(["inbox-notes/doc-x19.txt", "inbox-notes/备注.md"]);
    expect(ownerChildOut.texts).toEqual(["内容A", "内容B"]);
    expect(ownerChildOut.r2Texts).toEqual(["内容A", "内容B"]);
    expect(ownerChildOut.dirErr).toContain("is_directory");
    expect(ownerChildOut.dirErr).toContain("r2_list");
    expect(ownerChildOut.wsErr).toBe("Error: permission_denied");
    expect(ownerChildOut.sbxErr).toBe("Error: permission_denied");

    expect(await thread("owner").submit(input(702, "外部群派子任务列目录", 10000004, 200000001, true))).toEqual({ status: "done" });
    await reports("owner", 2);
    const extChildOut = JSON.parse(outputs.child[1]!.slice(outputs.child[1]!.indexOf("{"), outputs.child[1]!.lastIndexOf("}") + 1)) as {
      keys: string[];
      wsErr: string;
    };
    expect(extChildOut).toEqual({ keys: ["notes/ext-item.txt"], wsErr: "Error: permission_denied" });
    expect(runSpy).not.toHaveBeenCalled();
  });

  it("allows owner-trusted coding subagent to issue own-workspace r2_transfer_link and blocks cross-workspace, readOnly upload, and disabled background policy", async () => {
    await env.SANDBOX.getByName("owner").writeObject("sub-dl/data.txt", "sub-secret");
    const { outputs } = twoModels([
      spawn("子任务直传测试"),
      { text: "已派出" },
      { text: "完成" },
      spawn("后台禁用策略子任务直传"),
      { text: "已派出后台" },
      { text: "后台完成" },
    ], [
      {
        tool: "codemode",
        args: {
          code: [
            'const up = await tools.r2_transfer_link({ direction: "upload", path: "r2://sub-up/item.txt" });',
            'const down = await tools.r2_transfer_link({ direction: "download", path: "r2://sub-dl/data.txt" });',
            'let wsErr = "", sbxErr = "";',
            'try { await tools.r2_transfer_link({ direction: "download", workspace: "qq:group:200000001", path: "r2://a.txt" }); } catch (e) { wsErr = String(e); }',
            'try { await tools.r2_transfer_link({ direction: "upload", sandboxId: "sbx:11111111-1111-4111-8111-111111111111" }); } catch (e) { sbxErr = String(e); }',
            'text(JSON.stringify({ up, down, wsErr, sbxErr }));',
          ].join("\n"),
        },
      },
      { text: "子任务完成" },
      {
        tool: "codemode",
        args: {
          code: [
            'let bgErr = "";',
            'try { await tools.r2_transfer_link({ direction: "download", path: "r2://sub-dl/data.txt" }); } catch (e) { bgErr = String(e); }',
            'text(JSON.stringify({ bgErr }));',
          ].join("\n"),
        },
      },
      { text: "后台子任务完成" },
    ]);

    expect(await thread("owner").submit(input(711, "派子任务测试直传", 10000001))).toEqual({ status: "done" });
    await reports("owner", 1);
    expect(outputs.child[0]).toContain("sub-up/item.txt");
    const out = JSON.parse(outputs.child[0]!.slice(outputs.child[0]!.indexOf("{"), outputs.child[0]!.lastIndexOf("}") + 1)) as {
      up: { url: string; path: string };
      down: { url: string; bytes: number };
      wsErr: string;
      sbxErr: string;
    };
    expect(out.up.path).toBe("r2://sub-up/item.txt");
    expect(out.down.bytes).toBe(10);
    expect(out.wsErr).toBe("Error: permission_denied");
    expect(out.sbxErr).toBe("Error: permission_denied");

    const ownerChildId = (await onlySubagent("owner")).id;
    const audits = await runInDurableObject(thread("owner"), (_inst, state) =>
      state.storage.sql.exec<{ detail: string }>("SELECT detail FROM events WHERE kind='r2_transfer_link' ORDER BY rowid").toArray().map(r => JSON.parse(r.detail) as { direction: string; path: string; subagentId?: string }),
    );
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ direction: "upload", path: "r2://sub-up/item.txt", subagentId: ownerChildId }),
      expect.objectContaining({ direction: "download", path: "r2://sub-dl/data.txt", subagentId: ownerChildId }),
    ]));

    await runInDurableObject(thread("owner"), (_inst, state) => {
      const row = state.storage.sql.exec<{ origin_json: string }>("SELECT origin_json FROM subagents WHERE id=?", ownerChildId).one();
      const origin = JSON.parse(row.origin_json) as { capabilities: { coding: boolean; readOnly?: boolean } };
      origin.capabilities.readOnly = true;
      state.storage.sql.exec("UPDATE subagents SET status='running', ended_at=NULL, origin_json=? WHERE id=?", JSON.stringify(origin), ownerChildId);
    });
    let roErr = "";
    try {
      await thread("owner").subagentTransferLink(ownerChildId, { direction: "upload", path: "r2://ro-up.txt" });
    } catch (error) {
      roErr = error instanceof Error ? error.message : String(error);
    }
    expect(roErr).toContain("readonly_workspace");
    expect((await thread("owner").subagentTransferLink(ownerChildId, { direction: "download", path: "r2://sub-dl/data.txt" })).bytes).toBe(10);
    await runInDurableObject(thread("owner"), (_inst, state) => {
      state.storage.sql.exec("UPDATE subagents SET status='done', ended_at=? WHERE id=?", Date.now(), ownerChildId);
    });

    const pol = await env.REGISTRY.getByName("main").toolPolicy();
    await env.REGISTRY.getByName("main").putToolPolicy({ ...pol.value, background: pol.value.background.filter(id => id !== "r2_transfer") }, pol.revision);
    expect(await thread("owner").deliverAutonomous({ messageId: "schedule:r2-transfer:1", text: "后台派子任务直传" })).toBe("accepted");
    await reports("owner", 2);
    const bgOut = JSON.parse(outputs.child[1]!.slice(outputs.child[1]!.indexOf("{"), outputs.child[1]!.lastIndexOf("}") + 1)) as { bgErr: string };
    expect(bgOut.bgErr).toBe("Error: permission_denied");
  });

  it("distinguishes subagent workspace_setup_failed, persistence_failed, and operation_unknown without rpc_failed masking", async () => {
    const hold = gate();
    try {
      twoModels([spawn("子任务异常分类验证"), { text: "已派出" }], [{ text: "子任务完成", after: hold.promise }]);
      expect(await thread("owner").submit(input(703, "派子任务验证错误处理", 10000001))).toEqual({ status: "done" });
      const sub = await onlySubagent("owner");

      const setupPayload = {
        failedStep: "connect",
        lastCompletedStep: "machine",
        errorClass: "cli_unavailable",
        connectionStep: "transport",
        exitCode: 125,
        ms: 410,
        steps: [
          { step: "prepare", status: "ok", ms: 2 },
          { step: "home", status: "ok", ms: 5 },
          { step: "machine", status: "ok", ms: 10 },
          { step: "connect", status: "failed", ms: 393 },
        ],
      };

      const unknownCommitIssues = {
        stage: "commit_cli" as const,
        errorClass: "oom_killed" as const,
        oomKilled: true,
        exitCode: 137,
        ms: 10824,
      };
      const quotaCommitIssues = {
        stage: "commit_cli" as const,
        errorClass: "quota_exceeded" as const,
        cliCode: "Capacity" as const,
        cliPhase: "publish" as const,
        quotaRejected: 3,
        exitCode: 125,
        ms: 2100,
      };

      const runSpy = vi.spyOn(SandboxDO.prototype, "run")
        .mockRejectedValueOnce(new Error(`workspace_setup_failed:${JSON.stringify(setupPayload)}`))
        .mockResolvedValueOnce({ status: "failed", error: "persistence_failed" })
        .mockResolvedValueOnce({ status: "unknown", operationId: `sub:${sub.id}:op-unknown` })
        .mockResolvedValueOnce({ status: "failed", error: "workspace_quota", issues: quotaCommitIssues })
        .mockResolvedValueOnce({ status: "unknown", operationId: `sub:${sub.id}:op-unknown-commit`, issues: unknownCommitIssues });

      const setupRes = await runInDurableObject(thread("owner"), i => i.subagentCoding(sub.id, { kind: "exec", operationId: "op-setup", command: "echo hi", timeoutMs: 60_000 }));
      expect(setupRes.isError).toBe(true);
      const setupText = (setupRes.output ?? []).map(b => b.type === "text" ? b.text : "").join("");
      expect(setupText).toContain("workspace_setup_failed");
      expect(setupText).toContain("命令尚未执行");
      expect(setupText).toContain("步骤=connect");
      expect(setupText).toContain("最后完成=machine");
      expect(setupText).toContain("连接阶段=transport");
      expect(setupText).not.toContain("rpc_failed");
      expect(setupText).not.toContain("命令已执行");

      const persistRes = await runInDurableObject(thread("owner"), i => i.subagentCoding(sub.id, { kind: "exec", operationId: "op-persist", command: "echo hi", timeoutMs: 60_000 }));
      expect(persistRes.isError).toBe(true);
      const persistText = (persistRes.output ?? []).map(b => b.type === "text" ? b.text : "").join("");
      expect(persistText).toContain("persistence_failed");
      expect(persistText).toContain("命令已执行，但持久化失败");

      const unknownRes = await runInDurableObject(thread("owner"), i => i.subagentCoding(sub.id, { kind: "exec", operationId: "op-unknown", command: "echo hi", timeoutMs: 60_000 }));
      expect(unknownRes.isError).toBe(true);
      const unknownText = (unknownRes.output ?? []).map(b => b.type === "text" ? b.text : "").join("");
      expect(unknownText).toContain("operation_unknown");
      expect(unknownText).toContain("命令执行状态未知");
      expect(unknownText).toContain("不要盲目重试有副作用的命令");

      const quotaRes = await runInDurableObject(thread("owner"), i => i.subagentCoding(sub.id, { kind: "exec", operationId: "op-quota", command: "echo hi", timeoutMs: 60_000 }));
      expect(quotaRes.isError).toBe(true);
      const quotaText = (quotaRes.output ?? []).map(b => b.type === "text" ? b.text : "").join("");
      expect(quotaText).toContain("workspace_quota");
      expect(quotaText).toContain("配额或容量上限拒绝提交");
      expect(quotaText).toContain("配额拒绝=3");

      const unknownCommitRes = await runInDurableObject(thread("owner"), i => i.subagentCoding(sub.id, { kind: "exec", operationId: "op-unknown-commit", command: "echo hi", timeoutMs: 60_000 }));
      expect(unknownCommitRes.isError).toBe(true);
      const unknownCommitText = (unknownCommitRes.output ?? []).map(b => b.type === "text" ? b.text : "").join("");
      expect(unknownCommitText).toContain("operation_unknown");
      expect(unknownCommitText).toContain("工作区提交结果未知");
      expect(unknownCommitText).toContain("OOM=true");
      expect(unknownCommitText).toContain("退出码=137");
      expect(runSpy).toHaveBeenCalledTimes(5);

      const logRes = await admin("GET", "/admin/logs?subsystem=sandbox&limit=20");
      expect(logRes.status).toBe(200);
      const logs = ((await logRes.json()) as { logs: Array<{ event: string; level?: string; code?: string; actor?: string; detail?: Record<string, unknown> }> }).logs;
      expect(logs.some(l => l.event === "sandbox_tool_failed" && l.actor === sub.id && l.detail?.failedStep === "connect" && l.detail?.connectionStep === "transport")).toBe(true);
      expect(logs.some(l => l.event === "sandbox_tool_failed" && l.level === "warn" && l.code === "workspace_quota" && l.actor === sub.id && l.detail?.commitErrorClass === "quota_exceeded" && l.detail?.quotaRejected === 3)).toBe(true);
      expect(logs.some(l => l.event === "sandbox_tool_failed" && l.level === "error" && l.code === "operation_unknown" && l.actor === sub.id && l.detail?.commitErrorClass === "oom_killed" && l.detail?.oomKilled === true)).toBe(true);

      hold.open();
      await reports("owner", 1);
    } finally {
      hold.open();
    }
  });

  it("prewarms explicit coding subagent workspace non-blockingly, skips non-coding subagents, and cancels on cancelSubagent", async () => {
    const childHold = gate();
    const extHold = gate();
    try {
      const reg = env.REGISTRY.getByName("main");
      const opsSnap = await reg.opsSettings();
      const policy = defaultSandboxLifecyclePolicy();
      policy.prewarm.enabled = true;
      await reg.putOpsSettings({ ...opsSnap.value, sandbox: policy }, opsSnap.revision);

      const polSnap = await reg.toolPolicy();
      await reg.putToolPolicy({
        ...polSnap.value,
        external: polSnap.value.external.filter(c => c !== "coding"),
      }, polSnap.revision);

      const res = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create("owner", "op-sub-pw-1", { label: "pw-pool" });
      const prewarmCalls: Array<{ threadId?: string; turnId?: string; reason?: string }> = [];
      const prewarmSpy = vi.spyOn(SandboxDO.prototype, "prewarm").mockImplementation(async arg => {
        prewarmCalls.push(arg ?? {});
        return { status: "warmed" as const, mode: "mounted" as const };
      });
      const cancelSpy = vi.spyOn(SandboxDO.prototype, "cancelPrewarm").mockResolvedValue({ cancelled: true, reset: true });

      twoModels([
        { tool: "subagent", args: { action: "spawn", task: "在工作区跑检查", summary: "带明确工作区子任务", sandboxId: res.id } },
        { text: "已派出编码子任务" },
        { tool: "subagent", args: { action: "spawn", task: "纯聊天总结", summary: "外部只读子任务" } },
        { text: "已派出只读子任务" },
      ], [
        { text: "编码完成", after: childHold.promise },
        { text: "总结完成", after: extHold.promise },
      ]);

      expect(await thread("owner").submit(input(704, "派带明确 sandboxId 的编码子任务", 10000001))).toEqual({ status: "done" });
      const codingSub = await onlySubagent("owner");
      await vi.waitFor(() => expect(prewarmCalls.length).toBe(1), { timeout: 5_000 });
      expect(prewarmCalls[0]).toMatchObject({ threadId: `owner:sub:${codingSub.id}`, turnId: `sub:${codingSub.id}`, reason: "subagent_targeted" });

      expect(await runInDurableObject(thread("owner"), i => i.cancelSubagent(codingSub.id))).toBe("cancelled");
      await vi.waitFor(() => expect(cancelSpy).toHaveBeenCalled(), { timeout: 3_000 });
      childHold.open();

      // External non-coding subagent must never dispatch prewarm
      expect(await thread("owner").submit(input(705, "外部成员派普通总结子任务", 10000004, 200000001, true))).toEqual({ status: "done" });
      extHold.open();
      await reports("owner", 1);
      expect(prewarmSpy).toHaveBeenCalledTimes(1);
    } finally {
      childHold.open();
      extHold.open();
    }
  });

  it("preserves parent lifecycle turn authority after cancelling the watched child while keeping child and revoked-source access denied", async () => {
    const hold = gate();
    const { outputs } = twoModels([
      spawn("待取消的长任务", { summary: "测试巡检取消后重派" }),
      { text: "已派出待取消任务" },
      outs => ({ tool: "subagent", args: { action: "cancel", id: idOf(outs[0]) } }),
      { tool: "subagent", args: { action: "spawn", task: "重试子任务", summary: "取消后同轮重派" } },
      { tool: "sendIM", args: { text: "已取消旧子任务并重派重试", final: true } },
      { text: "巡检处理完毕" },
      { text: "重试结果已收到" },
    ], [
      { text: "不会完成", after: hold.promise },
      { text: "重试子任务完成" },
    ]);

    try {
      const webReq = crypto.randomUUID();
      await thread("owner").submitWeb("owner", webReq, "启动待取消子任务");
      await vi.waitFor(async () => {
        expect(await threadView("owner").subagentList()).toHaveLength(1);
      }, { timeout: 8_000 });
      const firstSub = await onlySubagent("owner");
      await vi.waitFor(async () => expect((await child("owner", firstSub.id).status())?.live?.phase).toBe("model"), { timeout: 8_000 });

      const now = Date.now();
      await rows(
        "owner",
        "UPDATE subagents SET created_at=?, last_progress_at=?, last_watch_at=? WHERE id=?",
        now - PROGRESS_NUDGE_MS - 1_000,
        now - PROGRESS_NUDGE_MS - 1_000,
        now - WATCH_INTERVAL_MS - 1_000,
        firstSub.id,
      );
      await runDurableObjectAlarm(thread("owner"));

      await vi.waitFor(async () => {
        const watchRows = await rows<{ status: string }>(
          "owner",
          "SELECT status FROM inbound WHERE kind='subagent' AND message_id=?",
          `subagent-report:${firstSub.id}:watch-progress@1`,
        );
        expect(watchRows[0]?.status).toBe("done");
      }, { timeout: 10_000 });

      const joined = outputs.parent.join("\n");
      expect(joined).not.toContain("principal_denied");
      expect(joined).not.toContain("permission_denied");
      expect(joined).toContain("已取消");
      expect(joined).toContain("已派出子 agent");

      const allSubs = await rows<{ id: string; status: string; revoked: number }>("owner", "SELECT id, status, revoked FROM subagents ORDER BY created_at ASC");
      expect(allSubs).toHaveLength(2);
      expect(allSubs[0]).toMatchObject({ id: firstSub.id, status: "cancelled", revoked: 1 });
      const retrySub = allSubs[1]!;

      await vi.waitFor(async () => {
        const chat = await threadView("owner").chatView("owner");
        expect(chat.messages.some(m => m.source === "web" && m.role === "assistant" && m.text.includes("已取消旧子任务并重派重试"))).toBe(true);
      }, { timeout: 8_000 });

      await vi.waitFor(async () => {
        const row = await rows<{ status: string }>("owner", "SELECT status FROM subagents WHERE id=?", retrySub.id);
        expect(row[0]?.status).toBe("done");
      }, { timeout: 8_000 });

      expect(await thread("owner").validateSubagentAccess(firstSub.id)).toBeUndefined();
      await expect((async () => await thread("owner").subagentContext(firstSub.id, { query: "测试" }))()).rejects.toThrow("subagent_unknown");

      await runInDurableObject(thread("owner"), async (i, s) => {
        const host = i as unknown as {
          subagentHost: { subagentAccess(id: string, completed?: boolean, includeLifecycle?: boolean): Promise<unknown> };
          policy: { codingPrincipalForInput(input: unknown): Promise<unknown> };
        };
        const watchRow = s.storage.sql.exec("SELECT * FROM inbound WHERE message_id=?", `subagent-report:${firstSub.id}:watch-progress@1`).one();
        expect(await host.subagentHost.subagentAccess(firstSub.id, true)).toBeUndefined();
        expect(await host.subagentHost.subagentAccess(firstSub.id, true, true)).toBeDefined();
        expect(await host.policy.codingPrincipalForInput(watchRow)).toBeDefined();

        s.storage.sql.exec("UPDATE inbound SET revoked=1 WHERE message_id=?", `web:${webReq}`);
        expect(await host.subagentHost.subagentAccess(firstSub.id, true, true)).toBeUndefined();
        expect(await host.policy.codingPrincipalForInput(watchRow)).toBeUndefined();
      });
    } finally {
      hold.open();
    }
  });

  it("runs durable tools.sleep inside SubagentDO codemode via DO alarm onWake without waking SandboxDO", async () => {
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const { outputs } = twoModels([
      spawn("在 codemode 内调用 tools.sleep"),
      { text: "已派出休眠子任务" },
      { text: "子任务已完成" },
    ], [
      { tool: "codemode", args: { code: "const r = await tools.sleep({ ms: 25 }); text(JSON.stringify(r));" } },
      outs => ({ text: `child-slept:${outs[0] ?? ""}` }),
    ]);

    expect(await thread("owner").submit(input(11, "子任务持久休眠测试", 10000001))).toEqual({ status: "done" });
    const sub = await onlySubagent("owner");
    const delivered = await reports("owner", 1);
    expect(delivered).toHaveLength(1);
    await expect.poll(async () => (await child("owner", sub.id).status())?.meta.status, { timeout: 5_000 }).toBe("done");

    const childOut = outputs.child.join("\n");
    const match = /\{[^{}]*"sleptMs"[^{}]*\}/.exec(childOut);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![0]!) as { sleptMs: number; until: number };
    expect(parsed.sleptMs).toBeGreaterThanOrEqual(15);
    expect(parsed.sleptMs).toBeLessThan(5_000);
    expect(parsed.until).toBeGreaterThan(0);
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("detects live pi_tasks after eviction and clears runtime_wake when a cancelled subagent handles alarm", async () => {
    twoModels([
      spawn("在 codemode 内调用长休眠以便测试取消清理"),
      { text: "已派出长休眠子任务" },
      { text: "收到取消" },
    ], [
      { tool: "codemode", args: { code: "const r = await tools.sleep({ ms: 30000 }); text(JSON.stringify(r));" } },
      outs => ({ text: `child-long-slept:${outs[0] ?? ""}` }),
    ]);

    expect(await thread("owner").submit(input(12, "子任务取消清理 pi_tasks 测试", 10000001))).toEqual({ status: "done" });
    const sub = await onlySubagent("owner");

    await expect.poll(async () => runInDurableObject(child("owner", sub.id), async (_inst, s) => {
      const hasTable = s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_tasks'").toArray().length > 0;
      const liveCount = hasTable
        ? s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_tasks WHERE status!='terminal'").one().n
        : 0;
      const wakeAt = await s.storage.get<number>("runtime_wake");
      return liveCount > 0 && wakeAt !== undefined;
    }), { timeout: 5_000 }).toBe(true);

    const detectedAfterEviction = await runInDurableObject(child("owner", sub.id), async inst => {
      const s = inst as unknown as {
        runtime?: Promise<{ harness: { close(c: typeof BACKGROUND_CONTEXT): Promise<void> } }>;
        hasLiveTasks(): Promise<boolean>;
      };
      if (s.runtime) await (await s.runtime).harness.close(BACKGROUND_CONTEXT);
      s.runtime = undefined;
      return s.hasLiveTasks();
    });
    expect(detectedAfterEviction).toBe(true);

    const cancelled = await child("owner", sub.id).cancel({ propagateWorkspace: false });
    expect(cancelled.status).toBe("cancelled");
    expect(await runInDurableObject(child("owner", sub.id), (_inst, s) => s.storage.get<number>("runtime_wake"))).toBeUndefined();

    await runDurableObjectAlarm(child("owner", sub.id));

    await expect.poll(async () => runInDurableObject(child("owner", sub.id), (_inst, s) =>
      s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_tasks WHERE status!='terminal'").one().n
    ), { timeout: 5_000 }).toBe(0);

    const afterAlarm = await runInDurableObject(child("owner", sub.id), async (inst, s) => {
      const target = inst as unknown as {
        runtime?: Promise<{ harness: { close(c: typeof BACKGROUND_CONTEXT): Promise<void> } }>;
        hasLiveTasks(): Promise<boolean>;
        runtimeWake(wake: { active: boolean; at?: number }): Promise<void>;
      };
      if (target.runtime) await (await target.runtime).harness.close(BACKGROUND_CONTEXT);
      target.runtime = undefined;
      const liveAfterClose = await target.hasLiveTasks();
      await target.runtimeWake({ active: false, at: Date.now() + 5_000 });
      const wakeAfterCancelled = await s.storage.get<number>("runtime_wake");
      return { liveAfterClose, wakeAfterCancelled };
    });
    expect(afterAlarm.liveAfterClose).toBe(false);
    expect(afterAlarm.wakeAfterCancelled).toBeUndefined();
  });

});
