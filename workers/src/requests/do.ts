import { ExecutionStore, type TraceQuery } from "./executions";
import { PiStore } from "./pi-store";
import type { PiSpan } from "./execution-contracts";
import { ToolStore } from "./tool-store";
import { ContextStore, contextMetadata } from "./context-store";
import { MAX_CODEMODE_CATALOG_BYTES, MAX_CODEMODE_CATALOGS, type StoredCodemodeCatalog } from "./codemode-catalog";
import { ProjectionStore, CHAT_NOTIFY_TABLES, viewName, type ProjectionBatch } from "./projection";
import { AdminLiveHub } from "./live-hub";
import type { AdminLiveTopic } from "./live-types";
import { AgentReadView } from "./view";
import { subagentName, RETENTION_MS, type SubagentMeta } from "../subagent/model";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import type { RequestDetail, RequestFilters, RequestQuery, RequestRecord, ToolTrace, ToolSummary, TurnTiming } from "./types";
import type { MessagePart } from "./snapshot";
import { deleteRequestDetail, ensureSnapshotBlobSchema, hydrateDetailPayload, pruneUnreferencedBlobs, storeDetailPayload, type StoredRequestPayload } from "./snapshot-blobs";
import { readAgentTopology, type AgentTopology } from "./topology";
import type { SubagentActivity } from "../subagent/activity";
import { RequestRetention, REQUEST_RETENTION } from "./retention";
import type { DiagQuery, DiagRecord } from "../shared/diagnostics";

export type TelemetryBatchItem =
  | { kind: "tool"; trace: ToolTrace }
  | { kind: "settle_tools"; thread: string; actor: string; turnId?: string; status: "aborted" | "interrupted"; endedAt: number };

const DAY = 86_400_000;
const MAX_ERROR_DIAG_LOGS = 1500;
const MAX_WARN_DIAG_LOGS = 500;
type Row = { seq: number; record: string; available: number };

export class RequestsDO extends DurableObject<Env> {
  private mainSchemaReady = false;
  private executions?: ExecutionStore;
  private executionStore() {
    this.ensureMainSchema();
    return this.executions ??= new ExecutionStore(this.ctx.storage.sql);
  }
  agentTraces(q: TraceQuery) { return this.executionStore().list(q); }
  agentTraceAnalysis(thread: string, root: string) { return this.executionStore().analysis(thread, root); }
  agentTraceDetail(thread: string, root: string, cursor?: import("../admin/pagination").AdminCursor, onlyIssues = false) { return this.executionStore().detail(thread, root, cursor, onlyIssues); }
  async recordPiSpans(spans: PiSpan[]) {
    this.ctx.storage.transactionSync(() => {
      new PiStore(this.ctx.storage.sql).write(spans);
    });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 86400_000);
  }
  piSpans(actor: string, input: string, before: number, request?: string) { return new PiStore(this.ctx.storage.sql).page(actor, input, before, request); }
  contextTimeline(...args: Parameters<ContextStore["timeline"]>) {
    this.ensureMainSchema();
    return new ContextStore(this.ctx.storage.sql).timeline(...args);
  }
  contextInspection(id: string) {
    this.ensureMainSchema();
    return new ContextStore(this.ctx.storage.sql).inspect(id);
  }
  contextPart(id: string, part: string) {
    this.ensureMainSchema();
    return new ContextStore(this.ctx.storage.sql).part(id, part);
  }
  codemodeTools(id: string) {
    this.ensureMainSchema();
    return new ContextStore(this.ctx.storage.sql).codemode(id);
  }
  private topologyCache?: AgentTopology;
  private liveHub?: AdminLiveHub;
  private live() { return this.liveHub ??= new AdminLiveHub(this.ctx); }
  private isMain() { return this.ctx.id.equals(this.env.REQUESTS.idFromName("main")); }
  issueLiveTicket() {
    if (!this.isMain()) throw new Error("live_scope_mismatch");
    return this.live().issueTicket();
  }
  notifyAdmin(input: { topics: AdminLiveTopic[]; thread?: string; actor?: string }): void {
    if (this.isMain()) this.live().broadcast(input);
  }
  override fetch(request: Request): Response | Promise<Response> {
    if (this.isMain() && request.method === "GET" && new URL(request.url).pathname === "/connect") {
      return this.live().upgrade(request);
    }
    return new Response("not found", { status: 404 });
  }
  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void { this.live().handleMessage(ws, message); }
  override webSocketClose(ws: WebSocket): void { this.live().handleClose(ws); }
  override webSocketError(ws: WebSocket): void { this.live().handleClose(ws); }
  private retentionStore?: RequestRetention;
  private retention() {
    this.ensureMainSchema();
    return this.retentionStore ??= new RequestRetention(this.ctx.storage);
  }
  private readonly projection = new ProjectionStore(this.ctx, this.env);
  projectionStatus() { const state = this.projection.status(); return { ready: !!state?.ready, syncedAt: state?.synced_at ?? null }; }
  private readView() { const state = this.projection.status(); if (!state?.ready) throw new Error("view_pending"); return new AgentReadView(this.projection, state.scope); }
  async applyProjection(batch: ProjectionBatch): Promise<void> {
    this.projection.apply(batch);
    if (batch.scope.startsWith("sub:")) {
      const row = await this.projection.db.get<{value:string}>("SELECT value FROM meta WHERE key='subagent'");
      const meta: SubagentMeta | undefined = row ? JSON.parse(row.value) : undefined;
      if (meta?.endedAt) await this.ctx.storage.setAlarm(meta.endedAt + RETENTION_MS);
      else await this.ctx.storage.deleteAlarm();
    }
    if (batch.complete) {
      const topics: AdminLiveTopic[] = batch.notifyTopics ? [...batch.notifyTopics] : (() => {
        let chat = false, subagents = false;
        for (const change of batch.changes) {
          if (CHAT_NOTIFY_TABLES.has(change.table_name)) chat = true;
          if (change.table_name === "subagents") subagents = true;
        }
        return chat ? (subagents ? ["chat", "topology"] : ["chat"]) : [];
      })();
      if (topics.length) {
        let thread: string | undefined, actor: string | undefined;
        if (batch.scope.startsWith("thread:")) thread = batch.scope.slice(7);
        else if (batch.scope.startsWith("sub:")) {
          const rest = batch.scope.slice(4), sep = rest.lastIndexOf(":");
          if (sep > 0) { thread = rest.slice(0, sep); actor = rest.slice(sep + 1); }
        }
        if (thread) {
          this.ctx.waitUntil(this.env.REQUESTS.getByName("main").notifyAdmin({ topics, thread, ...(actor ? { actor } : {}) }).catch(() => {}));
        }
      }
    }
  }

  private ensureMainSchema(): void {
    if (this.mainSchemaReady) return;
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS requests (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, started INTEGER NOT NULL,
        thread TEXT NOT NULL, model TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL,
        input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, duration INTEGER, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS requests_started ON requests(started);
      CREATE INDEX IF NOT EXISTS requests_thread ON requests(thread, started);
      CREATE INDEX IF NOT EXISTS requests_running_idx ON requests(started) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS requests_model_idx ON requests(model);
      CREATE TABLE IF NOT EXISTS request_details (id TEXT PRIMARY KEY, started INTEGER NOT NULL, bytes INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tool_traces (id TEXT PRIMARY KEY, thread TEXT NOT NULL, turn_id TEXT NOT NULL, call_id TEXT NOT NULL,
        started INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, payload TEXT, bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tool_traces_turn ON tool_traces(thread,turn_id);
      CREATE INDEX IF NOT EXISTS tool_traces_turn_call ON tool_traces(thread,turn_id,call_id);
      CREATE INDEX IF NOT EXISTS tool_traces_running_idx ON tool_traces(started) WHERE json_extract(record,'$.status') = 'running';
      CREATE INDEX IF NOT EXISTS tool_traces_actor_turn_running ON tool_traces(thread, COALESCE(json_extract(record,'$.actor'),'thread'), turn_id) WHERE json_extract(record,'$.status') = 'running';
      CREATE TABLE IF NOT EXISTS agent_activity (thread TEXT NOT NULL, actor TEXT NOT NULL, updated INTEGER NOT NULL,
        version INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(thread,actor));
      CREATE INDEX IF NOT EXISTS agent_activity_updated ON agent_activity(updated);
      CREATE TABLE IF NOT EXISTS ops_logs (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, level TEXT NOT NULL,
        event TEXT NOT NULL, thread TEXT, turn_id TEXT, code TEXT, record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ops_logs_at ON ops_logs(at DESC, seq DESC);
      CREATE INDEX IF NOT EXISTS ops_logs_level_seq ON ops_logs(level, seq DESC);
      CREATE TABLE IF NOT EXISTS turn_timings (thread TEXT NOT NULL, input_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        ended INTEGER NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(thread, input_id));
      CREATE INDEX IF NOT EXISTS turn_timings_ended ON turn_timings(thread, ended DESC);
      CREATE INDEX IF NOT EXISTS turn_timings_all_ended ON turn_timings(ended DESC);
      CREATE INDEX IF NOT EXISTS turn_timings_turn ON turn_timings(thread, turn_id);
      CREATE TABLE IF NOT EXISTS codemode_catalogs (
        digest TEXT PRIMARY KEY, updated INTEGER NOT NULL, bytes INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS codemode_catalogs_updated ON codemode_catalogs(updated);
    `);
    const columns = sql.exec<{ name: string }>("PRAGMA table_info(requests)").toArray();
    if (!columns.some(c => c.name === "turn_id")) sql.exec("ALTER TABLE requests ADD COLUMN turn_id TEXT");
    if (!columns.some(c => c.name === "ttft_ms")) sql.exec("ALTER TABLE requests ADD COLUMN ttft_ms INTEGER");
    if (!columns.some(c => c.name === "reasoning_tokens")) sql.exec("ALTER TABLE requests ADD COLUMN reasoning_tokens INTEGER");
    if (!columns.some(c => c.name === "cost_usd")) sql.exec("ALTER TABLE requests ADD COLUMN cost_usd REAL");
    sql.exec("CREATE INDEX IF NOT EXISTS tool_traces_actor_call ON tool_traces(thread,COALESCE(json_extract(record,'$.actor'),'thread'),call_id,started)");
    sql.exec("CREATE INDEX IF NOT EXISTS requests_actor_started ON requests(thread,json_extract(record,'$.actor'),started,id)");
    sql.exec("CREATE INDEX IF NOT EXISTS requests_turn ON requests(thread,turn_id)");
    sql.exec("CREATE INDEX IF NOT EXISTS tool_traces_update_steps ON tool_traces(thread,turn_id,started DESC) WHERE json_extract(record,'$.name') = 'update_steps' AND COALESCE(json_extract(record,'$.actor'),'thread') = 'thread' AND json_extract(record,'$.status') != 'error'");
    ensureSnapshotBlobSchema(sql);
    this.mainSchemaReady = true;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (this.isMain()) this.ensureMainSchema();
  }
  sessionHistory(...args: Parameters<AgentReadView["sessionHistory"]>) { return this.readView().sessionHistory(...args); }
  events(...args: Parameters<AgentReadView["events"]>) { return this.readView().events(...args); }
  memoryList(...args: Parameters<AgentReadView["memoryList"]>) { return this.readView().memoryList(...args); }
  memoryView(...args: Parameters<AgentReadView["memoryView"]>) { return this.readView().memoryView(...args); }
  mcpAccess(...args: Parameters<AgentReadView["mcpAccess"]>) { return this.readView().mcpAccess(...args); }
  mcpApprovals(...args: Parameters<AgentReadView["mcpApprovals"]>) { return this.readView().mcpApprovals(...args); }
  mcpToolCounts(...args: Parameters<AgentReadView["mcpToolCounts"]>) { return this.readView().mcpToolCounts(...args); }
  mcpHealth(...args: Parameters<AgentReadView["mcpHealth"]>) { return this.readView().mcpHealth(...args); }
  async subagentList() {
    const view = this.readView(), scope = this.projection.status()!.scope;
    if (!scope.startsWith("thread:")) throw new Error("view_scope_mismatch");
    const topology = await this.env.REQUESTS.getByName("main").agentTopology();
    const activity = Object.fromEntries(topology.nodes.flatMap(node => node.kind === "subagent" && node.thread === scope.slice(7) && node.lastActiveAt !== null ? [[node.actor, node.lastActiveAt]] : []));
    return view.subagentList(activity);
  }
  async chatView(...args: Parameters<AgentReadView["chatView"]>) { return {...await this.readView().chatView(...args), syncedAt: this.projection.status()!.synced_at}; }
  async stats() { return {...await this.readView().stats(), syncedAt: this.projection.status()!.synced_at}; }
  modelHistory(...args: Parameters<AgentReadView["modelHistory"]>) { return this.readView().modelHistory(...args); }
  subagentConversation(...args: Parameters<AgentReadView["subagentConversation"]>) { return this.readView().subagentConversation(...args); }
  async subagentHistory(id: string, cursor?: string): Promise<Awaited<ReturnType<AgentReadView["subagentConversation"]>> | undefined> {
    return (await this.childView(id))?.subagentConversation(cursor);
  }
  private async childView(id: string): Promise<DurableObjectStub<RequestsDO> | undefined> {
    const state = this.projection.status(); if (!state?.scope.startsWith("thread:")) throw new Error("view_pending");
    const child = await this.readView().child(id); if (!child) return;
    if (child.ended_at !== null && Date.now() >= child.ended_at + RETENTION_MS) return;
    return this.env.REQUESTS.getByName(viewName(subagentName(state.scope.slice(7), id)));
  }

  async recordAgent(activity: SubagentActivity): Promise<void> {
    this.ensureMainSchema();
    this.ctx.storage.sql.exec(`INSERT INTO agent_activity(thread,actor,updated,version,record) VALUES(?,?,?,?,?)
      ON CONFLICT(thread,actor) DO UPDATE SET updated=excluded.updated,version=excluded.version,record=excluded.record
      WHERE excluded.version>agent_activity.version`, activity.thread, activity.actor, activity.updatedAt, activity.version, JSON.stringify(activity));
    this.topologyCache = undefined;
    this.live().broadcast({ topics: ["topology", "chat"], thread: activity.thread, actor: activity.actor });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 3600_000);
  }
  private insertDiag(entry: DiagRecord): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "INSERT INTO ops_logs(at,level,event,thread,turn_id,code,record) VALUES(?,?,?,?,?,?,?)",
      entry.at, entry.level, entry.event, entry.thread ?? null, entry.turnId ?? null, entry.code ?? null, JSON.stringify(entry),
    );
    const cap = entry.level === "warn" ? MAX_WARN_DIAG_LOGS : MAX_ERROR_DIAG_LOGS;
    const cutoff = sql.exec<{ seq: number }>(
      "SELECT seq FROM ops_logs WHERE level = ? ORDER BY seq DESC LIMIT 1 OFFSET ?",
      entry.level, cap,
    ).toArray()[0]?.seq;
    if (cutoff !== undefined) sql.exec("DELETE FROM ops_logs WHERE level = ? AND seq <= ?", entry.level, cutoff);
  }
  async recordDiag(entry: DiagRecord): Promise<void> {
    this.ensureMainSchema();
    this.insertDiag(entry);
    if (entry.level === "error") this.live().broadcast({ topics: ["health"] });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 3600_000);
  }
  async recordDiagBatch(entries: DiagRecord[]): Promise<void> {
    if (!entries.length) return;
    this.ensureMainSchema();
    const slice = entries.slice(0, 50);
    this.ctx.storage.transactionSync(() => {
      for (const entry of slice) this.insertDiag(entry);
    });
    if (slice.some(entry => entry.level === "error")) this.live().broadcast({ topics: ["health"] });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 3600_000);
  }
  queryLogs(q: DiagQuery = {}): { logs: DiagRecord[]; next?: number } {
    this.ensureMainSchema();
    const where: string[] = [], args: (string | number)[] = [];
    if (q.since !== undefined) { where.push("at >= ?"); args.push(q.since); }
    if (q.until !== undefined) { where.push("at <= ?"); args.push(q.until); }
    if (q.level) { where.push("level = ?"); args.push(q.level); }
    if (q.subsystem) { where.push("json_extract(record, '$.subsystem') = ?"); args.push(q.subsystem); }
    if (q.event) { where.push("event = ?"); args.push(q.event); }
    if (q.code) { where.push("code = ?"); args.push(q.code); }
    if (q.fingerprint) { where.push("json_extract(record, '$.fingerprint') = ?"); args.push(q.fingerprint); }
    if (q.thread) { where.push("thread = ?"); args.push(q.thread); }
    if (q.turnId) { where.push("turn_id = ?"); args.push(q.turnId); }
    if (q.excludeTurnId) { where.push("(turn_id IS NULL OR turn_id != ?)"); args.push(q.excludeTurnId); }
    if (q.before !== undefined) { where.push("seq < ?"); args.push(q.before); }
    const limit = Math.min(200, Math.max(1, Math.trunc(q.limit ?? 50)));
    const rows = this.ctx.storage.sql.exec<{ seq: number; record: string }>(
      `SELECT seq, record FROM ops_logs${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY seq DESC LIMIT ?`,
      ...args, limit + 1,
    ).toArray();
    const page = rows.slice(0, limit);
    return {
      logs: page.map(row => ({ ...JSON.parse(row.record) as DiagRecord, seq: row.seq })),
      ...(rows.length > limit ? { next: page.at(-1)!.seq } : {}),
    };
  }
  healthSummary(now = Date.now()): {
    detailBytes: number;
    maxDetailBytes: number;
    detailUtilization: number;
    recentErrors1h: number;
    recentWarns1h: number;
  } {
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql;
    const hasRetention = sql.exec("SELECT 1 FROM sqlite_master WHERE name='request_retention'").toArray().length > 0;
    const detailBytes = hasRetention
      ? (sql.exec<{ detail_bytes: number }>("SELECT detail_bytes FROM request_retention WHERE id=1").toArray()[0]?.detail_bytes ?? 0)
      : 0;
    const maxDetailBytes = REQUEST_RETENTION.maxDetailBytes;
    const counts = sql.exec<{ level: string; n: number }>(
      "SELECT level, COUNT(*) AS n FROM ops_logs WHERE at >= ? GROUP BY level",
      now - 3600_000,
    ).toArray();
    const recentErrors1h = counts.find(row => row.level === "error")?.n ?? 0;
    const recentWarns1h = counts.find(row => row.level === "warn")?.n ?? 0;
    return {
      detailBytes,
      maxDetailBytes,
      detailUtilization: maxDetailBytes > 0 ? detailBytes / maxDetailBytes : 0,
      recentErrors1h,
      recentWarns1h,
    };
  }
  async record(detail: RequestDetail, codemodeCatalog?: StoredCodemodeCatalog): Promise<void> {
    this.ensureMainSchema();
    const r = detail.request, sql = this.ctx.storage.sql;
    if (r.startedAt < Date.now() - REQUEST_RETENTION.metadataMs) return;
    const retention = this.retention();
    const expectedDigest = r.contextMetrics?.codemode?.digest ?? detail.context.analysis?.metrics.codemode?.digest;
    if (r.startedAt >= Date.now() - REQUEST_RETENTION.detailsMs && expectedDigest) {
      if (codemodeCatalog && codemodeCatalog.summary.digest === expectedDigest) {
        const catPayload = JSON.stringify(codemodeCatalog);
        const catBytes = new TextEncoder().encode(catPayload).byteLength;
        if (catBytes <= MAX_CODEMODE_CATALOG_BYTES) {
          sql.exec(`INSERT INTO codemode_catalogs(digest,updated,bytes,payload) VALUES(?,?,?,?)
            ON CONFLICT(digest) DO UPDATE SET updated=MAX(codemode_catalogs.updated,excluded.updated)`,
            expectedDigest, r.startedAt, catBytes, catPayload);
          sql.exec("DELETE FROM codemode_catalogs WHERE digest IN (SELECT digest FROM codemode_catalogs ORDER BY updated DESC LIMIT -1 OFFSET ?)", MAX_CODEMODE_CATALOGS);
        }
      } else {
        sql.exec("UPDATE codemode_catalogs SET updated=MAX(updated,?) WHERE digest=?", r.startedAt, expectedDigest);
      }
    }
    // 重投与乱序开始事件不会覆盖终态。
    const previous = sql.exec<{ status: string }>("SELECT status FROM requests WHERE id = ?", r.id).toArray()[0];
    if (previous && previous.status !== "running" && (previous.status !== "interrupted" || r.status === "running")) return;
    const execStore = this.executionStore();
    this.ctx.storage.transactionSync(() => {
      sql.exec(`INSERT INTO requests(id,started,thread,model,purpose,status,input_tokens,output_tokens,cache_read,duration,record,turn_id,ttft_ms,reasoning_tokens,cost_usd)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, input_tokens=excluded.input_tokens,
        output_tokens=excluded.output_tokens,cache_read=excluded.cache_read,duration=excluded.duration,record=excluded.record,turn_id=excluded.turn_id,
        ttft_ms=excluded.ttft_ms,reasoning_tokens=excluded.reasoning_tokens,cost_usd=excluded.cost_usd`,
        r.id, r.startedAt, r.thread, r.provider + "/" + r.model, r.purpose, r.status, r.inputTokens, r.outputTokens, r.cacheRead, r.durationMs, JSON.stringify(r), r.binding?.turnId ?? null, r.ttftMs ?? null, r.reasoningTokens ?? null, r.costUsd ?? null);
      if (r.startedAt >= Date.now() - REQUEST_RETENTION.detailsMs) {
        const stored = storeDetailPayload(sql, r.id, { context: detail.context, response: detail.response }, r.startedAt);
        sql.exec(`INSERT INTO request_details(id,started,bytes,payload) VALUES(?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET started=excluded.started,bytes=excluded.bytes,payload=excluded.payload`,
          r.id, r.startedAt, stored.bytes, stored.payload);
      } else {
        deleteRequestDetail(sql, r.id);
      }
      const root = execStore.resolveRoot(r.thread, r.actor ?? "thread", r.binding?.turnId ?? `request:${r.id}`, r.binding?.runInputId ?? r.binding?.inputId);
      execStore.refreshRoot(r.thread, root);
    });
    this.topologyCache = undefined;
    const actor = r.actor && r.actor !== "thread" ? r.actor : undefined;
    this.live().broadcast({ topics: r.binding?.turnId ? ["chat", "topology", "usage"] : ["topology", "usage"], thread: r.thread, ...(actor ? { actor } : {}) });
    const more = retention.trim({ kind: "request", id: r.id });
    if (more || await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + (more ? 1000 : 3600_000));
  }
  /** 终态增量落盘：仅写请求元数据与 response 正文，避免二次跨 RPC 传输完整上下文。 */
  async recordCompletion(r: RequestRecord, response?: MessagePart): Promise<void> {
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql;
    if (r.startedAt < Date.now() - REQUEST_RETENTION.metadataMs) return;
    const retention = this.retention();
    const previous = sql.exec<{ status: string }>("SELECT status FROM requests WHERE id = ?", r.id).toArray()[0];
    if (previous && previous.status !== "running" && (previous.status !== "interrupted" || r.status === "running")) return;
    const execStore = this.executionStore();
    this.ctx.storage.transactionSync(() => {
      sql.exec(`INSERT INTO requests(id,started,thread,model,purpose,status,input_tokens,output_tokens,cache_read,duration,record,turn_id,ttft_ms,reasoning_tokens,cost_usd)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, input_tokens=excluded.input_tokens,
        output_tokens=excluded.output_tokens,cache_read=excluded.cache_read,duration=excluded.duration,record=excluded.record,turn_id=excluded.turn_id,
        ttft_ms=excluded.ttft_ms,reasoning_tokens=excluded.reasoning_tokens,cost_usd=excluded.cost_usd`,
        r.id, r.startedAt, r.thread, r.provider + "/" + r.model, r.purpose, r.status, r.inputTokens, r.outputTokens, r.cacheRead, r.durationMs, JSON.stringify(r), r.binding?.turnId ?? null, r.ttftMs ?? null, r.reasoningTokens ?? null, r.costUsd ?? null);
      if (r.startedAt >= Date.now() - REQUEST_RETENTION.detailsMs) {
        if (response !== undefined) {
          const existing = sql.exec<{ payload: string }>("SELECT payload FROM request_details WHERE id=?", r.id).toArray()[0];
          if (existing) {
            const parsed = JSON.parse(existing.payload) as StoredRequestPayload;
            parsed.response = response;
            const nextPayload = JSON.stringify(parsed);
            sql.exec("UPDATE request_details SET payload=?,bytes=? WHERE id=?", nextPayload, new TextEncoder().encode(nextPayload).byteLength, r.id);
          }
        }
      } else {
        deleteRequestDetail(sql, r.id);
      }
      const root = execStore.resolveRoot(r.thread, r.actor ?? "thread", r.binding?.turnId ?? `request:${r.id}`, r.binding?.runInputId ?? r.binding?.inputId);
      execStore.refreshRoot(r.thread, root);
    });
    this.topologyCache = undefined;
    const actor = r.actor && r.actor !== "thread" ? r.actor : undefined;
    this.live().broadcast({ topics: r.binding?.turnId ? ["chat", "topology", "usage"] : ["topology", "usage"], thread: r.thread, ...(actor ? { actor } : {}) });
    const more = retention.trim({ kind: "request", id: r.id });
    if (more || await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + (more ? 1000 : 3600_000));
  }
  private upsertToolRow(trace: ToolTrace, refreshTraceRoot = true): { thread: string; actor?: string; root: string } | null {
    const { arguments: args, result, structuredResult, ...summary } = trace, sql = this.ctx.storage.sql;
    if (trace.startedAt < Date.now() - REQUEST_RETENTION.metadataMs) return null;
    const previous = sql.exec<{ record: string }>("SELECT record FROM tool_traces WHERE id=?", trace.id).toArray()[0];
    const previousStatus = previous ? (JSON.parse(previous.record) as ToolSummary).status : undefined;
    if (previousStatus && previousStatus !== "running" && (previousStatus !== "interrupted" || trace.status === "running")) return null;
    const payload = trace.startedAt >= Date.now() - REQUEST_RETENTION.detailsMs ? JSON.stringify({ arguments: args, result, structuredResult }) : null;
    const payloadBytes = payload === null ? 0 : new TextEncoder().encode(payload).byteLength;
    const recordJson = JSON.stringify(summary);
    // 已部署表的 revision 列必填，旧增量游标退役后新行统一写 0。
    const insertSql = `INSERT INTO tool_traces(id,thread,turn_id,call_id,started,revision,record,payload,bytes) VALUES(?,?,?,?,?,0,?,?,?)
      ON CONFLICT(id) DO UPDATE SET record=excluded.record,payload=excluded.payload,bytes=excluded.bytes`;
    try {
      sql.exec(insertSql, trace.id, trace.thread, trace.binding.turnId, trace.callId, trace.startedAt, recordJson, payload, payloadBytes);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("UNIQUE constraint failed")) throw error;
      sql.exec(insertSql, trace.id, trace.thread, trace.binding.turnId, `${trace.callId}#${trace.id.slice(0, 8)}`, trace.startedAt, recordJson, payload, payloadBytes);
    }
    const execStore = this.executionStore();
    if (summary.dispatch) execStore.bind(summary);
    const root = execStore.resolveRoot(trace.thread, summary.actor ?? "thread", trace.binding.turnId, trace.binding.runInputId ?? trace.binding.inputId);
    if (refreshTraceRoot) execStore.refreshRoot(trace.thread, root);
    const actor = summary.actor && summary.actor !== "thread" ? summary.actor : undefined;
    return { thread: trace.thread, actor, root };
  }
  private settleRunningToolsInTx(thread: string, actor: string, turnId: string | undefined, status: "aborted" | "interrupted", endedAt: number): { count: number; roots: Set<string> } {
    const sql = this.ctx.storage.sql;
    const execStore = this.executionStore();
    const rows = sql.exec<{ id: string; turn_id: string; record: string }>(
      `SELECT id, turn_id, record FROM tool_traces
       WHERE thread=? AND COALESCE(json_extract(record,'$.actor'),'thread')=? AND json_extract(record,'$.status')='running'${turnId ? " AND turn_id=?" : ""}`,
      thread, actor, ...(turnId ? [turnId] : []),
    ).toArray();
    const roots = new Set<string>();
    for (const row of rows) {
      const summary = JSON.parse(row.record) as ToolSummary;
      summary.status = status;
      summary.endedAt = endedAt;
      sql.exec("UPDATE tool_traces SET record=? WHERE id=?", JSON.stringify(summary), row.id);
      roots.add(execStore.resolveRoot(thread, actor, row.turn_id, summary.binding.runInputId ?? summary.binding.inputId));
    }
    return { count: rows.length, roots };
  }
  async recordTool(trace: ToolTrace) {
    this.ensureMainSchema();
    const retention = this.retention();
    let updated: { thread: string; actor?: string; root: string } | null = null;
    this.ctx.storage.transactionSync(() => {
      updated = this.upsertToolRow(trace, true);
    });
    if (!updated) return;
    const hit: { thread: string; actor?: string; root: string } = updated;
    this.topologyCache = undefined;
    this.live().broadcast({ topics: ["chat", "topology"], thread: hit.thread, ...(hit.actor ? { actor: hit.actor } : {}) });
    const more = retention.trim({ kind: "tool", id: trace.id });
    if (more || await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + (more ? 1000 : 3600_000));
  }
  async recordBatch(items: TelemetryBatchItem[]): Promise<void> {
    if (!items.length) return;
    this.ensureMainSchema();
    const retention = this.retention();
    const execStore = this.executionStore();
    const affectedRoots = new Map<string, { thread: string; root: string }>();
    const liveTargets = new Map<string, { thread: string; actor?: string }>();
    let lastToolId: string | undefined;
    this.ctx.storage.transactionSync(() => {
      for (const item of items) {
        if (item.kind === "tool") {
          const res = this.upsertToolRow(item.trace, false);
          if (res) {
            lastToolId = item.trace.id;
            affectedRoots.set(`${res.thread}\0${res.root}`, { thread: res.thread, root: res.root });
            liveTargets.set(`${res.thread}\0${res.actor ?? ""}`, { thread: res.thread, ...(res.actor ? { actor: res.actor } : {}) });
          }
        } else {
          const settled = this.settleRunningToolsInTx(item.thread, item.actor, item.turnId, item.status, item.endedAt);
          if (settled.count > 0) {
            const actor = item.actor !== "thread" ? item.actor : undefined;
            liveTargets.set(`${item.thread}\0${actor ?? ""}`, { thread: item.thread, ...(actor ? { actor } : {}) });
            for (const root of settled.roots) affectedRoots.set(`${item.thread}\0${root}`, { thread: item.thread, root });
          }
        }
      }
      for (const { thread, root } of affectedRoots.values()) execStore.refreshRoot(thread, root);
    });
    if (!liveTargets.size) return;
    this.topologyCache = undefined;
    for (const target of liveTargets.values()) this.live().broadcast({ topics: ["chat", "topology"], ...target });
    const more = retention.trim(lastToolId ? { kind: "tool", id: lastToolId } : undefined);
    if (more || await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + (more ? 1000 : 3600_000));
  }
  async settleRunningTools(thread: string, actor: string, turnId: string | undefined, status: "aborted" | "interrupted", endedAt = Date.now()): Promise<number> {
    this.ensureMainSchema();
    const execStore = this.executionStore();
    let result = { count: 0, roots: new Set<string>() };
    this.ctx.storage.transactionSync(() => {
      result = this.settleRunningToolsInTx(thread, actor, turnId, status, endedAt);
      for (const root of result.roots) execStore.refreshRoot(thread, root);
    });
    if (result.count > 0) {
      this.topologyCache = undefined;
      this.live().broadcast({ topics: ["chat", "topology"], thread, ...(actor !== "thread" ? { actor } : {}) });
    }
    return result.count;
  }
  async bindTimeoutReport(thread: string, childActor: string, reportInputId: string, at = Date.now()): Promise<void> {
    this.ensureMainSchema();
    this.ctx.storage.transactionSync(() => {
      this.executionStore().bindTimeoutReport(thread, childActor, reportInputId, at);
    });
    this.topologyCache = undefined;
  }
  async recordTurnTiming(timing: TurnTiming): Promise<void> {
    this.ensureMainSchema();
    if (timing.endedAt < Date.now() - REQUEST_RETENTION.metadataMs) return;
    const execStore = this.executionStore();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO turn_timings(thread,input_id,turn_id,ended,revision,record) VALUES(?,?,?,?,0,?)
         ON CONFLICT(thread,input_id) DO UPDATE SET turn_id=excluded.turn_id,ended=excluded.ended,record=excluded.record`,
        timing.thread, timing.inputId, timing.turnId, timing.endedAt, JSON.stringify(timing),
      );
      const root = execStore.resolveRoot(timing.thread, "thread", timing.turnId, timing.inputId);
      execStore.refreshRoot(timing.thread, root);
    });
    this.topologyCache = undefined;
    this.live().broadcast({ topics: ["chat", "topology"], thread: timing.thread });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 3600_000);
  }
  recentTurns(thread?: string, limit = 20, excludeTurnId?: string): TurnTiming[] {
    this.ensureMainSchema();
    const capped = Math.min(100, Math.max(1, Math.trunc(limit)));
    const where: string[] = [], args: (string | number)[] = [];
    if (thread) { where.push("thread = ?"); args.push(thread); }
    if (excludeTurnId) { where.push("turn_id != ?"); args.push(excludeTurnId); }
    const rows = this.ctx.storage.sql.exec<{ record: string }>(
      `SELECT record FROM turn_timings${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY ended DESC LIMIT ?`,
      ...args, capped,
    ).toArray();
    return rows.map(r => JSON.parse(r.record) as TurnTiming);
  }
  private prune() {
    this.ensureMainSchema();
    const sql = this.ctx.storage.sql, now = Date.now();
    const retention = this.retention();
    const execStore = this.executionStore();
    const affected = new Map<string, { thread: string; root: string }>();
    const trackRoot = (thread: string, actor: string, turnId: string | null, requestId?: string, inputId?: string) => {
      const root = execStore.resolveRoot(thread, actor, turnId ?? `request:${requestId ?? ""}`, inputId);
      affected.set(`${thread}\0${root}`, { thread, root });
    };
    sql.exec("DELETE FROM agent_activity WHERE updated < ?", now - 30 * DAY);
    sql.exec("DELETE FROM ops_logs WHERE at < ?", now - 30 * DAY);
    sql.exec("DELETE FROM turn_timings WHERE ended < ?", now - 30 * DAY);
    sql.exec("DELETE FROM turn_timings WHERE rowid IN (SELECT rowid FROM turn_timings ORDER BY ended DESC LIMIT -1 OFFSET 20000)");
    sql.exec("DELETE FROM requests WHERE started < ?", now - 30 * DAY);
    sql.exec("DELETE FROM request_details WHERE started < ? OR id NOT IN (SELECT id FROM requests)", now - 7 * DAY);
    pruneUnreferencedBlobs(sql);
    sql.exec("DELETE FROM codemode_catalogs WHERE updated < ?", now - 7 * DAY);
    sql.exec("DELETE FROM tool_traces WHERE started < ? OR (started < ? AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.thread=tool_traces.thread AND r.turn_id=tool_traces.turn_id))", now - 30 * DAY, now - 3600_000);
    sql.exec("DELETE FROM tool_traces WHERE rowid IN (SELECT rowid FROM tool_traces ORDER BY started DESC LIMIT -1 OFFSET ?)", REQUEST_RETENTION.maxToolTraces);
    sql.exec("UPDATE tool_traces SET payload=NULL,bytes=0 WHERE payload IS NOT NULL AND started < ?", now - 7 * DAY);
    sql.exec("DELETE FROM agent_dispatch WHERE at<? OR NOT EXISTS (SELECT 1 FROM tool_traces WHERE id=agent_dispatch.tool)", now - 30 * DAY);
    this.live().pruneExpired(now);
    const stale = sql.exec<{ id: string; record: string }>("SELECT id,record FROM requests WHERE status='running' AND started < ?", now - 3600_000).toArray();
    for (const row of stale) {
      const r: RequestRecord = JSON.parse(row.record); r.status = "interrupted";
      sql.exec("UPDATE requests SET status='interrupted',record=? WHERE id=?", JSON.stringify(r), row.id);
      trackRoot(r.thread, r.actor ?? "thread", r.binding?.turnId ?? null, r.id, r.binding?.runInputId ?? r.binding?.inputId);
    }
    for (const row of sql.exec<{ id: string; record: string }>("SELECT id,record FROM tool_traces WHERE started < ? AND json_extract(record,'$.status')='running'", now - 3600_000).toArray()) {
      const trace: ToolSummary = JSON.parse(row.record); trace.status = "interrupted";
      sql.exec("UPDATE tool_traces SET record=? WHERE id=?", JSON.stringify(trace), row.id);
      trackRoot(trace.thread, trace.actor ?? "thread", trace.binding.turnId, undefined, trace.binding.runInputId ?? trace.binding.inputId);
    }
    const more = retention.trim();
    sql.exec(
      `DELETE FROM trace_roots
       WHERE last < ?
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
      now - 30 * DAY,
    );
    for (const { thread, root } of affected.values()) execStore.refreshRoot(thread, root);
    return more;
  }
  override async alarm() {
    const native = new PiStore(this.ctx.storage.sql);
    if (native.exists()) {
      this.ctx.storage.transactionSync(() => native.trim());
      if (native.hasRows()) await this.ctx.storage.setAlarm(Date.now() + 86400_000);
    }
    if (this.projection.status()?.scope.startsWith("sub:")) {
      const row = await this.projection.db.get<{value:string}>("SELECT value FROM meta WHERE key='subagent'");
      const meta: SubagentMeta | undefined = row ? JSON.parse(row.value) : undefined;
      if (meta?.endedAt && meta.endedAt + RETENTION_MS <= Date.now()) await this.ctx.storage.deleteAll();
      else if (meta?.endedAt) await this.ctx.storage.setAlarm(meta.endedAt + RETENTION_MS);
      else await this.ctx.storage.deleteAlarm();
      return;
    }
    // 主账本的保留策略由实例身份决定，即使同库意外出现 Pi 表也必须回收。
    if (!this.ctx.id.equals(this.env.REQUESTS.idFromName("main"))) return;
    this.ensureMainSchema();
    const now = Date.now();
    let lastFullPruneAt = (await this.ctx.storage.get<number>("requests:lastFullPruneAt")) ?? 0;
    let more = false;
    if (now - lastFullPruneAt >= 3600_000) {
      more = this.prune();
      lastFullPruneAt = now;
      await this.ctx.storage.put("requests:lastFullPruneAt", now);
    } else {
      more = this.retention().trim();
    }
    const hasRows = this.ctx.storage.sql.exec<{ present: number }>(`SELECT
      EXISTS(SELECT 1 FROM requests) OR EXISTS(SELECT 1 FROM tool_traces) OR EXISTS(SELECT 1 FROM agent_activity)
      OR EXISTS(SELECT 1 FROM ops_logs) OR EXISTS(SELECT 1 FROM turn_timings) OR EXISTS(SELECT 1 FROM codemode_catalogs) AS present`).one().present;
    const after = Date.now();
    if (hasRows) await this.ctx.storage.setAlarm(more ? after + 1000 : Math.max(after + 1000, lastFullPruneAt + 3600_000));
  }
  private filter(q: RequestFilters) {
    const where = ["started >= ?", "started <= ?"], args: (string | number)[] = [q.since, q.until];
    for (const [column, value] of [["thread", q.thread], ["model", q.model], ["status", q.status], ["purpose", q.purpose], ["turn_id", q.turnId]] as const) {
      if (value) { where.push(column + " = ?"); args.push(value); }
    }
    if (q.excludeTurnId) { where.push("(turn_id IS NULL OR turn_id != ?)"); args.push(q.excludeTurnId); }
    return { where: where.join(" AND "), args };
  }
  agentTopology(): AgentTopology {
    this.ensureMainSchema();
    const now = Date.now();
    if (!this.topologyCache || now - this.topologyCache.sampledAt >= 10_000) this.topologyCache = readAgentTopology(this.ctx.storage.sql, now);
    return this.topologyCache;
  }
  list(q: RequestQuery) {
    this.ensureMainSchema();
    const { where, args } = this.filter(q);
    const rows = this.ctx.storage.sql.exec<Row>("SELECT seq,record,EXISTS(SELECT 1 FROM request_details d WHERE d.id=requests.id) AS available FROM requests WHERE " +
      where + (q.before ? " AND seq < ?" : "") + " ORDER BY seq DESC LIMIT ?", ...args, ...(q.before ? [q.before] : []), q.limit + 1).toArray();
    const page = rows.slice(0, q.limit);
    return { requests: page.map(row => ({ ...JSON.parse(row.record) as RequestRecord, seq: row.seq, detailAvailable: !!row.available })),
      ...(rows.length > q.limit ? { next: page.at(-1)!.seq } : {}) };
  }
  usage(q: RequestFilters) {
    this.ensureMainSchema();
    const { where, args } = this.filter(q), sql = this.ctx.storage.sql;
    const columns = "COUNT(*) AS requests, COALESCE(SUM(CASE WHEN status IN ('error','aborted','interrupted') THEN 1 ELSE 0 END),0) AS failed, COALESCE(SUM(CASE WHEN status='running' THEN 1 ELSE 0 END),0) AS running, COUNT(input_tokens) AS measured, COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens, COALESCE(SUM(reasoning_tokens),0) AS reasoningTokens, COALESCE(SUM(cache_read),0) AS cacheRead, COALESCE(SUM(CASE WHEN cache_read IS NOT NULL THEN input_tokens ELSE 0 END),0) AS cacheInputTokens, COUNT(cache_read) AS cacheMeasured, COALESCE(SUM(cost_usd),0) AS costUsd, COALESCE(SUM(CASE WHEN status='done' AND duration IS NOT NULL THEN 1 ELSE 0 END),0) AS doneCount, AVG(CASE WHEN status='done' AND duration IS NOT NULL THEN duration END) AS avgDuration, AVG(CASE WHEN status='done' AND ttft_ms IS NOT NULL THEN ttft_ms END) AS avgTtft, AVG(CASE WHEN status='done' THEN COALESCE(json_extract(record,'$.firstEventMs'), ttft_ms) END) AS avgFirstEvent";
    type UsageAggregate = {
      requests: number; failed: number; running: number; measured: number;
      inputTokens: number; outputTokens: number; reasoningTokens: number;
      cacheRead: number; cacheInputTokens: number; cacheMeasured: number;
      costUsd: number; doneCount: number;
      avgDuration: number | null; avgTtft: number | null; avgFirstEvent: number | null;
    };
    const summaryRow = sql.exec<UsageAggregate>("SELECT " + columns + " FROM requests WHERE " + where, ...args).one();
    const pct = sql.exec<{ p50: number | null; p95: number | null }>(
      `WITH ranked AS (
         SELECT duration, ROW_NUMBER() OVER (ORDER BY duration) AS rn, COUNT(*) OVER () AS total
         FROM requests WHERE ${where} AND status='done' AND duration IS NOT NULL
       )
       SELECT
         MAX(CASE WHEN rn = (total + 1) / 2 THEN duration END) AS p50,
         MAX(CASE WHEN rn = CAST((total * 95 + 99) / 100 AS INTEGER) THEN duration END) AS p95
       FROM ranked`,
      ...args,
    ).toArray()[0];
    const summary: UsageAggregate & { durationP50: number | null; durationP95: number | null } = {
      ...summaryRow,
      durationP50: pct?.p50 ?? null,
      durationP95: pct?.p95 ?? null,
    };
    const bucket = q.until - q.since <= 2 * DAY ? 3600_000 : DAY;
    const series = sql.exec("SELECT CAST((started + 28800000) / ? AS INTEGER) * ? - 28800000 AS at, " + columns + " FROM requests WHERE " + where + " GROUP BY at ORDER BY at",
      bucket, bucket, ...args).toArray();
    const models = sql.exec("SELECT model, " + columns + " FROM requests WHERE " + where + " GROUP BY model ORDER BY inputTokens + outputTokens DESC", ...args).toArray();
    const first = sql.exec<{ at: number | null }>("SELECT MIN(started) AS at FROM requests").one().at;
    const choices = sql.exec<{ model: string }>("SELECT DISTINCT model FROM requests ORDER BY model").toArray().map(r => r.model);
    return { summary, series, models, choices, bucket, retainedSince: first, retention: { metadataDays: 30, detailsDays: 7, maxRequests: 20000, maxDetailBytes: REQUEST_RETENTION.maxDetailBytes } };
  }
  requestSnapshot(id: string, metadataOnly = false) {
    this.ensureMainSchema();
    const r = this.ctx.storage.sql.exec<{ record: string }>("SELECT record FROM requests WHERE id=?", id).toArray()[0];
    if (!r) return;
    const d = this.ctx.storage.sql.exec<{ payload: string }>("SELECT payload FROM request_details WHERE id=?", id).toArray()[0];
    const request: RequestRecord = JSON.parse(r.record);
    const payload: Pick<RequestDetail, "context" | "response"> | undefined = d
      ? metadataOnly
        ? (JSON.parse(d.payload) as Pick<RequestDetail, "context" | "response">)
        : hydrateDetailPayload(this.ctx.storage.sql, d.payload)
      : undefined;
    return { request, context: payload ? metadataOnly ? contextMetadata(payload.context) : payload.context : undefined,
      response: payload?.response ? metadataOnly ? { ...payload.response, text: "" } : payload.response : undefined,
      responseAvailable: !!payload?.response, bodyDeferred: metadataOnly, detailAvailable: !!d };
  }
  detail(id: string, metadataOnly = false) {
    this.ensureMainSchema();
    const snapshot = this.requestSnapshot(id, metadataOnly);
    if (!snapshot) return;
    const { request } = snapshot;
    const tools = new ToolStore(this.ctx.storage.sql).forRequest(request);
    const related = request.binding ? this.ctx.storage.sql.exec<{ record: string }>("SELECT record FROM requests WHERE thread=? AND turn_id=? ORDER BY started,seq", request.thread, request.binding.turnId).toArray().map(row => JSON.parse(row.record) as RequestRecord) : [];
    return { ...snapshot, tools, related };
  }
  toolDetail(id: string, metadataOnly = false): (ToolSummary & Partial<Pick<ToolTrace, "arguments" | "result" | "structuredResult">> & { bodyDeferred?: boolean; detailAvailable: boolean }) | undefined {
    this.ensureMainSchema();
    const row = this.ctx.storage.sql.exec<{ record: string; payload: string | null }>("SELECT record,payload FROM tool_traces WHERE id=?", id).toArray()[0];
    if (!row) return undefined;
    const summary = JSON.parse(row.record) as ToolSummary;
    if (metadataOnly) return { ...summary, bodyDeferred: true, detailAvailable: !!row.payload };
    return { ...summary, ...(row.payload ? JSON.parse(row.payload) as Pick<ToolTrace, "arguments" | "result" | "structuredResult"> : {}), detailAvailable: !!row.payload };
  }
  turnProgress(thread: string, turns: string[]): import("./tool-types").TurnProgress[] {
    this.ensureMainSchema();
    if (!turns.length) return [];
    const sql = this.ctx.storage.sql;
    const turnSet = new Set(turns);
    const activeTurns = new Set<string>();
    for (const row of sql.exec<{ thread: string; turn_id: string | null }>("SELECT thread, turn_id FROM requests WHERE status='running'")) {
      if (row.thread === thread && row.turn_id && turnSet.has(row.turn_id)) activeTurns.add(row.turn_id);
    }
    for (const row of sql.exec<{ thread: string; turn_id: string }>("SELECT thread, turn_id FROM tool_traces WHERE json_extract(record,'$.status')='running'")) {
      if (row.thread === thread && turnSet.has(row.turn_id)) activeTurns.add(row.turn_id);
    }
    const rows = sql.exec<{ turnId: string; steps: string | null }>(`
      SELECT t.value AS turnId,
        (SELECT json_extract(k.record,'$.steps') FROM tool_traces k
         WHERE k.thread=? AND k.turn_id=t.value
           AND json_extract(k.record,'$.name')='update_steps'
           AND COALESCE(json_extract(k.record,'$.actor'),'thread')='thread'
           AND json_extract(k.record,'$.status')!='error'
           AND json_type(k.record,'$.steps')='array'
         ORDER BY k.started DESC LIMIT 1) AS steps
      FROM json_each(?) t`, thread, JSON.stringify(turns));
    return rows.toArray()
      .filter(r => activeTurns.has(r.turnId) || r.steps)
      .map(r => ({ turnId: r.turnId, active: activeTurns.has(r.turnId), steps: r.steps ? JSON.parse(r.steps) : [] }));
  }
}
