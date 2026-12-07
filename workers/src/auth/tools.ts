import { copyJson } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { GrantInputSchema, GrantRevokeSchema } from "./grants";
import { McpServerId, PermissionChange, type PermissionManagement } from "./management";
import { QqConversationScope } from "../shared/qq-scope";
import { scopeOf } from "../policy";

type AccessDeps = {
  permissions: PermissionManagement; allowManage(api: ToolExecutionApi, context: Context): Promise<string | undefined>;
  registry(): Pick<ReturnType<Env["REGISTRY"]["getByName"]>, "edgeList" | "edgeSet">; bridge(): Pick<ReturnType<Env["BRIDGE"]["getByName"]>, "chats">;
};
const recordSchema = Type.Record(Type.String(), Type.Unknown());
const out = (v: unknown, isError = false): ToolExecutionResult => ({ ...(isError ? { isError } : {}), output: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });

export function createAccessExtension(host: AccessDeps) {
  const { permissions } = host;
  async function run(api: ToolExecutionApi, context: Context, work: (actor: string) => Promise<unknown>, structured = false): Promise<ToolExecutionResult> {
    try {
      const actor = await host.allowManage(api, context);
      if (!actor || !/^qq:[1-9][0-9]{0,19}$/.test(actor)) return out("此工具仅限 owner 私聊交互回合或鉴权的 owner 网页；本轮请勿重试。", true);
      const value = await work(actor);
      return structured ? { ...out(value), structuredOutput: copyJson(JSON.parse(JSON.stringify(value))) } : out(value);
    } catch (error) {
      const code = error instanceof Error ? /^(?:mcp_policy:)?([a-z_]{1,64})$/.exec(error.message)?.[1] : undefined;
      return out((code ? code + "：" : "") + "授权或聊天目录操作失败；请在管理面板核对权限与 QQ 连接。", true);
    }
  }
  return defineExtension({
    name: "cs.access", namespace: { name: "access", description: "QQ user, device, MCP, and skill grants, chat directory, and directed agent communication edges" },
    tools: [
      defineTool({ name: "edge_list", description: "List baseline, override, and effective directed agent communication edges.", replay: "safe", parameters: Type.Object({}, { additionalProperties: false }),
        execute: (_a, api, c) => run(api, c, () => host.registry().edgeList()) }),
      ...(["allow", "deny"] as const).map(d => defineTool({ name: d === "allow" ? "edge_grant" : "edge_revoke", replay: "unsafe",
        description: d === "allow" ? "Grant a one-way agent communication edge; the reverse direction must be granted separately." : "Persistently revoke a one-way agent communication edge, including deployment baselines.",
        parameters: Type.Object({ from: Type.String(), to: Type.String() }, { additionalProperties: false }),
        execute: ({ from, to }, api, c) => run(api, c, actor => host.registry().edgeSet(from, to, d, actor)) })),
      defineTool({ name: "qq_chats", description: "Owner only. List friends and groups the bot can message. Optional query filters names or IDs; limit defaults to 50 (max 100). Grants no send or read history permission.", replay: "safe",
        parameters: Type.Object({ query: Type.Optional(Type.String({ maxLength: 100 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), refresh: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
        execute: (args, api, c) => run(api, c, async () => {
          const q = args.query?.trim().toLowerCase(), matched = (await host.bridge().chats(args.refresh ?? false)).filter(chat => !q || `${chat.name} ${scopeOf(chat.target)}`.toLowerCase().includes(q));
          return { total: matched.length, chats: matched.slice(0, args.limit ?? 50).map(chat => ({ ...chat, address: `qq:${scopeOf(chat.target)}` })) };
        }) }),
      defineTool({ name: "auth_devices", replay: "safe", structuredOutputSchema: recordSchema, description: "List assignable Cua devices, current device grants, Android capabilities, and grant revision for a QQ scope.",
        parameters: Type.Object({ scope: QqConversationScope }, { additionalProperties: false }), execute: ({ scope }, api, c) => run(api, c, () => permissions.deviceDirectory(scope), true) }),
      defineTool({ name: "auth_mcp_list", replay: "safe", structuredOutputSchema: recordSchema, description: "List grantable MCP servers and tools. Pass server to include the target scope's current grant and revision.",
        parameters: Type.Object({ scope: QqConversationScope, server: Type.Optional(McpServerId) }, { additionalProperties: false }), execute: ({ scope, server }, api, c) => run(api, c, () => permissions.mcpDirectory(scope, server), true) }),
      defineTool({ name: "auth_manage", replay: "unsafe", structuredOutputSchema: recordSchema, description: "Apply one permission change (user, device, Android capability, MCP, or skill grant). Read auth_list, auth_devices, or auth_mcp_list first for targets and revisions; set actions replace the selected scope.",
        parameters: Type.Object({ change: PermissionChange }, { additionalProperties: false }),
        execute: ({ change }, api, c) => run(api, c, async actor => {
          const res = await permissions.apply(change, actor);
          return res && "grants" in res ? (change.action === "set_devices" || change.action === "set_android_caps" ? { revision: res.revision, grant: res.grants.find(g => g.scope === change.input.scope) ?? null } : { revision: res.revision }) : { grant: res };
        }, true) }),
      defineTool({ name: "auth_list", replay: "safe", description: "Inspect permissions. Pass user to view that QQ user's capabilities, device, MCP, and skill grants (optionally scoped); omit user to list the first 100 QQ user grants.",
        parameters: Type.Object({ user: Type.Optional(GrantInputSchema.properties.user), scope: Type.Optional(QqConversationScope) }, { additionalProperties: false }),
        execute: ({ user, scope }, api, c) => run(api, c, async () => {
          if (user) return permissions.inspect(user, scope);
          if (scope) throw new Error("invalid_subject");
          const grants = await permissions.listUsers();
          return { total: grants.length, grants: grants.slice(0, 100) };
        }) }),
      defineTool({ name: "auth_grant", description: "Owner only. Replace a user's send, schedule, and workspace capabilities with the complete list (read existing grants first). workspace allows files and shell only in that user's own QQ private chat and its subagents. Empty targets forbid proactive cross-chat sends; omitted scopes allow any source; omitted expires_in_hours means no expiry.", replay: "unsafe", parameters: GrantInputSchema,
        execute: (args, api, c) => run(api, c, actor => permissions.apply({ action: "set_user", input: args }, actor)) }),
      defineTool({ name: "auth_revoke", description: "Owner only. Revoke selected user capabilities immediately; omit caps to revoke send, schedule, and workspace grants. Manage device, MCP, and skill grants via auth_manage.", replay: "unsafe", parameters: GrantRevokeSchema,
        execute: (args, api, c) => run(api, c, actor => permissions.apply({ action: "revoke_user", input: args }, actor)) }),
    ].map(tool => ({ ...tool, callers: ["model", "tools"] as const })),
  });
}
