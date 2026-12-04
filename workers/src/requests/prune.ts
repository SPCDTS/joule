import type { ExecutionStore } from "./executions";
import { REQUEST_RETENTION } from "./retention";
import { deleteUnreferencedDigests } from "./snapshot-blobs";
import type { RequestRecord, ToolSummary } from "./types";

const DAY = 86_400_000;
export const PRUNE_BATCH_SIZE = 200;
export const PRUNE_SCAN_CHUNK = 2000;
export const MAX_TURN_TIMINGS = 20_000;
// Cloudflare DO SQLite 单条语句绑定参数上限约为 100，IN 子句统一按 80 分片。
const SQL_VAR_CHUNK = 80;

export type PruneCursorState = {
  requestDetailsRowid: number;
  blobsRowid: number;
  toolOrphansRowid: number;
  dispatchOrphansRowid: number;
  traceRootsRowid: number;
};

export const initialPruneCursor = (): PruneCursorState => ({
  requestDetailsRowid: 0,
  blobsRowid: 0,
  toolOrphansRowid: 0,
  dispatchOrphansRowid: 0,
  traceRootsRowid: 0,
});

function placeholdersFor(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

function runInChunks<T extends string | number>(
  items: readonly T[],
  fn: (chunk: readonly T[], placeholders: string) => void,
): void {
  for (let i = 0; i < items.length; i += SQL_VAR_CHUNK) {
    const chunk = items.slice(i, i + SQL_VAR_CHUNK);
    fn(chunk, placeholdersFor(chunk.length));
  }
}

function execInChunks<T extends string | number>(
  sql: SqlStorage,
  buildSql: (placeholders: string) => string,
  items: readonly T[],
): void {
  runInChunks(items, (chunk, ph) => {
    sql.exec(buildSql(ph), ...chunk);
  });
}

function collectRequestBlobDigests(sql: SqlStorage, requestIds: string[]): string[] {
  const digests = new Set<string>();
  runInChunks(requestIds, (chunk, ph) => {
    for (const row of sql.exec<{ digest: string }>(
      `SELECT DISTINCT digest FROM request_blob_refs WHERE request_id IN (${ph})`,
      ...chunk,
    )) {
      digests.add(row.digest);
    }
  });
  return [...digests];
}

/**
 * 分批执行账本定期清扫与游标驱动的孤儿扫描，单次 alarm 最多处理 batchSize 条写删、
 * 最多推进一个 scanChunk 的未建索引孤儿窗口，避免高水位下长时间独占单线程 DO。
 */
export function pruneLedgerBatch(
  sql: SqlStorage,
  now: number,
  cursor: PruneCursorState,
  execStore: ExecutionStore,
  live: { pruneExpired(now: number): void },
  options?: { batchSize?: number; scanChunk?: number },
): { more: boolean; cursor: PruneCursorState } {
  const next: PruneCursorState = { ...cursor };
  let remaining = Math.max(1, options?.batchSize ?? PRUNE_BATCH_SIZE);
  const scanChunk = Math.max(1, options?.scanChunk ?? PRUNE_SCAN_CHUNK);
  let halted = false;

  // Step 0：走部分索引将滞留超 1 小时的 running 请求/工具标为 interrupted 并刷新执行根。
  live.pruneExpired(now);
  const affected = new Map<string, { thread: string; root: string }>();
  const trackRoot = (thread: string, actor: string, turnId: string | null, requestId?: string, inputId?: string) => {
    const root = execStore.resolveRoot(thread, actor, turnId ?? `request:${requestId ?? ""}`, inputId);
    affected.set(`${thread}\0${root}`, { thread, root });
  };

  const staleReqRows = sql.exec<{ id: string; record: string }>(
    "SELECT id, record FROM requests WHERE status='running' AND started < ? ORDER BY started LIMIT ?",
    now - 3600_000, remaining + 1,
  ).toArray();
  const staleReqMore = staleReqRows.length > remaining;
  for (const row of staleReqRows.slice(0, remaining)) {
    const r: RequestRecord = JSON.parse(row.record);
    r.status = "interrupted";
    sql.exec("UPDATE requests SET status='interrupted', record=? WHERE id=?", JSON.stringify(r), row.id);
    trackRoot(r.thread, r.actor ?? "thread", r.binding?.turnId ?? null, r.id, r.binding?.runInputId ?? r.binding?.inputId);
    remaining--;
  }
  if (staleReqMore) halted = true;

  if (!halted && remaining > 0) {
    const staleToolRows = sql.exec<{ id: string; record: string }>(
      "SELECT id, record FROM tool_traces WHERE started < ? AND json_extract(record,'$.status')='running' ORDER BY started LIMIT ?",
      now - 3600_000, remaining + 1,
    ).toArray();
    const staleToolMore = staleToolRows.length > remaining;
    for (const row of staleToolRows.slice(0, remaining)) {
      const trace: ToolSummary = JSON.parse(row.record);
      trace.status = "interrupted";
      sql.exec("UPDATE tool_traces SET record=? WHERE id=?", JSON.stringify(trace), row.id);
      trackRoot(trace.thread, trace.actor ?? "thread", trace.binding.turnId, undefined, trace.binding.runInputId ?? trace.binding.inputId);
      remaining--;
    }
    if (staleToolMore) halted = true;
  }

  for (const { thread, root } of affected.values()) execStore.refreshRoot(thread, root);
  if (halted || remaining <= 0) return { more: true, cursor: next };

  const runBoundedIds = <T extends string | number>(
    selectSql: string,
    selectArgs: (string | number)[],
    applyBatch: (ids: T[]) => void,
  ): boolean => {
    if (remaining <= 0) return true;
    const rows = sql.exec<{ key: T }>(selectSql, ...selectArgs, remaining + 1).toArray();
    const moreRows = rows.length > remaining;
    const batch = (moreRows ? rows.slice(0, remaining) : rows).map(r => r.key);
    if (batch.length) {
      applyBatch(batch);
      remaining -= batch.length;
    }
    return moreRows || remaining <= 0;
  };

  const runExcess = (table: string, orderExpr: string, limit: number): boolean => {
    if (remaining <= 0) return true;
    const total = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
    const excess = total - limit;
    if (excess <= 0) return false;
    const take = Math.min(remaining, excess);
    const ids = sql.exec<{ key: number }>(`SELECT rowid AS key FROM ${table} ORDER BY ${orderExpr} LIMIT ?`, take)
      .toArray().map(r => r.key);
    if (ids.length) {
      execInChunks(sql, ph => `DELETE FROM ${table} WHERE rowid IN (${ph})`, ids);
      remaining -= ids.length;
    }
    return excess > ids.length || remaining <= 0;
  };

  // Step 1-11：基于现有时间/前缀索引执行有界分批删除与裁剪。
  if (runBoundedIds<number>(
    "SELECT rowid AS key FROM agent_activity WHERE updated < ? ORDER BY updated LIMIT ?",
    [now - 30 * DAY],
    ids => { execInChunks(sql, ph => `DELETE FROM agent_activity WHERE rowid IN (${ph})`, ids); },
  )) return { more: true, cursor: next };

  if (runBoundedIds<number>(
    "SELECT seq AS key FROM ops_logs WHERE at < ? ORDER BY at ASC LIMIT ?",
    [now - 30 * DAY],
    ids => { execInChunks(sql, ph => `DELETE FROM ops_logs WHERE seq IN (${ph})`, ids); },
  )) return { more: true, cursor: next };

  if (runBoundedIds<number>(
    "SELECT rowid AS key FROM turn_timings WHERE ended < ? ORDER BY ended ASC LIMIT ?",
    [now - 30 * DAY],
    ids => { execInChunks(sql, ph => `DELETE FROM turn_timings WHERE rowid IN (${ph})`, ids); },
  )) return { more: true, cursor: next };

  if (runExcess("turn_timings", "ended ASC", MAX_TURN_TIMINGS)) return { more: true, cursor: next };

  if (runBoundedIds<string>(
    "SELECT id AS key FROM requests WHERE started < ? ORDER BY started LIMIT ?",
    [now - 30 * DAY],
    ids => {
      const digests = collectRequestBlobDigests(sql, ids);
      execInChunks(sql, ph => `DELETE FROM requests WHERE id IN (${ph})`, ids);
      if (digests.length) deleteUnreferencedDigests(sql, digests);
    },
  )) return { more: true, cursor: next };

  if (runBoundedIds<string>(
    "SELECT id AS key FROM request_details WHERE started < ? ORDER BY started LIMIT ?",
    [now - 7 * DAY],
    ids => {
      const digests = collectRequestBlobDigests(sql, ids);
      execInChunks(sql, ph => `DELETE FROM request_details WHERE id IN (${ph})`, ids);
      if (digests.length) deleteUnreferencedDigests(sql, digests);
    },
  )) return { more: true, cursor: next };

  if (runBoundedIds<number>(
    "SELECT rowid AS key FROM codemode_catalogs WHERE updated < ? ORDER BY updated LIMIT ?",
    [now - 7 * DAY],
    ids => { execInChunks(sql, ph => `DELETE FROM codemode_catalogs WHERE rowid IN (${ph})`, ids); },
  )) return { more: true, cursor: next };

  if (runBoundedIds<number>(
    "SELECT rowid AS key FROM tool_traces WHERE started < ? ORDER BY started LIMIT ?",
    [now - 30 * DAY],
    ids => { execInChunks(sql, ph => `DELETE FROM tool_traces WHERE rowid IN (${ph})`, ids); },
  )) return { more: true, cursor: next };

  if (runExcess("tool_traces", "started ASC", REQUEST_RETENTION.maxToolTraces)) return { more: true, cursor: next };

  if (runBoundedIds<string>(
    "SELECT id AS key FROM tool_traces WHERE payload IS NOT NULL AND started < ? ORDER BY started, id LIMIT ?",
    [now - 7 * DAY],
    ids => { execInChunks(sql, ph => `UPDATE tool_traces SET payload=NULL, bytes=0 WHERE id IN (${ph})`, ids); },
  )) return { more: true, cursor: next };

  if (runBoundedIds<number>(
    "SELECT rowid AS key FROM agent_dispatch WHERE at < ? ORDER BY at LIMIT ?",
    [now - 30 * DAY],
    ids => { execInChunks(sql, ph => `DELETE FROM agent_dispatch WHERE rowid IN (${ph})`, ids); },
  )) return { more: true, cursor: next };

  // Step 12-16：按 rowid 游标分段扫描并清理孤儿记录，严格限定每轮扫描窗口。
  const scanOrphans = (
    table: string,
    cursorKey: keyof PruneCursorState,
    orphanWhereSql: string,
    orphanArgs: (string | number)[],
    deleteRowids: (rowids: number[]) => void,
  ): boolean => {
    if (next[cursorKey] === -1) return false;
    if (remaining <= 0) return true;
    const chunk = sql.exec<{ rowid: number }>(
      `SELECT rowid FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      next[cursorKey], scanChunk + 1,
    ).toArray();
    const chunkHasMore = chunk.length > scanChunk;
    const windowRows = chunkHasMore ? chunk.slice(0, scanChunk) : chunk;
    if (!windowRows.length) {
      next[cursorKey] = -1;
      return false;
    }
    const maxRowid = windowRows[windowRows.length - 1]!.rowid;
    const matches = sql.exec<{ rowid: number }>(
      `SELECT rowid FROM ${table} WHERE rowid > ? AND rowid <= ? AND (${orphanWhereSql}) ORDER BY rowid LIMIT ?`,
      next[cursorKey], maxRowid, ...orphanArgs, remaining + 1,
    ).toArray();
    if (matches.length > remaining) {
      const toDelete = matches.slice(0, remaining).map(r => r.rowid);
      deleteRowids(toDelete);
      next[cursorKey] = toDelete[toDelete.length - 1]!;
      remaining = 0;
      return true;
    }
    if (matches.length) {
      const toDelete = matches.map(r => r.rowid);
      deleteRowids(toDelete);
      remaining -= toDelete.length;
    }
    next[cursorKey] = chunkHasMore ? maxRowid : -1;
    return chunkHasMore;
  };

  if (scanOrphans(
    "request_details",
    "requestDetailsRowid",
    "NOT EXISTS (SELECT 1 FROM requests r WHERE r.id = request_details.id)",
    [],
    rowids => {
      const ids: string[] = [];
      runInChunks(rowids, (chunk, ph) => {
        for (const row of sql.exec<{ id: string }>(`SELECT id FROM request_details WHERE rowid IN (${ph})`, ...chunk)) {
          ids.push(row.id);
        }
      });
      const digests = collectRequestBlobDigests(sql, ids);
      execInChunks(sql, ph => `DELETE FROM request_details WHERE rowid IN (${ph})`, rowids);
      if (digests.length) deleteUnreferencedDigests(sql, digests);
    },
  )) return { more: true, cursor: next };

  if (scanOrphans(
    "snapshot_blobs",
    "blobsRowid",
    "NOT EXISTS (SELECT 1 FROM request_blob_refs r WHERE r.digest = snapshot_blobs.digest)",
    [],
    rowids => { execInChunks(sql, ph => `DELETE FROM snapshot_blobs WHERE rowid IN (${ph})`, rowids); },
  )) return { more: true, cursor: next };

  if (scanOrphans(
    "tool_traces",
    "toolOrphansRowid",
    "started < ? AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.thread = tool_traces.thread AND r.turn_id = tool_traces.turn_id)",
    [now - 3600_000],
    rowids => { execInChunks(sql, ph => `DELETE FROM tool_traces WHERE rowid IN (${ph})`, rowids); },
  )) return { more: true, cursor: next };

  if (scanOrphans(
    "agent_dispatch",
    "dispatchOrphansRowid",
    "NOT EXISTS (SELECT 1 FROM tool_traces WHERE id = agent_dispatch.tool)",
    [],
    rowids => { execInChunks(sql, ph => `DELETE FROM agent_dispatch WHERE rowid IN (${ph})`, rowids); },
  )) return { more: true, cursor: next };

  if (scanOrphans(
    "trace_roots",
    "traceRootsRowid",
    `last < ?
      OR (
        NOT EXISTS (SELECT 1 FROM requests r WHERE r.thread = trace_roots.thread AND r.turn_id = trace_roots.root)
        AND NOT (
          trace_roots.root LIKE 'request:%'
          AND EXISTS (SELECT 1 FROM requests r WHERE r.id = substr(trace_roots.root, 9) AND r.thread = trace_roots.thread AND r.turn_id IS NULL)
        )
        AND NOT EXISTS (SELECT 1 FROM tool_traces tt WHERE tt.thread = trace_roots.thread AND tt.turn_id = trace_roots.root)
        AND NOT EXISTS (SELECT 1 FROM turn_timings tm WHERE tm.thread = trace_roots.thread AND tm.turn_id = trace_roots.root)
        AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread = trace_roots.thread AND d.root_turn = trace_roots.root)
      )`,
    [now - 30 * DAY],
    rowids => { execInChunks(sql, ph => `DELETE FROM trace_roots WHERE rowid IN (${ph})`, rowids); },
  )) return { more: true, cursor: next };

  return { more: false, cursor: next };
}
