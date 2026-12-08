import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { parseMemoryTime } from "../memory/types";
import type { MindDO } from "./do";

const strict = { additionalProperties: false } as const;
const json = (v: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(v) }] });
const err = (msg: string) => ({ isError: true as const, output: [{ type: "text" as const, text: msg }] });

export type MindOwnerCaller = { thread: string; actor: string };
export type MindExternalCaller = { thread: string; channel: "qq" | "email"; senderId: string; senderLabel: string };

export function createMindOwnerTools(
  mind: () => DurableObjectStub<MindDO>,
  allowed: (api: ToolExecutionApi, ctx: Context) => Promise<MindOwnerCaller | undefined>,
) {
  const guard = async (api: ToolExecutionApi, ctx: Context) => {
    const c = await allowed(api, ctx);
    if (!c) throw new Error("mind_denied");
    return c;
  };
  return [
    defineTool({
      name: "mind_remember",
      replay: "unsafe",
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
      replay: "safe",
      description: "在 Joule 统一大脑 MindDO 中检索记忆，可按 domain 或 personId 过滤。",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ maxLength: 500 })),
        domain: Type.Optional(Type.Union([Type.Literal("self"), Type.Literal("owner"), Type.Literal("person"), Type.Literal("world"), Type.Literal("project"), Type.Literal("commitment")])),
        personId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          await guard(api, ctx);
          return json(await mind().searchMemories({ query: args.query, domain: args.domain, personId: args.personId, includeExternalUnverified: Boolean(args.personId) }));
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "mind_forget",
      replay: "unsafe",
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
      replay: "unsafe",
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
      replay: "unsafe",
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
      replay: "unsafe",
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
  ];
}

export function createMindExternalTools(
  mind: () => DurableObjectStub<MindDO>,
  externalCaller: (api: ToolExecutionApi, ctx: Context) => Promise<MindExternalCaller | undefined>,
) {
  return [
    defineTool({
      name: "note_observation",
      replay: "unsafe",
      description: "为当前外部联系人在 MindDO 记录一条仅限该联系人与本会话可见的观察笔记（external_unverified），不可读取或写入主人私有记忆。",
      parameters: Type.Object({ text: Type.String({ minLength: 1, maxLength: 1000 }) }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await externalCaller(api, ctx);
          if (!caller) throw new Error("mind_external_denied");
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
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
    defineTool({
      name: "relay_to_owner",
      replay: "unsafe",
      description: "将需要转达给主人的消息摘要投递到外部收件箱（单向投递，不返回也不泄露任何主人信息）。",
      parameters: Type.Object({ summary: Type.String({ minLength: 1, maxLength: 600 }) }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await externalCaller(api, ctx);
          if (!caller) throw new Error("mind_external_denied");
          const item = await mind().enqueueInbox({
            channel: caller.channel,
            sourceThread: caller.thread,
            senderId: caller.senderId,
            senderLabel: caller.senderLabel,
            summary: args.summary,
          });
          return json({ status: "queued_for_owner", id: item.id });
        } catch (e) { return err(e instanceof Error ? e.message : "mind_failed"); }
      },
    }),
  ];
}
