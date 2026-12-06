import { createExecutionContext, createScheduledController, env, reset, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import worker from "../src/index";
import { rawKey } from "../src/mail/messages";
import { ensureRoute } from "../src/mail/routing";
import { EventsDO } from "../src/events/do";
import { DEFAULT_SETTINGS, type SourceSettings } from "../src/events/model";
import { DEFAULT_GITHUB } from "../src/github/model";
import { ThreadMcp } from "../src/mcp";
import { MCP_CATALOG_SCHEMA } from "../src/mcp/catalog";
import { MCP_CONFIG, parseMcpConfig } from "../src/mcp/config";
import config from "./fixtures/mcp.json";
import { threadWithBindings } from "./thread-fixture";
import { fakeGoogle, scriptedModel, sql } from "./events-helpers";
import { fakeRemote, login } from "./mcp-helpers";
import { action, adminHealth, connect, input, reply } from "./helpers";

describe("events polling and delivery", () => {
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await reset();
    vi.restoreAllMocks();
  });
  const events = () => env.EVENTS.getByName("main");
  const settings = (patch: Partial<SourceSettings>) => events().putSettings("gmail", { ...DEFAULT_SETTINGS, ...patch });
  type Held = { key: string; reason: string; received_at: number };
  type Run = { input_key: string; keys_json: string; status: string };
  const inbound = () => runInDurableObject(env.THREAD.getByName("owner"), (_instance, state) =>
    state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'inbound'").toArray().length
      ? state.storage.sql.exec<{ message_id: string; text: string; kind: string; status: string }>("SELECT message_id, text, kind, status FROM inbound ORDER BY rowid").toArray() : []);
  const beijing = (offsetMinutes: number) => new Date(Date.now() + 8 * 3_600_000 + offsetMinutes * 60_000).toISOString().slice(11, 16);
  
  it.each(["outlook_reauthorize", "outlook_permissions"])("alerts the owner on %s, keeps the incident on later polls and resolves it on consent", async code => {
    const { socket, frames } = await connect(sockets);
    const mailbox = events(), registry = env.REGISTRY.getByName("main");
    let refreshes = 0, attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init), url = new URL(req.url);
      if (url.origin === "https://login.microsoftonline.com") {
        const refresh = (await req.formData()).get("grant_type") === "refresh_token";
        if (refresh) refreshes++;
        if (refresh && code === "outlook_reauthorize") return Response.json({ error: "invalid_grant" }, { status: 400 });
        const scope = refresh ? "User.Read Mail.Read https://other.example/Mail.Send" : "User.Read Mail.Read Mail.Send";
        return Response.json({ access_token: "test-access", refresh_token: "test-refresh", token_type: "Bearer", expires_in: 3600, scope });
      }
      if (url.pathname === "/v1.0/me") return Response.json({ id: "test-owner", mail: "owner@example.test" });
      attempts++;
      return new Response(null, {status:401});
    });
    const authorize = async () => {
      const link = await mailbox.startOutlook();
      await mailbox.completeOutlook(new URL(link.url).searchParams.get("state")!, "test-code");
    };
    await mailbox.poll("outlook", true);
    expect(await registry.activeAlerts(10)).toEqual([]);
    await authorize();
    if (code === "outlook_reauthorize") {
      await mailbox.poll("outlook", true);
    } else {
      await mailbox.setPaused("outlook", true);
      const mail = { to: "test@example.test", subject: "会议", text: "收到", idempotencyKey: "test-authorization" };
      await expect(async () => await mailbox.outlookSend(mail)).rejects.toThrow(code);
      expect(await sql("SELECT key FROM outlook_sends")).toEqual([]);
    }
    const notice = await action(frames, 0, "send_private_msg");
    expect(notice.params.message?.[0]?.data.text).toContain("重新授权");
    reply(socket, notice.echo);
    await mailbox.poll("outlook", true);
    expect({ refreshes, attempts }).toEqual({ refreshes: 1, attempts: 1 });
    const sourceState = () => sql("SELECT degraded,failures,last_error_code FROM event_source WHERE id='outlook'");
    expect(await sourceState()).toEqual([{ degraded: 1, failures: 1, last_error_code: code }]);
    expect(await registry.activeAlerts(10)).toEqual([expect.objectContaining({ origin: "qq", scope: "outlook_auth" })]);
    await authorize();
    expect(await sourceState()).toEqual([{ degraded: 0, failures: 0, last_error_code: null }]);
    expect(await registry.activeAlerts(10)).toEqual([]);
    expect((await registry.alerts(10)).filter(a => a.scope === "outlook_auth")).toHaveLength(1);
  });

  describe("EventsDO Gmail polling", () => {
    it("starts from the current historyId without replaying the mailbox, and renews the watch when a topic is set", async () => {
      const google = fakeGoogle();
      google.addMail("old-1");
      await runInDurableObject(events(), async (_instance, state) => {
        await new EventsDO(state, { ...env, GMAIL_PUBSUB_TOPIC: "projects/proj-test/topics/gmail-push" }).poll("gmail");
      });
      expect(await sql("SELECT cursor FROM event_source WHERE id='gmail'")).toEqual([{ cursor: "101" }]);
      expect(await sql("SELECT key FROM event_held")).toEqual([]);
      expect(google.state.requests.some(line => line.includes("/history?"))).toBe(false);
      expect(google.state.watches).toBe(1);
      expect((await sql<{ expiration: number }>("SELECT expiration FROM gmail_watch"))[0]?.expiration).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    });
  
    it("resets the cursor on 404, consumes history records whole across pages, and skips vanished messages", async () => {
      const google = fakeGoogle();
      await events().poll("gmail");
      await settings({ mergeWindowS: 600, budgetPerHour: 100 });
      for (let i = 0; i < 49; i++) google.addMail(`m${i}`);
      const split = google.state.historyId;
      google.addMail("x1", {}, false); google.addMail("x2", {}, false); google.addMail("x3", {}, false);
      google.state.history.push({ id: google.state.historyId, messages: ["x1", "x2", "x3"] });
      google.addMail("gone"); google.state.missing.add("gone");
      await events().notify("gmail");
      // 第二页从被拆开前的最后一条整记录继续，三封邮件的那条记录完整留到下一次。
      const starts = google.state.requests.filter(line => line.includes("/history?")).map(line => new URL(line.slice(4)).searchParams.get("startHistoryId"));
      expect(starts).toEqual(["100", String(split)]);
      expect(await sql<Held>("SELECT key FROM event_held")).toHaveLength(52);
      expect(await sql("SELECT cursor FROM event_source WHERE id='gmail'")).toEqual([{ cursor: String(google.state.historyId) }]);
  
      google.state.historyStatus = 404;
      google.addMail("lost");
      await events().notify("gmail");
      expect(await sql("SELECT cursor FROM event_source WHERE id='gmail'")).toEqual([{ cursor: String(google.state.historyId) }]);
      expect(await sql("SELECT key FROM event_held")).toHaveLength(52);
    });
  
    it("keeps at most 200 held events, dropping the oldest and alerting", async () => {
      const google = fakeGoogle();
      const { frames } = await connect(sockets);
      await events().poll("gmail");
      await settings({ mergeWindowS: 600 });
      for (let i = 0; i < 205; i++) google.addMail(`bulk${i}`);
      await events().notify("gmail");
      const held = await sql<{ event_json: string }>("SELECT event_json FROM event_held ORDER BY received_at, rowid");
      expect(held).toHaveLength(200);
      expect(JSON.parse(held[0]!.event_json).externalId).toBe("bulk5");
      expect((await action(frames, 0, "send_private_msg")).params.message?.[0]?.data.text).toContain("丢弃最旧的 5 件");
    });
  
    it("marks the source degraded after three failed polls and alerts the owner once", async () => {
      const google = fakeGoogle();
      const { frames, socket } = await connect(sockets);
      await events().poll("gmail");
      google.state.failGmail = true;
      for (let i = 0; i < 4; i++) await events().notify("gmail");
      expect(await sql("SELECT failures, degraded, last_error_code FROM event_source WHERE id='gmail'")).toEqual([{ failures: 4, degraded: 1, last_error_code: "upstream" }]);
      const alert = await action(frames, 0, "send_private_msg");
      expect(alert.params.user_id).toBe("10000001");
      expect(alert.params.message?.[0]?.data.text).toContain("连续 3 次拉取失败");
      socket.send(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 1 }, echo: alert.echo }));
      expect(frames.filter(frame => JSON.stringify(frame).includes("send_private_msg"))).toHaveLength(1);
      expect(JSON.stringify(await events().health())).toContain('"degraded":true');
    });
  });
  
  describe("EventsDO delivery pipeline", () => {
    it("merges events within the window into one owner input delivered by the alarm, and deduplicates repeats", async () => {
      const google = fakeGoogle();
      await events().poll("gmail");
      google.addMail("a"); google.addMail("promo", { labels: ["INBOX", "CATEGORY_PROMOTIONS"] }); google.addMail("b");
      await events().notify("gmail");
      expect(await sql<Held>("SELECT reason FROM event_held")).toEqual([{ reason: "merge" }, { reason: "merge" }]);
      expect(await inbound()).toEqual([]);
      const alarm = await runInDurableObject(events(), (_instance, state) => state.storage.getAlarm());
      expect(alarm).toBeGreaterThan(Date.now() + 50_000);
  
      await sql("UPDATE event_held SET received_at = received_at - 61000");
      expect(await runDurableObjectAlarm(events())).toBe(true);
      const runs = await sql<Run>("SELECT * FROM event_run");
      expect(runs).toHaveLength(1);
      expect(JSON.parse(runs[0]!.keys_json)).toHaveLength(2);
      const [row] = await inbound();
      expect(row).toMatchObject({ kind: "event", message_id: runs[0]!.input_key });
      expect(row?.text).toContain("[外部事件] gmail · 新邮件 2 件");
      expect(row?.text).toContain("ref=a · Alice <alice@example.test> · 主题：主题 a");
      expect(row?.text).not.toContain("promo");
      expect(await sql("SELECT key FROM event_held")).toEqual([]);
      await vi.waitFor(async () => expect((await sql<Run>("SELECT status FROM event_run"))[0]?.status).toBe("silent"), { timeout: 10_000 });
  
      google.state.history.push({ id: ++google.state.historyId, messages: ["a"] });
      await events().notify("gmail");
      expect(await sql("SELECT key FROM event_held")).toEqual([]);
      expect(await sql("SELECT 1 FROM event_run")).toHaveLength(1);
    });
  
    it("holds events during quiet hours and delivers them on the alarm after the window ends", async () => {
      const google = fakeGoogle();
      await events().poll("gmail");
      await settings({ quietHours: { start: beijing(-60), end: beijing(60) } });
      google.addMail("night");
      await events().notify("gmail");
      expect(await sql<Held>("SELECT reason FROM event_held")).toEqual([{ reason: "quiet" }]);
      const alarm = await runInDurableObject(events(), (_instance, state) => state.storage.getAlarm());
      expect(alarm).toBeGreaterThan(Date.now() + 58 * 60_000);
      expect(alarm).toBeLessThanOrEqual(Date.now() + 60 * 60_000);
  
      await sql("UPDATE event_source SET settings_json = ? WHERE id='gmail'", JSON.stringify({ ...DEFAULT_SETTINGS, quietHours: { start: beijing(-120), end: beijing(-60) } }));
      await sql("UPDATE event_held SET received_at = received_at - 61000");
      await runDurableObjectAlarm(events());
      expect(await sql("SELECT key FROM event_held")).toEqual([]);
      expect((await inbound())[0]?.text).toContain("主题：主题 night");
      // 投递返回时 Thread 仍在后台结算，等它完成后才能重置存储，避免串入下一用例。
      await vi.waitFor(async () => expect(await sql("SELECT 1 FROM event_run WHERE status = 'queued'")).toEqual([]), { timeout: 10_000 });
    });
  
    it("folds events over the hourly budget into the next input as an unexpanded count", async () => {
      const google = fakeGoogle();
      await events().poll("gmail");
      await settings({ mergeWindowS: 0, budgetPerHour: 1 });
      google.addMail("first");
      await events().notify("gmail");
      google.addMail("over-1"); google.addMail("over-2");
      await events().notify("gmail");
      expect(await sql<Held>("SELECT reason FROM event_held")).toEqual([{ reason: "budget" }, { reason: "budget" }]);
      expect(await inbound()).toHaveLength(1);
  
      await sql("UPDATE event_run SET delivered_at = delivered_at - 3600001");
      google.addMail("next");
      await events().notify("gmail");
      const rows = await inbound();
      expect(rows).toHaveLength(2);
      expect(rows[1]?.text).toContain("新邮件 1 件");
      expect(rows[1]?.text).toContain("主题：主题 next");
      expect(rows[1]?.text).not.toContain("over-1");
      expect(rows[1]?.text).toContain("[另有 2 件未展开]");
      const runs = await sql<Run>("SELECT keys_json FROM event_run ORDER BY rowid");
      expect(JSON.parse(runs[1]!.keys_json)).toHaveLength(3);
      // 投递返回时 Thread 仍在后台结算，等它完成后才能重置存储，避免串入下一用例。
      await vi.waitFor(async () => expect(await sql("SELECT 1 FROM event_run WHERE status = 'queued'")).toEqual([]), { timeout: 10_000 });
    });
  
    it("pauses the source after three failed event turns and alerts once", async () => {
      await sql("INSERT INTO event_run (input_key, source, keys_json, delivered_at, status) VALUES ('k1','gmail','[]',1,'queued'),('k2','gmail','[]',2,'queued'),('k3','gmail','[]',3,'queued')");
      await events().finishRun("k1", "failed");
      await events().finishRun("k2", "failed");
      expect(await sql("SELECT paused FROM event_source WHERE id='gmail'")).toEqual([{ paused: 0 }]);
      await events().finishRun("k3", "failed");
      expect(await sql("SELECT paused, pause_reason FROM event_source WHERE id='gmail'")).toEqual([{ paused: 1, pause_reason: "turn_failures" }]);
      expect(await sql("SELECT status FROM event_run ORDER BY rowid")).toEqual([{ status: "failed" }, { status: "failed" }, { status: "failed" }]);
  
      expect(await events().setPaused("gmail", false)).toBe(true);
      await sql("INSERT INTO event_run (input_key, source, keys_json, delivered_at, status) VALUES ('k4','gmail','[]',4,'queued')");
      await events().finishRun("k4", "failed");
      expect(await sql("SELECT paused FROM event_source WHERE id='gmail'")).toEqual([{ paused: 0 }]);
    });
  });
});

describe("events push cron and admin endpoints", () => {
  afterEach(async () => { await reset(); vi.restoreAllMocks(); });
  // 测试内生成的 RSA 密钥对冒充 Google 的签名密钥，不访问真实 JWKS。
  const ACCOUNT = "gmail-push@proj-test.iam.gserviceaccount.com", audience = `${env.PUBLIC_ORIGIN}/gmail/pubsub`;
  let signing: CryptoKeyPair, impostor: CryptoKeyPair, jwks: unknown;
  const algorithm = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  beforeAll(async () => {
    signing = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]) as CryptoKeyPair;
    impostor = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]) as CryptoKeyPair;
    jwks = { keys: [{ ...await crypto.subtle.exportKey("jwk", signing.publicKey), kid: "push-kid", alg: "RS256", use: "sig" }] };
  });
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  async function token(claims: Record<string, unknown> = {}, key = signing.privateKey) {
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: "RS256", kid: "push-kid", typ: "JWT" })}.${b64({ iss: "https://accounts.google.com", aud: audience, email: ACCOUNT, email_verified: true, iat: now, exp: now + 3600, ...claims })}`;
    return `${unsigned}.${Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned))).toString("base64url")}`;
  }
  function push(bearer: string, body: unknown = { message: { data: Buffer.from(JSON.stringify({ emailAddress: "owner@example.test", historyId: 4242 })).toString("base64"), messageId: "m-1" }, subscription: "projects/proj-test/subscriptions/gmail" }) {
    return new Request(audience, { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }
  async function call(request: Request, overrides: Record<string, string> = { GMAIL_PUBSUB_SERVICE_ACCOUNT: ACCOUNT }) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, { ...env, ...overrides }, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  
  describe("Pub/Sub push endpoint", () => {
    it("rejects wrong audience, email, issuer, expiry, signature, and a disabled endpoint with 403", async () => {
      const google = fakeGoogle(); google.state.jwks = jwks;
      const now = Math.floor(Date.now() / 1000);
      for (const bearer of [
        await token({ aud: "https://agent.spcdts.dev/other" }), await token({ email: "someone@example.test" }),
        await token({ iss: "https://evil.example.test" }), await token({ exp: now - 1 }), await token({ email_verified: false }),
        await token({}, impostor.privateKey), "not-a-jwt",
      ]) expect((await call(push(bearer))).status).toBe(403);
      expect((await call(push(await token()), { GMAIL_PUBSUB_SERVICE_ACCOUNT: "" })).status).toBe(403);
      expect(google.state.requests.some(line => line.includes("gmail.googleapis.com"))).toBe(false);
    });
  
    it("acknowledges a valid push with 204 and polls Gmail in the background", async () => {
      const google = fakeGoogle(); google.state.jwks = jwks;
      const response = await call(push(await token()));
      expect(response.status).toBe(204);
      expect(google.state.requests.some(line => line.endsWith("/gmail/v1/users/me/profile"))).toBe(true);
      expect(await sql("SELECT cursor FROM event_source WHERE id='gmail'")).toEqual([{ cursor: "100" }]);
      expect((await call(push(await token(), { message: { data: "bm90IGpzb24=", messageId: "m-2" }, subscription: "s" }))).status).toBe(400);
      expect((await call(push(await token(), { padding: "x".repeat(70_000) }))).status).toBe(400);
    });
  });
  
  describe("cron dispatch", () => {
    it("polls Gmail on the five-minute cron, honours intervalS, and ignores unknown crons", async () => {
      const google = fakeGoogle();
      const tick = async (cron: string) => {
        const ctx = createExecutionContext();
        await worker.scheduled(createScheduledController({ cron, scheduledTime: Date.now() }), env, ctx);
        await waitOnExecutionContext(ctx);
      };
      await tick("0 3 * * *");
      expect(google.state.requests).toEqual([]);
      await tick("*/5 * * * *");
      expect(await sql("SELECT cursor FROM event_source WHERE id='gmail'")).toEqual([{ cursor: "100" }]);
      const before = google.state.requests.length;
      await tick("*/5 * * * *");
      expect(google.state.requests).toHaveLength(before);
    });
  });
  
  describe("event admin endpoints", () => {
    const admin = (path: string, init: RequestInit = {}, bearer = "synthetic-admin") =>
      worker.fetch(new Request(`${env.PUBLIC_ORIGIN}${path}`, { ...init, headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" } }), { ...env, ADMIN_TOKEN: "synthetic-admin" });
  
    it("connects one owner mailbox, syncs only new mail and avoids replaying ambiguous sends and replies", async () => {
      const origin = "https://graph.microsoft.com/v1.0/me", delta = origin + "/mailFolders/inbox/messages/delta";
      const id = "Ab+/==", received = new Date(Date.now() + 1000).toISOString();
      const message = { id, subject: "会议", from: { emailAddress: { address: "alice@example.test" } }, receivedDateTime: received };
      const post = (path: string, value?: unknown, bearer?: string) => admin("/admin/outlook/" + path, { method: "POST", body: JSON.stringify(value) }, bearer);
      let account = "owner-id", writes = 0, expired = false, refreshes = 0;
      let writeStatus = 202, rejectPostOnce = true;
      const warn = vi.spyOn(console, "warn");
      const posted: {url: string; body: unknown}[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init), url = new URL(request.url);
        if (url.origin === "https://login.microsoftonline.com") {
          const form = await request.formData();
          if (form.get("grant_type") === "refresh_token") { refreshes++; expect(form.get("refresh_token")).toBe("synthetic-refresh"); }
          else expect(form.get("code_verifier")).toHaveLength(43);
          return Response.json({ access_token: "synthetic-access-" + refreshes, refresh_token: "synthetic-refresh", token_type: "Bearer",
            scope: "User.Read https://graph.microsoft.com/Mail.Read HTTPS://GRAPH.MICROSOFT.COM/Mail.Send", expires_in: 3600 });
        }
        expect(url.origin).toBe("https://graph.microsoft.com");
        expect(request.headers.get("Authorization")).toBe("Bearer synthetic-access-" + refreshes);
        if (url.pathname === "/v1.0/me") return Response.json({ id: account, mail: "owner@example.test" });
        expect(request.headers.get("Prefer")).toContain('IdType="ImmutableId"');
        if (request.method === "POST") {
          if (rejectPostOnce) { rejectPostOnce = false; return new Response(null, {status:401}); }
          writes++; posted.push({ url: url.href, body: await request.json() });
          return new Response(null, {status: writeStatus});
        }
        if (url.pathname.endsWith("/delta")) {
          if (url.searchParams.has("next")) return Response.json({ value: [{id:"system",receivedDateTime:"invalid"}, {id:"no-time"}, {id:"draft",isDraft:true}, {...message,from:{}}], "@odata.deltaLink": delta + "?sync=1" });
          if (url.searchParams.has("sync")) {
            if (expired) { expired = false; return Response.json({ error: { code: "syncStateNotFound" } }, {status:404}); }
            return Response.json({ value: [message, {id, "@removed": {reason: "deleted"}}], "@odata.deltaLink": delta + "?sync=2" });
          }
          expect(request.headers.get("Prefer")).toContain("odata.maxpagesize=200");
          return Response.json({ value: [{ ...message, id: "old", receivedDateTime: "2020-01-01T00:00:00Z" }], "@odata.nextLink": delta + "?next=1" });
        }
        expect(url.pathname).toBe("/v1.0/me/messages/" + encodeURIComponent(id));
        return Response.json({ ...message, body: { content: "原件正文" } });
      });
      const connectMailbox = async () => {
        const link = await (await post("start")).json() as {url:string};
        const url = new URL(link.url);
        expect(url.searchParams.get("scope")).toContain("Mail.Send");
        expect(url.searchParams.get("redirect_uri")).toBe(env.PUBLIC_ORIGIN + "/admin/");
        return {state: url.searchParams.get("state"), code: "synthetic-code"};
      };
      expect((await post("start", undefined, "wrong")).status).toBe(401);
      const callback = await connectMailbox();
      expect(await (await post("complete", callback)).json()).toEqual({ address: "owner@example.test" });
      expect((await post("complete", callback)).status).toBe(400);
      account = "different-account";
      expect(await (await post("complete", await connectMailbox())).json()).toEqual({error: "outlook_account"});
      const e = env.EVENTS.getByName("main");
      await e.putSettings("outlook", { ...DEFAULT_SETTINGS, mergeWindowS: 600 });
      await e.poll("outlook", true);
      expired = true;
      await e.poll("outlook", true);
      await e.poll("outlook", true);
      expect((await sql<{event_json:string}>("SELECT event_json FROM event_held")).map(row => JSON.parse(row.event_json))).toEqual([expect.objectContaining({source:"outlook", ref:id, title:"会议"})]);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "outlook_delta_skipped", detail: { count: 2 } }));
      expect(JSON.stringify(await e.adminStatus())).not.toContain("?sync=");
      expect(await e.outlookRead(id)).toContain("原件正文");

      const mail = {to:"bob@example.test",subject:"会议",text:"收到",idempotencyKey:"outlook-send-1"};
      await Promise.allSettled([e.outlookSend(mail), e.outlookSend(mail)]);
      expect(writes).toBe(1); expect(refreshes).toBe(1);
      expect(await e.outlookSend(mail)).toContain("此前已提交");
      expect(posted[0]).toEqual({ url:origin + "/sendMail", body:{message:{subject:mail.subject,body:{contentType:"Text",content:"收到"},toRecipients:[{emailAddress:{address:mail.to}}]}} });
      await expect(async () => await e.outlookSend({...mail, to:"other@example.test"})).rejects.toThrow("outlook_conflict");
      const reply = {replyToId:id,text:"周五可以",idempotencyKey:"outlook-reply-1"};
      writeStatus = 503;
      await expect(async () => await e.outlookSend(reply)).rejects.toThrow("outlook_unknown");
      expect(posted[1]).toEqual({url:origin + "/messages/" + encodeURIComponent(id) + "/reply",body:{comment:reply.text}});
      await expect(async () => await e.outlookSend(reply)).rejects.toThrow("outlook_unknown");
      expect(writes).toBe(2);
      await sql("UPDATE outlook_sends SET accepted_at=1 WHERE accepted=1");
      await e.poll("outlook", true);
      expect(await sql("SELECT key FROM outlook_sends")).toEqual([{key: reply.idempotencyKey}]);
    });

    it("requires the admin token, pauses and resumes, and validates settings strictly", async () => {
      expect((await admin("/admin/event-sources", {}, "wrong")).status).toBe(401);
      const status = await (await admin("/admin/event-sources")).json();
      expect(status).toMatchObject({ sources: [{ id: "gmail", configured: true, paused: false, held: 0, budget: { used: 0, perHour: 10 }, settings: DEFAULT_SETTINGS }, { id: "github", configured: true, paused: false, settings: DEFAULT_GITHUB.settings }, { id: "outlook", configured: false }], runs: [] });
  
      // The shared fixture configures the App transport, not an owner identity or repository grant.
      expect(status).toMatchObject({github:{value:{repositoryIds:[]},connections:{identities:[],installations:[]}}});
  
      expect((await admin("/admin/event-sources/gmail/pause", { method: "POST" })).status).toBe(200);
      expect(await env.EVENTS.getByName("main").health()).toMatchObject({ sources: [{ id: "gmail", paused: true }, { id: "github", paused: false, enabled: true }, { id: "outlook", enabled: false }], held: 0 });
      expect((await admin("/admin/event-sources/gmail/resume", { method: "POST" })).status).toBe(200);
      expect((await admin("/admin/event-sources/calendar/pause", { method: "POST" })).status).toBe(404);
  
      const put = (body: unknown, source = "gmail") => admin(`/admin/event-sources/${source}/settings`, { method: "PUT", body: JSON.stringify(body) });
      expect((await put({ ...DEFAULT_SETTINGS, intervalS: 5 })).status).toBe(400);
      expect((await put({ ...DEFAULT_SETTINGS, filters: { ...DEFAULT_SETTINGS.filters, extra: [] } })).status).toBe(400);
      expect((await put(DEFAULT_SETTINGS, "calendar")).status).toBe(404);
      const quiet = { ...DEFAULT_SETTINGS, quietHours: { start: "23:00", end: "08:00" } };
      expect((await put(quiet)).status).toBe(200);
      expect(await (await admin("/admin/event-sources")).json()).toMatchObject({ sources: [{ id: "gmail", paused: false, settings: quiet }, { id: "github", paused: false, settings: DEFAULT_GITHUB.settings }, { id: "outlook", configured: false }] });
  
      const health = await (await adminHealth()).json();
      expect(health).toMatchObject({ events: { sources: [{ id: "gmail", enabled: true, paused: false, degraded: false, cursor: false, lastPollAt: null }, { id: "github", enabled: true, paused: false, cursor: false }, { id: "outlook", enabled: false }], held: 0 } });
    });
  });
});

describe("events owner turns and gmail tools", () => {
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await reset();
    vi.restoreAllMocks();
  });
  const events = () => env.EVENTS.getByName("main");
  const status = async () => (await sql<{ status: string }>("SELECT status FROM event_run"))[0]?.status;
  const inboundRow = (key: string) => runInDurableObject(env.THREAD.getByName("owner"), (_instance, state) =>
    state.storage.sql.exec<{ status: string; when_busy: string | null }>("SELECT status, when_busy FROM inbound WHERE message_id = ?", key).toArray()[0]);
  async function deliverMail(google: ReturnType<typeof fakeGoogle>, id: string) {
    await events().poll("gmail");
    await events().putSettings("gmail", { ...DEFAULT_SETTINGS, mergeWindowS: 0 });
    google.addMail(id, { subject: "Q4 预算确认", body: "请在周五前确认预算。" });
    await events().notify("gmail");
  }
  const EVENT_TOOLS = ["send_message", "qq_context", "mem_search", "gmail_search", "gmail_read", "outlook_read", "mail_list", "mail_read", "web_page", "read_skill"];
  const WRITE_TOOLS = ["mem_remember", "mem_update", "mem_forget", "gmail_send", "outlook_send", "outlook_reply", "mail_send"];
  const SANDBOX_TOOLS = ["read", "write", "edit", "bash"];
  
  describe("event turns in the owner thread", () => {
    it("runs a read-only triage turn, keeps tools and system sections static across event and chat turns", async () => {
      const { socket, frames } = await connect(sockets);
      const google = fakeGoogle();
      const seen = scriptedModel([
        { name: "gmail_read", args: { id: "a" } },
        { name: "gmail_send", args: { to: "bob@example.test", subject: "x", text: "y", idempotencyKey: "event-attempt-1" } },
        { name: "mem_remember", args: { kind: "fact", text: "不该写入的记忆" } },
        { name: "subagent", args: { action: "spawn", task: "不该派出的子任务", summary: "test" } },
        { name: "send_message", args: { text: "有一封预算确认邮件需要你周五前处理。" } },
        { name: "", args: {} },
        { name: "mem_search", args: {} },
      ]);
      await deliverMail(google, "a");
      reply(socket, (await action(frames, 0, "send_private_msg")).echo);
      await vi.waitFor(async () => expect(await status()).toBe("sent"), { timeout: 10_000 });
  
      const first = seen.requests[0]!;
      expect(first.user).toContain("[外部事件] gmail · 新邮件 1 件");
      expect(first.tools).toEqual(expect.arrayContaining([...EVENT_TOOLS, ...WRITE_TOOLS, "codemode", "generate_image"]));
      for (const name of SANDBOX_TOOLS) expect(first.tools).not.toContain(name);
      expect(seen.outputs[0]).toContain("请在周五前确认预算。");
      expect(seen.outputs[0]).toContain("report.pdf | 2048 bytes");
      expect(google.state.sends).toBe(0);
      expect(seen.outputs[1]).toContain("event_turn_readonly");
      expect(seen.outputs[1]).not.toContain("已发送");
      expect(seen.outputs[2]).toContain("event_turn_readonly");
      expect(seen.outputs[3]).toContain("event_turn_readonly");
  
      expect(await env.THREAD.getByName("owner").submit(input(2, "好的，记一下", 10000001))).toEqual({ status: "done" });
      const chat = seen.requests.find(request => request.user.includes("好的，记一下"));
      expect(chat?.tools).toEqual(first.tools);
      expect(chat?.sections).toEqual(first.sections);
      expect(Object.keys(first.sections)).toEqual(expect.arrayContaining(["delegation", "sandbox"]));
      const { messages, memories, systemEntries } = await runInDurableObject(env.THREAD.getByName("owner"), (_instance, state) => ({
        messages: state.storage.sql.exec<{ text: string }>("SELECT text FROM messages").toArray().map(row => row.text).join("\n"),
        memories: state.storage.sql.exec<{ text: string }>("SELECT text FROM memories").toArray().map(row => row.text),
        systemEntries: state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.system'").one().count,
      }));
      expect(messages).not.toContain("Q4 预算确认");
      expect(memories).not.toContain("不该写入的记忆");
      expect(systemEntries).toBe(1);
      const store = env.REQUESTS.getByName("main");
      const page = await store.list({ since: 0, until: Date.now() + 1000, limit: 20 });
      const eventReq = page.requests.find(row => row.actor === "thread" && row.binding?.inputId.startsWith("evt_"));
      const detail = eventReq ? await store.detail(eventReq.id) : undefined;
      expect(detail?.tools.some(tool => tool.status === "running")).toBe(false);
    });
  
    it("queues an event behind the running owner turn instead of steering into it", async () => {
      const { socket, frames } = await connect(sockets);
      const google = fakeGoogle();
      const seen = scriptedModel([{ name: "send_message", args: { text: "处理中" } }, { name: "", args: {} }]);
      const turn = env.THREAD.getByName("owner").submit(input(3, "帮我看看", 10000001));
      const held = await action(frames, 0, "send_private_msg");
      await deliverMail(google, "late");
      const [run] = await sql<{ input_key: string }>("SELECT input_key FROM event_run");
      expect(await inboundRow(run!.input_key)).toEqual({ status: "queued", when_busy: null });
  
      reply(socket, held.echo);
      expect(await turn).toEqual({ status: "done" });
      await vi.waitFor(async () => expect(await status()).toBe("silent"), { timeout: 10_000 });
      expect(await inboundRow(run!.input_key)).toEqual({ status: "done", when_busy: "followUp" });
      const event = seen.requests.find(request => request.user.includes("[外部事件]"));
      expect(event?.user).toContain("本回合是外部事件分诊回合");
      expect(event?.tools).toEqual(seen.requests[0]?.tools);
      expect(event?.sections).toEqual(seen.requests[0]?.sections);
      const systemEntries = await runInDurableObject(env.THREAD.getByName("owner"), (_instance, state) =>
        state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.system'").one().count);
      expect(systemEntries).toBe(1);
    });

    it("clears legacy persisted AgentDoc.modelTools on runtime open while blocking disallowed event tools", async () => {
      const google = fakeGoogle();
      const seen = scriptedModel([
        { name: "", args: {} },
        { name: "mem_remember", args: { kind: "fact", text: "legacy_should_block" } },
        { name: "", args: {} },
      ]);
      expect(await env.THREAD.getByName("owner").submit(input(4, "先初始化会话", 10000001))).toEqual({ status: "done" });
      await runInDurableObject(env.THREAD.getByName("owner"), async instance => {
        const host = instance as unknown as { open(): Promise<{ root: { configure(p: unknown, c: unknown): Promise<void> }; registry: { snapshot(): { tools(): { tool: { name: string } }[] } }; harness: { close(c: unknown): Promise<void> } }> };
        const rt = await host.open();
        const sendOnly = rt.registry.snapshot().tools().map(entry => entry.tool).filter(tool => tool.name === "send_message");
        await rt.root.configure({ modelTools: sendOnly }, BACKGROUND_CONTEXT);
        await rt.harness.close(BACKGROUND_CONTEXT);
      });
      await deliverMail(google, "legacy-heal");
      await vi.waitFor(async () => expect(await status()).toBe("silent"), { timeout: 10_000 });
      const event = seen.requests.find(request => request.user.includes("[外部事件]"));
      expect(event?.tools).toEqual(seen.requests[0]?.tools);
      expect(seen.outputs[0]).toContain("event_turn_readonly");
    });
  });
  
  describe("Joule 自有邮箱", () => {
    const address = "joule@mail.example.test", sender = "alice@example.test";
    const admin = (path: string, body?: unknown, token = "synthetic-admin") => worker.fetch(new Request("https://test.invalid/admin/" + path, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    }), { ...env, ADMIN_TOKEN: "synthetic-admin" });

    it("管理台按地址建路由，重复投递只归档一次，正文、附件和原件均可取回", async () => {
      let rule: unknown;
      let creates = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const req = new Request(input, init);
        expect(req.headers.get("Authorization")).toBe("Bearer synthetic-test-token");
        expect(new URL(req.url).pathname).toBe("/client/v4/zones/" + "a".repeat(32) + "/email/routing/rules");
        if (req.method === "POST") {
          creates++;
          rule = await req.json();
          expect(rule).toMatchObject({ enabled: true, matchers: [{ type: "literal", field: "to", value: address }], actions: [{ type: "worker", value: ["joule"] }] });
          return Response.json({ success: true, result: rule });
        }
        return Response.json({ success: true, result: rule ? [rule] : [] });
      });
      expect((await admin("mailboxes", {local: "joule"}, "bad")).status).toBe(401);
      expect(await (await admin("mailboxes", {local: "joule"})).json()).toEqual({address});
      expect((await admin("mailboxes", {local: "joule"})).status).toBe(200);
      expect(creates).toBe(1);
      await expect(ensureRoute({...env, MAIL_DOMAIN: "abcdefghijklmnopqrstuv.example.test"}, "a".repeat(64))).rejects.toThrow("mail_address_too_long");
      const raw = ["From: " + sender, "To: " + address, "Message-ID: <thread@example.test>", "Subject: =?utf-8?B?5rWL6K+V?=",
        "Content-Type: multipart/mixed; boundary=x", "", "--x", "Content-Type: text/plain; charset=utf-8", "", "你好 Joule",
        "--x", "Content-Type: text/plain", 'Content-Disposition: attachment; filename="test.txt"', "", "attachment", "--x--", ""].join("\r\n");
      const reject = vi.fn();
      const incoming = (to: string) => ({ from: sender, to, raw: new Response(raw).body!, rawSize: Buffer.byteLength(raw),
        headers: new Headers({"Message-ID": "<thread@example.test>", "Reply-To": "Alice <reply@example.test>", Subject: "=?utf-8?B?5rWL6K+V?="}), setReject: reject } as unknown as ForwardableEmailMessage);
      await worker.email(incoming("other@mail.example.test"), env);
      expect(reject).toHaveBeenCalledWith("Unknown mailbox");
      await worker.email(incoming(address), env);
      await worker.email(incoming(address), env);
      const {messages} = await events().mailList(address);
      expect(messages).toHaveLength(1);
      const id = messages[0].id;
      expect(await (await admin("mail/messages/" + id)).json()).toMatchObject({message: {subject: "测试", sender, replyTo: "reply@example.test", mailbox: address}, text: expect.stringContaining("你好 Joule"), attachments: ["test.txt"]});
      expect((await admin("mail/messages/" + id + "/raw", undefined, "bad")).status).toBe(401);
      expect(new TextDecoder().decode(await (await admin("mail/messages/" + id + "/raw")).arrayBuffer())).toBe(raw);
      expect(await sql("SELECT source FROM event_held WHERE source='mailbox'")).toHaveLength(1);
      const seen = scriptedModel([{name:"mail_read",args:{id}}]);
      await env.THREAD.getByName("owner").submit(input(41, "读一下刚收到的邮件", 10000001));
      expect(seen.outputs[0]).toContain("你好 Joule");
      const send = vi.fn().mockResolvedValue({messageId: "accepted"});
      await runInDurableObject(events(), async (_instance, storage) => {
        const service = new EventsDO(storage, {...env, MAILER: {send}});
        const draft = {from: address, to: "REPLY@EXAMPLE.TEST", subject: "Re: 测试", text: "收到", replyToId: id, idempotencyKey: "reply-001"};
        await expect(service.sendMail({...draft, to: sender})).rejects.toThrow("mail_invalid_reply");
        const sent = await service.sendMail(draft);
        const rawReply = await (await env.ASSETS.get(rawKey(sent.id)))!.text();
        expect(rawReply).toContain("In-Reply-To: <thread@example.test>");
        expect(rawReply).toContain("To: reply@example.test");
      });
      const large = new Uint8Array(4 * 1024 * 1024 + 1);
      const big = { ...incoming(address), raw: new Response(large).body!, rawSize: large.length, headers: new Headers() };
      await worker.email(big, env);
      const latest = (await events().mailList(address)).messages[0];
      expect((await env.ASSETS.head(rawKey(latest.id)))?.size).toBe(large.length);
      expect(await (await admin("mail/messages/" + latest.id)).json()).toMatchObject({text: expect.stringContaining("下载完整邮件")});
      // R2 已接受原件但 SQLite 尚未记账时，大件重投可仅凭首次归档补回索引。
      await runInDurableObject(events(), (_instance, state) => { state.storage.sql.exec("DELETE FROM mail_message WHERE id=?", id); });
      const replay = { ...incoming(address), rawSize: large.length, get raw(): ReadableStream<Uint8Array> { throw new Error("unexpected_body_read"); } };
      replay.headers.set("Subject", "changed on retry");
      await worker.email(replay, env);
      expect(await events().mailMessage(id)).toMatchObject({subject: "测试", sender});
      await env.ASSETS.delete(rawKey(id));
      for (const suffix of ["", "/raw"]) {
        const response = await admin("mail/messages/" + id + suffix);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({error: "mail_archive_unavailable"});
      }
      seen.steps.push({name:"mail_read", args:{id}}, {name:"mail_send", args:{
        from: address, to: sender, subject: "回复", text: "收到", replyToId: id, idempotencyKey: "wrong-recipient",
      }});
      await env.THREAD.getByName("owner").submit(input(42, "再读一次", 10000001));
      expect(seen.outputs[1]).toContain("邮件归档暂时不可用");
      expect(seen.outputs[2]).toContain("回复地址与原件不符");
      rule = { enabled: true, matchers: [{ type: "literal", field: "to", value: address }], actions: [{ type: "forward", value: [sender] }] };
      expect((await admin("mailboxes", {local: "joule"})).status).toBe(409);
      expect(creates).toBe(1);
    });

    it("并发发信只投递一次，网络结果未知时重试复用归档", async () => {
      const send = vi.fn().mockResolvedValue({messageId: "synthetic"});
      const draft = {from: address, to: sender, subject: "进度", text: "已完成", idempotencyKey: "same-draft"};
      await runInDurableObject(events(), async (_instance, state) => {
        const box = new EventsDO(state, {...env, MAILER: {send}});
        state.storage.sql.exec("INSERT INTO mail_address VALUES(?)", address);
        const started = Promise.withResolvers<void>(), release = Promise.withResolvers<{messageId: string}>();
        send.mockImplementationOnce(() => { started.resolve(); return release.promise; });
        const firstCall = box.sendMail(draft), secondCall = box.sendMail(draft);
        await started.promise;
        const laterCall = box.sendMail(draft);
        await expect(box.sendMail({...draft, text:"other"})).rejects.toThrow("mail_key_conflict");
        release.resolve({messageId: "synthetic"});
        const [first, second, later] = await Promise.all([firstCall, secondCall, laterCall]);
        expect(first.status).toBe("sent");
        expect(second).toEqual(first);
        expect(later).toEqual(first);
        expect(box.mailMessage(first.id)?.status).toBe("sent");
        expect(await (await env.ASSETS.get(rawKey(first.id)))?.text()).toContain("From: " + address);
        expect(send).toHaveBeenCalledTimes(1);
        await expect(box.sendMail({...draft, text:"other"})).rejects.toThrow("mail_key_conflict");
        send.mockRejectedValueOnce(new Error("connection lost"));
        const uncertain = {...draft, idempotencyKey: "uncertain-key"};
        expect((await box.sendMail(uncertain)).status).toBe("unknown");
        expect((await new EventsDO(state, {...env, MAILER:{send}}).sendMail(uncertain)).status).toBe("unknown");
        expect(send).toHaveBeenCalledTimes(2);
        await expect(box.sendMail({...draft, from:sender})).rejects.toThrow("mail_invalid");
      });
    });
  });

  describe("Gmail tools", () => {
    it("searches, then sends once per idempotencyKey in an owner message turn", async () => {
      const google = fakeGoogle();
      google.addMail("budget-1", { subject: "预算\n确认", snippet: "请确认" });
      const draft = { to: "Bob <bob@example.test>", subject: "回复：预算", text: "已确认。", inReplyTo: "budget-1", idempotencyKey: "reply-budget-0001" };
      const seen = scriptedModel([{ name: "gmail_search", args: { q: "预算", maxResults: 5 } }, { name: "gmail_send", args: draft }, { name: "gmail_send", args: draft }]);
      expect(await env.THREAD.getByName("owner").submit(input(4, "回他已确认", 10000001))).toEqual({ status: "done" });
      expect(seen.outputs[0]).toBe("budget-1 | Tue, 27 Oct 2026 08:18:00 +0000 | Alice <alice@example.test> | 预算 确认\n  请确认");
      expect(google.state.sends).toBe(1);
      expect(seen.outputs[1]).toContain("已发送 messageId=sent-1");
      expect(seen.outputs[2]).toContain("未再次发送");
      expect(await sql("SELECT key, message_id FROM gmail_send_receipts")).toEqual([{ key: draft.idempotencyKey, message_id: "sent-1" }]);
    });
  
    it.each([
      { ns: "group:200000001", value: input(5, "查邮件", 10000003, 200000001, true) },
      { ns: "private:10000003", value: input(6, "查邮件", 10000003) },
    ])("does not offer Gmail tools in $ns", async ({ ns, value }) => {
      fakeGoogle();
      const seen = scriptedModel([]);
      await runInDurableObject(env.THREAD.getByName(ns), async (_instance, state) => {
        expect(await threadWithBindings(_instance, state, { ...env, MEMORY_EXTRACT_NAMESPACES: "" }).submit(value)).toEqual({ status: "done" });
      });
      expect(seen.requests[0]?.tools.some(name => /^(gmail|outlook)_/.test(name))).toBe(false);
    });
  });
});

describe("events mcp allow", () => {
  afterEach(async () => { await reset(); vi.restoreAllMocks(); });
  const text = (result: { output?: readonly unknown[] }) => JSON.stringify(result.output);
  
  describe("MCP eventAllow", () => {
    it("must be a subset of allow and defaults to empty; Notion opens search and fetch to event turns", () => {
      const server = config.servers[0]!;
      expect(() => parseMcpConfig({ ...config, servers: [{ ...server, tools: { allow: ["notion-search"], eventAllow: ["notion-create-pages"] } }] })).toThrow("mcp_config_invalid");
      expect(parseMcpConfig({ ...config, servers: [{ ...server, tools: { allow: ["notion-search"] } }] }).servers[0]?.tools.eventAllow).toEqual([]);
      expect(MCP_CONFIG.servers[0]?.tools.eventAllow).toEqual(["notion-search", "notion-fetch"]);
    });
  
    it("lets event turns call only eventAllow tools and never refresh the catalog", async () => {
      const remote = fakeRemote(); await login();
      let kind: "message" | "event" = "event";
      await runInDurableObject(env.THREAD.getByName("owner"), async (_instance, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        await db.exec(MCP_CATALOG_SCHEMA + "CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)");
        const server = { ...MCP_CONFIG.servers[0]!, tools: { allow: ["notion-search", "notion-fetch"], eventAllow: ["notion-search"] } };
        const registry = createRegistry(), mcp = new ThreadMcp(db, env, registry, async () => ({
          kind, scope: "owner", actor: "owner", owner: true, generation: 0, replyChannel: "qq",
        }), { ...MCP_CONFIG, servers: [server] });
        await mcp.refreshAll();
        const tool = (prefix: string) => registry.snapshot().tools().map(entry => entry.tool).find(candidate => candidate.name.startsWith(prefix))!;
        const api = {} as ToolExecutionApi;
        expect(text(await tool("mcp_notion_notion_search").execute({ query: "q" }, api, BACKGROUND_CONTEXT))).toContain("service-result");
        expect(text(await tool("mcp_notion_notion_fetch").execute({}, api, BACKGROUND_CONTEXT))).toContain("denied");
        expect(text(await tool("mcp_refresh_tools").execute({}, api, BACKGROUND_CONTEXT))).toContain("denied");
        kind = "message";
        expect(text(await tool("mcp_notion_notion_fetch").execute({}, api, BACKGROUND_CONTEXT))).toContain("service-result");
        await mcp.close();
      });
      expect(remote.state.calls).toBe(2);
    });
  });
});
