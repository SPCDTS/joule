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
          runtime: host.client, runtimeReady: host.ready, resetRuntime: host.reset,
        });
      });
    }
    await env.SANDBOX.getByName("owner").writeFile("/scratch/owner-only-sub.txt", "SECRET_IN_OWNER_SANDBOX");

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

    const extBytes = (await env.SANDBOX.getByName(`ext:${TEST_GROUP}`).readBlob("/scratch/ext-sub.txt")).bytes;
    expect(new TextDecoder().decode(extBytes)).toBe("FROM_EXT_SUBAGENT");
    const ownerReadExt = await env.SANDBOX.getByName("owner").run({ operationId: "verify-no-leak-sub", operation: { kind: "read", path: "/scratch/ext-sub.txt" } });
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
    const disabled = await reg.putToolPolicy({ ...pol.value, autonomous: pol.value.autonomous.filter(x => x !== "mcp_tools") }, pol.revision);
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
        return { status: "warmed" as const, mode: "scratch" as const };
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

  it("supports subagent(spawn, sandbox='isolated'), enforces sandbox_manage policy & clean validation, and runs isolated + r2:// reads while shared bash is pinned", async () => {
    const ownerSbx = env.SANDBOX.getByName("owner");
    await ownerSbx.writeObject("shared/marker.txt", "r2-marker-body");
    let ownerExecStarted = false;
    let releaseOwnerExec: (() => void) | undefined;
    let ownerExecReleased = false;
    let ownerReady = false;
    await runInDurableObject(ownerSbx, inst => {
      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      Object.assign(wsDeps, {
        runtimeReady: () => ownerReady,
        resetRuntime: async () => { const prev = ownerReady; ownerReady = false; return prev; },
        runtime: {
          ...sandboxRuntimeFixture().client,
          exec: async (cmd: string) => {
            ownerReady = true;
            if (cmd.includes("long-shared-job")) {
              ownerExecStarted = true;
              await new Promise<void>(resolve => {
                releaseOwnerExec = resolve;
              });
            }
            return { stdout: `done:${cmd}`, stderr: "", code: 0, timedOut: false, truncated: false };
          },
        },
      });
    });

    // Spy on SandboxDO.run for isolated resources by wiring prototype or intercepting via SandboxDO.prototype
    const origRun = SandboxDO.prototype.run;
    vi.spyOn(SandboxDO.prototype, "run").mockImplementation(async function (this: SandboxDO, req) {
      const wsDeps = (this as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      if (!(wsDeps as { __isoWired?: boolean }).__isoWired && (this as unknown as { ctx: DurableObjectState }).ctx.id.toString() !== env.SANDBOX.idFromName("owner").toString()) {
        const host = sandboxRuntimeFixture();
        Object.assign(wsDeps, { __isoWired: true, runtime: host.client, runtimeReady: host.ready, resetRuntime: host.reset });
      }
      return origRun.call(this, req);
    });

    const { outputs } = twoModels([
      // Validation errors & model precheck without leaking isolated slots
      { tool: "subagent", args: { action: "list", sandbox: "isolated" } },
      { tool: "subagent", args: { action: "spawn", task: "冲突参数", sandboxId: defaultSandboxId("owner"), sandbox: "isolated" } },
      { tool: "subagent", args: { action: "spawn", task: "storage缺isolated", sandboxStorage: "layerfs" } },
      { tool: "subagent", args: { action: "spawn", task: "无效模型", sandbox: "isolated", model: { provider: "missing", id: "bad" } } },
      { text: "校验完成" },
      // External QQ & autonomous schedule denial for sandbox='isolated'
      { tool: "subagent", args: { action: "spawn", task: "外部越权隔离", sandbox: "isolated" } },
      { text: "外部拒绝对话" },
      { tool: "subagent", args: { action: "spawn", task: "自主越权隔离", sandbox: "isolated" } },
      { text: "自主拒绝对话" },
      // 1) Shared long bash child on owner workspace
      spawn("长耗时共享构建", { summary: "共享沙箱长耗时执行" }),
      { text: "已派出长任务" },
      // 2) Isolated child spawned while shared bash is pinned inside execute()
      spawn("隔离并行写入并读取", { summary: "隔离沙箱并行执行", sandbox: "isolated" }),
      { text: "已派出隔离任务" },
      { text: "收到隔离任务结果" },
      // 3) Shared r2:// read child spawned while shared bash is still pinned inside execute()
      spawn("同工作区无锁读取 r2 标记", { summary: "同工作区读取 r2 对象" }),
      { text: "已派出 r2 读取任务" },
      { text: "收到 r2 读取结果" },
    ], [
      // Child 1: long bash on shared owner SandboxDO (remains blocked until cancelled)
      { tool: "codemode", args: { code: 'text(await tools.bash({ command: "long-shared-job" }))' } },
      // Child 2: isolated write + read + bash on dedicated SandboxDO
      { tool: "codemode", args: { code: 'await tools.write({ path: "iso.txt", content: "iso-data" }); const r = await tools.read({ path: "iso.txt" }); const b = await tools.bash({ command: "echo iso-ok" }); text(JSON.stringify({ text: r.text, bash: b }));' } },
      { text: "隔离任务完成" },
      // Child 3: r2:// read on shared owner SandboxDO without waiting on long bash
      { tool: "codemode", args: { code: 'const r = await tools.read({ path: "r2://shared/marker.txt" }); text(r.text);' } },
      { text: "r2 读取完成" },
    ]);

    try {
      const resourcesDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
      // Validation errors + invalid model never create extra resources
      await thread("owner").submit(input(801, "校验参数与无效模型", 10000001));
      expect(outputs.parent[0]).toContain("只用于 spawn");
      expect(outputs.parent[1]).toContain("不能同时传入");
      expect(outputs.parent[2]).toContain("sandboxStorage 仅可与");
      expect(outputs.parent[3]).toContain("目标模型不可用");
      expect((await resourcesDo.list("owner")).resources).toHaveLength(1);

      // Attempting to grant sandbox_manage to external/autonomous is ignored by normalizeToolPolicy, and both remain denied
      const pol = await env.REGISTRY.getByName("main").toolPolicy();
      const attemptUnlock = await env.REGISTRY.getByName("main").putToolPolicy({
        ...pol.value,
        autonomous: [...pol.value.autonomous, "sandbox_manage"],
        external: [...pol.value.external, "sandbox_manage"],
      }, pol.revision);
      expect(attemptUnlock.ok).toBe(true);
      if (attemptUnlock.ok) {
        expect(attemptUnlock.current.value.autonomous).not.toContain("sandbox_manage");
        expect(attemptUnlock.current.value.external).not.toContain("sandbox_manage");
      }

      // External QQ denied sandbox='isolated'
      await thread("owner").submit(input(802, "外部尝试隔离子任务", 10000004, 200000001, true));
      expect(outputs.parent[4]).toContain("无权新建或指定该工作区");

      // Autonomous schedule turn denied sandbox='isolated' (sandbox_manage is owner-only)
      expect(await thread("owner").deliverAutonomous({ messageId: "schedule:iso-deny:1", text: "自主尝试隔离" })).toBe("accepted");
      await vi.waitFor(async () => {
        expect(outputs.parent.length).toBeGreaterThanOrEqual(6);
        expect(await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id = ?", "schedule:iso-deny:1")).toEqual([{ status: "done" }]);
      }, { timeout: 5_000 });
      expect(outputs.parent[5]).toContain("无权新建或指定该工作区");
      if (attemptUnlock.ok) await env.REGISTRY.getByName("main").putToolPolicy(pol.defaults, attemptUnlock.current.revision);

      // Spawn Child 1 (shared long bash) and wait until it is pinned inside SandboxDO execute()
      await thread("owner").submit(input(804, "先派共享长任务", 10000001));
      await vi.waitFor(() => {
        expect(ownerExecStarted).toBe(true);
      }, { timeout: 3_000, interval: 10 });

      // Spawn Child 2 (sandbox='isolated') while Child 1 is STILL blocked inside execute()
      await thread("owner").submit(input(805, "长任务执行中派隔离子任务", 10000001));
      const isoReport = await reports("owner", 1);
      expect(isoReport[0]?.text).toContain("隔离任务完成");
      expect(outputs.child.some(o => o.includes("iso-data") && o.includes("ok"))).toBe(true);
      const listAfterIso = await resourcesDo.list("owner");
      expect(listAfterIso.resources).toHaveLength(2);
      const isoResource = listAfterIso.resources.find(r => r.id !== listAfterIso.assignedSandboxId)!;
      expect(outputs.parent.some(o => o.includes(`独立工作区 ${isoResource.id}`))).toBe(true);
      const isoTel = await env.SANDBOX.getByName(isoResource.name).telemetry();
      expect(isoTel.timing.maxQueueMs).toBe(0);
      expect(isoTel.timing.contendedOps).toBe(0);

      // Spawn Child 3 (r2:// read on shared owner SandboxDO) while Child 1 is STILL blocked inside execute()
      await thread("owner").submit(input(806, "长任务执行中派 r2 无锁读取", 10000001));
      const r2Reports = await reports("owner", 2);
      expect(r2Reports[1]?.text).toContain("r2 读取完成");
      expect(outputs.child.at(-1)).toContain("r2-marker-body");

      // Cancel Child 1 while blocked -> Child 2's isolated workspace stays intact and deletable after completion
      const runningSub = (await threadView("owner").subagentList()).find(s => s.status === "running")!;
      await env.THREAD.getByName("owner").cancelSubagent(runningSub.id);
      expect(await env.SANDBOX.getByName(isoResource.name).readFile("iso.txt")).toMatchObject({ text: "iso-data" });

      // Purge + delete isolated resource
      await env.SANDBOX.getByName(isoResource.name).purge();
      expect(await resourcesDo.delete("owner", isoResource.id)).toMatchObject({ deleted: true });

      // Release Child 1's blocked exec cleanly
      ownerExecReleased = true;
      await runInDurableObject(ownerSbx, () => {
        releaseOwnerExec?.();
      });
      await vi.waitFor(async () => expect((await child("owner", runningSub.id).status())?.meta.status).toBe("cancelled"), { timeout: 5_000 });
    } finally {
      if (!ownerExecReleased) {
        await runInDurableObject(ownerSbx, () => {
          releaseOwnerExec?.();
        }).catch(() => {});
      }
    }
  });

  it("prevents isolated sandbox slot leaks on timeoutMs/model/admission/storage errors and keeps same-seed replays safe", async () => {
    const resourcesDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const createSpy = vi.spyOn(CloudflareWorkspaceResourcesDO.prototype, "create");
    const purgeSpy = vi.spyOn(SandboxDO.prototype, "purge");

    // 1. Pre-allocation checks: invalid timeoutMs & model() failure never allocate a 256-slot resource
    twoModels([
      { tool: "subagent", args: { action: "spawn", task: "超时边界溢出", summary: "超时溢出检查", sandbox: "isolated", timeoutMs: Number.MAX_SAFE_INTEGER } },
      { text: "拦截超时溢出" },
    ], []);

    await thread("owner").submit(input(810, "用溢出 timeoutMs 尝试隔离派发", 10000001));
    expect((await resourcesDo.list("owner")).resources).toHaveLength(1);
    expect(createSpy).not.toHaveBeenCalled();

    // Seed an active owner inbound message row on owner ThreadDO so caller() resolves a valid owner turn
    await seedThreadInput("owner", 10000001, 811);

    // 2. SubagentDO.start() failure rolls back newly created isolated resource & strips sandboxId; same-seed replay does not reallocate or return deleted sandboxId
    const startSpy = vi.spyOn(SubagentDO.prototype, "start").mockRejectedValueOnce(new Error("start_boom"));
    const replayToolOutputs = await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as {
        database: { get<T>(sql: string, ...args: unknown[]): Promise<T | undefined> };
        subagents: ParentSubagents;
        subagentHost: { subagentCaller: ThreadSubagentRuntime["subagentCaller"]; deps: { env: Record<string, unknown> } };
      };
      const inbound = await host.database.get<Record<string, unknown>>(
        "SELECT * FROM inbound ORDER BY rowid DESC LIMIT 1",
      );
      expect(inbound).toBeTruthy();

      const mkApi = (taskId: string) => ({ conversationId: "conv:leak-check", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
      const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
      const callerFn: Parameters<ParentSubagents["tool"]>[0] = (api, _c, sel) => {
        void api;
        return host.subagentHost.subagentCaller(inbound as never, sel);
      };

      // First test failing model() before allocation
      const failingModelTool = host.subagents.tool(callerFn, async () => { throw new Error("model_unavailable"); });
      await expect(failingModelTool.execute(
        { action: "spawn", task: "模型解析失败", summary: "模型失败无泄漏", sandbox: "isolated" },
        mkApi("task-model-fail"),
        ctx,
      )).rejects.toThrow("model_unavailable");
      expect(createSpy).not.toHaveBeenCalled();

      // Now run failing SubagentDO.start() on a fresh deterministic seed
      const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));
      const firstFail = await tool.execute(
        { action: "spawn", task: "启动失败隔离任务", summary: "启动失败回收", sandbox: "isolated" },
        mkApi("task-start-fail"),
        ctx,
      );
      // Same-seed replay must NOT allocate a resource or expose a deleted sandboxId
      const replayFail = await tool.execute(
        { action: "spawn", task: "启动失败隔离任务", summary: "启动失败回收", sandbox: "isolated" },
        mkApi("task-start-fail"),
        ctx,
      );
      const listAfterFail = await tool.execute({ action: "list" }, mkApi("task-list-after-fail"), ctx);

      // Next, test replay of an ALREADY-admitted isolated child preserves its active sandbox
      const admittedFirst = await tool.execute(
        { action: "spawn", task: "成功隔离任务", summary: "正常保留工作区", sandbox: "isolated" },
        mkApi("task-admit-ok"),
        ctx,
      );
      const admittedReplay = await tool.execute(
        { action: "spawn", task: "成功隔离任务", summary: "正常保留工作区", sandbox: "isolated" },
        mkApi("task-admit-ok"),
        ctx,
      );

      // Finally, test setStorageMode('layerfs') failure inside subagentCaller rolls back newly allocated resource
      const prevEnv = {
        LAYERFS_STORE: host.subagentHost.deps.env.LAYERFS_STORE,
        LAYERFS_STORE_TOKEN: host.subagentHost.deps.env.LAYERFS_STORE_TOKEN,
        LAYERFS_SIGNING_KEY: host.subagentHost.deps.env.LAYERFS_SIGNING_KEY,
      };
      Object.assign(host.subagentHost.deps.env, {
        LAYERFS_STORE: {},
        LAYERFS_STORE_TOKEN: "tok",
        LAYERFS_SIGNING_KEY: "a".repeat(64),
      });
      const setStorageSpy = vi.spyOn(SandboxDO.prototype, "setStorageMode").mockRejectedValueOnce(new Error("storage_mode_boom"));
      let storageErr = "";
      try {
        await host.subagentHost.subagentCaller(inbound as never, {
          spawn: true,
          sandbox: "isolated",
          sandboxStorage: "layerfs",
          sandboxSeed: "conv:leak-check:task-layerfs-fail",
          sandboxLabel: "切层失败回收",
        });
      } catch (err) {
        storageErr = err instanceof Error ? err.message : "";
      } finally {
        setStorageSpy.mockRestore();
        Object.assign(host.subagentHost.deps.env, prevEnv);
      }

      return { firstFail, replayFail, listAfterFail, admittedFirst, admittedReplay, storageErr };
    });

    expect(startSpy).toHaveBeenCalledTimes(3); // 1 failed start + 2 idempotent start calls for task-admit-ok
    expect(replayToolOutputs.firstFail.isError).toBe(true);
    expect(replayToolOutputs.firstFail.output?.[0]).toMatchObject({ type: "text", text: expect.stringContaining("子 agent 启动失败") });
    expect(replayToolOutputs.replayFail.isError).toBe(true);
    expect(replayToolOutputs.replayFail.output?.[0]).toMatchObject({ type: "text", text: expect.stringContaining("子 agent 启动失败") });
    // list must NOT reference any deleted sandboxId on the failed row
    const listText = (replayToolOutputs.listAfterFail.output?.[0] as { text: string } | undefined)?.text ?? "";
    const failedLine = listText.split("\n").find(l => l.includes("启动失败隔离任务")) ?? "";
    expect(failedLine).toContain("失败");
    expect(failedLine).not.toContain("sbx:");
    // Only 2 resources remain (default owner + the 1 active admitted isolated child; both failed allocations were cleaned up!)
    const finalList = await resourcesDo.list("owner");
    expect(finalList.resources).toHaveLength(2);
    expect(purgeSpy).toHaveBeenCalled();
    expect(replayToolOutputs.storageErr).toBe("storage_mode_boom");
    expect((replayToolOutputs.admittedFirst.output?.[0] as { text: string } | undefined)?.text ?? "").toContain("独立工作区");
    expect((replayToolOutputs.admittedReplay.output?.[0] as { text: string } | undefined)?.text ?? "").toContain("独立工作区");
    // Clean up the 1 admitted child's sandbox
    const okIso = finalList.resources.find(r => r.id !== finalList.assignedSandboxId)!;
    await env.SANDBOX.getByName(okIso.name).purge();
    expect(await resourcesDo.delete("owner", okIso.id)).toMatchObject({ deleted: true });
  });

  const createSubagentCancelHost = async () => {
    fakeRemote();
    await login();
    const sbxRes = await (await worker.fetch(new Request("https://test/admin/threads/owner/workspace/resources", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "cancel-shared", storage: "scratch" }),
    }), { ...env, ADMIN_TOKEN: TOKEN })).json<{ id: string; name: string }>();

    const sbxStub = env.SANDBOX.getByName(sbxRes.name);
    const committedFiles = new Map<string, Uint8Array>();
    let liveFiles = new Map<string, Uint8Array>();
    let containerUp = false;
    const runningAborts = new Map<string, (killed: boolean) => void>();
    const abortCalls: string[] = [];
    let abortBehavior: "ok" | "unknown" = "ok";

    const installWorkspaceHost = async () => {
      await runInDurableObject(sbxStub, inst => {
        const ws = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace;
        ws.deps.runtime = {
          scratchFingerprint: async () => {
            const entries = [...liveFiles.entries()].sort((a, b) => a[0].localeCompare(b[0]));
            const text = entries.map(([k, v]) => `${k}:${v.byteLength}:${new TextDecoder().decode(v)}`).join("|");
            return { empty: entries.length === 0, signature: text || "empty", totalBytes: text.length, fileCount: entries.length, overLimit: false };
          },
          backupScratch: async () => {
            committedFiles.clear();
            for (const [k, v] of liveFiles.entries()) committedFiles.set(k, new Uint8Array(v));
            return { id: `snap-${committedFiles.size}`, dir: "/scratch", size: committedFiles.size };
          },
          restoreScratch: async () => {
            liveFiles = new Map([...committedFiles.entries()].map(([k, v]) => [k, new Uint8Array(v)]));
          },
          readFile: async (p: string) => {
            const v = liveFiles.get(p);
            if (!v) throw new Error("not_found");
            return { text: new TextDecoder().decode(v), startLine: 1, endLine: 1, totalLines: 1 };
          },
          writeFile: async (p: string, c: string | Uint8Array) => {
            const b = typeof c === "string" ? new TextEncoder().encode(c) : new Uint8Array(c);
            liveFiles.set(p, b);
            return { bytes: b.byteLength };
          },
          editFile: async () => ({ replaced: 1 }),
          exec: async (cmd: string, opts: { operationId?: string; signal?: AbortSignal }) => {
            containerUp = true;
            if (cmd.includes("HOLD_EXEC")) {
              liveFiles.set("/scratch/cancelstart.txt", new TextEncoder().encode("started"));
              const killed = await new Promise<boolean>(resolve => {
                const onSignal = () => resolve(false);
                opts.signal?.addEventListener("abort", onSignal, { once: true });
                runningAborts.set(opts.operationId ?? "", k => {
                  opts.signal?.removeEventListener("abort", onSignal);
                  resolve(k);
                });
              });
              runningAborts.delete(opts.operationId ?? "");
              if (killed) return { stdout: "started", stderr: "", code: null, timedOut: false, aborted: true, truncated: false };
              liveFiles.set("/scratch/cancelend.txt", new TextEncoder().encode("ended"));
              return { stdout: "finished", stderr: "", code: 0, timedOut: false, truncated: false, scratch: { empty: false, signature: "done", totalBytes: 20, fileCount: 2, overLimit: false } };
            }
            if (cmd.includes("WRITE_PEER")) liveFiles.set("/scratch/cancelpeer.txt", new TextEncoder().encode("peer"));
            return { stdout: "peer-ok", stderr: "", code: 0, timedOut: false, truncated: false, scratch: { empty: false, signature: "peer", totalBytes: 4, fileCount: 1, overLimit: false } };
          },
          abortExec: async (input: { operationId: string }) => {
            abortCalls.push(input.operationId);
            if (abortBehavior === "unknown") throw new Error("sandbox_unavailable");
            const killer = runningAborts.get(input.operationId);
            if (killer) { killer(true); return { status: "killed" as const, confirmed: true }; }
            return { status: "not_started" as const, confirmed: true };
          },
        };
        ws.deps.runtimeReady = () => containerUp;
        ws.deps.resetRuntime = async () => { containerUp = false; liveFiles = new Map(); return true; };
      });
    };
    await installWorkspaceHost();
    return {
      sbxRes, sbxStub, runningAborts, abortCalls, installWorkspaceHost,
      setAbortBehavior: (b: "ok" | "unknown") => { abortBehavior = b; },
    };
  };

  it("propagates subagent admin cancel to SandboxDO & RequestsDO with peer isolation, repeat idempotency, and re-spawn", async () => {
    const h = await createSubagentCancelHost();
    twoModels([
      spawn("同伴写入", { sandboxId: h.sbxRes.id }),
      { text: "已派出同伴" },
      { text: "已收到同伴结果" },
      spawn("目标长耗时执行", { sandboxId: h.sbxRes.id }),
      { text: "已派出目标" },
      { tool: "subagent", args: { action: "spawn", task: "重派新任务", sandboxId: h.sbxRes.id } },
      { text: "重派已启动" },
      { text: "已收到重派结果" },
    ], [
      { tool: "codemode", args: { code: 'text(await tools.bash({command:"WRITE_PEER"}));' } },
      { text: "同伴完成" },
      { tool: "codemode", args: { code: 'text(await tools.bash({command:"HOLD_EXEC", timeout:60}));' } },
      { tool: "codemode", args: { code: 'text(await tools.write({path:"respawn.txt", content:"ok"})); text(await tools.read({path:"cancelpeer.txt"}));' } },
      { text: "重派完成" },
    ]);

    expect(await thread("owner").submit(input(800, "同伴写入", 10000001))).toEqual({ status: "done" });
    await reports("owner", 1);
    const peerSub = await onlySubagent("owner");

    expect(await thread("owner").submit(input(801, "并发长耗时目标", 10000001))).toEqual({ status: "done" });
    const targetSub = (await threadView("owner").subagentList()).find(s => s.id !== peerSub.id)!;

    await vi.waitFor(() => expect([...h.runningAborts.keys()].some(op => op.startsWith(`sub:${targetSub.id}:`))).toBe(true), { timeout: 5_000 });
    await vi.waitFor(async () => {
      const reqs = await env.REQUESTS.getByName("main").list({ since: 0, until: Date.now() + 60_000, thread: "owner", actor: targetSub.id, limit: 10 });
      expect(reqs.requests.length).toBeGreaterThan(0);
    }, { timeout: 5_000 });

    const cancelBody = await (await admin("POST", `/admin/subagents/${targetSub.id}/cancel?thread=owner`)).json<{ id: string; status: string; cancellation: { cancelScheduling: boolean; abortRequested: boolean; confirmation: string; stage: string; status: string; mayHaveSideEffects: boolean; message: string } }>();
    expect(cancelBody).toMatchObject({
      id: targetSub.id,
      status: "cancelled",
      cancellation: { cancelScheduling: true, abortRequested: true, confirmation: "confirmed", stage: "executing", status: "aborted_confirmed", mayHaveSideEffects: false },
    });
    expect(h.abortCalls.some(op => op.startsWith(`sub:${targetSub.id}:`))).toBe(true);

    const repeatRes = await (await admin("POST", `/admin/subagents/${targetSub.id}/cancel?thread=owner`)).json<typeof cancelBody>();
    expect(repeatRes).toMatchObject({ id: targetSub.id, status: "cancelled", cancellation: { confirmation: "confirmed", status: "aborted_confirmed", mayHaveSideEffects: false } });

    const [targetSubRow] = await rows<{ origin_json: string }>("owner", "SELECT origin_json FROM subagents WHERE id=?", targetSub.id);
    const targetSourceId = (JSON.parse(targetSubRow!.origin_json) as { sourceInputId: string }).sourceInputId;
    const [parentDispatchRow] = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE message_id=?", targetSourceId);
    await vi.waitFor(async () => {
      const trace = await (await admin("GET", `/admin/threads/owner/trace?turn=${encodeURIComponent(parentDispatchRow!.turn_id)}`)).json<{
        observations: Array<{ id: string; kind: string; actor: string; status: string; cancellation?: { confirmation: string; status: string; mayHaveSideEffects: boolean } }>;
      }>();
      const toolObs = trace.observations.find(o => o.kind === "tool" && o.actor === targetSub.id);
      expect(toolObs).toMatchObject({ status: "aborted", cancellation: { confirmation: "confirmed", status: "aborted_confirmed", mayHaveSideEffects: false } });
      const detail = await (await admin("GET", `/admin/tools/${toolObs!.id}`)).json<{ status: string; result?: { text: string }; cancellation?: { confirmation: string } }>();
      expect(detail.status).toBe("aborted");
      expect(detail.cancellation?.confirmation).toBe("confirmed");
      expect(detail.result?.text).toContain("已确认执行端终止");
    }, { timeout: 5_000 });

    const afterCoding = await runInDurableObject(thread("owner"), i => i.subagentCoding(targetSub.id, { kind: "read", operationId: "after-cancel-r", path: "cancelpeer.txt" }));
    expect(afterCoding.isError).toBe(true);

    expect(await thread("owner").submit(input(802, "重派验证", 10000001))).toEqual({ status: "done" });
    await reports("owner", 2);
    await h.sbxStub.resetRuntime();
    await evictDurableObject(h.sbxStub);
    await h.installWorkspaceHost();
    expect(await h.sbxStub.readFile("cancelpeer.txt")).toMatchObject({ text: "peer" });
    expect(await h.sbxStub.readFile("respawn.txt")).toMatchObject({ text: "ok" });
    await expect((async () => await h.sbxStub.readFile("cancelstart.txt"))()).rejects.toThrow("not_found");
    await expect((async () => await h.sbxStub.readFile("cancelend.txt"))()).rejects.toThrow("not_found");
  });

  it("reports confirmed tool cancel and explicit unknown side-effects warning when abort confirmation fails", async () => {
    const h = await createSubagentCancelHost();
    let toolCancelId = "";
    const holdUnknown = gate();
    const { outputs } = twoModels([
      spawn("父工具确认取消", { sandboxId: h.sbxRes.id }),
      { text: "已派出父工具取消目标" },
      () => ({ tool: "subagent", args: { action: "cancel", id: toolCancelId } }),
      { text: "父工具已处理取消" },
      spawn("未知确认测试", { sandboxId: h.sbxRes.id }),
      { text: "已派出未知测试" },
    ], [
      { tool: "codemode", args: { code: 'text(await tools.bash({command:"HOLD_EXEC", timeout:60}));' } },
      { tool: "codemode", args: { code: 'text(await tools.bash({command:"HOLD_EXEC", timeout:60}));' } },
      { text: "不会完成", after: holdUnknown.promise },
    ]);

    expect(await thread("owner").submit(input(803, "派出父工具取消目标", 10000001))).toEqual({ status: "done" });
    const toolCancelSub = (await threadView("owner").subagentList()).find(s => s.task.includes("父工具确认取消"))!;
    toolCancelId = toolCancelSub.id;
    await vi.waitFor(() => expect([...h.runningAborts.keys()].some(op => op.startsWith(`sub:${toolCancelSub.id}:`))).toBe(true), { timeout: 5_000 });
    expect(await thread("owner").submit(input(804, "调用subagent取消", 10000001))).toEqual({ status: "done" });
    expect((await threadView("owner").subagentList()).find(s => s.id === toolCancelSub.id)?.status).toBe("cancelled");
    expect(outputs.parent.some(o => o.includes("已确认执行端终止"))).toBe(true);

    h.setAbortBehavior("unknown");
    expect(await thread("owner").submit(input(805, "未知确认取消", 10000001))).toEqual({ status: "done" });
    const unkSub = (await threadView("owner").subagentList()).find(s => s.task.includes("未知确认测试"))!;
    await vi.waitFor(() => expect([...h.runningAborts.keys()].some(op => op.startsWith(`sub:${unkSub.id}:`))).toBe(true), { timeout: 5_000 });

    const [unkSubRow] = await rows<{ origin_json: string }>("owner", "SELECT origin_json FROM subagents WHERE id=?", unkSub.id);
    const unkSourceId = (JSON.parse(unkSubRow!.origin_json) as { sourceInputId: string }).sourceInputId;
    const [unkDispatchRow] = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE message_id=?", unkSourceId);
    const cancelUnkDirect = await runInDurableObject(thread("owner"), i => i.cancelSubagentDetailed(unkSub.id, 60));
    expect(cancelUnkDirect?.cancellation).toMatchObject({
      cancelScheduling: true, abortRequested: true, confirmation: "unknown", status: "abort_requested_unknown", mayHaveSideEffects: true,
    });
    expect(cancelUnkDirect?.cancellation.message).toContain("仍可能有副作用");
    await vi.waitFor(async () => {
      const trace = await (await admin("GET", `/admin/threads/owner/trace?turn=${encodeURIComponent(unkDispatchRow!.turn_id)}`)).json<{
        observations: Array<{ id: string; kind: string; actor: string; status: string; cancellation?: { confirmation: string; mayHaveSideEffects: boolean } }>;
      }>();
      const unkObs = trace.observations.find(o => o.kind === "tool" && o.actor === unkSub.id);
      expect(unkObs?.status).toBe("aborted");
      expect(unkObs?.cancellation).toMatchObject({ confirmation: "unknown", mayHaveSideEffects: true });
      const unkDetail = await (await admin("GET", `/admin/tools/${unkObs!.id}`)).json<{ result?: { text: string } }>();
      expect(unkDetail.result?.text).toContain("仍可能有副作用");
    }, { timeout: 5_000 });
    holdUnknown.open();
    await runInDurableObject(h.sbxStub, () => {
      for (const kill of h.runningAborts.values()) kill(true);
      h.runningAborts.clear();
    });
  });

  it("propagates expire() and ThreadDO.stop() to SandboxDO.cancelOperations", async () => {
    const cancelSpy = vi.spyOn(ThreadSubagentRuntime.prototype, "cancelSubagentOperations");
    const hold = gate();
    try {
      twoModels(
        [spawn("超时停工作区", { timeoutMs: 1000 }), { text: "已派出" }, { text: "超时结果" }, spawn("stop停工作区"), { text: "已派出2" }],
        [{ text: "迟到", after: hold.promise }, { text: "stop迟到", after: hold.promise }],
      );
      expect(await thread("owner").submit(input(810, "超时取消工作区", 10000001))).toEqual({ status: "done" });
      const sub1 = await onlySubagent("owner");
      await rows("owner", "UPDATE subagents SET deadline=? WHERE id=?", Date.now() - 1, sub1.id);
      await runDurableObjectAlarm(thread("owner"));
      expect((await threadView("owner").subagentList()).find(s => s.id === sub1.id)?.status).toBe("timeout");
      await reports("owner", 1);
      expect(cancelSpy).toHaveBeenCalledWith(sub1.id, undefined);
      const spyResult1 = await (cancelSpy.mock.results[0]?.value as Promise<unknown>);
      const [sub1Row] = await rows<{ origin_json: string }>("owner", "SELECT origin_json FROM subagents WHERE id=?", sub1.id);
      expect({ spyResult1, origin: JSON.parse(sub1Row!.origin_json) }).toMatchObject({ spyResult1: { status: "nothing_running" } });
      const cancelledAfterExpire = await runInDurableObject(env.SANDBOX.getByName("owner"), (_inst, state) =>
        state.storage.sql.exec<{ pattern: string }>("SELECT pattern FROM workspace_cancelled_ops ORDER BY pattern").toArray(),
      );
      expect(cancelledAfterExpire.some(r => r.pattern === `sub:${sub1.id}:`)).toBe(true);

      expect(await thread("owner").submit(input(811, "stop取消工作区", 10000001))).toEqual({ status: "done" });
      const sub2 = (await threadView("owner").subagentList()).find(s => s.id !== sub1.id)!;
      expect(sub2.status).toBe("running");
      await thread("owner").stop();
      expect(cancelSpy).toHaveBeenCalledWith(sub2.id, undefined);
      expect((await threadView("owner").subagentList()).find(s => s.id === sub2.id)?.status).toBe("cancelled");
      const cancelledAfterStop = await runInDurableObject(env.SANDBOX.getByName("owner"), (_inst, state) =>
        state.storage.sql.exec<{ pattern: string }>("SELECT pattern FROM workspace_cancelled_ops ORDER BY pattern").toArray(),
      );
      expect(cancelledAfterStop.some(r => r.pattern === `sub:${sub2.id}:`)).toBe(true);
    } finally {
      hold.open();
    }
  });

  it("propagates subagent cancel for sandbox='isolated' exclusively to the allocated SandboxDO", async () => {
    const hold = gate();
    try {
      twoModels(
        [{ tool: "subagent", args: { action: "spawn", task: "隔离并行工作区任务", summary: "隔离并行", sandbox: "isolated" } }, { text: "已派出隔离任务" }],
        [{ text: "隔离完成", after: hold.promise }],
      );
      expect(await thread("owner").submit(input(812, "派出隔离沙箱测试取消", 10000001))).toEqual({ status: "done" });
      const isoSub = await onlySubagent("owner");
      expect(isoSub.sandboxId).toBeDefined();

      const resList = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").list("owner");
      const isoResource = resList.resources.find(r => r.id === isoSub.sandboxId)!;
      expect(isoResource).toBeDefined();
      expect(isoResource.name).not.toBe("owner");

      const cancelBody = await (await admin("POST", `/admin/subagents/${isoSub.id}/cancel?thread=owner`)).json<{ status: string; cancellation: { cancelScheduling: boolean; confirmation: string } }>();
      expect(cancelBody).toMatchObject({ status: "cancelled", cancellation: { cancelScheduling: true, confirmation: "confirmed" } });

      const isoCancelled = await runInDurableObject(env.SANDBOX.getByName(isoResource.name), (_inst, state) =>
        state.storage.sql.exec<{ pattern: string }>("SELECT pattern FROM workspace_cancelled_ops ORDER BY pattern").toArray(),
      );
      expect(isoCancelled.some(r => r.pattern === `sub:${isoSub.id}:`)).toBe(true);

      const ownerHasCancelledTable = await runInDurableObject(env.SANDBOX.getByName("owner"), (_inst, state) =>
        state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_cancelled_ops'").toArray(),
      );
      expect(ownerHasCancelledTable).toHaveLength(0);

      await env.SANDBOX.getByName(isoResource.name).purge();
      expect(await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").delete("owner", isoResource.id)).toMatchObject({ deleted: true });
    } finally {
      hold.open();
    }
  });

  it("supports sandbox='branch' & 'snapshot' with shared/isolated placements, diff, merge conflicts, remount, and reclaim/sandbox_delete guards", async () => {
    const hold = gate();
    fakeRemote();
    twoModels([], [
      { text: "branch ok", after: hold.promise },
      { text: "branch2 ok", after: hold.promise },
      { text: "snap ok", after: hold.promise },
      { text: "iso branch ok", after: hold.promise },
      { text: "iso branch2 ok", after: hold.promise },
      { text: "iso snap ok", after: hold.promise },
      { text: "nested branch ok", after: hold.promise },
      { text: "grand shared ok", after: hold.promise },
    ]);
    await login();
    await seedThreadInput("owner", 10000001, 901);

    const resourcesDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resourcesDo.create("owner", "layerfs-parent-branch", { label: "repo", storage: "layerfs" });
    const parentSbx = env.SANDBOX.getByName(parentResource.name);
    const stackId = "31" + "cc".repeat(16);
    const LAYER_0 = "32" + "01".repeat(32);
    const C_WORK_BASE = "12" + "10".repeat(32);
    const C_MERGED_PARENT = "12" + "99".repeat(32);

    const branchHeads: Record<string, string | null> = { work: C_WORK_BASE };
    const branchForkedFrom: Record<string, string | null> = { work: LAYER_0 };
    const mergedAncestors: Record<string, Set<string>> = {};
    const mounts = new Map<string, { mountPath: string; branch: string; readOnly: boolean }>();
    const dirtyBranches = new Set<string>();
    const commitMounts: string[] = [];
    const cleanupOrder: string[] = [];
    const filesByPath = new Map<string, string>();
    const remountBranches: string[] = [];
    const removedBranches: string[] = [];
    let parentDirty = true;
    let mergeMode: "conflict" | "merged" = "conflict";

    const mockStore = {
      async fetch(req: RequestInfo | URL, init?: RequestInit) {
        const u = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url);
        if (u.pathname.endsWith("/v1/open")) {
          const rawText = req instanceof Request ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
          const body = rawText ? JSON.parse(rawText) as { discover?: boolean; binding_key?: string } : {};
          if (body.discover !== true && !body.binding_key) {
            return Response.json({ code: "invalid_input" }, { status: 400 });
          }
          return Response.json({ ok: true, incarnation: 1, head_seq: 1, snapshot_seq: null, compacted_seq: 0 });
        }
        if (u.pathname.endsWith("/v1/sync")) {
          const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
          return Response.json(afterSeq === 0 ? {
            reset_required: false,
            incarnation: 1,
            head_seq: 1,
            entries: [{ seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: "51".repeat(32) } } }],
            has_more: false,
          } : { reset_required: false, incarnation: 1, head_seq: 1, entries: [], has_more: false });
        }
        return Response.json({ entries: [], has_more: false });
      },
    };
    const lfsEnv = {
      LAYERFS_STORE: mockStore,
      LAYERFS_STORE_TOKEN: "tok",
      LAYERFS_SIGNING_KEY: "a".repeat(64),
      PUBLIC_ORIGIN: "https://joule.test",
    };

    const makeRuntime = (opts: { containerId?: string; mountKey: string; mountName: string; rootPath: string; readOnly: boolean }) => {
      const mKey = (mName?: string) => `${opts.containerId ?? "parent"}:${mName ?? opts.mountName}`;
      return {
      ...sandboxRuntimeFixture().client,
      async layerfsMount(cfg: { branch?: string; forkFrom?: string; baselineCommit?: string; mountName?: string; mountPath?: string; readOnly?: boolean }) {
        if (cfg.branch && !isValidLayerfsBranchName(cfg.branch)) throw new Error("invalid_request");
        if (cfg.forkFrom && !isValidLayerfsCommitOrBranchRef(cfg.forkFrom)) throw new Error("invalid_request");
        if (cfg.baselineCommit !== undefined && !isValidLayerfsCommitRef(cfg.baselineCommit)) throw new Error("invalid_request");
        mounts.set(mKey(cfg.mountName), {
          mountPath: cfg.mountPath ?? opts.rootPath,
          branch: cfg.branch ?? "work",
          readOnly: Boolean(cfg.readOnly),
        });
        return { mounted: true as const, path: cfg.mountPath ?? opts.rootPath };
      },
      async layerfsCommit(_msg: string, cOpts?: { mountName?: string; readOnly?: boolean }) {
        if (cOpts?.readOnly || opts.readOnly) return { status: "skipped" as const, committed: false, commit: null };
        const mName = cOpts?.mountName ?? opts.mountName;
        commitMounts.push(mName);
        const m = mounts.get(mKey(mName));
        if (m?.branch === "work") parentDirty = false;
        if (m) {
          dirtyBranches.delete(m.branch);
          branchHeads[m.branch] = "12" + sha256Hex(`next:${m.branch}`);
        }
        return { status: "committed" as const, committed: true, commit: m ? (branchHeads[m.branch] ?? C_WORK_BASE) : C_WORK_BASE };
      },
      async layerfsUnmount(uOpts?: { mountName?: string }) {
        mounts.delete(mKey(uOpts?.mountName));
        return { unmounted: true, stillMounted: false };
      },
      async layerfsRemount(cfg: { branch?: string }) {
        if (cfg.branch) remountBranches.push(cfg.branch);
        return { mounted: true as const, path: "/workspace" };
      },
      async layerfsBranchStatus(sOpts: { branch: string; mountName?: string; skipWorkspaceStatus?: boolean }) {
        if (!isValidLayerfsBranchName(sOpts.branch)) throw new Error("invalid_request");
        const m = sOpts.skipWorkspaceStatus ? undefined : mounts.get(mKey(sOpts.mountName));
        const isMounted = Boolean(m && m.branch === sOpts.branch);
        const dirty = isMounted && (sOpts.branch === "work" ? parentDirty : dirtyBranches.has(sOpts.branch));
        return {
          project: "workspace",
          branch: sOpts.branch,
          headCommit: branchHeads[sOpts.branch] ?? null,
          baseLayer: LAYER_0,
          mounted: isMounted,
          dirty,
          changesCount: dirty ? 1 : 0,
          branchMoved: false,
          mountName: sOpts.mountName ?? opts.mountName,
        };
      },
      async layerfsBranchInspect(iOpts: { branch: string }) {
        const head = branchHeads[iOpts.branch];
        if (!head && iOpts.branch !== "work") {
          return { exists: false, project: "workspace", branch: iOpts.branch };
        }
        return {
          exists: true,
          project: "workspace",
          branch: iOpts.branch,
          branchId: deriveLayerfsBranchId(stackId, iOpts.branch),
          headCommit: head ?? C_WORK_BASE,
          baseLayer: LAYER_0,
          forkedFrom: branchForkedFrom[iOpts.branch] ?? C_WORK_BASE,
        };
      },
      async layerfsCommitInBranch(cOpts: { commit: string; branch: string }) {
        const isAncestor = mergedAncestors[cOpts.branch]?.has(cOpts.commit)
          || cOpts.commit === branchHeads[cOpts.branch];
        return {
          project: "workspace",
          commit: cOpts.commit,
          branch: cOpts.branch,
          found: true,
          isAncestor: Boolean(isAncestor),
        };
      },
      async layerfsBranchFork(fOpts: { branch: string; forkFrom?: string; baselineCommit?: string }) {
        if (!isValidLayerfsBranchName(fOpts.branch)) throw new Error("invalid_request");
        if (fOpts.forkFrom && !isValidLayerfsCommitOrBranchRef(fOpts.forkFrom)) throw new Error("invalid_request");
        if (fOpts.baselineCommit !== undefined && !isValidLayerfsCommitRef(fOpts.baselineCommit)) throw new Error("invalid_request");
        const origin = fOpts.baselineCommit ?? (fOpts.forkFrom ? branchHeads[fOpts.forkFrom] : undefined) ?? branchHeads.work ?? C_WORK_BASE;
        branchHeads[fOpts.branch] = origin;
        branchForkedFrom[fOpts.branch] = origin;
        return { branch: fOpts.branch, commit: origin, base: branchHeads.work ?? null, branchId: deriveLayerfsBranchId(stackId, fOpts.branch), forkedFrom: origin, outcome: "forked" as const };
      },
      async layerfsBranchDiff(dOpts: { ref: string; from?: string }) {
        if (!isValidLayerfsCommitOrBranchRef(dOpts.ref) || (dOpts.from !== undefined && !isValidLayerfsCommitOrBranchRef(dOpts.from))) {
          throw new Error("invalid_request");
        }
        return {
          from: dOpts.from ?? C_WORK_BASE,
          to: branchHeads[dOpts.ref] ?? null,
          items: dOpts.ref.startsWith("sn-") ? [] : [{ path: "src/feature.ts", change: "modified" }],
          nextCursor: null,
        };
      },
      async layerfsBranchMerge(mOpts: { into: string; from: string; expected?: string }) {
        if (!isValidLayerfsBranchName(mOpts.into) || !isValidLayerfsBranchName(mOpts.from)) throw new Error("invalid_request");
        if (mOpts.expected !== undefined && !isValidLayerfsCommitRef(mOpts.expected)) throw new Error("invalid_request");
        if (mergeMode === "conflict") {
          return {
            status: "conflict" as const,
            branch: mOpts.into,
            mergeBase: C_WORK_BASE,
            paths: ["src/feature.ts"],
            total: 1,
            conflicts: [{ path: "src/feature.ts", kind: "content" }],
          };
        }
        const prevInto = branchHeads[mOpts.into] ?? C_WORK_BASE;
        const fromHead = branchHeads[mOpts.from] ?? C_WORK_BASE;
        mergedAncestors[mOpts.into] ??= new Set();
        mergedAncestors[mOpts.into]!.add(fromHead);
        branchHeads[mOpts.into] = C_MERGED_PARENT;
        return { status: "merged" as const, branch: mOpts.into, commit: C_MERGED_PARENT, parent: prevInto, secondParent: fromHead, overwritten: [], overwrittenCount: 0 };
      },
      async layerfsBranchRemove(rOpts: { branch: string }) {
        cleanupOrder.push(`remove:${rOpts.branch}`);
        removedBranches.push(rOpts.branch);
        delete branchHeads[rOpts.branch];
        return { removed: true, branch: rOpts.branch };
      },
      async writeFile(p: string, data: string | Uint8Array) {
        if (opts.readOnly) throw new Error("readonly_workspace");
        const txt = typeof data === "string" ? data : new TextDecoder().decode(data);
        filesByPath.set(p, txt);
        return { bytes: txt.length };
      },
      async readFile(p: string) {
        return { text: filesByPath.get(p) ?? "ok", startLine: 1, endLine: 1, totalLines: 1 };
      },
    };
    };

    await runInDurableObject(parentSbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsEnv);
      const internal = inst as unknown as {
        client: unknown;
        isContainerReady: () => boolean;
        createSubClient: (rec: { mountKey: string; mountName: string; mountPath: string; readOnly: boolean }) => unknown;
        workspace: { deps: Record<string, unknown> };
      };
      const def = makeRuntime({ containerId: "parent", mountKey: "default", mountName: "ws", rootPath: "/workspace", readOnly: false });
      internal.client = def;
      internal.isContainerReady = () => mounts.has("parent:ws");
      internal.createSubClient = rec => makeRuntime({ containerId: "parent", mountKey: rec.mountKey, mountName: rec.mountName, rootPath: rec.mountPath, readOnly: rec.readOnly });
      internal.workspace.deps.runtime = def;
      internal.workspace.deps.runtimeReady = () => mounts.has("parent:ws");
      internal.workspace.deps.resetRuntime = async () => { mounts.delete("parent:ws"); return true; };
    });
    await parentSbx.setStorageMode("layerfs");
    mounts.set("parent:ws", { mountPath: "/workspace", branch: "work", readOnly: false });

    // Pre-wire expected isolated child SandboxDOs for 2 writers + 1 reader
    const wireIsoChild = async (taskId: string, readOnly: boolean) => {
      const isoSeed = `conv:branch-suite:${taskId}`;
      const isoOpId = "sub-" + sha256Hex(`owner:${isoSeed}`).slice(0, 48);
      const isoChildName = "resource:" + sha256Hex(`owner:create:${isoOpId}`);
      await runInDurableObject(env.SANDBOX.getByName(isoChildName), inst => {
        Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsEnv);
        const internal = inst as unknown as {
          client: unknown;
          workspace: { deps: Record<string, unknown> };
        };
        let running = true;
        Object.defineProperty((inst as unknown as { ctx: object }).ctx, "container", {
          configurable: true, value: { get running() { return running; }, async destroy() { running = false; cleanupOrder.push(`stop:${taskId}`); }, async setInactivityTimeout() {} },
        });
        const def = makeRuntime({ containerId: taskId, mountKey: "default", mountName: "ws", rootPath: "/workspace", readOnly });
        internal.client = def;
        internal.workspace.deps.runtime = def;
        internal.workspace.deps.runtimeReady = () => running;
        internal.workspace.deps.resetRuntime = async () => {
          mounts.delete(`${taskId}:ws`);
          cleanupOrder.push(`purge:${taskId}`);
          return true;
        };
      });
    };
    await wireIsoChild("task-iso-branch", false);
    await wireIsoChild("task-iso-branch-2", false);
    await wireIsoChild("task-iso-snap", true);

    let branchId = "";
    let branch2Id = "";
    let snapId = "";
    let isoBranchSubId = "";
    let isoBranch2SubId = "";
    let isoSnapId = "";
    let isoBranchSbxId = "";
    let isoBranchName = "";
    let grandSharedId = "";
    let nestedBranchId = "";
    let ownerInbound: Record<string, unknown> | undefined;
    const outDir = await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as {
        database: { get<T>(sql: string, ...args: unknown[]): Promise<T | undefined> };
        subagents: ParentSubagents;
        subagentHost: ThreadSubagentRuntime;
      };
      Object.assign((host.subagentHost as unknown as { deps: { env: Record<string, unknown> } }).deps.env, lfsEnv);
      const inbound = await host.database.get<Record<string, unknown>>("SELECT * FROM inbound ORDER BY rowid DESC LIMIT 1");
      ownerInbound = inbound;
      const mkApi = (taskId: string) => ({ conversationId: "conv:branch-suite", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
      const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
      const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(inbound as never, sel);
      const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

      // 1) Shared 2 writers + 1 reader: parent dirty + autoCommit=false -> baselineDirtyParent warning, and explicit 66-hex commit accepted
      const resBranch = await tool.execute({
        action: "spawn",
        task: "在独立分支修改 feature.ts",
        summary: "分支并行开发",
        sandboxId: parentResource.id,
        sandbox: "branch",
        sandboxPlacement: "shared",
      }, mkApi("task-branch-1"), ctx);
      branchId = idOf((resBranch.output?.[0] as { text: string }).text);
      expect((resBranch.output?.[0] as { text: string }).text).toContain("父工作区存在未提交改动");

      const resBranch2 = await tool.execute({
        action: "spawn",
        task: "在第二个共享分支修改 feature2.ts",
        summary: "第二个共享写入分支",
        sandboxId: parentResource.id,
        sandbox: "branch",
        sandboxPlacement: "shared",
        commit: C_WORK_BASE,
      }, mkApi("task-branch-2"), ctx);
      branch2Id = idOf((resBranch2.output?.[0] as { text: string }).text);

      // Invalid commit formats (0x prefix / flag injection) fail validation before allocating resources
      await expect(host.subagentHost.subagentCaller(inbound as never, {
        sandboxId: parentResource.id,
        sandbox: "snapshot",
        commit: `0x${C_WORK_BASE}`,
      })).rejects.toThrow("invalid_request");
      await expect(host.subagentHost.subagentCaller(inbound as never, {
        sandboxId: parentResource.id,
        sandbox: "branch",
        commit: "-bad",
      })).rejects.toThrow("invalid_request");

      // Idempotent replay with same taskId must reuse same branch without creating duplicate
      const resReplay = await tool.execute({
        action: "spawn",
        task: "在独立分支修改 feature.ts",
        summary: "分支并行开发",
        sandboxId: parentResource.id,
        sandbox: "branch",
        sandboxPlacement: "shared",
      }, mkApi("task-branch-1"), ctx);
      expect(idOf((resReplay.output?.[0] as { text: string }).text)).toBe(branchId);

      // 2) Snapshot spawn with autoCommit=true cleans parent dirty first, strips write/edit tools & blocks writes
      const resSnap = await tool.execute({
        action: "spawn",
        task: "只读审阅仓库快照",
        summary: "只读快照审阅",
        sandboxId: parentResource.id,
        sandbox: "snapshot",
        autoCommit: true,
      }, mkApi("task-snap-1"), ctx);
      snapId = idOf((resSnap.output?.[0] as { text: string }).text);
      expect(parentDirty).toBe(false);

      const snapAccess = await host.subagentHost.validateSubagentAccess(snapId);
      expect(snapAccess?.capabilities.readOnly).toBe(true);
      expect(snapAccess?.capabilities.mountPath).toMatch(/^\/workspaces\/m\/[a-f0-9]{12}$/);

      const reg = createRegistry();
      const del = installDelegatedCapabilities(reg, createSubagentCapabilityHost(() => host.subagentHost), snapId, snapAccess!.capabilities);
      const delegatedNames = reg.snapshot().tools().map(t => t.tool.name);
      expect(delegatedNames).toContain("bash");
      expect(delegatedNames).toContain("read");
      expect(delegatedNames).not.toContain("write");
      expect(delegatedNames).not.toContain("edit");
      await del.close();

      const snapWriteRes = await host.subagentHost.subagentCoding(snapId, { kind: "write", operationId: "w-snap", path: "nope.txt", content: "x" });
      expect(snapWriteRes.isError).toBe(true);
      expect((snapWriteRes.output?.[0] as { text: string }).text).toContain("readonly_workspace");
      await expect(host.subagentHost.subagentWriteFile(snapId, "nope.txt", "x")).rejects.toThrow("readonly_workspace");
      const snapEnv = workspaceExecutionEnv({
        id: "test:snap",
        cwd: snapAccess!.capabilities.mountPath,
        readOnly: true,
        files: async () => ({
          readBlob: p => host.subagentHost.subagentReadBlob(snapId, p),
          writeFile: (p, c, op) => host.subagentHost.subagentWriteFile(snapId, p, c, op),
          createOutputPrefix: p => host.subagentHost.subagentCreateOutputPrefix(snapId, p),
          readObject: k => host.subagentHost.subagentReadObject(snapId, k),
          writeObject: (k, c) => host.subagentHost.subagentWriteObject(snapId, k, c),
        }),
      });
      const envWrite = await snapEnv.writeFile("nope.txt", "x", {} as never);
      expect(envWrite.ok).toBe(false);

      // Both shared branch writers CAN write independently in their submounts!
      const branchWriteRes = await host.subagentHost.subagentCoding(branchId, { kind: "write", operationId: "w-branch", path: "src/feature.ts", content: "v2" });
      expect(branchWriteRes.isError).not.toBe(true);
      const branchAccess = await host.subagentHost.validateSubagentAccess(branchId);
      expect(filesByPath.get(`${branchAccess!.capabilities.mountPath}/src/feature.ts`)).toBe("v2");
      expect(branchAccess?.capabilities.baselineCommit).toBe(C_WORK_BASE);

      const branch2WriteRes = await host.subagentHost.subagentCoding(branch2Id, { kind: "write", operationId: "w-branch-2", path: "src/feature2.ts", content: "v2b" });
      expect(branch2WriteRes.isError).not.toBe(true);
      const branch2Access = await host.subagentHost.validateSubagentAccess(branch2Id);
      expect(filesByPath.get(`${branch2Access!.capabilities.mountPath}/src/feature2.ts`)).toBe("v2b");

      // 3) Isolated 2 writers + 1 reader placement spawns child SandboxResources with parentSandboxId
      const resIsoBranch = await tool.execute({
        action: "spawn",
        task: "独立容器运行分支任务",
        summary: "独立容器分支",
        sandboxId: parentResource.id,
        sandbox: "branch",
        sandboxPlacement: "isolated",
      }, mkApi("task-iso-branch"), ctx);
      isoBranchSubId = idOf((resIsoBranch.output?.[0] as { text: string }).text);
      const isoWs = await host.subagents.workspaceOf(isoBranchSubId);
      expect(isoWs?.placement).toBe("isolated");
      expect(isoWs?.parentSandboxId).toBe(parentResource.id);
      expect(isoWs?.baselineCommit).toBe("12" + sha256Hex("next:work"));
      isoBranchSbxId = isoWs!.sandboxId!;
      isoBranchName = isoWs!.branch!;

      const resIsoBranch2 = await tool.execute({
        action: "spawn",
        task: "第二个独立容器分支写入任务",
        summary: "独立容器写入分支2",
        sandboxId: parentResource.id,
        sandbox: "branch",
        sandboxPlacement: "isolated",
      }, mkApi("task-iso-branch-2"), ctx);
      isoBranch2SubId = idOf((resIsoBranch2.output?.[0] as { text: string }).text);
      const iso2Write = await host.subagentHost.subagentCoding(isoBranch2SubId, { kind: "write", operationId: "w-iso-2", path: "src/iso.ts", content: "iso-v2" });
      expect(iso2Write.isError).not.toBe(true);

      const resIsoSnap = await tool.execute({
        action: "spawn",
        task: "独立容器只读快照审阅",
        summary: "独立容器快照读者",
        sandboxId: parentResource.id,
        sandbox: "snapshot",
        sandboxPlacement: "isolated",
        commit: C_WORK_BASE,
      }, mkApi("task-iso-snap"), ctx);
      isoSnapId = idOf((resIsoSnap.output?.[0] as { text: string }).text);
      const isoSnapWrite = await host.subagentHost.subagentCoding(isoSnapId, { kind: "write", operationId: "w-iso-snap", path: "nope.txt", content: "x" });
      expect(isoSnapWrite.isError).toBe(true);
      expect((isoSnapWrite.output?.[0] as { text: string }).text).toContain("readonly_workspace");

      // 4) Nested subagents spawned by branch child: autoCommit uses child mountName, and shared grandchild blocks merge/reclaim while running
      expect(Check(SandboxToolCreateSchema, { label: "ok", storage: "layerfs" })).toBe(true);
      expect(Check(SandboxToolCreateSchema, { parentSandboxId: parentResource.id, branch: "sa-x", readOnly: true })).toBe(false);
      const childInbound = { ...(inbound as Record<string, unknown>), kind: "agent", agent_from: `sub:owner:${branchId}` };
      const childCallerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(childInbound as never, sel);
      const childTool = host.subagents.tool(childCallerFn, async () => ({ provider: "faux", id: "test" }));

      dirtyBranches.add(branchAccess!.capabilities.branch!);
      commitMounts.length = 0;
      const resNestedBranch = await childTool.execute({
        action: "spawn",
        task: "孙任务分支且 autoCommit",
        summary: "孙分支",
        sandbox: "branch",
        autoCommit: true,
      }, mkApi("task-nested-branch"), ctx);
      nestedBranchId = idOf((resNestedBranch.output?.[0] as { text: string }).text);
      const branchWs = await host.subagents.workspaceOf(branchId);
      expect(commitMounts.some(m => m !== "ws")).toBe(true);
      expect(commitMounts).not.toContain("ws");
      expect((await host.subagents.workspaceOf(nestedBranchId))?.parentBranch).toBe(branchWs?.branch);

      const resGrandShared = await childTool.execute({
        action: "spawn",
        task: "共享孙任务继承子分支挂载",
        summary: "共享孙任务",
      }, mkApi("task-grand-shared"), ctx);
      grandSharedId = idOf((resGrandShared.output?.[0] as { text: string }).text);

      const inherited = branchAccess!.capabilities;
      const hostEnv = (host.subagentHost as unknown as { deps: { env: typeof env } }).deps.env;
      const innerParentSbx = hostEnv.SANDBOX.getByName(parentResource.name);
      const innerResourcesDo = hostEnv.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
      const beforeRollback = await innerParentSbx.subMountSummary();
      await host.subagentHost.cleanupWorkspaceOnFailedSpawn("unsaved-grandchild", inherited);
      expect(await innerParentSbx.subMountSummary()).toEqual(beforeRollback);
      expect(await innerResourcesDo.get("owner", parentResource.id)).not.toBeNull();
      expect(removedBranches).not.toContain(branchWs!.branch);

      // While running, merge & reclaim are refused
      const mergeRunning = await tool.execute({ action: "merge", id: branchId }, mkApi("m-run"), ctx);
      expect(mergeRunning.isError).toBe(true);
      const reclaimRunning = await tool.execute({ action: "reclaim", ids: [branchId], force: true }, mkApi("r-run"), ctx);
      expect(reclaimRunning.isError).toBe(true);
      expect(reclaimRunning.details).toMatchObject({ failed: 1, items: [{ text: expect.stringContaining("仍在运行中") }] });

      // diff works even while running
      const diffRes = await tool.execute({ action: "diff", id: branchId }, mkApi("diff-1"), ctx);
      expect(diffRes.isError).not.toBe(true);
      expect((diffRes.output?.[0] as { text: string }).text).toContain("src/feature.ts");

      return { toolApiReady: true };
    });
    expect(outDir.toolApiReady).toBe(true);

    // Admin DELETE parent resource MUST return 409 sandbox_in_use while branches/snapshots exist
    const delParentBusy = await admin("DELETE", `/admin/threads/owner/workspace/resources/${parentResource.id}`);
    expect(delParentBusy.status).toBe(409);
    expect(await delParentBusy.json()).toEqual({ error: "sandbox_in_use" });

    // Cancel children cleanly (keep grandSharedId running first to verify parent merge/reclaim protection!)
    expect(await (await admin("POST", `/admin/subagents/${nestedBranchId}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });
    expect(await (await admin("POST", `/admin/subagents/${branchId}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });
    expect(await (await admin("POST", `/admin/subagents/${branch2Id}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });
    expect(await (await admin("POST", `/admin/subagents/${snapId}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });
    expect(await (await admin("POST", `/admin/subagents/${isoBranchSubId}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });
    expect(await (await admin("POST", `/admin/subagents/${isoBranch2SubId}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });
    expect(await (await admin("POST", `/admin/subagents/${isoSnapId}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });

    // Running shared grandchild must block BOTH merge and reclaim of branchId until it stops
    await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as {
        subagents: ParentSubagents;
        subagentHost: ThreadSubagentRuntime;
      };
      const mkApi = (taskId: string) => ({ conversationId: "conv:branch-suite", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
      const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
      const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(ownerInbound as never, sel);
      const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

      const mergeBlockedByGrand = await tool.execute({ action: "merge", id: branchId }, mkApi("m-grand-run"), ctx);
      expect(mergeBlockedByGrand.isError).toBe(true);
      expect((mergeBlockedByGrand.output?.[0] as { text: string }).text).toContain("共享读写引用");

      const reclaimBlockedByGrand = await tool.execute({ action: "reclaim", id: branchId }, mkApi("r-grand-run"), ctx);
      expect(reclaimBlockedByGrand.isError).toBe(true);
      expect((reclaimBlockedByGrand.output?.[0] as { text: string }).text).toContain("blocked_pinned");
    });
    expect(await (await admin("POST", `/admin/subagents/${grandSharedId}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });
    await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as {
        subagents: ParentSubagents;
        subagentHost: ThreadSubagentRuntime;
      };
      const mkApi = (taskId: string) => ({ conversationId: "conv:branch-suite", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
      const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
      const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(ownerInbound as never, sel);
      const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

      await host.subagents.updateWorkspace(branchId, { reclaimStatus: "active" });
      const reclaimNested = await tool.execute({ action: "reclaim", id: nestedBranchId, force: true }, mkApi("rec-nested"), ctx);
      expect(reclaimNested.isError).not.toBe(true);
    });

    // Finish merge / reclaim checks in ThreadDO
    await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as {
        subagents: ParentSubagents;
        subagentHost: ThreadSubagentRuntime;
      };
      const mkApi = (taskId: string) => ({ conversationId: "conv:branch-suite", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
      const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
      const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(ownerInbound as never, sel);
      const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

      // Reclaim unmerged branch with changes refused unless force=true
      const reclaimUnmerged = await tool.execute({ action: "reclaim", id: branchId }, mkApi("rec-unmerged"), ctx);
      expect(reclaimUnmerged.isError).toBe(true);
      expect((reclaimUnmerged.output?.[0] as { text: string }).text).toContain("未合并");

      // Parent dirty refuses merge; conflict sets mergeStatus='conflict'; clean merged updates status and remounts
      parentDirty = true;
      const mergeDirty = await tool.execute({ action: "merge", id: branchId }, mkApi("m-dirty"), ctx);
      expect(mergeDirty.isError).toBe(true);
      expect((mergeDirty.output?.[0] as { text: string }).text).toContain("未提交修改");

      parentDirty = false;
      mergeMode = "conflict";
      const mergeConflict = await tool.execute({ action: "merge", id: branchId }, mkApi("m-conflict"), ctx);
      expect(mergeConflict.isError).toBe(true);
      expect((await host.subagents.workspaceOf(branchId))?.mergeStatus).toBe("conflict");

      mergeMode = "merged";
      const mergeOk = await tool.execute({ action: "merge", id: branchId }, mkApi("m-ok"), ctx);
      expect(mergeOk.isError).not.toBe(true);
      expect((await host.subagents.workspaceOf(branchId))?.mergeStatus).toBe("merged");
      expect(remountBranches).toContain("work");

      // After merge, reclaim succeeds! Also diff + merge + remount + reclaim second shared writer & isolated 2 writers + 1 reader
      const reclaimBranch = await tool.execute({ action: "reclaim", id: branchId }, mkApi("rec-ok"), ctx);
      expect(reclaimBranch.isError).not.toBe(true);
      const timing = {
        preflightMs: expect.any(Number), historyQueueWaitMs: expect.any(Number), verifyMs: expect.any(Number), detachMs: expect.any(Number),
        removeBranchMs: expect.any(Number), cleanupResourceMs: expect.any(Number), totalMs: expect.any(Number),
      };
      expect(reclaimBranch.details).toMatchObject({ id: branchId, ok: true, status: "reclaimed", timing });
      expect(reclaimBranch.output?.[0]).toMatchObject({ text: expect.stringContaining("移除分支") });
      expect((await host.subagents.workspaceOf(branchId))?.reclaimStatus).toBe("reclaimed");

      const diffBranch2 = await tool.execute({ action: "diff", id: branch2Id }, mkApi("diff-2"), ctx);
      expect(diffBranch2.isError).not.toBe(true);
      const mergeBranch2 = await tool.execute({
        action: "merge",
        id: branch2Id,
        targetBranch: "work",
        expectedTargetCommit: C_MERGED_PARENT,
      }, mkApi("m-ok-2"), ctx);
      expect(mergeBranch2.isError).not.toBe(true);
      expect((await host.subagents.workspaceOf(branch2Id))?.mergeStatus).toBe("merged");
      const reclaimBranch2 = await tool.execute({ action: "reclaim", id: branch2Id }, mkApi("rec-ok-2"), ctx);
      expect(reclaimBranch2.isError).not.toBe(true);

      const diffIso2 = await tool.execute({ action: "diff", id: isoBranch2SubId }, mkApi("diff-iso-2"), ctx);
      expect(diffIso2.isError).not.toBe(true);
      remountBranches.length = 0;
      const mergeIso2 = await tool.execute({ action: "merge", id: isoBranch2SubId }, mkApi("m-iso-2"), ctx);
      expect(mergeIso2.isError).not.toBe(true);
      expect(remountBranches).toContain("work");
      await host.subagents.updateWorkspace(snapId, { reclaimStatus: "blocked_pinned" });
      const batch = await tool.execute({ action: "reclaim", ids: [isoBranch2SubId, snapId, isoSnapId, branchId] }, mkApi("rec-batch"), ctx);
      expect(batch.isError).toBe(true);
      expect(batch.details).toMatchObject({
        total: 4, succeeded: 3, failed: 1, totalMs: expect.any(Number),
        items: [
          { id: isoBranch2SubId, ok: true, status: "reclaimed", timing },
          { id: snapId, ok: false, error: true, text: expect.stringContaining("blocked_pinned"), timing },
          { id: isoSnapId, ok: true, status: "reclaimed", timing },
          { id: branchId, ok: true, status: "already_reclaimed", timing },
        ],
      });
      expect(batch.output?.[0]).toMatchObject({ text: expect.stringContaining("成功 3 项，失败 1 项") });
      expect((await host.subagents.workspaceOf(isoSnapId))?.reclaimStatus).toBe("reclaimed");

      // Reclaim blocked_pinned snapshot fails without force, succeeds with force
      const reclaimPinned = await tool.execute({ action: "reclaim", id: snapId }, mkApi("rec-pin-fail"), ctx);
      expect(reclaimPinned.isError).toBe(true);
      expect((reclaimPinned.output?.[0] as { text: string }).text).toContain("blocked_pinned");
      const reclaimPinnedForce = await tool.execute({ action: "reclaim", id: snapId, force: true }, mkApi("rec-pin-ok"), ctx);
      expect(reclaimPinnedForce.isError).not.toBe(true);

      cleanupOrder.length = 0;
      const reclaimIsoForce = await tool.execute({ action: "reclaim", ids: [isoBranchSubId], force: true }, mkApi("rec-iso-force"), ctx);
      expect(reclaimIsoForce.isError).not.toBe(true);
      expect(reclaimIsoForce.details).toMatchObject({ total: 1, succeeded: 1, failed: 0 });
    });
    expect(await resourcesDo.get("owner", isoBranchSbxId)).toBeNull();
    const purgeIdx = cleanupOrder.indexOf("purge:task-iso-branch");
    const removeIdx = cleanupOrder.indexOf(`remove:${isoBranchName}`);
    const stopIdx = cleanupOrder.indexOf("stop:task-iso-branch");
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(removeIdx).toBeGreaterThan(stopIdx);
    expect(purgeIdx).toBeGreaterThan(removeIdx);

    // Parent sandbox STILL protected while un-reclaimed children existed, now deletable once all reclaimed!
    try {
      const delParentOk = await admin("DELETE", `/admin/threads/owner/workspace/resources/${parentResource.id}`);
      expect(delParentOk.status).toBe(200);
    } finally {
      hold.open();
    }
  });

  it("blocks merge and reclaim with blocked_unknown when cancel ends with unknown confirmation, and unblocks on confirm or force", async () => {
    const hold = gate();
    fakeRemote();
    twoModels([], [
      { text: "slow child 1", after: hold.promise },
      { text: "slow child 2", after: hold.promise },
    ]);
    await login();
    await seedThreadInput("owner", 10000001, 902);

    const resourcesDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resourcesDo.create("owner", "layerfs-unknown-guard", { label: "unk-repo", storage: "layerfs" });
    const parentSbx = env.SANDBOX.getByName(parentResource.name);
    const stackId = "31" + "dd".repeat(16);
    let commitThrow = false;
    let commitGateEntered = false;
    let releaseCommit: () => void = () => {};
    let abortThrow = true;
    let execEntered = false;
    let releaseExec: () => void = () => {};
    const mounts = new Map<string, boolean>();
    const lfsEnv = {
      LAYERFS_STORE: {
        async fetch(req: RequestInfo | URL, init?: RequestInit) {
          const u = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url);
          if (u.pathname.endsWith("/v1/open")) {
            const rawText = req instanceof Request ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
            const body = rawText ? JSON.parse(rawText) as { discover?: boolean; binding_key?: string } : {};
            if (body.discover !== true && !body.binding_key) {
              return Response.json({ code: "invalid_input" }, { status: 400 });
            }
            return Response.json({ ok: true, incarnation: 1, head_seq: 1, snapshot_seq: null, compacted_seq: 0 });
          }
          if (u.pathname.endsWith("/v1/sync")) {
            const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
            return Response.json(afterSeq === 0 ? {
              reset_required: false,
              incarnation: 1,
              head_seq: 1,
              entries: [{ seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: "52".repeat(32) } } }],
              has_more: false,
            } : { reset_required: false, incarnation: 1, head_seq: 1, entries: [], has_more: false });
          }
          return Response.json({ entries: [], has_more: false });
        },
      },
      LAYERFS_STORE_TOKEN: "tok",
      LAYERFS_SIGNING_KEY: "a".repeat(64),
      PUBLIC_ORIGIN: "https://joule.test",
    };

    const C_UNK_0 = "12" + "11".repeat(32);
    const C_UNK_NEXT = "12" + "22".repeat(32);
    const C_UNK_MERGE = "12" + "33".repeat(32);
    const LAYER_UNK_0 = "32" + "11".repeat(32);
    const unkHeads = new Map<string, string>([["work", C_UNK_0]]);
    const unkMerged = new Set<string>();
    const makeRt = () => ({
      ...sandboxRuntimeFixture().client,
      async layerfsMount(cfg: { mountName?: string; mountPath?: string }) {
        mounts.set(cfg.mountName ?? "ws", true);
        return { mounted: true as const, path: cfg.mountPath ?? "/workspace" };
      },
      async layerfsCommit(_msg: string, cOpts?: { mountName?: string }) {
        if (commitThrow) {
          commitGateEntered = true;
          await new Promise<void>(resolve => { releaseCommit = resolve; });
        }
        return { status: "committed" as const, committed: true, commit: C_UNK_NEXT };
      },
      async layerfsUnmount() { return { unmounted: true }; },
      async layerfsBranchStatus(s: { branch: string; mountName?: string }) {
        return { project: "workspace", branch: s.branch, headCommit: unkHeads.get(s.branch) ?? C_UNK_0, baseLayer: LAYER_UNK_0, mounted: true, dirty: false, changesCount: 0, branchMoved: false, mountName: s.mountName ?? "ws" };
      },
      async layerfsBranchInspect(iOpts: { branch: string }) {
        const head = unkHeads.get(iOpts.branch);
        if (!head && iOpts.branch !== "work") return { exists: false, project: "workspace", branch: iOpts.branch };
        return {
          exists: true,
          project: "workspace",
          branch: iOpts.branch,
          branchId: deriveLayerfsBranchId(stackId, iOpts.branch),
          headCommit: head ?? C_UNK_0,
          baseLayer: LAYER_UNK_0,
          forkedFrom: C_UNK_0,
        };
      },
      async layerfsCommitInBranch(cOpts: { commit: string }) {
        return { project: "workspace", commit: cOpts.commit, branch: "work", found: true, isAncestor: unkMerged.has(cOpts.commit) };
      },
      async layerfsBranchFork(f: { branch: string }) {
        unkHeads.set(f.branch, C_UNK_0);
        return { branch: f.branch, commit: C_UNK_0, base: C_UNK_0, branchId: deriveLayerfsBranchId(stackId, f.branch), forkedFrom: C_UNK_0, outcome: "forked" as const };
      },
      async layerfsBranchDiff() { return { from: C_UNK_0, to: C_UNK_NEXT, items: [{ path: "x.ts", change: "modified" }], nextCursor: null }; },
      async layerfsBranchMerge(m: { into: string; from: string }) {
        const fromHead = unkHeads.get(m.from) ?? C_UNK_0;
        unkMerged.add(fromHead);
        unkHeads.set(m.into, C_UNK_MERGE);
        return { status: "merged" as const, branch: m.into, commit: C_UNK_MERGE, parent: C_UNK_0, secondParent: fromHead, overwritten: [], overwrittenCount: 0 };
      },
      async layerfsBranchRemove(r: { branch: string }) {
        unkHeads.delete(r.branch);
        return { removed: true, branch: r.branch };
      },
      async exec() {
        execEntered = true;
        await new Promise<void>(resolve => { releaseExec = resolve; });
        return { stdout: "done", stderr: "", code: 0, timedOut: false, truncated: false };
      },
      async abortExec() {
        if (abortThrow) throw new Error("sandbox_unavailable");
        releaseExec();
        return { status: "killed" as const, confirmed: true };
      },
    });

    await runInDurableObject(parentSbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsEnv);
      const internal = inst as unknown as {
        client: unknown;
        isContainerReady: () => boolean;
        createSubClient: () => unknown;
        workspace: { deps: Record<string, unknown> };
      };
      const def = makeRt();
      internal.client = def;
      internal.isContainerReady = () => true;
      internal.createSubClient = makeRt;
      internal.workspace.deps.runtime = def;
      internal.workspace.deps.runtimeReady = () => true;
    });
    await parentSbx.setStorageMode("layerfs");

    let subId = "";
    let subForceId = "";
    let inbound: Record<string, unknown> | undefined;
    let codingPromise: Promise<unknown> | undefined;
    let execPromise: Promise<unknown> | undefined;
    try {
      await runInDurableObject(thread("owner"), async inst => {
        const host = inst as unknown as {
          database: { get<T>(sql: string, ...args: unknown[]): Promise<T | undefined> };
          subagents: ParentSubagents;
          subagentHost: ThreadSubagentRuntime;
        };
        Object.assign((host.subagentHost as unknown as { deps: { env: Record<string, unknown> } }).deps.env, lfsEnv);
        inbound = await host.database.get<Record<string, unknown>>("SELECT * FROM inbound ORDER BY rowid DESC LIMIT 1");
        const mkApi = (taskId: string) => ({ conversationId: "conv:unk-suite", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
        const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
        const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(inbound as never, sel);
        const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

        const res = await tool.execute({
          action: "spawn",
          task: "长提交测试未知确认后重查解锁",
          summary: "未知确认重查解锁",
          sandboxId: parentResource.id,
          sandbox: "branch",
        }, mkApi("task-unk-1"), ctx);
        subId = idOf((res.output?.[0] as { text: string }).text);

        const res2 = await tool.execute({
          action: "spawn",
          task: "长执行测试未知确认后强删",
          summary: "未知确认强删",
          sandboxId: parentResource.id,
          sandbox: "branch",
        }, mkApi("task-unk-2"), ctx);
        subForceId = idOf((res2.output?.[0] as { text: string }).text);
      });

      const sbxCoding = (id: string, operation: Record<string, unknown>) =>
        (thread("owner") as unknown as { subagentCoding(subId: string, op: Record<string, unknown>): Promise<unknown> }).subagentCoding(id, operation);

      // Case 1: cancel during in-flight committing stage -> blocked_unknown; once commit finishes, re-confirm transitions to active
      commitThrow = true;
      codingPromise = sbxCoding(subId, { kind: "write", operationId: "op-commit-hang", path: "f.ts", content: "v1" });
      await vi.waitFor(() => expect(commitGateEntered).toBe(true), { timeout: 3_000 });

      const cancelUnknown = await thread("owner").cancelSubagentDetailed(subId, 30);
      expect(cancelUnknown?.cancellation.confirmation).toBe("unknown");

      await runInDurableObject(thread("owner"), async inst => {
        const host = inst as unknown as {
          subagents: ParentSubagents;
          subagentHost: ThreadSubagentRuntime;
        };
        const mkApi = (taskId: string) => ({ conversationId: "conv:unk-suite", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
        const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
        const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(inbound as never, sel);
        const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

        expect((await host.subagents.workspaceOf(subId))?.reclaimStatus).toBe("blocked_unknown");

        const mergeBlocked = await tool.execute({ action: "merge", id: subId }, mkApi("m-unk"), ctx);
        expect(mergeBlocked.isError).toBe(true);
        expect((mergeBlocked.output?.[0] as { text: string }).text).toContain("blocked_unknown");

        const reclaimBlocked = await tool.execute({ action: "reclaim", id: subId }, mkApi("r-unk"), ctx);
        expect(reclaimBlocked.isError).toBe(true);
        expect((reclaimBlocked.output?.[0] as { text: string }).text).toContain("blocked_unknown");
      });

      commitThrow = false;
      await runInDurableObject(parentSbx, () => { releaseCommit(); });
      await codingPromise;

      const reconfirm = await thread("owner").cancelSubagentDetailed(subId, 30);
      expect(reconfirm?.cancellation.confirmation).toBe("confirmed");

      // Case 2: aborted exec timing out confirmation -> blocked_unknown; force=true reclaim still works directly
      execPromise = sbxCoding(subForceId, { kind: "exec", operationId: "op-exec-hang", command: "sleep 10", timeoutMs: 30_000 });
      await vi.waitFor(() => expect(execEntered).toBe(true), { timeout: 3_000 });
      const cancelExecUnknown = await thread("owner").cancelSubagentDetailed(subForceId, 30);
      expect(cancelExecUnknown?.cancellation.confirmation).toBe("unknown");
      await runInDurableObject(parentSbx, () => { releaseExec(); });
      await execPromise;

      await runInDurableObject(thread("owner"), async inst => {
        const host = inst as unknown as {
          subagents: ParentSubagents;
          subagentHost: ThreadSubagentRuntime;
        };
        const mkApi = (taskId: string) => ({ conversationId: "conv:unk-suite", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
        const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
        const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(inbound as never, sel);
        const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

        expect((await host.subagents.workspaceOf(subId))?.reclaimStatus).toBe("active");
        const mergeUnlocked = await tool.execute({ action: "merge", id: subId }, mkApi("m-ok"), ctx);
        expect(mergeUnlocked.isError).not.toBe(true);
        const reclaimUnlocked = await tool.execute({ action: "reclaim", id: subId }, mkApi("r-ok"), ctx);
        expect(reclaimUnlocked.isError).not.toBe(true);
        expect((await host.subagents.workspaceOf(subId))?.reclaimStatus).toBe("reclaimed");

        expect((await host.subagents.workspaceOf(subForceId))?.reclaimStatus).toBe("blocked_unknown");
        const reclaimForce = await tool.execute({ action: "reclaim", id: subForceId, force: true }, mkApi("r-force"), ctx);
        expect(reclaimForce.isError).not.toBe(true);
        expect((await host.subagents.workspaceOf(subForceId))?.reclaimStatus).toBe("reclaimed");
      });
    } finally {
      await runInDurableObject(parentSbx, () => { releaseCommit(); releaseExec(); }).catch(() => {});
      await codingPromise?.catch(() => {});
      await execPromise?.catch(() => {});
      hold.open();
      await parentSbx.purge().catch(() => {});
      await resourcesDo.delete("owner", parentResource.id).catch(() => {});
    }
  });

  async function setupLayerfsBranchPool(sharedCount = 0) {
    const { handleLayerfsGateway } = await import("../src/sandbox/layerfs-gateway");
    await login();
    await seedThreadInput("owner", 10000001, 903);

    const resourcesDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resourcesDo.create("owner", "layerfs-p0-unblock", { label: "p0", storage: "layerfs" });
    const parentSbx = env.SANDBOX.getByName(parentResource.name);
    const stackId = "31" + "ef".repeat(16);
    const LAYER_0 = "32" + "01".repeat(32);
    const C_BASE = "12" + "55".repeat(32);
    const C_MERGED = "12" + "77".repeat(32);

    const branchHeads: Record<string, string | null> = { work: C_BASE };
    const mergedCommits = new Set<string>();
    const mounts = new Map<string, { branch: string; readOnly: boolean; path: string }>();
    const dirtyBranches = new Set<string>(["work"]);
    const committedDiffs = new Map<string, Array<{ path: string; change: string }>>();
    const failBranches = new Set<string>();
    const activeGatewayIntents = new Map<string, Record<string, unknown>>();
    const changeLog: Array<{ seq: number; kind: string; payload: Record<string, unknown> }> = [
      { seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: "53".repeat(32) } } },
    ];
    let childSubMountAttempts = 0;

    const realGatewayStore = {
      async fetch(req: RequestInfo | URL, init?: RequestInit) {
        const request = new Request(req, init);
        const u = new URL(request.url);
        const txt = request.method === "POST" ? await request.text() : "";
        const body = txt ? JSON.parse(txt) as Record<string, unknown> : {};
        if (u.pathname.endsWith("/v1/health")) return Response.json({ ok: true });
        if (u.pathname.endsWith("/v1/open")) {
          return Response.json({ ok: true, incarnation: 1, head_seq: changeLog.at(-1)?.seq ?? 0, snapshot_seq: null, compacted_seq: 0 });
        }
        if (u.pathname.endsWith("/v1/sync")) {
          const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
          return Response.json({ reset_required: false, incarnation: 1, head_seq: changeLog.at(-1)?.seq ?? 0, entries: changeLog.filter(e => e.seq > afterSeq), has_more: false });
        }
        if (u.pathname.endsWith("/v1/lease/heartbeat")) {
          return Response.json({ lease_id: body.lease_id, active: body.release !== true, expires_ms: Date.now() + 60_000 });
        }
        if (u.pathname.endsWith("/v1/history/op")) {
          if (body.op === "gc_register_mount") {
            const intent = body.intent as Record<string, unknown>;
            activeGatewayIntents.set(String(intent.op_id).toLowerCase(), intent);
            changeLog.push({ seq: changeLog.length + 1, kind: "gc_register", payload: { ...intent, state: "live", uncertain: 0, evidence: null } });
            return Response.json({ markers: { kind: "not_read" } });
          }
          if (body.op === "gc_release") {
            changeLog.push({ seq: changeLog.length + 1, kind: "gc_release", payload: { op_id: body.op_id } });
            return Response.json({ released: activeGatewayIntents.delete(String(body.op_id).toLowerCase()) });
          }
          if (body.op === "gc_remove_branch") {
            const branchId = String(body.branch).toLowerCase();
            for (const intent of activeGatewayIntents.values()) {
              if (String(intent.scope_id).toLowerCase() === branchId && intent.kind === "mount") {
                return Response.json({ error: { code: "busy_op", message: "mount active" } }, { status: 409 });
              }
            }
            return Response.json({ ok: true });
          }
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    } as unknown as Fetcher;

    const lfsEnv = {
      LAYERFS_STORE: realGatewayStore,
      LAYERFS_STORE_TOKEN: "tok",
      LAYERFS_SIGNING_KEY: "b".repeat(64),
      PUBLIC_ORIGIN: "https://joule.test",
    };

    const callGatewayMountLifecycle = async (cfg: { storeBaseUrl?: string; storeKey?: string; storeToken?: string; branch?: string }, opHex: string) => {
      const gwEnv = { ...env, ...lfsEnv } as unknown as Env;
      const bId = deriveLayerfsBranchId(stackId, cfg.branch ?? "work");
      const base = `${cfg.storeBaseUrl}/stores/${cfg.storeKey}`;
      const openRes = await handleLayerfsGateway(new Request(`${base}/v1/open`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.storeToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ discover: true }),
      }), gwEnv);
      expect(openRes?.status).toBe(200);
      const regRes = await handleLayerfsGateway(new Request(`${base}/v1/history/op`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.storeToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          op: "gc_register_mount",
          intent: { op_id: opHex, kind: "mount", scope_kind: "branch", scope_id: bId, branch: cfg.branch, project: "workspace", workspace: "ab".repeat(32), sandbox: "host", machine: "linux-host", owner_runtime: "pid:100@1", owner_boot: "boot:1" },
          stack: stackId,
        }),
      }), gwEnv);
      expect(regRes?.status).toBe(200);
    };

    const releaseGatewayMount = async (cfg: { storeBaseUrl?: string; storeKey?: string; storeToken?: string }, opHex: string) => {
      const gwEnv = { ...env, ...lfsEnv } as unknown as Env;
      const res = await handleLayerfsGateway(new Request(`${cfg.storeBaseUrl}/stores/${cfg.storeKey}/v1/history/op`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.storeToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ op: "gc_release", op_id: opHex }),
      }), gwEnv);
      expect(res?.status).toBe(200);
    };

    const makeMockClient = (opts: { mountName: string; rootPath: string; readOnly: boolean; gwOpHex?: string }) => {
      let mountedCfg: { storeBaseUrl?: string; storeKey?: string; storeToken?: string; branch?: string } | null = null;
      return {
        ...sandboxRuntimeFixture().client,
        async layerfsMount(cfg: { storeBaseUrl?: string; storeKey?: string; storeToken?: string; branch?: string; mountName?: string; mountPath?: string; readOnly?: boolean }) {
          if (opts.mountName !== "ws") {
            childSubMountAttempts += 1;
            if (cfg.branch && failBranches.has(cfg.branch)) {
              throw new Error(`workspace_setup_failed:${JSON.stringify({
                failedStep: "project", lastCompletedStep: "attach", errorClass: "cli_not_found", cliCode: "NotFound", exitCode: 125, ms: 50,
                steps: [{ step: "attach", status: "ok", ms: 10 }, { step: "project", status: "failed", ms: 40 }],
              })}`);
            }
          }
          if (opts.gwOpHex && cfg.storeBaseUrl && cfg.storeToken) {
            await callGatewayMountLifecycle(cfg, opts.gwOpHex);
            mountedCfg = cfg;
          }
          mounts.set(cfg.mountName ?? opts.mountName, { branch: cfg.branch ?? "work", readOnly: Boolean(cfg.readOnly), path: cfg.mountPath ?? opts.rootPath });
          return { mounted: true as const, path: cfg.mountPath ?? opts.rootPath };
        },
        async layerfsUnmount(uOpts?: { mountName?: string }) {
          if (mountedCfg && opts.gwOpHex) {
            await releaseGatewayMount(mountedCfg, opts.gwOpHex);
            mountedCfg = null;
          }
          mounts.delete(uOpts?.mountName ?? opts.mountName);
          return { unmounted: true, stillMounted: false };
        },
        async layerfsRemount(cfg: { branch?: string }) {
          mounts.set("ws", { branch: cfg.branch ?? "work", readOnly: false, path: "/workspace" });
          return { mounted: true as const, path: "/workspace" };
        },
        async layerfsBranchStatus(sOpts: { branch: string; mountName?: string; skipWorkspaceStatus?: boolean }) {
          const m = sOpts.skipWorkspaceStatus ? undefined : mounts.get(sOpts.mountName ?? opts.mountName);
          const dirty = !sOpts.skipWorkspaceStatus && m?.branch === sOpts.branch && dirtyBranches.has(sOpts.branch);
          return {
            project: "workspace",
            branch: sOpts.branch,
            headCommit: branchHeads[sOpts.branch] ?? null,
            baseLayer: LAYER_0,
            mounted: Boolean(m && m.branch === sOpts.branch),
            dirty,
            changesCount: dirty ? 1 : 0,
            branchMoved: false,
            mountName: sOpts.mountName ?? opts.mountName,
          };
        },
        async layerfsBranchInspect(iOpts: { branch: string }) {
          const head = branchHeads[iOpts.branch];
          if (!head && iOpts.branch !== "work") return { exists: false, project: "workspace", branch: iOpts.branch };
          return {
            exists: true,
            project: "workspace",
            branch: iOpts.branch,
            branchId: deriveLayerfsBranchId(stackId, iOpts.branch),
            headCommit: head ?? C_BASE,
            baseLayer: LAYER_0,
            forkedFrom: C_BASE,
          };
        },
        async layerfsCommitInBranch(cOpts: { commit: string }) {
          return { project: "workspace", commit: cOpts.commit, branch: "work", found: true, isAncestor: mergedCommits.has(cOpts.commit) };
        },
        async layerfsBranchFork(fOpts: { branch: string; baselineCommit?: string }) {
          branchHeads[fOpts.branch] = fOpts.baselineCommit ?? C_BASE;
          return { branch: fOpts.branch, commit: branchHeads[fOpts.branch] ?? null, base: LAYER_0, branchId: deriveLayerfsBranchId(stackId, fOpts.branch), forkedFrom: branchHeads[fOpts.branch] ?? null, outcome: "forked" as const };
        },
        async layerfsBranchDiff(dOpts: { ref: string }) {
          return { from: C_BASE, to: branchHeads[dOpts.ref] ?? null, items: committedDiffs.get(dOpts.ref) ?? [], nextCursor: null };
        },
        async layerfsBranchMerge(mOpts: { into: string; from: string }) {
          const fromHead = branchHeads[mOpts.from] ?? C_BASE;
          mergedCommits.add(fromHead);
          const prevInto = branchHeads[mOpts.into] ?? C_BASE;
          branchHeads[mOpts.into] = C_MERGED;
          return { status: "merged" as const, branch: mOpts.into, commit: C_MERGED, parent: prevInto, secondParent: fromHead, overwritten: [], overwrittenCount: 0 };
        },
        async layerfsBranchRemove(rOpts: { branch: string }) {
          const branchId = deriveLayerfsBranchId(stackId, rOpts.branch);
          const res = await realGatewayStore.fetch(`https://layerfs-store.internal/stores/k/v1/history/op`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ op: "gc_remove_branch", branch: branchId }),
          });
          if (!res.ok) throw new Error("workspace_conflict");
          delete branchHeads[rOpts.branch];
          return { removed: true, branch: rOpts.branch };
        },
        async writeFile(p: string) {
          if (opts.readOnly) throw new Error("readonly_workspace");
          const m = mounts.get(opts.mountName);
          if (m) {
            branchHeads[m.branch] = "12" + sha256Hex(`write:${m.branch}:${p}`);
            committedDiffs.set(m.branch, [{ path: p, change: "modified" }]);
          }
          return { bytes: 5 };
        },
        async readFile() {
          return { text: "ok", startLine: 1, endLine: 1, totalLines: 1 };
        },
      };
    };

    let parentContainerUp = true;
    await runInDurableObject(parentSbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsEnv);
      const internal = inst as unknown as {
        client: unknown;
        isContainerReady: () => boolean;
        createSubClient: (rec: { mountKey: string; mountName: string; mountPath: string; readOnly: boolean }) => unknown;
        workspace: { deps: Record<string, unknown> };
      };
      const def = makeMockClient({ mountName: "ws", rootPath: "/workspace", readOnly: false });
      internal.client = def;
      internal.isContainerReady = () => parentContainerUp;
      internal.workspace.deps.runtime = def;
      internal.workspace.deps.runtimeReady = () => parentContainerUp;
      internal.workspace.deps.resetRuntime = async () => { parentContainerUp = false; mounts.clear(); return true; };
      internal.createSubClient = rec => makeMockClient({ mountName: rec.mountName, rootPath: rec.mountPath, readOnly: rec.readOnly });
    });
    await parentSbx.setStorageMode("layerfs");
    mounts.set("ws", { branch: "work", readOnly: false, path: "/workspace" });
    if (sharedCount) {
      await runInDurableObject(parentSbx, async sbx => {
        await Promise.all(Array.from({ length: sharedCount }, (_, i) => sbx.forkChildBranch({
          branch: `seed-${i}`, mountKey: `sub:seed-${i}`, registerSubMount: true, readOnly: i % 2 === 1,
        })));
      });
    }

    const wireIso = async (taskId: string, readOnly: boolean, gwOpHex: string) => {
      const isoSeed = `conv:p0-unblock:${taskId}`;
      const isoOpId = "sub-" + sha256Hex(`owner:${isoSeed}`).slice(0, 48);
      const childName = "resource:" + sha256Hex(`owner:create:${isoOpId}`);
      await runInDurableObject(env.SANDBOX.getByName(childName), inst => {
        Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsEnv);
        const internal = inst as unknown as { client: unknown; workspace: { deps: Record<string, unknown> } };
        let running = true;
        Object.defineProperty((inst as unknown as { ctx: object }).ctx, "container", {
          configurable: true, value: { get running() { return running; }, async destroy() { running = false; }, async setInactivityTimeout() {} },
        });
        const def = makeMockClient({ mountName: "ws", rootPath: "/workspace", readOnly, gwOpHex });
        internal.client = def;
        internal.workspace.deps.runtime = def;
        internal.workspace.deps.runtimeReady = () => running;
        internal.workspace.deps.resetRuntime = async () => true;
      });
    };
    return {
      parentSbx, parentResource, lfsEnv, C_BASE, branchHeads, failBranches, dirtyBranches, activeGatewayIntents, wireIso,
      get childSubMountAttempts() { return childSubMountAttempts; },
      stopParent() { parentContainerUp = false; mounts.clear(); },
    };
  }

  it("同容器共享分支和快照共用 16 个名额，满额时派发前拒绝，普通回收后逐个复用", async () => {
    fakeRemote();
    vi.spyOn(SubagentDO.prototype, "start").mockResolvedValue({ status: "done", version: 1 });
    const { parentResource, branchHeads, lfsEnv, wireIso } = await setupLayerfsBranchPool(14);
    await wireIso("isolated", false, "c1".repeat(16));
    const baseline = vi.spyOn(SandboxDO.prototype, "branchBaseline");
    await runInDurableObject(thread("owner"), async (inst, state) => {
      const { subagents, subagentHost } = inst as unknown as { subagents: ParentSubagents; subagentHost: ThreadSubagentRuntime };
      Object.assign((subagentHost as unknown as { deps: { env: object } }).deps.env, lfsEnv);
      const sql = state.storage.sql;
      const parentSbx = env.SANDBOX.getByName(parentResource.name);
      for (const sub of await parentSbx.subMountSummary()) {
        sql.exec(`INSERT INTO subagent_workspaces(subagent_id,parent_sandbox_id,mode,placement,storage_kind,project,branch,mount_key,reclaim_status,created_at,updated_at)
          VALUES (?,?,?,'shared','layerfs','workspace',?,?,?,0,0)`,
          sub.branch, parentResource.id, sub.readOnly ? "snapshot" : "branch", sub.branch, sub.mountKey, sub.readOnly ? "blocked_pinned" : "active");
      }
      const inbound = sql.exec("SELECT * FROM inbound ORDER BY rowid DESC LIMIT 1").one();
      const tool = subagents.tool((_api, _ctx, sel) => subagentHost.subagentCaller(inbound as never, sel), async () => ({ provider: "faux", id: "test" }));
      const api = (taskId: string) => ({ conversationId: "conv:p0-unblock", taskId } as unknown as Parameters<typeof tool.execute>[1]);
      const ctx = {} as Parameters<typeof tool.execute>[2];
      const dispatch = (task: string, sandbox: "branch" | "snapshot", sandboxPlacement: "shared" | "isolated" = "shared") =>
        tool.execute({ action: "spawn", task, sandbox, sandboxId: parentResource.id, sandboxPlacement, autoCommit: true }, api(task), ctx);
      expect((await dispatch("writer", "branch")).isError).not.toBe(true);
      const readers = await Promise.all([dispatch("reader-1", "snapshot"), dispatch("reader-2", "snapshot")]);
      expect(readers.filter(result => !result.isError)).toHaveLength(1);
      expect(readers.find(result => result.isError)?.output?.[0]).toMatchObject({ text: expect.stringContaining("shared_submount_capacity") });
      expect(await parentSbx.subMountSummary()).toHaveLength(16);
      baseline.mockClear();
      const before = Object.keys(branchHeads);
      expect(before).toHaveLength(17);
      const children = sql.exec<{ id: string; mode: "branch" | "snapshot" }>(
        "SELECT s.id, w.mode FROM subagents s JOIN subagent_workspaces w ON s.id=w.subagent_id ORDER BY w.mode",
      ).toArray();
      expect(children.map(child => child.mode)).toEqual(["branch", "snapshot"]);
      for (const { mode } of children) {
        const result = await dispatch(`overflow-${mode}`, mode);
        expect(result.isError).toBe(true);
        const text = (result.output?.[0] as { text: string }).text;
        for (const token of ["shared_submount_capacity", "17/17", "父挂载 1", "16/16", "未创建分支或子任务", "reclaim", 'sandboxPlacement="isolated"']) {
          expect(text).toContain(token);
        }
      }
      expect(baseline).not.toHaveBeenCalled();
      expect(Object.keys(branchHeads)).toEqual(before);
      expect(sql.exec("SELECT COUNT(*) AS n FROM subagents").one().n).toBe(2);
      expect(sql.exec("SELECT COUNT(*) AS n FROM subagent_workspaces").one().n).toBe(16);
      expect((await dispatch("isolated", "branch", "isolated")).isError).not.toBe(true);
      expect(await parentSbx.subMountSummary()).toHaveLength(16);
      for (const { id, mode } of children) {
        const result = await tool.execute({ action: "reclaim", id }, api(`release-${mode}`), ctx);
        expect(result.details).toMatchObject({ status: "reclaimed" });
        expect(await parentSbx.subMountSummary()).toHaveLength(15);
        expect((await dispatch(`reuse-${mode}`, mode)).isError).not.toBe(true);
        expect(await parentSbx.subMountSummary()).toHaveLength(16);
      }
    });
  });

  it("并发 forkChildBranch 争用最后一个名额只创建一个分支，满额仍允许重放", async () => {
    fakeRemote();
    const { parentSbx, branchHeads } = await setupLayerfsBranchPool(15);
    await runInDurableObject(parentSbx, async sbx => {
      const requests = [
        { branch: "writer", mountKey: "sub:writer", registerSubMount: true },
        { branch: "reader", mountKey: "sub:reader", registerSubMount: true, readOnly: true, forkFrom: "seed-0" },
      ];
      const results = await Promise.allSettled(requests.map(request => sbx.forkChildBranch(request)));
      const winner = results.findIndex(result => result.status === "fulfilled");
      expect(winner).toBeGreaterThanOrEqual(0);
      expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("shared_submount_capacity:") } });
      expect(branchHeads).not.toHaveProperty(requests[1 - winner].branch);
      const ready = vi.spyOn(WorkspaceManager.prototype, "serialReady");
      await expect(sbx.forkChildBranch(requests[1 - winner])).rejects.toThrow("shared_submount_capacity:");
      expect(ready).not.toHaveBeenCalled();
      await expect(sbx.forkChildBranch(requests[winner])).resolves.toMatchObject({ branch: requests[winner].branch });
      expect(await sbx.subMountSummary()).toHaveLength(16);
    });
  });

  it("reclaims pre-execution failed shared empty branches cleanly after container restart, and drives isolated 2-write-1-read through real gateway ACLs", async () => {
    const hold = gate();
    fakeRemote();
    twoModels([], [
      { text: "shared empty fail", after: hold.promise },
      { text: "shared writer ok", after: hold.promise },
      { text: "iso w1 ok", after: hold.promise },
      { text: "iso w2 ok", after: hold.promise },
      { text: "iso ro ok", after: hold.promise },
    ]);
    const pool = await setupLayerfsBranchPool();
    const { parentResource, lfsEnv, C_BASE, failBranches, dirtyBranches, activeGatewayIntents, wireIso } = pool;
    await wireIso("iso-w1", false, "c1".repeat(16));
    await wireIso("iso-w2", false, "c2".repeat(16));
    await wireIso("iso-ro", true, "c3".repeat(16));

    let sharedEmptyId = "";
    let sharedWriterId = "";
    let isoW1Id = "";
    let isoW2Id = "";
    let isoRoId = "";
    let ownerInbound: Record<string, unknown> | undefined;

    await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as {
        database: { get<T>(sql: string, ...args: unknown[]): Promise<T | undefined> };
        subagents: ParentSubagents;
        subagentHost: ThreadSubagentRuntime;
      };
      Object.assign((host.subagentHost as unknown as { deps: { env: Record<string, unknown> } }).deps.env, lfsEnv);
      ownerInbound = await host.database.get<Record<string, unknown>>("SELECT * FROM inbound ORDER BY rowid DESC LIMIT 1");
      const mkApi = (taskId: string) => ({ conversationId: "conv:p0-unblock", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
      const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
      const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(ownerInbound as never, sel);
      const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

      // Shared branch that fails pre-execution on first write (never mounts submount)
      const rSharedEmpty = await tool.execute({
        action: "spawn", task: "empty fail", sandboxId: parentResource.id, sandbox: "branch", sandboxPlacement: "shared", commit: C_BASE,
      }, mkApi("shared-empty"), ctx);
      sharedEmptyId = idOf((rSharedEmpty.output?.[0] as { text: string }).text);
      failBranches.add((await host.subagents.workspaceOf(sharedEmptyId))!.branch!);
      const preExecErr = await host.subagentHost.subagentCoding(sharedEmptyId, { kind: "write", operationId: "w-se", path: "a.ts", content: "x" });
      expect(preExecErr.isError).toBe(true);
      expect((preExecErr.output?.[0] as { text: string }).text).toContain("workspace_setup_failed");

      // Shared writer that commits changes (must still refuse regular reclaim)
      const rSharedWriter = await tool.execute({
        action: "spawn", task: "real work", sandboxId: parentResource.id, sandbox: "branch", sandboxPlacement: "shared", commit: C_BASE,
      }, mkApi("shared-writer"), ctx);
      sharedWriterId = idOf((rSharedWriter.output?.[0] as { text: string }).text);
      expect((await host.subagentHost.subagentCoding(sharedWriterId, { kind: "write", operationId: "w-sw", path: "real.ts", content: "ok" })).isError).not.toBe(true);

      // Isolated 2 writers + 1 reader cold-mounting via real handleLayerfsGateway ACLs (gc_register_mount)
      isoW1Id = idOf(((await tool.execute({ action: "spawn", task: "iso w1", sandboxId: parentResource.id, sandbox: "branch", sandboxPlacement: "isolated", commit: C_BASE }, mkApi("iso-w1"), ctx)).output?.[0] as { text: string }).text);
      isoW2Id = idOf(((await tool.execute({ action: "spawn", task: "iso w2", sandboxId: parentResource.id, sandbox: "branch", sandboxPlacement: "isolated", commit: C_BASE }, mkApi("iso-w2"), ctx)).output?.[0] as { text: string }).text);
      isoRoId = idOf(((await tool.execute({ action: "spawn", task: "iso ro", sandboxId: parentResource.id, sandbox: "snapshot", sandboxPlacement: "isolated", commit: C_BASE }, mkApi("iso-ro"), ctx)).output?.[0] as { text: string }).text);

      expect((await host.subagentHost.subagentCoding(isoW1Id, { kind: "write", operationId: "w-iw1", path: "w1.ts", content: "1" })).isError).not.toBe(true);
      expect((await host.subagentHost.subagentCoding(isoW2Id, { kind: "write", operationId: "w-iw2", path: "w2.ts", content: "2" })).isError).not.toBe(true);
      expect((await host.subagentHost.subagentCoding(isoRoId, { kind: "read", operationId: "r-iro", path: "README.md" })).isError).not.toBe(true);
      expect(activeGatewayIntents.size).toBe(3);
    });

    for (const sid of [sharedEmptyId, sharedWriterId, isoW1Id, isoW2Id, isoRoId]) {
      expect(await (await admin("POST", `/admin/subagents/${sid}/cancel?thread=owner`)).json()).toMatchObject({ status: "cancelled" });
    }

    // Simulate container restart + dirty parent `/workspace` before reclaiming empty shared branch
    pool.stopParent();
    dirtyBranches.add("work");
    const subAttemptsBeforeReclaim = pool.childSubMountAttempts;

    await runInDurableObject(thread("owner"), async (inst, state) => {
      const host = inst as unknown as { subagents: ParentSubagents; subagentHost: ThreadSubagentRuntime };
      const mkApi = (taskId: string) => ({ conversationId: "conv:p0-unblock", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
      const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
      const callerFn: Parameters<ParentSubagents["tool"]>[0] = (_api, _c, sel) => host.subagentHost.subagentCaller(ownerInbound as never, sel);
      const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));

      // Regular reclaim (NO force) on pre-execution failed empty shared branch after restart MUST succeed and MUST NOT cold-mount child submount!
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const serial = WorkspaceManager.prototype.serial;
      const queue = vi.spyOn(WorkspaceManager.prototype, "serial").mockImplementation(function (this: WorkspaceManager, work) {
        void serial.call(this, async () => { now += 5; });
        return serial.call(this, work);
      });
      let reclaimEmpty: Awaited<ReturnType<typeof tool.execute>>;
      try {
        reclaimEmpty = await tool.execute({ action: "reclaim", id: sharedEmptyId }, mkApi("rec-empty"), ctx);
      } finally {
        queue.mockRestore();
        clock.mockRestore();
      }
      expect(reclaimEmpty.isError).not.toBe(true);
      expect(reclaimEmpty.output?.[0]).toMatchObject({ text: expect.stringContaining("父工作区历史队列等待 15") });
      expect(reclaimEmpty.details).toMatchObject({ timing: { historyQueueWaitMs: 15 } });
      const audit = state.storage.sql.exec<{ detail: string }>("SELECT detail FROM events WHERE kind='subagent_reclaim' AND json_extract(detail,'$.id')=?", sharedEmptyId).one();
      expect(JSON.parse(audit.detail).timing).toEqual((reclaimEmpty.details as { timing: unknown }).timing);
      expect(pool.childSubMountAttempts).toBe(subAttemptsBeforeReclaim);
      expect((await host.subagents.workspaceOf(sharedEmptyId))?.mergeStatus).toBe("skipped");
      expect((await host.subagents.workspaceOf(sharedEmptyId))?.reclaimStatus).toBe("reclaimed");

      // Unmerged shared writer with real changes MUST STILL refuse regular reclaim
      const reclaimDirtyBlocked = await tool.execute({ action: "reclaim", id: sharedWriterId }, mkApi("rec-dirty"), ctx);
      expect(reclaimDirtyBlocked.isError).toBe(true);
      expect((reclaimDirtyBlocked.output?.[0] as { text: string }).text).toContain("未合并");

      // Clean parent dirty flag, then diff -> merge -> remount -> regular reclaim on isolated 2w + 1r (with gc_release before branch remove!)
      dirtyBranches.delete("work");
      expect((await tool.execute({ action: "diff", id: isoW1Id }, mkApi("d-iw1"), ctx)).isError).not.toBe(true);
      expect((await tool.execute({ action: "merge", id: isoW1Id }, mkApi("m-iw1"), ctx)).isError).not.toBe(true);
      expect((await tool.execute({ action: "merge", id: isoW2Id }, mkApi("m-iw2"), ctx)).isError).not.toBe(true);
      expect((await tool.execute({ action: "reclaim", id: isoW1Id }, mkApi("r-iw1"), ctx)).isError).not.toBe(true);
      expect((await tool.execute({ action: "reclaim", id: isoW2Id }, mkApi("r-iw2"), ctx)).isError).not.toBe(true);
      expect((await tool.execute({ action: "reclaim", id: isoRoId }, mkApi("r-iro"), ctx)).isError).not.toBe(true);
      const isoAudit = state.storage.sql.exec<{ detail: string }>("SELECT detail FROM events WHERE kind='subagent_reclaim' AND json_extract(detail,'$.id')=?", isoRoId).one();
      const isoLifecycle = JSON.parse(isoAudit.detail).containerLifecycle;
      expect(isoLifecycle).toEqual({
        totalContainerSeconds: expect.any(Number),
        extraContainerSeconds: 0,
        coldStartCount: 1,
      });
      expect(isoLifecycle.totalContainerSeconds).toBeGreaterThanOrEqual(0);
      expect(activeGatewayIntents.size).toBe(0);
      expect((await tool.execute({ action: "reclaim", id: sharedWriterId, force: true }, mkApi("r-sw"), ctx)).isError).not.toBe(true);
    });

    try {
      expect((await admin("DELETE", `/admin/threads/owner/workspace/resources/${parentResource.id}`)).status).toBe(200);
    } finally {
      hold.open();
    }
  });

  it("persists a merge across remount failure and protects nine workspaces until holder release or proven owner death", async () => {
    const { deriveLayerfsBranchId } = await import("../src/sandbox/layerfs-identity");
    const hold = gate();
    fakeRemote();
    twoModels([], [{ text: "done", after: hold.promise }]);
    await login();
    await seedThreadInput("owner", 10000002, 904);

    const resourcesDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const parentResource = await resourcesDo.create("owner", "layerfs-239-9tasks", { label: "parent", storage: "layerfs" });
    const parentSbx = env.SANDBOX.getByName(parentResource.name);
    const stackId = "31" + "77".repeat(16);
    const LAYER_0 = "32" + "01".repeat(32);
    const C_BASE = "12" + "10".repeat(32);
    const C_WORK_CUR = "12" + "20".repeat(32);

    type BranchState = {
      exists: boolean;
      head: string;
      dirty?: boolean;
      ancestors: Record<string, Set<string>>;
      diffs: Array<{ path: string; change: string }>;
      holder?: { op: string; kind: string; status: string; uncertain: boolean; safe: boolean; liveness?: string };
    };
    const branches = new Map<string, BranchState>();
    const syncEntries: Array<{ seq: number; kind: string; payload: Record<string, unknown> }> = [
      { seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: "54".repeat(32) } } },
    ];
    let remountShouldDeny = false;
    let parentRunning = true;
    const repairOps: Array<{ branch: string; action: string; op?: string }> = [];
    const mergeCalls: Array<{ from: string; into: string }> = [];

    const storeReads: string[] = [];
    const mockStore = {
      async fetch(req: RequestInfo | URL, init?: RequestInit) {
        const u = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url);
        if (u.pathname.endsWith("/v1/open") || u.pathname.endsWith("/v1/sync")) storeReads.push(u.pathname.split("/").at(-1)!);
        const bodyTxt = req instanceof Request ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
        const body = bodyTxt ? JSON.parse(bodyTxt) as { discover?: boolean } : {};
        if (u.pathname.endsWith("/v1/open")) {
          if (body.discover !== true) return Response.json({ code: "invalid_input" }, { status: 400 });
          return Response.json({ ok: true, incarnation: 1, head_seq: syncEntries.at(-1)?.seq ?? 1, snapshot_seq: null, compacted_seq: 0 });
        }
        if (u.pathname.endsWith("/v1/sync")) {
          const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
          return Response.json({
            reset_required: false,
            incarnation: 1,
            head_seq: syncEntries.at(-1)?.seq ?? 1,
            entries: syncEntries.filter(e => e.seq > afterSeq),
            has_more: false,
          });
        }
        return Response.json({ ok: true });
      },
    };

    const setBranch = (name: string, state: BranchState) => {
      branches.set(name, state);
      if (state.holder) {
        syncEntries.push({
          seq: syncEntries.length + 1,
          kind: "gc_register",
          payload: {
            op_id: state.holder.op,
            kind: state.holder.kind,
            scope_kind: "branch",
            scope_id: deriveLayerfsBranchId(stackId, name),
            project: "workspace",
            branch: name,
            workspace: "dd".repeat(32),
            sandbox: "host",
            machine: "linux-host",
            owner_runtime: "pid:100@1",
            owner_boot: "boot:1",
            evidence: "place:v1;inc=inc:1",
            state: state.holder.status,
            uncertain: state.holder.uncertain ? 1 : 0,
          },
        });
        if (state.holder.uncertain) {
          syncEntries.push({ seq: syncEntries.length + 1, kind: "gc_mark_uncertain", payload: { op_id: state.holder.op } });
        }
      }
    };

    const mockClient = {
      ...sandboxRuntimeFixture().client,
      async layerfsMount() { return { mounted: true as const, path: "/workspace" }; },
      async layerfsUnmount() { return { unmounted: true, stillMounted: false }; },
      async layerfsRemount() {
        if (remountShouldDeny) {
          throw new SandboxError("permission_denied", {
            command: "workspace mount",
            errorClass: "fs_permission",
            detail: "EACCES on fuse mount dir",
          });
        }
        return { mounted: true as const, path: "/workspace" };
      },
      async layerfsBranchStatus(sOpts: { branch: string; mountName?: string; skipWorkspaceStatus?: boolean }) {
        const st = branches.get(sOpts.branch);
        const mounted = parentRunning && !sOpts.skipWorkspaceStatus && sOpts.branch === "work";
        const dirty = Boolean(st?.dirty);
        return {
          project: "workspace",
          branch: sOpts.branch,
          branchId: deriveLayerfsBranchId(stackId, sOpts.branch),
          headCommit: st?.head ?? (sOpts.branch === "work" ? C_WORK_CUR : C_BASE),
          baseLayer: LAYER_0,
          forkedFrom: sOpts.branch === "work" || sOpts.branch === "alt-target" ? null : C_BASE,
          root: null,
          mounted,
          dirty,
          changesCount: dirty ? 1 : 0,
          branchMoved: false,
          mountName: sOpts.mountName ?? "ws",
        };
      },
      async layerfsBranchInspect(iOpts: { branch: string }) {
        if (iOpts.branch === "work" || iOpts.branch === "alt-target") {
          return { exists: true, project: "workspace", branch: iOpts.branch, branchId: deriveLayerfsBranchId(stackId, iOpts.branch), headCommit: C_WORK_CUR, baseLayer: LAYER_0, root: null };
        }
        const st = branches.get(iOpts.branch);
        if (!st || !st.exists) return { exists: false, project: "workspace", branch: iOpts.branch };
        return {
          exists: true,
          project: "workspace",
          branch: iOpts.branch,
          branchId: deriveLayerfsBranchId(stackId, iOpts.branch),
          headCommit: st.head,
          baseLayer: LAYER_0,
          forkedFrom: C_BASE,
          root: null,
        };
      },
      async layerfsCommitInBranch(cOpts: { commit: string; branch: string }) {
        let isAncestor = false;
        for (const st of branches.values()) {
          const set = st.ancestors[cOpts.branch];
          if (set?.has(cOpts.commit)) isAncestor = true;
        }
        return { project: "workspace", commit: cOpts.commit, branch: cOpts.branch, found: true, isAncestor, ...(isAncestor ? {} : { cliDetailCode: "NotInHistory" as const }) };
      },
      async layerfsBranchDiff(dOpts: { ref: string }) {
        const st = branches.get(dOpts.ref);
        return { from: C_BASE, to: st?.head ?? null, items: st?.diffs ?? [], nextCursor: null };
      },
      async layerfsBranchMerge(mOpts: { into: string; from: string }) {
        mergeCalls.push({ from: mOpts.from, into: mOpts.into });
        const st = branches.get(mOpts.from);
        const mergeCommit = "12" + sha256Hex(`merge:${mOpts.from}:${mOpts.into}`).slice(0, 64);
        if (st) {
          st.ancestors[mOpts.into] ??= new Set();
          st.ancestors[mOpts.into]!.add(st.head);
        }
        return { status: "merged" as const, branch: mOpts.into, commit: mergeCommit, parent: C_WORK_CUR, secondParent: st?.head ?? C_BASE, overwritten: [], overwrittenCount: 0 };
      },
      async layerfsBranchRemove(rOpts: { branch: string }) {
        const st = branches.get(rOpts.branch);
        if (!st || !st.exists) return { removed: true, branch: rOpts.branch, alreadyMissing: true };
        if (st.holder) {
          throw new SandboxError("workspace_conflict", {
            command: "branch remove",
            errorClass: "cli_busy",
            cliCode: "InUse",
            cliDetailCode: "MountsActive",
            cliPhase: "gc_admission",
            exitCode: 125,
          });
        }
        st.exists = false;
        return { removed: true, branch: rOpts.branch };
      },
      async layerfsRepairMountHolders(rOpts: { branch?: string; action: "preview" | "settle" | "release"; operation?: string }) {
        const branch = rOpts.branch ?? "";
        repairOps.push({ branch, action: rOpts.action, op: rOpts.operation });
        const st = branches.get(branch);
        if (rOpts.action === "preview") {
          const h = st?.holder;
          return {
            action: "preview" as const,
            project: "workspace",
            branch,
            branchId: deriveLayerfsBranchId(stackId, branch),
            holders: h ? [{
              operation: h.op,
              kind: h.kind,
              scopeKind: null,
              scopeId: null,
              project: "workspace",
              branch,
              workspace: "dd".repeat(32),
              sandbox: "host",
              machine: "linux-host",
              ownerRuntime: "pid:100@1",
              ownerBoot: "boot:1",
              machineIncarnation: "inc:1",
              status: h.status,
              liveness: h.liveness ?? "uncertain",
              uncertain: h.uncertain,
              safe: h.safe,
            }] : [],
            nextCursor: null,
          };
        }
        if (rOpts.action === "settle" && st?.holder) {
          st.holder.status = "uncertain";
          st.holder.uncertain = true;
          syncEntries.push({ seq: syncEntries.length + 1, kind: "gc_mark_uncertain", payload: { op_id: st.holder.op } });
          return { action: "settle" as const, project: "workspace", branch, holders: [], nextCursor: null, applied: true, operation: rOpts.operation ?? null, status: "uncertain" as const };
        }
        if (rOpts.action === "release" && st?.holder) {
          syncEntries.push({ seq: syncEntries.length + 1, kind: "gc_release_done", payload: { op_id: st.holder.op } });
          st.holder = undefined;
          return { action: "release" as const, project: "workspace", branch, holders: [], nextCursor: null, applied: true, operation: rOpts.operation ?? null, status: "done" as const };
        }
        return { action: rOpts.action, project: "workspace", branch, holders: [], nextCursor: null };
      },
    };

    const lfsEnv = {
      LAYERFS_STORE: mockStore,
      LAYERFS_STORE_TOKEN: "tok",
      LAYERFS_SIGNING_KEY: "c".repeat(64),
      PUBLIC_ORIGIN: "https://joule.test",
    };

    await runInDurableObject(parentSbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsEnv);
      const internal = inst as unknown as { client: unknown; isContainerReady: () => boolean; workspace: { deps: Record<string, unknown> } };
      internal.client = mockClient;
      internal.isContainerReady = () => parentRunning;
      internal.workspace.deps.runtime = mockClient;
      internal.workspace.deps.runtimeReady = () => parentRunning;
    });
    await parentSbx.setStorageMode("layerfs");
    const realStoreKey = (await parentSbx.layerfsStoreIdentity()).storeKey;
    await parentSbx.inspectBranch({ branch: "work" });
    const isoBlockedRes = await resourcesDo.create("owner", "iso-keep-on-fail", { label: "keep", storage: "layerfs", parentSandboxId: parentResource.id, branch: "sa-iso-keep" });
    const runningChildren = new Set(["ret-merged-2"]);
    for (const id of ["ret-merged-2", "ret-merged-3", "ret-snap-1", "ret-empty-2", "red-iso-keep"]) {
      const name = id === "red-iso-keep" ? isoBlockedRes.name : "resource:" + sha256Hex(id);
      await runInDurableObject(env.SANDBOX.getByName(name), child => {
        Object.defineProperty((child as unknown as { ctx: object }).ctx, "container", {
          configurable: true, value: { get running() { return runningChildren.has(id); }, async setInactivityTimeout() {} },
        });
      });
    }

    await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as { initialize(): Promise<void>; database: { run(sql: string, ...args: unknown[]): Promise<unknown> }; subagents: ParentSubagents; subagentHost: ThreadSubagentRuntime };
      await host.initialize();
      const now = Date.now();
      const seedTask = async (input: {
        id: string;
        mode: "branch" | "snapshot";
        placement: "shared" | "isolated";
        branch: string;
        mergeStatus: "none" | "pending" | "merged" | "skipped";
        reclaimStatus?: "active" | "blocked_unknown" | "blocked_pinned";
        sandboxId?: string;
        mountKey?: string;
      }) => {
        await host.database.run(
          "INSERT INTO subagents(id, task, summary, created_at, status, ended_at, identity_json, origin_json, timeout_ms, deadline, child_version) VALUES (?, ?, ?, ?, 'done', ?, '{}', '{}', 60000, ?, 1)",
          input.id, `task ${input.id}`, `summary ${input.id}`, now, now, now + 60000,
        );
        await host.database.run(
          `INSERT INTO subagent_workspaces(subagent_id, parent_sandbox_id, mode, placement, storage_kind, store_key, project, parent_branch, branch, branch_id, sandbox_id, mount_key, mount_path, baseline_commit, head_commit, merge_status, reclaim_status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'layerfs', ?, 'workspace', 'work', ?, ?, ?, ?, '/workspaces/m/sub', ?, ?, ?, ?, ?, ?)`,
          input.id,
          parentResource.id,
          input.mode,
          input.placement,
          realStoreKey,
          input.branch,
          deriveLayerfsBranchId(stackId, input.branch),
          input.sandboxId ?? (input.placement === "shared" ? parentResource.id : null),
          input.mountKey ?? null,
          C_BASE,
          branches.get(input.branch)?.head ?? C_BASE,
          input.mergeStatus,
          input.reclaimStatus ?? "active",
          now,
          now,
        );
      };

      const reclaimIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      const mergedHead = "12" + "de".repeat(32);
      for (const [index, id] of reclaimIds.entries()) {
        const branch = index === 3 ? "sn-count" : `sa-count-${index}`;
        const merged = index === 1;
        setBranch(branch, { exists: true, head: merged ? mergedHead : C_BASE, ancestors: merged ? { work: new Set([mergedHead]) } : {}, diffs: [] });
        await seedTask({ id, branch, mode: index === 3 ? "snapshot" : "branch", placement: "shared", mergeStatus: index === 3 ? "none" : "pending" });
      }
      const preflight = vi.spyOn(SandboxDO.prototype, "verifyBranchForReclaim");
      const retire = vi.spyOn(SandboxDO.prototype, "recoverDeadMountHoldersAndRemoveBranch");
      const inspect = vi.spyOn(mockClient, "layerfsBranchInspect");
      const status = vi.spyOn(mockClient, "layerfsBranchStatus");
      const diff = vi.spyOn(mockClient, "layerfsBranchDiff");
      const ancestor = vi.spyOn(mockClient, "layerfsCommitInBranch");
      const remove = vi.spyOn(mockClient, "layerfsBranchRemove");
      const checkCounts = (items: number, inspections: number, diffs: number, ancestors: number) => {
        expect(preflight).toHaveBeenCalledTimes(items);
        expect(retire).toHaveBeenCalledTimes(items);
        expect(status).toHaveBeenCalledTimes(items);
        expect(inspect).toHaveBeenCalledTimes(inspections);
        expect(diff).toHaveBeenCalledTimes(diffs);
        expect(ancestor).toHaveBeenCalledTimes(ancestors);
        expect(remove).toHaveBeenCalledTimes(items);
        expect(storeReads).toEqual(Array.from({ length: items }, () => ["open", "sync", "open", "sync"]).flat());
        for (const spy of [preflight, retire, inspect, status, diff, ancestor, remove]) spy.mockClear();
        storeReads.length = 0;
      };
      const [single, ...ids] = reclaimIds;
      const tool = host.subagents.tool(async () => ({
        identity: { turn: "message", as: { userId: "10000001", owner: true, nickname: "" } },
        origin: { target: { kind: "private", userId: "10000001" }, selfId: "1", scopeName: "", domain: "owner" },
      }), async () => ({ provider: "faux", id: "test" }));
      const api = { conversationId: "conv:counts", taskId: "counts" } as unknown as Parameters<typeof tool.execute>[1];
      const ctx = {} as Parameters<typeof tool.execute>[2];
      storeReads.length = 0;
      expect((await tool.execute({ action: "reclaim", id: single }, api, ctx)).details).toMatchObject({ status: "reclaimed" });
      checkCounts(1, 4, 1, 0);
      expect(await host.subagents.workspaceRecoveryOf(single)).toMatchObject({ verifiedEmpty: true, branchRemoved: true });
      const batch = await tool.execute({ action: "reclaim", ids }, api, ctx);
      expect(batch.details).toMatchObject({ total: 3, succeeded: 3, failed: 0 });
      checkCounts(3, 6 + 4 + 3, 2, 1);
      expect(await host.subagents.workspaceRecoveryOf(ids[0])).toMatchObject({
        mergedProof: { sourceHead: mergedHead, targetHead: C_WORK_CUR, targetBranch: "work", storeKey: realStoreKey, branchId: deriveLayerfsBranchId(stackId, "sa-count-1") },
      });
      expect((await host.subagents.workspaceOf(ids[0]))?.mergeStatus).toBe("skipped");
      expect((await host.subagents.workspaceRecoveryOf(ids[1])).verifiedEmpty).toBe(true);
      expect((await host.subagents.workspaceRecoveryOf(ids[2])).verifiedEmpty).toBeUndefined();
      const absentId = crypto.randomUUID();
      await seedTask({ id: absentId, branch: "sa-absent", mode: "branch", placement: "shared", mergeStatus: "pending" });
      status.mockRejectedValueOnce(new SandboxError("not_found", {
        command: "branch get", cliCode: "NotFound", cliDetailCode: "NoSuchBranch", errorClass: "cli_not_found",
      }));
      expect((await host.subagentHost.reclaimSubagentWorkspace(absentId)).status).toBe("reclaimed");
      expect(inspect.mock.calls.map(([args]) => args.branch)).toEqual(["sa-absent", "sa-absent"]);
      expect(remove).not.toHaveBeenCalled();
      expect(storeReads).toEqual(["open", "sync", "open", "sync"]);
      for (const spy of [preflight, retire, inspect, status, diff, ancestor, remove]) spy.mockRestore();

      const changed = "sa-changed-during-preflight";
      setBranch(changed, { exists: true, head: C_BASE, ancestors: {}, diffs: [] });
      await seedTask({ id: changed, branch: changed, mode: "branch", placement: "shared", mergeStatus: "pending" });
      const changedDiff = vi.spyOn(mockClient, "layerfsBranchDiff").mockImplementationOnce(async () => {
        branches.get(changed)!.head = mergedHead;
        return { from: C_BASE, to: C_BASE, items: [], nextCursor: null };
      });
      const refused = await host.subagentHost.reclaimSubagentWorkspace(changed);
      changedDiff.mockRestore();
      expect(refused.error).toBe(true);
      expect(refused.text).toContain("并发变更");
      expect((await host.subagents.workspaceOf(changed))?.reclaimPhase ?? "none").toBe("none");
      expect((await host.subagents.workspaceRecoveryOf(changed)).verifiedEmpty).toBeUndefined();
      expect(branches.get(changed)?.exists).toBe(true);
      branches.get(changed)!.head = C_BASE;
      expect((await host.subagentHost.reclaimSubagentWorkspace(changed)).status).toBe("reclaimed");

      const mergeSplitId = "sa-merge-remount-split";
      const C_SPLIT_1 = "12" + "31".repeat(32);
      const C_SPLIT_2 = "12" + "32".repeat(32);
      setBranch("sa-split", { exists: true, head: C_SPLIT_1, ancestors: {}, diffs: [{ path: "a.txt", change: "added" }] });
      await seedTask({ id: mergeSplitId, mode: "branch", placement: "shared", branch: "sa-split", mergeStatus: "pending", mountKey: "sub:split" });

      remountShouldDeny = true;
      const m1 = await host.subagentHost.mergeSubagentWorkspace(mergeSplitId, {});
      expect(m1.error).not.toBe(true);
      expect(m1.text).toContain("permission_denied");
      const wsAfterM1 = await host.subagents.workspaceOf(mergeSplitId);
      expect(wsAfterM1?.mergeStatus).toBe("merged");
      expect(wsAfterM1?.mergeCommit).toBeTruthy();

      const callsBeforeSkip = mergeCalls.length;
      const mSkip = await host.subagentHost.mergeSubagentWorkspace(mergeSplitId, {});
      expect(mSkip.text).toContain("幂等跳过");
      expect(mergeCalls.length).toBe(callsBeforeSkip);

      branches.get("sa-split")!.head = C_SPLIT_2;
      remountShouldDeny = false;
      const m2 = await host.subagentHost.mergeSubagentWorkspace(mergeSplitId, {});
      expect(m2.error).not.toBe(true);
      expect(mergeCalls.length).toBe(callsBeforeSkip + 1);
      const mAlt = await host.subagentHost.mergeSubagentWorkspace(mergeSplitId, { targetBranch: "alt-target" });
      expect(mAlt.error).toBe(true);
      expect(mergeCalls.some(c => c.into === "alt-target")).toBe(false);
      expect((await host.subagentHost.mergeSubagentWorkspace(mergeSplitId, { targetBranch: "sn-read" })).error).toBe(true);
      await seedTask({ id: "snapshot-target", branch: "legacy-snapshot", placement: "shared", mode: "snapshot", mergeStatus: "none" });
      expect((await host.subagentHost.mergeSubagentWorkspace(mergeSplitId, { targetBranch: "legacy-snapshot" })).error).toBe(true);
      expect((await host.subagentHost.reclaimSubagentWorkspace("snapshot-target")).error).not.toBe(true);

      parentRunning = false;
      const nineIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const br = `sa-ret-merged-${i}`;
        const head = "12" + `${40 + i}`.repeat(32);
        const placement = i < 2 ? "shared" : "isolated";
        setBranch(br, {
          exists: true,
          head,
          ancestors: { work: new Set([head]) },
          diffs: [{ path: `f${i}.txt`, change: "added" }],
          holder: { op: `${10 + i}`.repeat(16), kind: "mount", status: "live", liveness: "live", uncertain: false, safe: true },
        });
        const id = `ret-merged-${i}`;
        nineIds.push(id);
        await seedTask({
          id,
          mode: "branch",
          placement,
          branch: br,
          mergeStatus: "pending",
          sandboxId: placement === "isolated" ? "sbx:" + sha256Hex(id) : parentResource.id,
          mountKey: placement === "shared" ? `sub:${id}` : undefined,
        });
      }
      for (let i = 0; i < 2; i++) {
        const br = `sn-ret-${i}`;
        const placement = i === 0 ? "shared" : "isolated";
        setBranch(br, {
          exists: true,
          head: C_BASE,
          ancestors: {},
          diffs: [],
          holder: { op: `${20 + i}`.repeat(16), kind: "mount", status: "live", liveness: "live", uncertain: false, safe: true },
        });
        const id = `ret-snap-${i}`;
        nineIds.push(id);
        await seedTask({
          id,
          mode: "snapshot",
          placement,
          branch: br,
          mergeStatus: "none",
          sandboxId: placement === "isolated" ? "sbx:" + sha256Hex(id) : parentResource.id,
          mountKey: placement === "shared" ? `sub:${id}` : undefined,
        });
      }
      for (let i = 0; i < 3; i++) {
        const br = `sa-ret-empty-${i}`;
        const placement = i < 2 ? "shared" : "isolated";
        setBranch(br, {
          exists: true,
          head: C_BASE,
          ancestors: {},
          diffs: [],
          holder: { op: `${30 + i}`.repeat(16), kind: "mount", status: "live", liveness: "live", uncertain: false, safe: true },
        });
        const id = `ret-empty-${i}`;
        nineIds.push(id);
        await seedTask({
          id,
          mode: "branch",
          placement,
          branch: br,
          mergeStatus: "skipped",
          sandboxId: placement === "isolated" ? "sbx:" + sha256Hex(id) : parentResource.id,
          mountKey: placement === "shared" ? `sub:${id}` : undefined,
        });
      }

      expect((await host.subagentHost.reclaimSubagentWorkspace("ret-merged-2", { force: true })).error).toBe(true);
      expect(repairOps).toHaveLength(0);
      runningChildren.clear();
      const externalRelease = (branch: string) => {
        const state = branches.get(branch)!;
        syncEntries.push({ seq: syncEntries.length + 1, kind: "gc_release_done", payload: { op_id: state.holder!.op } });
        state.holder = undefined;
      };
      for (const sid of nineIds) {
        const branch = (await host.subagents.workspaceOf(sid))!.branch!;
        const refusal = await host.subagentHost.reclaimSubagentWorkspace(sid);
        expect(refusal.error).toBe(true);
        expect(refusal.text).toContain("MountsActive");
        expect(refusal.text).toContain(branches.get(branch)!.holder!.op);
        expect(refusal.text).toContain("owner death not proven");
        expect(refusal.text).toContain('"scopeKind":"branch"');
        expect(refusal.text).toContain(`"scopeId":"${deriveLayerfsBranchId(stackId, branch)}"`);
        expect(branches.get(branch)?.exists).toBe(true);
        expect((await host.subagents.workspaceRecoveryOf(sid)).branchRemoved).not.toBe(true);
        expect(repairOps.filter(c => c.branch === branch).every(c => c.action === "preview")).toBe(true);
        if (sid === "ret-empty-2") branches.get(branch)!.holder!.liveness = "dead";
        else externalRelease(branch);
        const r = await host.subagentHost.reclaimSubagentWorkspace(sid);
        expect(r.error).not.toBe(true);
        if (sid === "ret-empty-2") expect(repairOps.filter(c => c.branch === branch).map(c => c.action)).toEqual(["preview", "preview", "settle", "preview", "release"]);
        expect((await host.subagents.workspaceOf(sid))?.reclaimStatus).toBe("reclaimed");
      }
      for (let i = 0; i < 4; i++) {
        expect((await host.subagents.workspaceOf(`ret-merged-${i}`))?.mergeStatus).toBe("skipped");
      }

      setBranch("sa-uncertain", {
        exists: true,
        head: C_BASE,
        ancestors: {},
        diffs: [],
        holder: { op: "44".repeat(16), kind: "mount", status: "uncertain", uncertain: true, safe: true },
      });
      await seedTask({ id: "red-uncertain", mode: "branch", placement: "shared", branch: "sa-uncertain", mergeStatus: "skipped" });
      const rUnc = await host.subagentHost.reclaimSubagentWorkspace("red-uncertain");
      expect(rUnc.error).toBe(true);
      expect((await host.subagents.workspaceOf("red-uncertain"))?.reclaimStatus).toBe("active");

      const C_LATE = "12" + "99".repeat(32);
      setBranch("sa-late", { exists: true, head: C_LATE, ancestors: {}, diffs: [{ path: "late.txt", change: "added" }] });
      await seedTask({ id: "red-late", mode: "branch", placement: "shared", branch: "sa-late", mergeStatus: "skipped" });
      const rLate = await host.subagentHost.reclaimSubagentWorkspace("red-late");
      expect(rLate.error).toBe(true);
      expect(rLate.text).toContain("未合并");
      expect((await host.subagents.workspaceOf("red-late"))?.reclaimPhase ?? "none").toBe("none");
      await host.database.run(
        `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<55)
         INSERT INTO subagents(id,task,summary,created_at,status,identity_json,origin_json,timeout_ms,deadline,child_version)
         SELECT 'sibling-'||x,'sibling','sibling',?+x,'running','{}',CASE WHEN x=1 THEN ? ELSE '{}' END,60000,?,1 FROM n`,
        now, JSON.stringify({ capabilities: { branch: "sa-late", sandboxId: parentResource.id } }), now + 60000,
      );
      expect(await host.subagents.hasActiveWorkspaceReference({ sandboxId: parentResource.id, runningOnly: true })).toBe(true);
      expect((await host.subagentHost.reclaimSubagentWorkspace("red-late", { force: true })).error).toBe(true);
      expect(branches.get("sa-late")?.exists).toBe(true);
      await host.database.run("DELETE FROM subagents WHERE id LIKE 'sibling-%'");

      setBranch("sa-iso-keep", {
        exists: true,
        head: C_BASE,
        ancestors: {},
        diffs: [],
        holder: { op: "55".repeat(16), kind: "mount", status: "live", uncertain: false, safe: true, liveness: "live" },
      });
      await seedTask({
        id: "red-iso-keep",
        mode: "branch",
        placement: "isolated",
        branch: "sa-iso-keep",
        mergeStatus: "pending",
        reclaimStatus: "blocked_unknown",
        sandboxId: isoBlockedRes.id,
      });
      const rForceBlocked = await host.subagentHost.reclaimSubagentWorkspace("red-iso-keep", { force: true });
      expect(rForceBlocked.error).toBe(true);

      const C_H1 = "12" + "61".repeat(32);
      const C_H2 = "12" + "62".repeat(32);
      setBranch("sa-post-merge-write", {
        exists: true,
        head: C_H1,
        ancestors: { work: new Set([C_H1]) },
        diffs: [{ path: "h2.txt", change: "added" }],
      });
      await seedTask({
        id: "red-h1-h2",
        mode: "branch",
        placement: "shared",
        branch: "sa-post-merge-write",
        mergeStatus: "merged",
      });
      branches.get("sa-post-merge-write")!.head = C_H2;
      const rH2Blocked = await host.subagentHost.reclaimSubagentWorkspace("red-h1-h2");
      expect(rH2Blocked.error).toBe(true);
      expect(rH2Blocked.text).toContain("未合并");

      setBranch("sa-no-base", { exists: true, head: C_BASE, ancestors: {}, diffs: [] });
      await seedTask({ id: "red-no-base", mode: "branch", placement: "shared", branch: "sa-no-base", mergeStatus: "skipped" });
      await host.database.run("UPDATE subagent_workspaces SET baseline_commit=NULL WHERE subagent_id=?", "red-no-base");
      const rNoBase = await host.subagentHost.reclaimSubagentWorkspace("red-no-base");
      expect(rNoBase.error).toBe(true);
      expect((await host.subagents.workspaceOf("red-no-base"))?.reclaimPhase).toBe("fencing");

      await host.subagents.updateWorkspace("red-no-base", { reclaimPhase: "removing_branch" });
      const fencedCode = await host.subagentHost.subagentCoding("red-no-base", { kind: "read", operationId: "r-fenced", path: "a.txt" });
      expect(fencedCode.isError).toBe(true);
      const fencedMerge = await host.subagentHost.mergeSubagentWorkspace("red-no-base", {});
      expect(fencedMerge.error).toBe(true);
      await host.subagents.updateWorkspace("red-no-base", { reclaimPhase: "none" });

      const C_DIRTY = "12" + "71".repeat(32);
      setBranch("sa-dirty-rollback", {
        exists: true,
        head: C_DIRTY,
        dirty: true,
        ancestors: {},
        diffs: [{ path: "dirty.txt", change: "added" }],
      });
      await seedTask({ id: "red-dirty-rollback", mode: "branch", placement: "shared", branch: "sa-dirty-rollback", mergeStatus: "pending" });
      const rDirty = await host.subagentHost.reclaimSubagentWorkspace("red-dirty-rollback");
      expect(rDirty.error).toBe(true);
      expect(rDirty.text).toContain("未提交修改");
      expect((await host.subagents.workspaceOf("red-dirty-rollback"))?.reclaimPhase ?? "none").toBe("none");
      const afterDirtyMerge = await host.subagentHost.mergeSubagentWorkspace("red-dirty-rollback", {});
      expect(afterDirtyMerge.error).not.toBe(true);
      branches.get("sa-dirty-rollback")!.dirty = false;
      const sibSpy = vi.spyOn(host.subagents, "hasSiblingWorkspaceReference")
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      const rRace = await host.subagentHost.reclaimSubagentWorkspace("red-dirty-rollback");
      sibSpy.mockRestore();
      expect(rRace.error).toBe(true);
      expect((await host.subagents.workspaceOf("red-dirty-rollback"))?.reclaimPhase ?? "none").toBe("none");
      const rAfterDirty = await host.subagentHost.reclaimSubagentWorkspace("red-dirty-rollback");
      expect(rAfterDirty.error).not.toBe(true);
      expect((await host.subagents.workspaceOf("red-dirty-rollback"))?.reclaimStatus).toBe("reclaimed");
    });
    expect(await resourcesDo.get("owner", isoBlockedRes.id)).not.toBeNull();

    expect((await admin("DELETE", `/admin/threads/owner/workspace/resources/${parentResource.id}`)).status).toBe(409);

    await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as { subagents: ParentSubagents; subagentHost: ThreadSubagentRuntime };
      for (const name of ["sa-uncertain", "sa-iso-keep"]) {
        const state = branches.get(name)!;
        syncEntries.push({ seq: syncEntries.length + 1, kind: "gc_release_done", payload: { op_id: state.holder!.op } });
        state.holder = undefined;
      }
      expect((await host.subagentHost.reclaimSubagentWorkspace("sa-merge-remount-split")).error).not.toBe(true);
      expect((await host.subagentHost.reclaimSubagentWorkspace("red-uncertain")).error).not.toBe(true);
      expect((await host.subagentHost.reclaimSubagentWorkspace("red-late", { force: true })).error).not.toBe(true);
      expect((await host.subagentHost.reclaimSubagentWorkspace("red-iso-keep", { force: true })).error).not.toBe(true);
      expect((await host.subagentHost.reclaimSubagentWorkspace("red-h1-h2", { force: true })).error).not.toBe(true);
      expect((await host.subagentHost.reclaimSubagentWorkspace("red-no-base", { force: true })).error).not.toBe(true);
    });
    expect(await resourcesDo.get("owner", isoBlockedRes.id)).toBeNull();

    try {
      expect((await admin("DELETE", `/admin/threads/owner/workspace/resources/${parentResource.id}`)).status).toBe(200);
    } finally {
      hold.open();
    }
  });
});

describe("子任务批量合并", () => {
  const ids = ["a", "b", "c"].map(letter => letter.repeat(8) + "-0000-4000-8000-000000000000");
  const branches = ["sa-one", "sa-two", "sa-three"];
  const base = "12" + "0".repeat(64);
  const commits = branches.map(branch => "12" + sha256Hex(branch));
  const sourceHead = (branch: string) => "12" + sha256Hex("source:" + branch);
  const args = { action: "merge" as const, ids };
  const api = { conversationId: "conv:merge", taskId: "merge" } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1];
  const ctx = {} as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
  const mergeTool = (parent: ParentSubagents, owner = true, external = false) => parent.tool(async () => ({
    identity: { turn: "message", as: { userId: "10000001", owner, nickname: "" } },
    origin: { target: { kind: "private", userId: "10000001" }, selfId: "1", scopeName: "", domain: external ? "external" : "owner" },
  }), async () => ({ provider: "faux", id: "test" }));
  const merged = (index: number) => ({
    status: index === 1 ? "fast_forward" as const : "merged" as const,
    branch: "work", commit: commits[index], sourceHead: sourceHead(branches[index]), overwritten: [], overwrittenCount: 0,
  });
  const audits = async () => (await rows<{ detail: string }>("owner", "SELECT detail FROM events WHERE kind='subagent_merge' ORDER BY rowid"))
    .map(row => JSON.parse(row.detail));

  async function setupMerge() {
    await seedThreadInput("owner");
    const { assignedSandboxId } = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").list("owner");
    const resetRows = async () => {
      await runInDurableObject(thread("owner"), (_, state) => {
        const sql = state.storage.sql;
        sql.exec("DELETE FROM events WHERE kind='subagent_merge'");
        sql.exec("DELETE FROM subagent_workspaces");
        sql.exec("DELETE FROM subagents");
        for (const [i, id] of ids.entries()) {
          sql.exec("INSERT INTO subagents(id,task,created_at,status,identity_json,origin_json,timeout_ms,deadline) VALUES(?,'merge',0,'done','{}','{}',0,0)", id);
          sql.exec(`INSERT INTO subagent_workspaces(subagent_id,parent_sandbox_id,mode,placement,storage_kind,project,parent_branch,branch,merge_status,reclaim_status,created_at,updated_at)
            VALUES(?,?,'branch','shared','layerfs','workspace','work',?,'pending','active',0,0)`, id, assignedSandboxId, branches[i]);
        }
      });
    };
    await resetRows();
    const merge = vi.spyOn(SandboxDO.prototype, "mergeBranch").mockImplementation(async input => merged(branches.indexOf(input.fromBranch)));
    const verify = vi.spyOn(SandboxDO.prototype, "verifyBranchMergedInto").mockImplementation(async input => ({
      merged: true, childHead: sourceHead(input.fromBranch), intoHead: commits[2], historyQueueWaitMs: 0,
    }));
    const refresh = vi.spyOn(SandboxDO.prototype, "refreshBranchMount").mockResolvedValue({ status: "remounted", branch: "work", remountedCount: 1 });
    const run = (options: { ids?: string[]; targetBranch?: string; expectedTargetCommit?: string; summary?: string } = {}) =>
      runInDurableObject(thread("owner"), inst => mergeTool((inst as unknown as { subagents: ParentSubagents }).subagents).execute({ ...args, ...options }, api, ctx));
    const resetMocks = () => {
      merge.mockReset().mockImplementation(async input => merged(branches.indexOf(input.fromBranch)));
      verify.mockReset().mockImplementation(async input => ({
        merged: true, childHead: sourceHead(input.fromBranch), intoHead: commits[2], historyQueueWaitMs: 0,
      }));
      refresh.mockReset().mockResolvedValue({ status: "remounted", branch: "work", remountedCount: 1 });
    };
    return { merge, verify, refresh, run, resetRows, resetMocks };
  }

  it("校验权限互斥并完成有序串联、unchanged 保留与幂等并发核验", async () => {
    const { merge, verify, refresh, run, resetRows, resetMocks } = await setupMerge();
    await runInDurableObject(thread("owner"), async inst => {
      const { subagents, subagentHost } = inst as unknown as { subagents: ParentSubagents; subagentHost: ThreadSubagentRuntime };
      const single = vi.spyOn(subagentHost, "mergeSubagentWorkspace");
      const batch = vi.spyOn(subagentHost, "mergeSubagentWorkspaces");
      const tool = mergeTool(subagents);
      expect(Check(tool.parameters, args)).toBe(true);
      for (const invalid of [
        { action: "merge" as const }, { ...args, id: ids[0] }, { ...args, ids: [ids[0], ids[0]] },
        { ...args, expectedTargetCommit: "xyz" }, { ...args, targetBranch: "main" },
        ...(["spawn", "message", "set_model", "cancel", "list", "diff"] as const).map(action => ({ action, ids })),
      ]) {
        expect((await tool.execute(invalid, api, ctx)).isError).toBe(true);
      }
      for (const blocked of [mergeTool(subagents, false), mergeTool(subagents, true, true)]) {
        expect((await blocked.execute(args, api, ctx)).isError).toBe(true);
      }
      expect(single).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
      single.mockRestore();
      batch.mockRestore();
    });

    const order = [2, 1, 0];
    const result = await run({ ids: order.map(i => ids[i]), targetBranch: "work", expectedTargetCommit: base, summary: "合入分支" });
    expect(result.isError).not.toBe(true);
    expect(merge.mock.calls.map(([input]) => input)).toEqual(order.map((i, pos) => ({
      fromBranch: branches[i], intoBranch: "work", project: "workspace", message: "合入分支", remountParent: false,
      expectedHead: pos ? commits[order[pos - 1]] : base,
    })));
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ project: "workspace", branch: "work" });
    expect(refresh.mock.invocationCallOrder[0]).toBeGreaterThan(merge.mock.invocationCallOrder[2]);
    const events = order.map(i => ({ id: ids[i], from: branches[i], into: "work", status: merged(i).status, commit: commits[i], remountStatus: "remounted" }));
    expect(await audits()).toEqual(events);
    expect(result.details).toMatchObject({ total: 3, succeeded: 3, failed: 0, notRun: 0, totalMs: expect.any(Number), items: events });
    expect(result.output?.[0]).toMatchObject({ text: expect.stringContaining("批量合并 3 项，成功 3 项") });

    merge.mockClear();
    refresh.mockClear();
    const repeated = await run({ expectedTargetCommit: commits[2].slice(0, 12) });
    expect(repeated.details).toMatchObject({ succeeded: 3, items: ids.map(id => ({ id, status: "already_merged" })) });
    expect((await audits()).every(e => e.status !== "already_merged" || e.remountStatus === undefined)).toBe(true);
    expect(verify).toHaveBeenCalledTimes(3);
    const stale = await run({ expectedTargetCommit: base });
    expect(stale.isError).toBe(true);
    expect(stale.details).toMatchObject({ failed: 1, notRun: 2 });
    expect(JSON.stringify(stale)).toContain("预期提交不符");
    verify.mockResolvedValueOnce({ merged: true, childHead: sourceHead(branches[0]), intoHead: null, historyQueueWaitMs: 0 });
    expect((await run({ expectedTargetCommit: commits[2] })).isError).toBe(true);
    expect(merge).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(await audits()).toHaveLength(8);

    await resetRows();
    resetMocks();
    merge.mockResolvedValueOnce(merged(0)).mockResolvedValueOnce({ ...merged(1), status: "unchanged" });
    const unchangedRes = await run();
    expect(unchangedRes.details).toMatchObject({ succeeded: 3, items: [{}, { status: "unchanged", remountStatus: "skipped_not_mounted" }, {}] });
    expect(merge.mock.calls.map(([input]) => input.expectedHead)).toEqual([undefined, commits[0], commits[0]]);
    expect(refresh).toHaveBeenCalledTimes(1);
    refresh.mockClear();
    merge.mockResolvedValueOnce({ ...merged(1), status: "unchanged", commit: null });
    expect((await run({ ids: [ids[1]] })).isError).not.toBe(true);
    expect(refresh).not.toHaveBeenCalled();

    await resetRows();
    resetMocks();
    expect((await run({ ids: [ids[0], ids[2]] })).isError).not.toBe(true);
    merge.mockClear();
    refresh.mockClear();
    const moved = await run();
    expect(moved.isError).toBe(true);
    expect(moved.details).toMatchObject({ succeeded: 2, failed: 1, items: [{ status: "already_merged" }, { status: "fast_forward" }, { status: "failed" }] });
    expect(merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fromBranch: branches[1], expectedHead: commits[2] }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("遇错即停并刷新已推进目标，支持交错目标与刷新隔离", async () => {
    const { merge, refresh, run, resetRows, resetMocks } = await setupMerge();
    for (const failure of ["conflict", "parent_dirty", "workspace_conflict"] as const) {
      await resetRows();
      resetMocks();
      merge.mockResolvedValueOnce(merged(0));
      if (failure === "conflict") merge.mockResolvedValueOnce({ status: failure, branch: "work", paths: ["a"], total: 1, conflicts: [] });
      if (failure === "parent_dirty") merge.mockResolvedValueOnce({ status: failure, branch: "work", changesCount: 1 });
      if (failure === "workspace_conflict") merge.mockRejectedValueOnce(new Error(failure));
      const result = await run();
      const status = failure === "workspace_conflict" ? "failed" : failure;
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({
        total: 3, succeeded: 1, failed: 1, notRun: 1,
        items: [
          { id: ids[0], ok: true, error: false, status: "merged", remountStatus: "remounted" },
          { id: ids[1], ok: false, error: true, status },
          { id: ids[2], ok: false, error: false, status: "not_run" },
        ],
      });
      expect(merge).toHaveBeenCalledTimes(2);
      expect(refresh).toHaveBeenCalledExactlyOnceWith({ project: "workspace", branch: "work" });
      expect(refresh.mock.invocationCallOrder[0]).toBeGreaterThan(merge.mock.invocationCallOrder[1]);
      const failureAudits = await audits();
      expect(failureAudits).toMatchObject([{ id: ids[0], remountStatus: "remounted" }, { id: ids[1], status }]);
      expect(failureAudits[1].remountStatus).toBeUndefined();
      expect(await rows("owner", "SELECT merge_commit FROM subagent_workspaces WHERE subagent_id=?", ids[0])).toEqual([{ merge_commit: commits[0] }]);
    }

    await resetRows();
    resetMocks();
    const missingId = "d".repeat(8) + "-0000-4000-8000-000000000000";
    const missingRes = await run({ ids: [missingId] });
    expect(missingRes.isError).toBe(true);
    expect(missingRes.details).toMatchObject({ failed: 1, items: [{ id: missingId, status: "failed" }] });
    expect((missingRes.details as { items: Array<Record<string, unknown>> }).items[0].into).toBeUndefined();
    expect((await audits())[0].remountStatus).toBeUndefined();

    await resetRows();
    resetMocks();
    await rows("owner", "UPDATE subagent_workspaces SET parent_branch='other' WHERE subagent_id=?", ids[1]);
    await runInDurableObject(thread("owner"), inst => {
      const { subagents } = inst as unknown as { subagents: ParentSubagents };
      const update = subagents.updateWorkspace.bind(subagents);
      vi.spyOn(subagents, "updateWorkspace").mockImplementationOnce(update).mockRejectedValueOnce(new Error("private_failure"));
    });
    merge.mockResolvedValueOnce(merged(0)).mockResolvedValueOnce({ ...merged(1), branch: "other" });
    refresh.mockResolvedValueOnce({ status: "failed", branch: "work", remountedCount: 0, error: "remount_failed" });
    const persistErr = await run();
    expect(persistErr.isError).toBe(true);
    expect(persistErr.details).toMatchObject({ succeeded: 1, failed: 1, notRun: 1 });
    expect(JSON.stringify(persistErr)).not.toContain("private_failure");
    expect(merge).toHaveBeenCalledTimes(2);
    expect(refresh.mock.calls).toEqual([[{ project: "workspace", branch: "work" }], [{ project: "workspace", branch: "other" }]]);
    expect(await audits()).toMatchObject([
      { id: ids[0], status: "merged", remountStatus: "failed", remountError: "remount_failed" },
      { id: ids[1], status: "fast_forward", remountStatus: "remounted" },
    ]);

    await resetRows();
    resetMocks();
    await runInDurableObject(thread("owner"), inst => {
      vi.spyOn((inst as unknown as { subagents: ParentSubagents }).subagents, "updateWorkspace").mockRestore();
    });
    await rows("owner", "UPDATE subagent_workspaces SET project='other' WHERE subagent_id=?", ids[1]);
    refresh.mockRejectedValueOnce(new Error("permission_denied"));
    const multiTarget = await run({ expectedTargetCommit: base });
    expect(multiTarget.isError).not.toBe(true);
    expect(merge.mock.calls.map(([input]) => input.expectedHead)).toEqual([base, base, commits[0]]);
    expect(refresh.mock.calls).toEqual([[{ project: "workspace", branch: "work" }], [{ project: "other", branch: "work" }]]);
    const items = ids.map((id, i) => i === 1
      ? { id, remountStatus: "remounted" }
      : { id, remountStatus: "failed", remountError: expect.stringContaining("permission_denied") });
    expect(multiTarget.details).toMatchObject({ succeeded: 3, failed: 0, items });
    expect(multiTarget.output?.[0]).toMatchObject({ text: expect.stringContaining("合并已成功持久化") });
    expect(await audits()).toMatchObject(items);
  });

  it("narrows subagent readIM to history/message and enforces readOnly guard on both container and durable r2:// while permitting r2://.tmp spills", async () => {
    const contextCalls: unknown[] = [];
    const writeCalls: string[] = [];
    const writeObjCalls: string[] = [];
    const reg = createRegistry();
    const host = {
      validateSubagentAccess: async () => ({
        authority: { scope: "owner", kind: "subagent" as const, actor: "10000001", owner: true, generation: 0, replyChannel: "qq" as const, subagentId: "s-ro" },
        capabilities: { coding: true, readOnly: true, mountPath: "/workspace" },
      }),
      subagentMcp: async () => ({ output: [] }),
      subagentSkill: async () => ({ output: [] }),
      subagentSkillList: async () => ({ output: [] }),
      subagentSkillBash: async () => ({ output: [] }),
      subagentCoding: async (_id: string, op: { kind: string; path?: string }) => {
        if (op.kind === "write" && op.path) writeCalls.push(op.path);
        return { output: [{ type: "text" as const, text: "ok" }] };
      },
    };
    const delegated = installDelegatedCapabilities(reg, host, "s-ro", { coding: true, readOnly: true, mountPath: "/workspace" });
    try {
      const { objectFileTools } = await import("../src/tools/object-files");
      reg.install(objectFileTools(
        async () => ({
          readObject: async () => new TextEncoder().encode("r2-data"),
          writeObject: async key => { writeObjCalls.push(key); return { bytes: 7 }; },
          readBlob: async () => ({ bytes: new TextEncoder().encode("ro-data"), mime: "text/plain", name: "a.txt" }),
          writeFile: async () => { throw new Error("should_not_write_container"); },
          listObjects: async () => ({ files: [], totalBytes: 0, truncated: false }),
        }),
        undefined,
        { allowWrite: () => false },
      ));
      const toolMap = new Map(reg.snapshot().tools().map(({ tool }) => [tool.name, tool]));
      expect(toolMap.has("r2_read")).toBe(false);
      expect(toolMap.has("r2_write")).toBe(false);
      expect(toolMap.has("write")).toBe(false);
      expect(toolMap.has("edit")).toBe(false);
      expect(toolMap.has("file_copy")).toBe(true);
      const copyTool = toolMap.get("file_copy")!;
      const deniedCopy = await copyTool.execute({ from: "r2://home/a.txt", to: "/workspace/a.txt" } as never, { taskId: "c1", conversationId: "s" } as never, {} as never);
      expect(deniedCopy.isError).toBe(true);
      expect(JSON.stringify(deniedCopy)).toContain("readonly_workspace");
      const deniedR2Copy = await copyTool.execute({ from: "/workspace/a.txt", to: "r2://home/exported.txt" } as never, { taskId: "c2", conversationId: "s" } as never, {} as never);
      expect(deniedR2Copy.isError).toBe(true);
      expect(JSON.stringify(deniedR2Copy)).toContain("readonly_workspace");
      expect(writeObjCalls).toEqual([]);

      await seedThreadInput("owner", 10000001, 9001, "turn-ro");
      await runInDurableObject(env.SANDBOX.getByName("owner"), async sbx => {
        await sbx.writeObject("r2://home/sub-doc.txt", "before");
      });
      await runInDurableObject(thread("owner"), async inst => {
        const subRt = (inst as unknown as { subagentHost: ThreadSubagentRuntime }).subagentHost;
        const accessSpy = vi.spyOn(subRt as unknown as { subagentAccess: () => Promise<unknown> }, "subagentAccess").mockResolvedValue({
          authority: { scope: "owner", kind: "subagent", actor: "10000001", owner: true, generation: 0, replyChannel: "qq", subagentId: "s-ro" },
          capabilities: { coding: true, readOnly: true, mountPath: "/workspace" },
          sandboxName: "owner",
        });
        const wsRes = await subRt.subagentCoding("s-ro", { kind: "write", operationId: "op1", path: "r2://home/sub-doc.txt", content: "alpha beta" });
        expect(wsRes.isError).toBe(true);
        expect(JSON.stringify(wsRes)).toContain("readonly_workspace");
        const editRes = await subRt.subagentCoding("s-ro", { kind: "edit", operationId: "op2", path: "r2://home/sub-doc.txt", edits: [{ oldText: "beta", newText: "gamma" }] });
        expect(editRes.isError).toBe(true);
        expect(JSON.stringify(editRes)).toContain("readonly_workspace");
        const containerDeny = await subRt.subagentCoding("s-ro", { kind: "write", operationId: "op3", path: "/workspace/denied.txt", content: "nope" });
        expect(containerDeny.isError).toBe(true);
        expect(JSON.stringify(containerDeny)).toContain("readonly_workspace");
        await expect(subRt.subagentWriteFile("s-ro", "r2://home/sub-doc.txt", "no")).rejects.toThrow("readonly_workspace");
        await expect(subRt.subagentWriteObject("s-ro", "home/sub-doc.txt", "no")).rejects.toThrow("readonly_workspace");
        const tmpRef = await subRt.subagentCreateOutputPrefix("s-ro", "spill");
        const tmpWrite = await subRt.subagentWriteObject("s-ro", tmpRef + ".txt", "spill-ok");
        expect(tmpWrite.bytes).toBe(8);
        accessSpy.mockRestore();
      });
      expect(new TextDecoder().decode(await env.SANDBOX.getByName("owner").readObject("r2://home/sub-doc.txt"))).toBe("before");
      expect(writeCalls).toEqual([]);
      expect(contextCalls).toEqual([]);

      const { SUBAGENT_READ_IM_PARAMETERS } = await import("../src/context");
      expect(Check(SUBAGENT_READ_IM_PARAMETERS, { action: "history", query: "hi" })).toBe(true);
      expect(Check(SUBAGENT_READ_IM_PARAMETERS, { action: "message", messageId: "m1" })).toBe(true);
      expect(Check(SUBAGENT_READ_IM_PARAMETERS, { action: "media", messageId: "m1" })).toBe(false);
      expect(Check(SUBAGENT_READ_IM_PARAMETERS, { action: "history", target: "qq:group:200000001" })).toBe(false);
    } finally {
      await delegated.close();
    }
  });
});
