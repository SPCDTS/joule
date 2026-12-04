import { sha256Hex } from "../shared/hash";
import { contextPart } from "./context-store";
import type { ContextSnapshot, MessagePart, TextPart } from "./snapshot";
import type { RequestDetail } from "./types";

const SYSTEM_BLOB_MIN_CHARS = 128;
const MESSAGE_BLOB_MIN_CHARS = 256;
const EXPIRED_BLOB_TEXT = "[快照正文已过期]";
const encoder = new TextEncoder();

export type StoredTextPart = TextPart & { blob?: string };
export type StoredMessagePart = MessagePart & {
  role: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  blob?: string;
};
export type StoredContextSnapshot = Omit<ContextSnapshot, "system" | "messages" | "tools"> & {
  system: StoredTextPart;
  messages: StoredMessagePart[];
  tools: (TextPart & { name: string })[];
  toolsBlob?: string;
};
export type StoredRequestPayload = {
  context: StoredContextSnapshot;
  response?: MessagePart;
};

export function ensureSnapshotBlobSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS snapshot_blobs (
      digest TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      updated INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS snapshot_blobs_updated ON snapshot_blobs(updated);
    CREATE TABLE IF NOT EXISTS request_blob_refs (
      request_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      PRIMARY KEY (request_id, digest)
    );
    CREATE INDEX IF NOT EXISTS request_blob_refs_digest ON request_blob_refs(digest);
    CREATE TRIGGER IF NOT EXISTS detail_refs_delete AFTER DELETE ON request_details BEGIN
      DELETE FROM request_blob_refs WHERE request_id = OLD.id;
    END;
  `);
}

function blobDigest(kind: "system" | "tools" | "message", body: string): string {
  return sha256Hex(kind + "\0" + body).slice(0, 32);
}

/** 仅删除不再被 request_blob_refs 引用的内容块；全走主键/二级索引，不做全表文本扫描。 */
export function deleteUnreferencedDigests(sql: SqlStorage, digests: Iterable<string>): void {
  const unique = [...new Set(digests)].filter(Boolean);
  if (!unique.length) return;
  for (let i = 0; i < unique.length; i += 400) {
    const chunk = unique.slice(i, i + 400);
    const placeholders = chunk.map(() => "?").join(",");
    sql.exec(
      `DELETE FROM snapshot_blobs
       WHERE digest IN (${placeholders})
         AND NOT EXISTS (SELECT 1 FROM request_blob_refs r WHERE r.digest = snapshot_blobs.digest)`,
      ...chunk,
    );
  }
}

/**
 * 将高重复度的 system、tools 与长消息正文按内容寻址外置到 snapshot_blobs，
 * 同步维护 request_blob_refs 索引映射，并在同 id 覆盖写时即时回收失去引用的旧块。
 */
export function storeDetailPayload(
  sql: SqlStorage,
  requestId: string,
  detail: Pick<RequestDetail, "context" | "response">,
  startedAt: number,
): { payload: string; bytes: number } {
  const ctx = detail.context;
  const pending = new Map<string, { kind: "system" | "tools" | "message"; body: string }>();

  let storedSystem: StoredTextPart = ctx.system;
  if (ctx.system.text.length >= SYSTEM_BLOB_MIN_CHARS) {
    const digest = blobDigest("system", ctx.system.text);
    pending.set(digest, { kind: "system", body: ctx.system.text });
    storedSystem = { text: "", chars: ctx.system.chars, truncated: ctx.system.truncated, blob: digest };
  }

  let storedTools = ctx.tools;
  let toolsBlob: string | undefined;
  if (ctx.tools.length > 0) {
    const toolsJson = JSON.stringify(ctx.tools);
    const digest = blobDigest("tools", toolsJson);
    pending.set(digest, { kind: "tools", body: toolsJson });
    storedTools = [];
    toolsBlob = digest;
  }

  const storedMessages: StoredMessagePart[] = ctx.messages.map(msg => {
    if (msg.text.length < MESSAGE_BLOB_MIN_CHARS) return msg;
    const digest = blobDigest("message", msg.text);
    pending.set(digest, { kind: "message", body: msg.text });
    const { text: _text, ...rest } = msg;
    return { ...rest, text: "", blob: digest };
  });

  const previousDigests = sql.exec<{ digest: string }>(
    "SELECT digest FROM request_blob_refs WHERE request_id = ?",
    requestId,
  ).toArray().map(row => row.digest);

  for (const [digest, item] of pending) {
    const bytes = encoder.encode(item.body).byteLength;
    sql.exec(
      `INSERT INTO snapshot_blobs(digest, kind, updated, bytes, body) VALUES(?,?,?,?,?)
       ON CONFLICT(digest) DO UPDATE SET updated = MAX(snapshot_blobs.updated, excluded.updated)`,
      digest, item.kind, startedAt, bytes, item.body,
    );
  }

  sql.exec("DELETE FROM request_blob_refs WHERE request_id = ?", requestId);
  for (const digest of pending.keys()) {
    sql.exec("INSERT OR IGNORE INTO request_blob_refs(request_id, digest) VALUES(?, ?)", requestId, digest);
  }
  const dropped = previousDigests.filter(digest => !pending.has(digest));
  if (dropped.length) deleteUnreferencedDigests(sql, dropped);

  const storedContext: StoredContextSnapshot = {
    ...ctx,
    system: storedSystem,
    tools: storedTools,
    ...(toolsBlob ? { toolsBlob } : {}),
    messages: storedMessages,
  };
  const payload = JSON.stringify({ context: storedContext, ...(detail.response ? { response: detail.response } : {}) });
  return { payload, bytes: encoder.encode(payload).byteLength };
}

export function deleteRequestDetail(sql: SqlStorage, requestId: string): void {
  const digests = sql.exec<{ digest: string }>(
    "SELECT digest FROM request_blob_refs WHERE request_id = ?",
    requestId,
  ).toArray().map(row => row.digest);
  sql.exec("DELETE FROM request_details WHERE id = ?", requestId);
  if (digests.length) deleteUnreferencedDigests(sql, digests);
}

function fetchBlobs(sql: SqlStorage, digests: Iterable<string>): Map<string, string> {
  const unique = [...new Set(digests)].filter(Boolean);
  const result = new Map<string, string>();
  if (!unique.length) return result;
  for (let i = 0; i < unique.length; i += 400) {
    const chunk = unique.slice(i, i + 400);
    const placeholders = chunk.map(() => "?").join(",");
    for (const row of sql.exec<{ digest: string; body: string }>(
      `SELECT digest, body FROM snapshot_blobs WHERE digest IN (${placeholders})`,
      ...chunk,
    )) {
      result.set(row.digest, row.body);
    }
  }
  return result;
}

function hydrateTextPart<T extends StoredTextPart>(part: T, blobs: Map<string, string>): Omit<T, "blob"> {
  const { blob, ...rest } = part;
  if (!blob) return rest;
  const body = blobs.get(blob);
  if (body === undefined) return { ...rest, text: EXPIRED_BLOB_TEXT, truncated: true };
  return { ...rest, text: body };
}

/** 完整水合单次请求详情；兼容历史内联存储（无 blob 字段时零额外查询）。 */
export function hydrateDetailPayload(
  sql: SqlStorage,
  rawPayload: string,
): Pick<RequestDetail, "context" | "response"> {
  const parsed = JSON.parse(rawPayload) as StoredRequestPayload;
  const ctx = parsed.context;
  const digests: string[] = [];
  if (ctx.system.blob) digests.push(ctx.system.blob);
  if (ctx.toolsBlob) digests.push(ctx.toolsBlob);
  for (const m of ctx.messages) if (m.blob) digests.push(m.blob);
  if (!digests.length) return parsed as Pick<RequestDetail, "context" | "response">;

  const blobs = fetchBlobs(sql, digests);
  const { toolsBlob, ...ctxRest } = ctx;
  let tools = ctx.tools;
  if (toolsBlob) {
    const rawTools = blobs.get(toolsBlob);
    tools = rawTools ? (JSON.parse(rawTools) as ContextSnapshot["tools"]) : [];
  }
  return {
    context: {
      ...ctxRest,
      system: hydrateTextPart(ctx.system, blobs),
      tools,
      messages: ctx.messages.map(m => hydrateTextPart(m, blobs)),
    },
    ...(parsed.response ? { response: parsed.response } : {}),
  };
}

/** 按需水合单个上下文部件及关联 toolResult，避免加载整轮 100 条消息正文。 */
export function hydrateSinglePart(
  sql: SqlStorage,
  rawPayload: string,
  partId: string,
): { part: MessagePart; paired: { id: string; part: MessagePart }[] } | undefined {
  const parsed = JSON.parse(rawPayload) as StoredRequestPayload;
  if (partId === "response") {
    if (!parsed.response) return undefined;
    const calls = new Set(parsed.response.blocks?.flatMap(b => b.kind === "toolCall" && b.id ? [b.id] : []) ?? []);
    const pairedMsgs = calls.size
      ? parsed.context.messages.filter(m => m.toolCallId && calls.has(m.toolCallId))
      : [];
    const blobs = fetchBlobs(sql, pairedMsgs.flatMap(m => m.blob ? [m.blob] : []));
    return {
      part: parsed.response,
      paired: pairedMsgs.map(m => ({ id: m.toolCallId!, part: hydrateTextPart(m, blobs) })),
    };
  }

  const ctx = parsed.context;
  if (partId === "system") {
    const blobs = fetchBlobs(sql, ctx.system.blob ? [ctx.system.blob] : []);
    return { part: hydrateTextPart(ctx.system, blobs), paired: [] };
  }

  const toolMatch = /^tool:(\d+)$/.exec(partId);
  if (toolMatch) {
    const index = Number(toolMatch[1]);
    if (ctx.toolsBlob) {
      const blobs = fetchBlobs(sql, [ctx.toolsBlob]);
      const rawTools = blobs.get(ctx.toolsBlob);
      const tools = rawTools ? (JSON.parse(rawTools) as ContextSnapshot["tools"]) : [];
      const selected = tools[index];
      return selected ? { part: selected, paired: [] } : undefined;
    }
    const selected = ctx.tools[index];
    return selected ? { part: selected, paired: [] } : undefined;
  }

  const msgMatch = /^message:(\d+)$/.exec(partId);
  if (!msgMatch) return undefined;
  const selected = contextPart(ctx as unknown as ContextSnapshot, partId) as StoredMessagePart | undefined;
  if (!selected) return undefined;
  const calls = new Set(selected.blocks?.flatMap(b => b.kind === "toolCall" && b.id ? [b.id] : []) ?? []);
  const pairedMsgs = calls.size ? ctx.messages.filter(m => m.toolCallId && calls.has(m.toolCallId)) : [];
  const blobs = fetchBlobs(sql, [
    ...(selected.blob ? [selected.blob] : []),
    ...pairedMsgs.flatMap(m => m.blob ? [m.blob] : []),
  ]);
  return {
    part: hydrateTextPart(selected, blobs),
    paired: pairedMsgs.map(m => ({ id: m.toolCallId!, part: hydrateTextPart(m, blobs) })),
  };
}

/** 清理不再被任何 request_blob_refs 引用的内容块（由索引支撑）。 */
export function pruneUnreferencedBlobs(sql: SqlStorage): void {
  sql.exec(
    `DELETE FROM snapshot_blobs
     WHERE NOT EXISTS (SELECT 1 FROM request_blob_refs r WHERE r.digest = snapshot_blobs.digest)`,
  );
}
