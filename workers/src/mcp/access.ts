import type { EnvironmentAccess } from "./environments";
import type { TurnKind } from "../policy";
import type { Catalog } from "./catalog";
import { validateTool } from "./catalog";
import { MCP_CONFIG } from "./config";
import { digest } from "./names";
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
