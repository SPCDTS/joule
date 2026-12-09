import type { Context } from "@earendil-works/chord/context";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { LiveDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseSteps, type PolicyPrincipal } from "../auth/policy";
import type { Env } from "../env";
import { isOwnerActor } from "../identity";
import { formatBeijingTime } from "../memory/types";
import { ownerIds } from "../policy";
import { attachTurnContext, escapeTurnContextTags, EVENT_TURN_IDENTITY, formatTurnTime, renderTurnContext, subagentTurnIdentity, turnIdentity, wrapUntrustedExternalMessage } from "../prompt";
import { replyGuardEnabled, type Settings } from "../settings";
import { formatTurnStepsContext, loadActiveThreadSteps } from "../tools/steps";
import { EXTERNAL_MAIL_TOOLS, EXTERNAL_QQ_TOOLS, externalScopeOf, isExternalUntrustedRow, isInboundMail, isWeb, parseMailMeta, targetOf, type InboundRow } from "./model";

export interface TurnContextDeps {
  env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; namespace(): Promise<string>; sessionGeneration(): Promise<number>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>; loadSettings(): Promise<Settings>;
}
export async function turnContextSections(deps: TurnContextDeps, row: InboundRow): Promise<{ key: string; value?: string }[]> {
  const ns = await deps.namespace(), owners = ownerIds(deps.env), principal = await deps.resolvePolicyPrincipal(row, { readOnly: true });
  const mail = parseMailMeta(row);
  let identity: string;
  if (mail) {
    identity = `本回合来自 Joule 自有邮箱来信（收件箱：${mail.mailbox}，发件方：${mail.sender}，主题：${mail.subject || "无主题"}）。请保持得体并避免泄露主人私密资料，可通过 note_observation、relay_to_owner 或 mail_thread_reply 处理。`;
  } else if (row.kind === "schedule") {
    identity = "本回合是 Joule 后台自主任务（定时 / 到期承诺 / 提案续推）。可执行 Tier 0/1 动作（MindDO 记忆与承诺、沙箱、只读工具、send_message）；调用 Tier 2 高影响工具时运行时会自动拦截并生成待主人审批提案。需要通知主人时调用 send_message，无需打扰则直接结束。";
  } else if (row.kind === "agent") {
    identity = `本回合是子 agent(${row.agent_from}) 的阶段通信（非最终汇报），${isWeb(row) ? "入口：管理台网页；" : ""}继承原任务租约：若包含用户关心的新阶段产出或卡点变化，可先调 send_message（不带 final）简短同步一句进度给用户，再继续协调/沙箱操作/记任务记忆（禁改画像/常驻规则或控制面），勿提前宣告结束或暂停。`;
  } else if (row.kind === "event") {
    identity = EVENT_TURN_IDENTITY;
  } else if (row.kind === "subagent") {
    identity = subagentTurnIdentity({ userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name }, isOwnerActor(deps.env, row.user_id, row.reply_channel), isWeb(row));
  } else {
    const remind = row.kind === "message" && replyGuardEnabled(await deps.loadSettings(), deps.env);
    identity = isWeb(row)
      ? "当前与你对话的是主人（入口：Web）；你拥有完整主人能力，当前会话：" + ns + "；默认答复展示在 Web，仅当主人明确要求发往 QQ 时通过 target 发送。" + (remind ? "直接输出文字对方不可见，需要回复时请调用 send_message。" : "")
      : turnIdentity({ userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name }, owners.includes(row.user_id), remind)
        + (principal?.domain === "external_untrusted" ? " 本回合处于外部通道受限模式：特权工具已锁定，仅可回复当前会话（send_message）、查阅当前会话历史（qq_context）或记观察/转达主人；回答时勿泄露主人私密信息或凭据。" : "");
  }
  const generation = await deps.sessionGeneration();
  const isUntrustedExternal = principal?.domain === "external_untrusted" && row.kind !== "event";
  const [activeSteps, schedules, mindProjection] = await Promise.all([
    principal && canUseSteps(principal) && row.session_generation === generation ? loadActiveThreadSteps(deps.ctx.storage, generation) : Promise.resolve(undefined),
    ns === "owner" && !isUntrustedExternal ? deps.env.SCHEDULE.getByName("main").list("owner").then(items => {
      const active = items.filter(s => s.status === "active" && s.next_fire_at !== null);
      return active.length ? "本会话的活跃定时任务（用 schedule 工具管理）：\n" + active.map(s => `- ${s.name}：下次 ${formatBeijingTime(s.next_fire_at!)}（北京时间）`).join("\n") : undefined;
    }).catch(() => undefined) : Promise.resolve(undefined),
    deps.env.MIND ? deps.env.MIND.getByName("main").projectContext(
      isUntrustedExternal
        ? { kind: "external", thread: "owner", channel: mail ? "email" : "qq", senderId: row.user_id, queryText: row.text }
        : { kind: "owner", thread: "owner", queryText: row.text },
    ).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  if (deps.env.MIND) {
    const channel = mail ? "email" : row.kind === "schedule" ? "system" : isWeb(row) ? "web" : "qq";
    const convKey = isUntrustedExternal ? externalScopeOf(row) : "owner";
    const convTitle = isUntrustedExternal ? (row.scope_name || row.nickname || convKey) : "owner";
    deps.ctx.waitUntil(deps.env.MIND.getByName("main").touchConversation(convKey, channel, convTitle, isUntrustedExternal ? mindProjection?.resolvedPersonId : undefined).catch(() => {}));
  }
  return [
    { key: "turn-identity", value: identity },
    { key: "time", value: formatTurnTime(row.received_at) },
    { key: "mind-self", value: mindProjection?.selfText },
    { key: "mind-owner", value: mindProjection?.ownerText },
    { key: "mind-person", value: mindProjection?.personText },
    { key: "mind-memory", value: mindProjection?.memoryText },
    { key: "mind-commitments", value: mindProjection?.commitmentsText },
    { key: "external-inbox", value: mindProjection?.inboxText },
    { key: "schedules", value: schedules },
    { key: "turn-steps", value: activeSteps ? formatTurnStepsContext(activeSteps) : undefined },
  ];
}
export async function prepareTurnContexts(deps: TurnContextDeps, harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], callContext: Context): Promise<void> {
  const live = await read.snapshot(LiveDoc, conversationId, callContext), keys: string[] = [];
  if (!live?.run?.inputs.length) return;
  for (const id of live.run.inputs) { const r = await (await harness.submission(id, callContext))?.status(callContext); if (r?.requestId) keys.push(r.requestId); }
  if (!keys.length) return;
  const turnId = `turn:${live.run.inputs[0]}`;
  await deps.database.transaction(async tx => { for (const key of keys) await tx.run("UPDATE inbound SET turn_id=? WHERE message_id=?", turnId, key); });
  for (const key of keys) {
    const row = await deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", key);
    if (row && row.turn_context === null) await deps.database.run("UPDATE inbound SET turn_context=? WHERE message_id=? AND turn_context IS NULL", renderTurnContext(await turnContextSections(deps, row)), key);
  }
}
export interface InjectTurnContextOptions {
  env: { QQ_OWNER?: string };
  currentInput?: InboundRow;
  principal?: PolicyPrincipal;
  replyGuardPrompt?: string;
}

type MatchedInboundRow = Pick<InboundRow, "message_id" | "turn_context" | "kind" | "reply_channel" | "chat_kind" | "chat_id" | "user_id" | "nickname" | "scope_name" | "mail_meta"> & {
  ts: number;
  content: string | null;
  content_type: string | null;
};

export async function injectTurnContexts(
  database: DurableObjectSqliteDatabase,
  conversationId: Conversation["id"],
  messages: readonly Message[],
  opts?: InjectTurnContextOptions,
): Promise<{ messages: readonly Message[] } | undefined> {
  const userTs = messages.filter(m => m.role === "user").map(m => m.timestamp);
  const isExternalTurn = opts?.principal?.domain === "external_untrusted" && Boolean(opts.currentInput) && opts.currentInput!.kind !== "event";
  const isAutonomousTurn = opts?.principal?.domain === "schedule_run" || opts?.currentInput?.kind === "event";
  const mode = isExternalTurn ? "external" : isAutonomousTurn ? "autonomous" : "owner";
  if (!userTs.length && mode !== "external") return undefined;

  const rows = userTs.length
    ? await database.all<MatchedInboundRow>(
        `SELECT json_extract(e.record,'$.model[0].timestamp') AS ts, json_extract(e.record,'$.model[0].content') AS content, json_type(e.record,'$.model[0].content') AS content_type,
          i.message_id AS message_id, i.turn_context AS turn_context, i.kind AS kind, i.reply_channel AS reply_channel, i.chat_kind AS chat_kind, i.chat_id AS chat_id,
          i.user_id AS user_id, i.nickname AS nickname, i.scope_name AS scope_name, i.mail_meta AS mail_meta
         FROM pi_entries e JOIN pi_submissions s ON s.conversation_id=e.conversation_id AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.entry')=e.id JOIN inbound i ON i.message_id=json_extract(s.record,'$.requestId')
         WHERE e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.user' AND json_extract(e.record,'$.model[0].timestamp') BETWEEN ? AND ? ORDER BY e.id ASC`,
        conversationId, Math.min(...userTs), Math.max(...userTs),
      )
    : [];
  const env = opts?.env ?? {};
  const textOf = (c: UserMessage["content"]) => typeof c === "string" ? c : c.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
  const rowText = (r: { content: string | null; content_type: string | null }) => { if (r.content === null) return undefined; if (r.content_type !== "array") return r.content; try { return textOf(JSON.parse(r.content) as UserMessage["content"]); } catch { return undefined; } };

  const segments: { row?: MatchedInboundRow; messages: Message[] }[] = [];
  let cursor = 0;
  for (const m of messages) {
    if (m.role === "user") {
      const raw = textOf(m.content), idx = rows.findIndex((r, i) => i >= cursor && Number(r.ts) === m.timestamp && rowText(r) === raw);
      if (idx >= 0) {
        cursor = idx + 1;
        segments.push({ row: rows[idx]!, messages: [m] });
      } else if (opts?.replyGuardPrompt && raw === opts.replyGuardPrompt && segments.length > 0) {
        segments[segments.length - 1]!.messages.push(m);
      } else {
        segments.push({ messages: [m] });
      }
    } else if (segments.length > 0) {
      segments[segments.length - 1]!.messages.push(m);
    } else {
      segments.push({ messages: [m] });
    }
  }

  const currentScope = isExternalTurn ? externalScopeOf(opts!.currentInput!) : undefined;
  const allowedTools = isExternalTurn ? (isInboundMail(opts!.currentInput!) ? EXTERNAL_MAIL_TOOLS : EXTERNAL_QQ_TOOLS) : undefined;
  let changed = false;
  const next: Message[] = [];

  for (const seg of segments) {
    const ext = seg.row !== undefined && isExternalUntrustedRow(env, seg.row);
    const keepSeg = mode === "external"
      ? Boolean(seg.row && ext && externalScopeOf(seg.row) === currentScope)
      : mode === "autonomous"
        ? !ext
        : true;
    if (!keepSeg) {
      for (const m of seg.messages) {
        if (m.role === "system") next.push(m);
        else changed = true;
      }
      continue;
    }

    const isCurrentSeg = Boolean(opts?.currentInput?.message_id && seg.row?.message_id === opts.currentInput.message_id);
    for (let i = 0; i < seg.messages.length; i++) {
      const m = seg.messages[i]!;
      if (m.role === "user" && seg.row && !seg.messages.slice(0, i).some(prev => prev.role === "user")) {
        if (mode === "owner" && ext) {
          const mail = parseMailMeta(seg.row);
          const meta = {
            channel: (mail ? "email" : "qq") as "email" | "qq",
            scope: externalScopeOf(seg.row),
            sender: mail ? (mail.senderLabel || mail.sender) : (seg.row.nickname || seg.row.user_id),
          };
          changed = true;
          next.push(typeof m.content === "string"
            ? { ...m, content: wrapUntrustedExternalMessage(m.content, meta) }
            : { ...m, content: m.content.map(p => p.type === "text" ? { ...p, text: wrapUntrustedExternalMessage(p.text, meta) } : p) });
          continue;
        }
        const block = seg.row.turn_context;
        if (block) {
          changed = true;
          next.push(typeof m.content === "string"
            ? { ...m, content: attachTurnContext(m.content, block) }
            : { ...m, content: [...m.content.map(p => p.type === "text" ? { ...p, text: escapeTurnContextTags(p.text) } : p), { type: "text" as const, text: block }] });
          continue;
        }
      }
      if (mode === "external" && m.role === "toolResult" && !isCurrentSeg && !m.isError && allowedTools && !allowedTools.has(m.toolName)) {
        changed = true;
        next.push({ ...m, content: [{ type: "text" as const, text: "[restricted tool output omitted]" }] });
        continue;
      }
      next.push(m);
    }
  }

  if (mode === "external" && !next.some(m => m.role === "user")) {
    const lastUser = [...messages].reverse().find(m => m.role === "user");
    if (lastUser) {
      changed = true;
      next.push(lastUser);
    }
  }

  return changed ? { messages: next } : undefined;
}
