import type { Context } from "@earendil-works/chord/context";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { LiveDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseSteps, isExternalIsolated, type PolicyPrincipal } from "../auth/policy";
import { formatExternalTurnCapabilities, isCapabilityEnabled, type ToolPolicyConfig } from "../auth/tool-policy";
import { recallMedia } from "../context";
import type { Env } from "../env";
import { isOwnerActor } from "../identity";
import { ownerIds, scopeOf } from "../policy";
import { attachTurnContext, escapeTurnContextTags, EVENT_TURN_IDENTITY, formatTurnTime, renderTurnContext, subagentTurnIdentity, turnIdentity, wrapUntrustedExternalMessage } from "../prompt";
import { replyGuardEnabled, type Settings } from "../settings";
import { formatTurnStepsContext, loadActiveThreadSteps } from "../tools/steps";
import { externalScopeOf, isExternalUntrustedRow, isLifecycleSubagentReport, isWeb, parseMailMeta, subagentIdOfReport, targetOf, type InboundRow } from "./model";

export interface TurnContextDeps {
  env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; namespace(): Promise<string>; sessionGeneration(): Promise<number>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>; loadSettings(): Promise<Settings>;
  loadToolPolicy(fresh?: boolean): Promise<ToolPolicyConfig>; onSearchAllowed?: (allowed: boolean) => void;
}
export async function turnContextSections(deps: TurnContextDeps, row: InboundRow, policy?: ToolPolicyConfig): Promise<{ key: string; value?: string }[]> {
  const ns = await deps.namespace(), owners = ownerIds(deps.env), principal = await deps.resolvePolicyPrincipal(row, { readOnly: true });
  const activePolicy = policy ?? await deps.loadToolPolicy();
  const mail = parseMailMeta(row);
  let identity: string;
  if (mail) {
    identity = `本回合来自 Joule 自有邮箱来信（收件箱：${mail.mailbox}，发件方：${mail.sender}，主题：${mail.subject || "无主题"}）。本回合处于外部通道受限模式：特权工具已锁定，仅可调用 web_page 读取公开网页或通过 external_action（action='note' / 'relay' / 'mail_reply'）记观察、转达主人或原路回信；禁止且不得对外宣称支持文件读写、沙箱脚本、联网搜索、生图、设备/MCP 或定时任务；请保持得体并避免泄露主人私密资料或凭据。`;
  } else if (row.kind === "schedule") {
    identity = "本回合是 Joule 后台自主任务（定时 / 到期承诺 / 提案续推）。可执行已授权工具（如 MindDO 记忆与承诺、沙箱、隔离子任务、只读工具、send_message）；调用 Tier 2 高影响工具时运行时会自动拦截并生成待主人审批提案。需要通知主人时调用 send_message，无需打扰则直接结束。";
  } else if (row.kind === "agent") {
    identity = `本回合是子 agent(${row.agent_from}) 的阶段通信（非最终汇报），${isWeb(row) ? "入口：管理台网页；" : ""}继承原任务租约：若包含用户关心的新阶段产出或卡点变化，可先调 send_message(final:false) 简短同步一句进度给用户，再继续协调/沙箱操作/记任务记忆（禁改画像/常驻规则或控制面），勿提前宣告结束或暂停。`
      + (principal && isExternalIsolated(principal) ? ` ${formatExternalTurnCapabilities(activePolicy)}` : "");
  } else if (row.kind === "event") {
    identity = EVENT_TURN_IDENTITY;
  } else if (row.kind === "subagent") {
    const reportSubId = subagentIdOfReport(row.message_id);
    const runningSiblings = reportSubId && !isLifecycleSubagentReport(row.message_id)
      ? await deps.database.all<{ id: string; summary: string | null }>(
        `SELECT id, summary FROM subagents
         WHERE status='running' AND revoked=0 AND id!=?
           AND COALESCE(json_extract(origin_json,'$.sourceInputId'),'')!=''
           AND json_extract(origin_json,'$.sourceInputId')=(SELECT json_extract(origin_json,'$.sourceInputId') FROM subagents WHERE id=?)
         ORDER BY created_at ASC LIMIT 8`,
        reportSubId, reportSubId,
      )
      : [];
    const siblingNote = runningSiblings.length
      ? ` 同批仍有 ${runningSiblings.length} 个并行子 agent 运行中（${runningSiblings.map(s => `${s.id}（${s.summary || "执行中"}）`).join("、")}）；若需等齐后再汇总且当前无本地工具或纠偏要做，直接空输出结束本轮继续等待（勿调 update_steps、subagent(list) 或发送中间消息）。`
      : "";
    identity = subagentTurnIdentity({ userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name }, isOwnerActor(deps.env, row.user_id, row.reply_channel), isWeb(row))
      + siblingNote
      + (principal && isExternalIsolated(principal) ? ` ${formatExternalTurnCapabilities(activePolicy)}` : "");
  } else {
    const remind = row.kind === "message" && replyGuardEnabled(await deps.loadSettings(), deps.env);
    identity = isWeb(row)
      ? "当前与你对话的是主人（入口：Web）；你拥有完整主人能力，当前会话：" + ns + "；默认答复展示在 Web，仅当主人明确要求发往 QQ 时通过 target 发送。" + (remind ? "直接输出文字对方不可见，需要回复时请调用 send_message。" : "")
      : turnIdentity({ userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name }, owners.includes(row.user_id), remind)
        + (principal?.domain === "external" ? ` ${formatExternalTurnCapabilities(activePolicy)}` : "");
  }
  const generation = await deps.sessionGeneration();
  const isUntrustedExternal = principal?.domain === "external" && row.kind !== "event";
  const formatTurnMedia = async (): Promise<string | undefined> => {
    if (isWeb(row) || mail || row.kind !== "message" || !row.platform_message_id) return undefined;
    const media = await recallMedia(deps.database, scopeOf(targetOf(row)), row.platform_message_id).catch(() => []);
    if (!media.length) return undefined;
    const id = row.platform_message_id, idJson = JSON.stringify(id);
    if (principal?.domain === "external" && !isCapabilityEnabled(activePolicy, "external", "qq_read")) {
      return `本条 QQ 消息（message_id: ${id}）包含媒体占位符；当前外部执行域已关闭图片/附件提取，请仅结合文本内容回复或请对方文字描述。`;
    }
    const images = media.filter(m => m.kind === "image").length, others = media.length - images;
    if (images > 0 && others > 0) {
      return `本条 QQ 消息（message_id: ${id}）包含 ${images} 张图片与 ${others} 个附件。查看图片请直接调用 qq_read(kind="image", message_id=${idJson})，读取附件请调用 qq_read(kind="attachment", message_id=${idJson})（多件可传 ordinal）。`;
    }
    if (images > 0) {
      return `本条 QQ 消息（message_id: ${id}）包含 ${images} 张图片。如需查看图片内容，请直接调用 qq_read(kind="image", message_id=${idJson})${images > 1 ? "（可传 ordinal 指定第几张）" : ""}，不要直接回复看不到图片。`;
    }
    return `本条 QQ 消息（message_id: ${id}）包含 ${others} 个附件。如需读取附件，请直接调用 qq_read(kind="attachment", message_id=${idJson})${others > 1 ? "（可传 ordinal 指定第几个）" : ""}。`;
  };
  const [activeSteps, turnMedia, mindProjection] = await Promise.all([
    principal && canUseSteps(principal, activePolicy) && row.session_generation === generation ? loadActiveThreadSteps(deps.ctx.storage, generation) : Promise.resolve(undefined),
    formatTurnMedia(),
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
    { key: "turn-media", value: turnMedia },
    { key: "mind-self", value: mindProjection?.selfText },
    { key: "mind-owner", value: mindProjection?.ownerText },
    { key: "mind-person", value: mindProjection?.personText },
    { key: "mind-memory", value: mindProjection?.memoryText },
    { key: "mind-commitments", value: mindProjection?.commitmentsText },
    { key: "external-inbox", value: mindProjection?.inboxText },
    { key: "turn-steps", value: activeSteps ? formatTurnStepsContext(activeSteps) : undefined },
  ];
}
export type PreparedTurnContext = { row?: InboundRow; principal?: PolicyPrincipal; policy: ToolPolicyConfig };

export async function prepareTurnContexts(deps: TurnContextDeps, harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], callContext: Context): Promise<PreparedTurnContext | undefined> {
  const live = await read.snapshot(LiveDoc, conversationId, callContext), keys: string[] = [];
  if (!live?.run?.inputs.length) return undefined;
  for (const id of live.run.inputs) { const r = await (await harness.submission(id, callContext))?.status(callContext); if (r?.requestId) keys.push(r.requestId); }
  if (!keys.length) return undefined;
  const turnId = `turn:${live.run.inputs[0]}`;
  await deps.database.transaction(async tx => { for (const key of keys) await tx.run("UPDATE inbound SET turn_id=? WHERE message_id=? OR coalesced_into=?", turnId, key, key); });
  const policy = await deps.loadToolPolicy(true);
  for (const key of keys) {
    const row = await deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", key);
    if (row && row.turn_context === null) await deps.database.run("UPDATE inbound SET turn_context=? WHERE message_id=? AND turn_context IS NULL", renderTurnContext(await turnContextSections(deps, row, policy)), key);
  }
  const activeRow = await deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", keys[keys.length - 1]!) ?? undefined;
  const activePrincipal = await deps.resolvePolicyPrincipal(activeRow, { readOnly: true });
  if (deps.onSearchAllowed) {
    deps.onSearchAllowed(Boolean(activePrincipal && !activePrincipal.inboundMail && !activePrincipal.eventTriage && isCapabilityEnabled(policy, activePrincipal.domain, "web_search")));
  }
  return { row: activeRow, principal: activePrincipal, policy };
}
type MatchedInboundRow = Pick<InboundRow, "turn_context" | "kind" | "reply_channel" | "chat_kind" | "chat_id" | "user_id" | "nickname" | "scope_name" | "mail_meta"> & {
  ts: number;
  content: string | null;
  content_type: string | null;
};

export async function injectTurnContexts(
  database: DurableObjectSqliteDatabase,
  conversationId: Conversation["id"],
  messages: readonly Message[],
  env: { QQ_OWNER?: string } = {},
): Promise<{ messages: readonly Message[] } | undefined> {
  const userTs = messages.filter(m => m.role === "user").map(m => m.timestamp);
  if (!userTs.length) return undefined;
  const rows = await database.all<MatchedInboundRow>(
    `SELECT json_extract(e.record,'$.model[0].timestamp') AS ts, json_extract(e.record,'$.model[0].content') AS content, json_type(e.record,'$.model[0].content') AS content_type,
      i.turn_context AS turn_context, i.kind AS kind, i.reply_channel AS reply_channel, i.chat_kind AS chat_kind, i.chat_id AS chat_id,
      i.user_id AS user_id, i.nickname AS nickname, i.scope_name AS scope_name, i.mail_meta AS mail_meta
     FROM pi_entries e JOIN pi_submissions s ON s.conversation_id=e.conversation_id AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.entry')=e.id JOIN inbound i ON i.message_id=json_extract(s.record,'$.requestId')
     WHERE e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.user' AND json_extract(e.record,'$.model[0].timestamp') BETWEEN ? AND ? ORDER BY e.id ASC`,
    conversationId, Math.min(...userTs), Math.max(...userTs),
  );
  if (!rows.length) return undefined;
  const textOf = (c: UserMessage["content"]) => typeof c === "string" ? c : c.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
  const rowText = (r: { content: string | null; content_type: string | null }) => { if (r.content === null) return undefined; if (r.content_type !== "array") return r.content; try { return textOf(JSON.parse(r.content) as UserMessage["content"]); } catch { return undefined; } };
  let cursor = 0, changed = false;
  const next = messages.map(m => {
    if (m.role !== "user") return m;
    const raw = textOf(m.content), idx = rows.findIndex((r, i) => i >= cursor && Number(r.ts) === m.timestamp && rowText(r) === raw);
    if (idx < 0) return m;
    cursor = idx + 1;
    const row = rows[idx]!;
    const block = row.turn_context ?? "";
    if (isExternalUntrustedRow(env, row)) {
      const mail = parseMailMeta(row);
      const meta = {
        channel: (mail ? "email" : "qq") as "email" | "qq",
        scope: externalScopeOf(row),
        sender: mail ? (mail.senderLabel || mail.sender) : (row.nickname || row.user_id),
      };
      changed = true;
      if (typeof m.content === "string") {
        const wrapped = wrapUntrustedExternalMessage(m.content, meta);
        return { ...m, content: block ? `${wrapped}\n\n${block}` : wrapped };
      }
      const parts = m.content.map(p => p.type === "text" ? { ...p, text: wrapUntrustedExternalMessage(p.text, meta) } : p);
      return { ...m, content: block ? [...parts, { type: "text" as const, text: block }] : parts };
    }
    if (!block) return m;
    changed = true;
    return typeof m.content === "string" ? { ...m, content: attachTurnContext(m.content, block) }
      : { ...m, content: [...m.content.map(p => p.type === "text" ? { ...p, text: escapeTurnContextTags(p.text) } : p), { type: "text" as const, text: block }] };
  });
  return changed ? { messages: next } : undefined;
}
