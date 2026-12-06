import { importPKCS8, SignJWT } from "jose";
import { BodyLimitError, readBoundedBytes } from "../shared/http-body";
import { capabilityData, type CapabilityData } from "./model";

export const CONNECT_STAGES = ["configuration", "browser", "state_prepare", "state_lookup", "state_missing", "state_expired", "state_binding", "state_epoch", "capacity", "token_exchange", "user", "discover", "inspect", "app_jwt", "install_repo", "vault", "persist", "snapshot", "revoked", "rpc", "internal"] as const;
export type ConnectStage = typeof CONNECT_STAGES[number];
export type ConnectMark = (stage: ConnectStage) => void;
export type GitHubAppSecrets = { GITHUB_APP_ID?: string; GITHUB_APP_SLUG?: string; GITHUB_APP_PRIVATE_KEY?: string; GITHUB_APP_WEBHOOK_SECRET?: string; GITHUB_APP_CLIENT_ID?: string; GITHUB_APP_CLIENT_SECRET?: string; GITHUB_APP_CALLBACK_URL?: string };
export type AuthorizedRepository = { id: number; name: string };
export type GitHubUser = { id: number; login: string };
export type UserTokens = { access: string; refresh: string; expiresAt: number; refreshUntil: number };
export const UPSTREAM_REASONS = ["request_init", "network", "timeout", "http_error", "empty_body", "invalid_encoding", "invalid_json", "server_error", "temporarily_unavailable", "body_too_large"] as const;
export type UpstreamReason = typeof UPSTREAM_REASONS[number];
export class GitHubAppError extends Error {
  constructor(readonly code: "unconfigured" | "unavailable" | "unauthorized" | "capacity" | "rate_limited" | "reauthorization_required" = "unavailable", readonly reason?: UpstreamReason, readonly upstreamStatus?: number, readonly retryAfterMs?: number) { super("github_app_" + code); }
}
const id = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const MAX_PAGES = 10, MAX_BYTES = 1024 * 1024;

export class GitHubAppClient {
  private readonly installationTokens = new Map<number, { token: string; until: number }>();
  constructor(private readonly secrets: GitHubAppSecrets, private requestTimeoutMs = 10_000) {}
  configured() { return /^\d{1,16}$/.test(this.secrets.GITHUB_APP_ID ?? "") && /^[a-z0-9][a-z0-9-]{0,99}$/.test(this.secrets.GITHUB_APP_SLUG ?? "") && !!this.secrets.GITHUB_APP_PRIVATE_KEY && !!this.secrets.GITHUB_APP_WEBHOOK_SECRET; }
  installationUrl(state: string) { if (!this.configured()) throw new GitHubAppError("unconfigured"); const u = new URL("https://github.com/apps/" + this.secrets.GITHUB_APP_SLUG + "/installations/new"); u.searchParams.set("state", state); return u.href; }
  private callbackUrl() {
    try { const u = new URL(this.secrets.GITHUB_APP_CALLBACK_URL ?? ""); if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.pathname !== "/admin/github/oauth/callback") throw new Error(); return u.href; }
    catch { throw new GitHubAppError("unconfigured"); }
  }
  authorizationUrl(state: string, challenge: string): string {
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new GitHubAppError("unauthorized");
    if (!this.configured() || !this.secrets.GITHUB_APP_CLIENT_ID || !this.secrets.GITHUB_APP_CLIENT_SECRET) throw new GitHubAppError("unconfigured");
    const u = new URL("https://github.com/login/oauth/authorize");
    for (const [k, v] of [["client_id", this.secrets.GITHUB_APP_CLIENT_ID], ["scope", "offline_access"], ["redirect_uri", this.callbackUrl()], ["state", state], ["code_challenge", challenge], ["code_challenge_method", "S256"]] as const) u.searchParams.set(k, v);
    return u.href;
  }
  async exchange(code: string, verifier: string): Promise<UserTokens> {
    this.authorizationUrl("configuration-check", "x".repeat(43));
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(code) || !/^[A-Za-z0-9_-]{43}$/.test(verifier)) throw new GitHubAppError("unauthorized");
    return this.oauthToken({ client_id: this.secrets.GITHUB_APP_CLIENT_ID!, client_secret: this.secrets.GITHUB_APP_CLIENT_SECRET!, code, code_verifier: verifier, redirect_uri: this.callbackUrl() });
  }
  private async oauthToken(params: Record<string, string>): Promise<UserTokens> {
    const token = obj(await this.requestJson("https://github.com/login/oauth/access_token", { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "joule-events" }, body: new URLSearchParams(params) }));
    if (typeof token.access_token !== "string" || !token.access_token || token.access_token.length > 4096 || token.token_type !== "bearer" || token.error || (token.expires_in !== undefined && (typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 60))) throw new GitHubAppError("unauthorized");
    return { access: token.access_token, refresh: typeof token.refresh_token === "string" ? token.refresh_token : "", expiresAt: Date.now() + (typeof token.expires_in === "number" ? Math.min(token.expires_in, 28800) * 1000 : 365 * 86400_000), refreshUntil: typeof token.refresh_token_expires_in === "number" && Number.isFinite(token.refresh_token_expires_in) ? Date.now() + Math.min(token.refresh_token_expires_in, 15897600) * 1000 : 0 };
  }
  async refresh(tokens: UserTokens): Promise<UserTokens> {
    if (!tokens.refresh || tokens.refreshUntil <= Date.now()) throw new GitHubAppError("reauthorization_required");
    return this.oauthToken({ client_id: this.secrets.GITHUB_APP_CLIENT_ID ?? "", client_secret: this.secrets.GITHUB_APP_CLIENT_SECRET ?? "", grant_type: "refresh_token", refresh_token: tokens.refresh });
  }
  async discover(tokens: UserTokens, mark: ConnectMark = () => {}): Promise<{ user: GitHubUser; installations: number[] }> {
    mark("user"); const identity = obj(await this.request("/user", tokens.access));
    if (!id(identity.id) || typeof identity.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(identity.login)) throw new GitHubAppError("unauthorized");
    mark("discover"); const installations: number[] = [], seen = new Set<number>(); let total: number | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = obj(await this.request("/user/installations?per_page=100&page=" + page, tokens.access));
      if (!Array.isArray(data.installations) || data.installations.length > 100 || !Number.isSafeInteger(data.total_count) || Number(data.total_count) < 0 || (total !== undefined && total !== data.total_count)) throw new GitHubAppError();
      total = Number(data.total_count); if (total > 1000) throw new GitHubAppError("capacity");
      for (const item of data.installations) { const b = obj(item); if (!id(b.id) || seen.has(b.id)) throw new GitHubAppError(); seen.add(b.id); if (String(b.app_id) === this.secrets.GITHUB_APP_ID && b.suspended_at === null) installations.push(b.id); }
      if (installations.length > 20) throw new GitHubAppError("capacity");
      if (seen.size === total || data.installations.length < 100) { if (seen.size !== total) throw new GitHubAppError(); return { user: { id: identity.id, login: identity.login }, installations }; }
    }
    throw new GitHubAppError("capacity");
  }
  async inspect(tokens: UserTokens, installationId: number): Promise<{ user: GitHubUser; repositories: AuthorizedRepository[]; expiresAt: number }> {
    if (!id(installationId)) throw new GitHubAppError("unauthorized");
    const d = await this.discover(tokens); if (!d.installations.includes(installationId)) throw new GitHubAppError("unauthorized");
    return { user: d.user, expiresAt: Math.min(tokens.expiresAt, Date.now() + 600_000), repositories: await this.repositoryPages("/user/installations/" + installationId + "/repositories", tokens.access) };
  }
  async capabilities(installationId?: number): Promise<CapabilityData> {
    if (installationId !== undefined && !id(installationId)) throw new GitHubAppError("unauthorized");
    const p = obj(await this.request(installationId === undefined ? "/app" : "/app/installations/" + installationId, await this.jwt()));
    if (installationId === undefined ? String(p.id) !== this.secrets.GITHUB_APP_ID : p.id !== installationId || String(p.app_id) !== this.secrets.GITHUB_APP_ID) throw new GitHubAppError("unauthorized");
    if (installationId !== undefined && (!["all", "selected"].includes(String(p.repository_selection)) || (p.suspended_at !== null && (typeof p.suspended_at !== "string" || !Number.isFinite(Date.parse(p.suspended_at)))))) throw new GitHubAppError();
    return capabilityData({ events: p.events, permissions: p.permissions, ...(installationId === undefined ? {} : { repositorySelection: p.repository_selection, suspendedAt: p.suspended_at }) });
  }
  private async jwt(): Promise<string> {
    if (!this.configured()) throw new GitHubAppError("unconfigured");
    try { return await new SignJWT({}).setProtectedHeader({ alg: "RS256" }).setIssuer(this.secrets.GITHUB_APP_ID!).setIssuedAt(Math.floor(Date.now() / 1000) - 60).setExpirationTime(Math.floor(Date.now() / 1000) + 540).sign(await importPKCS8(this.secrets.GITHUB_APP_PRIVATE_KEY!, "RS256")); }
    catch { throw new GitHubAppError("unconfigured"); }
  }
  private request(path: string, token: string, method = "GET") { return this.requestJson("https://api.github.com" + path, { method, headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "joule-events" } }); }
  private async requestJson(url: string, init: RequestInit): Promise<unknown> {
    let upstreamStatus: number | undefined;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      let request: Request; try { request = new Request(url, { ...init, redirect: "manual", signal: controller.signal }); } catch { throw new GitHubAppError("unavailable", "request_init"); }
      const response = await fetch(request); upstreamStatus = response.status;
      if (!response.ok) {
        void response.body?.cancel();
        const limited = response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"));
        throw new GitHubAppError(limited || response.status === 429 ? "rate_limited" : [401, 403, 404].includes(response.status) ? "unauthorized" : "unavailable", "http_error", upstreamStatus, /^\d{1,6}$/.test(response.headers.get("retry-after") ?? "") ? Math.min(86400, Number(response.headers.get("retry-after"))) * 1000 : undefined);
      }
      if (!response.body) throw new GitHubAppError("unavailable", "empty_body", upstreamStatus);
      let bytes: Uint8Array; try { bytes = await readBoundedBytes(response, { maxBytes: MAX_BYTES, checkContentLength: false, requireBody: true }); } catch (e) { if (e instanceof BodyLimitError && e.kind === "too_large") throw new GitHubAppError("capacity", "body_too_large", upstreamStatus); throw e; }
      if (!bytes.byteLength) throw new GitHubAppError("unavailable", "empty_body", upstreamStatus);
      let decoded: string, parsed: unknown;
      try { decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes); } catch { throw new GitHubAppError("unavailable", "invalid_encoding", upstreamStatus); }
      try { parsed = JSON.parse(decoded); } catch { throw new GitHubAppError("unavailable", "invalid_json", upstreamStatus); }
      if (url === "https://github.com/login/oauth/access_token") { const r = obj(parsed).error; if (r === "server_error" || r === "temporarily_unavailable") throw new GitHubAppError("unavailable", r, upstreamStatus); }
      return parsed;
    } catch (e) { if (e instanceof GitHubAppError) throw e; throw new GitHubAppError("unavailable", controller.signal.aborted ? "timeout" : "network", upstreamStatus); }
    finally { clearTimeout(timer); }
  }
  async repositories(installationId: number, mark: ConnectMark = () => {}): Promise<AuthorizedRepository[]> {
    if (!id(installationId)) throw new GitHubAppError("unauthorized");
    mark("app_jwt"); const jwt = await this.jwt(); mark("install_repo");
    const inst = obj(await this.request("/app/installations/" + installationId, jwt));
    if (inst.id !== installationId || String(inst.app_id) !== this.secrets.GITHUB_APP_ID || inst.suspended_at !== null) throw new GitHubAppError("unauthorized");
    const cached = this.installationTokens.get(installationId);
    if (cached && cached.until > Date.now()) { try { return await this.repositoryPages("/installation/repositories", cached.token); } catch (e) { this.installationTokens.delete(installationId); throw e; } }
    const issued = obj(await this.request("/app/installations/" + installationId + "/access_tokens", jwt, "POST"));
    if (typeof issued.token !== "string" || !issued.token || typeof issued.expires_at !== "string" || Date.parse(issued.expires_at) <= Date.now() + 60_000 || !Number.isFinite(Date.parse(issued.expires_at))) throw new GitHubAppError();
    if (this.installationTokens.size >= 400) this.installationTokens.clear();
    this.installationTokens.set(installationId, { token: issued.token, until: Math.min(Date.parse(issued.expires_at) - 60_000, Date.now() + 240_000) });
    try { return await this.repositoryPages("/installation/repositories", issued.token); } catch (e) { this.installationTokens.delete(installationId); throw e; }
  }
  private async repositoryPages(path: string, token: string): Promise<AuthorizedRepository[]> {
    const repositories: AuthorizedRepository[] = [], seen = new Set<number>(); let expectedTotal: number | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = obj(await this.request(path + "?per_page=100&page=" + page, token));
      if (!Array.isArray(body.repositories) || !Number.isSafeInteger(body.total_count) || Number(body.total_count) < 0 || body.repositories.length > 100 || (expectedTotal !== undefined && expectedTotal !== body.total_count)) throw new GitHubAppError();
      expectedTotal = Number(body.total_count); if (expectedTotal > MAX_PAGES * 100) throw new GitHubAppError("capacity");
      for (const item of body.repositories) {
        const r = obj(item); if (!id(r.id) || typeof r.full_name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(r.full_name) || seen.has(r.id)) throw new GitHubAppError();
        seen.add(r.id); repositories.push({ id: r.id, name: r.full_name });
      }
      if (body.repositories.length < 100) { if (repositories.length !== body.total_count) throw new GitHubAppError(); return repositories; }
      if (repositories.length === body.total_count) return repositories;
    }
    throw new GitHubAppError("capacity");
  }
}

export function githubAppConfigured(settings: GitHubAppSecrets & { GITHUB_APP_STORE_KEY?: string }): boolean {
  if (!/^[a-f0-9]{64}$/i.test(settings.GITHUB_APP_STORE_KEY ?? "")) return false;
  try { new GitHubAppClient(settings).authorizationUrl("configuration-check", "x".repeat(43)); return true; } catch { return false; }
}
export type ConnectResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; requestId: string };
function classifyConnect(error: unknown, stage: ConnectStage): { status: number; code: string } {
  if (error instanceof GitHubAppError) {
    const map: Partial<Record<ConnectStage, string>> = { state_missing: "github_connect_state_missing", state_expired: "github_connect_state_expired", state_binding: "github_connect_state_binding", state_epoch: "github_connect_state_epoch" };
    return error.code === "unconfigured" ? { status: 503, code: "github_app_unconfigured" } : error.code === "capacity" ? { status: 429, code: "github_app_capacity" } : error.code === "rate_limited" ? { status: 429, code: "github_app_rate_limited" } : error.code === "unavailable" ? { status: 502, code: "github_app_unavailable" } : error.code === "reauthorization_required" ? { status: 400, code: "github_app_reauthorization_required" } : { status: 400, code: map[stage] ?? "github_app_unauthorized" };
  }
  return { status: 500, code: "internal" };
}
export async function diagnoseConnect<T>(requestId: string, operation: "start" | "complete", work: (mark: ConnectMark) => Promise<T>): Promise<ConnectResult<T>> {
  const safeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(requestId) ? requestId : crypto.randomUUID();
  let stage: ConnectStage = "internal";
  const mark: ConnectMark = next => { stage = CONNECT_STAGES.includes(next) ? next : "internal"; };
  try { return { ok: true, value: await work(mark) }; }
  catch (e) {
    const f = { ok: false as const, ...classifyConnect(e, stage), requestId: safeId };
    console.error({ event: "github_connect_failed", requestId: safeId, operation, stage, code: f.code, status: f.status, ...(e instanceof GitHubAppError && e.reason && UPSTREAM_REASONS.includes(e.reason) ? { reason: e.reason, ...(Number.isInteger(e.upstreamStatus) && e.upstreamStatus! >= 100 && e.upstreamStatus! <= 599 ? { upstreamStatus: e.upstreamStatus } : {}) } : {}) });
    return f;
  }
}
