import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { diagnoseConnect, GitHubAppClient, GitHubAppError, type ConnectStage, type GitHubAppSecrets, type UpstreamReason } from "../src/github/app";
import { DEFAULT_GITHUB, parseGitHubConfig } from "../src/github/model";

let secrets: GitHubAppSecrets, publicKey: CryptoKey;
const sensitive = "synthetic-private-marker", verifier = "v".repeat(43), challenge = "c".repeat(43);
const authSecrets: GitHubAppSecrets = {
  GITHUB_APP_ID: "123", GITHUB_APP_SLUG: "events-test", GITHUB_APP_PRIVATE_KEY: "test-only-placeholder", GITHUB_APP_WEBHOOK_SECRET: "test-only",
  GITHUB_APP_CLIENT_ID: "test-client", GITHUB_APP_CLIENT_SECRET: "test-client-secret", GITHUB_APP_CALLBACK_URL: "https://agent.example.com/admin/github/oauth/callback",
};

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  publicKey = pair.publicKey;
  secrets = { GITHUB_APP_ID: "123", GITHUB_APP_SLUG: "test-events", GITHUB_APP_PRIVATE_KEY: await exportPKCS8(pair.privateKey), GITHUB_APP_WEBHOOK_SECRET: "test-only" };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function mock(responses: unknown[]) {
  const fn = vi.fn(async (_req: Request) => new Response(JSON.stringify(responses.shift()), { headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fn);
  return fn;
}
const token = () => ({ token: "installation-test-token", expires_at: new Date(Date.now() + 3600_000).toISOString() });

describe("GitHub App client", () => {
  it("signs short RS256 JWTs, paginates authorized repos, and enforces installation/capacity/expiry boundaries", async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, full_name: "owner/repo" + i }));
    const fetcher = mock([{ id: 456, app_id: 123, suspended_at: null }, token(), { total_count: 101, repositories: first }, { total_count: 101, repositories: [{ id: 101, full_name: "owner/last" }] }]);
    const client = new GitHubAppClient(secrets);
    expect(await client.repositories(456)).toHaveLength(101);
    const calls = fetcher.mock.calls.map(([r]) => r);
    const verified = await jwtVerify(calls[0]!.headers.get("authorization")!.slice(7), publicKey);
    expect(verified.payload.iss).toBe("123");
    expect(verified.payload.exp! - verified.payload.iat!).toBe(600);
    expect(calls[3]!.url).toBe("https://api.github.com/installation/repositories?per_page=100&page=2");

    for (const bad of [{ id: 999, app_id: 123, suspended_at: null }, { id: 456, app_id: 999, suspended_at: null }, { id: 456, app_id: 123, suspended_at: "2026-01-01" }]) {
      mock([bad]);
      await expect(new GitHubAppClient(secrets).repositories(456)).rejects.toThrow("github_app_unauthorized");
    }
    mock([{ id: 456, app_id: 123, suspended_at: null }, { token: "expired", expires_at: "2000-01-01" }]);
    await expect(new GitHubAppClient(secrets).repositories(456)).rejects.toThrow("github_app_unavailable");
    mock([{ id: 456, app_id: 123, suspended_at: null }, token(), { total_count: 1001, repositories: [] }]);
    await expect(new GitHubAppClient(secrets).repositories(456)).rejects.toThrow("github_app_capacity");
    expect(new URL(new GitHubAppClient(secrets).installationUrl("s")).pathname).toBe("/apps/test-events/installations/new");
    expect(() => new GitHubAppClient({}).installationUrl("s")).toThrow("github_app_unconfigured");
  });

  it("constructs PKCE user auth URLs, exchanges code, and strips tokens/emails", async () => {
    const url = new URL(new GitHubAppClient(authSecrets).authorizationUrl("opaque-state", challenge));
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(() => new GitHubAppClient(authSecrets).authorizationUrl("state", "short")).toThrow("unauthorized");

    const fetcher = mock([
      { access_token: "user-test-token", token_type: "bearer", expires_in: 28800, refresh_token: "unused-test-refresh" },
      { id: 7, login: "owner", email: "private@example.test" },
      { total_count: 101, installations: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, app_id: 999, suspended_at: null })) },
      { total_count: 101, installations: [{ id: 456, app_id: 123, suspended_at: null }] },
      { total_count: 0, repositories: [] },
    ]);
    const client = new GitHubAppClient(authSecrets);
    await expect(client.exchange("test-code", "short")).rejects.toThrow("github_app_unauthorized");
    expect(fetcher).not.toHaveBeenCalled();
    const res = await client.inspect(await client.exchange("test-code", verifier), 456);
    expect(res).toMatchObject({ user: { id: 7, login: "owner" }, repositories: [] });
    expect(fetcher.mock.calls.some(([r]) => r.url.includes("/user/installations?per_page=100&page=2"))).toBe(true);
    for (const secret of ["user-test-token", "unused-test-refresh", "private@example.test"]) expect(JSON.stringify(res)).not.toContain(secret);
    expect(fetcher.mock.calls[0]![0].redirect).toBe("manual");

    // Empty repository scope guard & inconsistent pagination total_count failure
    expect(parseGitHubConfig({ ...DEFAULT_GITHUB, repositoryIds: [] })?.repositoryIds).toEqual([]);
    mock([{ id: 7, login: "owner" }, { total_count: 5, installations: [{ id: 1, app_id: 123, suspended_at: null }] }]);
    await expect(client.discover({ access: "t", refresh: "", expiresAt: Date.now() + 60_000, refreshUntil: 0 })).rejects.toThrow("github_app_unavailable");
  });
});

describe("GitHub connect diagnostics", () => {
  const diagClient = () => new GitHubAppClient({ ...authSecrets, GITHUB_APP_PRIVATE_KEY: sensitive, GITHUB_APP_WEBHOOK_SECRET: sensitive, GITHUB_APP_CLIENT_ID: sensitive, GITHUB_APP_CLIENT_SECRET: sensitive, GITHUB_APP_CALLBACK_URL: "https://test/admin/github/oauth/callback" });
  async function runDiag() {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await diagnoseConnect(crypto.randomUUID(), "complete", async mark => { mark("token_exchange"); return diagClient().exchange(sensitive, verifier); });
      expect(JSON.stringify([result, log.mock.calls])).not.toContain(sensitive);
      return { result, entry: log.mock.calls[0]?.[0] as Record<string, unknown> };
    } finally { log.mockRestore(); }
  }

  it("rejects foreign errors and classifies local GitHubAppError codes without leaking details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await diagnoseConnect(sensitive, "complete", async mark => {
      mark(sensitive as ConnectStage);
      throw { code: "unconfigured", message: sensitive, stack: sensitive };
    });
    expect(res).toMatchObject({ ok: false, status: 500, code: "internal" });
    expect(log.mock.calls[0]?.[0]).toMatchObject({ stage: "internal", status: 500 });
    expect(JSON.stringify([res, log.mock.calls])).not.toContain(sensitive);

    for (const [code, status] of [["unconfigured", 503], ["unauthorized", 400], ["capacity", 429], ["rate_limited", 429], ["unavailable", 502]] as const) {
      const r = await diagnoseConnect(crypto.randomUUID(), "complete", async () => { throw new GitHubAppError(code); });
      expect(r).toMatchObject({ ok: false, status, code: "github_app_" + code });
    }
  });

  it.each([
    [503, sensitive, "http_error", 502],
    [401, sensitive, "http_error", 400],
    [429, sensitive, "http_error", 429],
    [200, "", "empty_body", 502],
    [200, sensitive, "invalid_json", 502],
    [200, new Uint8Array([0xff]), "invalid_encoding", 502],
    [200, JSON.stringify({ error: "server_error", error_description: sensitive }), "server_error", 502],
    [200, "x".repeat(1024 * 1024 + 1), "body_too_large", 429],
  ] as const)("classifies upstream %s as %s without leaking body", async (status, body, reason, wrapper) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
    const { result, entry } = await runDiag();
    expect(result).toMatchObject({ ok: false, status: wrapper });
    expect(entry).toMatchObject({ stage: "token_exchange", reason, upstreamStatus: status, status: wrapper });
  });

  it("distinguishes timeout, request_init, and redirect failures", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (req: Request) => new Promise((_r, rej) => req.signal.addEventListener("abort", () => rej(new Error(sensitive))))));
    const pending = runDiag();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).entry.reason).toBe("timeout");
    vi.useRealTimers();

    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://example.invalid/private" } })));
    expect((await runDiag()).entry).toMatchObject({ reason: "http_error", upstreamStatus: 302 });

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await diagnoseConnect(crypto.randomUUID(), "complete", async () => { throw new GitHubAppError("unavailable", sensitive as UpstreamReason, 700); });
    expect(log.mock.calls[0]?.[0]).not.toHaveProperty("reason");
    expect(log.mock.calls[0]?.[0]).not.toHaveProperty("upstreamStatus");
  });
});
