import { Buffer } from "node:buffer";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { SqliteDatabase, SqliteValue } from "@earendil-works/chord/sqlite";
import { ROOT_CONVERSATION_ID, type Cursor, type EntryRecord } from "@earendil-works/pi-durable";
import { assertNoCredentials, SESSION_PATTERN } from "../communication/service";
import type { AssetRef } from "../media/repository";
import { stripTurnContext } from "../prompt";
import type { EventQuery } from "../requests/types";
import { sha256Hex } from "../shared/hash";
import { ADMIN_PAGE_SIZE } from "../shared/pagination";
import { shortSummary, type SubagentMeta } from "../subagent/model";

const CursorSchema = Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]));
export function readHistoryCursor(value?: string): Cursor | undefined {
  if (!value) return;
  if (value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid_cursor");
  let parsed: unknown; try { parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); } catch { throw new Error("invalid_cursor"); }
  if (!Check(CursorSchema, parsed)) throw new Error("invalid_cursor");
  return parsed;
}
export const historyCursor = (value: Cursor | undefined) => value && Buffer.from(JSON.stringify(value)).toString("base64url");
export function historyEntry(entry: EntryRecord, format: "history" | "chat" = "history") {
  return {
    id: Number(entry.id), kind: entry.kind, reset: entry.kind === "pi.reset",
    messages: (entry.model ?? []).map(m => {
      const raw = typeof m.content === "string" ? m.content : m.content.flatMap(b => b.type === "text" ? b.text : b.type === "thinking" ? b.thinking : b.type === "toolCall" ? (format === "chat" ? [] : [b.name + " " + JSON.stringify(b.arguments)]) : "[图片]").join("\n");
      return { role: m.role, ...("timestamp" in m ? { at: m.timestamp } : {}), text: (format === "chat" && m.role === "user" ? stripTurnContext(raw) : raw).slice(0, 16000), ...(format === "chat" && typeof m.content !== "string" ? { toolCalls: m.content.flatMap(b => b.type === "toolCall" ? [{ id: b.id, name: b.name, arguments: JSON.stringify(b.arguments).slice(0, 16000) }] : []) } : {}), ...(m.role === "toolResult" ? { toolName: m.toolName, isError: m.isError } : {}) };
    }),
    ...(entry.kind === "pi.reset" && Check(Type.Object({ label: Type.String(), at: Type.Number() }), entry.data) ? { archive: { label: entry.data.label, at: entry.data.at } } : {}),
  };
}
type ChatRow = { id: string; role: "user" | "assistant"; source: string; name: string; text: string; at: number; status: string | null; turnId: string | null; assets_json: string };
type Delta = { after: number; pending: string[] };
const root = Number(ROOT_CONVERSATION_ID), address = new RegExp(SESSION_PATTERN), hidden = "[内容已隐藏]", bounded = (expr: string) => `CASE WHEN typeof(${expr})='text' AND length(${expr})<=24000 THEN ${expr} END`;
const EVENT_RESULT_PATH: Record<string, string> = { mcp_call: "$.result", mcp_catalog: "$.status", memory_extract: "$.status", memory_recall: "$.result", memory_write: "$.result", memory_consolidate: "$.status", privacy_guard: "$.result", cloudflare_management: "$.result", web_search: "$.result", generate_image: "$.result", runtime_ops: "$.result", model_change: "$.result", media_recall: "$.result", media_send: "$.result", coding_exec: "$.result", coding_read: "$.result", coding_write: "$.result", coding_edit: "$.result", cua_pairing: "$.result", skill_runtime: "$.result", agent_send: "$.status", session_compact: "$.status" };
const MCP_SERVER_FAILURE_RESULTS = new Set(["not_started", "outcome_unknown", "remote_error", "result_rejected"]);
export function safeChatText(text: string, limit = 4000): string { try { assertNoCredentials(text); } catch { return hidden; } return text.slice(0, limit); }
function inputCard(kind: string, body: string | null, sender: string | null) {
  const name = kind === "agent" && sender && address.test(sender) ? sender : kind === "agent" ? "Agent" : kind === "subagent" ? "子 agent" : kind === "schedule" ? "定时 / 自主工作流" : "事件来源";
  let source = kind === "agent" ? "agent-in" : kind, text = body ?? hidden;
  if (body === null) return { name, source, text };
  if (kind === "agent") text = body.split("\n").slice(2).join("\n").split(/\n(?:已保存到私有对象（可用 read 或 (?:file_copy|r2_read) 读取）：|已复制到本工作区：)\n/)[0] ?? "";
  if (kind === "event") {
    if (body.startsWith("[外部事件] github ·")) source = "github"; else if (body.startsWith("[外部事件] outlook ·")) source = "outlook"; else if (body.startsWith("[外部事件] gmail ·")) source = "gmail";
    const end = body.lastIndexOf("\n[说明]"); text = end < 0 ? "外部事件已进入模型" : body.slice(0, end);
  }
  return { name, source, text: safeChatText(text) || "（无文本）" };
}
const piIndexed = new WeakSet<SqliteDatabase>();
async function ensurePiChatIndexes(db: SqliteDatabase): Promise<boolean> {
  const ready = (await db.get<{ n: number }>("SELECT count(*) n FROM sqlite_master WHERE name IN ('pi_entries','pi_submissions')"))?.n === 2;
  if (!ready) return false;
  if (!piIndexed.has(db)) {
    const idxCount = (await db.get<{ n: number }>(
      "SELECT count(*) n FROM sqlite_master WHERE type='index' AND name IN ('chat_pi_sub_entry','chat_pi_sub_answer','chat_pi_entry_kind_id','chat_pi_entry_kind_time','chat_pi_entry_agent_send')",
    ))?.n ?? 0;
    if (idxCount < 5) {
      await db.exec(`
        CREATE INDEX IF NOT EXISTS chat_pi_sub_entry ON pi_submissions(conversation_id, json_extract(record,'$.entry')) WHERE json_extract(record,'$.type')='input';
        CREATE INDEX IF NOT EXISTS chat_pi_sub_answer ON pi_submissions(conversation_id, json_extract(record,'$.answer')) WHERE json_extract(record,'$.type')='input';
        CREATE INDEX IF NOT EXISTS chat_pi_entry_kind_id ON pi_entries(conversation_id, json_extract(record,'$.kind'), id DESC);
        CREATE INDEX IF NOT EXISTS chat_pi_entry_kind_time ON pi_entries(conversation_id, json_extract(record,'$.kind'), json_extract(record,'$.model[0].timestamp') DESC, id DESC);
        CREATE INDEX IF NOT EXISTS chat_pi_entry_agent_send ON pi_entries(conversation_id, json_extract(record,'$.model[0].timestamp') DESC, id DESC) WHERE json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolName')='agent_send';
      `);
    }
    piIndexed.add(db);
  }
  return true;
}
export async function transcriptChat(
  db: SqliteDatabase,
  delta?: Delta,
  reset?: { generation: number; at: number },
  opts?: { limit?: number; preCutoffAt?: number; baseById?: Map<string, ChatRow> },
): Promise<ChatRow[]> {
  const rawLimit = opts?.limit ?? 100;
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 100;
  const ready = await ensurePiChatIndexes(db), output: ChatRow[] = [], sent = new Map<string, ChatRow>();
  const evAfter = delta && reset ? Math.max(delta.after, reset.at) : delta ? delta.after : reset?.at;
  for (const a of await db.all<{ mid: string; at: number; recipient: string; status: string }>(`SELECT json_extract(detail,'$.messageId') mid,at,json_extract(detail,'$.to') recipient,json_extract(detail,'$.status') status FROM events WHERE kind='agent_send' ${evAfter !== undefined ? "AND at>=?" : ""} ORDER BY at DESC,rowid DESC LIMIT ?`, ...(evAfter !== undefined ? [evAfter] : []), limit)) {
    if (!/^agent:[a-f0-9]{64}$/.test(a.mid) || !address.test(a.recipient) || !["accepted", "duplicate"].includes(a.status)) continue;
    const id = "sent:" + a.mid; if (!sent.has(id)) sent.set(id, { id, role: "assistant", source: "agent-out", name: "→ " + a.recipient, text: "投递回执（无对话正文）", at: a.at, status: a.status, turnId: null, assets_json: "[]" });
  }
  const reqId = "json_extract(s.record,'$.requestId')";
  const legacy = `CASE WHEN ${reqId} GLOB 'agent:*' THEN 'agent' WHEN ${reqId} GLOB 'subagent-report:*' THEN 'subagent' WHEN ${reqId} GLOB 'evt_*' THEN 'event' WHEN ${reqId} GLOB 'web:*' THEN 'web' WHEN ${reqId} GLOB 'run_*' OR ${reqId} GLOB 'commitment:*' OR ${reqId} GLOB 'proposal-approved:*' THEN 'schedule' END`;
  const kind = `CASE WHEN i.kind='message' AND i.reply_channel='web' AND i.peer_meta IS NOT NULL THEN 'peer' WHEN i.kind='message' AND i.reply_channel='web' THEN 'web' ELSE COALESCE(i.kind,${legacy}) END`, pending = new Set(delta?.pending);
  if (ready) {
    const resetEntryId = reset
      ? ((await db.get<{ id: number }>(
          "SELECT id FROM pi_entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.reset' AND json_extract(record,'$.data.generation')=? ORDER BY id DESC LIMIT 1",
          root,
          reset.generation,
        ))?.id ?? 0)
      : 0;
    const resetClause = reset
      ? resetEntryId > 0
        ? "AND e.id>?"
        : "AND json_extract(e.record,'$.model[0].timestamp')>=?"
      : "";
    const resetParam = reset ? [resetEntryId > 0 ? resetEntryId : reset.at] : [];
    const seekEntryIdBefore = async (entryKind: "pi.user" | "pi.assistant", beforeMs: number) =>
      (await db.get<{ id: number }>(
        "SELECT id FROM pi_entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? AND json_extract(record,'$.model[0].timestamp')<? ORDER BY json_extract(record,'$.model[0].timestamp') DESC, id DESC LIMIT 1",
        root,
        entryKind,
        beforeMs,
      ))?.id ?? 0;
    const pushInput = (r: { key: string; kind: string; sender: string | null; body: string | null; placed: number; at: number; status: string | null; turnId: string | null }) => {
      const id = r.kind === "web" || r.kind === "peer" ? r.key : "internal:" + sha256Hex(r.key);
      if (delta && r.at < delta.after && !pending.has(id)) return;
      const cleanBody = r.body === null ? null : stripTurnContext(r.body);
      const card = r.kind === "web"
        ? { name: "主人 (Web)", source: "web", text: cleanBody === null ? hidden : safeChatText(cleanBody, 16000) }
        : r.kind === "peer"
          ? { name: "Agent · " + (r.sender || "外部 Agent"), source: "peer", text: cleanBody === null ? hidden : safeChatText(cleanBody, 16000) }
          : inputCard(r.kind, cleanBody, r.sender);
      output.push({ ...card, id, role: "user", at: r.at, status: r.placed ? r.status : r.status === "failed" ? "failed" : "waiting", text: r.placed ? card.text : "尚无入模记录", turnId: r.turnId, assets_json: "[]" });
    };
    const minUserEntryId = !delta
      ? Math.max(resetEntryId, opts?.preCutoffAt !== undefined ? await seekEntryIdBefore("pi.user", opts.preCutoffAt - 60_000) : 0)
      : 0;
    const placedInputs = !delta
      ? await db.all<{ key: string; kind: string; sender: string | null; body: string | null; placed: number; at: number; status: string | null; turnId: string | null }>(`
          SELECT ${reqId} key,${kind} kind,COALESCE(CASE WHEN i.peer_meta IS NOT NULL THEN i.nickname END, i.agent_from) sender,i.turn_id turnId,1 placed,i.status,${bounded("json_extract(e.record,'$.model[0].content')")} body,json_extract(e.record,'$.model[0].timestamp') at
          FROM pi_submissions s
          LEFT JOIN inbound i ON i.message_id=${reqId}
          CROSS JOIN pi_entries e ON e.id=json_extract(s.record,'$.entry')
          WHERE s.conversation_id=? AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.entry') IS NOT NULL
            ${minUserEntryId > 0 ? "AND json_extract(s.record,'$.entry')>?" : ""}
            ${reset ? "AND (i.message_id IS NULL OR i.session_generation>=?)" : ""}
            AND ${kind} IN ('agent','subagent','event','web','peer','schedule')
            AND e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.user' AND json_extract(e.record,'$.model[0].role')='user'
            ${reset && resetEntryId === 0 ? "AND json_extract(e.record,'$.model[0].timestamp')>=?" : ""}
          ORDER BY json_extract(s.record,'$.entry') DESC LIMIT ?`,
          root,
          ...(minUserEntryId > 0 ? [minUserEntryId] : []),
          ...(reset ? [reset.generation] : []),
          root,
          ...(reset && resetEntryId === 0 ? [reset.at] : []),
          limit)
      : await db.all<{ key: string; kind: string; sender: string | null; body: string | null; placed: number; at: number; status: string | null; turnId: string | null }>(`
          SELECT ${reqId} key,${kind} kind,COALESCE(CASE WHEN i.peer_meta IS NOT NULL THEN i.nickname END, i.agent_from) sender,i.turn_id turnId,1 placed,i.status,${bounded("json_extract(e.record,'$.model[0].content')")} body,json_extract(e.record,'$.model[0].timestamp') at
          FROM pi_entries e JOIN pi_submissions s ON s.conversation_id=e.conversation_id AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.entry')=e.id LEFT JOIN inbound i ON i.message_id=${reqId}
          WHERE e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.user' AND json_extract(e.record,'$.model[0].role')='user'
            ${resetClause}
            ${reset ? "AND (i.message_id IS NULL OR i.session_generation>=?)" : ""}
            ${!pending.size ? "AND json_extract(e.record,'$.model[0].timestamp')>=?" : ""}
            AND ${kind} IN ('agent','subagent','event','web','peer','schedule')
          ORDER BY json_extract(e.record,'$.model[0].timestamp') DESC,e.id DESC LIMIT ?`, root, ...resetParam, ...(reset ? [reset.generation] : []), ...(!pending.size ? [delta.after] : []), limit);
    const waitingInputs = await db.all<{ key: string; kind: string; sender: string | null; body: string | null; placed: number; at: number; status: string | null; turnId: string | null }>(`
      SELECT i.message_id key,i.kind,i.agent_from sender,i.turn_id turnId,0 placed,i.status,NULL body,
        CASE WHEN i.received_at<1e12 THEN i.received_at*1000 ELSE i.received_at END at
      FROM inbound i WHERE i.status IN ('queued','failed') AND COALESCE(i.coalesced_into,'')='' AND i.kind IN ('agent','subagent','event','schedule')
        ${reset ? "AND i.session_generation>=?" : ""}
        AND NOT EXISTS(SELECT 1 FROM pi_submissions s JOIN pi_entries e ON e.id=json_extract(s.record,'$.entry') WHERE s.conversation_id=? AND s.request_id=i.message_id AND ${reqId}=i.message_id AND json_extract(s.record,'$.type')='input' AND e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.user')
      ORDER BY at DESC,key DESC LIMIT ?`, ...(reset ? [reset.generation] : []), root, root, limit);
    for (const r of [...placedInputs, ...waitingInputs]) pushInput(r);
    const sends = await db.all<{ id: string; at: number; turnId: string | null; recipient: string | null; body: string | null; error: number; unknown: number; receiptId: string | null; receipt: string | null }>(`
      WITH hits AS MATERIALIZED (SELECT e.id entry_id,'agent-out:'||CAST(e.id AS INTEGER) id,json_extract(e.record,'$.model[0].timestamp') at,json_extract(e.record,'$.model[0].toolCallId') call_id,json_extract(e.record,'$.model[0].isError') error,json_extract(e.record,'$.model[0].content[0].text') result
        FROM pi_entries e WHERE e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.tool-result' AND json_extract(e.record,'$.model[0].toolName')='agent_send' AND json_extract(e.record,'$.model[0].role')='toolResult' ${resetClause} ${delta ? "AND json_extract(e.record,'$.model[0].timestamp')>=?" : ""} ORDER BY json_extract(e.record,'$.model[0].timestamp') DESC,e.id DESC LIMIT ?)
      SELECT h.id,h.at,h.error,h.result='agent_delivery_unknown' AS unknown,CASE WHEN json_valid(h.result) THEN json_extract(h.result,'$.messageId') END receiptId,CASE WHEN json_valid(h.result) THEN json_extract(h.result,'$.status') END receipt,
        json_extract(b.value,'$.arguments.to') recipient,${bounded("json_extract(b.value,'$.arguments.text')")} body,(SELECT i.turn_id FROM pi_submissions s JOIN inbound i ON i.message_id=${reqId} WHERE s.conversation_id=? AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.entry')<h.entry_id ORDER BY json_extract(s.record,'$.entry') DESC LIMIT 1) turnId
      FROM hits h LEFT JOIN pi_entries a ON a.id=(SELECT p.id FROM pi_entries p WHERE p.conversation_id=? AND json_extract(p.record,'$.kind')='pi.assistant' AND p.id<h.entry_id ORDER BY p.id DESC LIMIT 1)
      LEFT JOIN json_each(a.record,'$.model[0].content') b ON json_extract(b.value,'$.type')='toolCall' AND json_extract(b.value,'$.name')='agent_send' AND json_extract(b.value,'$.id')=h.call_id`, root, ...resetParam, ...(delta ? [delta.after] : []), limit, root, root);
    const seen = new Set<string>();
    for (const r of sends.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))) {
      const confirmed = !r.error && /^agent:[a-f0-9]{64}$/.test(r.receiptId ?? "") && (r.receipt === "accepted" || r.receipt === "duplicate"), id = confirmed ? "sent:" + r.receiptId : r.id;
      if (seen.has(id)) continue; seen.add(id);
      sent.set(id, { id, role: "assistant", source: "agent-out", name: r.recipient && address.test(r.recipient) ? "→ " + r.recipient : "Agent", text: r.unknown ? "投递结果未确认" : r.error ? "调用失败" : r.body === null ? "（无可展示正文）" : safeChatText(r.body), at: r.at, status: r.unknown ? "unconfirmed" : r.error ? "failed" : confirmed ? r.receipt : "unconfirmed", turnId: r.turnId, assets_json: "[]" });
    }
    let answerCutoffAt: number | undefined;
    if (!delta) {
      const knownTimes = new Map<string, number>();
      if (opts?.baseById) for (const [k, row] of opts.baseById) knownTimes.set(k, row.at);
      for (const row of output) knownTimes.set(row.id, row.at);
      for (const row of sent.values()) knownTimes.set(row.id, row.at);
      if (knownTimes.size >= limit) {
        const sortedTimes = [...knownTimes.values()].sort((a, b) => b - a);
        answerCutoffAt = sortedTimes[limit - 1];
      }
    }
    const minAnswerId = !delta
      ? Math.max(resetEntryId, answerCutoffAt !== undefined ? await seekEntryIdBefore("pi.assistant", answerCutoffAt - 60_000) : 0)
      : 0;
    const answers: { id: string; at: number; body: string | null; turnId: string | null }[] = [];
    if (!delta) {
      const collected = new Set<string>();
      const batchLimit = Math.max(limit * 2, 40);
      let beforeAnswerId: number | undefined;
      while (collected.size < limit) {
        const page = await db.all<{ id: string; aid: number; at: number; body: string | null; turnId: string | null }>(`
          SELECT 'answer:'||CAST(e.id AS INTEGER) id,
            e.id AS aid,
            json_extract(e.record,'$.model[0].timestamp') at,
            (SELECT ${bounded("group_concat(json_extract(b.value,'$.text'),char(10))")} FROM json_each(e.record,'$.model[0].content') b WHERE json_extract(b.value,'$.type')='text') body,
            (SELECT i2.turn_id FROM pi_submissions s2 JOIN inbound i2 ON i2.message_id=json_extract(s2.record,'$.requestId') WHERE s2.conversation_id=e.conversation_id AND json_extract(s2.record,'$.type')='input' AND json_extract(s2.record,'$.answer')=e.id AND i2.kind IN ('message','agent','subagent','event','schedule') ORDER BY +json_extract(s2.record,'$.entry') DESC LIMIT 1) turnId
          FROM pi_submissions s
          LEFT JOIN inbound i ON i.message_id=${reqId}
          CROSS JOIN pi_entries e ON e.id=json_extract(s.record,'$.answer')
          WHERE s.conversation_id=? AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.answer') IS NOT NULL
            ${minAnswerId > 0 ? "AND json_extract(s.record,'$.answer')>?" : ""}
            ${beforeAnswerId !== undefined ? "AND json_extract(s.record,'$.answer')<?" : ""}
            AND (i.kind IN ('message','agent','subagent','event','schedule') OR (i.message_id IS NULL AND (${legacy} IS NOT NULL OR ${reqId} GLOB 'web:*' OR ${reqId} GLOB '*:private:*' OR ${reqId} GLOB '*:group:*')))
            AND e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.assistant' AND json_extract(e.record,'$.model[0].role')='assistant' AND (instr(e.record, '"type":"text"') > 0 OR instr(e.record, '"type": "text"') > 0)
            ${reset && resetEntryId === 0 ? "AND json_extract(e.record,'$.model[0].timestamp')>=?" : ""}
          ORDER BY json_extract(s.record,'$.answer') DESC
          LIMIT ?`,
          root,
          ...(minAnswerId > 0 ? [minAnswerId] : []),
          ...(beforeAnswerId !== undefined ? [beforeAnswerId] : []),
          root,
          ...(reset && resetEntryId === 0 ? [reset.at] : []),
          batchLimit);
        for (const r of page) {
          if (collected.has(r.id) || !r.body?.trim()) continue;
          collected.add(r.id);
          answers.push(r);
          if (collected.size >= limit) break;
        }
        if (page.length < batchLimit) break;
        const nextBefore = page.at(-1)!.aid;
        if (beforeAnswerId !== undefined && nextBefore >= beforeAnswerId) break;
        beforeAnswerId = nextBefore;
      }
    } else {
      const deltaAnswers = await db.all<{ id: string; at: number; body: string | null; turnId: string | null }>(`
          SELECT 'answer:'||CAST(e.id AS INTEGER) id,json_extract(e.record,'$.model[0].timestamp') at,(SELECT ${bounded("group_concat(json_extract(b.value,'$.text'),char(10))")} FROM json_each(e.record,'$.model[0].content') b WHERE json_extract(b.value,'$.type')='text') body,
            (SELECT i.turn_id FROM pi_submissions s JOIN inbound i ON i.message_id=${reqId} WHERE s.conversation_id=e.conversation_id AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.answer')=e.id AND i.kind IN ('message','agent','subagent','event','schedule') ORDER BY +json_extract(s.record,'$.entry') DESC LIMIT 1) turnId
          FROM pi_entries e WHERE e.conversation_id=? AND json_extract(e.record,'$.kind')='pi.assistant' AND json_extract(e.record,'$.model[0].role')='assistant' AND (instr(e.record, '"type":"text"') > 0 OR instr(e.record, '"type": "text"') > 0) AND body IS NOT NULL
            ${resetClause}
            AND EXISTS(SELECT 1 FROM pi_submissions s LEFT JOIN inbound i ON i.message_id=${reqId} WHERE s.conversation_id=e.conversation_id AND json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.answer')=e.id
              AND (i.kind IN ('message','agent','subagent','event','schedule') OR (i.message_id IS NULL AND (${legacy} IS NOT NULL OR ${reqId} GLOB 'web:*' OR ${reqId} GLOB '*:private:*' OR ${reqId} GLOB '*:group:*'))))
            AND json_extract(e.record,'$.model[0].timestamp')>=? ORDER BY json_extract(e.record,'$.model[0].timestamp') DESC,e.id DESC LIMIT ?`, root, ...resetParam, delta.after, limit);
      answers.push(...deltaAnswers);
    }
    for (const r of answers) {
      if (r.body?.trim()) output.push({ id: r.id, at: r.at, text: safeChatText(r.body), role: "assistant", name: "助手", source: "model", status: null, assets_json: "[]", turnId: r.turnId });
    }
  } else {
    for (const r of await db.all<{ key: string; kind: string; sender: string | null; at: number; status: string; turnId: string | null }>(`SELECT message_id key,kind,agent_from sender,CASE WHEN received_at<1e12 THEN received_at*1000 ELSE received_at END at,status,turn_id turnId FROM inbound WHERE status IN ('queued','failed') AND kind IN ('agent','subagent','event','schedule') ${reset ? "AND session_generation>=?" : ""} ORDER BY at DESC,key DESC LIMIT ?`, ...(reset ? [reset.generation] : []), limit)) {
      const id = "internal:" + sha256Hex(r.key);
      if (!delta || r.at >= delta.after || pending.has(id)) output.push({ ...inputCard(r.kind, null, r.sender), id, role: "user", at: r.at, status: r.status === "failed" ? "failed" : "waiting", text: "尚无入模记录", turnId: r.turnId, assets_json: "[]" });
    }
  }
  output.push(...sent.values()); return output;
}
export async function queryChatView(
  db: SqliteDatabase,
  revision: number,
  delta?: { after: number; pending: string[]; revision?: number },
  state?: { switchCompacting?: boolean; limit?: number },
) {
  const rawLimit = state?.limit ?? 100;
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 100;
  if (delta?.revision !== undefined && delta.revision !== revision) delta = undefined;
  const latestReset = revision > 0
    ? await db.get<{ generation: number; label: string; at: number; message_id_floor: number | null }>(
        "SELECT generation, label, at, message_id_floor FROM session_resets WHERE generation <= ? ORDER BY generation DESC LIMIT 1",
        revision,
      )
    : undefined;
  const resetGen = latestReset?.generation ?? revision;
  const resetFloor = latestReset ? { generation: resetGen, at: latestReset.at } : undefined;
  const pendingSet = new Set(delta?.pending ?? []), afterSec = delta ? Math.floor(delta.after / 1000) : 0;
  const pendingQq = delta ? [...pendingSet].map(id => /^qq:(\d+)$/.exec(id)?.[1]).filter(Boolean).map(Number) : [];
  const pendingWeb = delta ? [...pendingSet].filter(id => !/^(?:qq|web-out|internal|answer|sent|agent-out):/.test(id)) : [];
  const hasMsgFloor = latestReset?.message_id_floor !== null && latestReset?.message_id_floor !== undefined;
  const qqRows = await db.all<ChatRow>(`
    WITH recent AS (
      SELECT id FROM (SELECT id FROM messages ${delta ? "WHERE time >= ?" : ""} ORDER BY time DESC, id DESC LIMIT ?)
      ${delta && pendingQq.length ? `UNION SELECT id FROM messages WHERE id IN (${pendingQq.map(() => "?").join(",")})` : ""}
    )
    SELECT 'qq:' || m.id AS id, CASE WHEN m.is_self=1 THEN 'assistant' ELSE 'user' END AS role, 'qq' AS source,
      CASE WHEN m.scope LIKE 'group:%' THEN m.nickname || ' [群 ' || COALESCE(NULLIF(i.scope_name,''), substr(m.scope,7)) || ']'
           ELSE m.nickname || CASE WHEN m.is_self=1 THEN '' ELSE ' [' || substr(m.scope,9) || ']' END END AS name,
      m.text, m.time * 1000 AS at, i.status, '[]' AS assets_json,
      COALESCE(i.turn_id, (SELECT turn_id FROM outbox WHERE message_id=m.message_id ORDER BY id DESC LIMIT 1)) AS turnId
    FROM recent r JOIN messages m ON m.id=r.id
    LEFT JOIN inbound i ON i.message_id=(SELECT message_id FROM inbound WHERE platform_message_id=m.message_id AND user_id=m.user_id AND chat_kind || ':' || chat_id=m.scope ORDER BY rowid DESC LIMIT 1)
    ${latestReset ? `WHERE (
      (i.message_id IS NOT NULL AND i.session_generation >= ?)
      OR (
        i.message_id IS NULL
        AND COALESCE(
          (SELECT ii.session_generation FROM outbox o JOIN inbound ii ON ii.message_id=o.input_id WHERE o.message_id=m.message_id ORDER BY o.id DESC LIMIT 1),
          ${hasMsgFloor ? "CASE WHEN m.id > ? THEN ? ELSE -1 END" : "CASE WHEN m.time * 1000 >= ? THEN ? ELSE -1 END"}
        ) >= ?
      )
    )` : ""}`,
    ...(delta ? [afterSec] : []),
    limit,
    ...(delta ? pendingQq : []),
    ...(latestReset ? [resetGen, hasMsgFloor ? latestReset.message_id_floor! : latestReset.at, resetGen, resetGen] : []));
  const webInRows = await db.all<ChatRow>(`
    SELECT message_id AS id, 'user' AS role, CASE WHEN mail_meta IS NOT NULL THEN 'mail' WHEN peer_meta IS NOT NULL THEN 'peer' ELSE 'web' END AS source, CASE WHEN peer_meta IS NOT NULL THEN 'Agent · ' || nickname ELSE nickname END AS name, text, received_at * 1000 AS at, status, '[]' AS assets_json, turn_id AS turnId FROM (
      SELECT message_id, nickname, text, received_at, status, turn_id, mail_meta, peer_meta FROM (
        SELECT message_id, nickname, text, received_at, status, turn_id, mail_meta, peer_meta FROM inbound WHERE reply_channel='web' AND kind='message' ${delta ? "AND received_at >= ?" : ""} ${latestReset ? "AND session_generation >= ?" : ""} ORDER BY received_at DESC, message_id DESC LIMIT ?
      )
      ${delta && pendingWeb.length ? `UNION SELECT message_id, nickname, text, received_at, status, turn_id, mail_meta, peer_meta FROM inbound WHERE reply_channel='web' AND kind='message' ${latestReset ? "AND session_generation >= ?" : ""} AND message_id IN (${pendingWeb.map(() => "?").join(",")})` : ""}
    )`,
    ...(delta ? [afterSec] : []),
    ...(latestReset ? [resetGen] : []),
    limit,
    ...(delta && pendingWeb.length ? [...(latestReset ? [resetGen] : []), ...pendingWeb] : []));
  const webOutRows = await db.all<ChatRow>(`
    SELECT 'web-out:' || w.id AS id, 'assistant' AS role, 'web' AS source, '助手' AS name, w.text, w.at, NULL AS status, w.assets_json, i.turn_id AS turnId
    FROM (SELECT id, input_id, text, at, assets_json FROM web_outputs ${delta ? "WHERE at >= ?" : ""} ORDER BY at DESC, id DESC LIMIT ?) w
    LEFT JOIN inbound i ON i.message_id=w.input_id
    ${latestReset ? "WHERE ((i.message_id IS NOT NULL AND i.session_generation >= ?) OR (i.message_id IS NULL AND w.at >= ?))" : ""}`,
    ...(delta ? [delta.after] : []),
    limit,
    ...(latestReset ? [resetGen, latestReset.at] : []));
  const queued = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM inbound WHERE status='queued' AND reply_channel='web'"))?.n ?? 0;
  const active = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM inbound WHERE status='queued'"))?.n ?? 0;
  const hasTasks = await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_tasks'");
  const taskCompacting = !!hasTasks && !!await db.get("SELECT 1 FROM pi_tasks WHERE kind='pi.compaction' AND status!='terminal' LIMIT 1");
  const switchCompacting = Boolean(state?.switchCompacting);
  const compacting = switchCompacting || taskCompacting;
  const byId = new Map<string, ChatRow>();
  for (const r of [...qqRows, ...webInRows, ...webOutRows]) if (!delta || r.at >= delta.after || pendingSet.has(r.id)) byId.set(r.id, r);
  const nonOverlappingTimes = !delta ? [...qqRows, ...webOutRows].map(r => r.at).sort((a, b) => b - a) : [];
  const preCutoffAt = !delta && nonOverlappingTimes.length >= limit ? nonOverlappingTimes[limit - 1] : undefined;
  for (const row of await transcriptChat(db, delta, resetFloor, { limit, ...(preCutoffAt !== undefined ? { preCutoffAt } : {}), baseById: byId })) byId.set(row.id, row);
  const merged = [...byId.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    messages: merged.slice(-limit).map(({ assets_json, ...r }) => ({ ...r, text: r.source === "qq" || r.source === "web" || r.source === "mail" || r.source === "peer" ? safeChatText(r.text, r.text.length) : r.text, assets: JSON.parse(assets_json) as AssetRef[] })),
    queued,
    active,
    compacting,
    switchCompacting,
    limit,
    revision,
    delta: !!delta,
    lastReset: latestReset ? { label: latestReset.label, at: latestReset.at, generation: latestReset.generation } : null,
    syncedAt: Date.now(),
  };
}
export async function queryEvents(db: SqliteDatabase, q: EventQuery) {
  const where: string[] = [], args: SqliteValue[] = [];
  if (q.since !== undefined) { where.push("at >= ?"); args.push(q.since); } if (q.kind) { where.push("kind = ?"); args.push(q.kind); }
  if (q.result) { where.push(`CASE kind ${Object.keys(EVENT_RESULT_PATH).map(() => "WHEN ? THEN json_extract(detail, ?) = ?").join(" ")} ELSE 0 END`); for (const [k, p] of Object.entries(EVENT_RESULT_PATH)) args.push(k, p, q.result); }
  if (q.excludeTurnId) { where.push("(json_extract(detail, '$.turnId') IS NULL OR json_extract(detail, '$.turnId') != ?)"); args.push(q.excludeTurnId); }
  if (q.before !== undefined) { where.push("rowid < ?"); args.push(q.before); }
  const limit = Math.min(200, Math.max(1, Math.trunc(q.limit))), rows = await db.all<{ id: number; at: number; kind: string; detail: string }>(`SELECT rowid AS id, at, kind, detail FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY rowid DESC LIMIT ?`, ...args, limit + 1);
  const events = rows.slice(0, limit).map(r => ({ id: r.id, at: r.at, kind: r.kind, detail: JSON.parse(r.detail) as unknown }));
  return rows.length > limit ? { events, next: events.at(-1)!.id } : { events };
}
export async function queryMcpHealth(db: SqliteDatabase, windowMs = 86_400_000) {
  const rows = await db.all<{ at: number; kind: string; detail: string }>("SELECT at, kind, detail FROM events WHERE kind IN ('mcp_call', 'mcp_catalog') AND at >= ? ORDER BY rowid DESC LIMIT 500", Date.now() - Math.max(60_000, windowMs));
  const stats: Record<string, { calls: number; measuredCalls: number; failed: number; totalMs: number; maxMs: number | null; lastCallAt: number | null; lastCallOk?: boolean; consecutiveFailures: number; streakOpen: boolean; lastError?: string; catalogStatus?: string; catalogCode?: string }> = {};
  for (const row of rows) {
    let d: Record<string, unknown>; try { d = JSON.parse(row.detail) as Record<string, unknown>; } catch { continue; }
    const server = typeof d.server === "string" ? d.server : undefined; if (!server) continue;
    const item = stats[server] ??= { calls: 0, measuredCalls: 0, failed: 0, totalMs: 0, maxMs: null, lastCallAt: null, consecutiveFailures: 0, streakOpen: true };
    if (row.kind === "mcp_catalog") { if (item.catalogStatus === undefined && typeof d.status === "string") { item.catalogStatus = d.status; if (typeof d.code === "string") item.catalogCode = d.code; } continue; }
    item.calls++; if (item.lastCallAt === null || row.at > item.lastCallAt) item.lastCallAt = row.at;
    const ms = typeof d.ms === "number" && Number.isFinite(d.ms) ? d.ms : undefined;
    if (ms !== undefined) { item.measuredCalls++; item.totalMs += ms; item.maxMs = item.maxMs === null ? ms : Math.max(item.maxMs, ms); }
    const result = typeof d.result === "string" ? d.result : "unknown", ok = result === "ok" || result === "receipt";
    if (!ok) item.failed++;
    if (ok) { item.lastCallOk ??= true; item.streakOpen = false; }
    else if (MCP_SERVER_FAILURE_RESULTS.has(result)) { item.lastCallOk ??= false; if (item.streakOpen) item.consecutiveFailures++; item.lastError ??= typeof d.code === "string" ? `${result}:${d.code}` : result; }
  }
  return Object.fromEntries(Object.entries(stats).map(([server, s]) => [server, {
    calls: s.calls, failed: s.failed, avgMs: s.measuredCalls > 0 ? Math.round(s.totalMs / s.measuredCalls) : null, maxMs: s.maxMs, lastCallAt: s.lastCallAt,
    ...(s.lastCallOk !== undefined ? { lastCallOk: s.lastCallOk, consecutiveFailures: s.consecutiveFailures } : {}), ...(s.lastError ? { lastError: s.lastError } : {}), ...(s.catalogStatus ? { catalogStatus: s.catalogStatus } : {}), ...(s.catalogCode ? { catalogCode: s.catalogCode } : {}),
  }]));
}
export async function modelHistory(db: SqliteDatabase, cursor?: string, format: "history" | "chat" = "history") {
  const c = readHistoryCursor(cursor), after = c?.after;
  if (after !== undefined && (typeof after !== "number" || !Number.isSafeInteger(after))) throw new Error("invalid_cursor");
  if (c && (after === undefined || (c.order !== undefined && c.order !== "descending"))) throw new Error("invalid_cursor");
  const has = await db.get("SELECT 1 FROM sqlite_master WHERE name='pi_entries'");
  const rows = has ? await db.all<{ record: string }>("SELECT record FROM pi_entries WHERE conversation_id=? AND id<? ORDER BY id DESC LIMIT ?", ROOT_CONVERSATION_ID, after ?? Number.MAX_SAFE_INTEGER, ADMIN_PAGE_SIZE + 1) : [];
  const entries = rows.slice(0, ADMIN_PAGE_SIZE).map(r => historyEntry(JSON.parse(r.record) as EntryRecord, format));
  return { entries, next: rows.length > ADMIN_PAGE_SIZE ? historyCursor({ after: entries.at(-1)!.id, order: "descending" }) : undefined };
}
export async function querySubagentConversation(db: SqliteDatabase, cursor?: string) {
  const row = await db.get<{ value: string }>("SELECT value FROM meta WHERE key='subagent'");
  if (!row) return undefined;
  const meta = JSON.parse(row.value) as SubagentMeta;
  return { ...await modelHistory(db, cursor, "chat"), status: meta.status, summary: meta.summary ?? shortSummary(meta.task), syncedAt: Date.now() };
}
