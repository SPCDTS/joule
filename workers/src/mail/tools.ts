import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { Env } from "../env";
import { createGmailTools, gmailOutput } from "../gmail/tools";
import { MessageId } from "../outlook/auth";
import { createOutlookTools, outlookErrors } from "../outlook/tools";
import type { TurnKind } from "../policy";
import { readMail } from "./messages";
import { MailId, SendDraft } from "./model";

const GmailId = Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" });
const result = (value: unknown, isError = false) => ({ isError, output: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }] });
const failures = new Map([
  ["mail_invalid", "请检查发件邮箱、收件地址和邮件内容。"], ["mail_invalid_reply", "回复地址与原件不符，或此归档 ID 不属于当前邮箱的收件。"],
  ["mail_key_conflict", "该发送标识已用于不同内容，请先核对原发送记录。"], ["mail_archive_unavailable", "邮件归档暂时不可用，请稍后重试。发信重试请沿用原发送标识。"],
]);
const toolFailure = (e: unknown) => result((e instanceof Error ? failures.get(e.message) : undefined) ?? "邮箱请求未完成，请稍后查询邮箱。发信结果未核实前请勿换标识重发。", true);

export function createMailReadTool(binding: (api: ToolExecutionApi, ctx: Context) => Promise<TurnKind | undefined>, env: Env) {
  const events = () => env.EVENTS.getByName("main");
  return defineTool({
    name: "mail_read", replay: "safe", callers: ["model", "tools"] as const,
    description: "统一读取 Gmail、Outlook 与 Joule 自有邮箱：provider='gmail' 支持 search（传 q、maxResults?）或 read（传 id）；provider='outlook' 读取正文（传 id）；provider='joule' 支持 list（可选 mailbox、before）或 read（传 id）。发信请在 codemode 调用 gmail_send / outlook_send / outlook_reply / mail_send。",
    parameters: Type.Object({
      provider: Type.Union([Type.Literal("gmail"), Type.Literal("outlook"), Type.Literal("joule")]),
      action: Type.Optional(Type.Union([Type.Literal("list"), Type.Literal("search"), Type.Literal("read")])),
      q: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      id: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
      mailbox: Type.Optional(Type.String({ maxLength: 254 })),
      before: Type.Optional(Type.Integer({ minimum: 1 })),
    }, { additionalProperties: false }),
    execute: async (args, api, ctx) => {
      if (!await binding(api, ctx)) return result("邮箱仅供主人使用。", true);
      if (args.provider === "gmail") {
        const act = args.action ?? (args.q ? "search" : args.id ? "read" : undefined);
        if (act === "search") {
          if (!args.q) return result("invalid_request：gmail search 需要提供 q。", true);
          return gmailOutput(await events().gmailSearch(args.q, args.maxResults ?? 10));
        }
        if (act === "read") {
          if (!Check(GmailId, args.id)) return result("invalid_request：gmail 邮件 ID 格式无效。", true);
          return gmailOutput(await events().gmailRead(args.id));
        }
        return result("invalid_request：gmail 仅支持 search 或 read。", true);
      }
      if (args.provider === "outlook") {
        if (!env.OUTLOOK_CLIENT_ID || !env.OUTLOOK_CLIENT_SECRET) return result("Outlook 未配置，请先在管理台完成授权配置。", true);
        if (args.action && args.action !== "read") return result("invalid_request：outlook 仅支持 read。", true);
        if (!Check(MessageId, args.id)) return result("invalid_request：outlook 邮件 ID 格式无效。", true);
        try { return result(await events().outlookRead(args.id)); }
        catch (e) { return result(outlookErrors[e instanceof Error ? e.message : ""] ?? "Outlook 请求未完成，请检查连接状态。", true); }
      }
      const act = args.action ?? (args.id ? "read" : "list");
      if (act === "read") {
        if (!Check(MailId, args.id)) return result("invalid_request：Joule 邮件归档 ID 格式无效。", true);
        try { const mail = await readMail(env, args.id); return mail ? result(mail) : result("邮件不存在", true); } catch (e) { return toolFailure(e); }
      }
      if (act === "list") {
        try { return result(args.mailbox ? await events().mailList(args.mailbox, args.before) : (await events().mailSettings()).addresses); } catch (e) { return toolFailure(e); }
      }
      return result("invalid_request：joule 仅支持 list 或 read。", true);
    },
  });
}

export function createMailTools(binding: (api: ToolExecutionApi, ctx: Context) => Promise<TurnKind | undefined>, env: Env) {
  const events = () => env.EVENTS.getByName("main");
  return [
    defineTool({ name: "mail_send", callers: ["tools"], description: "用 Joule 自有邮箱发送纯文本邮件。回复时收件人取归档的 replyTo，replyToId 填来信归档 ID。同一发送操作复用 idempotencyKey。unknown 表示结果待核实，勿换键重发。",
      parameters: SendDraft, replay: "unsafe", execute: async (args, api, ctx) => {
        if (await binding(api, ctx) !== "message") return result("发信需要主人在当前对话中指示", true);
        try { const row = await events().sendMail(args); return result(row, row.status !== "sent"); } catch (e) { return toolFailure(e); }
      } }),
  ];
}

export function createMailExtension(binding: (api: ToolExecutionApi, ctx: Context) => Promise<TurnKind | undefined>, env: Env) {
  const events = () => env.EVENTS.getByName("main");
  return defineExtension({
    name: "cs.mail",
    namespace: { name: "mail", description: "Read and send Gmail, Outlook, and Joule mail" },
    tools: [
      createMailReadTool(binding, env),
      ...createMailTools(binding, env),
      ...createGmailTools(binding, events),
      ...(env.OUTLOOK_CLIENT_ID && env.OUTLOOK_CLIENT_SECRET ? createOutlookTools(binding, events) : []),
    ],
  });
}
