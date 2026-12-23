import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import type { DiagQuery, DiagRecord } from "../shared/diagnostics";
import { requestModelKey } from "../shared/model-key";
import { AdminLiveHub } from "./live-hub";
import type { AdminLiveNoticeInput, AdminLiveTicket, MessagePart, RequestDetail, RequestFilters, RequestQuery, RequestRecord, ToolCancellationInfo, ToolSummary, ToolTrace, TraceObservation, TurnProgress, TurnTiming, TurnTrace } from "./types";

const DAY = 86_400_000, METADATA_MS = 30 * DAY, DETAILS_MS = 7 * DAY;
const MAX_REQUESTS = 20_000, MAX_TOOL_TRACES = 50_000, MAX_TURN_TIMINGS = 20_000, MAX_DETAIL_BYTES = 128 * 1024 * 1024;
const DETAIL_TRIM_HIGH_WATER = Math.floor(MAX_DETAIL_BYTES * 0.9), DETAIL_TRIM_TARGET = Math.floor(MAX_DETAIL_BYTES * 0.8);
const ALARM_IDLE_MS = 3600_000, ALARM_URGENT_MS = 5_000, ALARM_RETRY_MS = 60_000;
const MAX_ERROR_DIAG_LOGS = 1500, MAX_WARN_DIAG_LOGS = 500, MAX_TRACE_OBS = 400, MAX_DISPATCHES = 64, encoder = new TextEncoder();
const RUN_ACTOR_SQL = "CAST(COALESCE(json_extract(record,'$.actor'),'thread') AS TEXT)";
const RUN_INPUT_SQL = "CAST(COALESCE(NULLIF(json_extract(record,'$.binding.runInputId'),''), json_extract(record,'$.binding.inputId'), '') AS TEXT)";
const INPUT_ID_SQL = "CAST(COALESCE(json_extract(record,'$.binding.inputId'),'') AS TEXT)";
const LIFECYCLE_REPORT_RE = /^(?:timeout|watch-(?:sync|progress|stall))@/;
const LEGACY_TRIGGERS = [
  "request_count_insert", "request_count_delete", "detail_bytes_insert", "detail_bytes_update",
  "detail_bytes_delete", "tool_bytes_insert", "tool_bytes_update", "tool_bytes_delete",
  "blob_bytes_insert", "blob_bytes_update", "blob_bytes_delete", "detail_refs_delete",
];
const LEGACY_TABLES = [
  "request_retention", "request_blob_refs", "snapshot_blobs",
  "agent_activity", "codemode_catalogs", "agent_dispatch", "trace_roots",
  "pi_observations",
  "admin_projection_tables", "admin_projection_changes", "admin_projection_state",
];

export class RequestsDO extends DurableObject<Env> {
  private mainSchemaReady = false;
  private approxDetailBytes?: number;
  private liveHub?: AdminLiveHub;
  private live() { return this.liveHub ??= new AdminLiveHub(this.ctx); }
  private isMain() { return this.ctx.id.equals(this.env.REQUESTS.idFromName("main")); }
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, env); if (this.isMain()) this.ensureMainSchema(); }

  issueLiveTicket(): AdminLiveTicket {
    if (!this.isMain()) throw new Error("live_scope_mismatch");
    return this.live().issueTicket();
  }
  notifyAdmin(input: AdminLiveNoticeInput): void { if (this.isMain()) this.live().broadcast(input); }
  override fetch(request: Request): Response | Promise<Response> {
    if (this.isMain() && request.method === "GET" && new URL(request.url).pathname === "/connect") return this.live().upgrade(request);
    return new Response("not found", { status: 404 });
  }
  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void { this.live().handleMessage(ws, message); }
  override webSocketClose(ws: WebSocket, code: number): void { this.live().handleClose(ws, code); }
  override webSocketError(ws: WebSocket): void { this.live().handleClose(ws); }

  private readDetailBytes(): number {
    const n = this.ctx.storage.sql.exec<{ n: number }>("SELECT (SELECT COALESCE(SUM(bytes),0) FROM request_details) + (SELECT COALESCE(SUM(bytes),0) FROM tool_traces) AS n").one().n;
    this.approxDetailBytes = n;
    return n;
  }

  private ensureDetailBytes(): number {
    return this.approxDetailBytes ?? this.readDetailBytes();
  }

  private async scheduleMaintenance(now: number, urgent = false): Promise<void> {
    const target = now + (urgent ? ALARM_URGENT_MS : ALARM_IDLE_MS);
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || (urgent && existing > target)) await this.ctx.storage.setAlarm(target);
  }

  private ensureMainSchema(): void {
    if (this.mainSchemaReady) return;
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS requests (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, started INTEGER NOT NULL, thread TEXT NOT NULL, model TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, duration INTEGER, record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS requests_started ON requests(started);
      CREATE INDEX IF NOT EXISTS requests_thread ON requests(thread, started);
      CREATE INDEX IF NOT EXISTS requests_running_idx ON requests(started) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS requests_model_idx ON requests(model);
      CREATE TABLE IF NOT EXISTS request_details (id TEXT PRIMARY KEY, started INTEGER NOT NULL, bytes INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS request_details_started ON request_details(started, id);
      CREATE TABLE IF NOT EXISTS tool_traces (id TEXT PRIMARY KEY, thread TEXT NOT NULL, turn_id TEXT NOT NULL, call_id TEXT NOT NULL, started INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, payload TEXT, bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tool_traces_turn ON tool_traces(thread, turn_id);
      CREATE INDEX IF NOT EXISTS tool_traces_started ON tool_traces(started);
      CREATE INDEX IF NOT EXISTS tool_traces_running_idx ON tool_traces(started) WHERE json_extract(record,'$.status') = 'running';
      CREATE INDEX IF NOT EXISTS tool_traces_actor_turn_running ON tool_traces(thread, COALESCE(json_extract(record,'$.actor'),'thread'), turn_id) WHERE json_extract(record,'$.status') = 'running';
      CREATE INDEX IF NOT EXISTS tool_payload_started ON tool_traces(started, id) WHERE payload IS NOT NULL;
      CREATE TABLE IF NOT EXISTS ops_logs (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, level TEXT NOT NULL, event TEXT NOT NULL, thread TEXT, turn_id TEXT, code TEXT, record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ops_logs_at ON ops_logs(at DESC, seq DESC);
      CREATE INDEX IF NOT EXISTS ops_logs_level_seq ON ops_logs(level, seq DESC);
      CREATE TABLE IF NOT EXISTS turn_timings (thread TEXT NOT NULL, input_id TEXT NOT NULL, turn_id TEXT NOT NULL, ended INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(thread, input_id));
      CREATE INDEX IF NOT EXISTS turn_timings_ended ON turn_timings(thread, ended DESC);
      CREATE INDEX IF NOT EXISTS turn_timings_all_ended ON turn_timings(ended DESC);
      CREATE INDEX IF NOT EXISTS turn_timings_turn ON turn_timings(thread, turn_id);
    `);
    const cols = sql.exec<{ name: string }>("PRAGMA table_info(requests)").toArray();
    for (const [col, def] of [["turn_id", "TEXT"], ["ttft_ms", "INTEGER"], ["reasoning_tokens", "INTEGER"], ["cost_usd", "REAL"]] as const) {
      if (!cols.some(c => c.name === col)) sql.exec(`ALTER TABLE requests ADD COLUMN ${col} ${def}`);
    }
    sql.exec("CREATE INDEX IF NOT EXISTS tool_traces_actor_call ON tool_traces(thread,COALESCE(json_extract(record,'$.actor'),'thread'),call_id,started)");
    sql.exec("CREATE INDEX IF NOT EXISTS requests_actor_started ON requests(thread,json_extract(record,'$.actor'),started,id)");
    sql.exec("CREATE INDEX IF NOT EXISTS requests_turn ON requests(thread,turn_id)");
    sql.exec(`CREATE INDEX IF NOT EXISTS requests_trace_run_input ON requests(thread, ${RUN_ACTOR_SQL}, ${RUN_INPUT_SQL})`);
    sql.exec(`CREATE INDEX IF NOT EXISTS tool_traces_run_input ON tool_traces(thread, ${RUN_ACTOR_SQL}, ${RUN_INPUT_SQL})`);
    sql.exec(`CREATE INDEX IF NOT EXISTS requests_trace_input ON requests(thread, ${RUN_ACTOR_SQL}, ${INPUT_ID_SQL})`);
    sql.exec(`CREATE INDEX IF NOT EXISTS tool_traces_trace_input ON tool_traces(thread, ${RUN_ACTOR_SQL}, ${INPUT_ID_SQL})`);
    sql.exec("CREATE INDEX IF NOT EXISTS tool_traces_update_steps ON tool_traces(thread,turn_id,started DESC) WHERE json_extract(record,'$.name') = 'update_steps' AND COALESCE(json_extract(record,'$.actor'),'thread') = 'thread' AND json_extract(record,'$.status') != 'error'");
    for (const trigger of LEGACY_TRIGGERS) sql.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
    for (const table of LEGACY_TABLES) sql.exec(`DROP TABLE IF EXISTS ${table}`);
    this.mainSchemaReady = true;
  }

  private async upsertRequest(r: RequestRecord, writeDetail: (sql: SqlStorage) => number): Promise<void> {
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql, now = Date.now();
    if (r.startedAt < now - METADATA_MS) return;
    const prev = sql.exec<{ status: string }>("SELECT status FROM requests WHERE id = ?", r.id).toArray()[0];
    if (prev && prev.status !== "running" && (prev.status !== "interrupted" || r.status === "running")) return;
    const baseBytes = this.ensureDetailBytes();
    let delta = 0;
    this.ctx.storage.transactionSync(() => {
      sql.exec(`INSERT INTO requests(id,started,thread,model,purpose,status,input_tokens,output_tokens,cache_read,duration,record,turn_id,ttft_ms,reasoning_tokens,cost_usd)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET model=excluded.model, status=excluded.status, input_tokens=excluded.input_tokens,
        output_tokens=excluded.output_tokens,cache_read=excluded.cache_read,duration=excluded.duration,record=excluded.record,turn_id=excluded.turn_id,
        ttft_ms=excluded.ttft_ms,reasoning_tokens=excluded.reasoning_tokens,cost_usd=excluded.cost_usd`,
        r.id, r.startedAt, r.thread, requestModelKey(r.provider, r.model), r.purpose, r.status, r.inputTokens, r.outputTokens, r.cacheRead, r.durationMs, JSON.stringify(r), r.binding?.turnId ?? null, r.ttftMs ?? null, r.reasoningTokens ?? null, r.costUsd ?? null);
      if (r.startedAt >= now - DETAILS_MS) {
        delta = writeDetail(sql);
      } else {
        const prevBytes = sql.exec<{ bytes: number }>("SELECT bytes FROM request_details WHERE id = ?", r.id).toArray()[0]?.bytes ?? 0;
        sql.exec("DELETE FROM request_details WHERE id = ?", r.id);
        delta = -prevBytes;
      }
    });
    this.approxDetailBytes = Math.max(0, baseBytes + delta);
    this.live().broadcast({ topics: r.purpose === "conversation" || r.purpose === "subagent" ? ["usage", "chat"] : ["usage"], thread: r.thread, actor: r.actor });
    await this.scheduleMaintenance(now, this.approxDetailBytes >= DETAIL_TRIM_HIGH_WATER);
  }

  async record(detail: RequestDetail): Promise<void> {
    const r = detail.request;
    await this.upsertRequest(r, sql => {
      const prevBytes = sql.exec<{ bytes: number }>("SELECT bytes FROM request_details WHERE id = ?", r.id).toArray()[0]?.bytes ?? 0;
      const payload = JSON.stringify({ context: detail.context, ...(detail.response ? { response: detail.response } : {}) });
      const nextBytes = encoder.encode(payload).byteLength;
      sql.exec("INSERT INTO request_details(id,started,bytes,payload) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET started=excluded.started,bytes=excluded.bytes,payload=excluded.payload",
        r.id, r.startedAt, nextBytes, payload);
      return nextBytes - prevBytes;
    });
  }

  async recordCompletion(r: RequestRecord, response?: MessagePart): Promise<void> {
    await this.upsertRequest(r, sql => {
      if (response === undefined) return 0;
      const existing = sql.exec<{ bytes: number; payload: string }>("SELECT bytes, payload FROM request_details WHERE id=?", r.id).toArray()[0];
      if (!existing) return 0;
      try {
        const parsed = JSON.parse(existing.payload) as Record<string, unknown>;
        parsed.response = response;
        const nextPayload = JSON.stringify(parsed);
        const nextBytes = encoder.encode(nextPayload).byteLength;
        sql.exec("UPDATE request_details SET payload=?,bytes=? WHERE id=?", nextPayload, nextBytes, r.id);
        return nextBytes - existing.bytes;
      } catch { return 0; /* ignore corrupt legacy payload */ }
    });
  }

  async recordBatch(traces: ToolTrace[]): Promise<void> {
    if (!traces.length) return;
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql, now = Date.now(), baseBytes = this.ensureDetailBytes();
    let wrote = false, delta = 0;
    const chatActors = new Map<string, { thread: string; actor: string }>();
    this.ctx.storage.transactionSync(() => {
      for (const trace of traces) {
        if (trace.startedAt < now - METADATA_MS) continue;
        const prev = sql.exec<{ record: string; payload: string | null; bytes: number }>("SELECT record, payload, bytes FROM tool_traces WHERE id=?", trace.id).toArray()[0];
        const prevSummary = prev ? (JSON.parse(prev.record) as ToolSummary) : undefined;
        const prevStatus = prevSummary?.status;
        if (prevStatus && prevStatus !== "running") {
          const upgradingAborted = prevStatus === "aborted" && trace.startedAt >= now - DETAILS_MS;
          const upgradingInterrupted = prevStatus === "interrupted" && trace.status !== "running";
          if (!upgradingAborted && !upgradingInterrupted) continue;
          if (upgradingAborted) {
            const { arguments: args, result, structuredResult, ...rawSummary } = trace;
            const prevPayload = prev?.payload ? JSON.parse(prev.payload) as { arguments?: unknown; result?: unknown; structuredResult?: unknown } : {};
            const keepPrevCancellation = Boolean(prevSummary?.cancellation && !prevSummary.cancellation.pending);
            const nextSummary: ToolSummary = {
              ...rawSummary,
              status: "aborted",
              endedAt: prevSummary?.endedAt ?? trace.endedAt,
              ...(keepPrevCancellation ? { cancellation: prevSummary!.cancellation } : rawSummary.cancellation ? { cancellation: rawSummary.cancellation } : {}),
            };
            const mergedPayload = {
              arguments: args ?? prevPayload.arguments,
              result: keepPrevCancellation && prevPayload.result ? prevPayload.result : (result ?? prevPayload.result),
              ...(keepPrevCancellation && prevPayload.structuredResult ? { structuredResult: prevPayload.structuredResult } : (structuredResult ?? prevPayload.structuredResult) ? { structuredResult: structuredResult ?? prevPayload.structuredResult } : {}),
            };
            const payload = JSON.stringify(mergedPayload);
            const bytes = encoder.encode(payload).byteLength;
            sql.exec("UPDATE tool_traces SET record=?, payload=?, bytes=? WHERE id=?", JSON.stringify(nextSummary), payload, bytes, trace.id);
            delta += bytes - (prev?.bytes ?? 0);
            wrote = true;
            const actor = trace.actor ?? "thread";
            if (actor !== "thread" || trace.name === "update_steps") chatActors.set(`${trace.thread}\0${actor}`, { thread: trace.thread, actor });
            continue;
          }
        }
        const { arguments: args, result, structuredResult, ...summary } = trace;
        const payload = trace.startedAt >= now - DETAILS_MS ? JSON.stringify({ arguments: args, result, structuredResult }) : null;
        const bytes = payload === null ? 0 : encoder.encode(payload).byteLength;
        const q = "INSERT INTO tool_traces(id,thread,turn_id,call_id,started,revision,record,payload,bytes) VALUES(?,?,?,?,?,0,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record,payload=excluded.payload,bytes=excluded.bytes";
        const recJson = JSON.stringify(summary);
        try { sql.exec(q, trace.id, trace.thread, trace.binding.turnId, trace.callId, trace.startedAt, recJson, payload, bytes); }
        catch (e) {
          if (!(e instanceof Error) || !e.message.includes("UNIQUE constraint failed")) throw e;
          sql.exec(q, trace.id, trace.thread, trace.binding.turnId, `${trace.callId}#${trace.id.slice(0, 8)}`, trace.startedAt, recJson, payload, bytes);
        }
        delta += bytes - (prev?.bytes ?? 0);
        wrote = true;
        const actor = trace.actor ?? "thread";
        if (actor !== "thread" || trace.name === "update_steps") chatActors.set(`${trace.thread}\0${actor}`, { thread: trace.thread, actor });
      }
    });
    if (wrote) {
      this.approxDetailBytes = Math.max(0, baseBytes + delta);
      for (const target of chatActors.values()) this.live().broadcast({ topics: ["chat"], ...target });
      await this.scheduleMaintenance(now, this.approxDetailBytes >= DETAIL_TRIM_HIGH_WATER);
    }
  }

  private applyCancellationToRows(rows: { id: string; record: string; payload: string | null; bytes: number }[], status: "aborted" | "interrupted", endedAt: number, cancellation?: ToolCancellationInfo): { count: number; delta: number } {
    const sql = this.ctx.storage.sql;
    let delta = 0;
    for (const row of rows) {
      const s = JSON.parse(row.record) as ToolSummary;
      s.status = status;
      s.endedAt ??= endedAt;
      if (cancellation) s.cancellation = cancellation;
      if (cancellation && row.payload !== null) {
        try {
          const parsed = JSON.parse(row.payload) as { arguments?: unknown; result?: unknown; structuredResult?: unknown };
          const text = cancellation.message.slice(0, 12_000);
          const structText = JSON.stringify({ cancellation }, null, 2).slice(0, 12_000);
          const nextPayload = JSON.stringify({
            arguments: parsed.arguments,
            result: { text, chars: cancellation.message.length, truncated: cancellation.message.length > 12_000 },
            structuredResult: { text: structText, chars: structText.length, truncated: false },
          });
          const nextBytes = encoder.encode(nextPayload).byteLength;
          sql.exec("UPDATE tool_traces SET record=?, payload=?, bytes=? WHERE id=?", JSON.stringify(s), nextPayload, nextBytes, row.id);
          delta += nextBytes - row.bytes;
          continue;
        } catch {}
      }
      sql.exec("UPDATE tool_traces SET record=? WHERE id=?", JSON.stringify(s), row.id);
    }
    return { count: rows.length, delta };
  }

  async settleRunningTools(thread: string, actor: string, turnId: string | undefined, status: "aborted" | "interrupted", endedAt = Date.now(), cancellation?: ToolCancellationInfo): Promise<number> {
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql;
    const baseBytes = this.ensureDetailBytes();
    let res = { count: 0, delta: 0 };
    this.ctx.storage.transactionSync(() => {
      const rows = sql.exec<{ id: string; record: string; payload: string | null; bytes: number }>(
        `SELECT id, record, payload, bytes FROM tool_traces WHERE thread=? AND COALESCE(json_extract(record,'$.actor'),'thread')=? AND json_extract(record,'$.status')='running'${turnId ? " AND turn_id=?" : ""}`,
        thread, actor, ...(turnId ? [turnId] : []),
      ).toArray();
      res = this.applyCancellationToRows(rows, status, endedAt, cancellation);
    });
    if (res.delta !== 0) this.approxDetailBytes = Math.max(0, baseBytes + res.delta);
    if (res.count > 0) this.live().broadcast({ topics: ["chat"], thread, actor });
    return res.count;
  }

  async updateCancelledTools(thread: string, actor: string, sinceEndedAt: number, cancellation: ToolCancellationInfo, now = Date.now()): Promise<number> {
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql;
    const baseBytes = this.ensureDetailBytes();
    let res = { count: 0, delta: 0 };
    this.ctx.storage.transactionSync(() => {
      const rows = sql.exec<{ id: string; record: string; payload: string | null; bytes: number }>(
        `SELECT id, record, payload, bytes FROM tool_traces WHERE thread=? AND COALESCE(json_extract(record,'$.actor'),'thread')=? AND (json_extract(record,'$.status')='running' OR (json_extract(record,'$.status')='aborted' AND (json_extract(record,'$.endedAt') IS NULL OR CAST(json_extract(record,'$.endedAt') AS INTEGER)>=?)))`,
        thread, actor, sinceEndedAt,
      ).toArray();
      res = this.applyCancellationToRows(rows, "aborted", now, cancellation);
    });
    if (res.delta !== 0) this.approxDetailBytes = Math.max(0, baseBytes + res.delta);
    if (res.count > 0) this.live().broadcast({ topics: ["chat"], thread, actor });
    return res.count;
  }

  async recordTurnTiming(timing: TurnTiming): Promise<void> {
    this.ensureMainSchema();
    if (timing.endedAt < Date.now() - METADATA_MS) return;
    this.ctx.storage.sql.exec("INSERT INTO turn_timings(thread,input_id,turn_id,ended,revision,record) VALUES(?,?,?,?,0,?) ON CONFLICT(thread,input_id) DO UPDATE SET turn_id=excluded.turn_id,ended=excluded.ended,record=excluded.record",
      timing.thread, timing.inputId, timing.turnId, timing.endedAt, JSON.stringify(timing));
    this.live().broadcast({ topics: ["chat"], thread: timing.thread, actor: "thread" });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 3600_000);
  }

  recentTurns(thread?: string, limit = 20, excludeTurnId?: string): TurnTiming[] {
    this.ensureMainSchema();
    const where: string[] = [], args: (string | number)[] = [];
    if (thread) { where.push("thread = ?"); args.push(thread); }
    if (excludeTurnId) { where.push("turn_id != ?"); args.push(excludeTurnId); }
    return this.ctx.storage.sql.exec<{ record: string }>(`SELECT record FROM turn_timings${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY ended DESC LIMIT ?`, ...args, Math.min(100, Math.max(1, Math.trunc(limit)))).toArray().map(r => JSON.parse(r.record) as TurnTiming);
  }

  private insertDiag(entry: DiagRecord): void {
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT INTO ops_logs(at,level,event,thread,turn_id,code,record) VALUES(?,?,?,?,?,?,?)", entry.at, entry.level, entry.event, entry.thread ?? null, entry.turnId ?? null, entry.code ?? null, JSON.stringify(entry));
    const cutoff = sql.exec<{ seq: number }>("SELECT seq FROM ops_logs WHERE level = ? ORDER BY seq DESC LIMIT 1 OFFSET ?", entry.level, entry.level === "warn" ? MAX_WARN_DIAG_LOGS : MAX_ERROR_DIAG_LOGS).toArray()[0]?.seq;
    if (cutoff !== undefined) sql.exec("DELETE FROM ops_logs WHERE level = ? AND seq <= ?", entry.level, cutoff);
  }
  async recordDiag(entry: DiagRecord): Promise<void> { this.ensureMainSchema(); this.insertDiag(entry); if (entry.level === "error") this.live().broadcast({ topics: ["health"] }); if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 3600_000); }
  async recordDiagBatch(entries: DiagRecord[]): Promise<void> {
    if (!entries.length) return;
    this.ensureMainSchema();
    const slice = entries.slice(0, 50);
    this.ctx.storage.transactionSync(() => { for (const entry of slice) this.insertDiag(entry); });
    if (slice.some(e => e.level === "error")) this.live().broadcast({ topics: ["health"] });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 3600_000);
  }

  queryLogs(q: DiagQuery = {}): { logs: DiagRecord[]; next?: number } {
    this.ensureMainSchema();
    const where: string[] = [], args: (string | number)[] = [];
    if (q.since !== undefined) { where.push("at >= ?"); args.push(q.since); }
    if (q.until !== undefined) { where.push("at <= ?"); args.push(q.until); }
    for (const [col, val] of [["level", q.level], ["json_extract(record, '$.subsystem')", q.subsystem], ["event", q.event], ["code", q.code], ["json_extract(record, '$.fingerprint')", q.fingerprint], ["thread", q.thread], ["turn_id", q.turnId]] as const) {
      if (val) { where.push(col + " = ?"); args.push(val); }
    }
    if (q.excludeTurnId) { where.push("(turn_id IS NULL OR turn_id != ?)"); args.push(q.excludeTurnId); }
    if (q.before !== undefined) { where.push("seq < ?"); args.push(q.before); }
    const limit = Math.min(200, Math.max(1, Math.trunc(q.limit ?? 50)));
    const rows = this.ctx.storage.sql.exec<{ seq: number; record: string }>(`SELECT seq, record FROM ops_logs${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY seq DESC LIMIT ?`, ...args, limit + 1).toArray();
    const page = rows.slice(0, limit);
    return { logs: page.map(r => ({ ...JSON.parse(r.record) as DiagRecord, seq: r.seq })), ...(rows.length > limit ? { next: page.at(-1)!.seq } : {}) };
  }

  healthSummary(now = Date.now()) {
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql;
    const detailBytes = this.readDetailBytes();
    const counts = sql.exec<{ level: string; n: number }>("SELECT level, COUNT(*) AS n FROM ops_logs WHERE at >= ? GROUP BY level", now - 3600_000).toArray();
    return { detailBytes, maxDetailBytes: MAX_DETAIL_BYTES, detailUtilization: detailBytes / MAX_DETAIL_BYTES, recentErrors1h: counts.find(r => r.level === "error")?.n ?? 0, recentWarns1h: counts.find(r => r.level === "warn")?.n ?? 0 };
  }

  private filter(q: RequestFilters) {
    const where = ["started >= ?", "started <= ?"], args: (string | number)[] = [q.since, q.until];
    for (const [col, val] of [["thread", q.thread], ["model", q.model], ["status", q.status], ["purpose", q.purpose], ["turn_id", q.turnId]] as const) {
      if (val) { where.push(col + " = ?"); args.push(val); }
    }
    if (q.actor) {
      where.push(q.actor === "thread" ? "COALESCE(json_extract(record,'$.actor'),'thread') = ?" : "json_extract(record,'$.actor') = ?");
      args.push(q.actor);
    }
    if (q.excludeTurnId) { where.push("(turn_id IS NULL OR turn_id != ?)"); args.push(q.excludeTurnId); }
    return { where: where.join(" AND "), args };
  }

  list(q: RequestQuery) {
    this.ensureMainSchema();
    const { where, args } = this.filter(q);
    const rows = this.ctx.storage.sql.exec<{ seq: number; model: string; record: string; available: number }>(
      `SELECT seq, model, record, EXISTS(SELECT 1 FROM request_details d WHERE d.id=requests.id) AS available FROM requests WHERE ${where}${q.before ? " AND seq < ?" : ""} ORDER BY seq DESC LIMIT ?`,
      ...args, ...(q.before ? [q.before] : []), q.limit + 1,
    ).toArray();
    const page = rows.slice(0, q.limit);
    const requests = page.map(row => {
      const rec = JSON.parse(row.record) as RequestRecord;
      return { ...rec, model: requestModelKey(rec.provider, row.model || rec.model), seq: row.seq, detailAvailable: !!row.available };
    });
    return { requests, ...(rows.length > q.limit ? { next: page.at(-1)!.seq } : {}) };
  }

  usage(q: RequestFilters) {
    this.ensureMainSchema();
    const { where, args } = this.filter(q), sql = this.ctx.storage.sql;
    const cols = "COUNT(*) AS requests, COALESCE(SUM(CASE WHEN status IN ('error','aborted','interrupted') THEN 1 ELSE 0 END),0) AS failed, COALESCE(SUM(CASE WHEN status='running' THEN 1 ELSE 0 END),0) AS running, COUNT(input_tokens) AS measured, COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens, COALESCE(SUM(reasoning_tokens),0) AS reasoningTokens, COALESCE(SUM(cache_read),0) AS cacheRead, COALESCE(SUM(CASE WHEN cache_read IS NOT NULL THEN input_tokens ELSE 0 END),0) AS cacheInputTokens, COUNT(cache_read) AS cacheMeasured, COUNT(cost_usd) AS costMeasured, SUM(cost_usd) AS costUsd, COALESCE(SUM(CASE WHEN status='done' AND duration IS NOT NULL THEN 1 ELSE 0 END),0) AS doneCount, AVG(CASE WHEN status='done' AND duration IS NOT NULL THEN duration END) AS avgDuration, AVG(CASE WHEN status='done' AND ttft_ms IS NOT NULL THEN ttft_ms END) AS avgTtft, AVG(CASE WHEN status='done' THEN COALESCE(json_extract(record,'$.firstEventMs'), ttft_ms) END) AS avgFirstEvent";
    type UsageAgg = { requests: number; failed: number; running: number; measured: number; inputTokens: number; outputTokens: number; reasoningTokens: number; cacheRead: number; cacheInputTokens: number; cacheMeasured: number; costMeasured: number; costUsd: number | null; doneCount: number; avgDuration: number | null; avgTtft: number | null; avgFirstEvent: number | null };
    const summaryRow = sql.exec<UsageAgg>(`SELECT ${cols} FROM requests WHERE ${where}`, ...args).one();
    const pct = sql.exec<{ p50: number | null; p95: number | null }>(`WITH ranked AS (SELECT duration, ROW_NUMBER() OVER (ORDER BY duration) AS rn, COUNT(*) OVER () AS total FROM requests WHERE ${where} AND status='done' AND duration IS NOT NULL) SELECT MAX(CASE WHEN rn = (total + 1) / 2 THEN duration END) AS p50, MAX(CASE WHEN rn = CAST((total * 95 + 99) / 100 AS INTEGER) THEN duration END) AS p95 FROM ranked`, ...args).toArray()[0];
    const bucket = q.until - q.since <= 2 * DAY ? 3600_000 : DAY;
    return {
      summary: { ...summaryRow, durationP50: pct?.p50 ?? null, durationP95: pct?.p95 ?? null },
      series: sql.exec(`SELECT CAST((started + 28800000) / ? AS INTEGER) * ? - 28800000 AS at, ${cols} FROM requests WHERE ${where} GROUP BY at ORDER BY at`, bucket, bucket, ...args).toArray(),
      models: sql.exec(`SELECT model, ${cols} FROM requests WHERE ${where} GROUP BY model ORDER BY inputTokens + outputTokens DESC`, ...args).toArray(),
      choices: sql.exec<{ model: string }>("SELECT DISTINCT model FROM requests ORDER BY model").toArray().map(r => r.model),
      bucket, retainedSince: sql.exec<{ at: number | null }>("SELECT MIN(started) AS at FROM requests").one().at,
      retention: { metadataDays: 30, detailsDays: 7, maxRequests: MAX_REQUESTS, maxDetailBytes: MAX_DETAIL_BYTES },
    };
  }

  requestSnapshot(id: string, metadataOnly = false) {
    this.ensureMainSchema();
    const r = this.ctx.storage.sql.exec<{ record: string }>("SELECT record FROM requests WHERE id=?", id).toArray()[0];
    if (!r) return;
    const d = this.ctx.storage.sql.exec<{ payload: string }>("SELECT payload FROM request_details WHERE id=?", id).toArray()[0];
    const request: RequestRecord = JSON.parse(r.record);
    if (!d) return { request, context: undefined, response: undefined, responseAvailable: false, bodyDeferred: metadataOnly, detailAvailable: false };
    try {
      const parsed = JSON.parse(d.payload) as {
        context?: Omit<RequestDetail["context"], "system" | "messages"> & { system?: RequestDetail["context"]["system"] & { blob?: string }; toolsBlob?: string; messages?: (RequestDetail["context"]["messages"][number] & { blob?: string })[] };
        response?: MessagePart;
      };
      const resp = parsed.response ? (metadataOnly ? { ...parsed.response, text: "" } : parsed.response) : undefined, ctx = parsed.context;
      if (!ctx || Boolean(ctx.system?.blob || ctx.toolsBlob || ctx.messages?.some(m => m.blob))) {
        return { request, context: undefined, response: resp, responseAvailable: !!resp, bodyDeferred: metadataOnly, detailAvailable: false };
      }
      return { request, context: metadataOnly ? { ...ctx, system: { ...ctx.system, text: "" }, messages: [], tools: [] } : ctx, response: resp, responseAvailable: !!resp, bodyDeferred: metadataOnly, detailAvailable: true };
    } catch { return { request, context: undefined, response: undefined, responseAvailable: false, bodyDeferred: metadataOnly, detailAvailable: false }; }
  }

  detail(id: string, metadataOnly = false) {
    this.ensureMainSchema();
    const snap = this.requestSnapshot(id, metadataOnly);
    if (!snap) return;
    const { request } = snap, sql = this.ctx.storage.sql;
    let tools: ToolSummary[] = [];
    if (request.binding) {
      const rows = sql.exec<{ record: string; available: number }>("SELECT record, payload IS NOT NULL AS available FROM tool_traces WHERE thread=? AND COALESCE(json_extract(record,'$.actor'),'thread')=? AND turn_id=? ORDER BY started, id", request.thread, request.actor, request.binding.turnId)
        .toArray().map(row => ({ ...JSON.parse(row.record) as ToolSummary, detailAvailable: !!row.available }));
      if (request.toolCalls === undefined) {
        tools = rows;
      } else if (Array.isArray(request.toolCalls) && request.toolCalls.length) {
        const calls = new Set(request.toolCalls.map(c => c.id));
        tools = rows.filter(t => calls.has(t.callId) || (!!t.parentCallId && calls.has(t.parentCallId)));
      }
    }
    const related = request.binding ? sql.exec<{ record: string }>("SELECT record FROM requests WHERE thread=? AND turn_id=? ORDER BY started,seq", request.thread, request.binding.turnId).toArray().map(row => JSON.parse(row.record) as RequestRecord) : [];
    return { ...snap, tools, related };
  }

  toolDetail(id: string, metadataOnly = false) {
    this.ensureMainSchema();
    const row = this.ctx.storage.sql.exec<{ record: string; payload: string | null }>("SELECT record,payload FROM tool_traces WHERE id=?", id).toArray()[0];
    if (!row) return;
    const summary = JSON.parse(row.record) as ToolSummary;
    if (metadataOnly) return { ...summary, bodyDeferred: true, detailAvailable: !!row.payload };
    return { ...summary, ...(row.payload ? JSON.parse(row.payload) as Pick<ToolTrace, "arguments" | "result" | "structuredResult"> : {}), detailAvailable: !!row.payload };
  }

  turnProgress(thread: string, turns: string[]): TurnProgress[] {
    this.ensureMainSchema();
    if (!turns.length) return [];
    const sql = this.ctx.storage.sql, turnSet = new Set(turns), activeTurns = new Set<string>();
    for (const row of sql.exec<{ thread: string; turn_id: string | null }>("SELECT thread, turn_id FROM requests WHERE status='running'")) if (row.thread === thread && row.turn_id && turnSet.has(row.turn_id)) activeTurns.add(row.turn_id);
    for (const row of sql.exec<{ thread: string; turn_id: string }>("SELECT thread, turn_id FROM tool_traces WHERE json_extract(record,'$.status')='running'")) if (row.thread === thread && turnSet.has(row.turn_id)) activeTurns.add(row.turn_id);
    return sql.exec<{ turnId: string; steps: string | null }>(`SELECT t.value AS turnId, (SELECT json_extract(k.record,'$.steps') FROM tool_traces k WHERE k.thread=? AND k.turn_id=t.value AND json_extract(k.record,'$.name')='update_steps' AND COALESCE(json_extract(k.record,'$.actor'),'thread')='thread' AND json_extract(k.record,'$.status')!='error' AND json_type(k.record,'$.steps')='array' ORDER BY k.started DESC LIMIT 1) AS steps FROM json_each(?) t`, thread, JSON.stringify(turns))
      .toArray().filter(r => activeTurns.has(r.turnId) || r.steps).map(r => ({ turnId: r.turnId, active: activeTurns.has(r.turnId), steps: r.steps ? JSON.parse(r.steps) : [] }));
  }

  turnTrace(thread: string, turnId: string): TurnTrace {
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql;
    const seenReq = new Set<string>(), seenTool = new Set<string>(), seenTurn = new Set<string>(), seenDisp = new Set<string>();
    const observations: TraceObservation[] = [], queue: { actor: string; inputId: string; dispatch: string; checkReport: boolean; startedAt?: number }[] = [];
    let truncated = false;
    const pushObs = (obs: TraceObservation) => {
      if (observations.length >= MAX_TRACE_OBS) { truncated = true; return false; }
      observations.push(obs); return true;
    };
    const addReq = (r: RequestRecord, dispatch: string) => {
      if (seenReq.has(r.id)) return; seenReq.add(r.id);
      pushObs({
        id: r.id, kind: "model", actor: r.actor, turn: r.binding?.turnId ?? "request:" + r.id,
        inputId: r.binding?.runInputId || r.binding?.inputId || "", label: requestModelKey(r.provider, r.model), status: r.status,
        started: r.startedAt, ended: r.endedAt, input: r.inputTokens, output: r.outputTokens, cached: r.cacheRead, written: r.cacheWrite,
        reasoning: r.reasoningTokens, cost: r.costUsd ?? null, firstEvent: r.firstEventMs ?? r.ttftMs ?? null, firstToken: r.ttftMs ?? null,
        alarmWait: r.alarmWaitMs ?? null, ...(r.stopReason ? { stopReason: r.stopReason } : {}), ...(r.error ? { error: r.error } : {}),
        callId: "", calls: r.toolCalls?.map(c => c.id) ?? [], parentCall: "", dispatch,
      });
    };
    const addTool = (t: ToolSummary, dispatch: string) => {
      if (seenTool.has(t.id)) return; seenTool.add(t.id);
      pushObs({
        id: t.id, kind: "tool", actor: t.actor ?? "thread", turn: t.binding.turnId,
        inputId: t.binding.runInputId || t.binding.inputId || "", label: t.name, status: t.status,
        started: t.startedAt, ended: t.endedAt, input: null, output: null, cached: null, written: null,
        reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null,
        callId: t.callId, calls: [], parentCall: t.parentCallId ?? "", dispatch,
        ...(t.dispatch ? { dispatchActor: t.dispatch.actor } : {}),
        ...(t.cancellation ? { cancellation: t.cancellation } : {}),
      });
      if (t.dispatch && queue.length + seenDisp.size < MAX_DISPATCHES) {
        const key = `${t.dispatch.actor}\0${t.dispatch.inputId}`;
        if (!seenDisp.has(key)) { seenDisp.add(key); queue.push({ actor: t.dispatch.actor, inputId: t.dispatch.inputId, dispatch: t.id, checkReport: true, startedAt: t.startedAt }); }
      }
    };
    const addTurn = (m: TurnTiming, dispatch: string) => {
      if (seenTurn.has(m.inputId)) return; seenTurn.add(m.inputId);
      pushObs({
        id: m.inputId, kind: "turn", actor: "thread", turn: m.turnId, inputId: m.inputId, label: m.origin, status: m.status,
        started: m.receivedAt, ended: m.endedAt, input: null, output: null, cached: null, written: null,
        reasoning: null, cost: null, firstEvent: null, firstToken: null, alarmWait: null,
        callId: "", calls: [], parentCall: "", dispatch,
        timing: { queue: m.queueWaitMs, firstVisible: m.firstDeliveredAt === null ? null : Math.max(0, m.firstDeliveredAt - m.receivedAt), delivery: m.deliveryWaitMs },
      });
    };
    const queryBindingRecords = (table: "requests" | "tool_traces", actorName: string, targetInput: string) => [
      ...sql.exec<{ record: string }>(`SELECT record FROM ${table} WHERE thread=? AND ${RUN_ACTOR_SQL}=? AND ${RUN_INPUT_SQL}=?`, thread, actorName, targetInput),
      ...sql.exec<{ record: string }>(`SELECT record FROM ${table} WHERE thread=? AND ${RUN_ACTOR_SQL}=? AND ${INPUT_ID_SQL}=?`, thread, actorName, targetInput),
    ];
    const collectSubagentReports = (actorName: string, targetInput: string, dispatchAt: number) => {
      const prefixStart = `subagent-report:${actorName}:`, prefixEnd = `subagent-report:${actorName};`, exactReport = `${prefixStart}${targetInput}`;
      const absorbedReports = new Set<string>();
      for (const table of ["requests", "tool_traces"] as const) {
        for (const row of sql.exec<{ runInput: string }>(`SELECT DISTINCT ${RUN_INPUT_SQL} AS runInput FROM ${table} WHERE thread=? AND ${RUN_ACTOR_SQL}=? AND ${INPUT_ID_SQL}=? AND ${RUN_INPUT_SQL}!='' AND ${RUN_INPUT_SQL}!=?`, thread, actorName, targetInput, targetInput)) {
          absorbedReports.add(`${prefixStart}${row.runInput}`);
        }
      }
      const candidates = new Map<string, { minAt: number; maxAt: number; timings: TurnTiming[] }>();
      const touch = (id: string, start: number, end: number | null, timing?: TurnTiming) => {
        if (!id.startsWith(prefixStart)) return;
        const hi = end ?? start, cur = candidates.get(id);
        if (!cur) candidates.set(id, { minAt: start, maxAt: hi, timings: timing ? [timing] : [] });
        else { cur.minAt = Math.min(cur.minAt, start); cur.maxAt = Math.max(cur.maxAt, hi); if (timing) cur.timings.push(timing); }
      };
      for (const row of sql.exec<{ input_id: string; record: string }>("SELECT input_id, record FROM turn_timings WHERE thread=? AND input_id>=? AND input_id<?", thread, prefixStart, prefixEnd)) {
        const m = JSON.parse(row.record) as TurnTiming;
        touch(row.input_id, Math.max(m.receivedAt, m.admittedAt), m.endedAt, m);
      }
      for (const col of [RUN_INPUT_SQL, INPUT_ID_SQL]) {
        for (const row of sql.exec<{ record: string }>(`SELECT record FROM requests WHERE thread=? AND ${RUN_ACTOR_SQL}='thread' AND ${col}>=? AND ${col}<?`, thread, prefixStart, prefixEnd)) {
          const r = JSON.parse(row.record) as RequestRecord;
          const id = col === INPUT_ID_SQL ? r.binding?.inputId : (r.binding?.runInputId || r.binding?.inputId);
          if (id) touch(id, r.startedAt, r.endedAt);
        }
        for (const row of sql.exec<{ record: string }>(`SELECT record FROM tool_traces WHERE thread=? AND ${RUN_ACTOR_SQL}='thread' AND ${col}>=? AND ${col}<?`, thread, prefixStart, prefixEnd)) {
          const t = JSON.parse(row.record) as ToolSummary;
          const id = col === INPUT_ID_SQL ? t.binding.inputId : (t.binding.runInputId || t.binding.inputId);
          if (id) touch(id, t.startedAt, t.endedAt);
        }
      }
      const exactSpan = candidates.get(exactReport);
      let episodeEnd = exactSpan && exactSpan.maxAt >= dispatchAt ? exactSpan.maxAt : undefined;
      if (episodeEnd === undefined) {
        for (const table of ["requests", "tool_traces"] as const) {
          const at = sql.exec<{ at: number | null }>(`SELECT MIN(first_at) AS at FROM (SELECT MIN(started) AS first_at, MAX(CASE WHEN ${INPUT_ID_SQL}=? THEN 1 ELSE 0 END) AS has_cur FROM ${table} WHERE thread=? AND ${RUN_ACTOR_SQL}=? AND ${RUN_INPUT_SQL}!='' AND ${RUN_INPUT_SQL}!=? GROUP BY ${RUN_INPUT_SQL}) WHERE first_at>? AND has_cur=0`, targetInput, thread, actorName, targetInput, dispatchAt).one().at;
          if (at !== null && (episodeEnd === undefined || at < episodeEnd)) episodeEnd = at;
        }
      }
      return [...candidates.entries()].filter(([id, span]) => {
        if (id === exactReport || absorbedReports.has(id)) return span.maxAt >= dispatchAt;
        return LIFECYCLE_REPORT_RE.test(id.slice(prefixStart.length)) && span.minAt >= dispatchAt && (episodeEnd === undefined || span.minAt <= episodeEnd);
      }).sort((a, b) => a[1].minAt - b[1].minAt);
    };

    if (turnId.startsWith("request:")) {
      const reqRow = sql.exec<{ record: string }>("SELECT record FROM requests WHERE id=? AND thread=?", turnId.slice(8), thread).toArray()[0];
      if (reqRow) {
        const rec = JSON.parse(reqRow.record) as RequestRecord;
        addReq(rec, "");
        if (rec.binding) {
          for (const row of sql.exec<{ record: string }>("SELECT record FROM tool_traces WHERE thread=? AND COALESCE(json_extract(record,'$.actor'),'thread')=? AND turn_id=?", thread, rec.actor, rec.binding.turnId)) {
            const tool = JSON.parse(row.record) as ToolSummary;
            if (!rec.toolCalls?.length || rec.toolCalls.some(c => c.id === tool.callId || c.id === tool.parentCallId)) addTool(tool, "");
          }
        }
      }
    } else {
      for (const row of sql.exec<{ record: string }>("SELECT record FROM requests WHERE thread=? AND turn_id=?", thread, turnId)) addReq(JSON.parse(row.record) as RequestRecord, "");
      for (const row of sql.exec<{ record: string }>("SELECT record FROM tool_traces WHERE thread=? AND turn_id=?", thread, turnId)) addTool(JSON.parse(row.record) as ToolSummary, "");
      for (const row of sql.exec<{ record: string }>("SELECT record FROM turn_timings WHERE thread=? AND turn_id=?", thread, turnId)) addTurn(JSON.parse(row.record) as TurnTiming, "");
    }

    while (queue.length && !truncated) {
      const { actor, inputId, dispatch, checkReport, startedAt } = queue.shift()!;
      for (const row of queryBindingRecords("requests", actor, inputId)) addReq(JSON.parse(row.record) as RequestRecord, dispatch);
      for (const row of queryBindingRecords("tool_traces", actor, inputId)) addTool(JSON.parse(row.record) as ToolSummary, dispatch);
      if (checkReport) {
        for (const [reportInput, span] of collectSubagentReports(actor, inputId, startedAt ?? 0)) {
          const rKey = `thread\0${reportInput}`;
          if (!seenDisp.has(rKey) && queue.length + seenDisp.size < MAX_DISPATCHES) {
            seenDisp.add(rKey);
            queue.push({ actor: "thread", inputId: reportInput, dispatch: reportInput, checkReport: false });
            for (const m of span.timings) addTurn(m, reportInput);
          }
        }
      }
    }

    observations.sort((a, b) => a.started - b.started || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
    let started = observations[0]?.started ?? 0, last = observations[0] ? (observations[0].ended ?? observations[0].started) : 0;
    let requests = 0, tools = 0, failures = 0, running = 0, inputSum = 0, outputSum = 0, cachedSum = 0, cacheInputSum = 0, costSum = 0;
    let hasInput = false, hasOutput = false, hasCached = false, hasCost = false;
    const childActors = new Set<string>();
    for (const o of observations) {
      if (o.started < started) started = o.started;
      const end = o.ended ?? o.started; if (end > last) last = end;
      if (o.actor !== "thread") childActors.add(o.actor);
      if (o.kind === "model") requests++; else if (o.kind === "tool") tools++;
      if (o.status === "running") running++;
      else if (o.status === "error" || o.status === "failed" || o.status === "aborted" || o.status === "interrupted") failures++;
      if (o.input !== null) { inputSum += o.input; hasInput = true; }
      if (o.output !== null) { outputSum += o.output; hasOutput = true; }
      if (o.cached !== null) { cachedSum += o.cached; hasCached = true; if (o.input !== null) cacheInputSum += o.input; }
      if (o.cost !== null) { costSum += o.cost; hasCost = true; }
    }
    return {
      thread, turnId, started, last, requests, tools, children: childActors.size, failures, running,
      input: hasInput ? inputSum : null, output: hasOutput ? outputSum : null,
      cached: hasCached ? cachedSum : null, cacheInput: hasCached ? cacheInputSum : null,
      cost: hasCost ? costSum : null, truncated, observations,
    };
  }

  override async alarm(): Promise<void> {
    if (!this.isMain()) { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); return; }
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql, now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const row of sql.exec<{ id: string; record: string }>("SELECT id, record FROM requests WHERE status='running' AND started < ? LIMIT 500", now - 3600_000)) {
        const r = JSON.parse(row.record) as RequestRecord; r.status = "interrupted";
        sql.exec("UPDATE requests SET status='interrupted', record=? WHERE id=?", JSON.stringify(r), row.id);
      }
      for (const row of sql.exec<{ id: string; record: string }>("SELECT id, record FROM tool_traces WHERE started < ? AND json_extract(record,'$.status')='running' LIMIT 500", now - 3600_000)) {
        const t = JSON.parse(row.record) as ToolSummary; t.status = "interrupted";
        sql.exec("UPDATE tool_traces SET record=? WHERE id=?", JSON.stringify(t), row.id);
      }
      sql.exec("DELETE FROM requests WHERE started < ?", now - METADATA_MS);
      sql.exec("DELETE FROM tool_traces WHERE started < ?", now - METADATA_MS);
      sql.exec("DELETE FROM ops_logs WHERE at < ?", now - METADATA_MS);
      sql.exec("DELETE FROM turn_timings WHERE ended < ?", now - METADATA_MS);
      sql.exec("DELETE FROM request_details WHERE started < ? OR NOT EXISTS (SELECT 1 FROM requests r WHERE r.id = request_details.id)", now - DETAILS_MS);
      sql.exec("UPDATE tool_traces SET payload=NULL, bytes=0 WHERE payload IS NOT NULL AND started < ?", now - DETAILS_MS);
      sql.exec("DELETE FROM requests WHERE seq IN (SELECT seq FROM requests ORDER BY seq DESC LIMIT -1 OFFSET ?)", MAX_REQUESTS);
      sql.exec("DELETE FROM request_details WHERE NOT EXISTS (SELECT 1 FROM requests r WHERE r.id = request_details.id)");
      sql.exec("DELETE FROM turn_timings WHERE rowid IN (SELECT rowid FROM turn_timings ORDER BY ended DESC LIMIT -1 OFFSET ?)", MAX_TURN_TIMINGS);
      sql.exec("DELETE FROM tool_traces WHERE rowid IN (SELECT rowid FROM tool_traces ORDER BY started DESC LIMIT -1 OFFSET ?)", MAX_TOOL_TRACES);

      let bytes = this.readDetailBytes();
      if (bytes >= DETAIL_TRIM_HIGH_WATER) {
        for (let i = 0; i < 16 && bytes > DETAIL_TRIM_TARGET; i++) {
          const reqOld = sql.exec<{ id: string; started: number; bytes: number }>("SELECT id,started,bytes FROM request_details ORDER BY started,id LIMIT 64").toArray();
          const toolOld = sql.exec<{ id: string; started: number; bytes: number }>("SELECT id,started,bytes FROM tool_traces WHERE payload IS NOT NULL ORDER BY started,id LIMIT 64").toArray();
          const batch = [...reqOld.map(x => ({ ...x, k: "r" as const })), ...toolOld.map(x => ({ ...x, k: "t" as const }))].sort((a, b) => a.started - b.started || a.id.localeCompare(b.id)).slice(0, 64);
          if (!batch.length) break;
          for (const item of batch) {
            if (item.k === "r") sql.exec("DELETE FROM request_details WHERE id=?", item.id);
            else sql.exec("UPDATE tool_traces SET payload=NULL, bytes=0 WHERE id=?", item.id);
            bytes -= item.bytes;
            if (bytes <= DETAIL_TRIM_TARGET) break;
          }
        }
      }
      this.approxDetailBytes = Math.max(0, bytes);
      this.live().pruneExpired(now);
    });
    const remainingBytes = this.approxDetailBytes ?? 0;
    const hasRows = sql.exec<{ p: number }>("SELECT EXISTS(SELECT 1 FROM requests) OR EXISTS(SELECT 1 FROM tool_traces) OR EXISTS(SELECT 1 FROM ops_logs) OR EXISTS(SELECT 1 FROM turn_timings) AS p").one().p;
    if (hasRows || remainingBytes >= DETAIL_TRIM_HIGH_WATER) {
      await this.ctx.storage.setAlarm(Date.now() + (remainingBytes >= DETAIL_TRIM_HIGH_WATER ? ALARM_RETRY_MS : ALARM_IDLE_MS));
    }
  }
}
