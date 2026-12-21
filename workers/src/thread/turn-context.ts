import type { Context } from "@earendil-works/chord/context";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { LiveDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseSteps, isExternalIsolated, type PolicyPrincipal } from "../auth/policy";
import { formatExternalTurnCapabilities, isCapabilityEnabled, type ToolPolicyConfig } from "../auth/tool-policy";
import { recallMedia, recentGroupAmbientContext } from "../context";
import type { Env } from "../env";
import { isOwnerActor } from "../identity";
import type { MindProjection } from "../mind/types";
import { ownerIds, scopeOf } from "../policy";
import { attachTurnContext, escapeTurnContextTags, EVENT_TURN_IDENTITY, formatTurnTime, renderTurnContext, subagentTurnIdentity, turnIdentity, wrapUntrustedExternalMessage } from "../prompt";
import { replyGuardEnabled, type Settings } from "../settings";
import { formatTurnStepsContext, loadActiveThreadSteps } from "../tools/steps";
import { externalScopeOf, isExternalUntrustedRow, isLifecycleSubagentReport, isWeb, parseMailMeta, subagentIdOfReport, targetOf, type InboundRow } from "./model";

export const EMPTY_SELF_NOTE = "（自我设定已清空）";
export const EMPTY_OWNER_NOTE = "（主人画像已清空）";
export const EMPTY_COMMITMENTS_NOTE = "（当前无待履约承诺，此前列出的承诺均已办结或取消）";
export const EMPTY_INBOX_NOTE = "（未读外部收件箱已全部处理完毕）";

const EXTERNAL_SPEAKER_REFRESH_TURNS = 6;

export interface ExternalSpeakerMindState {
  lastPerson?: string;
  seenMemoryLines: Set<string>;
  lastInjectedTurn: number;
}

export interface OwnerWindowMindState {
  turnCount: number;
  lastSpeakerKey?: string;
  lastSelf?: string;
  lastOwner?: string;
  lastCommitments?: string;
  lastInbox?: string;
  seenMemoryLines: Set<string>;
  externalSpeakers: Map<string, ExternalSpeakerMindState>;
}

export function createEmptyOwnerWindowState(): OwnerWindowMindState {
  return {
    turnCount: 0,
    seenMemoryLines: new Set<string>(),
    externalSpeakers: new Map<string, ExternalSpeakerMindState>(),
  };
}

export function speakerKeyOfRow(
  env: { QQ_OWNER?: string },
  row: Pick<InboundRow, "kind" | "reply_channel" | "chat_kind" | "user_id" | "mail_meta">,
): string {
  if (!isExternalUntrustedRow(env, row)) return "owner";
  const mail = parseMailMeta(row);
  if (mail) return `email:${mail.sender.trim().toLowerCase()}`;
  if (row.chat_kind === "group" && ownerIds(env).includes(row.user_id)) return "owner_in_group";
  return `qq:${row.user_id.trim()}`;
}

function extractRenderedTag(block: string, tag: string): string | undefined {
  const open = `<${tag}>\n`;
  const close = `\n</${tag}>`;
  const start = block.indexOf(open);
  if (start < 0) return undefined;
  const bodyStart = start + open.length;
  const end = block.indexOf(close, bodyStart);
  if (end < 0) return undefined;
  return block.slice(bodyStart, end);
}

export function absorbTurnContextBlock(state: OwnerWindowMindState, speakerKey: string, block: string): void {
  state.turnCount += 1;
  state.lastSpeakerKey = speakerKey;
  if (!block) return;
  const selfVal = extractRenderedTag(block, "mind-self");
  if (selfVal !== undefined) state.lastSelf = selfVal;

  if (speakerKey === "owner") {
    const ownerVal = extractRenderedTag(block, "mind-owner");
    if (ownerVal !== undefined) state.lastOwner = ownerVal;
    const comVal = extractRenderedTag(block, "mind-commitments");
    if (comVal !== undefined) state.lastCommitments = comVal;
    const inboxVal = extractRenderedTag(block, "external-inbox");
    if (inboxVal !== undefined) state.lastInbox = inboxVal;
    const memVal = extractRenderedTag(block, "mind-memory");
    if (memVal !== undefined) {
      for (const line of memVal.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) state.seenMemoryLines.add(trimmed);
      }
    }
    return;
  }

  if (speakerKey === "owner_in_group") return;

  const personVal = extractRenderedTag(block, "mind-person");
  const memVal = extractRenderedTag(block, "mind-memory");
  if (personVal !== undefined || memVal !== undefined) {
    const entry = state.externalSpeakers.get(speakerKey) ?? {
      seenMemoryLines: new Set<string>(),
      lastInjectedTurn: state.turnCount,
    };
    if (personVal !== undefined) {
      entry.lastPerson = personVal;
      entry.lastInjectedTurn = state.turnCount;
    }
    if (memVal !== undefined) {
      for (const line of memVal.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) entry.seenMemoryLines.add(trimmed);
      }
      entry.lastInjectedTurn = state.turnCount;
    }
    state.externalSpeakers.set(speakerKey, entry);
  }
}

export function absorbOwnerTurnContextBlock(state: OwnerWindowMindState, block: string): void {
  absorbTurnContextBlock(state, "owner", block);
}

function diffStatefulSection(current: string | undefined, previous: string | undefined, emptyNote: string): { emitted?: string; nextLast?: string } {
  const curEscaped = current ? escapeTurnContextTags(current) : "";
  const prevEffective = previous === emptyNote ? "" : previous;
  if (prevEffective === undefined) {
    return current ? { emitted: current, nextLast: curEscaped } : { nextLast: undefined };
  }
  if (curEscaped !== prevEffective) {
    const emitted = current || emptyNote;
    return { emitted, nextLast: curEscaped || emptyNote };
  }
  return { nextLast: previous };
}

export function diffTurnProjection(
  proj: MindProjection | undefined,
  speakerKey: string,
  state: OwnerWindowMindState,
): Pick<MindProjection, "selfText" | "ownerText" | "personText" | "memoryText" | "commitmentsText" | "inboxText"> {
  state.turnCount += 1;
  const prevSpeakerKey = state.lastSpeakerKey;
  state.lastSpeakerKey = speakerKey;
  if (!proj) return {};

  const selfDiff = diffStatefulSection(proj.selfText, state.lastSelf, EMPTY_SELF_NOTE);
  if (selfDiff.nextLast !== undefined) state.lastSelf = selfDiff.nextLast;

  if (speakerKey === "owner") {
    const ownerDiff = diffStatefulSection(proj.ownerText, state.lastOwner, EMPTY_OWNER_NOTE);
    if (ownerDiff.nextLast !== undefined) state.lastOwner = ownerDiff.nextLast;

    const comDiff = diffStatefulSection(proj.commitmentsText, state.lastCommitments, EMPTY_COMMITMENTS_NOTE);
    if (comDiff.nextLast !== undefined) state.lastCommitments = comDiff.nextLast;

    const inboxDiff = diffStatefulSection(proj.inboxText, state.lastInbox, EMPTY_INBOX_NOTE);
    if (inboxDiff.nextLast !== undefined) state.lastInbox = inboxDiff.nextLast;

    let memoryText: string | undefined;
    if (proj.memoryText) {
      const freshLines: string[] = [];
      for (const line of proj.memoryText.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const escaped = escapeTurnContextTags(trimmed);
        if (state.seenMemoryLines.has(escaped)) continue;
        state.seenMemoryLines.add(escaped);
        freshLines.push(trimmed);
      }
      if (freshLines.length) memoryText = freshLines.join("\n");
    }

    return {
      selfText: selfDiff.emitted,
      ownerText: ownerDiff.emitted,
      memoryText,
      commitmentsText: comDiff.emitted,
      inboxText: inboxDiff.emitted,
    };
  }

  if (speakerKey === "owner_in_group") {
    return { selfText: selfDiff.emitted };
  }

  const speakerChanged = prevSpeakerKey !== speakerKey;
  const existing = state.externalSpeakers.get(speakerKey);
  const entry: ExternalSpeakerMindState = existing ?? {
    seenMemoryLines: new Set<string>(),
    lastInjectedTurn: 0,
  };
  const staleSinceSwitch = speakerChanged && (!existing || state.turnCount - entry.lastInjectedTurn > EXTERNAL_SPEAKER_REFRESH_TURNS);

  let personText: string | undefined;
  if (proj.personText) {
    const escapedPerson = escapeTurnContextTags(proj.personText);
    if (entry.lastPerson === undefined || entry.lastPerson !== escapedPerson || staleSinceSwitch) {
      personText = proj.personText;
      entry.lastPerson = escapedPerson;
      entry.lastInjectedTurn = state.turnCount;
    }
  }

  let memoryText: string | undefined;
  if (proj.memoryText) {
    const freshLines: string[] = [];
    for (const line of proj.memoryText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const escaped = escapeTurnContextTags(trimmed);
      if (!staleSinceSwitch && (entry.seenMemoryLines.has(escaped) || state.seenMemoryLines.has(escaped))) continue;
      if (staleSinceSwitch && state.seenMemoryLines.has(escaped) && trimmed.startsWith("- [self/")) continue;
      entry.seenMemoryLines.add(escaped);
      freshLines.push(trimmed);
    }
    if (freshLines.length) {
      memoryText = freshLines.join("\n");
      entry.lastInjectedTurn = state.turnCount;
    }
  }

  if (personText || memoryText || existing) {
    state.externalSpeakers.set(speakerKey, entry);
  }

  return {
    selfText: selfDiff.emitted,
    personText,
    memoryText,
  };
}

export function diffOwnerProjection(
  proj: MindProjection | undefined,
  state: OwnerWindowMindState,
): Pick<MindProjection, "selfText" | "ownerText" | "memoryText" | "commitmentsText" | "inboxText"> {
  const res = diffTurnProjection(proj, "owner", state);
  return {
    selfText: res.selfText,
    ownerText: res.ownerText,
    memoryText: res.memoryText,
    commitmentsText: res.commitmentsText,
    inboxText: res.inboxText,
  };
}

export interface TurnContextDeps {
  env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; namespace(): Promise<string>; sessionGeneration(): Promise<number>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>; loadSettings(): Promise<Settings>;
  loadToolPolicy(fresh?: boolean): Promise<ToolPolicyConfig>; onSearchAllowed?: (allowed: boolean) => void;
}

export async function turnContextSections(
  deps: TurnContextDeps,
  row: InboundRow,
  policy?: ToolPolicyConfig,
  windowState?: OwnerWindowMindState,
): Promise<{ key: string; value?: string }[]> {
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
  const speakerKey = speakerKeyOfRow(deps.env, row);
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
  const [activeSteps, turnMedia, groupContext, mindProjection] = await Promise.all([
    principal && canUseSteps(principal, activePolicy) && row.session_generation === generation ? loadActiveThreadSteps(deps.ctx.storage, generation) : Promise.resolve(undefined),
    formatTurnMedia(),
    (async (): Promise<string | undefined> => {
      if (isWeb(row) || mail || row.kind !== "message" || row.chat_kind !== "group" || !row.chat_id || !row.platform_message_id) {
        return undefined;
      }
      if (principal?.domain === "external" && !isCapabilityEnabled(activePolicy, "external", "qq_read")) {
        return undefined;
      }
      return recentGroupAmbientContext(deps.database, {
        groupId: row.chat_id,
        currentInboundKey: row.message_id,
        currentPlatformMessageId: row.platform_message_id,
        receivedAt: row.received_at,
        sessionGeneration: row.session_generation,
      }).catch(() => undefined);
    })(),
    deps.env.MIND ? deps.env.MIND.getByName("main").projectContext(
      isUntrustedExternal
        ? { kind: "external", thread: "owner", channel: mail ? "email" : "qq", senderId: speakerKey === "owner_in_group" ? undefined : row.user_id }
        : { kind: "owner", thread: "owner" },
    ).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  if (deps.env.MIND) {
    const channel = mail ? "email" : row.kind === "schedule" ? "system" : isWeb(row) ? "web" : "qq";
    const convKey = isUntrustedExternal ? externalScopeOf(row) : "owner";
    const convTitle = isUntrustedExternal ? (row.scope_name || row.nickname || convKey) : "owner";
    deps.ctx.waitUntil(deps.env.MIND.getByName("main").touchConversation(convKey, channel, convTitle, isUntrustedExternal ? mindProjection?.resolvedPersonId : undefined).catch(() => {}));
  }
  const effectiveMind = windowState
    ? diffTurnProjection(mindProjection, speakerKey, windowState)
    : mindProjection;
  return [
    { key: "turn-identity", value: identity },
    { key: "time", value: formatTurnTime(row.received_at) },
    { key: "turn-media", value: turnMedia },
    { key: "group-context", value: groupContext },
    { key: "mind-self", value: effectiveMind?.selfText },
    { key: "mind-owner", value: effectiveMind?.ownerText },
    { key: "mind-person", value: effectiveMind?.personText },
    { key: "mind-memory", value: effectiveMind?.memoryText },
    { key: "mind-commitments", value: effectiveMind?.commitmentsText },
    { key: "external-inbox", value: effectiveMind?.inboxText },
    { key: "turn-steps", value: activeSteps ? formatTurnStepsContext(activeSteps) : undefined },
  ];
}

export type PreparedTurnContext = { row?: InboundRow; principal?: PolicyPrincipal; policy: ToolPolicyConfig };

type MatchedInboundRow = Pick<InboundRow, "message_id" | "turn_context" | "kind" | "reply_channel" | "chat_kind" | "chat_id" | "user_id" | "nickname" | "scope_name" | "mail_meta"> & {
  ts: number;
  content: string | null;
  content_type: string | null;
};

const textOfContent = (c: UserMessage["content"]) => typeof c === "string" ? c : c.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
const rowTextOf = (r: { content: string | null; content_type: string | null }) => {
  if (r.content === null) return undefined;
  if (r.content_type !== "array") return r.content;
  try { return textOfContent(JSON.parse(r.content) as UserMessage["content"]); } catch { return undefined; }
};

async function matchWindowInboundRows(
  database: DurableObjectSqliteDatabase,
  conversationId: Conversation["id"],
  messages: readonly Message[],
): Promise<Array<{ messageIndex: number; row: MatchedInboundRow }>> {
  const userTs = messages.filter(m => m.role === "user").map(m => m.timestamp);
  if (!userTs.length) return [];
  const rows = await database.all<MatchedInboundRow>(
    `SELECT i.message_id AS message_id, json_extract(e.record,'$.model[0].timestamp') AS ts, json_extract(e.record,'$.model[0].content') AS content, json_type(e.record,'$.model[0].content') AS content_type,
      i.turn_context AS turn_context, i.kind AS kind, i.reply_channel AS reply_channel, i.chat_kind AS chat_kind, i.chat_id AS chat_id,
      i.user_id AS user_id, i.nickname AS nickname, i.scope_name AS scope_name, i.mail_meta AS mail_meta
     FROM pi_entries e JOIN pi_submissions s ON s.conversation_id=e.conversation_id AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.entry')=e.id JOIN inbound i ON i.message_id=json_extract(s.record,'$.requestId')
     WHERE e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.user' AND json_extract(e.record,'$.model[0].timestamp') BETWEEN ? AND ? ORDER BY e.id ASC`,
    conversationId, Math.min(...userTs), Math.max(...userTs),
  );
  if (!rows.length) return [];
  const matched: Array<{ messageIndex: number; row: MatchedInboundRow }> = [];
  let cursor = 0;
  for (let mIdx = 0; mIdx < messages.length; mIdx++) {
    const m = messages[mIdx]!;
    if (m.role !== "user") continue;
    const raw = textOfContent(m.content);
    const idx = rows.findIndex((r, i) => i >= cursor && Number(r.ts) === m.timestamp && rowTextOf(r) === raw);
    if (idx < 0) continue;
    cursor = idx + 1;
    matched.push({ messageIndex: mIdx, row: rows[idx]! });
  }
  return matched;
}

export async function prepareTurnContexts(
  deps: TurnContextDeps,
  harness: Harness,
  read: Pick<Harness, "snapshot">,
  conversationId: Conversation["id"],
  callContext: Context,
  activeMessages?: readonly Message[],
): Promise<PreparedTurnContext | undefined> {
  const live = await read.snapshot(LiveDoc, conversationId, callContext), keys: string[] = [];
  if (!live?.run?.inputs.length) return undefined;
  for (const id of live.run.inputs) { const r = await (await harness.submission(id, callContext))?.status(callContext); if (r?.requestId) keys.push(r.requestId); }
  if (!keys.length) return undefined;
  const turnId = `turn:${live.run.inputs[0]}`;
  await deps.database.transaction(async tx => { for (const key of keys) await tx.run("UPDATE inbound SET turn_id=? WHERE message_id=? OR coalesced_into=?", turnId, key, key); });
  const policy = await deps.loadToolPolicy(true);

  const pendingKeys = new Set(keys);
  const windowState = createEmptyOwnerWindowState();
  if (activeMessages?.length) {
    const matched = await matchWindowInboundRows(deps.database, conversationId, activeMessages);
    for (const { row } of matched) {
      if (pendingKeys.has(row.message_id) && row.turn_context === null) continue;
      if (row.turn_context != null) {
        absorbTurnContextBlock(windowState, speakerKeyOfRow(deps.env, row), row.turn_context);
      }
    }
  }

  for (const key of keys) {
    const row = await deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", key);
    if (row && row.turn_context === null) {
      const rendered = renderTurnContext(await turnContextSections(deps, row, policy, activeMessages ? windowState : undefined));
      await deps.database.run("UPDATE inbound SET turn_context=? WHERE message_id=? AND turn_context IS NULL", rendered, key);
    }
  }
  const activeRow = await deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", keys[keys.length - 1]!) ?? undefined;
  const activePrincipal = await deps.resolvePolicyPrincipal(activeRow, { readOnly: true });
  if (deps.onSearchAllowed) {
    deps.onSearchAllowed(Boolean(activePrincipal && !activePrincipal.inboundMail && !activePrincipal.eventTriage && isCapabilityEnabled(policy, activePrincipal.domain, "web_search")));
  }
  return { row: activeRow, principal: activePrincipal, policy };
}

export async function injectTurnContexts(
  database: DurableObjectSqliteDatabase,
  conversationId: Conversation["id"],
  messages: readonly Message[],
  env: { QQ_OWNER?: string } = {},
): Promise<{ messages: readonly Message[] } | undefined> {
  const matched = await matchWindowInboundRows(database, conversationId, messages);
  if (!matched.length) return undefined;
  const byIndex = new Map<number, MatchedInboundRow>(matched.map(x => [x.messageIndex, x.row]));

  let changed = false;
  const next = messages.map((m, mIdx) => {
    if (m.role !== "user") return m;
    const row = byIndex.get(mIdx);
    if (!row) return m;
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
    return typeof m.content === "string"
      ? { ...m, content: attachTurnContext(m.content, block) }
      : { ...m, content: [...m.content.map(p => p.type === "text" ? { ...p, text: escapeTurnContextTags(p.text) } : p), { type: "text" as const, text: block }] };
  });
  return changed ? { messages: next } : undefined;
}
