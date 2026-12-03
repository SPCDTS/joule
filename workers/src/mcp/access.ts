import { intersectEnvironments, noEnvironments, type EnvironmentAccess } from "./environments";
import type { TurnKind } from "../policy";
import type { Catalog } from "./catalog";
import { validateTool } from "./catalog";
import { MCP_CONFIG } from "./config";
import { digest, toolNames } from "./names";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
export const McpAuthoritySchema = Type.Object({
  kind: Type.Union([Type.Literal("message"), Type.Literal("schedule"), Type.Literal("event"), Type.Literal("subagent"), Type.Literal("agent")]),
  scope: Type.String(), actor: Type.String(), owner: Type.Boolean(), generation: Type.Integer({ minimum: 0 }),
  replyChannel: Type.Union([Type.Literal("web"), Type.Literal("qq")]), subagentId: Type.Optional(Type.String()),
  // 父会话处理汇报时，由宿主保存原入站 ID，审批重放用它重新解析任务租约。
  continuationInputId: Type.Optional(Type.String()),
});
export type McpAuthority = Static<typeof McpAuthoritySchema>;
export type McpCapabilitySnapshot = {
  grantRevisions?: Record<string, string>;
  cua?: { revision:string; spaces:string[]; grants?:Record<string,string>; native?:1; caps?:Record<string,Record<string,string>> };
  scope: string; actor: string; generation: number; replyChannel: "web" | "qq"; catalogJson: string; tools: string[]; resourceAllow?: { server: string; prefixes: string[] }[]; environments?: { server: string; access: EnvironmentAccess }[];
};
// Resolved internally by the parent DO, never supplied by the reviewer or model.
export type McpReviewOrigin = McpAuthority | { authority:McpAuthority; snapshot:McpCapabilitySnapshot };
export const McpToolSelectionSchema = Type.Array(Type.Object({
  server: Type.String({ minLength: 1, maxLength: 64 }),
  tools: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { minItems: 1, maxItems: 200, uniqueItems: true }),
}, { additionalProperties: false }), { maxItems: 100 });
export type McpToolSelection = Static<typeof McpToolSelectionSchema>;

export function mcpCallerScope(authority: McpAuthority, thread: string): string {
  return digest(["cs-agent/caller:v1", thread, authority.scope, authority.actor, authority.generation, authority.replyChannel, authority.subagentId ?? null]);
}

export type McpAuthorization = TurnKind | McpAuthority | undefined;
/** 旧 owner-private 回调继续有效；群授权与审批必须由宿主传完整身份。 */
export function mcpAuthority(value: McpAuthorization): McpAuthority | undefined {
  return typeof value === "string" ? { kind: value, scope: "owner", actor: "owner", owner: true, generation: 0, replyChannel: "qq" } : value;
}
export function sameMcpOrigin(authority: McpAuthority, snapshot: Pick<McpCapabilitySnapshot, "scope" | "actor" | "generation" | "replyChannel">): boolean {
  return authority.scope === snapshot.scope && authority.actor === snapshot.actor && authority.generation === snapshot.generation
    && authority.replyChannel === snapshot.replyChannel;
}

/** RPC 只传有界 JSON 字符串，避免递归 JsonObject 让 DO RPC 类型与快照成本膨胀。 */
export function snapshotCatalogs(snapshot: McpCapabilitySnapshot): Catalog[] {
  if (Buffer.byteLength(snapshot.catalogJson) > MCP_CONFIG.limits.catalogBytes) throw new Error("catalog_limit");
  const value: unknown = JSON.parse(snapshot.catalogJson);
  const tool = Type.Object({ name: Type.String(), description: Type.String(), inputSchema: Type.Record(Type.String(), Type.Unknown()),
    outputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())) });
  const schema = Type.Array(Type.Object({ serverId: Type.String(), configDigest: Type.String(), scopeDigest: Type.String(), digest: Type.String(), tools: Type.Array(tool) }));
  if (!Check(schema, value)) throw new Error("catalog_invalid");
  return value.map(catalog => {
    if (catalog.tools.length > MCP_CONFIG.limits.visibleTools) throw new Error("catalog_limit");
    // 父端提供的目录快照负责展示；实际权限仍由父端逐次校验，子端不再依赖构建时的服务清单。
    return { ...catalog, tools: catalog.tools.map(tool => validateTool(tool, MCP_CONFIG.limits)) };
  });
}

/** 保留的纯能力快照交集收敛工具（用于显式权限收窄或未来多层委托复用）：将新采集的 MCP 快照限制在原快照内，防止权限膨胀。 */
export function narrowMcpSnapshot(fresh: McpCapabilitySnapshot, parent: McpCapabilitySnapshot): McpCapabilitySnapshot {
  const empty: McpCapabilitySnapshot = {
    scope: fresh.scope, actor: fresh.actor, generation: fresh.generation, replyChannel: fresh.replyChannel,
    catalogJson: "[]", tools: [], resourceAllow: [], environments: [],
  };
  if (fresh.scope !== parent.scope || fresh.actor !== parent.actor
    || fresh.generation !== parent.generation || fresh.replyChannel !== parent.replyChannel) {
    return empty;
  }
  const allowedTools = new Set(parent.tools);
  const cua = (() => {
    if (!fresh.cua || !parent.cua || fresh.cua.revision !== parent.cua.revision) return undefined;
    const parentSpaces = new Set(parent.cua.spaces);
    const hasGrants = fresh.cua.grants !== undefined || parent.cua.grants !== undefined;
    const spaces = fresh.cua.spaces.filter(space => {
      if (!parentSpaces.has(space)) return false;
      if (!hasGrants) return true;
      const freshGrant = fresh.cua!.grants?.[space];
      return freshGrant !== undefined && freshGrant === parent.cua!.grants?.[space];
    });
    if (!spaces.length) return undefined;
    return {
      ...(fresh.cua.native===1 && parent.cua.native===1 ? {native:1 as const} : {}),
      ...(fresh.cua.caps && parent.cua.caps ? {caps:Object.fromEntries(spaces.map(id=>[id,
        Object.fromEntries(Object.entries(fresh.cua!.caps![id]??{}).filter(([k,v])=>parent.cua!.caps![id]?.[k]===v))]))} : {}),
      revision: fresh.cua.revision,
      spaces,
      ...(hasGrants
        ? { grants: Object.fromEntries(spaces.map(space => [space, fresh.cua!.grants![space]!])) }
        : {}),
    };
  })();
  const grantRevisions = Object.fromEntries(Object.entries(fresh.grantRevisions ?? {}).filter(([server, revision]) =>
    parent.grantRevisions?.[server] === revision));
  const validGrant = (server: string) => !fresh.scope.startsWith("private:") || server === "cua" || Object.hasOwn(grantRevisions, server);
  const resourceAllow = (fresh.resourceAllow ?? [])
    .map(({ server, prefixes }) => {
      const parentPrefixes = parent.resourceAllow?.find(entry => entry.server === server)?.prefixes ?? [];
      return { server, prefixes: prefixes.filter(prefix => parentPrefixes.some(allowed => prefix === allowed || prefix.startsWith(allowed))) };
    })
    .filter(entry => entry.prefixes.length > 0 && validGrant(entry.server));
  const environments = (fresh.environments ?? []).filter(entry => validGrant(entry.server)).map(({ server, access }) => ({
    server,
    access: intersectEnvironments(access, parent.environments?.find(entry => entry.server === server)?.access ?? noEnvironments()),
  }));
  const catalogs = snapshotCatalogs(fresh).flatMap(catalog => {
    if (!validGrant(catalog.serverId) || catalog.serverId === "cua" && !cua) return [];
    const tools = catalog.tools.filter(tool => allowedTools.has(toolNames(catalog, tool).nativeName));
    if (!tools.length && !resourceAllow.some(entry => entry.server === catalog.serverId)) return [];
    return [{ ...catalog, tools }];
  });
  return {
    scope: fresh.scope,
    actor: fresh.actor,
    generation: fresh.generation,
    replyChannel: fresh.replyChannel,
    catalogJson: JSON.stringify(catalogs),
    tools: catalogs.flatMap(catalog => catalog.tools.map(tool => toolNames(catalog, tool).nativeName)),
    resourceAllow,
    ...(fresh.grantRevisions ? {grantRevisions} : {}),
    environments,
    ...(cua ? { cua } : {}),
  };
}
