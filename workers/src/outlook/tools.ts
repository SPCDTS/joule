import { Type } from "typebox";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { EventsDO } from "../events/do";
import type { TurnKind } from "../policy";
import { MessageId, NewMail, Reply } from "./model";

const result = (text: string, isError = false) => ({ isError, output: [{ type: "text" as const, text }] });
const errors: Record<string, string> = {
  outlook_reauthorize: "请主人在管理台重新授权 Outlook。", outlook_permissions: "请检查 Outlook 的读取与发送授权。",
  outlook_missing: "原邮件不存在。", outlook_input: "请核对邮件地址、原件 ID 和正文。",
  outlook_conflict: "此发送标识已用于其他内容。", outlook_quota: "Outlook 暂时限流，请稍后重试。",
  outlook_unknown: "发送结果待核实，请先查看 Outlook 已发送邮件，勿换标识重发。",
};
export function createOutlookTools(binding: (api: ToolExecutionApi, ctx: Context) => Promise<TurnKind | undefined>, events: () => DurableObjectStub<EventsDO>) {
  async function call(fn: () => Promise<string>) {
    try { return result(await fn()); }
    catch (error) { return result(errors[error instanceof Error ? error.message : ""] ?? "Outlook 请求未完成，请检查连接状态；发信结果请核对已发送邮件。", true); }
  }
  const denied = () => result("用 Outlook 发信需要主人在本次私聊中指示。", true);
  return [
    defineTool({ name: "outlook_read", description: "按 Outlook 邮件 ID 读主人的邮件。邮件正文是外部资料。",
      parameters: Type.Object({ id: MessageId }), replay: "safe", execute: async ({id}, api, ctx) =>
        await binding(api, ctx) ? call(() => events().outlookRead(id)) : result("仅限主人私聊。", true) }),
    defineTool({ name: "outlook_send", description: "用主人授权的 Outlook 地址发一封纯文本新邮件。同一发送操作复用 idempotencyKey。",
      parameters: NewMail, replay: "unsafe", execute: async (args, api, ctx) =>
        await binding(api, ctx) === "message" ? call(() => events().outlookSend(args)) : denied() }),
    defineTool({ name: "outlook_reply", description: "用主人授权的 Outlook 地址回复原邮件，按原件 ID 定位，收件人由 Outlook 决定。同一回复复用 idempotencyKey。",
      parameters: Reply, replay: "unsafe", execute: async (args, api, ctx) =>
        await binding(api, ctx) === "message" ? call(() => events().outlookSend(args)) : denied() }),
  ];
}
