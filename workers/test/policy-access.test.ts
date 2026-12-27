import { env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEST_GROUP,
  action,
  connect,
  createSubagentFixture,
  fakeRemote,
  input,
  login,
  reply,
  sandboxRuntimeFixture,
  scriptedModel,
  thread,
} from "./helpers";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { messageId } from "../src/communication/service";
import { MCP_CONFIG, noEnvironments } from "../src/mcp/config";
import { McpPolicyStore, type McpAuthority } from "../src/mcp/policy";
import { RegistryDO } from "../src/registry";
import { temporaryFileRef } from "../src/sandbox/object-files";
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
      { name: "sendIM", args: { text: "群聊正常回复", final: true } },
      { name: "sendIM", args: { text: "私聊正常回复", final: true } },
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
      expect(toolNames).toContain("sendIM");
    }
  });

  it("isolates external QQ coding to ext:<scope> away from owner workspace, blocks mid-turn generation bump, and denies locked control-plane tools", async () => {
    const publishSpy = vi.spyOn(RegistryDO.prototype, "skillPublish");
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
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
    await env.SANDBOX.getByName("owner").writeFile("/workspace/owner-only.txt", "TOP_SECRET_OWNER_FILE");

    const seen = scriptedModel([
      { name: "codemode", args: { code: 'let r = ""; try { r += await tools.read({ path: "owner-only.txt" }); } catch (e) { r += String(e); } try { r += "|" + await tools.write({ path: "ext-note.txt", content: "hello-ext" }); } catch (e) { r += "|werr:" + String(e); } try { r += "|" + await tools.sandbox_list({}); } catch (e) { r += "|serr:" + String(e); } text(r);' } },
    ]);
    await thread("owner").submit(input(1, "隔离沙箱测试", 10000004, 200000001, true));
    const extOut = seen.outputs.join("\n");
    expect(extOut).not.toContain("TOP_SECRET_OWNER_FILE");
    expect(extOut).toContain("external_turn_denied");
    expect(publishSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    const extBytes = (await env.SANDBOX.getByName(`ext:${TEST_GROUP}`).readBlob("/workspace/ext-note.txt")).bytes;
    expect(new TextDecoder().decode(extBytes)).toBe("hello-ext");
    const ownerReadExt = await env.SANDBOX.getByName("owner").run({ operationId: "verify-no-leak-1", operation: { kind: "read", path: "/workspace/ext-note.txt" } });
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
      { name: "sendIM", args: { attachments: [{ path: "out/a.png" }], final: true } },
    ]);
    await thread("owner").submit(input(2, "代次撤权", 10000001));
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(exportSpy).not.toHaveBeenCalled();
    expect(genSeen.outputs.join("\n")).toContain("principal_denied");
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
      { name: "readIM", args: { action: "media", messageId: "m1", kind: "image" } },
      { name: "external_action", args: { action: "relay", summary: "x" } },
      { name: "subagent", args: { action: "spawn", task: "x" } },
      { name: "codemode", args: { code: 'text("blocked")' } },
      { name: "bash", args: { command: "ls" } },
      { name: "write", args: { path: "x.txt", content: "x" } },
      { name: "edit", args: { path: "x.txt", edits: [{ oldText: "x", newText: "y" }] } },
    ]);
    await owner.deliverEvent({ ...input(10, "[外部事件] gmail · 告警", 10000001), kind: "event", messageId: "evt_gmail_readonly_1" });
    await expect.poll(() => seen.outputs.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(7);
    expect(seen.outputs.slice(0, 4).every(o => o.includes("event_turn_readonly"))).toBe(true);
    expect(seen.outputs.slice(4).every(o => o.includes("not available") || o.includes("event_turn_readonly"))).toBe(true);
    expect(execSpy).not.toHaveBeenCalled();

    await runInDurableObject(owner, async (i, state) => {
      const store = new McpPolicyStore(new DurableObjectSqliteDatabase(state.storage), MCP_CONFIG);
      const srv = { id: "notion", transport: { kind: "http", url: "https://mcp.example" }, enabled: true, credential: { kind: "none" }, tools: { allow: [] }, resourceAllow: [], environments: [{ id: "prod", name: "prod" }], access: { revision: "r1" } } as unknown as Parameters<McpPolicyStore["environments"]>[1];
      const evtAuth: McpAuthority = { trust: "trusted", scope: "owner", actor: "10000001", generation: 0, replyChannel: "qq" };
      expect(await store.environments(evtAuth, srv)).toEqual({ kind: "all" });

      const policy = (i as unknown as { policy: ThreadPolicy }).policy;
      const row = state.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE message_id='evt_gmail_readonly_1'").one();
      expect(await policy.codingPrincipalForInput(row)).toBeUndefined();
      expect(await policy.mcpAuthority(row)).toBeUndefined();
    });
  });

  it("preserves append-only prefix cache across all channels while enforcing tool IAM and outbound delivery guards", async () => {
    const { socket, frames } = await connect(sockets);
    const mind = env.MIND.getByName("main");
    await mind.remember({
      domain: "owner", visibility: "owner_private", trust: "owner_direct",
      text: "前缀缓存基准事实", sourceThread: "owner", author: "owner",
    });

    const seen = scriptedModel([
      // Turn 1: owner interactive
      { name: "mind_recall", args: { query: "基准" } }, { name: "", args: {} },
      // Turn 2: external QQ group tests cross-scope deny, secret redaction on send_message, context_denied, external_turn_denied
      { name: "sendIM", args: { target: "qq:private:10000001", text: "跨会话", final: true } },
      { name: "readIM", args: { action: "history", target: "qq:private:10000001" } },
      { name: "codemode", args: { code: 'try { text(JSON.stringify(await tools.mind_remember({ domain: "owner", visibility: "owner_private", text: "越权记忆" }))); } catch (e) { text(String(e)); }' } },
      { name: "sendIM", args: { text: "回复凭据 sk-test-secret-1234567890abcdef", final: true } },
      { name: "sendIM", args: { text: "邮件不走QQ", final: true } }, { name: "", args: {} },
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
      "readIM",
      "read_skill",
      "sendIM",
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

  it("allows owner child stage messages (kind='agent') to send images to owner while still blocking web subagent cross-scope group sends", async () => {
    const { socket, frames } = await connect(sockets);
    const pngBytes = Uint8Array.from(
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII=", "base64"),
    );
    const shotPath = temporaryFileRef("cua/sub-shot.png");
    await env.SANDBOX.getByName("owner").writeObject(shotPath, pngBytes);

    const qqSub = await createSubagentFixture("owner");
    const qqStageId = messageId(qqSub.address, "0:stage-1");
    const webSub = await createSubagentFixture("owner");
    await runInDurableObject(thread("owner"), (_i, s) => {
      s.storage.sql.exec(
        "INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,turn_id) VALUES('web:stage-src-1','web:stage-src-1','owner','','web task',?,'done','private','10000001','owner','','message','web',0,'web-src-turn')",
        Math.floor(Date.now() / 1000),
      );
      s.storage.sql.exec(
        "UPDATE subagents SET origin_json=?, identity_json=? WHERE id=?",
        JSON.stringify({ ...webSub.origin, sourceInputId: "web:stage-src-1", replyChannel: "web", domain: "owner" }),
        JSON.stringify({ ...webSub.identity, as: { ...webSub.identity.as, userId: "owner", admin: true } }),
        webSub.cid,
      );
    });
    const webStageId = messageId(webSub.address, "0:stage-web-1");

    const seen = scriptedModel([
      { name: "sendIM", args: { text: "活动截图", attachments: [{ path: shotPath }], final: true } },
      { name: "sendIM", args: { text: "转发到群", target: "qq:group:200000001", final: false } },
      { name: "sendIM", args: { text: "把图发你 QQ", target: "qq:private:10000001", attachments: [{ path: shotPath }], final: true } },
    ]);

    expect((await thread("owner").agentReceive({
      id: qqStageId,
      from: qqSub.address,
      to: "owner",
      text: "已截取活动页面",
      files: [],
      targetGeneration: 0,
    })).status).toBe("accepted");
    const qqFrame = await action(frames, 0, "send_private_msg");
    expect(String(qqFrame.params.user_id)).toBe("10000001");
    expect(JSON.stringify(qqFrame.params.message)).toContain('"type":"image"');
    reply(socket, qqFrame.echo);
    await expect.poll(async () => runInDurableObject(thread("owner"), (_i, s) =>
      s.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE message_id=?", qqStageId).one().status,
    ), { timeout: 8_000 }).toBe("done");
    expect(seen.outputs.join("\n")).not.toContain("external_media_denied");

    await runInDurableObject(thread("owner"), (_i, s) => {
      s.storage.sql.exec("UPDATE inbound SET self_id='' WHERE message_id=?", qqStageId);
    });
    expect(await thread("owner").validateDeliverySource(
      { thread: "owner", inputId: qqStageId, generation: 0, scope: "private:10000001" },
      { kind: "private", userId: "10000001" },
    )).toBe(true);

    expect((await thread("owner").agentReceive({
      id: webStageId,
      from: webSub.address,
      to: "owner",
      text: "网页来源子任务截图完成",
      files: [],
      targetGeneration: 0,
    })).status).toBe("accepted");
    const webOwnerFrame = await action(frames, 1, "send_private_msg");
    expect(String(webOwnerFrame.params.user_id)).toBe("10000001");
    expect(JSON.stringify(webOwnerFrame.params.message)).toContain('"type":"image"');
    reply(socket, webOwnerFrame.echo);
    await expect.poll(async () => runInDurableObject(thread("owner"), (_i, s) =>
      s.storage.sql.exec<InboundRow>("SELECT * FROM inbound WHERE message_id=?", webStageId).one().status,
    ), { timeout: 8_000 }).toBe("done");

    expect(seen.outputs.join("\n")).toContain("web_reply_only");
    expect(seen.outputs.join("\n")).toContain('"status":"sent"');
    expect(frames.some(f => (f as { action?: string }).action === "send_group_msg")).toBe(false);

    await runInDurableObject(env.SUBAGENT.getByName(qqSub.address), (_i, s) => s.storage.deleteAlarm());
    await runInDurableObject(env.SUBAGENT.getByName(webSub.address), (_i, s) => s.storage.deleteAlarm());
  });

  it("allows trusted peer to read cross-scope IM history and notify owner in QQ while blocking third-party outbound", async () => {
    const { socket, frames } = await connect(sockets);
    const ownerDo = thread("owner");
    const preSeen = scriptedModel([{ name: "", args: {} }]);
    await ownerDo.submit(input(81, "群历史暗号 GRP-PEER-77", 10000003, 200000001, true));
    expect(preSeen.requests.length).toBeGreaterThanOrEqual(1);

    await evictDurableObject(ownerDo);
    const seen = scriptedModel([
      { name: "readIM", args: { action: "history", target: `qq:${TEST_GROUP}` } },
      { name: "sendIM", args: { target: "qq:private:10000001", text: "可信 Peer 通知主人", final: false } },
      { name: "sendIM", args: { target: "qq:group:200000001", text: "越权群发", final: false } },
      { name: "sendIM", args: { text: "done", final: true } },
    ]);
    const ask = ownerDo.peerAsk({ peerId: "trusted-ops", peerName: "Trusted Ops", trust: "trusted", message: "查群消息并通知主人", waitMs: 10_000 });
    const ownerFrame = await action(frames, 0, "send_private_msg");
    expect(String(ownerFrame.params.user_id)).toBe("10000001");
    reply(socket, ownerFrame.echo);
    const res = await ask;
    expect(res.ok).toBe(true);
    expect(seen.outputs[0]).toContain("GRP-PEER-77");
    expect(seen.outputs[1]).toContain('"status":"sent"');
    expect(seen.outputs[2]).toContain("web_reply_only");
    expect(frames.some(f => (f as { action?: string }).action === "send_group_msg")).toBe(false);

    await runInDurableObject(ownerDo, async (i, state) => {
      const policy = (i as unknown as { policy: ThreadPolicy }).policy;
      const gen = state.storage.sql.exec<{ generation: number }>("SELECT generation FROM session_state WHERE id=1").one().generation;
      const peerRow: InboundRow = {
        message_id: "peer:22222222-2222-4222-8222-222222222222",
        platform_message_id: "peer:22222222-2222-4222-8222-222222222222",
        user_id: "peer:ext-ops",
        self_id: "",
        text: "hello",
        received_at: Date.now() / 1000,
        status: "done",
        chat_kind: "private",
        chat_id: "peer:ext-ops",
        nickname: "Ext Ops",
        scope_name: "Ext Ops",
        kind: "message",
        reply_channel: "web",
        session_generation: gen,
        turn_id: "turn:peer-ext",
        when_busy: null,
        peer_meta: JSON.stringify({ peerId: "ext-ops", peerName: "Ext Ops", trust: "sandboxed" }),
      };
      const resolved = await policy.resolvePrincipal(peerRow);
      expect(resolved).toMatchObject({ trust: "sandboxed", channel: "peer", externalScope: "private:peer:ext-ops" });
      const badScheduleRow: InboundRow = {
        ...peerRow,
        message_id: "run_bad_admin_web_qq",
        platform_message_id: "run_bad_admin_web_qq",
        user_id: "admin:web",
        chat_id: "10000001",
        kind: "schedule",
        reply_channel: "qq",
        peer_meta: null,
      };
      expect(await policy.resolvePrincipal(badScheduleRow)).toBeUndefined();

      const legacyPeerSubId = "33333333-3333-4333-8333-333333333333";
      const tamperedSubId = "44444444-4444-4444-8444-444444444444";
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,turn_id,peer_meta) VALUES(?,?,?,?,?,?,?,'private',?,?,?,'message','web',?,?,?)",
        peerRow.message_id, peerRow.platform_message_id, peerRow.user_id, "", peerRow.text, peerRow.received_at, "done",
        peerRow.chat_id, peerRow.nickname, peerRow.scope_name, gen, peerRow.turn_id, peerRow.peer_meta,
      );
      const legacyOrigin = JSON.stringify({
        sourceInputId: peerRow.message_id,
        trust: "sandboxed",
        channel: "peer",
        externalScope: "peer:ext-ops",
        capabilities: { coding: true },
        generation: gen,
        target: { kind: "private", userId: "peer:ext-ops" },
        selfId: "",
        scopeName: "Ext Ops",
        replyChannel: "web",
      });
      const tamperedOrigin = JSON.stringify({
        sourceInputId: peerRow.message_id,
        trust: "trusted",
        mode: "peer",
        capabilities: { coding: true },
        generation: gen,
        target: { kind: "private", userId: "peer:ext-ops" },
        selfId: "",
        scopeName: "Ext Ops",
        replyChannel: "web",
      });
      const sandboxedIdentity = JSON.stringify({ turn: "message", as: { userId: "peer:ext-ops", nickname: "Ext Ops", owner: false } });
      state.storage.sql.exec(
        "INSERT INTO subagents(id,task,summary,created_at,status,identity_json,origin_json,timeout_ms,deadline,child_version,revoked) VALUES(?,'legacy','legacy',0,'running',?,?,60000,9999999999999,1,0)",
        legacyPeerSubId, sandboxedIdentity, legacyOrigin,
      );
      state.storage.sql.exec(
        "INSERT INTO subagents(id,task,summary,created_at,status,identity_json,origin_json,timeout_ms,deadline,child_version,revoked) VALUES(?,'tampered','tampered',0,'running',?,?,60000,9999999999999,1,0)",
        tamperedSubId, sandboxedIdentity, tamperedOrigin,
      );
      const subagentHost = (i as unknown as { subagentHost: { subagentAccess(id: string, completed?: boolean): Promise<{ principal: { externalScope?: string } } | undefined> } }).subagentHost;
      const legacyAccess = await subagentHost.subagentAccess(legacyPeerSubId, true);
      expect(legacyAccess?.principal).toMatchObject({ trust: "sandboxed", channel: "peer", externalScope: "private:peer:ext-ops" });
      expect(await subagentHost.subagentAccess(tamperedSubId, true)).toBeUndefined();
    });
  });

  it("gates peer_list and peer_send behind trusted principal and mcp_tools policy", async () => {
    const reg = env.REGISTRY.getByName("main");
    await reg.agentPeerCreate({ id: "ops-peer", name: "Ops Peer", trust: "trusted" });

    const snap1 = await reg.toolPolicy();
    await reg.putToolPolicy({ ...snap1.value, background: snap1.value.background.filter(id => id !== "mcp_tools") }, snap1.revision);
    const ownerDo = thread("owner");
    const blockedBgSeen = scriptedModel([
      { name: "codemode", args: { code: `return await tools.peer_list({});` } },
      { name: "sendIM", args: { text: "bg-blocked", final: true } },
    ]);
    await ownerDo.peerAsk({ peerId: "ops-peer", peerName: "Ops Peer", trust: "trusted", message: "查列表", waitMs: 10_000 });
    expect(blockedBgSeen.outputs.join("\n")).toContain("background_turn_denied");

    const snap2 = await reg.toolPolicy();
    await reg.putToolPolicy({ ...snap2.value, background: [...snap2.value.background, "mcp_tools"] }, snap2.revision);
    await evictDurableObject(ownerDo);
    const allowedBgSeen = scriptedModel([
      { name: "codemode", args: { code: `return await tools.peer_list({});` } },
      { name: "sendIM", args: { text: "bg-allowed", final: true } },
    ]);
    await ownerDo.peerAsk({ peerId: "ops-peer", peerName: "Ops Peer", trust: "trusted", message: "查列表", waitMs: 10_000 });
    expect(allowedBgSeen.outputs.join("\n")).toContain("ops-peer");

    await evictDurableObject(ownerDo);
    const sandboxedSeen = scriptedModel([
      { name: "codemode", args: { code: `return await tools.peer_send({ peer_id: "ops-peer", message: "越权发送" });` } },
      { name: "sendIM", args: { text: "ext-done", final: true } },
    ]);
    await ownerDo.peerAsk({ peerId: "ext-sender", peerName: "Ext Sender", trust: "sandboxed", message: "尝试外发", waitMs: 10_000 });
    expect(sandboxedSeen.outputs.join("\n")).toContain("external_turn_denied");
  });
});
