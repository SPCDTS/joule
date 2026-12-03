import { copyJson } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { GrantInputSchema, GrantRevokeSchema } from "./grants";
import { McpServerId, PermissionChange, type PermissionManagement } from "./management";
import { QqConversationScope } from "../shared/qq-scope";
import { scopeOf } from "../policy";

export type AccessDeps={
  permissions: PermissionManagement;
  /** 宿主重新核验 owner 私聊交互回合或鉴权 owner 网页，返回 secret 对应的真实 qq:<id> actor。 */
  allowManage(api:ToolExecutionApi,context:Context):Promise<string|undefined>;
  registry():Pick<ReturnType<Env["REGISTRY"]["getByName"]>,"edgeList"|"edgeSet">;
  bridge():Pick<ReturnType<Env["BRIDGE"]["getByName"]>,"chats">;
};
const recordSchema = Type.Record(Type.String(), Type.Unknown());
const output=(value:unknown,isError=false):ToolExecutionResult=>({...(isError?{isError}:{}),output:[{type:"text",text:typeof value==="string"?value:JSON.stringify(value)}]});
export function createAccessExtension(host:AccessDeps){
  const { permissions } = host;
  async function run(api:ToolExecutionApi,context:Context,work:(actor:string)=>Promise<unknown>, structured = false):Promise<ToolExecutionResult>{
    try{
      const actor=await host.allowManage(api,context);
      if(!actor||!/^qq:[1-9][0-9]{0,19}$/.test(actor))return output("此工具仅限 owner 私聊交互回合或鉴权的 owner 网页；本轮请勿重试。",true);
      const value = await work(actor);
      return structured ? { ...output(value), structuredOutput: copyJson(JSON.parse(JSON.stringify(value))) } : output(value);
    }catch(error){
      const code = error instanceof Error ? /^(?:mcp_policy:)?([a-z_]{1,64})$/.exec(error.message)?.[1] : undefined;
      return output((code?code+"：":"")+"授权或聊天目录操作失败；请在管理面板核对权限与 QQ 连接。",true);
    }
  }
  return defineExtension({name:"cs.access",namespace:{name:"access",description:"QQ 用户、设备、MCP、技能授权及聊天目录和有向通信边"},tools:[
    defineTool({name:"edge_list",description:"列出部署基线、持久覆盖及有效有向边。",replay:"safe",parameters:Type.Object({},{additionalProperties:false}),
      execute:(_args,api,c)=>run(api,c,()=>host.registry().edgeList())}),
    ...(["allow","deny"] as const).map(decision=>defineTool({name:decision==="allow"?"edge_grant":"edge_revoke",description:decision==="allow"?"授予单向通信；反向需要另行授权。":"持久撤销单向通信，包括部署基线。",replay:"unsafe",
      parameters:Type.Object({from:Type.String(),to:Type.String()},{additionalProperties:false}),
      execute:({from,to},api,c)=>run(api,c,actor=>host.registry().edgeSet(from,to,decision,actor))})),
    defineTool({name:"qq_chats",description:"Owner only. List friends and groups the bot can message. Optional query filters names/IDs; limit defaults to 50 (max 100). This directory grants no send or read permission.",replay:"safe",
      parameters:Type.Object({query:Type.Optional(Type.String({maxLength:100})),limit:Type.Optional(Type.Integer({minimum:1,maximum:100})),refresh:Type.Optional(Type.Boolean())},{additionalProperties:false}),
      execute:(args,api,context)=>run(api,context,async()=>{
        const query=args.query?.trim().toLowerCase(),all=await host.bridge().chats(args.refresh??false);
        const matched=all.filter(chat=>!query||`${chat.name} ${scopeOf(chat.target)}`.toLowerCase().includes(query));
        return {total:matched.length,chats:matched.slice(0,args.limit??50).map(chat=>({...chat,address:`qq:${scopeOf(chat.target)}`}))};
      }),
    }),
    defineTool({
      name: "auth_devices", replay: "safe", structuredOutputSchema: recordSchema,
      description: "查询可分配设备、目标会话的现有设备及 Android 能力、授权修订号。",
      parameters: Type.Object({ scope: QqConversationScope }, { additionalProperties: false }),
      execute: ({ scope }, api, context) => run(api, context, () => permissions.deviceDirectory(scope), true),
    }),
    defineTool({
      name: "auth_mcp_list", replay: "safe", structuredOutputSchema: recordSchema,
      description: "查询可授权的 MCP 服务和工具。传 server 时同时返回目标会话在该服务的授权及修订号。",
      parameters: Type.Object({ scope: QqConversationScope, server: Type.Optional(McpServerId) }, { additionalProperties: false }),
      execute: ({ scope, server }, api, context) => run(api, context, () => permissions.mcpDirectory(scope, server), true),
    }),
    defineTool({
      name: "auth_manage", replay: "unsafe", structuredOutputSchema: recordSchema,
      description: "修改一项授权。用 auth_list 核对账号，用 auth_devices 或 auth_mcp_list 取得可选资源与修订号。set 类操作替换所选范围的配置；保留仍需要的项目。空设备/工具列表、关闭技能或 revoke_user 可撤权。",
      parameters: Type.Object({ change: PermissionChange }, { additionalProperties: false }),
      execute: ({change}, api, context) => run(api, context, async actor => {
        const result = await permissions.apply(change, actor);
        if (result && "grants" in result) {
          if (change.action === "set_devices" || change.action === "set_android_caps") {
            const { scope } = change.input;
            return { revision: result.revision, grant: result.grants.find(g => g.scope === scope) ?? null };
          }
          return { revision: result.revision };
        }
        return { grant: result };
      }, true),
    }),
    defineTool({
      name: "auth_list", replay: "safe",
      description: "查询授权。传 user 一次查看该 QQ 账号在本人私聊或指定群的用户能力、设备、MCP 和技能。省略 user 时列出前 100 条 QQ 用户授权。",
      parameters: Type.Object({ user: Type.Optional(GrantInputSchema.properties.user), scope: Type.Optional(QqConversationScope) }, { additionalProperties: false }),
      execute: ({user, scope}, api, context) => run(api, context, async () => {
        if (user) return permissions.inspect(user, scope);
        if (scope) throw new Error("invalid_subject");
        const grants = await permissions.listUsers();
        return { total: grants.length, grants: grants.slice(0, 100) };
      }),
    }),
    defineTool({name:"auth_grant",description:"Owner only. Replace a user's capabilities with the complete list (read existing grants first). workspace allows files and shell only in that user's own QQ private chat, including its delegated agents. Empty targets forbid proactive cross-chat sends; omitted scopes allow any source, an empty list allows none. expires_in_hours omitted means no expiry.",replay:"unsafe",parameters:GrantInputSchema,
      execute:(args,api,context)=>run(api,context,actor=>permissions.apply({ action: "set_user", input: args }, actor)),
    }),
    defineTool({name:"auth_revoke",description:"Owner only. Revoke selected capabilities immediately; omit caps to revoke that user's send, schedule and workspace grants. Device, MCP and skill grants are managed separately.",replay:"unsafe",parameters:GrantRevokeSchema,
      execute:(args,api,context)=>run(api,context,actor=>permissions.apply({ action: "revoke_user", input: args }, actor)),
    }),
  ].map(tool=>({...tool,callers:["model","tools"] as const}))});
}
