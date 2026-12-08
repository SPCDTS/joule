import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { scopeOf } from "../policy";

type AccessDeps = {
  allowManage(api: ToolExecutionApi, context: Context): Promise<string | undefined>;
  bridge(): Pick<ReturnType<Env["BRIDGE"]["getByName"]>, "chats">;
};
const out = (v: unknown, isError = false): ToolExecutionResult => ({ ...(isError ? { isError } : {}), output: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });

export function createAccessExtension(host: AccessDeps) {
  return defineExtension({
    name: "cs.access", namespace: { name: "access", description: "Owner QQ chat directory" },
    tools: [
      defineTool({
        name: "qq_chats",
        description: "Owner only. List friends and groups the bot can message. Optional query filters names or IDs; limit defaults to 50 (max 100). Grants no send or read history permission.",
        replay: "safe",
        parameters: Type.Object({ query: Type.Optional(Type.String({ maxLength: 100 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), refresh: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
        execute: async (args, api, context) => {
          try {
            const actor = await host.allowManage(api, context);
            if (!actor) return out("此工具仅限 owner 私聊交互回合或鉴权的 owner 网页；本轮请勿重试。", true);
            const q = args.query?.trim().toLowerCase(), matched = (await host.bridge().chats(args.refresh ?? false)).filter(chat => !q || `${chat.name} ${scopeOf(chat.target)}`.toLowerCase().includes(q));
            return out({ total: matched.length, chats: matched.slice(0, args.limit ?? 50).map(chat => ({ ...chat, address: `qq:${scopeOf(chat.target)}` })) });
          } catch {
            return out("聊天目录查询失败；请在管理面板核对 QQ 连接。", true);
          }
        },
      }),
    ].map(tool => ({ ...tool, callers: ["model", "tools"] as const })),
  });
}
