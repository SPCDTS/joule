import type { Static } from "typebox";
import type { ModelBreakdown } from "./execution-contracts";
import type { AdminCursor } from "../admin/pagination";
import { ADMIN_PAGE_SIZE } from "../admin/pagination";
import { reportKey } from "../subagent/model";
import type { Observation, TraceSummary } from "./execution-contracts";
import type { RequestFilters, RequestRecord, ToolSummary, TurnTiming } from "./types";

export type TraceQuery = Omit<RequestFilters, "excludeTurnId"> & {
  actor?: string;
  outcome?: string;
  search?: string;
  excludeRoot?: string;
  cursor?: AdminCursor;
};
// JSON 表达式与派工表的 TEXT 键使用相同的类型，SQLite 才能用完整的复合索引连接。
const actorKeyOf = (alias = "") => {
  const col = alias ? `${alias}.record` : "record";
  return `CAST(COALESCE(json_extract(${col},'$.actor'),'thread') AS TEXT)`;
};
const modelInputOf = (alias = "") => {
  const col = alias ? `${alias}.record` : "record";
  return `CAST(COALESCE(NULLIF(json_extract(${col},'$.binding.runInputId'),''), json_extract(${col},'$.binding.inputId'), '') AS TEXT)`;
};
const toolInputOf = (alias = "") => {
  const col = alias ? `${alias}.record` : "record";
  return `CAST(COALESCE(NULLIF(json_extract(${col},'$.binding.runInputId'),''), json_extract(${col},'$.binding.inputId')) AS TEXT)`;
};
const actorKey = actorKeyOf();
const modelInput = modelInputOf();
const toolInput = toolInputOf();
const modelFacts = `SELECT 'model' AS kind,id,thread,COALESCE(turn_id,'request:'||id) AS turn,
  ${actorKey} AS actor,${modelInput} AS input_id,
  started,COALESCE(json_extract(record,'$.endedAt'),started) AS last,status,model AS label,
  input_tokens AS input,output_tokens AS output,cache_read AS cached,cost_usd AS cost FROM requests`;
const toolFacts = `SELECT 'tool' AS kind,id,thread,turn_id AS turn,${actorKey} AS actor,
  ${toolInput} AS input_id,started,COALESCE(json_extract(record,'$.endedAt'),started) AS last,
  json_extract(record,'$.status') AS status,json_extract(record,'$.name') AS label,
  NULL AS input,NULL AS output,NULL AS cached,NULL AS cost FROM tool_traces`;
const turnFacts = `SELECT 'turn' AS kind,input_id AS id,thread,turn_id AS turn,'thread' AS actor,input_id,
  json_extract(record,'$.receivedAt') AS started,ended AS last,json_extract(record,'$.status') AS status,
  json_extract(record,'$.origin') AS label,NULL AS input,NULL AS output,NULL AS cached,NULL AS cost FROM turn_timings`;
const allFacts = [modelFacts, toolFacts, turnFacts];
const sameInput = "d.thread=f.thread AND d.actor=f.actor AND d.input_id=f.input_id";
const abnormalStatus = "status IN ('error','failed','interrupted','aborted')";

// 直接回合走 turn_id 索引，派工回合从根的派工边逐一按输入查。两组排斥，汇报不会被算入两个根。
function rootFacts(root: string, sources: string[]) {
  return sources.map(source => {
    let direct = source + " WHERE thread=?1 AND turn_id=?2";
    if (source === modelFacts && root.startsWith("request:")) {
      direct += " UNION ALL " + source + " WHERE id=substr(?2,9) AND thread=?1 AND turn_id IS NULL";
    }
    // 每张表单独合并两种来源，避免超过 workerd 的复合 SELECT 项数限制。
    return `SELECT * FROM (SELECT f.*, '' AS dispatch FROM (${direct}) f
      WHERE NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE ${sameInput})
      UNION ALL SELECT f.*,d.tool AS dispatch FROM agent_dispatch d CROSS JOIN (${source}) f
      WHERE d.thread=?1 AND d.root_turn=?2 AND ${sameInput})`;
  }).join(" UNION ALL ");
}

const TRACE_ROOT_SELECT = `SELECT thread,root,MIN(started) started,MAX(last) last,
  SUM(status='running') running,SUM(${abnormalStatus}) failures,
  SUM(kind='model') requests,SUM(kind='tool') tools,COUNT(DISTINCT CASE WHEN actor!='thread' THEN actor END) children,
  SUM(input) input,SUM(output) output,SUM(cost) cost,COUNT(cost) priced,SUM(cached) cached,
  SUM(CASE WHEN cached IS NOT NULL THEN input END) cacheInput,COUNT(cached) measured`;

// Views are projections over the existing ledger. Only confirmed dispatch edges add stored rows.
export class ExecutionStore {
  private backfilled = false;
  constructor(private readonly sql: SqlStorage) {
    const existingView = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='view' AND name='agent_facts'").toArray()[0]?.sql;
    if (existingView && !existingView.includes("runInputId")) {
      sql.exec("DROP VIEW IF EXISTS agent_observations; DROP VIEW IF EXISTS agent_facts;");
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS agent_dispatch (
      thread TEXT NOT NULL, actor TEXT NOT NULL, input_id TEXT NOT NULL, parent_input TEXT NOT NULL,
      root_turn TEXT NOT NULL, tool TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(thread,actor,input_id));
      CREATE INDEX IF NOT EXISTS agent_dispatch_parent ON agent_dispatch(thread,parent_input);
      CREATE INDEX IF NOT EXISTS agent_dispatch_at ON agent_dispatch(at);
      CREATE INDEX IF NOT EXISTS agent_dispatch_root ON agent_dispatch(thread,root_turn);
      CREATE INDEX IF NOT EXISTS requests_trace_run_input ON requests(thread,${actorKey},${modelInput});
      CREATE INDEX IF NOT EXISTS tool_traces_run_input ON tool_traces(thread,${actorKey},${toolInput});
      DROP INDEX IF EXISTS requests_trace_input;
      DROP INDEX IF EXISTS tool_traces_input;
      CREATE INDEX IF NOT EXISTS tool_traces_started ON tool_traces(started);
      CREATE INDEX IF NOT EXISTS tool_traces_thread_started ON tool_traces(thread,started);
      CREATE INDEX IF NOT EXISTS turn_timings_received ON turn_timings(json_extract(record,'$.receivedAt'));
      CREATE INDEX IF NOT EXISTS turn_timings_thread_received ON turn_timings(thread,json_extract(record,'$.receivedAt'));
      CREATE TABLE IF NOT EXISTS trace_roots (
        thread TEXT NOT NULL,
        root TEXT NOT NULL,
        started INTEGER NOT NULL,
        last INTEGER NOT NULL,
        running INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        tools INTEGER NOT NULL DEFAULT 0,
        children INTEGER NOT NULL DEFAULT 0,
        input INTEGER,
        output INTEGER,
        cost REAL,
        priced INTEGER NOT NULL DEFAULT 0,
        cached INTEGER,
        cache_input INTEGER,
        measured INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(thread, root)
      );
      CREATE INDEX IF NOT EXISTS trace_roots_started ON trace_roots(started DESC, thread, root);
      CREATE INDEX IF NOT EXISTS trace_roots_thread ON trace_roots(thread, started DESC, root);
      CREATE TABLE IF NOT EXISTS trace_roots_meta (id INTEGER PRIMARY KEY, backfilled INTEGER NOT NULL);
      CREATE VIEW IF NOT EXISTS agent_facts AS ${allFacts.join(" UNION ALL ")};
      CREATE VIEW IF NOT EXISTS agent_observations AS SELECT f.*,COALESCE(d.root_turn,f.turn) AS root,COALESCE(d.tool,'') AS dispatch
        FROM agent_facts f LEFT JOIN agent_dispatch d ON ${sameInput}`);
  }
  ensureBackfilled() {
    if (this.backfilled) return;
    const meta = this.sql.exec<{ backfilled: number }>("SELECT backfilled FROM trace_roots_meta WHERE id=1").toArray()[0];
    if (!meta?.backfilled) {
      this.sql.exec(`INSERT OR REPLACE INTO trace_roots(thread,root,started,last,running,failures,requests,tools,children,input,output,cost,priced,cached,cache_input,measured)
        ${TRACE_ROOT_SELECT} FROM agent_observations GROUP BY thread,root`);
      this.sql.exec("INSERT OR REPLACE INTO trace_roots_meta(id,backfilled) VALUES(1,1)");
    }
    this.backfilled = true;
  }
  resolveRoot(thread: string, actor: string, fallbackRoot: string, inputId?: string): string {
    if (inputId) {
      const dispatch = this.sql.exec<{ root_turn: string }>(
        "SELECT root_turn FROM agent_dispatch WHERE thread=? AND actor=? AND input_id=?",
        thread, actor, inputId,
      ).toArray()[0];
      if (dispatch) return dispatch.root_turn;
    }
    return fallbackRoot;
  }
  refreshRoot(thread: string, root: string) {
    this.ensureBackfilled();
    const row = this.sql.exec<TraceSummary & { n: number }>(
      `SELECT ?1 AS thread,?2 AS root,MIN(started) started,MAX(last) last,
        SUM(status='running') running,SUM(${abnormalStatus}) failures,
        SUM(kind='model') requests,SUM(kind='tool') tools,COUNT(DISTINCT CASE WHEN actor!='thread' THEN actor END) children,
        SUM(input) input,SUM(output) output,SUM(cost) cost,COUNT(cost) priced,SUM(cached) cached,
        SUM(CASE WHEN cached IS NOT NULL THEN input END) cacheInput,COUNT(cached) measured,COUNT(*) AS n
      FROM (${rootFacts(root, allFacts)})`,
      thread,
      root,
    ).toArray()[0];
    if (!row || !row.n) {
      this.sql.exec("DELETE FROM trace_roots WHERE thread=? AND root=?", thread, root);
      return;
    }
    this.sql.exec(
      `INSERT OR REPLACE INTO trace_roots(thread,root,started,last,running,failures,requests,tools,children,input,output,cost,priced,cached,cache_input,measured)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.thread, row.root, row.started, row.last, row.running, row.failures, row.requests, row.tools, row.children,
      row.input, row.output, row.cost, row.priced, row.cached, row.cacheInput, row.measured,
    );
  }
  bind(tool: ToolSummary) {
    const edge = tool.dispatch;
    if (!edge || (tool.actor ?? "thread") !== "thread" || (tool.name !== "subagent" && tool.name !== "agent_send") || tool.status !== "done") return;
    const parentInputId = tool.binding.runInputId || tool.binding.inputId;
    const parent = this.sql
      .exec<{ root_turn: string }>(
        "SELECT root_turn FROM agent_dispatch WHERE thread=? AND actor='thread' AND input_id=?",
        tool.thread,
        parentInputId,
      )
      .toArray()[0];
    const root = parent?.root_turn ?? tool.binding.turnId;
    const oldRoots = new Set<string>([root]);
    const addExistingRoots = (actor: string, inputId: string) => {
      const existing = this.sql.exec<{ root_turn: string }>(
        "SELECT root_turn FROM agent_dispatch WHERE thread=? AND actor=? AND input_id=?",
        tool.thread, actor, inputId,
      ).toArray()[0];
      if (existing) oldRoots.add(existing.root_turn);
      for (const r of this.sql.exec<{ turn: string }>(
        `SELECT DISTINCT COALESCE(turn_id,'request:'||id) AS turn FROM requests WHERE thread=? AND ${actorKey}=? AND ${modelInput}=?
         UNION ALL
         SELECT DISTINCT turn_id AS turn FROM tool_traces WHERE thread=? AND ${actorKey}=? AND ${toolInput}=?`,
        tool.thread, actor, inputId, tool.thread, actor, inputId,
      ).toArray()) oldRoots.add(r.turn);
      if (actor === "thread") {
        for (const r of this.sql.exec<{ turn_id: string }>(
          "SELECT DISTINCT turn_id FROM turn_timings WHERE thread=? AND input_id=?",
          tool.thread, inputId,
        ).toArray()) oldRoots.add(r.turn_id);
      }
    };
    addExistingRoots(edge.actor, edge.inputId);
    const report = reportKey(edge.actor, edge.inputId);
    if (tool.name === "subagent") addExistingRoots("thread", report);
    const insert = (actor: string, input: string) =>
      this.sql.exec(
        "INSERT OR IGNORE INTO agent_dispatch(thread,actor,input_id,parent_input,root_turn,tool,at) VALUES(?,?,?,?,?,?,?)",
        tool.thread,
        actor,
        input,
        parentInputId,
        root,
        tool.id,
        tool.startedAt,
      );
    insert(edge.actor, edge.inputId);
    const reportInserted = tool.name === "subagent" ? insert("thread", report).rowsWritten > 0 : false;
    if (reportInserted) {
      // A report can dispatch again before the original tool completion reaches the ledger.
      const descendantRows = this.sql.exec<{ actor: string; input_id: string; root_turn: string }>(
        `WITH RECURSIVE descendants(actor,input_id) AS (
        SELECT actor,input_id FROM agent_dispatch WHERE thread=? AND parent_input=?
        UNION
        SELECT d.actor,d.input_id FROM descendants p JOIN agent_dispatch d
          ON p.actor='thread' AND d.thread=? AND d.parent_input=p.input_id
      ) SELECT d.actor,d.input_id,d.root_turn FROM agent_dispatch d
        WHERE d.thread=? AND d.root_turn<>? AND (d.actor,d.input_id) IN (SELECT actor,input_id FROM descendants)`,
        tool.thread,
        report,
        tool.thread,
        tool.thread,
        root,
      ).toArray();
      for (const desc of descendantRows) oldRoots.add(desc.root_turn);
      this.sql.exec(
        `WITH RECURSIVE descendants(actor,input_id) AS (
        SELECT actor,input_id FROM agent_dispatch WHERE thread=? AND parent_input=?
        UNION
        SELECT d.actor,d.input_id FROM descendants p JOIN agent_dispatch d
          ON p.actor='thread' AND d.thread=? AND d.parent_input=p.input_id
      ) UPDATE agent_dispatch SET root_turn=? WHERE thread=? AND root_turn<>?
        AND (actor,input_id) IN (SELECT actor,input_id FROM descendants)`,
        tool.thread,
        report,
        tool.thread,
        root,
        tool.thread,
        root,
      );
    }
    this.ensureBackfilled();
    for (const r of oldRoots) this.refreshRoot(tool.thread, r);
  }
  bindTimeoutReport(thread: string, childActor: string, reportInputId: string, at: number) {
    const existing = this.sql.exec<{ root_turn: string; parent_input: string; tool: string }>(
      "SELECT root_turn,parent_input,tool FROM agent_dispatch WHERE thread=? AND actor=? ORDER BY at DESC LIMIT 1",
      thread, childActor,
    ).toArray()[0];
    if (!existing) return;
    const prevReport = this.sql.exec<{ root_turn: string }>(
      "SELECT root_turn FROM agent_dispatch WHERE thread=? AND actor='thread' AND input_id=?",
      thread, reportInputId,
    ).toArray()[0];
    const oldTurns = this.sql.exec<{ turn_id: string }>(
      `SELECT DISTINCT COALESCE(turn_id,'request:'||id) AS turn_id FROM requests WHERE thread=? AND ${actorKey}='thread' AND ${modelInput}=?
       UNION ALL
       SELECT DISTINCT turn_id FROM turn_timings WHERE thread=? AND input_id=?`,
      thread, reportInputId, thread, reportInputId,
    ).toArray();
    this.sql.exec(
      "INSERT OR IGNORE INTO agent_dispatch(thread,actor,input_id,parent_input,root_turn,tool,at) VALUES(?,'thread',?,?,?,?,?)",
      thread, reportInputId, existing.parent_input, existing.root_turn, existing.tool, at,
    );
    this.ensureBackfilled();
    if (prevReport && prevReport.root_turn !== existing.root_turn) this.refreshRoot(thread, prevReport.root_turn);
    for (const t of oldTurns) if (t.turn_id && t.turn_id !== existing.root_turn) this.refreshRoot(thread, t.turn_id);
    this.refreshRoot(thread, existing.root_turn);
  }
  buildListQuery(q: TraceQuery): { sql: string; args: (number | string)[] } {
    const where = ["t.started BETWEEN ? AND ?"],
      args: (number | string)[] = [q.since, q.until];
    if (q.thread) {
      where.push("t.thread=?");
      args.push(q.thread);
    }
    if (q.excludeRoot) {
      where.push("t.root!=?");
      args.push(q.excludeRoot);
    }
    if (q.outcome === "error") where.push("t.failures>0");
    if (q.outcome === "running") where.push("t.running>0");
    if (q.outcome === "done") where.push("t.failures=0 AND t.running=0");

    const modelOnly = Boolean(q.model || q.purpose || q.status);
    if (modelOnly || q.actor || q.turnId) {
      if (q.actor && q.actor !== "thread") where.push("t.children>0");
      if (modelOnly) where.push("t.requests>0");

      const rActor = actorKeyOf("r");
      const rInput = modelInputOf("r");
      const rPreds: string[] = [];
      const rArgs: (number | string)[] = [];
      if (q.model) { rPreds.push("r.model=?"); rArgs.push(q.model); }
      if (q.purpose) { rPreds.push("r.purpose=?"); rArgs.push(q.purpose); }
      if (q.status) { rPreds.push("r.status=?"); rArgs.push(q.status); }

      const directReqPreds = [...rPreds, ...(q.actor ? [`${rActor}=?`] : [])];
      const directReqArgs = [...rArgs, ...(q.actor ? [q.actor] : [])];
      const directReqPredSql = directReqPreds.length ? " AND " + directReqPreds.join(" AND ") : "";
      const rootEqPrefix = q.turnId ? "t.root=? AND " : "";
      const rootEqArgs: (number | string)[] = q.turnId ? [q.turnId] : [];

      const reqBranches: string[] = [];
      const reqBranchArgs: (number | string)[] = [];
      reqBranches.push(
        `(${rootEqPrefix}EXISTS (SELECT 1 FROM requests r WHERE r.thread=t.thread AND r.turn_id=t.root${directReqPredSql} AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread=r.thread AND d.actor=${rActor} AND d.input_id=${rInput})))`,
      );
      reqBranchArgs.push(...rootEqArgs, ...directReqArgs);
      reqBranches.push(
        `(t.root LIKE 'request:%' AND ${rootEqPrefix}EXISTS (SELECT 1 FROM requests r WHERE r.id=substr(t.root,9) AND r.thread=t.thread AND r.turn_id IS NULL${directReqPredSql} AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread=r.thread AND d.actor=${rActor} AND d.input_id=${rInput})))`,
      );
      reqBranchArgs.push(...rootEqArgs, ...directReqArgs);
      const dispReqPredSql = rPreds.length ? " AND " + rPreds.join(" AND ") : "";
      reqBranches.push(
        `EXISTS (SELECT 1 FROM agent_dispatch d CROSS JOIN requests r WHERE d.thread=t.thread AND d.root_turn=t.root${q.actor ? " AND d.actor=?" : ""} AND r.thread=d.thread AND ${rActor}=d.actor AND ${rInput}=d.input_id${dispReqPredSql}${q.turnId ? " AND COALESCE(r.turn_id,'request:'||r.id)=?" : ""})`,
      );
      if (q.actor) reqBranchArgs.push(q.actor);
      reqBranchArgs.push(...rArgs);
      if (q.turnId) reqBranchArgs.push(q.turnId);

      const branches: string[] = [];
      const branchArgs: (number | string)[] = [];
      if (modelOnly) {
        branches.push(...reqBranches);
        branchArgs.push(...reqBranchArgs);
      } else {
        branches.push(`(t.requests>0 AND (${reqBranches.join(" OR ")}))`);
        branchArgs.push(...reqBranchArgs);

        const ttActor = actorKeyOf("tt");
        const ttInput = toolInputOf("tt");
        const ttDirectSql = q.actor ? ` AND ${ttActor}=?` : "";
        const ttDirectArgs: (number | string)[] = q.actor ? [q.actor] : [];
        const ttBranches = [
          `(${rootEqPrefix}EXISTS (SELECT 1 FROM tool_traces tt WHERE tt.thread=t.thread AND tt.turn_id=t.root${ttDirectSql} AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread=tt.thread AND d.actor=${ttActor} AND d.input_id=${ttInput})))`,
          `EXISTS (SELECT 1 FROM agent_dispatch d CROSS JOIN tool_traces tt WHERE d.thread=t.thread AND d.root_turn=t.root${q.actor ? " AND d.actor=?" : ""} AND tt.thread=d.thread AND ${ttActor}=d.actor AND ${ttInput}=d.input_id${q.turnId ? " AND tt.turn_id=?" : ""})`,
        ];
        branches.push(`(t.tools>0 AND (${ttBranches.join(" OR ")}))`);
        branchArgs.push(...rootEqArgs, ...ttDirectArgs);
        if (q.actor) branchArgs.push(q.actor);
        if (q.turnId) branchArgs.push(q.turnId);

        if (!q.actor || q.actor === "thread") {
          const tmBranches = [
            `(${rootEqPrefix}EXISTS (SELECT 1 FROM turn_timings tm WHERE tm.thread=t.thread AND tm.turn_id=t.root AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread=tm.thread AND d.actor='thread' AND d.input_id=tm.input_id)))`,
            `EXISTS (SELECT 1 FROM agent_dispatch d CROSS JOIN turn_timings tm WHERE d.thread=t.thread AND d.root_turn=t.root AND d.actor='thread' AND tm.thread=d.thread AND tm.input_id=d.input_id${q.turnId ? " AND tm.turn_id=?" : ""})`,
          ];
          branches.push(...tmBranches);
          branchArgs.push(...rootEqArgs);
          if (q.turnId) branchArgs.push(q.turnId);
        }
      }
      where.push(`(${branches.join(" OR ")})`);
      args.push(...branchArgs);
    }

    if (q.search) {
      const rActor = actorKeyOf("r");
      const rInput = modelInputOf("r");
      const ttActor = actorKeyOf("tt");
      const ttInput = toolInputOf("tt");
      const reqHit = `instr(lower(t.thread||' '||t.root||' '||${rActor}||' '||r.model||' '||r.id),lower(?))>0`;
      const ttHit = `instr(lower(t.thread||' '||t.root||' '||${ttActor}||' '||json_extract(tt.record,'$.name')||' '||tt.id),lower(?))>0`;
      const tmHit = `instr(lower(t.thread||' '||t.root||' thread '||json_extract(tm.record,'$.origin')||' '||tm.input_id),lower(?))>0`;
      where.push(`(${[
        "instr(lower(t.thread||' '||t.root),lower(?))>0",
        `(t.requests>0 AND (${[
          `EXISTS (SELECT 1 FROM requests r WHERE r.thread=t.thread AND r.turn_id=t.root AND ${reqHit} AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread=r.thread AND d.actor=${rActor} AND d.input_id=${rInput}))`,
          `(t.root LIKE 'request:%' AND EXISTS (SELECT 1 FROM requests r WHERE r.id=substr(t.root,9) AND r.thread=t.thread AND r.turn_id IS NULL AND ${reqHit} AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread=r.thread AND d.actor=${rActor} AND d.input_id=${rInput})))`,
          `EXISTS (SELECT 1 FROM agent_dispatch d CROSS JOIN requests r WHERE d.thread=t.thread AND d.root_turn=t.root AND r.thread=d.thread AND ${rActor}=d.actor AND ${rInput}=d.input_id AND ${reqHit})`,
        ].join(" OR ")}))`,
        `(t.tools>0 AND (${[
          `EXISTS (SELECT 1 FROM tool_traces tt WHERE tt.thread=t.thread AND tt.turn_id=t.root AND ${ttHit} AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread=tt.thread AND d.actor=${ttActor} AND d.input_id=${ttInput}))`,
          `EXISTS (SELECT 1 FROM agent_dispatch d CROSS JOIN tool_traces tt WHERE d.thread=t.thread AND d.root_turn=t.root AND tt.thread=d.thread AND ${ttActor}=d.actor AND ${ttInput}=d.input_id AND ${ttHit})`,
        ].join(" OR ")}))`,
        `EXISTS (SELECT 1 FROM turn_timings tm WHERE tm.thread=t.thread AND tm.turn_id=t.root AND ${tmHit} AND NOT EXISTS (SELECT 1 FROM agent_dispatch d WHERE d.thread=tm.thread AND d.actor='thread' AND d.input_id=tm.input_id))`,
        `EXISTS (SELECT 1 FROM agent_dispatch d CROSS JOIN turn_timings tm WHERE d.thread=t.thread AND d.root_turn=t.root AND d.actor='thread' AND tm.thread=d.thread AND tm.input_id=d.input_id AND ${tmHit})`,
      ].join(" OR ")})`);
      for (let i = 0; i < 8; i++) args.push(q.search);
    }

    if (q.cursor) {
      const sep = q.cursor.id.indexOf("/");
      if (sep >= 0) {
        const cursorThread = q.cursor.id.slice(0, sep), cursorRoot = q.cursor.id.slice(sep + 1);
        where.push("(t.started<? OR (t.started=? AND (t.thread>? OR (t.thread=? AND t.root>?))))");
        args.push(q.cursor.at, q.cursor.at, cursorThread, cursorThread, cursorRoot);
      } else {
        where.push("(t.started<? OR (t.started=? AND t.thread||'/'||t.root>?))");
        args.push(q.cursor.at, q.cursor.at, q.cursor.id);
      }
    }

    return {
      sql: `SELECT t.thread,t.root,t.started,t.last,t.running,t.failures,t.requests,t.tools,t.children,
          t.input,t.output,t.cost,t.priced,t.cached,t.cache_input AS cacheInput,t.measured
        FROM trace_roots t WHERE ${where.join(" AND ")} ORDER BY t.started DESC,t.thread,t.root LIMIT ?`,
      args: [...args, ADMIN_PAGE_SIZE + 1],
    };
  }
  list(q: TraceQuery) {
    this.ensureBackfilled();
    const { sql, args } = this.buildListQuery(q);
    const rows = this.sql.exec<TraceSummary>(sql, ...args).toArray();
    const traces = rows.slice(0, ADMIN_PAGE_SIZE),
      last = traces.at(-1);
    return {
      traces,
      ...(rows.length > traces.length && last
        ? { next: JSON.stringify({ at: last.started, id: last.thread + "/" + last.root }) }
        : {}),
    };
  }
  analysis(thread: string, root: string) {
    const groups = this.sql
      .exec<Static<typeof ModelBreakdown>>(
        `WITH rounds AS (
      SELECT *,ROW_NUMBER() OVER(PARTITION BY actor,turn ORDER BY started,id) AS ordinal
        FROM (${rootFacts(root, [modelFacts])}))
      SELECT actor,label AS model,CASE WHEN ordinal=1 THEN 'first' ELSE 'followup' END AS round,COUNT(*) AS n,
        SUM(input) input,SUM(output) output,SUM(cached) cached,SUM(CASE WHEN cached IS NOT NULL THEN input END) cacheInput,
        COUNT(cached) measured,AVG(CASE WHEN status='done' AND last>=started THEN last-started END) ms,SUM(cost) cost,COUNT(cost) priced
        FROM rounds GROUP BY actor,label,round ORDER BY actor,model,round LIMIT 101`,
        thread,
        root,
      )
      .toArray();
    return { groups: groups.slice(0, 100), more: groups.length > 100 };
  }
  detail(thread: string, root: string, cursor?: AdminCursor, onlyIssues = false) {
    // Fetch metadata only. Prompt, tool output and attachments remain behind their own detail endpoints.
    const conditions = [];
    if (onlyIssues) conditions.push(abnormalStatus);
    if (cursor) conditions.push("(started>? OR (started=? AND kind||'/'||id>?))");
    const rows = this.sql
      .exec<{
        id: string;
        kind: Observation["kind"];
        actor: string;
        turn: string;
        input_id: string;
        label: string;
        status: string;
        started: number;
        last: number;
        input: number | null;
        output: number | null;
        cached: number | null;
        cost: number | null;
        dispatch: string;
        record: string;
      }>(
        `
      WITH page AS (SELECT * FROM (${rootFacts(root, allFacts)})
        ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""} ORDER BY started,kind,id LIMIT 81)
      SELECT p.*,CASE p.kind WHEN 'model' THEN (SELECT record FROM requests WHERE id=p.id)
        WHEN 'tool' THEN (SELECT record FROM tool_traces WHERE id=p.id)
        ELSE (SELECT record FROM turn_timings WHERE thread=p.thread AND input_id=p.id) END AS record FROM page p ORDER BY started,kind,id`,
        thread,
        root,
        ...(cursor ? [cursor.at, cursor.at, cursor.id] : []),
      )
      .toArray();
    const observations: Observation[] = rows.slice(0, 80).map((r) => {
      const entry = JSON.parse(r.record);
      const model: RequestRecord | undefined = r.kind === "model" ? entry : undefined;
      const tool: ToolSummary | undefined = r.kind === "tool" ? entry : undefined;
      const turn: TurnTiming | undefined = r.kind === "turn" ? entry : undefined;
      return {
        id: r.id,
        kind: r.kind,
        actor: r.actor,
        turn: r.turn,
        inputId: r.input_id,
        label: r.label,
        status: r.status,
        started: r.started,
        ended: entry.endedAt ?? null,
        input: r.input,
        output: r.output,
        cached: r.cached,
        written: model?.cacheWrite ?? null,
        cost: r.cost,
        firstEvent: model?.firstEventMs ?? model?.ttftMs ?? null,
        firstToken: model?.ttftMs ?? null,
        alarmWait: model?.alarmWaitMs ?? null,
        reasoning: model?.reasoningTokens ?? null,
        ...(model?.stopReason ? { stopReason: model.stopReason } : {}),
        ...(model?.error ? { error: model.error } : {}),
        ...(r.status === "error" || r.status === "failed" || r.status === "aborted" || r.status === "interrupted" ? { errorCode: r.status } : {}),
        ...(turn
          ? {
              timing: {
                queue: turn.queueWaitMs,
                firstVisible: turn.firstDeliveredAt === null ? null : Math.max(0, turn.firstDeliveredAt - turn.receivedAt),
                delivery: turn.deliveryWaitMs,
              },
            }
          : {}),
        ...(tool?.dispatch ? { target: tool.dispatch } : {}),
        callId: tool?.callId ?? "",
        calls: (model?.toolCalls ?? []).map((c) => c.id),
        parentCall: tool?.parentCallId ?? "",
        dispatch: r.dispatch,
      };
    });
    const last = observations.at(-1);
    return {
      observations,
      ...(rows.length > 80 && last ? { next: JSON.stringify({ at: last.started, id: last.kind + "/" + last.id }) } : {}),
    };
  }
}
