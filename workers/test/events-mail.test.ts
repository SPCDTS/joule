import { abortAllDurableObjects, env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject, createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EventsDO } from "../src/events/do";
import { DEFAULT_SETTINGS } from "../src/events/model";
import { rawKey } from "../src/mail/messages";
import { ensureRoute } from "../src/mail/store";
import worker from "../src/index";
import { action, connect, eventsSql, fakeGoogle, input, reply, scriptedModel } from "./helpers";

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) try { s.close(); } catch {}
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const events = () => env.EVENTS.getByName("main");
const inbound = () => runInDurableObject(env.THREAD.getByName("owner"), (_i, s) =>
  s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='inbound'").toArray().length
    ? s.storage.sql.exec<{ message_id: string; text: string; kind: string; status: string }>("SELECT message_id, text, kind, status FROM inbound ORDER BY rowid").toArray() : []);
const beijing = (offsetMin: number) => new Date(Date.now() + 8 * 3_600_000 + offsetMin * 60_000).toISOString().slice(11, 16);

describe("events, Gmail PubSub/Watch, Joule Mail and Outlook", () => {
  const ACCOUNT = "gmail-push@proj-test.iam.gserviceaccount.com", audience = `${env.PUBLIC_ORIGIN}/gmail/pubsub`;
  let signing: CryptoKeyPair, impostor: CryptoKeyPair, jwks: unknown;
  const alg = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  beforeAll(async () => {
    signing = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]) as CryptoKeyPair;
    impostor = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]) as CryptoKeyPair;
    jwks = { keys: [{ ...await crypto.subtle.exportKey("jwk", signing.publicKey), kid: "push-kid", alg: "RS256", use: "sig" }] };
  });
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  async function token(claims: Record<string, unknown> = {}, key = signing.privateKey) {
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: "RS256", kid: "push-kid", typ: "JWT" })}.${b64({ iss: "https://accounts.google.com", aud: audience, email: ACCOUNT, email_verified: true, iat: now, exp: now + 3600, ...claims })}`;
    return `${unsigned}.${Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned))).toString("base64url")}`;
  }
  const push = (bearer: string, body: unknown = { message: { data: Buffer.from(JSON.stringify({ emailAddress: "owner@example.test", historyId: 4242 })).toString("base64"), messageId: "m-1" }, subscription: "s" }) =>
    new Request(audience, { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  async function callPubSub(req: Request, overrides: Record<string, string> = { GMAIL_PUBSUB_SERVICE_ACCOUNT: ACCOUNT }) {
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, { ...env, ...overrides }, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  it("verifies /gmail/pubsub JWT claims, polls Gmail on valid push, renews watch, and handles fallback cron", async () => {
    const google = fakeGoogle(); google.state.jwks = jwks;
    const now = Math.floor(Date.now() / 1000);
    for (const bad of [
      await token({ aud: "https://other.test/push" }), await token({ email: "evil@example.test" }),
      await token({ iss: "https://evil.test" }), await token({ exp: now - 1 }), await token({ email_verified: false }),
      await token({}, impostor.privateKey), "not-a-jwt",
    ]) expect((await callPubSub(push(bad))).status).toBe(403);
    expect((await callPubSub(push(await token()), { GMAIL_PUBSUB_SERVICE_ACCOUNT: "" })).status).toBe(403);

    expect((await callPubSub(push(await token()))).status).toBe(204);
    expect(google.state.requests.some(r => r.endsWith("/gmail/v1/users/me/profile"))).toBe(true);
    expect(await eventsSql("SELECT cursor FROM event_source WHERE id='gmail'")).toEqual([{ cursor: "100" }]);
    expect((await callPubSub(push(await token(), { message: { data: "bm90IGpzb24=", messageId: "m-2" }, subscription: "s" }))).status).toBe(400);
    expect((await callPubSub(push(await token(), { padding: "x".repeat(70_000) }))).status).toBe(400);

    // Watch renewal + cron fallback + Gmail 404 cursor reset + 3-poll degraded alert
    google.addMail("old-1");
    await runInDurableObject(events(), async (_i, state) => {
      await new EventsDO(state, { ...env, GMAIL_PUBSUB_TOPIC: "projects/proj-test/topics/gmail-push" }).poll("gmail");
    });
    expect(google.state.watches).toBeGreaterThanOrEqual(1);

    google.state.historyStatus = 404;
    google.state.historyId = 250;
    await events().notify("gmail");
    expect(await eventsSql("SELECT cursor, failures, degraded FROM event_source WHERE id='gmail'")).toEqual([{ cursor: "250", failures: 0, degraded: 0 }]);

    google.state.historyStatus = 200;
    google.state.failGmail = true;
    for (let i = 0; i < 3; i++) await events().notify("gmail");
    expect(await eventsSql("SELECT failures, degraded, last_error_code FROM event_source WHERE id='gmail'")).toEqual([{ failures: 3, degraded: 1, last_error_code: "upstream" }]);
    expect(await env.REGISTRY.getByName("main").activeAlerts(10)).toEqual([expect.objectContaining({ scope: "gmail", kind: "event_source" })]);
    google.state.failGmail = false;
    await events().notify("gmail");
    expect(await eventsSql("SELECT failures, degraded FROM event_source WHERE id='gmail'")).toEqual([{ failures: 0, degraded: 0 }]);

    const beforeCron = google.state.requests.length;
    const tick = async (cron: string) => {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController({ cron, scheduledTime: Date.now() }), env, ctx);
      await waitOnExecutionContext(ctx);
    };
    await tick("0 3 * * *");
    expect(google.state.requests).toHaveLength(beforeCron);
    await tick("*/5 * * * *");
    expect(google.state.requests.length).toBeGreaterThanOrEqual(beforeCron);
  });

  it("holds Gmail events in quiet hours & budget overflow, folds unexpanded count, and pauses after 3 failures", async () => {
    const google = fakeGoogle();
    await events().poll("gmail");
    await events().putSettings("gmail", { ...DEFAULT_SETTINGS, quietHours: { start: beijing(-60), end: beijing(60) } });
    google.addMail("night");
    await events().notify("gmail");
    expect(await eventsSql("SELECT reason FROM event_held")).toEqual([{ reason: "quiet" }]);
    await eventsSql("UPDATE event_source SET settings_json=? WHERE id='gmail'", JSON.stringify({ ...DEFAULT_SETTINGS, quietHours: { start: beijing(-120), end: beijing(-60) } }));
    await eventsSql("UPDATE event_held SET received_at = received_at - 61000");
    await runDurableObjectAlarm(events());
    expect((await inbound())[0]?.text).toContain("主题：主题 night");
    await vi.waitFor(async () => expect(await eventsSql("SELECT 1 FROM event_run WHERE status='queued'")).toEqual([]), { timeout: 10_000 });

    // Budget folding
    await eventsSql("UPDATE event_run SET delivered_at = delivered_at - 3600001");
    await events().putSettings("gmail", { ...DEFAULT_SETTINGS, mergeWindowS: 0, budgetPerHour: 1 });
    google.addMail("first"); await events().notify("gmail");
    google.addMail("over-1"); google.addMail("over-2"); await events().notify("gmail");
    await eventsSql("UPDATE event_run SET delivered_at = delivered_at - 3600001");
    google.addMail("next"); await events().notify("gmail");
    const rows = await inbound();
    expect(rows.at(-1)?.text).toContain("[另有 2 件未展开]");
    await vi.waitFor(async () => expect(await eventsSql("SELECT 1 FROM event_run WHERE status='queued'")).toEqual([]), { timeout: 10_000 });

    // 3 failures -> pause
    await eventsSql("INSERT INTO event_run (input_key, source, keys_json, delivered_at, status) VALUES ('k1','gmail','[]',1,'queued'),('k2','gmail','[]',2,'queued'),('k3','gmail','[]',3,'queued')");
    await events().finishRun("k1", "failed"); await events().finishRun("k2", "failed"); await events().finishRun("k3", "failed");
    expect(await eventsSql("SELECT paused, pause_reason FROM event_source WHERE id='gmail'")).toEqual([{ paused: 1, pause_reason: "turn_failures" }]);

    // Per-source run retention in adminStatus() prevents GitHub bursts from crowding out Outlook/other sources
    for (let i = 1; i <= 2; i++) {
      await eventsSql("INSERT INTO event_run (input_key, source, keys_json, delivered_at, status, ended_at) VALUES (?, 'outlook', '[\"o\"]', ?, 'silent', ?)", `out-${i}`, 100 + i, 110 + i);
    }
    for (let i = 1; i <= 25; i++) {
      await eventsSql("INSERT INTO event_run (input_key, source, keys_json, delivered_at, status, ended_at) VALUES (?, 'github', '[\"g\"]', ?, 'silent', ?)", `gh-${i}`, 1000 + i, 1010 + i);
    }
    const status = await events().adminStatus();
    expect(status.runs.filter(r => r.source === "outlook")).toHaveLength(2);
    expect(status.runs.filter(r => r.source === "github")).toHaveLength(20);
  });

  it("handles Joule Mail routing, deduplicated archive, mail_read/send, large recovery, and Outlook reauth alerts", async () => {
    const address = "joule@mail.example.test", sender = "alice@example.test";
    const adminCall = (path: string, body?: unknown, tok = "synthetic-admin") => worker.fetch(new Request(`https://test.invalid/admin/${path}`, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    }), { ...env, ADMIN_TOKEN: "synthetic-admin" });

    let rule: unknown; let creates = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (inReq, init) => {
      const req = new Request(inReq, init);
      if (req.method === "POST") { creates++; rule = await req.json(); return Response.json({ success: true, result: rule }); }
      return Response.json({ success: true, result: rule ? [rule] : [] });
    });
    expect((await adminCall("mailboxes", { local: "joule" }, "bad")).status).toBe(401);
    expect(await (await adminCall("mailboxes", { local: "joule" })).json()).toEqual({ address });
    expect((await adminCall("mailboxes", { local: "joule" })).status).toBe(200);
    expect(creates).toBe(1);
    await expect(ensureRoute({ ...env, MAIL_DOMAIN: "abcdefghijklmnopqrstuv.example.test" }, "a".repeat(64))).rejects.toThrow("mail_address_too_long");

    const raw = ["From: " + sender, "To: " + address, "Message-ID: <thread@example.test>", "Subject: =?utf-8?B?5rWL6K+V?=",
      "Content-Type: multipart/mixed; boundary=x", "", "--x", "Content-Type: text/plain; charset=utf-8", "", "你好 Joule", "--x--", ""].join("\r\n");
    const reject = vi.fn();
    const incoming = (to: string) => ({ from: sender, to, raw: new Response(raw).body!, rawSize: Buffer.byteLength(raw),
      headers: new Headers({ "Message-ID": "<thread@example.test>", "Reply-To": "Alice <reply@example.test>", Subject: "=?utf-8?B?5rWL6K+V?=" }), setReject: reject } as unknown as ForwardableEmailMessage);
    await worker.email(incoming("other@mail.example.test"), env);
    expect(reject).toHaveBeenCalledWith("Unknown mailbox");
    await worker.email(incoming(address), env);
    await worker.email(incoming(address), env);
    const { messages } = await events().mailList(address);
    expect(messages).toHaveLength(1);

    // Inbound mail missing Message-ID with rawSize <= PREVIEW_BYTES succeeds without stream double-read failure
    const noMsgIdRaw = ["From: " + sender, "To: " + address, "Subject: NoMsgId", "Content-Type: text/plain; charset=utf-8", "", "无 Message-ID 正文"].join("\r\n");
    await worker.email({
      from: sender, to: address, raw: new Response(noMsgIdRaw).body!, rawSize: Buffer.byteLength(noMsgIdRaw),
      headers: new Headers({ Subject: "NoMsgId" }), setReject: reject,
    } as unknown as ForwardableEmailMessage, env);
    expect((await events().mailList(address)).messages).toHaveLength(2);
    // Drain the two background inbound mail turns on owner and evict DO so scriptedModel attaches cleanly
    await runDurableObjectAlarm(env.THREAD.getByName("owner")).catch(() => {});
    await expect.poll(async () => (await inbound()).every(r => r.status !== "queued"), { timeout: 8_000 }).toBe(true);
    await evictDurableObject(env.THREAD.getByName("owner"));
    const id = messages[0]!.id;
    expect(new TextDecoder().decode(await (await adminCall(`mail/messages/${id}/raw`)).arrayBuffer())).toBe(raw);
    const seen = scriptedModel([{ name: "mail_read", args: { provider: "joule", action: "read", id } }]);
    await env.THREAD.getByName("owner").submit(input(41, "读邮件", 10000001));
    expect(seen.outputs[0]).toContain("你好 Joule");

    // mail_send idempotency + key conflict
    const sendMock = vi.fn(async () => ({ messageId: "<sent-1@mail.example.test>" }));
    await runInDurableObject(events(), async (_i, state) => {
      const ev = new EventsDO(state, { ...env, MAILER: { send: sendMock } as unknown as SendEmail });
      const first = await ev.sendMail({ from: address, to: sender, subject: "回复", text: "收到", idempotencyKey: "k-idem-1" });
      const dup = await ev.sendMail({ from: address, to: sender, subject: "回复", text: "收到", idempotencyKey: "k-idem-1" });
      expect(first.status).toBe("sent");
      expect(dup.status).toBe("sent");
      expect(sendMock).toHaveBeenCalledTimes(1);
      await expect(ev.sendMail({ from: address, to: sender, subject: "篡改", text: "不同", idempotencyKey: "k-idem-1" })).rejects.toThrow("mail_key_conflict");
    });

    await env.ASSETS.delete(rawKey(id));
    expect((await adminCall(`mail/messages/${id}`)).status).toBe(503);
    vi.restoreAllMocks();

    // Legacy outlook_sends table without accepted_at upgrades cleanly on EventsDO construction
    await runInDurableObject(events(), (_i, state) => {
      state.storage.sql.exec("DROP TABLE IF EXISTS outlook_sends; CREATE TABLE outlook_sends (key TEXT PRIMARY KEY, digest TEXT NOT NULL, accepted INTEGER NOT NULL); INSERT INTO outlook_sends VALUES('legacy-k','d',1);");
      new EventsDO(state, env);
      const cols = state.storage.sql.exec<{ name: string }>("PRAGMA table_info(outlook_sends)").toArray().map(c => c.name);
      expect(cols).toContain("accepted_at");
      expect(state.storage.sql.exec<{ accepted_at: number | null }>("SELECT accepted_at FROM outlook_sends WHERE key='legacy-k'").one().accepted_at).not.toBeNull();
    });

    // Outlook reauthorize alert + QQ recovery
    const { socket, frames } = await connect(sockets);
    const reg = env.REGISTRY.getByName("main");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (inReq, init) => {
      const req = new Request(inReq, init), u = new URL(req.url);
      if (u.origin === "https://login.microsoftonline.com") {
        const isRefresh = (await req.formData()).get("grant_type") === "refresh_token";
        if (isRefresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ access_token: "ta", refresh_token: "tr", token_type: "Bearer", expires_in: 3600, scope: "User.Read Mail.Read Mail.Send" });
      }
      if (u.pathname === "/v1.0/me") return Response.json({ id: "owner", mail: "owner@example.test" });
      return new Response(null, { status: 401 });
    });
    const link = await events().startOutlook();
    await events().completeOutlook(new URL(link.url).searchParams.get("state")!, "code");
    await events().poll("outlook", true);
    const notice = await action(frames, 0, "send_private_msg");
    expect(notice.params.message?.[0]?.data.text).toContain("重新授权");
    reply(socket, notice.echo);
    expect(await reg.activeAlerts(10)).toEqual([expect.objectContaining({ scope: "outlook_auth" })]);
    const link2 = await events().startOutlook();
    await events().completeOutlook(new URL(link2.url).searchParams.get("state")!, "code");
    expect(await reg.activeAlerts(10)).toEqual([]);
  });

  it("routes incoming Joule Mail into owner with anti-loop, per-sender rate limit, and Tier 1 reply digest", async () => {
    const address = "joule@mail.example.test", sender = "partner@example.test";
    await runInDurableObject(events(), (_i, state) => {
      state.storage.sql.exec("INSERT OR IGNORE INTO mail_address VALUES (?)", address);
    });
    const sentPayloads: { to?: string; subject?: string; text?: string }[] = [];
    const sendMock = vi.fn(async (msg: { to?: string; subject?: string; text?: string }) => {
      sentPayloads.push(msg);
      return { messageId: `<reply-${sentPayloads.length}@mail.example.test>` };
    });
    const seen = scriptedModel([
      { name: "external_action", args: { action: "mail_reply", text: "收到合作细节，sk-secret1234567890abcdef 已脱敏" } },
      { name: "", args: {} },
    ]);

    const makeMail = (idx: number, extraHeaders: Record<string, string> = {}, envelope = sender, subject = "Project Sync") => {
      const raw = [`From: ${extraHeaders.From ?? envelope}`, ...(extraHeaders["Reply-To"] ? [`Reply-To: ${extraHeaders["Reply-To"]}`] : []), `To: ${address}`, `Message-ID: <m-${idx}@example.test>`, `Subject: ${subject}`, "Content-Type: text/plain; charset=utf-8", "", `内容 #${idx}`].join("\r\n");
      return {
        from: envelope, to: address, raw: new Response(raw).body!, rawSize: Buffer.byteLength(raw),
        headers: new Headers({ From: envelope, "Message-ID": `<m-${idx}@example.test>`, Subject: subject, ...extraHeaders }),
        setReject: vi.fn(),
      } as unknown as ForwardableEmailMessage;
    };

    // Loop/Auto-Submitted mail does NOT start a conversational thread turn
    await worker.email(makeMail(0, { "X-Joule-Loop": "1" }), { ...env, MAILER: { send: sendMock } as unknown as SendEmail });
    await runInDurableObject(env.THREAD.getByName("owner"), (_i, state) => {
      const tables = state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='inbound'").toArray();
      if (tables.length) expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM inbound WHERE mail_meta IS NOT NULL").one().n).toBe(0);
    });

    // Spoofed Reply-To / From cannot hijack mail_meta reply recipient or rate limit; secret subject redacted before truncation
    await worker.email(
      makeMail(1, { From: "Spoofed <victim@example.test>", "Reply-To": "attacker@evil.test" }, sender, `Project Sync sk-secret1234567890abcdef ${"x".repeat(310)}`),
      { ...env, MAILER: { send: sendMock } as unknown as SendEmail },
    );
    await expect.poll(async () => (await env.MIND.getByName("main").listInbox("unread")).length, { timeout: 8_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => seen.outputs.join("\n"), { timeout: 8_000 }).toContain("sent");
    const replyOut = JSON.parse(seen.outputs[0]!) as { status: string; id: string };
    expect(replyOut.status).toBe("sent");
    const sentRow = (await eventsSql<{ recipient: string; status: string }>("SELECT recipient, status FROM mail_message WHERE id=?", replyOut.id))[0];
    expect(sentRow).toMatchObject({ recipient: sender, status: "sent" });
    const rawReply = await (await env.ASSETS.get(rawKey(replyOut.id)))?.text();
    expect(rawReply).not.toContain("sk-secret1234567890abcdef");
    expect((await env.MIND.getByName("main").listInbox("unread"))[0]?.summary).toContain(sender);
    const archived = await events().mailList(address);
    expect(archived.messages.every(m => !m.subject.includes("sk-secret"))).toBe(true);

    // Per-sender rate limit stops after 5 total triggers in 1h even when Reply-To varies (makeMail(1) used slot 1; 2..5 use slots 2..5; 6 is rate-limited)
    for (let i = 2; i <= 6; i++) {
      await worker.email(makeMail(i, { "Reply-To": `alt-${i}@evil.test` }), { ...env, MAILER: { send: sendMock } as unknown as SendEmail });
    }
    const inboundCount = await runInDurableObject(env.THREAD.getByName("owner"), (_i, s) => s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM inbound WHERE mail_meta IS NOT NULL").one().n);
    expect(inboundCount).toBe(5);
  });
});
