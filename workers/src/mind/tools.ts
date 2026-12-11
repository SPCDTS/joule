import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { parseMemoryTime } from "../memory/types";
import { redactInPlace } from "../shared/redact";
import type { MindDO } from "./do";

const strict = { additionalProperties: false } as const;
const json = (v: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(v) }] });
const err = (msg: string) => ({ isError: true as const, output: [{ type: "text" as const, text: msg }] });

export type MindOwnerCaller = { thread: string; actor: string; interactive: boolean };
export type MindExternalCaller = { thread: string; channel: "qq" | "email"; senderId: string; senderLabel: string; mailbox?: string; mailId?: string; subject?: string };

export type MindRecallCaller = { mode: "owner" } | { mode: "external"; channel: "qq" | "email"; senderId: string };

export function createMindOwnerTools(
  mind: () => DurableObjectStub<MindDO>,
  allowed: (api: ToolExecutionApi, ctx: Context) => Promise<MindOwnerCaller | undefined>,
  recallCaller?: (api: ToolExecutionApi, ctx: Context) => Promise<MindRecallCaller | undefined>,
) {
  const guard = async (api: ToolExecutionApi, ctx: Context) => {
    const c = await allowed(api, ctx);
    if (!c) throw new Error("mind_denied");
    return c;
  };
  return [
    defineTool({
      name: "mind_remember",
      replay: "unsafe", callers: ["tools"] as const,
      description: "向 Joule 统一大脑 MindDO 写入分级记忆（owner_private / shared_with_person / public_self）。",
      parameters: Type.Object({
        text: Type.String({ minLength: 1, maxLength: 2000 }),
        domain: Type.Union([Type.Literal("self"), Type.Literal("owner"), Type.Literal("person"), Type.Literal("world"), Type.Literal("project")]),
        visibility: Type.Optional(Type.Union([Type.Literal("owner_private"), Type.Literal("shared_with_person"), Type.Literal("public_self")])),
        personId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await guard(api, ctx);
          return json(await mind().remember({
            domain: args.domain,
            visibility: args.visibility ?? (args.personId ? "shared_with_person" : "owner_private"),
            trust: "owner_direct",
            text: args.text,
            subjectPersonId: args.personId ?? null,
            sourceThread: caller.thread,
            author: caller.actor,
          }));
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "mind_recall",
      replay: "safe", callers: ["model", "tools"] as const,
      description: "在 Joule 统一大脑 MindDO 中检索记忆，可按 domain 或 personId 过滤。",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ maxLength: 500 })),
        domain: Type.Optional(Type.Union([Type.Literal("self"), Type.Literal("owner"), Type.Literal("person"), Type.Literal("world"), Type.Literal("project"), Type.Literal("commitment")])),
        personId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          if (recallCaller) {
            const rc = await recallCaller(api, ctx);
            if (!rc) throw new Error("mind_denied");
            if (rc.mode === "external") {
              return json(await mind().searchExternalMemories({ channel: rc.channel, senderId: rc.senderId, query: args.query, domain: args.domain }));
            }
          } else {
            await guard(api, ctx);
          }
          return json(await mind().searchMemories({ query: args.query, domain: args.domain, personId: args.personId, includeExternalUnverified: Boolean(args.personId) }));
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "mind_forget",
      replay: "unsafe", callers: ["tools"] as const,
      description: "将 MindDO 中的某条记忆标记为 forgotten。",
      parameters: Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) }, strict),
      execute: async (args, api, ctx) => {
        try {
          await guard(api, ctx);
          return json({ ok: await mind().forgetMemory(args.id) });
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "mind_person",
      replay: "unsafe", callers: ["tools"] as const,
      description: "管理 MindDO 联系人与跨渠道身份映射（QQ / 邮箱 / GitHub）。",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("upsert"), Type.Literal("link")]),
        id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        displayName: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
        relationship: Type.Optional(Type.String({ maxLength: 120 })),
        notes: Type.Optional(Type.String({ maxLength: 2000 })),
        channel: Type.Optional(Type.Union([Type.Literal("qq"), Type.Literal("email"), Type.Literal("github"), Type.Literal("web")])),
        externalId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          await guard(api, ctx);
          if (args.action === "list") return json(await mind().listPeople());
          if (args.action === "link") {
            if (!args.id || !args.channel || !args.externalId) throw new Error("mind_invalid_person_link");
            return json(await mind().linkIdentity(args.id, args.channel, args.externalId));
          }
          if (!args.displayName) throw new Error("mind_display_name_required");
          return json(await mind().upsertPerson({ id: args.id, displayName: args.displayName, relationship: args.relationship, notes: args.notes, channel: args.channel, externalId: args.externalId }));
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "mind_commitment",
      replay: "unsafe", callers: ["tools"] as const,
      description: "管理 MindDO 跨会话承诺/待办（创建、列表、完成、取消）。",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("create"), Type.Literal("complete"), Type.Literal("cancel")]),
        id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
        detail: Type.Optional(Type.String({ maxLength: 2000 })),
        dueAt: Type.Optional(Type.String({ maxLength: 64 })),
        personId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await guard(api, ctx);
          if (args.action === "list") return json(await mind().listCommitments("active"));
          if (args.action === "create") {
            if (!args.title) throw new Error("mind_title_required");
            const dueMs = args.dueAt ? parseMemoryTime(args.dueAt, "dueAt") * 1000 : null;
            return json(await mind().createCommitment({ title: args.title, detail: args.detail, dueAt: dueMs, thread: caller.thread, personId: args.personId ?? null }));
          }
          if (!args.id) throw new Error("mind_id_required");
          const row = await mind().updateCommitmentStatus(args.id, args.action === "complete" ? "done" : "cancelled");
          if (!row) throw new Error("mind_commitment_not_found");
          return json(row);
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "mind_inbox",
      replay: "unsafe", callers: ["tools"] as const,
      description: "查看并确认/忽略来自外部对话转达给主人的外部收件箱消息。",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("ack"), Type.Literal("dismiss")]),
        id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          await guard(api, ctx);
          if (args.action === "list") return json(await mind().listInbox("unread"));
          if (!args.id) throw new Error("mind_id_required");
          const item = await mind().decideInbox(args.id, args.action === "ack" ? "acked" : "dismissed");
          if (!item) throw new Error("mind_inbox_not_found");
          return json(item);
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "propose_action",
      replay: "unsafe", callers: ["tools"] as const,
      description: "提交一个需要主人确认的 Tier 2 高影响动作提案（ActionProposal），等待主人在管理台或对话中批准。",
      parameters: Type.Object({
        action: Type.String({ minLength: 1, maxLength: 80 }),
        summary: Type.String({ minLength: 1, maxLength: 600 }),
        payload: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await guard(api, ctx);
          return json(await mind().createProposal({ tier: 2, action: args.action, summary: args.summary, payload: args.payload ?? {}, sourceThread: caller.thread }));
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "proposal_list",
      replay: "safe", callers: ["tools"] as const,
      description: "列出待审批或历史 Tier 2 动作提案（ActionProposal）。",
      parameters: Type.Object({
        status: Type.Optional(Type.Union([Type.Literal("pending"), Type.Literal("approved"), Type.Literal("rejected"), Type.Literal("executed"), Type.Literal("expired")])),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          await guard(api, ctx);
          return json(await mind().listProposals(args.status));
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "proposal_decide",
      replay: "unsafe", callers: ["tools"] as const,
      description: "批准或拒绝一条待处理 ActionProposal（仅限主人交互回合）。",
      parameters: Type.Object({
        id: Type.String({ minLength: 1, maxLength: 64 }),
        decision: Type.Union([Type.Literal("approved"), Type.Literal("rejected")]),
        note: Type.Optional(Type.String({ maxLength: 400 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await guard(api, ctx);
          if (!caller.interactive) throw new Error("proposal_requires_owner_interactive");
          const row = await mind().decideProposal(args.id, args.decision, args.note ? { note: args.note } : undefined, { notifyThread: false });
          if (!row) throw new Error("proposal_not_found_or_settled");
          return json(row);
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
  ];
}

export function createMindExtension(
  mind: () => DurableObjectStub<MindDO>,
  allowed: (api: ToolExecutionApi, ctx: Context) => Promise<MindOwnerCaller | undefined>,
  recallCaller?: (api: ToolExecutionApi, ctx: Context) => Promise<MindRecallCaller | undefined>,
) {
  return defineExtension({
    name: "cs.mind",
    namespace: { name: "mind", description: "MindDO unified memory, people, commitments, inbox, and Tier 2 proposals" },
    tools: createMindOwnerTools(mind, allowed, recallCaller),
  });
}

export type MailReplySender = (draft: { from: string; to: string; subject: string; text: string; replyToId?: string; idempotencyKey: string }) => Promise<{ status: string; id: string }>;

export function createMindExternalTools(
  mind: () => DurableObjectStub<MindDO>,
  externalCaller: (api: ToolExecutionApi, ctx: Context) => Promise<MindExternalCaller | undefined>,
  sendThreadMail?: MailReplySender,
) {
  return [
    defineTool({
      name: "external_action",
      replay: "unsafe",
      callers: ["model"] as const,
      description: "仅外部受限回合可用：action='note' 为当前外部联系人记观察笔记（传 text≤1000）；action='relay' 向主人外部收件箱转达摘要（传 summary≤600）；action='mail_reply' 以 Joule 邮箱回复当前外部来信会话（仅邮箱回合可用，传 text≤20000、可选 subject，自动脱敏并汇总主人）。",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("note"), Type.Literal("relay"), Type.Literal("mail_reply")]),
        text: Type.Optional(Type.String({ minLength: 1, maxLength: 20000 })),
        summary: Type.Optional(Type.String({ minLength: 1, maxLength: 600 })),
        subject: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await externalCaller(api, ctx);
          if (!caller) throw new Error("mind_external_denied");
          if (args.action === "note") {
            if (!args.text || args.text.length > 1000) throw new Error("mind_invalid_note_text");
            const person = await mind().ensureExternalPerson(caller.channel, caller.senderId, caller.senderLabel);
            const rec = await mind().remember({
              domain: "person",
              visibility: "shared_with_person",
              trust: "external_unverified",
              text: args.text,
              subjectPersonId: person.id,
              sourceThread: caller.thread,
              author: `${caller.channel}:${caller.senderId}`,
            });
            return json({ status: "noted", id: rec.id, personId: person.id });
          }
          if (args.action === "relay") {
            if (!args.summary) throw new Error("mind_invalid_relay_summary");
            const item = await mind().enqueueInbox({
              channel: caller.channel,
              sourceThread: caller.thread,
              senderId: caller.senderId,
              senderLabel: caller.senderLabel,
              summary: args.summary,
            });
            return json({ status: "queued_for_owner", id: item.id });
          }
          if (!sendThreadMail || caller.channel !== "email" || !caller.mailbox || !caller.senderId) throw new Error("mail_thread_reply_denied");
          if (!args.text) throw new Error("mail_reply_text_required");
          const clean = redactInPlace(args.text).text;
          const rawSubj = args.subject?.trim() || (caller.subject ? `Re: ${caller.subject.replace(/^re:\s*/i, "")}` : "Re: 消息回复");
          const subj = redactInPlace(rawSubj).text.slice(0, 300);
          const res = await sendThreadMail({
            from: caller.mailbox,
            to: caller.senderId,
            subject: subj,
            text: clean,
            ...(caller.mailId ? { replyToId: caller.mailId } : {}),
            idempotencyKey: `ext-mail:${caller.mailId ?? caller.thread}:${api.taskId}`,
          });
          try {
            await mind().enqueueInbox({
              channel: "email",
              sourceThread: caller.thread,
              senderId: caller.senderId,
              senderLabel: caller.senderLabel,
              summary: redactInPlace(`Joule 已以 ${caller.mailbox} 身份回复 ${caller.senderId}（${subj}）：${clean}`).text.slice(0, 180),
            });
          } catch {}
          return json({ status: res.status, id: res.id });
        } catch (e) {
          return err(e instanceof Error ? e.message : args.action === "mail_reply" ? "mail_reply_failed" : "mind_failed");
        }
      },
    }),
  ];
}
