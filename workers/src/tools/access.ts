import { copyJson } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { GrantInputSchema, GrantRevokeSchema } from "../grants";
import { GrantInput as McpGrantInput } from "../mcp/policy";
import { CuaCapsInput, CuaGrantInput } from "../cua/contracts";
import { cuaDirectory, setCuaScopeCaps, setCuaScopeGrants } from "../cua/access-management";
import { QqConversationScope } from "../shared/qq-scope";
import { scopeOf } from "../policy";

export type AccessDeps={
  env: Env;
  /** 宿主重新核验 owner 私聊交互回合或鉴权 owner 网页，返回 secret 对应的真实 qq:<id> actor。 */
  allowManage(api:ToolExecutionApi,context:Context):Promise<string|undefined>;
  registry():Pick<ReturnType<Env["REGISTRY"]["getByName"]>,"edgeList"|"edgeSet"|"grantsList"|"grantPut"|"grantRevoke">;
  bridge():Pick<ReturnType<Env["BRIDGE"]["getByName"]>,"chats">;
};
const serverId = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" });
const recordSchema = Type.Record(Type.String(), Type.Unknown());
const output=(value:unknown,isError=false):ToolExecutionResult=>({...(isError?{isError}:{}),output:[{type:"text",text:typeof value==="string"?value:JSON.stringify(value)}]});
export function createAccessExtension(host:AccessDeps){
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
  return defineExtension({name:"cs.access",namespace:{name:"access",description:"QQ 授权、聊天目录和有向通信边"},tools:[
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
      execute: ({ scope }, api, context) => run(api, context, async () => {
        const registry = host.env.REGISTRY.getByName("main");
        const [state, desktop, android] = await Promise.all([registry.cuaGrantsList(), cuaDirectory(host.env), registry.cuaAndroidList()]);
        return {
          revision: state.revision, grant: state.grants.find(g => g.scope === scope) ?? null, desktopAvailable: desktop.available,
          devices: [...desktop.devices.map(d => ({ id: d.id, name: d.name })),
            ...android.filter(d => d.enabled && d.ready).map(d => ({ id: d.space, name: d.name }))],
        };
      }, true),
    }),
    defineTool({
      name: "auth_device_grant", replay: "unsafe", parameters: CuaGrantInput, structuredOutputSchema: recordSchema,
      description: "设置会话的完整设备名单，空列表撤销全部。先用 auth_devices 获取修订号并保留仍需授权的设备。",
      execute: (args, api, context) => run(api, context, async () => {
        const state = await setCuaScopeGrants(host.env, args);
        return { revision: state.revision, grant: state.grants.find(g => g.scope === args.scope) ?? null };
      }, true),
    }),
    defineTool({
      name: "auth_device_caps", replay: "unsafe", parameters: CuaCapsInput, structuredOutputSchema: recordSchema,
      description: "设置会话对已分配 Android 设备的完整能力列表（screen、interaction、sensitive）。",
      execute: (args, api, context) => run(api, context, async () => {
        const state = await setCuaScopeCaps(host.env, args);
        return { revision: state.revision, grant: state.grants.find(g => g.scope === args.scope) ?? null };
      }, true),
    }),
    defineTool({
      name: "auth_mcp_list", replay: "safe", structuredOutputSchema: recordSchema,
      description: "查询可授权的 MCP 服务和工具。传 server 时同时返回目标会话在该服务的授权及修订号。",
      parameters: Type.Object({ scope: QqConversationScope, server: Type.Optional(serverId) }, { additionalProperties: false }),
      execute: ({ scope, server }, api, context) => run(api, context, async () => {
        const config = await host.env.REGISTRY.getByName("main").mcpConfig(scope);
        const services = config.servers.filter(s => config.enabled && s.enabled && s.id !== "cua" && (!server || s.id === server))
          .map(s => ({ server: s.id, tools: s.tools.allow, resourceAllow: s.resourceAllow }));
        const grant = server ? await host.env.THREAD.getByName(scope).mcpGrant(scope, server) : undefined;
        return { services, grant };
      }, true),
    }),
    defineTool({
      name: "auth_mcp_grant", replay: "unsafe", structuredOutputSchema: recordSchema,
      description: "替换指定会话对单个 MCP 服务的工具、资源、成员、审批和到期配置。先查询修订号，首次传 none。清空工具、资源和环境可撤权。",
      parameters: Type.Object({ scope: QqConversationScope, server: serverId, expected: Type.String({ minLength: 1, maxLength: 64 }),
        input: McpGrantInput }, { additionalProperties: false }),
      execute: (args, api, context) => run(api, context, () => host.env.THREAD.getByName(args.scope)
        .mcpSetAccess(args.scope, args.server, args.input, args.expected), true),
    }),
    defineTool({name:"auth_list",description:"Owner only. List current grants, including expired grants; changes take effect immediately.",replay:"safe",parameters:Type.Object({user:Type.Optional(GrantInputSchema.properties.user)},{additionalProperties:false}),
      execute:({user},api,context)=>run(api,context,async()=>{const grants=(await host.registry().grantsList()).filter(g=>!user||g.user===user);return {total:grants.length,grants:grants.slice(0,100)};}),
    }),
    defineTool({name:"auth_grant",description:"Owner only. Replace a user's capabilities with the complete list (read existing grants first). workspace allows files and shell only in that user's own QQ private chat, including its delegated agents. Empty targets forbid proactive cross-chat sends; omitted scopes allow any source, an empty list allows none. expires_in_hours omitted means no expiry.",replay:"unsafe",parameters:GrantInputSchema,
      execute:(args,api,context)=>run(api,context,actor=>host.registry().grantPut(args,actor)),
    }),
    defineTool({name:"auth_revoke",description:"Owner only. Revoke selected capabilities immediately; omit caps to revoke all grants for that user.",replay:"unsafe",parameters:GrantRevokeSchema,
      execute:(args,api,context)=>run(api,context,actor=>host.registry().grantRevoke(args,actor)),
    }),
  ].map(tool=>({...tool,callers:["model","tools"] as const}))});
}
