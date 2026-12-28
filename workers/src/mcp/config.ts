import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { JsonObject } from "@earendil-works/pi-durable";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { sha256Hex } from "../shared/hash";

const strict = { additionalProperties: false };
const clean = (maxLength: number, minLength = 0) => Type.String({ minLength, maxLength, pattern: "^[^\\u0000-\\u001f\\u007f]*$" });
const limit = (maximum: number) => Type.Optional(Type.Integer({ minimum: 1, maximum }));
const Limits = Type.Object({
  connectMs: limit(60_000), callMs: limit(300_000), connections: limit(64), queuedPerConnection: limit(64), idleMs: limit(3_600_000),
  catalogTtlMs: limit(3_600_000), maxPages: limit(100), maxTools: limit(1000), catalogBytes: limit(8_388_608), schemaBytes: limit(262_144),
  schemaDepth: limit(64), visibleTools: limit(128), visibleSchemaBytes: limit(2_097_152), argumentBytes: limit(1_048_576),
  messageBytes: limit(25_165_824), structuredBytes: limit(1_048_576), closePerConnectionMs: limit(10_000),
}, strict);
export const DEFAULT_MCP_LIMITS = Object.freeze({
  connectMs: 10_000, callMs: 60_000, connections: 16, queuedPerConnection: 16, idleMs: 600_000, catalogTtlMs: 300_000, maxPages: 20, maxTools: 200,
  catalogBytes: 2_097_152, schemaBytes: 65_536, schemaDepth: 64, visibleTools: 128, visibleSchemaBytes: 524_288, argumentBytes: 655_360,
  messageBytes: 12_582_912, structuredBytes: 262_144, closePerConnectionMs: 3000,
});
export type McpLimits = { [K in keyof typeof DEFAULT_MCP_LIMITS]: number };

const HEADER_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_HEADER_RE = /^(accept|content-type|host|content-length|connection|transfer-encoding|upgrade|te|trailer|keep-alive|mcp-.*|last-event-id|proxy-.*|sec-.*|cookie|set-cookie)$/i;
const Header = Type.String({ maxLength: 128, pattern: "^[!#$%&'*+.^_`|~0-9A-Za-z-]+$" });
const Credential = Type.Union([
  Type.Object({ kind: Type.Literal("none") }, strict),
  Type.Object({ kind: Type.Literal("managed"), accountId: clean(128, 1), revision: clean(128, 1) }, strict),
  Type.Object({ kind: Type.Literal("oauth"), accountId: clean(128, 1), revision: clean(128, 1), registration: Type.Optional(Type.Literal("cimd")), clientMetadataUrl: clean(4096, 1), scope: Type.Optional(clean(256)) }, strict),
]);
const Server = Type.Object({
  id: Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" }), enabled: Type.Optional(Type.Boolean()),
  transport: Type.Object({ kind: Type.Union([Type.Literal("streamable-http"), Type.Literal("reverse-websocket")]), url: clean(4096, 1), headers: Type.Optional(Type.Record(Header, clean(8192), strict)) }, strict),
  resourceAllow: Type.Optional(Type.Array(clean(2048, 1), { maxItems: 100, uniqueItems: true })),
  credential: Credential, access: Type.Object({ kind: Type.Literal("owner-private"), revision: Type.Optional(clean(128, 1)) }, strict),
  tools: Type.Object({ readOnly: Type.Optional(Type.Array(clean(256, 1), { maxItems: 1000, uniqueItems: true })), allow: Type.Array(clean(256, 1), { maxItems: 1000, uniqueItems: true }) }, strict),
  replay: Type.Literal("unsafe"),
}, strict);
const Config = Type.Object({ version: Type.Literal(1), enabled: Type.Boolean(), servers: Type.Array(Server, { maxItems: 64 }), limits: Type.Optional(Limits) }, strict);
type ServerInput = Static<typeof Server>;
export type McpServerConfig = ServerInput & { enabled: boolean; transport: ServerInput["transport"] & { headers: Record<string, string> }; resourceAllow: string[]; tools: { allow: string[]; readOnly?: string[] } };
export type OAuthServer = McpServerConfig & { credential: Extract<ServerInput["credential"], { kind: "oauth" }> };
export type McpConfig = {
  version: 1; enabled: boolean; servers: McpServerConfig[]; limits: McpLimits; cuaSpaces?: string[]; cuaDesktop?: boolean;
  cuaAndroid?: { revision: string; devices: Array<{ space: string; name: string; url: string; auth: "token" | "oauth"; scope?: string; enabled: boolean; revision: string; ready: boolean }> };
};
export function validateManagedHeaderNames(names: readonly string[]): void {
  const lower = names.map(n => n.toLowerCase());
  if (new Set(lower).size !== lower.length || names.some(n => n.length > 128 || !HEADER_RE.test(n)) || lower.some(n => FORBIDDEN_HEADER_RE.test(n))) throw new Error("mcp_header_invalid");
}
export function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("invalid_url");
  return url;
}
export function publicOrigin(value: string): string {
  const url = httpsUrl(value);
  if (url.pathname !== "/" || url.search) throw new Error("unconfigured");
  return url.origin;
}
export function setupUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("mcp_setup:invalid"); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || url.hash || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.startsWith("[") || /^\d+(?:\.\d+)*$/.test(host)) throw new Error("mcp_setup:invalid");
  return url.href;
}
export function parseMcpConfig(value: unknown): McpConfig {
  try {
    if (!Check(Config, value) || new Set(value.servers.map(s => s.id)).size !== value.servers.length) throw new Error();
    const servers = value.servers.map(server => {
      httpsUrl(server.transport.url);
      const headers = server.transport.headers ?? {}, names = Object.keys(headers).map(n => n.toLowerCase());
      if (server.transport.kind === "reverse-websocket" && server.credential.kind !== "managed") throw new Error();
      if (new Set(names).size !== names.length || names.some(n => FORBIDDEN_HEADER_RE.test(n)) || Object.keys(headers).some(n => /(?:^|[-_])(?:auth|authorization|cookie|token|key|secret)(?:$|[-_])/i.test(n))) throw new Error();
      if ((server.tools.readOnly ?? []).some(name => !server.tools.allow.includes(name))) throw new Error();
      if (server.credential.kind === "oauth" && (httpsUrl(server.credential.clientMetadataUrl).pathname === "/" || names.includes("authorization"))) throw new Error();
      return { ...server, enabled: server.enabled ?? true, transport: { ...server.transport, headers }, resourceAllow: server.resourceAllow ?? [], tools: { allow: server.tools.allow, readOnly: server.tools.readOnly ?? [] } };
    });
    return { ...value, servers, limits: { ...DEFAULT_MCP_LIMITS, ...value.limits } };
  } catch { throw new Error("mcp_config_invalid"); }
}
export const MCP_CONFIG = parseMcpConfig({ version: 1 as const, enabled: true, servers: [] as const });
export const isOAuthServer = (server: McpServerConfig): server is OAuthServer => server.credential.kind === "oauth";

export type CatalogIdentity = { serverId: string; configDigest: string; scopeDigest: string; digest: string };
export type CatalogTool = { name: string; description: string; inputSchema: JsonObject; outputSchema?: JsonObject };
const canonical = (v: JsonValue): string => Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v !== null && typeof v === "object" ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k]!)}`).join(",")}}` : JSON.stringify(v);
export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
export const digest = (value: unknown): string => sha256Hex(canonical(copyJson(value)));
export const serverDigest = (server: McpServerConfig): string => digest(server);
export const connectionDigest = (server: McpServerConfig): string => digest([server.id, server.transport, server.credential]);
export const slug = (value: string, length: number) => value.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, length) || "tool";
function contractSchema(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const maps = new Set(["properties", "patternProperties", "definitions", "$defs", "dependencies"]);
  const nodes = new Set(["additionalProperties", "propertyNames", "additionalItems", "contains", "not", "if", "then", "else"]);
  return Object.fromEntries(Object.entries(value).filter(([k]) => !["description", "title", "$comment", "$schema"].includes(k)).map(([k, child]) =>
    maps.has(k) && child !== null && typeof child === "object" && !Array.isArray(child) ? [k, Object.fromEntries(Object.entries(child).map(([n, s]) => [n, contractSchema(s)]))]
      : ["allOf", "anyOf", "oneOf", "items"].includes(k) && Array.isArray(child) ? [k, child.map(contractSchema)]
      : [k, nodes.has(k) || k === "items" ? contractSchema(child) : child],
  ));
}
export function toolNames(revision: CatalogIdentity, tool: CatalogTool) {
  const fullDigest = digest(["mcp-tool-v3", revision.serverId, revision.configDigest, revision.scopeDigest, tool.name, contractSchema(tool.inputSchema), tool.outputSchema ? contractSchema(tool.outputSchema) : null]);
  return { serverId: revision.serverId, remoteName: tool.name, catalogDigest: revision.digest, fullDigest, nativeName: `mcp_${slug(revision.serverId, 16)}_${slug(tool.name, 24)}_${fullDigest.slice(0, 12)}`, extensionName: `cs.mcp.tool.${fullDigest}` };
}

export const ENV_TOOLS = ['env_list', 'env_status', 'env_submit', 'env_job_get', 'env_job_cancel', 'env_close'] as const;
export const EnvIdSchema = Type.String({ pattern: '^[a-z][a-z0-9_]{0,23}$' });
export const EnvIdsSchema = Type.Array(EnvIdSchema, { uniqueItems: true, maxItems: 16 });
const EnvironmentAccessSchema = Type.Union([Type.Object({ kind: Type.Literal('all') }, strict), Type.Object({ kind: Type.Literal('selected'), envIds: EnvIdsSchema }, strict)]);
export type EnvironmentAccess = Static<typeof EnvironmentAccessSchema>;
export const EnvironmentSnapshotsSchema = Type.Array(Type.Object({ server: Type.String(), access: EnvironmentAccessSchema }));
export const noEnvironments = (): EnvironmentAccess => ({ kind: 'selected', envIds: [] });
export const isEnvironmentTool = (name: string): boolean => ENV_TOOLS.some(tool => tool === name);
export const intersectEnvironments = (current: EnvironmentAccess, limit?: EnvironmentAccess): EnvironmentAccess =>
  !limit || limit.kind === 'all' ? current : current.kind === 'all' ? limit : { kind: 'selected', envIds: current.envIds.filter(id => limit.envIds.includes(id)) };
export const environmentCallAllowed = (access: EnvironmentAccess, tool: string, args: unknown): boolean =>
  tool === 'env_list' ? access.kind === 'all' || access.envIds.length > 0 : Check(Type.Object({ envId: EnvIdSchema }), args) && (access.kind === 'all' || access.envIds.includes(args.envId));
