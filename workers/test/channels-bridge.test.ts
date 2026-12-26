import { abortAllDurableObjects, env, evictDurableObject, reset, runInDurableObject, SELF } from "cloudflare:test";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SendRules } from "../src/bridge";
import { DeliveryStore } from "../src/delivery";
import { markMessageRecalled, recallMedia } from "../src/context";
import { normalizeMessage } from "../src/policy";
import { FILE_MAX_BYTES } from "../src/media/model";
import { MediaRepository, MediaTrace, downloadMedia, mediaErrorDetail, publicAddress, readMediaToken, type MediaDiagnostic } from "../src/media/repository";
import { handleMediaRequest } from "../src/media/routes";
import { cleanOutgoing } from "../src/send-clean";
import { sha256Hex } from "../src/shared/hash";
import worker from "../src/index";
import { action, adminHealth, connect, reply, sendPrivate } from "./helpers";

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) try { s.close(); } catch {}
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const target = { kind: "private" as const, userId: "10000003" };
const intent = (id: string, text = "测试消息", operationAt = Date.now()) => ({ id, operationAt, runId: "run", target, text });

describe("channels and bridge", () => {
  it("keeps /healthz DO-free and guards /onebot auth before WebSocket upgrade", async () => {
    const spyEnv = {
      ...env,
      BRIDGE: { getByName: () => { throw new Error("bridge_touched"); } },
      REGISTRY: { getByName: () => { throw new Error("registry_touched"); } },
      REQUESTS: { getByName: () => { throw new Error("requests_touched"); } },
      THREAD: { getByName: () => { throw new Error("thread_touched"); } },
    } as unknown as typeof env;
    const hz = await worker.fetch(new Request("https://test/healthz"), spyEnv);
    expect(hz.status).toBe(200);
    expect(await hz.json()).toEqual({ ok: true });

    for (const headers of [new Headers(), new Headers({ Authorization: "Bearer wrong" })]) {
      expect((await SELF.fetch("https://test/onebot", { headers })).status).toBe(401);
    }
    expect((await SELF.fetch("https://test/onebot?access_token=wrong", { headers: { Upgrade: "websocket" } })).status).toBe(401);
    expect((await SELF.fetch("https://test/onebot", { headers: { Authorization: "Bearer t" } })).status).toBe(426);
    expect((await SELF.fetch("https://test/unknown-route")).status).toBe(404);
    await connect(sockets);
    await connect(sockets, true);
  });

  it("handles OneBot message turn, deduplicates redelivery, replaces stale sockets, and records file notices without turning", async () => {
    const { socket, frames } = await connect(sockets);
    socket.send(JSON.stringify({ post_type: "meta_event", meta_event_type: "lifecycle", self_id: 42 }));
    const msg = { post_type: "message", message_type: "private", self_id: 42, user_id: 10000001, message_id: 1, time: 1700000000,
      message: [{ type: "text", data: { text: "你好" } }, { type: "text", data: { text: "，主人" } }] };
    socket.send(JSON.stringify(msg));
    const frame = await action(frames, 0, "send_private_msg");
    expect(frame.params).toEqual({ user_id: "10000001", message: [{ type: "text", data: { text: "echo: 你好，主人\n\n⏳ 状态：运行中" } }] });
    reply(socket, frame.echo, 99);
    await expect.poll(() => runInDurableObject(env.THREAD.getByName("owner"), (_i, s) =>
      s.storage.sql.exec<{ status: string }>("SELECT status FROM inbound WHERE platform_message_id='1'").toArray()[0]?.status), { timeout: 6_000 }).toBe("done");
    expect(await runInDurableObject(env.THREAD.getByName("owner"), (_i, s) =>
      s.storage.sql.exec("SELECT message_id, text FROM outbox").toArray())).toEqual([{ message_id: "99", text: "echo: 你好，主人\n\n⏳ 状态：运行中" }]);

    // Redelivery with same message_id is deduplicated; offline_file notice skips model turn
    socket.send(JSON.stringify(msg));
    socket.send(JSON.stringify({ post_type: "notice", notice_type: "offline_file", self_id: 42, user_id: 10000001, time: 1700000001, message_id: 451, file: { id: "file-451", name: "中文.txt", size: 10 } }));
    await expect.poll(() => runInDurableObject(env.THREAD.getByName("owner"), (_i, s) =>
      s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM message_media WHERE message_id='451'").one().n), { timeout: 6_000 }).toBe(1);
    expect(frames).toHaveLength(1);
  });

  it("enforces delivery ledger idempotency, mention-once, late receipt, ambiguous reconciliation, and revoked sources", async () => {
    const old = await connect(sockets), bridge = env.BRIDGE.getByName("napcat"), opAt = Date.now();
    const first = bridge.systemDeliver(intent("same", "测试消息", opAt));
    reply(old.socket, (await action(old.frames, 0, "send_private_msg")).echo, 90000001);
    expect(await first).toMatchObject({ id: "same", state: "sent", messageId: "90000001" });
    expect(await bridge.systemDeliver(intent("same", "测试消息", opAt))).toMatchObject({ state: "sent" });
    await expect((async () => await bridge.systemDeliver(intent("same", "冲突", opAt)))()).rejects.toThrow("delivery_payload_conflict");

    // Disconnect marks sending as unknown; late receipt via connection_id settles sent
    const pending = bridge.systemDeliver(intent("uncertain"));
    const pendingFrame = await action(old.frames, 1, "send_private_msg");
    expect(await bridge.delivery("uncertain")).toMatchObject({ state: "sending" });
    const replacement = await connect(sockets);
    expect(await pending).toMatchObject({ state: "unknown" });
    await runInDurableObject(bridge, async (inst, state) => {
      const sock = state.getWebSockets().find(s => (s.deserializeAttachment() as { active?: boolean } | null)?.active);
      const att = sock?.deserializeAttachment() as { id: string };
      state.storage.sql.exec("UPDATE delivery_intents SET connection_id=? WHERE id='uncertain'", att.id);
      await inst.webSocketMessage(sock!, JSON.stringify({ status: "ok", retcode: 0, echo: pendingFrame.echo, data: { message_id: 90000005 } }));
    });
    expect(await bridge.delivery("uncertain")).toMatchObject({ state: "sent", messageId: "90000005" });

    // Mention once in group + ambiguous vs unique reconciliation
    const grp = { kind: "group" as const, groupId: "200000001" };
    const m1 = bridge.systemDeliver({ ...intent("m1", "第一条"), target: grp, atUserId: "10000003" });
    const m2 = bridge.systemDeliver({ ...intent("m2", "第二条"), target: grp, atUserId: "10000003" });
    const f1 = await action(replacement.frames, 0); expect(f1.params.message?.[0]).toMatchObject({ type: "at" }); reply(replacement.socket, f1.echo, 90000010);
    await m1;
    const f2 = await action(replacement.frames, 1); expect(f2.params.message?.some(s => s.type === "at")).toBe(false); reply(replacement.socket, f2.echo, 90000011);
    await m2;

    await runInDurableObject(bridge, async (_i, state) => {
      await state.storage.put("selfId", "10000000");
      const store = new DeliveryStore(state.storage);
      store.create(intent("history", "唯一对账正文")); store.begin("history", "e", "c", target, "10000000"); store.settle("history", "unknown");
    });
    const evidence = { user_id: 10000000, target_id: 10000003, message_id: 123, time: Math.floor(Date.now() / 1000), message: [{ type: "text", data: { text: "唯一对账正文" } }] };
    const ambig = bridge.reconcile("history");
    const rf1 = await action(replacement.frames, 0, "get_friend_msg_history");
    replacement.socket.send(JSON.stringify({ status: "ok", retcode: 0, echo: rf1.echo, data: { messages: [evidence, { ...evidence, message_id: 124 }] } }));
    expect(await ambig).toMatchObject({ state: "unknown" });
    const uniq = bridge.reconcile("history");
    const rf2 = await action(replacement.frames, 1, "get_friend_msg_history");
    replacement.socket.send(JSON.stringify({ status: "ok", retcode: 0, echo: rf2.echo, data: { messages: [evidence] } }));
    expect(await uniq).toMatchObject({ state: "sent", messageId: "123" });

    // Stale source & generation cancellation + tombstones
    const source = { thread: "owner" as const, inputId: "not-real", scope: "private:10000001", generation: 0 };
    expect(await bridge.deliver({ ...intent("spoof", "测试消息", opAt), source })).toMatchObject({ state: "rejected", error: "delivery_source_revoked" });
    await runInDurableObject(bridge, (_i, s) => { new DeliveryStore(s.storage).create({ ...intent("old", "测试消息", opAt), source }); });
    expect(await bridge.cancelQueued({ thread: "owner", generation: 0 })).toEqual({ cancelled: 1 });
    expect(await bridge.deliver({ ...intent("old", "测试消息", opAt), source })).toMatchObject({ state: "rejected", error: "session_generation_revoked" });
  });

  it("enforces SendRules burst/length/hourly/global breakers, releases breakers via admin, and cleans outgoing formatting", async () => {
    const { socket, frames } = await connect(sockets), bridge = env.BRIDGE.getByName("napcat");
    const burst = Promise.allSettled(Array.from({ length: 7 }, (_, n) => sendPrivate(`消息${n}`, "10000003")));
    for (let i = 0; i < 6; i++) reply(socket, (await action(frames, i, "send_private_msg")).echo, 90000000 + i);
    const results = await burst;
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(6);
    expect(String(results.find(r => r.status === "rejected")?.reason ?? "")).toContain("发送过快");
    await expect((async () => await sendPrivate("字".repeat(4001), "10000003"))()).rejects.toThrow("invalid_delivery");

    // Hourly breaker persists across eviction and admin release clears it
    await runInDurableObject(bridge, (_i, s) => {
      for (let i = 0; i < 60; i++) s.storage.sql.exec("INSERT INTO send_log(scope, at) VALUES (?, ?)", "private:10000003", Date.now() - 120_000);
    });
    await expect((async () => await sendPrivate("第61条", "10000003"))()).rejects.toThrow("暂停本会话发送 60 分钟");
    await evictDurableObject(bridge);
    const status = await bridge.status();
    expect(status.sendRules).toMatchObject([{ scope: "private:10000003", reason: "每小时超过 60 条" }]);
    expect(await (await adminHealth()).json()).toMatchObject({ sendRules: status.sendRules });
    await bridge.releaseSendRule("private:10000003");
    const afterRelease = sendPrivate("放行后", "10000003");
    reply(socket, (await action(frames, 6, "send_private_msg")).echo, 90000099);
    expect(await afterRelease).toEqual({ message_id: "90000099" });

    // Global minute breaker across scopes
    const globalCheck = await runInDurableObject(bridge, (_i, s) => {
      const rules = new SendRules(s.storage), now = Date.now();
      for (let i = 0; i < 30; i++) rules.accept(`group:${200000001 + Math.floor(i / 6)}`, "成功", now);
      return { rejected: rules.accept("private:10000004", "第31条", now), breakers: rules.breakers(now) };
    });
    expect(globalCheck.rejected).toContain("全部会话发送已熔断");
    expect(globalCheck.rejected).toContain("10 分钟");
    expect(globalCheck.breakers[0]!.until - globalCheck.breakers[0]!.tripped_at).toBe(600_000);

    // Outgoing markdown / UTM / PUA cleanup
    expect(cleanOutgoing("详见[文档](https://a.example/x?utm_source=openai)。")).toBe("详见文档（https://a.example/x）。");
    expect(cleanOutgoing("结论\uE200cite\uE202turn0search0\uE201。")).toBe("结论。");
  });

  it("isolates media assets, validates downloads/SSRF/DoH, supports ticketed routes & recall, and redacts MediaTrace", async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const ownerRepo = new MediaRepository({ bucket: env.ASSETS, scope: "owner" });
    const asset = await ownerRepo.put({ bytes: png, name: "图.png", kind: "image" });
    expect(asset).toMatchObject({ scope: "owner", mime: "image/png", sha256: sha256Hex(png) });
    await expect(new MediaRepository({ bucket: env.ASSETS, scope: "group:200000001" }).get(asset.id)).rejects.toThrow("asset_not_found");
    await expect(ownerRepo.put({ bytes: new Uint8Array(FILE_MAX_BYTES + 1), name: "big" })).rejects.toThrow("too_large");
    await expect(ownerRepo.put({ bytes: new Uint8Array([1, 2, 3]), name: "fake.png", mime: "image/png", kind: "image" })).rejects.toThrow("unsupported_image");

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const signed = await ownerRepo.issueUrl(asset.id, "https://agent.example.com", 2);
    const token = new URL(signed).searchParams.get("token") ?? "";
    expect((await readMediaToken(env.ASSETS, token)).bytes).toEqual(png);
    const deps = { bucket: env.ASSETS, authenticateAdmin: (req: Request) => req.headers.get("Authorization") === "Bearer admin" };
    expect((await handleMediaRequest(new Request(`https://agent.example.com/media/assets/owner/${asset.id}`), deps))?.status).toBe(401);
    const pub = await handleMediaRequest(new Request(signed), deps);
    expect(pub?.status).toBe(200);
    expect(new Uint8Array(await pub!.arrayBuffer())).toEqual(png);
    vi.spyOn(Date, "now").mockReturnValue(now + 2001);
    await expect(readMediaToken(env.ASSETS, token)).rejects.toThrow("media_token_expired");

    // SSRF & DoH redirect rejection
    expect(publicAddress("127.0.0.1")).toBe(false);
    expect(publicAddress("1.1.1.1")).toBe(true);
    await expect(downloadMedia("https://cdn.example.com/a", {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/s" } })),
      resolve: async () => ["1.1.1.1"],
    })).rejects.toThrow("media_url_denied");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://other.example/dns" } }));
    await expect(ownerRepo.importRemote({ url: "https://multimedia.nt.qq.com.cn/image.png", kind: "image" })).rejects.toThrow("media_dns_failed");

    // Recall & MediaTrace redaction
    const recalledInput = normalizeMessage({ post_type: "message", message_type: "private", self_id: 10000000, user_id: 10000003, message_id: 88, time: 1700000088, message: [{ type: "text", data: { text: "待撤回" } }] })!;
    const ownerThread = env.THREAD.getByName("owner");
    await ownerThread.ingest(recalledInput);
    await runInDurableObject(ownerThread, async (_i, s) => {
      const db = new DurableObjectSqliteDatabase(s.storage);
      await markMessageRecalled(db, "private:10000003", "88");
      await expect(recallMedia(db, "private:10000003", "88")).rejects.toThrow("message_recalled");
    });

    const logs: MediaDiagnostic[] = [];
    const trace = new MediaTrace({ messageId: "upload:https://x?tok=secret", ordinal: 999 }, r => logs.push(r));
    trace.setScope("owner?token=secret");
    await expect(trace.run("lookup", () => trace.run("get_msg", async () => { throw new TypeError("https://cdn?k=secret"); }))).rejects.toThrow();
    expect(trace.summary()).toMatchObject({ failedStage: "get_msg", message_id: "redacted", scope: "redacted" });
    expect(JSON.stringify(logs)).not.toContain("secret");
    expect(mediaErrorDetail(new Error("token=secret")).code).toBe("media_unexpected_error");

    // BridgeDO hibernating WebSocket recovery + getImage/getFileAttachment
    const { socket: ws2, frames: frames2 } = await connect(sockets), bridge = env.BRIDGE.getByName("napcat");
    await evictDurableObject(bridge);
    expect((await bridge.status()).connected).toBe(true);
    const imgReq = bridge.getImage("img-123.png");
    const imgAction = await action(frames2, 0, "get_image");
    ws2.send(JSON.stringify({ status: "ok", retcode: 0, echo: imgAction.echo, data: { base64: Buffer.from(png).toString("base64"), file_name: "pic.png", file_size: png.byteLength } }));
    expect((await imgReq).bytes).toEqual(png);
    const fileReq = bridge.getFileAttachment("file-123");
    const fileAction = await action(frames2, 0, "get_file");
    ws2.send(JSON.stringify({ status: "ok", retcode: 0, echo: fileAction.echo, data: { base64: Buffer.from("附件").toString("base64"), file_name: "a.txt" } }));
    expect(await fileReq).toMatchObject({ name: "a.txt" });
  });
});
