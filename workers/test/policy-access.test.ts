import { env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEST_GROUP,
  action,
  connect,
  fakeRemote,
  input,
  login,
  reply,
  scriptedModel,
  thread,
} from "./helpers";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { MCP_CONFIG, noEnvironments } from "../src/mcp/config";
import { McpPolicyStore, type McpAuthority } from "../src/mcp/policy";
import { RegistryDO } from "../src/registry";
import { SandboxDO } from "../src/sandbox/do";
import type { InboundRow } from "../src/thread/model";
import type { ThreadPolicy } from "../src/thread/policy";

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) try { s.close(); } catch {}
  await reset();
  vi.restoreAllMocks();
});

describe("personal agent policy boundaries & ordinary QQ chat isolation", () => {
  it("allows ordinary QQ group & private text/image conversation without high-privilege tools", async () => {
    const { socket, frames } = await connect(sockets);
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const seen = scriptedModel([
      { name: "send_message", args: { text: "群聊正常回复", final: true } },
      { name: "send_message", args: { text: "私聊正常回复", final: true } },
    ]);

    const grpRun = thread("owner").submit(input(1, "群里打个招呼", 10000004, 200000001, true));
    const grpFrame = await action(frames, 0, "send_group_msg");
    reply(socket, grpFrame.echo);
    expect(await grpRun).toEqual({ status: "done" });

    const privRun = thread("owner").submit(input(2, "私聊问个问题", 10000003));
    const privFrame = await action(frames, 0, "send_private_msg");
    reply(socket, privFrame.echo);
    expect(await privRun).toEqual({ status: "done" });

    expect(execSpy).not.toHaveBeenCalled();
    for (const req of seen.requests) {
      const toolNames = req.tools;
      expect(toolNames).toContain("send_message");
    }
  });

  it("denies group/non-owner/owner-in-group coding via turn-level IAM, blocks mid-turn generation bump on owner, and restricts subagent/skill tools to owner", async () => {
    const publishSpy = vi.spyOn(RegistryDO.prototype, "skillPublish");
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const seen = scriptedModel([
      { name: "codemode", args: { code: 'text(ALL_TOOLS.map(t => t.name).join(",")); try { text(await tools.bash({command:"forbidden"})); } catch (e) { text(String(e)); }' } },
    ]);
    await thread("owner").submit(input(1, "检查群工具", 10000004, 200000001, true));
    expect(seen.outputs.join("\n")).toContain("external_turn_denied");
    expect(publishSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // Mid-turn generation bump on owner blocks nested coding & send_file (evict cached DO runtime so genSeen provider takes effect)
    await evictDurableObject(thread("owner"));
    execSpy.mockImplementation(async () => {
      await runInDurableObject(thread("owner"), (_i, s) => { s.storage.sql.exec("UPDATE session_state SET generation=generation+1 WHERE id=1"); });
      return { stdout: "first", stderr: "", code: 0, timedOut: false, truncated: false };
    });
    const exportSpy = vi.spyOn(SandboxDO.prototype, "exportAsset");
    const genSeen = scriptedModel([
      { name: "codemode", args: { code: 'text(await tools.bash({command:"first"})); text(await tools.bash({command:"second"}));' } },
      { name: "send_file", args: { path: "out/a.png" } },
    ]);
    await thread("owner").submit(input(2, "代次撤权", 10000001));
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(exportSpy).not.toHaveBeenCalled();
    expect(genSeen.outputs.join("\n")).toContain("本回合无权使用沙箱工具");
  });

  it.each(["private", "group", "owner_in_group"] as const)("denies %s coding on external_untrusted turns in owner", async kind => {
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const seen = scriptedModel([{ name: "codemode", args: { code: 'text(await tools.bash({command:"forbidden"}));' } }]);
    const msg = input(kind === "private" ? 3 : 4, "运行", kind === "owner_in_group" ? 10000001 : 10000004, kind === "private" ? undefined : 200000001, true);
    await thread("owner").submit(msg);
    expect(seen.outputs.join("\n")).toContain("external_turn_denied");
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("enforces cs-event-guard read-only tools & noEnvironments() on event turns", async () => {
    fakeRemote();
    await login();
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const owner = thread("owner");
    const seen = scriptedModel([
      { name: "mind_remember", args: { domain: "owner", visibility: "owner_private", text: "不可写" } },
      { name: "subagent", args: { action: "spawn", task: "x" } },
      { name: "generate_image", args: { prompt: "cat" } },
      { name: "bash", args: { command: "ls" } },
      { name: "write", args: { path: "x.txt", content: "x" } },
      { name: "edit", args: { path: "x.txt", edits: [{ oldText: "x", newText: "y" }] } },
      { name: "send_file", args: { path: "x.txt" } },
      { name: "codemode", args: { code: 'text("blocked")' } },
    ]);
    await owner.deliverEvent({ ...input(10, "[外部事件] gmail · 告警", 10000001), kind: "event", messageId: "evt_gmail_readonly_1" });
    await expect.poll(() => seen.outputs.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(8);
    expect(seen.outputs.slice(0, 3).every(o => o.includes("event_turn_readonly"))).toBe(true);
    expect(seen.outputs.slice(3).every(o => o.includes("not available") || o.includes("event_turn_readonly"))).toBe(true);
    expect(execSpy).not.toHaveBeenCalled();

    await runInDurableObject(owner, async (i, state) => {
      const store = new McpPolicyStore(new DurableObjectSqliteDatabase(state.storage), MCP_CONFIG);
      const srv = { id: "notion", transport: { kind: "http", url: "https://mcp.example" }, enabled: true, credential: { kind: "none" }, tools: { allow: [] }, resourceAllow: [], environments: [{ id: "prod", name: "prod" }], access: { revision: "r1" } } as unknown as Parameters<McpPolicyStore["environments"]>[1];
      const evtAuth: McpAuthority = { scope: "owner", kind: "event", actor: "10000001", owner: true, generation: 0, replyChannel: "qq" };
      const grpAuth: McpAuthority = { scope: TEST_GROUP, kind: "message", actor: "10000003", owner: false, generation: 0, replyChannel: "qq" };
      expect(await store.environments(evtAuth, srv)).toEqual(noEnvironments());
      expect(await store.environments(grpAuth, srv)).toEqual(noEnvironments());

      const policy = (i as unknown as { policy: ThreadPolicy }).policy;
      const row = state.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE message_id='evt_gmail_readonly_1'").one();
      expect(await policy.codingPrincipalForInput(row)).toBeUndefined();
    });
  });

  it("isolates turn-domain context across owner, external groups/mail, and schedule_run while wrapping external history safely for owner", async () => {
    const mind = env.MIND.getByName("main");
    await mind.updateOwnerProfile({ summary: "主人机密档案Sentinel" });
    await mind.remember({
      domain: "owner", visibility: "owner_private", trust: "owner_direct", kind: "fact",
      text: "私人银行卡Sentinel9988", sourceThread: "owner", author: "owner",
    });

    const seen = scriptedModel([
      { name: "mind_recall", args: { query: "9988" } }, { name: "", args: {} },
      { name: "", args: {} },
      { name: "", args: {} },
      { name: "", args: {} },
      { name: "", args: {} },
      { name: "", args: {} },
      { name: "", args: {} },
    ]);

    const ownerDo = thread("owner");
    await ownerDo.submit(input(20, "主人查隐私Sentinel", 10000001));
    expect(seen.outputs.join("\n")).toContain("私人银行卡Sentinel9988");

    // External Group A turn 1: cannot see owner turn, mind-owner, owner_private memory, or mind_recall toolResult
    await ownerDo.submit(input(21, "群A首条问题Sentinel", 10000004, 200000001, true));
    const grpA1Req = seen.requests[2]!;
    expect(grpA1Req.rawMessages).toContain("群A首条问题Sentinel");
    expect(grpA1Req.rawMessages).not.toContain("主人查隐私Sentinel");
    expect(grpA1Req.rawMessages).not.toContain("主人机密档案Sentinel");
    expect(grpA1Req.rawMessages).not.toContain("私人银行卡Sentinel9988");
    expect(grpA1Req.rawMessages).not.toContain("<mind-owner>");

    // External Group A turn 2: sees Group A turn 1, still isolated from owner history
    await ownerDo.submit(input(22, "群A第二条追问", 10000004, 200000001, true));
    const grpA2Req = seen.requests[3]!;
    expect(grpA2Req.rawMessages).toContain("群A首条问题Sentinel");
    expect(grpA2Req.rawMessages).toContain("群A第二条追问");
    expect(grpA2Req.rawMessages).not.toContain("主人查隐私Sentinel");
    expect(grpA2Req.rawMessages).not.toContain("私人银行卡Sentinel9988");

    // External Group B turn: isolated from both Group A and owner
    await ownerDo.submit(input(23, "群B独立消息", 10000004, 200000002, true));
    const grpBReq = seen.requests[4]!;
    expect(grpBReq.rawMessages).toContain("群B独立消息");
    expect(grpBReq.rawMessages).not.toContain("群A首条问题Sentinel");
    expect(grpBReq.rawMessages).not.toContain("主人查隐私Sentinel");

    // External Email turn: isolated from QQ groups and owner
    expect(await ownerDo.deliverMail({
      messageId: "mail:iso-1", text: "外部邮件询问Sentinel", sender: "stranger@example.com",
      senderLabel: "Stranger", mailbox: "me@joule.test", mailId: "iso-1", subject: "合作",
    })).toBe("accepted");
    await expect.poll(() => seen.requests.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(6);
    const mailReq = seen.requests[5]!;
    expect(mailReq.rawMessages).toContain("外部邮件询问Sentinel");
    expect(mailReq.rawMessages).not.toContain("群A首条问题Sentinel");
    expect(mailReq.rawMessages).not.toContain("群B独立消息");
    expect(mailReq.rawMessages).not.toContain("主人查隐私Sentinel");
    expect(mailReq.rawMessages).not.toContain("私人银行卡Sentinel9988");

    // Autonomous schedule_run turn: strips external_untrusted turns
    expect(await ownerDo.deliverAutonomous({ messageId: "schedule:iso:1", text: "定时巡检任务Sentinel" })).toBe("accepted");
    await expect.poll(() => seen.requests.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(7);
    const schedReq = seen.requests[6]!;
    expect(schedReq.rawMessages).toContain("定时巡检任务Sentinel");
    expect(schedReq.rawMessages).not.toContain("群A首条问题Sentinel");
    expect(schedReq.rawMessages).not.toContain("群B独立消息");
    expect(schedReq.rawMessages).not.toContain("外部邮件询问Sentinel");

    // Owner turn sees full session continuity with external history wrapped in <untrusted-external-message>
    await ownerDo.submit(input(24, "主人复盘刚才消息", 10000001));
    const ownerFollowReq = seen.requests[7]!;
    expect(ownerFollowReq.rawMessages).toContain("主人复盘刚才消息");
    expect(ownerFollowReq.rawMessages).toContain("<untrusted-external-message");
    expect(ownerFollowReq.rawMessages).toContain('scope=\\"group:200000001\\"');
    expect(ownerFollowReq.rawMessages).toContain("群A首条问题Sentinel");
    expect(ownerFollowReq.rawMessages).toContain("外部邮件询问Sentinel");
  });

  it("keeps submitWeb('owner') private chat_id and scope_name unpolluted by recent group messages", async () => {
    scriptedModel([{ name: "", args: {} }, { name: "", args: {} }]);
    const ownerDo = thread("owner");
    await ownerDo.submit({ ...input(30, "群里发一条", 10000004, 200000001, true), scopeName: "热闹群名" });
    const webRes = await ownerDo.submitWeb("owner", crypto.randomUUID(), "网页提问不串群");
    expect(webRes).toMatchObject({ status: "queued" });
    await expect.poll(async () => runInDurableObject(ownerDo, (_i, s) =>
      s.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE message_id=?", (webRes as { id: string }).id).one().status,
    ), { timeout: 8_000 }).toBe("done");

    await runInDurableObject(ownerDo, (_i, s) => {
      const row = s.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE message_id=?", (webRes as { id: string }).id).one();
      expect(row.chat_kind).toBe("private");
      expect(row.chat_id).toBe("10000001");
      expect(row.scope_name).toBe("");
    });
    const convs = await env.MIND.getByName("main").listConversations();
    const ownerConv = convs.find(c => c.thread === "owner");
    expect(ownerConv?.title).toBe("owner");
    expect(convs.some(c => c.thread === "group:200000001")).toBe(true);
  });
});
