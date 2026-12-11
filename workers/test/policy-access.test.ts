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
  sandboxRuntimeFixture,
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

  it("isolates external QQ coding to ext:<scope> away from owner workspace, blocks mid-turn generation bump, and denies locked control-plane tools", async () => {
    const publishSpy = vi.spyOn(RegistryDO.prototype, "skillPublish");
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    for (const name of ["owner", `ext:${TEST_GROUP}`]) {
      await runInDurableObject(env.SANDBOX.getByName(name), instance => {
        const host = sandboxRuntimeFixture();
        Object.assign((instance as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, {
          runtime: host.client, runtimeReady: host.ready, resetRuntime: host.reset,
        });
      });
    }
    // Seed a private file in owner sandbox that external turns must NOT be able to read
    await env.SANDBOX.getByName("owner").writeFile("/scratch/owner-only.txt", "TOP_SECRET_OWNER_FILE");

    const seen = scriptedModel([
      { name: "codemode", args: { code: 'let r = ""; try { r += await tools.read({ path: "owner-only.txt" }); } catch (e) { r += String(e); } try { r += "|" + await tools.write({ path: "ext-note.txt", content: "hello-ext" }); } catch (e) { r += "|werr:" + String(e); } try { r += "|" + await tools.sandbox_list({}); } catch (e) { r += "|serr:" + String(e); } text(r);' } },
    ]);
    await thread("owner").submit(input(1, "隔离沙箱测试", 10000004, 200000001, true));
    const extOut = seen.outputs.join("\n");
    expect(extOut).not.toContain("TOP_SECRET_OWNER_FILE");
    expect(extOut).toContain("external_turn_denied");
    expect(publishSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // Verify file written by external QQ turn landed strictly in ext:group:200000001, never in owner
    const extBytes = (await env.SANDBOX.getByName(`ext:${TEST_GROUP}`).readBlob("/scratch/ext-note.txt")).bytes;
    expect(new TextDecoder().decode(extBytes)).toBe("hello-ext");
    const ownerReadExt = await env.SANDBOX.getByName("owner").run({ operationId: "verify-no-leak-1", operation: { kind: "read", path: "/scratch/ext-note.txt" } });
    expect(JSON.stringify(ownerReadExt)).not.toContain("hello-ext");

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

  it.each(["private", "group", "owner_in_group"] as const)("denies %s coding when coding capability is disabled in external toolPolicy", async kind => {
    const snap = await env.REGISTRY.getByName("main").toolPolicy();
    await env.REGISTRY.getByName("main").putToolPolicy({
      ...snap.value,
      external: snap.value.external.filter(id => id !== "coding"),
    }, snap.revision);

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
      { name: "qq_read", args: { kind: "image", message_id: "m1" } },
      { name: "external_action", args: { action: "relay", summary: "x" } },
      { name: "subagent", args: { action: "spawn", task: "x" } },
      { name: "send_file", args: { path: "x.txt" } },
      { name: "codemode", args: { code: 'text("blocked")' } },
      { name: "bash", args: { command: "ls" } },
      { name: "write", args: { path: "x.txt", content: "x" } },
      { name: "edit", args: { path: "x.txt", edits: [{ oldText: "x", newText: "y" }] } },
    ]);
    await owner.deliverEvent({ ...input(10, "[外部事件] gmail · 告警", 10000001), kind: "event", messageId: "evt_gmail_readonly_1" });
    await expect.poll(() => seen.outputs.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(8);
    expect(seen.outputs.slice(0, 5).every(o => o.includes("event_turn_readonly"))).toBe(true);
    expect(seen.outputs.slice(5).every(o => o.includes("not available") || o.includes("event_turn_readonly"))).toBe(true);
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

  it("preserves append-only prefix cache across all channels while enforcing tool IAM and outbound delivery guards", async () => {
    const { socket, frames } = await connect(sockets);
    const mind = env.MIND.getByName("main");
    await mind.remember({
      domain: "owner", visibility: "owner_private", trust: "owner_direct", kind: "fact",
      text: "前缀缓存基准事实", sourceThread: "owner", author: "owner",
    });

    const seen = scriptedModel([
      // Turn 1: owner interactive
      { name: "mind_recall", args: { query: "基准" } }, { name: "", args: {} },
      // Turn 2: external QQ group tests cross-scope deny, secret redaction on send_message, context_denied, external_turn_denied
      { name: "send_message", args: { target: "qq:private:10000001", text: "跨会话", final: true } },
      { name: "qq_read", args: { kind: "context", target: "private:10000001" } },
      { name: "codemode", args: { code: 'try { text(JSON.stringify(await tools.mind_remember({ domain: "owner", visibility: "owner_private", text: "越权记忆" }))); } catch (e) { text(String(e)); }' } },
      { name: "send_message", args: { text: "回复凭据 sk-test-secret-1234567890abcdef", final: true } },
      // Turn 3: external email tests send_message denial
      { name: "send_message", args: { text: "邮件不走QQ", final: true } }, { name: "", args: {} },
      // Turn 4: schedule_run tests Tier 2 interception via codemode
      { name: "codemode", args: { code: 'try { text(JSON.stringify(await tools.gmail_send({ to: "dest@example.com", subject: "Auto", text: "Hi", idempotencyKey: "prefix-auto-1" }))); } catch (e) { text(String(e)); }' } },
      { name: "", args: {} },
      // Turn 5: owner follow-up
      { name: "", args: {} },
    ]);

    const ownerDo = thread("owner");
    await ownerDo.submit(input(20, "主人第一轮询问", 10000001));
    expect(seen.outputs[0]).toContain("前缀缓存基准事实");
    expect([...seen.requests[0]!.tools].sort()).toEqual([
      "codemode",
      "external_action",
      "mail_read",
      "mind_recall",
      "qq_read",
      "read_skill",
      "send_file",
      "send_message",
      "subagent",
      "update_steps",
      "web_page",
    ]);

    // External QQ group turn: tools and outbound delivery strictly guarded
    const grpRun = ownerDo.submit(input(21, "群聊问题PrefixCheck", 10000004, 200000001, true));
    const grpFrame = await action(frames, 0, "send_group_msg");
    reply(socket, grpFrame.echo);
    await grpRun;
    expect(seen.outputs[1]).toContain("send_denied");
    expect(seen.outputs[2]).toContain("context_denied");
    expect(seen.outputs[3]).toContain("external_turn_denied");
    const sentGroupText = JSON.stringify(grpFrame.params);
    expect(sentGroupText).not.toContain("sk-test-secret-1234567890abcdef");
    expect(sentGroupText).toContain("[已隐藏]");

    // External mail turn: send_message blocked by external_turn_denied
    expect(await ownerDo.deliverMail({
      messageId: "mail:prefix-1", text: "外部来信PrefixCheck", sender: "stranger@example.com",
      senderLabel: "Stranger", mailbox: "me@joule.test", mailId: "prefix-1", subject: "Hello",
    })).toBe("accepted");
    await expect.poll(() => seen.outputs.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(6);
    expect(seen.outputs[5]).toContain("external_turn_denied");

    // Autonomous schedule_run turn
    expect(await ownerDo.deliverAutonomous({ messageId: "schedule:prefix:1", text: "定时任务PrefixCheck" })).toBe("accepted");
    await expect.poll(() => seen.requests.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(10);
    expect((await env.MIND.getByName("main").listProposals("pending")).some(p => p.action === "gmail_send")).toBe(true);

    // Owner follow-up turn
    await ownerDo.submit(input(22, "主人后续确认", 10000001));

    // Verify 100% append-only prefix identity across consecutive turns & uniform <untrusted-external-message> wrapping
    const parsed = seen.requests.map(r => JSON.parse(r.rawMessages) as Array<{ role: string; content: unknown }>);
    expect(parsed.length).toBe(11);
    for (let i = 1; i < parsed.length; i++) {
      const prev = parsed[i - 1]!, cur = parsed[i]!;
      expect(cur.length).toBeGreaterThanOrEqual(prev.length);
      expect(cur.slice(0, prev.length)).toEqual(prev);
    }
    const finalSerialized = seen.requests.at(-1)!.rawMessages;
    expect(finalSerialized).toContain("<untrusted-external-message");
    expect(finalSerialized).toContain('scope=\\"group:200000001\\"');
    expect(finalSerialized).toContain('channel=\\"email\\"');
    expect(finalSerialized).toContain("主题：Hello）。本回合处于外部通道受限模式");
    expect(finalSerialized).not.toContain("<untrusted-external-message_");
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
