import { discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/client/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { OAuthFailure, oauthErrorCode } from "../shared/crypto";
import { readBoundedBytes } from "../shared/http-body";
import { httpsUrl, type OAuthServer } from "./config";

export { OAuthFailure, oauthErrorCode };

export function createOAuthFetch(allowedOrigins: () => readonly string[]): FetchLike {
  return async (input, init = {}) => {
    const controller = new AbortController(), signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    let abort: (() => void) | undefined;
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const url = httpsUrl(String(input));
      if (!allowedOrigins().includes(url.origin)) throw new OAuthFailure("oauth_network");
      const headers = new Headers(init.headers);
      headers.delete("cookie"); headers.delete("host"); headers.delete("content-length");
      const work = async () => {
        const response = await fetch(url.href, { ...init, headers, signal, redirect: "manual" });
        if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new OAuthFailure("oauth_network"); }
        const bytes = await readBoundedBytes(response, { maxBytes: 262_144, checkContentLength: false });
        return new Response([204, 205, 304].includes(response.status) ? null : bytes, { status: response.status, headers: response.headers });
      };
      return await Promise.race([work(), new Promise<never>((_, reject) => {
        abort = () => reject(new OAuthFailure("oauth_network"));
        if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
      })]);
    } catch { throw new OAuthFailure("oauth_network"); }
    finally { clearTimeout(timer); if (abort) signal.removeEventListener("abort", abort); controller.abort(); }
  };
}

export const DiscoverySchema = Type.Object({ issuer: Type.String(), authorization: Type.String(), token: Type.String(), resource: Type.String() }, { additionalProperties: false });
type Discovery = Static<typeof DiscoverySchema>;
export const Tokens = Type.Object({
  access_token: Type.String({ minLength: 1, maxLength: 65536, pattern: "^[^\\s\\u0000-\\u001f\\u007f]+$" }),
  refresh_token: Type.Optional(Type.String({ minLength: 1, maxLength: 65536 })), token_type: Type.String(),
  expires_in: Type.Optional(Type.Number({ minimum: 0, maximum: 315360000 })), scope: Type.Optional(Type.String({ maxLength: 4096 })),
});
export type OAuthTokens = Static<typeof Tokens>;
export class TokenRejected extends Error { constructor() { super("auth_required"); } }

export async function discover(server: OAuthServer, expectedIssuer?: string): Promise<Discovery> {
  const origin = httpsUrl(server.transport.url).origin, origins = [origin, ...(expectedIssuer ? [httpsUrl(expectedIssuer).origin] : [])];
  const fetchFn = createOAuthFetch(() => origins);
  try {
    let missing = false;
    const resource = await discoverOAuthProtectedResourceMetadata(server.transport.url, undefined, async (u, i) => {
      const r = await fetchFn(u, i); missing = r.status === 404; return r;
    }).catch(e => { if (!missing) throw e; return undefined; });
    const issuer = httpsUrl(resource?.authorization_servers?.[0] ?? `${origin}/`).href;
    if (expectedIssuer && issuer !== httpsUrl(expectedIssuer).href) throw new OAuthFailure("oauth_metadata");
    origins.push(httpsUrl(issuer).origin);
    const meta = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
    if (!meta || httpsUrl(meta.issuer).href !== issuer || meta.client_id_metadata_document_supported !== true || !meta.code_challenge_methods_supported?.includes("S256") || !meta.token_endpoint) throw new OAuthFailure("oauth_metadata");
    const authorization = httpsUrl(meta.authorization_endpoint), token = httpsUrl(meta.token_endpoint);
    if (authorization.origin !== httpsUrl(issuer).origin || !origins.includes(token.origin)) throw new OAuthFailure("oauth_metadata");
    if (resource && !checkResourceAllowed({ requestedResource: server.transport.url, configuredResource: resource.resource })) throw new OAuthFailure("oauth_metadata");
    return { issuer, authorization: authorization.href, token: token.href, resource: resource?.resource ?? server.transport.url };
  } catch (error) { throw error instanceof OAuthFailure ? error : new OAuthFailure("oauth_metadata"); }
}

export async function exchange(server: OAuthServer, discovery: Discovery, fields: Record<string, string>): Promise<OAuthTokens> {
  const response = await createOAuthFetch(() => [httpsUrl(server.transport.url).origin, httpsUrl(discovery.issuer).origin])(discovery.token, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...fields, client_id: server.credential.clientMetadataUrl, resource: discovery.resource }),
  });
  if (response.status >= 500) throw new OAuthFailure("oauth_network");
  const value: unknown = await response.json().catch(() => { throw new OAuthFailure("oauth_token"); });
  if (!response.ok) {
    if (Check(Type.Object({ error: Type.Union([Type.Literal("invalid_grant"), Type.Literal("invalid_client"), Type.Literal("unauthorized_client")]) }), value)) throw new TokenRejected();
    throw new OAuthFailure("oauth_token");
  }
  if (!Check(Tokens, value) || value.token_type.toLowerCase() !== "bearer") throw new OAuthFailure("oauth_token");
  return value;
}
