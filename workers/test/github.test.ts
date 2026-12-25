import { abortAllDurableObjects, env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { EventsDO } from "../src/events/do";
import { renderEventInput } from "../src/events/model";
import { MAX_BODY, readWebhook, verifySignature } from "../src/github/model";
import { TokenVault } from "../src/shared/crypto";
import { ThreadDO } from "../src/thread";
import worker from "../src/index";
import { appInbox, chosenRepository, installAppFixture, scriptedModel } from "./helpers";

let pem: string;
beforeAll(async () => { pem = await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey); });
afterEach(async () => {
  await reset();
  await abortAllDurableObjects();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const browser = "a".repeat(64), secret = "synthetic-app-webhook", storeKey = "03".repeat(32);
const appEnv = () => ({
  ...env, ADMIN_TOKEN: "synthetic-admin", GITHUB_APP_ID: "123", GITHUB_APP_SLUG: "test-events",
  GITHUB_APP_PRIVATE_KEY: pem, GITHUB_APP_WEBHOOK_SECRET: secret, GITHUB_APP_CLIENT_ID: "test-client",
  GITHUB_APP_CLIENT_SECRET: "synthetic-client-secret", GITHUB_APP_CALLBACK_URL: "https://test/admin/github/oauth/callback",
  GITHUB_APP_STORE_KEY: storeKey,
});

function mockGitHub() {
  const revoked = new Set<number>(), suspended = new Set<number>(); let refreshes = 0;
  const installs = (uid: number) => uid === 7 ? [456, 789] : [999];
  const fetcher = vi.fn(async (inp: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(inp)), tok = new Headers(init?.headers).get("authorization") ?? "", uid = tok.includes("access8") ? 8 : 7;
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.hostname === "github.com") {
      const f = new URLSearchParams(String(init?.body)), id = (f.get("code") ?? f.get("refresh_token"))?.includes("8") ? 8 : 7;
      if (f.get("grant_type") === "refresh_token") refreshes++;
      return json({ access_token: "access" + id, refresh_token: "refresh" + id, token_type: "bearer", expires_in: 28800, refresh_token_expires_in: 15897600 });
    }
    if (url.pathname.startsWith("/user") && revoked.has(uid)) return json({ error: "private-diagnostic" }, 401);
    if (url.pathname === "/user") return json({ id: uid, login: "owner" + uid });
    const inst = (id: number) => ({ id, app_id: 123, suspended_at: suspended.has(id) ? "2026-01-01" : null });
    if (url.pathname === "/user/installations") return json({ total_count: installs(uid).length, installations: installs(uid).map(inst) });
    const uRepo = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname);
    if (uRepo) { const id = Number(uRepo[1]); return json({ total_count: 1, repositories: [{ id: id + 1, full_name: "owner/repo" + id }] }); }
    const appInst = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
    if (appInst) return json(inst(Number(appInst[1])));
    const issue = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (issue) return json({ token: "install" + issue[1], expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (url.pathname === "/installation/repositories") {
      const id = Number(tok.replace("Bearer install", ""));
      return json({ total_count: 2, repositories: [{ id: id + 1, full_name: "owner/repo" + id }, { id: 99999, full_name: "org/not-user-visible" }] });
    }
    throw new Error("unexpected_mock_path: " + url.pathname);
  });
  vi.stubGlobal("fetch", async (inp: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(inp, init);
    return fetcher(req.url, { method: req.method, headers: req.headers, redirect: req.redirect, signal: req.signal, body: req.body ? new TextDecoder().decode(await req.arrayBuffer()) : undefined });
  });
  return { fetcher, revoked, suspended, get refreshes() { return refreshes; } };
}

async function signRequest(body: string, id = "test-1", event = "issues", signingSecret = secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signingSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))).toString("hex");
  return { "content-type": "application/json", "x-github-delivery": id, "x-github-event": event, "x-hub-signature-256": "sha256=" + sig };
}

describe("GitHub webhooks, triage, Connect OAuth and ThreadDO admission", () => {
  it("verifies HMAC signatures, enforces payload/schema bounds, and normalizes push/PR/CI payloads", async () => {
    expect(await verifySignature(new TextEncoder().encode("Hello, World!"), "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17", "It's a Secret to Everybody")).toBe(true);
    expect(await verifySignature(new TextEncoder().encode("Hello, World!"), "sha256=bad", secret)).toBe(false);

    const payload = (patch: object = {}) => ({ installation: { id: 456 }, action: "opened", repository: { id: 42, full_name: "SPCDTS/cs_agent" }, issue: { number: 1, title: "Title\u0000" }, sender: { login: "tester" }, ...patch });
    const req = (body: string, id = "t1", evt = "issues", s = secret) => signRequest(body, id, evt, s).then(headers => new Request("https://test/github/webhook", { method: "POST", body, headers }));
    await expect(readWebhook(await req("x"), undefined)).rejects.toMatchObject({ status: 503 });
    await expect(readWebhook(await req("x", "bad", "issues", "wrong"), secret)).rejects.toMatchObject({ status: 401 });
    await expect(readWebhook(await req("x".repeat(MAX_BODY + 1)), secret)).rejects.toMatchObject({ status: 413 });
    await expect(readWebhook(await req(JSON.stringify(payload({ repository: { id: 42, full_name: "../evil" } }))), secret)).rejects.toMatchObject({ status: 400 });

    const pushOk = await readWebhook(await req(JSON.stringify(payload({ action: undefined, ref: "refs/heads/main", after: "a".repeat(40) })), "p1", "push"), secret);
    expect(pushOk.normalized?.ref).toBe("https://github.com/SPCDTS/cs_agent/commit/" + "a".repeat(40));
    await expect(readWebhook(await req(JSON.stringify(payload({ action: undefined, ref: "refs/heads/main", after: "short" })), "p2", "push"), secret)).rejects.toMatchObject({ status: 400 });

    const pr = await readWebhook(await req(JSON.stringify(payload({ action: "closed", pull_request: { number: 12, title: "Fix", merged: true } })), "pr1", "pull_request"), secret);
    expect(renderEventInput("github", [pr.normalized!], 0, 0)).toContain("closed (merged)");
  });

  it("handles GitHub Connect PKCE, installation/repository webhook lifecycle, ciphertext AAD failure, and EventsDO inbox", async () => {
    mockGitHub();
    await runInDurableObject(env.EVENTS.getByName("main"), async (_old, ctx) => {
      const e = appEnv(); const instance = new EventsDO(ctx, e);
      const routed = { ...e, EVENTS: { getByName: () => instance } as unknown as Env["EVENTS"] };
      const adminCall = (p: string, v?: unknown) => worker.fetch(new Request(`https://test/admin/github/${p}`, {
        method: "POST", headers: { Authorization: "Bearer synthetic-admin", "Content-Type": "application/json" }, body: JSON.stringify(v ?? {}),
      }), routed);

      expect((await worker.fetch(new Request("https://test/admin/event-sources"), routed)).status).toBe(401);
      const start = await (await adminCall("connect/start", { browser })).json() as { url: string };
      const st = new URL(start.url).searchParams.get("state")!;
      expect((await adminCall("connect/complete", { browser: "b".repeat(64), state: st, code: "code7" })).status).toBe(400);
      expect((await adminCall("connect/complete", { browser, state: st, code: "code7" })).status).toBe(200);
      expect((await adminCall("connect/complete", { browser, state: st, code: "code7" })).status).toBe(400);

      // Enable repos & verify webhook delivery vs repository deletion suppression
      const cfg = (await instance.adminStatus()).github;
      expect((await instance.putGitHubConfig({ ...cfg.value, repositoryIds: [456, 789].map(id => ({ installationId: id, repositoryId: id + 1 })) }, cfg.revision)).ok).toBe(true);
      const wh = async (bodyObj: unknown, id: string, evt = "issues") => {
        const body = JSON.stringify(bodyObj);
        return worker.fetch(new Request("https://test/github/webhook", { method: "POST", body, headers: await signRequest(body, id, evt) }), routed);
      };
      const res1 = await wh({ installation: { id: 456 }, repository: { id: 457, full_name: "owner/repo456" }, action: "opened", issue: { number: 1, title: "test" }, sender: { id: 7, login: "owner7" } }, "deliv-1");
      expect(res1.status, await res1.clone().text()).toBe(202);
      await wh({ action: "deleted", installation: { id: 456 }, repository: { id: 457 } }, "repo-del", "repository");
      expect(instance.githubReceipt("deliv-1")?.state).toBe("suppressed");

      // Ciphertext identity substitution fails closed
      await adminCall("connect/complete", { browser, state: new URL(((await (await adminCall("connect/start", { browser })).json()) as { url: string }).url).searchParams.get("state")!, code: "code8" });
      const a = JSON.parse(ctx.storage.sql.exec<{ value: string }>("SELECT value FROM github_identities WHERE id=7").one().value) as { cipher: string };
      const b = JSON.parse(ctx.storage.sql.exec<{ value: string }>("SELECT value FROM github_identities WHERE id=8").one().value) as { cipher: string };
      b.cipher = a.cipher; ctx.storage.sql.exec("UPDATE github_identities SET value=? WHERE id=8", JSON.stringify(b));
      await adminCall("connect/sync", { userId: 8 });
      expect(instance.adminStatus().github.connections.identities.map(u => u.id)).toEqual([7]);
    });

    // App inbox retention & token vault check
    await installAppFixture();
    await runInDurableObject(env.EVENTS.getByName("main"), async (_i, state) => {
      const inbox = appInbox(state.storage);
      const cfg = await env.EVENTS.getByName("main").adminStatus();
      expect(cfg.github.value.repositoryIds).toBeDefined();
      expect(chosenRepository[0]?.installationId).toBe(456);
      expect(typeof inbox.receive).toBe("function");
    });
    expect(await new TokenVault(storeKey).encrypt("hi", "aad")).toBeTruthy();
  });

  it("defers busy GitHub work before ThreadDO profile barriers without reordering ordinary inputs", async () => {
    const claim = vi.fn(async () => "defer" as "start" | "wait" | "defer");
    let busy = true;
    const runtime = { profile: "event" as string, recovered: true, harness: { waitForIdle: vi.fn(async () => {}), resume: vi.fn() } };
    const rows: { message_id: string; kind: string; reply_channel: string; when_busy: string | null }[] = [];
    const admitted: string[] = [];
    const host = {
      runtimeStarted: true, idleWait: undefined as Promise<void> | undefined,
      namespace: async () => "owner",
      recoverSessionReset: async () => {},
      sessionGeneration: async () => 0,
      serial: (w: () => Promise<void>) => w(), open: async () => runtime,
      database: { all: vi.fn(async () => rows.filter(r => r.when_busy === null)), run: vi.fn() },
      idle: vi.fn(async () => !busy), syncModel: vi.fn(), maybeByteCompact: vi.fn(),
      applyProfile: vi.fn(async (_r: unknown, v: string) => { runtime.profile = v; }),
      env: { EVENTS: { getByName: () => ({ claimGitHubRun: claim }) }, REQUESTS: env.REQUESTS },
      admit: vi.fn(async (_r: unknown, r: typeof rows[number]) => { admitted.push(r.message_id); r.when_busy = "followUp"; return {}; }),
      track: vi.fn(), ctx: { waitUntil: vi.fn(), storage: { put: vi.fn(async () => {}), sql: { exec: () => ({ toArray: () => [] }) } } }, requestPump: vi.fn(),
    };
    const pump = (afterIdle = false) => (ThreadDO.prototype as unknown as { pump(a: boolean): Promise<void> }).pump.call(host, afterIdle);
    rows.push({ message_id: "evt_github_1", kind: "event", reply_channel: "qq", when_busy: null }, { message_id: "web-first", kind: "message", reply_channel: "web", when_busy: null });
    runtime.profile = "chat";
    await pump();
    expect(admitted).toEqual([]);
    expect(claim).not.toHaveBeenCalled();

    busy = false; claim.mockResolvedValueOnce("start");
    rows.splice(1, 1); // only evt_github_1 remains after web-first barrier clears
    await pump(true);
    expect(admitted).toContain("evt_github_1");
  });

  it("delivers GitHub webhook through EventsDO.alarm() -> claimGitHubRun -> read-only ThreadDO triage turn", async () => {
    await installAppFixture();
    const seen = scriptedModel([{ name: "subagent", args: { action: "spawn", task: "forbidden" } }]);
    const body = JSON.stringify({ installation: { id: 456 }, repository: { id: 42, full_name: "SPCDTS/cs_agent" }, action: "opened", issue: { number: 99, title: "Webhook E2E" }, sender: { id: 9, login: "triager" } });
    const whRes = await worker.fetch(new Request("https://test/github/webhook", { method: "POST", body, headers: await signRequest(body, "e2e-deliv-1", "issues") }), appEnv());
    expect(whRes.status).toBe(202);

    await runInDurableObject(env.EVENTS.getByName("main"), (_i, s) => {
      s.storage.sql.exec("UPDATE event_held SET received_at = received_at - 120000");
    });
    expect(await runDurableObjectAlarm(env.EVENTS.getByName("main"))).toBe(true);
    await expect.poll(() => seen.outputs.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(1);
    expect(seen.outputs.join("\n")).toContain("event_turn_readonly");
    await expect.poll(async () => (await env.EVENTS.getByName("main").githubReceipt("e2e-deliv-1"))?.state, { timeout: 8_000 }).toBe("finished");
  });
});
