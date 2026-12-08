import { env, reset, runInDurableObject } from "cloudflare:test";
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

    const grpRun = thread(TEST_GROUP).submit(input(1, "群里打个招呼", 10000004, 200000001, true));
    const grpFrame = await action(frames, 0, "send_group_msg");
    reply(socket, grpFrame.echo);
    expect(await grpRun).toEqual({ status: "done" });

    const privRun = thread("private:10000003").submit(input(2, "私聊问个问题", 10000003));
    const privFrame = await action(frames, 0, "send_private_msg");
    reply(socket, privFrame.echo);
    expect(await privRun).toEqual({ status: "done" });

    expect(execSpy).not.toHaveBeenCalled();
    for (const req of seen.requests) {
      const toolNames = req.tools;
      expect(toolNames).toContain("send_message");
      expect(toolNames).not.toContain("bash");
      expect(toolNames).not.toContain("subagent");
      expect(toolNames).not.toContain("schedule");
      expect(toolNames).not.toContain("auth_grant");
    }
  });

  it("denies group/private/self/schedule coding, blocks mid-turn generation bump on owner, and restricts subagent/skill tools to owner", async () => {
    const publishSpy = vi.spyOn(RegistryDO.prototype, "skillPublish");
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const seen = scriptedModel([
      { name: "codemode", args: { code: 'text(ALL_TOOLS.map(t => t.name).join(",")); try { text(await tools.bash({command:"forbidden"})); } catch (e) { text(String(e)); }' } },
    ]);
    await thread(TEST_GROUP).submit(input(1, "检查群工具", 10000004, 200000001, true));
    expect(seen.outputs.join("\n")).not.toMatch(/\bbash\b|subagent|schedule|skill_bash/);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // Mid-turn generation bump on owner blocks nested coding & send_file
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

  it.each(["private", "self", "schedule"] as const)("denies %s coding on non-owner or invalid turns", async kind => {
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    scriptedModel([{ name: "codemode", args: { code: 'text(await tools.bash({command:"forbidden"}));' } }]);
    const msg = input(kind === "private" ? 3 : 4, "运行", kind === "self" ? 10000000 : 10000004, kind === "private" ? undefined : 200000001, true);
    await thread(kind === "private" ? "private:10000004" : TEST_GROUP).submit({ ...msg, ...(kind === "schedule" ? { kind: "schedule" as const } : {}) });
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("enforces cs-event-guard read-only tools & noEnvironments() on event turns", async () => {
    fakeRemote();
    await login();
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const owner = thread("owner");
    const seen = scriptedModel([
      { name: "mem_remember", args: { kind: "fact", text: "不可写" } },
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
});
