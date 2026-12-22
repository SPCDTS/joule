import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { parseMemoryTime, parseValidityTimeMs } from "../memory/types";
import { redactInPlace } from "../shared/redact";
import type { MindDO } from "./do";
import {
  MIND_MEMORY_TEXT_MAX,
  MIND_OWNER_SUMMARY_MAX,
  MIND_SELF_PERSONA_MAX,
  MIND_SUBJECT_MAX,
} from "./types";

const strict = { additionalProperties: false } as const;
const json = (v: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(v) }] });
const err = (msg: string) => ({ isError: true as const, output: [{ type: "text" as const, text: msg }] });

export type MindOwnerCaller = { thread: string; actor: string; interactive: boolean };
export type MindExternalCaller = { thread: string; channel: "qq" | "email"; senderId: string; senderLabel: string; mailbox?: string; mailId?: string; subject?: string };
export type MindRecallCaller = { mode: "owner" } | { mode: "external"; channel: "qq" | "email"; senderId: string };
export type MindAuditFn = (kind: "memory_recall" | "memory_write", detail: Record<string, unknown>) => Promise<unknown>;
export type ExternalOutboundPrivacyGuard = (caller: MindExternalCaller, draftText: string, api: ToolExecutionApi, ctx: Context) => Promise<{ allow: true } | { allow: false; reason: string }>;

const parseOptionalValidityBound = (raw: string | undefined, bound: "from" | "until", field: string): number | null | undefined => {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return parseValidityTimeMs(trimmed, bound, field);
};

export function createMindOwnerTools(
  mind: () => DurableObjectStub<MindDO>,
  allowed: (api: ToolExecutionApi, ctx: Context) => Promise<MindOwnerCaller | undefined>,
  recallCaller?: (api: ToolExecutionApi, ctx: Context) => Promise<MindRecallCaller | undefined>,
  audit?: MindAuditFn,
) {
  const recordAudit = (kind: "memory_recall" | "memory_write", detail: Record<string, unknown>) => {
    if (!audit) return;
    void Promise.resolve(audit(kind, detail)).catch(() => {});
  };
  const guard = async (api: ToolExecutionApi, ctx: Context) => {
    const c = await allowed(api, ctx);
    if (!c) throw new Error("mind_denied");
    return c;
  };
  return [
    defineTool({
      name: "mind_remember",
      replay: "unsafe", callers: ["tools"] as const,
      description: "写入或更新 MindDO 记忆（按 domain 与可选 subject 标明归属主体；有时效限制的事项须传 validFrom/validUntil，格式为北京时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm，更新时传空串可清空；传 id 原地修改，或传 supersedesId 替代旧记忆且不触发永久禁抽墓碑）。",
      parameters: Type.Object({
        id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        text: Type.String({ minLength: 1, maxLength: MIND_MEMORY_TEXT_MAX }),
        domain: Type.Union([Type.Literal("self"), Type.Literal("owner"), Type.Literal("person"), Type.Literal("world"), Type.Literal("project")]),
        subject: Type.Optional(Type.String({ maxLength: MIND_SUBJECT_MAX })),
        visibility: Type.Optional(Type.Union([Type.Literal("owner_private"), Type.Literal("shared_with_person"), Type.Literal("public_self")])),
        personId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        validFrom: Type.Optional(Type.String({ maxLength: 32 })),
        validUntil: Type.Optional(Type.String({ maxLength: 32 })),
        supersedesId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await guard(api, ctx);
          const validFrom = parseOptionalValidityBound(args.validFrom, "from", "validFrom");
          const validUntil = parseOptionalValidityBound(args.validUntil, "until", "validUntil");
          if (args.id) {
            const updated = await mind().updateMemory(args.id, {
              text: args.text,
              domain: args.domain,
              ...(args.visibility !== undefined ? { visibility: args.visibility } : {}),
              ...(args.subject !== undefined ? { subject: args.subject.trim() || null } : {}),
              ...(args.personId !== undefined ? { subjectPersonId: args.personId } : {}),
              ...(validFrom !== undefined ? { validFrom } : {}),
              ...(validUntil !== undefined ? { validUntil } : {}),
            });
            if (!updated) throw new Error("mind_memory_not_found");
            recordAudit("memory_write", { result: "ok", tool: "mind_remember", op: "update", domain: updated.domain, visibility: updated.visibility, ...(updated.subject ? { subject: updated.subject } : {}) });
            return json(updated);
          }
          const visibility = args.visibility ?? (args.personId ? "shared_with_person" : "owner_private");
          const subjectVal = args.subject?.trim();
          const created = await mind().remember({
            domain: args.domain,
            visibility,
            trust: "owner_direct",
            ...(subjectVal ? { subject: subjectVal } : {}),
            text: args.text,
            subjectPersonId: args.personId ?? null,
            sourceThread: caller.thread,
            author: caller.actor,
            ...(validFrom !== undefined && validFrom !== null ? { validFrom } : {}),
            ...(validUntil !== undefined && validUntil !== null ? { validUntil } : {}),
            ...(args.supersedesId ? { supersedesId: args.supersedesId } : {}),
          });
          recordAudit("memory_write", { result: "ok", tool: "mind_remember", op: "create", domain: created.domain, visibility: created.visibility, ...(created.subject ? { subject: created.subject } : {}) });
          return json(created);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "mind_failed";
          recordAudit("memory_write", { result: "error", tool: "mind_remember", error: msg });
          return err(msg);
        }
      },
    }),
    defineTool({
      name: "mind_recall",
      replay: "safe", callers: ["model", "tools"] as const,
      description: "在 MindDO 中检索有效记忆（支持按 domain、subject 归属主体或联系人姓名/账号自动关联；默认排除已过期条目，传 includeHistory=true 可一并检索已演进替代、合并或过期的历史记忆）。",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ maxLength: 500 })),
        domain: Type.Optional(Type.Union([Type.Literal("self"), Type.Literal("owner"), Type.Literal("person"), Type.Literal("world"), Type.Literal("project"), Type.Literal("commitment")])),
        subject: Type.Optional(Type.String({ maxLength: MIND_SUBJECT_MAX })),
        personId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        includeExternal: Type.Optional(Type.Boolean()),
        includeHistory: Type.Optional(Type.Boolean()),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          if (recallCaller) {
            const rc = await recallCaller(api, ctx);
            if (!rc) throw new Error("mind_denied");
            if (rc.mode === "external") {
              const rows = await mind().searchExternalMemories({ channel: rc.channel, senderId: rc.senderId, query: args.query, domain: args.domain, subject: args.subject, limit: args.limit });
              recordAudit("memory_recall", { result: "ok", tool: "mind_recall", mode: "external", count: rows.length });
              return json(rows);
            }
          } else {
            await guard(api, ctx);
          }
          const rows = await mind().searchMemories({
            query: args.query,
            domain: args.domain,
            subject: args.subject,
            personId: args.personId,
            includeExternalUnverified: args.includeExternal,
            includeHistory: args.includeHistory,
            limit: args.limit,
          });
          recordAudit("memory_recall", { result: "ok", tool: "mind_recall", mode: "owner", ...(args.domain ? { domain: args.domain } : {}), ...(args.subject ? { subject: args.subject } : {}), count: rows.length });
          return json(rows);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "mind_failed";
          recordAudit("memory_recall", { result: "error", tool: "mind_recall", error: msg });
          return err(msg);
        }
      },
    }),
    defineTool({
      name: "mind_forget",
      replay: "unsafe", callers: ["tools"] as const,
      description: "将 MindDO 中的记忆标记为手动遗忘（支持完整 UUID 或 8 位短 ID 前缀；自动阻止后台重抽并在下次整理时脱离旧画像重算）。",
      parameters: Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) }, strict),
      execute: async (args, api, ctx) => {
        try {
          await guard(api, ctx);
          const ok = await mind().forgetMemory(args.id);
          recordAudit("memory_write", { result: "ok", tool: "mind_forget", ok });
          return json({ ok });
        } catch (e) {
          const msg = e instanceof Error ? e.message : "mind_failed";
          recordAudit("memory_write", { result: "error", tool: "mind_forget", error: msg });
          return err(msg);
        }
      },
    }),
    defineTool({
      name: "mind_profile",
      replay: "unsafe", callers: ["tools"] as const,
      description: "读取或更新 MindDO 自我设定（self_identity）与主人画像（owner_profile）；修改仅限主人交互回合。",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("get"), Type.Literal("update_self"), Type.Literal("update_owner")]),
        name: Type.Optional(Type.String({ maxLength: 80 })),
        persona: Type.Optional(Type.String({ maxLength: MIND_SELF_PERSONA_MAX })),
        summary: Type.Optional(Type.String({ maxLength: MIND_OWNER_SUMMARY_MAX })),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await guard(api, ctx);
          if (args.action === "get") {
            const [self, owner] = await Promise.all([mind().getSelf(), mind().getOwnerProfile()]);
            return json({ self, owner });
          }
          if (!caller.interactive) throw new Error("mind_profile_requires_owner_interactive");
          if (args.action === "update_self") {
            const self = await mind().updateSelf({ name: args.name, persona: args.persona });
            recordAudit("memory_write", { result: "ok", tool: "mind_profile", op: "update_self" });
            return json(self);
          }
          const owner = await mind().updateOwnerProfile({ summary: args.summary });
          recordAudit("memory_write", { result: "ok", tool: "mind_profile", op: "update_owner" });
          return json(owner);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "mind_failed";
          recordAudit("memory_write", { result: "error", tool: "mind_profile", error: msg });
          return err(msg);
        }
      },
    }),
    defineTool({
      name: "mind_person",
      replay: "unsafe", callers: ["tools"] as const,
      description: "管理 MindDO 联系人与跨渠道身份映射（list / upsert / link / unlink / merge / delete）。",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("upsert"),
          Type.Literal("link"),
          Type.Literal("unlink"),
          Type.Literal("merge"),
          Type.Literal("delete"),
        ]),
        id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        targetPersonId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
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
            const res = await mind().linkIdentity(args.id, args.channel, args.externalId);
            recordAudit("memory_write", { result: "ok", tool: "mind_person", op: "link" });
            return json(res);
          }
          if (args.action === "unlink") {
            if (!args.id || !args.channel || !args.externalId) throw new Error("mind_invalid_person_unlink");
            const ok = await mind().unlinkIdentity(args.id, args.channel, args.externalId);
            recordAudit("memory_write", { result: "ok", tool: "mind_person", op: "unlink", ok });
            return json({ ok });
          }
          if (args.action === "delete") {
            if (!args.id) throw new Error("mind_id_required");
            const ok = await mind().deletePerson(args.id);
            recordAudit("memory_write", { result: "ok", tool: "mind_person", op: "delete", ok });
            return json({ ok });
          }
          if (args.action === "merge") {
            if (!args.id || !args.targetPersonId) throw new Error("mind_invalid_person_merge");
            const merged = await mind().mergePeople(args.id, args.targetPersonId);
            recordAudit("memory_write", { result: "ok", tool: "mind_person", op: "merge" });
            return json(merged);
          }
          if (!args.displayName) throw new Error("mind_display_name_required");
          const saved = await mind().upsertPerson({ id: args.id, displayName: args.displayName, relationship: args.relationship, notes: args.notes, channel: args.channel, externalId: args.externalId });
          recordAudit("memory_write", { result: "ok", tool: "mind_person", op: "upsert" });
          return json(saved);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "mind_failed";
          recordAudit("memory_write", { result: "error", tool: "mind_person", error: msg });
          return err(msg);
        }
      },
    }),
    defineTool({
      name: "mind_commitment",
      replay: "unsafe", callers: ["tools"] as const,
      description: "管理 MindDO 承诺与待办（list / create / update / complete / cancel / reopen；id 支持完整 UUID 或上下文中的 #8位短ID）。",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("create"),
          Type.Literal("update"),
          Type.Literal("complete"),
          Type.Literal("cancel"),
          Type.Literal("reopen"),
        ]),
        id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
        detail: Type.Optional(Type.String({ maxLength: 2000 })),
        dueAt: Type.Optional(Type.String({ maxLength: 64 })),
        personId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        status: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("done"), Type.Literal("cancelled")])),
      }, strict),
      execute: async (args, api, ctx) => {
        try {
          const caller = await guard(api, ctx);
          if (args.action === "list") return json(await mind().listCommitments(args.status ?? "active"));
          if (args.action === "create") {
            if (!args.title) throw new Error("mind_title_required");
            const dueMs = args.dueAt ? parseMemoryTime(args.dueAt, "dueAt") * 1000 : null;
            const created = await mind().createCommitment({ title: args.title, detail: args.detail, dueAt: dueMs, thread: caller.thread, personId: args.personId ?? null });
            recordAudit("memory_write", { result: "ok", tool: "mind_commitment", op: "create" });
            return json(created);
          }
          if (!args.id) throw new Error("mind_id_required");
          if (args.action === "update") {
            const duePatch = args.dueAt === undefined ? undefined : args.dueAt === "" ? null : parseMemoryTime(args.dueAt, "dueAt") * 1000;
            const row = await mind().updateCommitment(args.id, {
              ...(args.title !== undefined ? { title: args.title } : {}),
              ...(args.detail !== undefined ? { detail: args.detail } : {}),
              ...(duePatch !== undefined ? { dueAt: duePatch } : {}),
              ...(args.status !== undefined ? { status: args.status } : {}),
            });
            if (!row) throw new Error("mind_commitment_not_found");
            recordAudit("memory_write", { result: "ok", tool: "mind_commitment", op: "update" });
            return json(row);
          }
          const targetStatus = args.action === "complete" ? "done" : args.action === "reopen" ? "active" : "cancelled";
          const row = await mind().updateCommitmentStatus(args.id, targetStatus);
          if (!row) throw new Error("mind_commitment_not_found");
          recordAudit("memory_write", { result: "ok", tool: "mind_commitment", op: args.action });
          return json(row);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "mind_failed";
          recordAudit("memory_write", { result: "error", tool: "mind_commitment", error: msg });
          return err(msg);
        }
      },
    }),
    defineTool({
      name: "mind_inbox",
      replay: "unsafe", callers: ["tools"] as const,
      description: "查看并确认/忽略外部对话转达给主人的外部收件箱消息（id 支持完整 UUID 或 #8位短ID）。",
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
          recordAudit("memory_write", { result: "ok", tool: "mind_inbox", op: args.action });
          return json(item);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "mind_failed";
          recordAudit("memory_write", { result: "error", tool: "mind_inbox", error: msg });
          return err(msg);
        }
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
  audit?: MindAuditFn,
) {
  return defineExtension({
    name: "cs.mind",
    namespace: { name: "mind", description: "MindDO unified memory, profile, people, commitments, inbox, and Tier 2 proposals" },
    tools: createMindOwnerTools(mind, allowed, recallCaller, audit),
  });
}

export type MailReplySender = (draft: { from: string; to: string; subject: string; text: string; replyToId?: string; idempotencyKey: string }) => Promise<{ status: string; id: string }>;

export function createMindExternalTools(
  mind: () => DurableObjectStub<MindDO>,
  externalCaller: (api: ToolExecutionApi, ctx: Context) => Promise<MindExternalCaller | undefined>,
  sendThreadMail?: MailReplySender,
  audit?: MindAuditFn,
  checkPrivacy?: ExternalOutboundPrivacyGuard,
) {
  const recordAudit = (detail: Record<string, unknown>) => {
    if (!audit) return;
    void Promise.resolve(audit("memory_write", detail)).catch(() => {});
  };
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
            recordAudit({ result: "ok", tool: "external_action", op: "note" });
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
            recordAudit({ result: "ok", tool: "external_action", op: "relay" });
            return json({ status: "queued_for_owner", id: item.id });
          }
          if (!sendThreadMail || caller.channel !== "email" || !caller.mailbox || !caller.senderId) throw new Error("mail_thread_reply_denied");
          if (!args.text) throw new Error("mail_reply_text_required");
          const clean = redactInPlace(args.text).text;
          const rawSubj = args.subject?.trim() || (caller.subject ? `Re: ${caller.subject.replace(/^re:\s*/i, "")}` : "Re: 消息回复");
          const subj = redactInPlace(rawSubj).text.slice(0, 300);
          if (checkPrivacy) {
            const verdict = await checkPrivacy(caller, `${subj}\n${clean}`, api, ctx);
            if (!verdict.allow) {
              return err(`privacy_guard_blocked: 待发送邮件内容疑似包含主人非公开私密信息（${verdict.reason}），已拦截发送；请仅基于公开信息与来信人本人上下文重新组织得体回复。`);
            }
          }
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
          const msg = e instanceof Error ? e.message : args.action === "mail_reply" ? "mail_reply_failed" : "mind_failed";
          if (args.action !== "mail_reply") recordAudit({ result: "error", tool: "external_action", op: args.action, error: msg });
          return err(msg);
        }
      },
    }),
  ];
}
