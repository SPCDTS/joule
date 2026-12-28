import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { defineExtension, defineTool, GenerationTask, hook, InboxDoc, LiveDoc, section, ToolTask, type Submission } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { agentSendTool, fingerprint, importFiles, redactReport, sendAgent, verifyMessage, type AgentMessage, type AgentReceipt, type AgentSend } from "../communication/service";
import { SUBAGENT_READ_IM_DESCRIPTION, SUBAGENT_READ_IM_PARAMETERS } from "../context";
import type { Env } from "../env";
import { DEFAULT_TOOL_POLICY, isCapabilityEnabled, type ToolPolicyConfig } from "../auth/tool-policy";
import {
  CODEMODE_MAX_TRACKED_TOOLS,
  CODEMODE_RANK_INLINE_BUDGET,
  parseCodemodeWeightsJson,
  recordSubagentCodemodeUsage,
  sanitizeCodemodeWeights,
  type CodemodeUsageDelta,
  type CodemodeWeights,
} from "../codemode-rank";
import { createSubagentCapabilityHost, installDelegatedCapabilities } from "../mcp/delegated";
import { Type } from "typebox";
import { formatBeijingTime } from "../memory/types";
import { BYTE_COMPACT_THRESHOLD_BYTES, DEFAULT_SWITCH_COMPACT_TIMEOUT_MS, ModelAlarm, compactAndSwitchModel, compactWithTimeout, estimateMessagesBytes, loadProviderCatalogs, modelChange, openModels, planByteCompaction, remoteCredentials, sameSelection, shouldSwitchCompact, usesDynamicCatalog, type ProviderCatalogs } from "../models";
import { appendTurnContext, PI_SAFETY_RULE, WEB_RULE } from "../prompt";
import { withTraceInput } from "../requests/capture";
import { notifyAdmin } from "../requests/live-hub";
import { WORKSPACE_ROOT } from "../sandbox/client";
import { workspaceExecutionEnv } from "../sandbox/execution-env";
import { issueR2TransferLink } from "../sandbox/r2-transfer";
import type { ModelSelection } from "../settings";
import { wakeBy as wakeAlarmBy } from "../shared/alarm";
import { logDiag } from "../shared/diagnostics";
import { dropLegacyProjections, RUNTIME_WAKE } from "../thread/model";
import { openAgentHarness, readAnswerText, type SharedHarness } from "../thread/runtime";
import { querySubagentConversation } from "../thread/views";
import { createWebPageTool } from "../tools/web-page";
import { objectFileTools } from "../tools/object-files";
import { isOwnerTrustedSubagent, RETENTION_MS, responseDescription, shortSummary, SUBAGENT_PROGRESS_RULE, subagentName, summarizeSubagentCancellation, type SubagentCancellation, type SubagentLiveActivity, type SubagentMeta, type SubagentReport, type SubagentStart, type SubagentState } from "./model";

const context = BACKGROUND_CONTEXT, HEARTBEAT_MS = 60_000;
const SUBAGENT_RULE = "你是主 agent 派出的子 agent，负责独立把任务完整推进到验收标准：\n" +
  "- 推进与排障：遇到可就地修正的局部问题（如命令参数、工具路径或探针调整）在安全边界内自行解决，不要遇小报错就停下；同类命令或校验连续 2 次超时/失败必须切换轻量方案（如 node --check 或定向测试）或直接汇报阻塞与已验证事实，禁止反复重跑。\n" +
  "- 阶段同步：长耗时多阶段任务完成用户关心的关键阶段产出、或遇到明显卡点/切换方案时，可用 agent_send 给父会话发一句简短阶段进展（勿每小步刷屏，也不替代最终回答）。\n" +
  "- 沙箱约束：云端沙箱中不要下载大型工具链（如 typescript/@types）或克隆完整仓库；仅在缺少用户操作/外部授权或触及安全边界时中止并写明原因与已验证事实。\n" +
  "- 结果交付：将最终结果完整写在最终回答里（宿主会自动交回父会话）；结束前整理需保留的产物路径与引用。\n" +
  "- 权限边界：不能联系用户、写记忆或安排定时；readIM（仅 history/message）与 mind_recall 只读派出你的会话；获授权时可通过 Code Mode 使用分配的沙箱工作区与 MCP 工具。";
type InboxStatus = "queued" | "running" | "answered" | "reported" | "cancelled";
type InboxRow = { request_id: string; text: string; received_at: number; status: InboxStatus; answer: string | null; outcome: "done" | "failed" | null; answered_at?: number; when_busy?: "followUp" | "steer" | null; codemode_usage_json?: string | null };
type SubagentLiveStats = { modelCalls: number; toolCalls: number; lastToolName?: string; lastToolAt?: number };
const state = (meta: SubagentMeta): SubagentState => ({ status: meta.status, version: meta.version });
const parentFollowupText = (m: AgentMessage, paths: string[]) => [m.text, paths.length ? "已保存到私有对象（可用 read 或 file_copy 读取）：\n" + paths.join("\n") : ""].filter(Boolean).join("\n");
const subagentInputContent = (row: InboxRow) => appendTurnContext(row.text, [{ key: "time", value: `现在是北京时间 ${formatBeijingTime(row.received_at)}。` }]);

export class SubagentDO extends DurableObject<Env> {
  private readonly modelAlarm = new ModelAlarm(this.ctx);
  private readonly database = new DurableObjectSqliteDatabase(this.ctx.storage);
  private initialized?: Promise<void>;
  private catalogs: ProviderCatalogs = {};
  private runtime?: Promise<SharedHarness>;
  private toolPolicy: ToolPolicyConfig = DEFAULT_TOOL_POLICY;
  private draining?: Promise<void>;
  private steering?: Promise<void>;
  private dirty = false; private steerDirty = false;
  private receiving: Promise<unknown> = Promise.resolve();
  private readonly activeTools = new Map<string, { name: string; startedAt: number; innerSeq: number }>();
  private livePhase: "idle" | "model" | "tool" = "idle";
  private lastEventAt = 0;
  private liveStatsLoaded = false;
  private liveStats: SubagentLiveStats = { modelCalls: 0, toolCalls: 0 };
  private codemodeInnerSeq = 0;

  private async loadLiveStats(): Promise<SubagentLiveStats> {
    if (this.liveStatsLoaded) return this.liveStats;
    const row = await this.database.get<{ value: string }>("SELECT value FROM meta WHERE key='live_stats'");
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value) as Partial<SubagentLiveStats>;
        this.liveStats = {
          modelCalls: typeof parsed.modelCalls === "number" && parsed.modelCalls > 0 ? Math.floor(parsed.modelCalls) : 0,
          toolCalls: typeof parsed.toolCalls === "number" && parsed.toolCalls > 0 ? Math.floor(parsed.toolCalls) : 0,
          ...(typeof parsed.lastToolName === "string" && parsed.lastToolName ? { lastToolName: parsed.lastToolName } : {}),
          ...(typeof parsed.lastToolAt === "number" && parsed.lastToolAt > 0 ? { lastToolAt: parsed.lastToolAt } : {}),
        };
      } catch {
        this.liveStats = { modelCalls: 0, toolCalls: 0 };
      }
    }
    this.liveStatsLoaded = true;
    return this.liveStats;
  }

  private async saveLiveStats(): Promise<void> {
    await this.database.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('live_stats', ?)", JSON.stringify(this.liveStats));
  }

  private async recordLiveModel(now: number): Promise<void> {
    await this.loadLiveStats();
    this.liveStats.modelCalls++;
    this.lastEventAt = Math.max(this.lastEventAt, now);
    await this.saveLiveStats();
  }

  private async recordLiveTool(name: string, now: number, fromCodemode = false): Promise<void> {
    await this.loadLiveStats();
    this.liveStats.toolCalls++;
    if (name) this.liveStats.lastToolName = name;
    this.liveStats.lastToolAt = Math.max(this.liveStats.lastToolAt ?? 0, now);
    this.lastEventAt = Math.max(this.lastEventAt, now);
    if (fromCodemode) this.codemodeInnerSeq++;
    await this.saveLiveStats();
  }

  private liveSnapshot(meta: SubagentMeta, stats: SubagentLiveStats = this.liveStats): SubagentLiveActivity {
    let earliest: { name: string; startedAt: number } | undefined;
    for (const tool of this.activeTools.values()) if (!earliest || tool.startedAt < earliest.startedAt) earliest = tool;
    const lastEventAt = Math.max(this.lastEventAt, stats.lastToolAt ?? 0, meta.activityAt ?? 0, meta.createdAt);
    const counters = {
      ...(stats.modelCalls > 0 ? { modelCalls: stats.modelCalls } : {}),
      ...(stats.toolCalls > 0 ? { toolCalls: stats.toolCalls } : {}),
      ...(stats.lastToolName ? { lastToolName: stats.lastToolName } : {}),
      ...(stats.lastToolAt ? { lastToolAt: stats.lastToolAt } : {}),
    };
    return earliest
      ? { phase: "tool", toolName: earliest.name, toolStartedAt: earliest.startedAt, lastEventAt, ...counters }
      : { phase: this.livePhase, lastEventAt, ...counters };
  }

  private initialize(): Promise<void> {
    return this.initialized ??= this.database.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox (request_id TEXT PRIMARY KEY, text TEXT NOT NULL, received_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'answered', 'reported', 'cancelled')), answer TEXT, outcome TEXT CHECK (outcome IN ('done', 'failed')));
      CREATE TABLE IF NOT EXISTS codemode_usage_buffer (tool_key TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0);
    `).then(async () => {
      const cols = await this.database.all<{ name: string }>("PRAGMA table_info(inbox)");
      for (const [name, def] of [["agent_hash", "TEXT"], ["agent_files", "TEXT"], ["answered_at", "INTEGER"], ["when_busy", "TEXT"], ["codemode_usage_json", "TEXT"]] as const) if (!cols.some(c => c.name === name)) await this.database.exec(`ALTER TABLE inbox ADD COLUMN ${name} ${def}`);
      await dropLegacyProjections(this.database);
    });
  }
  private async recordCodemodeUsage(toolName: string, now: number): Promise<void> {
    await recordSubagentCodemodeUsage(this.database, toolName, now);
  }
  async subagentConversation(cursor?: string) { await this.initialize(); return querySubagentConversation(this.database, cursor); }
  private async meta(): Promise<SubagentMeta | undefined> {
    await this.initialize();
    const row = await this.database.get<{ value: string }>("SELECT value FROM meta WHERE key='subagent'");
    return row ? JSON.parse(row.value) as SubagentMeta : undefined;
  }
  private async update(change: (meta: SubagentMeta, tx: SqliteExecutor) => Promise<boolean>): Promise<SubagentMeta> {
    let changed = false;
    const meta = await this.database.transaction(async tx => {
      const row = await tx.get<{ value: string }>("SELECT value FROM meta WHERE key='subagent'");
      if (!row) throw new Error("subagent_missing");
      const meta = JSON.parse(row.value) as SubagentMeta, before = JSON.stringify([meta.status, meta.progress]);
      if (await change(meta, tx)) {
        changed = true;
        meta.version++;
        if (before !== JSON.stringify([meta.status, meta.progress])) meta.activityAt = Date.now();
        await tx.run("UPDATE meta SET value=? WHERE key='subagent'", JSON.stringify(meta));
      }
      const pending = meta.status === "running" || meta.status !== "cancelled" && !!await tx.get("SELECT 1 FROM inbox WHERE status='answered' LIMIT 1");
      const next = Math.min(pending ? Date.now() + HEARTBEAT_MS : (meta.endedAt ?? meta.createdAt) + RETENTION_MS, this.modelAlarm.pending ? Date.now() : Infinity);
      if (pending) await wakeAlarmBy(this.ctx.storage, next); else await this.ctx.storage.setAlarm(next);
      return meta;
    });
    if (changed) notifyAdmin(this.env, this.ctx, { topics: ["chat", "subagents"], thread: meta.parent, actor: meta.id });
    return meta;
  }
  async start(init: SubagentStart): Promise<SubagentState> {
    if (!this.ctx.id.equals(this.env.SUBAGENT.idFromName(subagentName(init.parent, init.id)))) throw new Error("subagent name mismatch");
    await this.initialize();
    const { codemodeWeights, ...metaInit } = init;
    let createdNew = false;
    const created = await this.database.transaction(async tx => {
      const existing = await tx.get<{ value: string }>("SELECT value FROM meta WHERE key='subagent'");
      if (existing) return JSON.parse(existing.value) as SubagentMeta;
      createdNew = true;
      const now = Date.now(), created: SubagentMeta = { ...metaInit, summary: shortSummary(metaInit.summary || metaInit.task), createdAt: now, activityAt: now, status: "running", reportCount: 0, version: 1 };
      await tx.run("INSERT INTO meta (key, value) VALUES ('subagent', ?)", JSON.stringify(created));
      if (isOwnerTrustedSubagent(created) && codemodeWeights !== undefined) {
        await tx.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('codemode_weights', ?)", JSON.stringify(sanitizeCodemodeWeights(codemodeWeights)));
      }
      await tx.run("INSERT INTO inbox (request_id, text, received_at, status) VALUES ('task', ?, ?, 'queued')", metaInit.task, now);
      await wakeAlarmBy(this.ctx.storage, now);
      return created;
    });
    if (createdNew) notifyAdmin(this.env, this.ctx, { topics: ["chat", "subagents"], thread: created.parent, actor: created.id });
    return state(created);
  }
  private async message(requestId: string, text: string, nextModel?: ModelSelection, comm?: { hash: string; files: string[] }, steer = false, codemodeWeights?: Record<string, number>): Promise<{ result: "accepted" | "duplicate" | "ended"; state: SubagentState }> {
    if (nextModel && steer) throw new Error("agent_invalid_message");
    await this.initialize();
    if (nextModel && this.runtime && usesDynamicCatalog(nextModel.provider)) await this.refreshCatalogs(nextModel.provider);
    let result = "duplicate" as "accepted" | "duplicate" | "ended"; const whenBusy = steer ? "steer" : "followUp";
    const meta = await this.update(async (meta, tx) => {
      if (meta.status === "cancelled") { result = "ended"; return false; }
      const prev = await tx.get<{ text: string; agent_hash: string | null; when_busy: string | null }>("SELECT text,agent_hash,when_busy FROM inbox WHERE request_id=?", requestId);
      if (prev) { if (prev.text !== text || (prev.agent_hash ?? undefined) !== comm?.hash || (prev.when_busy ?? "followUp") !== whenBusy) throw new Error("agent_message_conflict"); return false; }
      if (isOwnerTrustedSubagent(meta) && codemodeWeights !== undefined && !this.runtime) {
        const hasEntries = Boolean(
          await tx.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_entries'") &&
          await tx.get("SELECT 1 FROM pi_entries LIMIT 1"),
        );
        if (!hasEntries) {
          await tx.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('codemode_weights', ?)", JSON.stringify(sanitizeCodemodeWeights(codemodeWeights)));
        }
      }
      await tx.run("INSERT INTO inbox (request_id, text, received_at, status, when_busy) VALUES (?, ?, ?, 'queued', ?)", requestId, text, Date.now(), whenBusy);
      if (comm) await tx.run("UPDATE inbox SET agent_hash=?,agent_files=? WHERE request_id=?", comm.hash, JSON.stringify(comm.files), requestId);
      result = "accepted"; if (nextModel) meta.model = nextModel;
      const wasRunning = meta.status === "running"; meta.status = "running"; if (!steer || !wasRunning) delete meta.progress;
      delete meta.endedAt; await wakeAlarmBy(this.ctx.storage, Date.now());
      return true;
    });
    return { result, state: state(meta) };
  }
  async agentFileAllowed(path: string) { const m = await this.meta(); return !!m && m.status !== "cancelled" && !!await this.database.get("SELECT 1 FROM inbox,json_each(inbox.agent_files) WHERE json_each.value=? LIMIT 1", path); }
  async agentGeneration() { const m = await this.meta(); if (!m || m.status === "cancelled") throw new Error("agent_session_ended"); return m.createdAt; }
  agentReceive(message: AgentMessage): Promise<AgentReceipt> { const r = this.receiving.then(() => this.receiveAgent(message)); this.receiving = r.catch(() => {}); return r; }
  private async receiveAgent(message: AgentMessage): Promise<AgentReceipt> {
    const meta = await this.meta();
    if (!meta || meta.status === "cancelled") throw new Error("agent_session_ended");
    if (message.report || (message.childModel || message.childSteer || message.codemodeWeights) && message.from !== meta.parent || message.childModel && message.childSteer) throw new Error("agent_invalid_message");
    await verifyMessage(this.env, subagentName(meta.parent, meta.id), message, meta.createdAt);
    const parent = this.env.THREAD.getByName(meta.parent), prev = await this.database.get<{ agent_hash: string | null; agent_files: string | null }>("SELECT agent_hash,agent_files FROM inbox WHERE request_id=?", message.id);
    if (prev) {
      if (prev.agent_hash !== fingerprint(message)) throw new Error("agent_message_conflict");
      await parent.agentChildWake(meta.id);
      return { messageId: message.id, status: "duplicate", files: JSON.parse(prev.agent_files ?? "[]") as string[] };
    }
    if (message.from !== meta.parent) throw new Error("agent_session_denied");
    const paths = await importFiles(this.env, message, (path, bytes) => parent.subagentImportFile(meta.id, path, bytes));
    const body = parentFollowupText(message, paths);
    const result = await this.message(message.id, body, message.childModel, { hash: fingerprint(message), files: paths }, Boolean(message.childSteer), message.codemodeWeights);
    if (result.result === "ended") throw new Error("agent_session_ended");
    await parent.agentChildWake(meta.id);
    return { messageId: message.id, status: result.result, files: paths };
  }
  private async sendAgentMessage(args: AgentSend, seed: string, report?: SubagentReport): Promise<AgentReceipt> {
    if (args.childModel) throw new Error("agent_model_denied");
    if (args.childSteer || args.codemodeWeights) throw new Error("agent_invalid_message");
    const meta = await this.meta(); if (!meta || meta.status === "cancelled") throw new Error("agent_session_ended");
    return sendAgent({ env: this.env, agentSessionId: subagentName(meta.parent, meta.id), generation: meta.createdAt, readFile: path => this.env.THREAD.getByName(meta.parent).subagentReadBlob(meta.id, path) }, args, seed, report);
  }
  async setModel(requestId: string, nextModel: ModelSelection): Promise<{ result: "updated" | "duplicate" | "ended"; state: SubagentState }> {
    await this.initialize();
    if (this.runtime && usesDynamicCatalog(nextModel.provider)) await this.refreshCatalogs(nextModel.provider);
    let result = "duplicate" as "updated" | "duplicate" | "ended";
    const meta = await this.update(async meta => {
      if (meta.status === "cancelled") { result = "ended"; return false; }
      if (meta.lastModelOp === requestId) { result = "duplicate"; return false; }
      meta.lastModelOp = requestId; meta.model = nextModel; result = "updated"; return true;
    });
    return { result, state: state(meta) };
  }
  private async hasLiveTasks(): Promise<boolean> {
    if (this.runtime) return true;
    const hasTable = await this.database.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_tasks'");
    if (!hasTable) return false;
    return Boolean(await this.database.get("SELECT 1 FROM pi_tasks WHERE status!='terminal' LIMIT 1"));
  }
  async cancel(options?: { propagateWorkspace?: boolean; confirmTimeoutMs?: number }): Promise<SubagentState> {
    await this.initialize(); let changed = false;
    let cancelStartedAt = Date.now();
    const meta = await this.update(async (meta, tx) => {
      if (meta.status !== "running") return false;
      cancelStartedAt = Date.now();
      await tx.run("UPDATE inbox SET status='cancelled' WHERE status IN ('queued','running')");
      meta.status = "cancelled"; delete meta.progress; meta.endedAt = cancelStartedAt; return changed = true;
    });
    if (changed) {
      this.activeTools.clear(); this.livePhase = "idle";
      await this.database.transaction(async () => {
        await this.ctx.storage.delete(RUNTIME_WAKE);
        await wakeAlarmBy(this.ctx.storage, Date.now());
      });
      if (this.runtime) {
        this.ctx.waitUntil(this.runtime.then(r => r.root.abort(context)).catch(() => {}));
        await this.runtime.then(r => { r.clearTraceBinding(); return r.flushTelemetry(); }).catch(() => {});
      }
      const pendingCancellation: SubagentCancellation & { pending?: boolean } = {
        cancelScheduling: true,
        abortRequested: true,
        confirmation: "unknown",
        stage: "executing",
        status: "abort_requested_unknown",
        mayHaveSideEffects: true,
        pending: true,
        message: "已取消子任务后续调度；已请求中止在途操作，等待执行端确认。",
      };
      await this.env.REQUESTS.getByName("main").settleRunningTools(meta.parent, meta.id, undefined, "aborted", cancelStartedAt, pendingCancellation).catch(() => {});
      if (options?.propagateWorkspace !== false) {
        const wsRes = await this.env.THREAD.getByName(meta.parent).cancelSubagentWorkspace(meta.id, options?.confirmTimeoutMs).catch(() => "unreachable" as const);
        const cancellation = summarizeSubagentCancellation("cancelled", wsRes, true);
        await this.env.REQUESTS.getByName("main").updateCancelledTools(meta.parent, meta.id, cancelStartedAt - 1_000, cancellation).catch(() => {});
        await this.update(async latest => { latest.cancellation = cancellation; return true; });
        return { ...state(meta), cancellation };
      }
    }
    return { ...state(meta), ...(meta.cancellation ? { cancellation: meta.cancellation } : {}) };
  }
  async status() {
    const meta = await this.meta(); if (!meta) return;
    const [rows, stats] = await Promise.all([
      this.database.all<{ status: InboxStatus; n: number }>("SELECT status, COUNT(*) AS n FROM inbox GROUP BY status"),
      this.loadLiveStats(),
    ]);
    return { meta, inbox: Object.fromEntries(rows.map(r => [r.status, r.n])) as Partial<Record<InboxStatus, number>>, live: this.liveSnapshot(meta, stats) };
  }
  override async alarm(): Promise<void> {
    this.modelAlarm.dispatch();
    const meta = await this.meta();
    if (meta && meta.status !== "cancelled" && Date.now() >= (meta.endedAt ?? Infinity) + RETENTION_MS && await this.database.get("SELECT 1 FROM inbox WHERE status='answered' LIMIT 1") && await this.env.THREAD.getByName(meta.parent).agentChildAllowed(meta.id)) { await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS); this.kick(); return; }
    if (meta && Date.now() < (meta.endedAt ?? Infinity) + RETENTION_MS) {
      await this.update(async () => false);
      if (meta.status === "cancelled") {
        await this.ctx.storage.delete(RUNTIME_WAKE);
        if (await this.hasLiveTasks()) await (await this.open()).root.abort(context);
        return;
      }
      const wakeAt = await this.ctx.storage.get<number>(RUNTIME_WAKE);
      if (this.runtime || wakeAt !== undefined) {
        const runtime = await this.open().catch(error => {
          logDiag(this.env, this.ctx, { level: "warn", event: "subagent_alarm_open_failed", thread: meta.parent, actor: meta.id, error });
          return undefined;
        });
        if (runtime) {
          const latest = await this.meta();
          if (latest?.status === "cancelled") {
            await this.ctx.storage.delete(RUNTIME_WAKE);
            await runtime.root.abort(context).catch(() => {});
            return;
          }
          runtime.harness.resume();
          await this.runtimeWake(runtime.harness.wake());
        }
      }
      this.kick();
      return;
    }
    const runtime = await this.runtime?.catch(() => undefined); await runtime?.harness.close(context).catch(() => {});
    this.runtime = undefined; await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); this.initialized = undefined;
    this.liveStatsLoaded = false; this.liveStats = { modelCalls: 0, toolCalls: 0 }; this.codemodeInnerSeq = 0;
  }
  private async runtimeWake(wake: ReturnType<SharedHarness["harness"]["wake"]>): Promise<void> {
    await this.database.transaction(async tx => {
      const row = await tx.get<{ value: string }>("SELECT value FROM meta WHERE key='subagent'");
      const cancelled = row ? (JSON.parse(row.value) as SubagentMeta).status === "cancelled" : false;
      const at = cancelled ? undefined : wake.at;
      if (at === undefined) {
        await this.ctx.storage.delete(RUNTIME_WAKE);
      } else {
        await this.ctx.storage.put(RUNTIME_WAKE, at);
        await wakeAlarmBy(this.ctx.storage, at);
      }
    });
  }
  private kick() { this.dirty = true; if (this.draining) { this.ctx.waitUntil(this.flushSteers().catch(() => {})); return; } this.draining = this.drain().finally(() => { this.draining = undefined; }); this.ctx.waitUntil(this.draining); }
  private flushSteers(existing?: SharedHarness) { this.steerDirty = true; return this.steering ??= this.flushSteersLoop(existing).finally(() => { this.steering = undefined; }); }
  private async flushSteersLoop(existing?: SharedHarness) {
    while (this.steerDirty) {
      this.steerDirty = false; const meta = await this.meta(); if (!meta || meta.status !== "running") return;
      const runtime = existing ?? (this.runtime ? await this.runtime.catch(() => undefined) : undefined);
      if (!runtime || runtime.switchCompacting || !sameSelection(meta.model, runtime.selection) || !await this.database.get("SELECT 1 FROM inbox WHERE status='running' LIMIT 1") || !(await runtime.harness.snapshot(LiveDoc, runtime.root.id, context))?.run) return;
      for (const row of await this.database.all<InboxRow>("SELECT * FROM inbox WHERE status='queued' AND when_busy='steer' ORDER BY received_at,rowid")) {
        const latest = await this.meta(); if (!latest || latest.status !== "running" || !sameSelection(latest.model, runtime.selection)) return;
        await withTraceInput(row.request_id, () => runtime.root.submit({ type: "input", content: subagentInputContent(row), requestId: row.request_id, whenBusy: "steer" }, context));
        await this.database.run("UPDATE inbox SET status='running' WHERE request_id=? AND status='queued'", row.request_id);
      }
    }
  }
  private async drain() { while (this.dirty) { this.dirty = false; try { while (await this.step()) {} } catch (error) { const meta = await this.meta().catch(() => undefined); logDiag(this.env, this.ctx, { event: "subagent_step_failed", thread: meta?.parent, actor: meta?.id, error }); return; } } }
  private async step(): Promise<boolean> {
    const meta = await this.meta(); if (!meta || meta.status === "cancelled") return false;
    const answered = await this.database.get<InboxRow>("SELECT * FROM inbox WHERE status='answered' ORDER BY received_at,rowid LIMIT 1");
    if (answered) { await this.report(meta, answered); return true; }
    if (meta.status !== "running") return false;
    const next = await this.database.get<InboxRow>("SELECT * FROM inbox WHERE status IN ('running','queued') ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END,received_at,rowid LIMIT 1");
    if (!next) return false;
    if (this.runtime && usesDynamicCatalog(meta.model.provider)) await this.refreshCatalogs(meta.model.provider);
    await this.answer(next); return true;
  }
  private async switchModel(runtime: SharedHarness, next: ModelSelection, meta: SubagentMeta) {
    if (usesDynamicCatalog(next.provider)) await this.refreshCatalogs(next.provider); else if (usesDynamicCatalog(runtime.selection.provider)) await this.refreshCatalogs(runtime.selection.provider).catch(() => {});
    const needsCompact = !(runtime.selection.provider === next.provider && runtime.selection.id === next.id) && shouldSwitchCompact(await runtime.root.context(context));
    if (!needsCompact) { await runtime.root.configure(modelChange(next), context); runtime.selection = next; return; }
    await compactAndSwitchModel(runtime, () => runtime.models, next, {
      onPrimaryFailed: (_f, _t, error) => { if (error !== undefined) logDiag(this.env, this.ctx, { level: "warn", event: "subagent_switch_compact_failed", thread: meta.parent, actor: meta.id, error }); },
      onFallbackFailed: error => { logDiag(this.env, this.ctx, { level: "warn", event: "subagent_switch_fallback_compact_failed", thread: meta.parent, actor: meta.id, error }); },
    });
  }
  private async answer(row: InboxRow) {
    if (row.status === "queued") await this.update(async meta => { if (!meta.progress) return false; delete meta.progress; return true; });
    await this.database.run("UPDATE inbox SET status='running' WHERE request_id=? AND status='queued'", row.request_id);
    const runtime = await this.open(), currentMeta = await this.meta();
    if (currentMeta && !sameSelection(currentMeta.model, runtime.selection)) await this.switchModel(runtime, currentMeta.model, currentMeta);
    const [live, inbox] = await Promise.all([runtime.harness.snapshot(LiveDoc, runtime.root.id, context), runtime.harness.snapshot(InboxDoc, runtime.root.id, context)]);
    if (!live?.run && !live?.compactions?.length && !inbox?.items.length) {
      const bytePlan = planByteCompaction(await runtime.root.context(context));
      if (bytePlan.shouldCompact && bytePlan.keepRecentTokens !== undefined) {
        try {
          const res = await compactWithTimeout(runtime, { timeoutMs: DEFAULT_SWITCH_COMPACT_TIMEOUT_MS, keepRecentTokens: bytePlan.keepRecentTokens });
          if (res.status === "compacted" && currentMeta) await this.env.THREAD.getByName(currentMeta.parent).subagentAudit("session_compact", { taskId: res.taskId, status: "terminal", reason: "byte_budget", actor: currentMeta.id });
          else if (res.status === "failed" || res.status === "timed_out") logDiag(this.env, this.ctx, { level: "warn", event: "subagent_byte_budget_compact_failed", thread: currentMeta?.parent, actor: currentMeta?.id, detail: { taskId: res.taskId, status: res.status, totalBytes: bytePlan.totalBytes } });
        } catch (error) { logDiag(this.env, this.ctx, { level: "warn", event: "subagent_byte_budget_compact_failed", thread: currentMeta?.parent, actor: currentMeta?.id, error, detail: { totalBytes: bytePlan.totalBytes } }); }
      }
    }
    this.toolPolicy = await this.env.REGISTRY.getByName("main").toolPolicy().then(r => r.value, () => DEFAULT_TOOL_POLICY);
    const { harness, root } = runtime, whenBusy = row.when_busy === "steer" ? "steer" : "followUp";
    let settled: Awaited<ReturnType<Submission["wait"]>>;
    try {
      const primary = await withTraceInput(row.request_id, () => root.submit({ type: "input", content: subagentInputContent(row), requestId: row.request_id, whenBusy }, context));
      await this.flushSteers(runtime);
      settled = await primary.wait(context); await this.steering?.catch(() => {});
    } finally {
      this.activeTools.clear();
      this.livePhase = "idle";
    }
    const pendingSteers = await this.database.all<{ request_id: string }>("SELECT request_id FROM inbox WHERE request_id!=? AND status IN ('running','queued') AND when_busy='steer'", row.request_id), absorbed: string[] = [];
    if (pendingSteers.length) {
      for (const [index, rec] of (await harness.commit(tx => Promise.all(pendingSteers.map(item => tx.submissionByRequest(root.id, item.request_id))), context)).entries()) {
        if (rec?.type === "input" && ((settled.status === "done" && settled.type === "input" && rec.status === "done" && rec.answer === settled.answer)
          || (settled.status === "unanswered" && settled.type === "input" && rec.status === "unanswered" && rec.entry !== undefined && rec.reason === settled.reason && (rec.detail ?? "") === (settled.detail ?? "")))) absorbed.push(pendingSteers[index]!.request_id);
      }
    }
    const answer = settled.status === "done" && settled.type === "input" ? await readAnswerText(harness, settled.answer) : undefined;
    const outcome = answer === undefined ? "failed" : "done", text = answer === undefined ? `子 agent 没能给出回答（${settled.status === "unanswered" ? settled.reason : settled.status}）` : answer || "（没有文字回答）", answeredAt = Date.now();
    await this.update(async (meta, tx) => {
      if (meta.status === "cancelled") return false;
      let usageJson: string | null = null;
      if (isOwnerTrustedSubagent(meta)) {
        const buffered = await tx.all<{ tool_key: string; calls: number; last_used_at: number }>(
          "SELECT tool_key, calls, last_used_at FROM codemode_usage_buffer WHERE calls > 0 ORDER BY calls DESC, last_used_at DESC, tool_key ASC LIMIT ?",
          CODEMODE_MAX_TRACKED_TOOLS,
        );
        if (buffered.length > 0) {
          usageJson = JSON.stringify(
            buffered.map((b) => ({ toolKey: b.tool_key, calls: b.calls, lastUsedAt: b.last_used_at })),
          );
          await tx.run("DELETE FROM codemode_usage_buffer");
        }
      }
      await tx.run("UPDATE inbox SET status='answered',answer=?,outcome=?,answered_at=?,codemode_usage_json=COALESCE(codemode_usage_json,?) WHERE request_id=? AND status='running'", text, outcome, answeredAt, usageJson, row.request_id);
      for (const id of absorbed) await tx.run("UPDATE inbox SET status='reported',answer=?,outcome=?,answered_at=? WHERE request_id=? AND status IN ('queued','running')", text, outcome, answeredAt, id);
      if (await tx.get("SELECT 1 FROM inbox WHERE status IN ('queued','running') LIMIT 1")) return false;
      meta.status = outcome; if (outcome === "failed" || meta.progress?.kind !== "result") delete meta.progress; meta.endedAt = answeredAt; return true;
    });
    if (currentMeta) {
      if (this.runtime) await this.runtime.then(r => { r.clearTraceBinding(); return r.flushTelemetry(); }).catch(() => {});
      this.ctx.waitUntil(this.env.REQUESTS.getByName("main").settleRunningTools(currentMeta.parent, currentMeta.id, undefined, outcome === "done" ? "interrupted" : "aborted", answeredAt).catch(() => {}));
    }
  }
  private async report(meta: SubagentMeta, row: InboxRow) {
    const outcome = row.outcome ?? "failed", text = redactReport(row.answer ?? "");
    try {
      const cur = await this.database.get<InboxRow>("SELECT * FROM inbox WHERE request_id=?", row.request_id);
      if (!cur) throw new Error("agent_message_expired");
      if (cur.status === "reported" || cur.status === "cancelled") return;
      let codemodeUsage: CodemodeUsageDelta[] | undefined;
      if (isOwnerTrustedSubagent(meta) && cur.codemode_usage_json) {
        try {
          const parsed: unknown = JSON.parse(cur.codemode_usage_json);
          if (Array.isArray(parsed) && parsed.length > 0) codemodeUsage = parsed as CodemodeUsageDelta[];
        } catch {}
      }
      await this.sendAgentMessage({ to: meta.parent, text: "子 agent 自动汇报（正文随报告交回）" }, "report:" + row.request_id, { subagentId: meta.id, requestId: row.request_id, text, identity: meta.identity, outcome, state: state(meta), ...(codemodeUsage ? { codemodeUsage } : {}) });
    } catch (error) {
      if (!(error instanceof Error) || !["agent_session_denied", "agent_session_revoked", "agent_session_ended", "agent_message_expired"].includes(error.message)) throw error;
      await this.update(async (_m, tx) => { await tx.run("UPDATE inbox SET status='cancelled' WHERE request_id=? AND status='answered'", row.request_id); return false; });
      logDiag(this.env, this.ctx, { event: "subagent_report_retired", thread: meta.parent, actor: meta.id, error: new Error(error.message) }); return;
    }
    await this.update(async (m, tx) => {
      if (!await tx.get("SELECT 1 FROM inbox WHERE request_id=? AND status='answered'", row.request_id)) return false;
      await tx.run("UPDATE inbox SET status='reported' WHERE request_id=? AND status='answered'", row.request_id);
      m.reportCount++; return true;
    });
  }
  private async refreshCatalogs(requiredProvider?: string) { this.catalogs = await loadProviderCatalogs(this.env.REGISTRY.getByName("main"), requiredProvider); }
  private open() { return this.runtime ??= this.openRuntime().catch(error => { this.runtime = undefined; throw error; }); }
  private async openRuntime(): Promise<SharedHarness> {
    const meta = await this.meta(); if (!meta) throw new Error("subagent_missing");
    if (usesDynamicCatalog(meta.model.provider)) await this.refreshCatalogs(meta.model.provider);
    this.toolPolicy = await this.env.REGISTRY.getByName("main").toolPolicy().then(r => r.value, () => DEFAULT_TOOL_POLICY);
    const policyScope = !meta.identity.as?.owner ? "external"
      : meta.trust === "sandboxed" ? "external"
        : meta.trust === "trusted" ? (meta.mode === "direct" ? undefined : "background")
          : meta.domain === "external" ? "external"
            : meta.domain === "autonomous" ? "background"
              : undefined;
    const rankEligible = isOwnerTrustedSubagent(meta);
    const frozenWeights: CodemodeWeights = rankEligible
      ? parseCodemodeWeightsJson((await this.database.get<{ value: string }>("SELECT value FROM meta WHERE key='codemode_weights'"))?.value)
      : {};
    const parent = () => this.env.THREAD.getByName(meta.parent);
    const files = () => ({ readBlob: (p: string) => parent().subagentReadBlob(meta.id, p), writeFile: (p: string, c: string | Uint8Array, op?: string) => parent().subagentWriteFile(meta.id, p, c, op), createOutputPrefix: (prefix?: string) => parent().subagentCreateOutputPrefix(meta.id, prefix), readObject: (k: string) => parent().subagentReadObject(meta.id, k), writeObject: (k: string, c: string | Uint8Array) => parent().subagentWriteObject(meta.id, k, c), listObjects: (prefix?: string, limit?: number) => parent().subagentListObjects(meta.id, prefix, limit) });
    let runtimeRef: SharedHarness | undefined, delegated!: ReturnType<typeof installDelegatedCapabilities>;
    let prewarmDispatched = false;
    const shared = await openAgentHarness({
      env: this.env, ctx: this.ctx, storage: this.ctx.storage, thread: meta.parent, actor: meta.id, purpose: "subagent",
      models: openModels(this.env, remoteCredentials(() => this.env.REGISTRY.getByName("main")), this.modelAlarm.fetch, () => this.catalogs), selection: meta.model, switchCompacting: () => Boolean(runtimeRef?.switchCompacting),
      searchEnabled: () => policyScope === undefined || isCapabilityEnabled(this.toolPolicy, policyScope, "web_search"),
      onWake: wake => this.ctx.waitUntil(this.runtimeWake(wake)),
      getByteCompactKeepTokens: () => runtimeRef?.byteCompactKeepTokens,
      resolveTrace: async (harness, api, callContext) => {
        const live = await api.snapshot(LiveDoc, api.conversationId, callContext), first = live?.run?.inputs[0], last = live?.run?.inputs.at(-1);
        if (!first || !last) return;
        const [firstSub, lastSub] = await Promise.all([first === last ? Promise.resolve(undefined) : (await harness.submission(first, callContext))?.status(callContext), (await harness.submission(last, callContext))?.status(callContext)]);
        return lastSub?.requestId ? { turnId: "turn:sub:" + meta.id + ":" + first, runInputId: (first === last ? lastSub : firstSub)?.requestId ?? lastSub.requestId, inputId: lastSub.requestId, generation: 0 } : undefined;
      },
      installAfterTrace: registry => {
        registry.install(defineExtension({
          name: "cs-subagent",
          sections: [
            section("agent-session", () => "agentSessionId=" + subagentName(meta.parent, meta.id) + "；父会话 agentSessionId=" + meta.parent + "。同 sandboxId 子 agent 共享容器串行队列，容器读写 /workspace 会与同组长命令排队，而 r2:// 读写（r2_list/read/write/edit）不进容器队列可并发访问；在长任务达成关键里程碑、遇明显卡点或需向父会话传递工作区文件时可用 agent_send 发给父会话（不会直接发 QQ，由父会话决定是否同步主人）。"),
            section("subagent", () => SUBAGENT_RULE + "\n" + SUBAGENT_PROGRESS_RULE + "\n" + WEB_RULE + "\n" + PI_SAFETY_RULE),
          ],
          hooks: [
            hook(GenerationTask, {
              beforeRequest: async ({ messages }, _api, callContext) => {
                if (runtimeRef) {
                  if (estimateMessagesBytes(messages) >= BYTE_COMPACT_THRESHOLD_BYTES) {
                    const plan = planByteCompaction(await runtimeRef.root.context(callContext));
                    runtimeRef.byteCompactKeepTokens = plan.totalBytes >= BYTE_COMPACT_THRESHOLD_BYTES ? plan.keepRecentTokens : undefined;
                  } else if (!runtimeRef.switchCompacting) {
                    runtimeRef.byteCompactKeepTokens = undefined;
                  }
                }
                this.lastEventAt = Date.now();
                if (this.activeTools.size === 0) this.livePhase = "model";
                if (!prewarmDispatched && meta.capabilities?.coding) {
                  prewarmDispatched = true;
                  this.ctx.waitUntil(Promise.resolve().then(() => parent().prewarmSubagentWorkspace(meta.id)).catch(() => {}));
                }
              },
              afterResponse: async message => {
                const now = Date.now();
                this.lastEventAt = Math.max(this.lastEventAt, now);
                if (this.activeTools.size === 0) this.livePhase = "idle";
                await this.recordLiveModel(now).catch(() => {});
                const progress = responseDescription(message, now); if (!progress) return;
                try { await this.update(async cur => { if (cur.status !== "running" || cur.progress?.kind === progress.kind && cur.progress.text === progress.text) return false; cur.progress = progress; return true; }); }
                catch (error) { logDiag(this.env, this.ctx, { event: "subagent_progress_failed", thread: meta.parent, actor: meta.id, error }); }
              },
            }),
            hook(ToolTask, {
              beforeTool: async call => {
                if (call.name === "web_page" && policyScope !== undefined && !isCapabilityEnabled(this.toolPolicy, policyScope, "web_page")) return { block: "tool_policy_denied：当前执行域未启用 web_page。" };
                const now = Date.now(); this.lastEventAt = Math.max(this.lastEventAt, now); this.activeTools.set(call.id, { name: call.name, startedAt: now, innerSeq: this.codemodeInnerSeq }); this.livePhase = "tool";
              },
              afterTool: async call => {
                const now = Date.now();
                const active = this.activeTools.get(call.id);
                this.lastEventAt = Math.max(this.lastEventAt, now);
                this.activeTools.delete(call.id);
                this.livePhase = this.activeTools.size > 0 ? "tool" : "idle";
                if (call.name !== "codemode" || !active || this.codemodeInnerSeq === active.innerSeq) {
                  await this.recordLiveTool(call.name, now).catch(() => {});
                }
              },
            }),
          ],
          tools: [
            agentSendTool(async (args, seed) => this.sendAgentMessage(args, seed)), createWebPageTool(),
            defineTool({ name: "readIM", description: SUBAGENT_READ_IM_DESCRIPTION, parameters: SUBAGENT_READ_IM_PARAMETERS, replay: "safe", execute: async opts => {
              if (opts.action === "history") {
                if (opts.messageId !== undefined) return { isError: true, output: [{ type: "text", text: "invalid_request：action='history' 不接受 messageId。" }] };
                return { output: [{ type: "text", text: await parent().subagentContext(meta.id, { ...(opts.query !== undefined ? { query: opts.query } : {}), ...(opts.limit !== undefined ? { limit: opts.limit } : {}), ...(opts.before !== undefined ? { before: opts.before } : {}) }) }] };
              }
              if (!opts.messageId) return { isError: true, output: [{ type: "text", text: "invalid_request：action='message' 必须提供 messageId。" }] };
              if (opts.query !== undefined || opts.limit !== undefined || opts.before !== undefined) return { isError: true, output: [{ type: "text", text: "invalid_request：action='message' 不接受 query、limit 或 before。" }] };
              return { output: [{ type: "text", text: await parent().subagentContext(meta.id, { message_id: opts.messageId }) }] };
            } }),
            defineTool({ name: "mind_recall", description: "在 MindDO 统一大脑中只读检索有效记忆（支持按 domain 或 subject 归属主体过滤，外部会话仅返回公开及对本人可见条目）。", parameters: Type.Object({ query: Type.Optional(Type.String({ maxLength: 500 })), domain: Type.Optional(Type.Union([Type.Literal("self"), Type.Literal("owner"), Type.Literal("person"), Type.Literal("world"), Type.Literal("project")])), subject: Type.Optional(Type.String({ maxLength: 60 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) }, { additionalProperties: false }), replay: "safe", execute: async args => { const r = await parent().subagentMemory(meta.id, args); return { ...(r.error ? { isError: true } : {}), output: [{ type: "text", text: r.text }] }; } }),
          ].map(tool => ({ ...tool, callers: ["model"] as const })),
        }));
        if (meta.capabilities?.coding) registry.install(objectFileTools(
          async (_api, _c, sandboxId) => { if (sandboxId !== undefined) throw new Error("permission_denied"); if (!(await parent().validateSubagentAccess(meta.id))?.capabilities.coding) throw new Error("permission_denied"); return files(); },
          undefined,
          {
            allowWrite: () => !meta.capabilities?.readOnly,
            ...(isOwnerTrustedSubagent(meta) ? {
              createTransferLink: async input => {
                if (input.sandboxId !== undefined || input.workspace !== undefined) throw new Error("permission_denied");
                const access = await parent().validateSubagentAccess(meta.id);
                if (!access?.capabilities.coding) throw new Error("permission_denied");
                if (input.direction === "upload" && access.capabilities.readOnly) throw new Error("readonly_workspace");
                const targetSandboxName = access.sandboxName ?? access.sandbox?.name ?? subagentName(meta.parent, meta.id);
                const sandboxScope = this.env.SANDBOX.idFromName(targetSandboxName).toString();
                return issueR2TransferLink({
                  bucket: this.env.ASSETS,
                  origin: this.env.PUBLIC_ORIGIN,
                  issueToken: req => this.env.REGISTRY.getByName("main").r2TransferIssue(req),
                }, {
                  direction: input.direction,
                  sandboxScope,
                  ...(input.path !== undefined ? { path: input.path } : {}),
                  ...(input.filename !== undefined ? { filename: input.filename } : {}),
                  ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
                  ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
                  ...(input.oneTime !== undefined ? { oneTime: input.oneTime } : {}),
                });
              },
            } : {}),
          },
        ));
        delegated = installDelegatedCapabilities(
          registry,
          createSubagentCapabilityHost(parent),
          meta.id,
          meta.capabilities ?? {},
          {
            ...(rankEligible ? { inlineBudget: CODEMODE_RANK_INLINE_BUDGET, getWeights: () => frozenWeights } : {}),
            onToolExecuted: async (toolName, now) => {
              await this.recordLiveTool(toolName, now, true).catch(() => {});
              if (rankEligible) await this.recordCodemodeUsage(toolName, now);
            },
          },
        );
      },
      executionEnv: async target => { const a = await parent().validateSubagentAccess(meta.id); if (a?.capabilities.coding) return workspaceExecutionEnv({ id: "cloudflare:" + this.env.SANDBOX.idFromName(a.sandboxName ?? a.sandbox?.name ?? subagentName(meta.parent, meta.id)), cwd: target.cwd ?? a.capabilities.mountPath ?? WORKSPACE_ROOT, readOnly: Boolean(a.capabilities.readOnly), files: async () => files() }); },
    });
    if (usesDynamicCatalog(shared.selection.provider) && !usesDynamicCatalog(meta.model.provider)) await this.refreshCatalogs(shared.selection.provider).catch(() => {});
    void shared.harness.closed.then(() => { this.runtime = undefined; void delegated.close(); });
    return runtimeRef = shared;
  }
}
