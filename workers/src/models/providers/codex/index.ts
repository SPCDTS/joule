import { zstdDecompressSync } from "node:zlib";
import protocol from "../../../../codex-protocol/package.json";
import type { Credential, Model, OAuthAuth, ProviderStreams } from "@earendil-works/pi-ai";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { randomSecret } from "../../../shared/crypto";
import { sha256Bytes } from "../../../shared/hash";
import { htmlToText } from "../../../shared/html";
import { readBoundedJson } from "../../../shared/http-body";
import { withResponsesSearch } from "../../hosted-search";
import type { ProviderOptions, ProviderSpec } from "../../types";

export const CODEX_PROVIDER = "openai-codex";
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_REDIRECT_URI = "http://localhost:1455/auth/callback";
export const TOKEN_URL = "https://auth.openai.com/oauth/token";
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
const CODEX_VERSION = protocol.devDependencies["@openai/codex"];
export const CODEX_MODELS_URL = CODEX_BASE_URL + "/models?client_version=" + CODEX_VERSION;
const CODEX_HEADERS = { originator: "codex_cli_rs", version: CODEX_VERSION, "User-Agent": "codex_cli_rs/" + CODEX_VERSION + " (joule; Cloudflare Workers)" };
export const LOGIN_TTL_MS = 10 * 60_000;
const ISSUER = "https://auth.openai.com", SCOPE = "openid profile email offline_access";
const JWKS = createRemoteJWKSet(new URL(ISSUER + "/.well-known/jwks.json"));
const LOGIN_CODES = ["invalid_callback", "authorization_denied", "invalid_state", "token_exchange", "invalid_identity", "login_required", "catalog_failed", "unconfigured"] as const;
type ModelLoginCode = typeof LOGIN_CODES[number];
export class ModelLoginError extends Error { constructor(readonly code: ModelLoginCode) { super(code); } }

const OAuthCode = Type.Union([
  Type.Literal("invalid_grant"), Type.Literal("invalid_client"), Type.Literal("invalid_request"), Type.Literal("unauthorized_client"),
  Type.Literal("unsupported_grant_type"), Type.Literal("invalid_scope"), Type.Literal("invalid_resource"), Type.Literal("access_denied"),
  Type.Literal("server_error"), Type.Literal("temporarily_unavailable"), Type.Literal("rate_limit_exceeded"), Type.Literal("refresh_token_reused"),
  Type.Literal("refresh_token_expired"), Type.Literal("refresh_token_invalidated"), Type.Literal("invalid_token"),
  Type.Literal("unsupported_country_region_territory"), Type.Literal("unrecognized"),
]);
const identifier = Type.String({ pattern: "^[A-Za-z0-9_-]{1,100}$" });
const responseFields = {
  status: Type.Integer({ minimum: 100, maximum: 599 }),
  format: Type.Union([Type.Literal("json"), Type.Literal("html"), Type.Literal("other")]),
  oauthCode: Type.Optional(OAuthCode), requestId: Type.Optional(identifier), cfRay: Type.Optional(identifier), challenge: Type.Boolean(),
};
const RefreshFailureSchema = Type.Union([
  Type.Object({ at: Type.Number(), kind: Type.Union([Type.Literal("network"), Type.Literal("timeout"), Type.Literal("aborted")]) }, { additionalProperties: false }),
  Type.Object({ at: Type.Number(), kind: Type.Union([Type.Literal("http"), Type.Literal("invalid_json"), Type.Literal("invalid_token_response"), Type.Literal("invalid_identity")]), ...responseFields }, { additionalProperties: false }),
]);
export type RefreshFailure = Static<typeof RefreshFailureSchema>;
export class OAuthRefreshError extends Error { constructor(readonly diagnostic: RefreshFailure) { super("token_exchange: " + JSON.stringify(diagnostic)); } }
export function refreshFailure(error: unknown): RefreshFailure | undefined {
  for (let depth = 0; depth < 6 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof OAuthRefreshError) return error.diagnostic;
    if (error.message.startsWith("token_exchange: ")) {
      try { const v: unknown = JSON.parse(error.message.slice(16)); if (Check(RefreshFailureSchema, v)) return v; } catch {}
    }
  }
  return undefined;
}
export const refreshNeedsReauth = (f: RefreshFailure) => "oauthCode" in f
  && ["invalid_grant", "invalid_client", "unauthorized_client", "refresh_token_reused", "refresh_token_expired", "refresh_token_invalidated"].includes(f.oauthCode ?? "");
export function responseDiagnostic(response: Response) {
  const ct = response.headers.get("content-type") ?? "", id = (n: string) => { const v = response.headers.get(n); return Check(identifier, v) ? v : undefined; };
  return { status: response.status, format: ct.includes("json") ? "json" as const : ct.includes("html") ? "html" as const : "other" as const,
    requestId: id("x-request-id"), cfRay: id("cf-ray"), challenge: response.headers.get("cf-mitigated") === "challenge" };
}
const ErrorBody = Type.Object({ error: Type.Union([Type.String(), Type.Object({ code: Type.Optional(Type.String()), type: Type.Optional(Type.String()) })]) });
export async function responseOAuthCode(response: Response): Promise<Static<typeof OAuthCode> | undefined> {
  if (!response.headers.get("content-type")?.includes("json")) { await response.body?.cancel(); return undefined; }
  try {
    const v = await readBoundedJson(response, { maxBytes: 16_384, checkContentLength: false, requireBody: true });
    if (!Check(ErrorBody, v)) return undefined;
    const code = typeof v.error === "string" ? v.error : v.error.code ?? v.error.type;
    return code === undefined ? undefined : Check(OAuthCode, code) ? code : "unrecognized";
  } catch { return undefined; }
}
export const CatalogFailureSchema = Type.Union([
  Type.Object({ at: Type.Number(), kind: Type.Union([Type.Literal("network"), Type.Literal("timeout"), Type.Literal("aborted")]) }, { additionalProperties: false }),
  Type.Object({ at: Type.Number(), kind: Type.Union([Type.Literal("http"), Type.Literal("invalid_json"), Type.Literal("invalid_catalog")]), ...responseFields }, { additionalProperties: false }),
]);
export type CatalogFailure = Static<typeof CatalogFailureSchema>;
export class CatalogError extends Error { constructor(readonly diagnostic: CatalogFailure) { super("catalog_failed: " + JSON.stringify(diagnostic)); } }
export function catalogFailure(error: unknown): CatalogFailure | undefined {
  if (error instanceof CatalogError) return error.diagnostic;
  if (error instanceof Error && error.message.startsWith("catalog_failed: ")) {
    try { const v: unknown = JSON.parse(error.message.slice(16)); if (Check(CatalogFailureSchema, v)) return v; } catch {}
  }
  return undefined;
}
export const modelLoginErrorCode = (error: unknown): ModelLoginCode | "invalid_request" =>
  catalogFailure(error) ? "catalog_failed" : refreshFailure(error) ? "token_exchange" : error instanceof Error && (LOGIN_CODES as readonly string[]).includes(error.message) ? error.message as ModelLoginCode : "invalid_request";

const Text = Type.String({ minLength: 1 }), TokenText = Type.String({ minLength: 1, maxLength: 16384 });
export const TokenResponseSchema = Type.Object({
  access_token: TokenText, refresh_token: TokenText, id_token: Type.Optional(TokenText), token_type: Type.Literal("Bearer"),
  expires_in: Type.Number({ exclusiveMinimum: 0 }), scope: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
});
export type TokenResponse = Static<typeof TokenResponseSchema>;
const CatalogSchema = Type.Array(Type.Object({ slug: Text, display_name: Text, visibility: Text }));
type ChatGPTModel = Static<typeof CatalogSchema>[number];
function compactCodexEntry(entry: ChatGPTModel) {
  const raw: Record<string, unknown> = entry, num = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
  return { slug: entry.slug, display_name: entry.display_name, visibility: entry.visibility,
    context_window: num(raw.context_window), max_output_tokens: num(raw.max_output_tokens),
    input_modalities: Array.isArray(raw.input_modalities) ? raw.input_modalities.filter((v): v is "text" | "image" => v === "text" || v === "image") : undefined,
    supported_reasoning_levels: Array.isArray(raw.supported_reasoning_levels) ? raw.supported_reasoning_levels.filter(v => typeof v?.effort === "string").map(v => ({ effort: v.effort as string })) : undefined };
}
export type CodexCatalogEntry = ReturnType<typeof compactCodexEntry>;
const CredentialSchema = Type.Object({
  type: Type.Literal("oauth"), flow: Type.Literal("codex-native"), accountId: Text, access: Text, refresh: Text, expires: Type.Number(),
  clientId: Text, subject: Text, idToken: Text, scope: Text, email: Type.Optional(Text), hostId: Text, catalog: CatalogSchema,
});
type ChatGPTCredential = Static<typeof CredentialSchema>;
export const isChatGPTCredential = (value: unknown): value is ChatGPTCredential => Check(CredentialSchema, value);
const visibleCodexEntries = (entries: ChatGPTModel[]) => entries.filter(e => e.visibility === "list").map(compactCodexEntry);
export const accountCodexCatalog = (credential: unknown): CodexCatalogEntry[] => isChatGPTCredential(credential) ? visibleCodexEntries(credential.catalog) : [];
export const PendingSchema = Type.Object({
  flow: Type.Literal("codex-native"), workspaceId: Type.Optional(Text), state: Text, nonce: Text, verifier: Text, redirectUri: Text, hostId: Text,
  accountId: Type.Optional(Text), clientId: Type.Optional(Text), subject: Type.Optional(Text),
});
type PendingLogin = Static<typeof PendingSchema>;

export async function startChatGPTLogin(hostId: string, port: number, account?: { id: string; clientId: string; subject: string; email?: string; idToken?: string; workspaceId?: string }): Promise<{ pending: PendingLogin; url: string }> {
  if (port !== 1455) throw new ModelLoginError("invalid_callback");
  const returning = account?.clientId === CODEX_CLIENT_ID ? account : undefined;
  const pending: PendingLogin = { flow: "codex-native", hostId, state: randomSecret(), nonce: randomSecret(), verifier: randomSecret(),
    redirectUri: CODEX_REDIRECT_URI, clientId: CODEX_CLIENT_ID, ...(returning ? { accountId: returning.id, subject: returning.subject, workspaceId: returning.workspaceId } : {}) };
  const url = new URL(ISSUER + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: CODEX_CLIENT_ID, redirect_uri: pending.redirectUri, scope: SCOPE,
    state: pending.state, nonce: pending.nonce, code_challenge_method: "S256", code_challenge: sha256Bytes(pending.verifier).toString("base64url"),
    id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "codex_cli_rs",
    ...(returning?.idToken ? { id_token_hint: returning.idToken } : {}), ...(account?.email ? { login_hint: account.email } : {}) })) url.searchParams.set(k, v);
  return { pending, url: url.href };
}
export function callbackClient(input: string, pending: PendingLogin): string {
  let url: URL; try { url = new URL(input); } catch { throw new ModelLoginError("invalid_callback"); }
  if (url.origin + url.pathname !== pending.redirectUri || url.searchParams.get("state") !== pending.state) throw new ModelLoginError("invalid_state");
  if (url.searchParams.has("error")) throw new ModelLoginError("authorization_denied");
  const clientId = url.searchParams.get("client_id") ?? pending.clientId;
  if (!url.searchParams.get("code") || !clientId || clientId === "dynamic_agent_client" || (pending.clientId && clientId !== pending.clientId)) throw new ModelLoginError("invalid_callback");
  return clientId;
}
const AccountClaim = Type.Object({ "https://api.openai.com/auth": Type.Object({ chatgpt_account_id: Text }) });
function tokenAccountId(access: string): string {
  try { const p = decodeJwt(access); if (Check(AccountClaim, p)) return p["https://api.openai.com/auth"].chatgpt_account_id; } catch {}
  throw new ModelLoginError("invalid_identity");
}
async function verifyIdentity(idToken: string, clientId: string, expected: { nonce?: string; subject?: string }) {
  try {
    const { payload } = await jwtVerify(idToken, JWKS, { issuer: ISSUER, audience: clientId, algorithms: ["RS256"], requiredClaims: ["exp", "sub"] });
    if (!payload.sub || (expected.nonce && payload.nonce !== expected.nonce) || (expected.subject && payload.sub !== expected.subject)) throw new Error();
    return { subject: payload.sub, ...(typeof payload.email === "string" ? { email: payload.email } : {}) };
  } catch { throw new ModelLoginError("invalid_identity"); }
}
export async function acceptTokens(raw: unknown, clientId: string, pending: PendingLogin): Promise<ChatGPTCredential> {
  if (!Check(TokenResponseSchema, raw) || !raw.id_token) throw new ModelLoginError("token_exchange");
  if (clientId !== CODEX_CLIENT_ID) throw new ModelLoginError("invalid_identity");
  const scope = raw.scope ?? SCOPE, identity = await verifyIdentity(raw.id_token, clientId, pending), accountId = tokenAccountId(raw.access_token);
  if (pending.workspaceId && pending.workspaceId !== accountId) throw new ModelLoginError("invalid_identity");
  return { type: "oauth", flow: "codex-native", accountId, access: raw.access_token, refresh: raw.refresh_token,
    expires: Date.now() + raw.expires_in * 1000, idToken: raw.id_token, scope, clientId, hostId: pending.hostId, ...identity, catalog: [] };
}
const errorKind = (err: unknown) => err instanceof Error && err.name === "TimeoutError" ? "timeout" as const : err instanceof Error && err.name === "AbortError" ? "aborted" as const : "network" as const;
export async function fetchCatalog(credential: ChatGPTCredential): Promise<ChatGPTModel[]> {
  let response: Response;
  try {
    response = await fetch(CODEX_MODELS_URL, { headers: { Authorization: "Bearer " + credential.access, ...CODEX_HEADERS, "chatgpt-account-id": credential.accountId }, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  } catch (error) { throw new CatalogError({ at: Date.now(), kind: errorKind(error) }); }
  const diagnostic = responseDiagnostic(response);
  if (!response.ok) throw new CatalogError({ at: Date.now(), kind: "http", ...diagnostic, oauthCode: await responseOAuthCode(response) });
  let value: unknown; try { value = await response.json(); } catch { throw new CatalogError({ at: Date.now(), kind: "invalid_json", ...diagnostic }); }
  if (!Check(Type.Object({ models: CatalogSchema }), value)) throw new CatalogError({ at: Date.now(), kind: "invalid_catalog", ...diagnostic });
  const models = visibleCodexEntries(value.models);
  if (!models.length) throw new CatalogError({ at: Date.now(), kind: "invalid_catalog", ...diagnostic });
  return models;
}
export const codexOAuth: OAuthAuth = {
  name: "ChatGPT 订阅", isSubscription: true,
  login: async () => { throw new ModelLoginError("login_required"); },
  refresh: async (credential, signal) => {
    if (!isChatGPTCredential(credential)) throw new ModelLoginError("login_required");
    let response: Response;
    try {
      response = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: credential.clientId, refresh_token: credential.refresh }),
        redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    } catch (error) { throw new OAuthRefreshError({ at: Date.now(), kind: errorKind(error) }); }
    const diagnostic = responseDiagnostic(response);
    if (!response.ok) throw new OAuthRefreshError({ at: Date.now(), kind: "http", ...diagnostic, oauthCode: await responseOAuthCode(response) });
    let tokens: unknown; try { tokens = await response.json(); } catch { throw new OAuthRefreshError({ at: Date.now(), kind: "invalid_json", ...diagnostic }); }
    if (!Check(TokenResponseSchema, tokens)) throw new OAuthRefreshError({ at: Date.now(), kind: "invalid_token_response", ...diagnostic });
    let identity: Awaited<ReturnType<typeof verifyIdentity>> | {};
    try {
      if (tokenAccountId(tokens.access_token) !== credential.accountId) throw new ModelLoginError("invalid_identity");
      identity = tokens.id_token ? await verifyIdentity(tokens.id_token, credential.clientId, { subject: credential.subject }) : {};
    } catch { throw new OAuthRefreshError({ at: Date.now(), kind: "invalid_identity", ...diagnostic }); }
    return { ...credential, ...identity, access: tokens.access_token, refresh: tokens.refresh_token,
      expires: Date.now() + tokens.expires_in * 1000, idToken: tokens.id_token ?? credential.idToken, scope: tokens.scope ?? credential.scope };
  },
  toAuth: async credential => {
    if (!isChatGPTCredential(credential)) throw new ModelLoginError("login_required");
    return { apiKey: credential.access, baseUrl: CODEX_BASE_URL, headers: { ...CODEX_HEADERS, "chatgpt-account-id": credential.accountId } };
  },
};
export async function revokeSession(credential: ChatGPTCredential): Promise<boolean> {
  try {
    const discovery = await fetch(ISSUER + "/.well-known/openid-configuration", { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (!discovery.ok) { await discovery.body?.cancel(); return false; }
    const value: unknown = await discovery.json();
    if (!Check(Type.Object({ revocation_endpoint: Text }), value)) return false;
    const endpoint = new URL(value.revocation_endpoint);
    if (endpoint.origin !== ISSUER) return false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: credential.refresh, token_type_hint: "refresh_token", client_id: credential.clientId }),
        redirect: "manual", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      await response?.body?.cancel();
      if (response?.status === 200) return true;
      if (response && response.status < 500) return false;
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 300));
    }
    return false;
  } catch { return false; }
}

const EDGE_BLOCK_MAX_BYTES = 65_536;
const EDGE_BLOCK_BODY = /(?:Unable to load site[\s\S]{0,400}Please try again later|Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare|_cf_chl_opt|cf-browser-verification)/i;
export function isCloudflareEdgeBlock403(response: Response, bodyText: string): boolean {
  if (response.status !== 403 || (response.headers.get("content-type") ?? "").toLowerCase().includes("json")) return false;
  if (response.headers.get("cf-mitigated")?.toLowerCase() === "challenge") return true;
  return (Boolean(response.headers.get("cf-ray")) || /\bRay ID\s*:\s*[0-9a-f]{16}\b/i.test(bodyText)) && EDGE_BLOCK_BODY.test(bodyText);
}
async function readPrefixBytes(response: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0, truncated = false, done = false;
  try {
    while (size < maxBytes) {
      const part = await reader.read();
      if (part.done) { done = true; break; }
      const rem = maxBytes - size;
      if (part.value.byteLength > rem) { chunks.push(part.value.subarray(0, rem)); size += rem; truncated = true; break; }
      chunks.push(part.value); size += part.value.byteLength;
    }
    if (!done && !truncated) truncated = true;
  } finally { if (!done) await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  for (let offset = 0, i = 0; i < chunks.length; i++) { bytes.set(chunks[i]!, offset); offset += chunks[i]!.byteLength; }
  return { bytes, truncated };
}
async function normalizeEdgeBlock403(response: Response): Promise<Response> {
  if (response.status !== 403 || (response.headers.get("content-type") ?? "").toLowerCase().includes("json")) return response;
  const isChallenge = response.headers.get("cf-mitigated")?.toLowerCase() === "challenge", rawLength = response.headers.get("content-length");
  if (rawLength !== null && Number.isFinite(Number(rawLength)) && Number(rawLength) > EDGE_BLOCK_MAX_BYTES) {
    if (!isChallenge) return response;
    await response.body?.cancel().catch(() => {});
    const headers = new Headers(response.headers);
    headers.set("content-type", "text/plain; charset=utf-8"); headers.delete("content-length"); headers.delete("content-encoding");
    return new Response("Cloudflare edge service temporarily unavailable", { status: 403, statusText: response.statusText, headers });
  }
  const { bytes, truncated } = await readPrefixBytes(response, EDGE_BLOCK_MAX_BYTES), bodyText = new TextDecoder().decode(bytes);
  if (!isCloudflareEdgeBlock403(response, bodyText)) {
    const headers = new Headers(response.headers);
    if (truncated || headers.has("content-encoding")) { headers.delete("content-length"); headers.delete("content-encoding"); }
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers });
  }
  const parsed = /<[a-z!/]/i.test(bodyText) ? htmlToText(bodyText) : undefined;
  const summary = (parsed ? [parsed.title, parsed.text].filter(Boolean).join(" — ") : bodyText).replace(/\s+/g, " ").trim();
  const headers = new Headers(response.headers);
  headers.set("content-type", "text/plain; charset=utf-8"); headers.delete("content-length"); headers.delete("content-encoding");
  return new Response("Cloudflare edge service temporarily unavailable" + (summary ? ": " + summary.slice(0, 1000) : ""), { status: 403, statusText: response.statusText, headers });
}
export function codexFetch(upstream: typeof fetch): typeof fetch {
  return async (input, init) => {
    let request = new Request(input, init);
    if (request.headers.get("content-encoding") === "zstd") {
      const body = new Uint8Array(zstdDecompressSync(new Uint8Array(await request.arrayBuffer())));
      const headers = new Headers(request.headers);
      headers.delete("content-encoding"); headers.delete("content-length");
      request = new Request(request, { headers, body });
    }
    return normalizeEdgeBlock403(await upstream(request));
  };
}

const builtins = new Map<string, Model<"openai-codex-responses">>(Object.values(OPENAI_CODEX_MODELS).map(model => [model.id, model]));
export function codexModel(meta: CodexCatalogEntry): Model<"openai-codex-responses"> {
  const known = builtins.get(meta.slug), efforts = meta.supported_reasoning_levels?.map(l => l.effort);
  const thinkingLevelMap = efforts ? Object.fromEntries((["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const).map(level => {
    const wire = level === "off" ? "none" : level;
    return [level, efforts.includes(wire) ? wire : level === "minimal" && efforts.includes("low") ? "low" : null];
  })) : known?.thinkingLevelMap;
  return { ...known, id: meta.slug, name: meta.display_name, provider: CODEX_PROVIDER, api: "openai-codex-responses", baseUrl: CODEX_BASE_URL,
    input: meta.input_modalities?.length ? meta.input_modalities : known?.input ?? ["text"],
    reasoning: efforts ? efforts.some(e => e !== "none") : known?.reasoning ?? false, thinkingLevelMap,
    contextWindow: meta.context_window ?? known?.contextWindow ?? 16_384, maxTokens: meta.max_output_tokens ?? known?.maxTokens ?? 4_096,
    cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // ChatGPT Codex 后端接口拒绝 max_output_tokens，保持 false 并由压缩请求侧限制推理强度与摘要上限。
    compat: { ...known?.compat, supportsMidConvoEffort: false, supportsLongCacheRetention: false, supportsExplicitPromptCacheMode: false, supportsMaxOutputTokens: false,
      supportsOpenAIGrammarTools: false, supportsAdditionalTools: false, supportsToolSearch: false, supportsMidConvoSystemMessages: false } };
}
function createCodexProvider({ fetch, catalogs }: ProviderOptions = {}): Provider {
  const native = withResponsesSearch(openAICodexResponsesApi());
  const transport: ProviderStreams = {
    stream: (m, c, o) => native.stream({ ...m, api: "openai-codex-responses" }, c, { ...o, fetch: codexFetch(fetch ?? o?.fetch ?? globalThis.fetch) }),
    streamSimple: (m, c, o) => native.streamSimple({ ...m, api: "openai-codex-responses" }, c, { ...o, fetch: codexFetch(fetch ?? o?.fetch ?? globalThis.fetch) }),
  };
  const provider = createProvider({ id: CODEX_PROVIDER, name: "ChatGPT 订阅", baseUrl: CODEX_BASE_URL, auth: { oauth: codexOAuth }, models: [], api: transport });
  const current = () => catalogs?.()[CODEX_PROVIDER] ?? [];
  const available = (_models: readonly unknown[], cred: Credential | undefined) => accountCodexCatalog(cred).map(codexModel);
  return { ...provider, getModels: current, getAllModels: current, filterModels: available, filterAllModels: available };
}
export const CODEX_SPEC: ProviderSpec = {
  name: "ChatGPT 订阅", listed: () => true, create: createCodexProvider, unavailable: "login_required", dynamicCatalog: true, credentialScopedModels: true,
};
