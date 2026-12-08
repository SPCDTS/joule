import type { Context } from "@earendil-works/chord/context";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { LiveDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { canUseSteps, type PolicyPrincipal } from "../auth/policy";
import type { Env } from "../env";
import { MemoryStore, renderCommitmentsSection, renderMemoryDeltasSection } from "../memory/store";
import { formatBeijingTime } from "../memory/types";
import { ownerIds } from "../policy";
import { attachTurnContext, escapeTurnContextTags, EVENT_TURN_IDENTITY, formatTurnTime, renderTurnContext, subagentTurnIdentity, turnIdentity } from "../prompt";
import { replyGuardEnabled, type Settings } from "../settings";
import { formatTurnStepsContext, loadActiveThreadSteps } from "../tools/steps";
import { isWeb, targetOf, type InboundRow } from "./model";

export interface TurnContextDeps {
  env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; namespace(): Promise<string>; sessionGeneration(): Promise<number>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>; loadSettings(): Promise<Settings>;
}
export async function turnContextSections(deps: TurnContextDeps, row: InboundRow): Promise<{ key: string; value?: string }[]> {
  const ns = await deps.namespace(), owners = ownerIds(deps.env), principal = await deps.resolvePolicyPrincipal(row, { readOnly: true });
  let identity: string;
  if (row.kind === "event") identity = EVENT_TURN_IDENTITY;
  else if (row.kind === "subagent") identity = subagentTurnIdentity({ userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name }, owners.includes(row.user_id), isWeb(row));
  else {
    const remind = row.kind === "message" && replyGuardEnabled(await deps.loadSettings(), deps.env);
    identity = isWeb(row)
      ? "当前与你对话的是主人（入口：Web）；你拥有完整主人能力，当前会话：" + ns + "；默认答复展示在 Web，仅当主人明确要求发往 QQ 时通过 target 发送。" + (remind ? "直接输出文字对方不可见，需要回复时请调用 send_message。" : "")
      : turnIdentity({ userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name }, owners.includes(row.user_id), remind);
  }
  const store = new MemoryStore(deps.database, ns, undefined, owners), generation = await deps.sessionGeneration();
  const [recentMemory, commitments, activeSteps, schedules, mindProjection] = await Promise.all([
    renderMemoryDeltasSection(store),
    renderCommitmentsSection(store),
    principal && canUseSteps(principal) && row.session_generation === generation ? loadActiveThreadSteps(deps.ctx.storage, generation) : Promise.resolve(undefined),
    ns === "owner" ? deps.env.SCHEDULE.getByName("main").list("owner").then(items => {
      const active = items.filter(s => s.status === "active" && s.next_fire_at !== null);
      return active.length ? "本会话的活跃定时任务（用 schedule 工具管理）：\n" + active.map(s => `- ${s.name}：下次 ${formatBeijingTime(s.next_fire_at!)}（北京时间）`).join("\n") : undefined;
    }).catch(() => undefined) : Promise.resolve(undefined),
    deps.env.MIND ? deps.env.MIND.getByName("main").projectContext(
      ns === "owner" ? { kind: "owner", thread: ns, queryText: row.text } : { kind: "external", thread: ns, channel: "qq", senderId: row.user_id, queryText: row.text },
    ).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  if (deps.env.MIND) {
    const channel = isWeb(row) ? "web" : "qq";
    deps.ctx.waitUntil(deps.env.MIND.getByName("main").touchConversation(ns, channel, row.scope_name || ns, mindProjection?.resolvedPersonId).catch(() => {}));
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
    { key: "recent-memory", value: recentMemory },
    { key: "commitments", value: commitments },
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
export async function injectTurnContexts(database: DurableObjectSqliteDatabase, conversationId: Conversation["id"], messages: readonly Message[]): Promise<{ messages: readonly Message[] } | undefined> {
  const userTs = messages.filter(m => m.role === "user").map(m => m.timestamp);
  if (!userTs.length) return undefined;
  const rows = await database.all<{ ts: number; content: string | null; content_type: string | null; turn_context: string }>(
    `SELECT json_extract(e.record,'$.model[0].timestamp') AS ts, json_extract(e.record,'$.model[0].content') AS content, json_type(e.record,'$.model[0].content') AS content_type, i.turn_context AS turn_context
     FROM pi_entries e JOIN pi_submissions s ON s.conversation_id=e.conversation_id AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.entry')=e.id JOIN inbound i ON i.message_id=json_extract(s.record,'$.requestId')
     WHERE e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.user' AND i.turn_context IS NOT NULL AND i.turn_context!='' AND json_extract(e.record,'$.model[0].timestamp') BETWEEN ? AND ? ORDER BY e.id ASC`,
    conversationId, Math.min(...userTs), Math.max(...userTs));
  if (!rows.length) return undefined;
  const textOf = (c: UserMessage["content"]) => typeof c === "string" ? c : c.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
  const rowText = (r: { content: string | null; content_type: string | null }) => { if (r.content === null) return undefined; if (r.content_type !== "array") return r.content; try { return textOf(JSON.parse(r.content) as UserMessage["content"]); } catch { return undefined; } };
  let cursor = 0, changed = false;
  const next = messages.map(m => {
    if (m.role !== "user") return m;
    const raw = textOf(m.content), idx = rows.findIndex((r, i) => i >= cursor && Number(r.ts) === m.timestamp && rowText(r) === raw);
    if (idx < 0) return m;
    cursor = idx + 1; changed = true; const block = rows[idx]!.turn_context;
    return typeof m.content === "string" ? { ...m, content: attachTurnContext(m.content, block) }
      : { ...m, content: [...m.content.map(p => p.type === "text" ? { ...p, text: escapeTurnContextTags(p.text) } : p), { type: "text" as const, text: block }] };
  });
  return changed ? { messages: next } : undefined;
}
