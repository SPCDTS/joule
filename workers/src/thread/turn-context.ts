import type { Context } from "@earendil-works/chord/context";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { LiveDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseSteps, type PolicyPrincipal } from "../auth/policy";
import type { Env } from "../env";
import { renderCommitmentsSection } from "../memory/render";
import { MemoryStore } from "../memory/store";
import { ownerIds } from "../policy";
import {
  attachTurnContext, escapeTurnContextTags, EVENT_TURN_IDENTITY, formatTurnTime, renderTurnContext, subagentTurnIdentity, turnIdentity,
} from "../prompt";
import { replyGuardEnabled, type Settings } from "../settings";
import { formatTurnStepsContext, loadActiveThreadSteps } from "../tools/steps";
import { isWeb, targetOf, type InboundRow } from "./model";

export interface TurnContextDeps {
  env: Env;
  ctx: DurableObjectState;
  database: DurableObjectSqliteDatabase;
  namespace(): Promise<string>;
  sessionGeneration(): Promise<number>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>;
  loadSettings(): Promise<Settings>;
}

/** 回合上下文构建与注入：把身份、时间、承诺和活跃步骤拼入待发送的用户消息，不改动持久化的原始入站文本。 */
export async function turnContextSections(deps: TurnContextDeps, row: InboundRow): Promise<{ key: string; value?: string }[]> {
  const ns = await deps.namespace();
  const owners = ownerIds(deps.env);
  const principal = await deps.resolvePolicyPrincipal(row, { readOnly: true });
  let identity: string;
  if (row.kind === "agent") {
    if (principal?.domain === "mission_continuation") {
      const channelNote = isWeb(row) ? "当前回复入口为管理台网页；" : "";
      identity = `本回合是本任务子 agent(${row.agent_from}) 主动发来的阶段通信，${channelNote}继承同一任务租约（不是外部跨会话通信）：可直接调用 subagent(message/steer/spawn)、向同任务子 agent 协调或转发文件、使用沙箱/已授权工具及记录本会话任务记忆（不可改画像、常驻规则或系统控制面），切勿提前向用户宣告暂停。`;
    } else {
      identity = "本轮为 Agent 通信，来源 agentSessionId=" + row.agent_from + "；不是 QQ 用户或 owner 输入。接收方既有 coding/MCP 能力不从来源继承。已接收附件可用 read(path) 只读，不能借此执行 bash、写文件或读取未接收的主人文件。";
    }
  } else if (row.kind === "event") {
    identity = EVENT_TURN_IDENTITY;
  } else if (row.kind === "subagent") {
    identity = subagentTurnIdentity(
      { userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name },
      owners.includes(row.user_id),
      isWeb(row),
    );
  } else {
    const remindSend = row.kind === "message" && replyGuardEnabled(await deps.loadSettings(), deps.env);
    identity = isWeb(row)
      ? "本回合来自已通过管理口令认证的网页管理员（管理台网页入口），当前会话：" + ns + "；管理员权限只作用于本会话范围。" + (remindSend ? "直接输出文字对方不可见，需要回复时请调用 send_message。" : "")
      : turnIdentity({ userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name }, owners.includes(row.user_id), remindSend);
  }
  const time = formatTurnTime(row.received_at);
  const commitments = await renderCommitmentsSection(new MemoryStore(deps.database, ns, undefined, owners));
  const generation = await deps.sessionGeneration();
  const activeSteps = principal && canUseSteps(principal) && row.session_generation === generation
    ? await loadActiveThreadSteps(deps.ctx.storage, generation)
    : undefined;
  const steps = activeSteps ? formatTurnStepsContext(activeSteps) : undefined;
  return [
    { key: "turn-identity", value: identity },
    { key: "time", value: time },
    { key: "commitments", value: commitments },
    { key: "turn-steps", value: steps },
  ];
}

export async function prepareTurnContexts(
  deps: TurnContextDeps,
  harness: Harness,
  read: Pick<Harness, "snapshot">,
  conversationId: Conversation["id"],
  callContext: Context,
): Promise<void> {
  const live = await read.snapshot(LiveDoc, conversationId, callContext);
  if (!live?.run?.inputs.length) return;
  const keys: string[] = [];
  for (const id of live.run.inputs) {
    const record = await (await harness.submission(id, callContext))?.status(callContext);
    if (record?.requestId) keys.push(record.requestId);
  }
  if (!keys.length) return;
  const turnId = `turn:${live.run.inputs[0]}`;
  await deps.database.transaction(async tx => {
    for (const key of keys) await tx.run("UPDATE inbound SET turn_id = ? WHERE message_id = ?", turnId, key);
  });
  for (const key of keys) {
    const row = await deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id = ?", key);
    if (!row || row.turn_context !== null) continue;
    const block = renderTurnContext(await turnContextSections(deps, row));
    await deps.database.run("UPDATE inbound SET turn_context = ? WHERE message_id = ? AND turn_context IS NULL", block, key);
  }
}

export async function injectTurnContexts(
  database: DurableObjectSqliteDatabase,
  conversationId: Conversation["id"],
  messages: readonly Message[],
): Promise<{ messages: readonly Message[] } | undefined> {
  const userTimestamps: number[] = [];
  for (const message of messages) {
    if (message.role === "user") userTimestamps.push(message.timestamp);
  }
  if (!userTimestamps.length) return undefined;
  const minTs = Math.min(...userTimestamps);
  const maxTs = Math.max(...userTimestamps);
  const rows = await database.all<{ ts: number; content: string | null; content_type: string | null; turn_context: string }>(
    `SELECT json_extract(e.record, '$.model[0].timestamp') AS ts,
            json_extract(e.record, '$.model[0].content') AS content,
            json_type(e.record, '$.model[0].content') AS content_type,
            i.turn_context AS turn_context
     FROM pi_entries e
     JOIN pi_submissions s ON s.conversation_id = e.conversation_id
       AND json_extract(s.record, '$.type') = 'input'
       AND json_extract(s.record, '$.entry') = e.id
     JOIN inbound i ON i.message_id = json_extract(s.record, '$.requestId')
     WHERE e.conversation_id = ?
       AND json_extract(e.record, '$.kind') = 'pi.user'
       AND i.turn_context IS NOT NULL AND i.turn_context != ''
       AND json_extract(e.record, '$.model[0].timestamp') BETWEEN ? AND ?
     ORDER BY e.id ASC`,
    conversationId, minTs, maxTs,
  );
  if (!rows.length) return undefined;
  const textOfUser = (content: UserMessage["content"]): string =>
    typeof content === "string" ? content : content.flatMap(b => (b.type === "text" ? [b.text] : [])).join("\n");
  const rowText = (row: { content: string | null; content_type: string | null }): string | undefined => {
    if (row.content === null) return undefined;
    if (row.content_type !== "array") return row.content;
    try {
      return textOfUser(JSON.parse(row.content) as UserMessage["content"]);
    } catch {
      return undefined;
    }
  };
  let cursor = 0;
  let changed = false;
  const next = messages.map(message => {
    if (message.role !== "user") return message;
    const rawText = textOfUser(message.content);
    let matchedIndex = -1;
    for (let i = cursor; i < rows.length; i++) {
      const row = rows[i]!;
      if (Number(row.ts) === message.timestamp && rowText(row) === rawText) {
        matchedIndex = i;
        break;
      }
    }
    if (matchedIndex < 0) return message;
    cursor = matchedIndex + 1;
    const block = rows[matchedIndex]!.turn_context;
    changed = true;
    if (typeof message.content === "string") {
      return { ...message, content: attachTurnContext(message.content, block) };
    }
    const blocks = message.content.map(part => part.type === "text" ? { ...part, text: escapeTurnContextTags(part.text) } : part);
    return { ...message, content: [...blocks, { type: "text" as const, text: block }] };
  });
  return changed ? { messages: next } : undefined;
}
