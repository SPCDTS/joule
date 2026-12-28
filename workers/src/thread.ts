import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { InboxDoc, LiveDoc, type Conversation, type Harness, type Submission } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { DurableObject } from "cloudflare:workers";
import { CODEMODE_RANK_SCHEMA, migrateCodemodeRankSchema, parseCodemodeWeightsJson, settleCodemodeRank, type CodemodeWeights } from "./codemode-rank";
import { assertNoCredentials, type AgentMessage } from "./communication/service";
import { MESSAGE_SCHEMA, recall, recordMessage, withReplyContext, type RecallOptions } from "./context";
import { ThreadDeliveryHost, type DeliverySource } from "./delivery";
import type { Env } from "./env";
import { ownerQqId } from "./identity";
import { DEFAULT_TOOL_POLICY, isCapabilityEnabled, type ToolPolicyConfig } from "./auth/tool-policy";
import type { EventRunStatus } from "./events/model";
import { runConsolidate } from "./maintenance/consolidate";
import { runMaintenanceJob, type MaintenanceJob, type MaintenanceReport } from "./maintenance";
import { McpAdmin } from "./mcp/index";
import { MCP_POLICY_SCHEMA } from "./mcp/policy";
import { MCP_CATALOG_SCHEMA } from "./mcp/schema";
import { MediaRepository, gcMediaTickets } from "./media/repository";
import { EXTRACT_ALARM_DELAY_MS, EXTRACT_SCHEMA, MemoryExtractor, directComplete, type ExtractComplete } from "./memory/extractor";
import { BYTE_COMPACT_THRESHOLD_BYTES, DEFAULT_SWITCH_COMPACT_TIMEOUT_MS, ModelAlarm, compactAndSwitchModel, compactWithTimeout, hydrateCatalogs, isModelCallable, modelChange, openModels, planByteCompaction, remoteCredentials, sameSelection, shouldSwitchCompact, type ProviderCatalogs } from "./models";
import { inboundKey, ownerIds, scopeOf, type InboundInput, type Target, type TurnKind } from "./policy";
import { captureModels, withTraceInput } from "./requests/capture";
import { notifyAdmin } from "./requests/live-hub";
import type { EventQuery } from "./requests/types";
import { parseScheduleInputKey } from "./schedule/model";
import type { ScheduleAccess } from "./schedule/tools";
import { effectiveSettings, threadOpsSettings, type ModelSelection, type Settings } from "./settings";
import { wakeBy as wakeAlarmBy } from "./shared/alarm";
import { classifyError, logDiag } from "./shared/diagnostics";
import { safeClip, redactInPlace } from "./shared/redact";
import { cleanOutgoing } from "./send-clean";
import { defaultSandboxLifecyclePolicy, resolvePrewarmIntent } from "./sandbox/lifecycle";
import { SkillCatalog } from "./skills";
import { RETENTION_MS, subagentName } from "./subagent/model";
import { ParentSubagents, SUBAGENT_SCHEMA } from "./subagent/parent";
import { AGENT_WAKE, RECOVERY_MS, RUNTIME_WAKE, canCoalesceSubagentRows, dropLegacyProjections, isInboundMail, isLifecycleSubagentReport, isWeb, isWebAdmin, parsePeerMeta, profileOf, subagentIdOfReport, targetOf, turnOrigin, type InboundRow, type SubagentBatchMeta, type TurnResult } from "./thread/model";
import { ThreadPolicy } from "./thread/policy";
import { applyToolProfile, MIND_SYSTEM_ACTIVE_AT_KEY, openThreadRuntime, readAnswerText, type Runtime } from "./thread/runtime";
import { ThreadSubagentRuntime } from "./thread/subagent";
import { injectTurnContexts, prepareTurnContexts, type PreparedTurnContext, type TurnContextDeps } from "./thread/turn-context";
import { modelHistory, queryChatView, queryEvents, queryMcpHealth } from "./thread/views";

const context = BACKGROUND_CONTEXT, SETTINGS_TTL_MS = 60_000, TOOL_POLICY_TTL_MS = 5_000, SUBAGENT_COALESCE_KEY = "subagent_coalesce_until", SUBAGENT_COALESCE_MS = 2_500;
const ACTIVE_WORKSPACE_KEY = "active_workspace", PREWARM_TARGETS_KEY = "active_prewarm_targets";
const readCoalesceUntil = (storage: Partial<DurableObjectStorage>) =>
  typeof storage.get === "function" ? storage.get<number>(SUBAGENT_COALESCE_KEY) : Promise.resolve(undefined);
const clearCoalesce = async (storage: Partial<DurableObjectStorage>) => {
  if (typeof storage.delete === "function") await storage.delete(SUBAGENT_COALESCE_KEY);
};
async function loadSubagentBatchMetas(
  db: Pick<DurableObjectSqliteDatabase, "all">,
  rows: readonly InboundRow[],
): Promise<Map<string, SubagentBatchMeta>> {
  const map = new Map<string, SubagentBatchMeta>();
  const bySubId = new Map<string, string[]>();
  for (const r of rows) {
    if (r.kind !== "subagent" || isLifecycleSubagentReport(r.message_id)) continue;
    const subId = subagentIdOfReport(r.message_id);
    if (!subId) continue;
    const list = bySubId.get(subId);
    if (list) list.push(r.message_id);
    else bySubId.set(subId, [r.message_id]);
  }
  const subIds = [...bySubId.keys()];
  if (!subIds.length) return map;
  const records = await db.all<{ id: string; origin_json: string; identity_json: string }>(
    `SELECT id, origin_json, identity_json FROM subagents WHERE id IN (${subIds.map(() => "?").join(",")})`,
    ...subIds,
  );
  for (const rec of records) {
    try {
      const origin = JSON.parse(rec.origin_json) as { sourceInputId?: unknown; domain?: unknown; inboundMail?: unknown; capabilities?: { coding?: unknown } };
      const identity = JSON.parse(rec.identity_json) as { as?: { owner?: unknown } };
      const sourceInputId = typeof origin.sourceInputId === "string" ? origin.sourceInputId : "";
      const owner = identity?.as?.owner === true;
      const domain = typeof origin.domain === "string" ? origin.domain : owner ? "owner" : "external";
      const meta: SubagentBatchMeta = { sourceInputId, domain, inboundMail: Boolean(origin.inboundMail), coding: Boolean(origin.capabilities?.coding) };
      for (const msgId of bySubId.get(rec.id) ?? []) map.set(msgId, meta);
    } catch {}
  }
  return map;
}
type Admission = { completion: Promise<TurnResult> };

export class ThreadDO extends DurableObject<Env> {
  private readonly modelAlarm = new ModelAlarm(this.ctx); private readonly database = new DurableObjectSqliteDatabase(this.ctx.storage);
  private initialized?: Promise<void>; private modelsCache?: MutableModels; private catalogs: ProviderCatalogs = {};
  private settingsCache?: { at: number; load: Promise<Settings> };
  private toolPolicyCache?: { at: number; load: Promise<ToolPolicyConfig> };
  private codemodeWeightsCache: CodemodeWeights = {};
  private codemodeWeightsLoaded = false;
  private codemodeWeightsEpoch = 0;
  private codemodeWeightsLoad?: Promise<CodemodeWeights>;
  private currentSearchAllowed = true;
  private runtime?: Promise<Runtime>; private admissions: Promise<void> = Promise.resolve();
  private readonly waiters = new Map<string, (admission: Admission | undefined) => void>(); private readonly settling = new Map<string, Admission>(); private readonly alarmCommands: (() => Promise<void>)[] = [];
  private readonly peerWaiters = new Map<string, Set<() => void>>();
  private readonly activePrewarms = new Map<string, Promise<unknown>>();
  private runtimeStarted = false; private extracting?: Promise<void>; private idleWait?: Promise<void>; private switchCompacting?: Promise<void>; private byteCompactBlockedBytes?: number; private hadCompaction = false;
  private subagentCoalesceMs = SUBAGENT_COALESCE_MS;
  private switchCompactTimeoutMs = DEFAULT_SWITCH_COMPACT_TIMEOUT_MS;
  private readonly skills = new SkillCatalog(() => this.env.REGISTRY.getByName("main"));
  private readonly subagents = new ParentSubagents({
    db: this.database, env: this.env, ctx: this.ctx, thread: () => this.namespace(), wake: i => this.queueInput(i), wakeBy: at => this.wakeBy(at), audit: (k, d) => this.audit(k, d),
    codemodeWeights: async () => (await this.namespace()) === "owner" ? this.loadCodemodeWeights() : {},
    communicate: (to, text, seed, id, childModel, childSteer) => this.subagentHost.sendAgentMessage({ to, text, ...(childModel ? { childModel } : {}), ...(childSteer ? { childSteer: true as const } : {}) }, seed, undefined, id),
    cancelWorkspace: (id, confirmTimeoutMs) => this.subagentHost.cancelSubagentOperations(id, confirmTimeoutMs),
    cleanupWorkspaceOnFailedSpawn: (id, caps, init) => this.subagentHost.cleanupWorkspaceOnFailedSpawn(id, caps, init),
    diffWorkspace: id => this.subagentHost.diffSubagentWorkspace(id),
    mergeWorkspace: (id, opts) => this.subagentHost.mergeSubagentWorkspace(id, opts),
    mergeWorkspaces: (ids, opts) => this.subagentHost.mergeSubagentWorkspaces(ids, opts),
    reclaimWorkspace: (id, opts) => this.subagentHost.reclaimSubagentWorkspace(id, opts),
  });
  private readonly deliveryHost = new ThreadDeliveryHost({ env: this.env, ctx: this.ctx, database: this.database, initialize: () => this.initialize(), namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(), resolvePrincipal: (i, o) => this.policy.resolvePrincipal(i, o) });
  private readonly policy: ThreadPolicy = new ThreadPolicy({ env: this.env, database: this.database, namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(), loadToolPolicy: f => this.loadToolPolicy(f), subagentAccess: (id, c, l) => this.subagentHost.subagentAccess(id, c, l), subagentReportSource: i => this.subagentHost.subagentReportSource(i) });
  private readonly subagentHost = new ThreadSubagentRuntime({
    env: this.env, ctx: this.ctx, database: this.database, subagents: this.subagents, skills: this.skills, initialize: () => this.initialize(), namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(), loadToolPolicy: f => this.loadToolPolicy(f),
    serial: w => this.serial(w), armPump: () => this.armPump(), openMcp: async () => (await this.open()).mcp, audit: (k, d) => this.audit(k, d),
    resolvePrincipal: (i, o) => this.policy.resolvePrincipal(i, o), codingPrincipalForInput: i => this.policy.codingPrincipalForInput(i), mcpAuthority: i => this.policy.mcpAuthority(i),
    codemodeWeights: async () => (await this.namespace()) === "owner" ? this.loadCodemodeWeights() : {},
  });
  private readonly mcpAdmin = new McpAdmin({ env: this.env, initialize: () => this.initialize(), open: async () => (await this.open()).mcp, publish: async () => {}, audit: (k, d) => this.audit(k, d) });
  private turnContextDeps(): TurnContextDeps { return { env: this.env, ctx: this.ctx, database: this.database, namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(), resolvePrincipal: (i, o) => this.policy.resolvePrincipal(i, o), loadSettings: () => this.loadSettings(), loadToolPolicy: f => this.loadToolPolicy(f), onSearchAllowed: allowed => { this.currentSearchAllowed = allowed; } }; }
  private initialize(): Promise<void> {
    return this.initialized ??= this.database.transaction(async tx => {
      await tx.exec(`
        CREATE TABLE IF NOT EXISTS inbound (message_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, text TEXT NOT NULL, received_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('queued', 'done', 'failed')));
        CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, message_id TEXT NOT NULL, text TEXT NOT NULL, sent_at INTEGER NOT NULL);
        ${MESSAGE_SCHEMA} ${EXTRACT_SCHEMA} ${MCP_CATALOG_SCHEMA} ${MCP_POLICY_SCHEMA} ${SUBAGENT_SCHEMA} ${CODEMODE_RANK_SCHEMA}
        CREATE TABLE IF NOT EXISTS session_state (id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL); INSERT OR IGNORE INTO session_state VALUES (1,0);
        CREATE TABLE IF NOT EXISTS session_resets (request_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, label TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS outgoing_intents(id TEXT PRIMARY KEY,input_id TEXT NOT NULL,target_json TEXT NOT NULL,text TEXT NOT NULL,assets_json TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS web_outputs (id TEXT PRIMARY KEY, input_id TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);`);
      await migrateCodemodeRankSchema(tx);
      const cols = (t: string) => tx.all<{ name: string }>(`PRAGMA table_info(${t})`).then(r => new Set(r.map(c => c.name))), inCols = await cols("inbound");
      for (const [name, def] of Object.entries({
        chat_kind: "TEXT NOT NULL DEFAULT 'private'", chat_id: "TEXT NOT NULL DEFAULT ''", nickname: "TEXT NOT NULL DEFAULT ''", self_id: "TEXT NOT NULL DEFAULT ''",
        scope_name: "TEXT NOT NULL DEFAULT ''", platform_message_id: "TEXT NOT NULL DEFAULT ''", when_busy: "TEXT", turn_id: "TEXT",
        session_generation: "INTEGER NOT NULL DEFAULT 0", kind: "TEXT NOT NULL DEFAULT 'message'", reply_channel: "TEXT NOT NULL DEFAULT 'qq'", admitted_at: "INTEGER",
        agent_from: "TEXT", agent_hash: "TEXT", agent_files: "TEXT", agent_authority: "TEXT", mission_id: "TEXT", turn_context: "TEXT", workspace_epoch: "TEXT", revoked: "INTEGER NOT NULL DEFAULT 0",
        mail_meta: "TEXT",
        peer_meta: "TEXT",
        coalesced_into: "TEXT",
      })) if (!inCols.has(name)) await tx.exec(`ALTER TABLE inbound ADD COLUMN ${name} ${def}`);
      if (inCols.has("persona_text")) await tx.exec("ALTER TABLE inbound DROP COLUMN persona_text");
      const subCols = await cols("subagents"), outCols = await cols("outbox"), subWsCols = await cols("subagent_workspaces");
      for (const [n, d] of [["summary", "TEXT"], ["mission_id", "TEXT"], ["revoked", "INTEGER NOT NULL DEFAULT 0"], ["last_watch_at", "INTEGER"], ["last_progress_at", "INTEGER"], ["watch_alert_at", "INTEGER"], ["watch_seq", "INTEGER NOT NULL DEFAULT 0"], ["cancel_detail_json", "TEXT"]] as const) if (!subCols.has(n)) await tx.exec(`ALTER TABLE subagents ADD COLUMN ${n} ${d}`);
      if (subWsCols.size > 0 && !subWsCols.has("parent_branch")) await tx.exec("ALTER TABLE subagent_workspaces ADD COLUMN parent_branch TEXT");
      if (subWsCols.size > 0 && !subWsCols.has("recovery_json")) await tx.exec("ALTER TABLE subagent_workspaces ADD COLUMN recovery_json TEXT");
      if (subWsCols.size > 0 && !subWsCols.has("merge_target_branch")) await tx.exec("ALTER TABLE subagent_workspaces ADD COLUMN merge_target_branch TEXT");
      if (subWsCols.size > 0 && !subWsCols.has("reclaim_phase")) await tx.exec("ALTER TABLE subagent_workspaces ADD COLUMN reclaim_phase TEXT DEFAULT 'none'");
      for (const [n, d] of [["turn_id", "TEXT"], ["delivery_id", "TEXT"], ["input_id", "TEXT"]] as const) if (!outCols.has(n)) await tx.exec(`ALTER TABLE outbox ADD COLUMN ${n} ${d}`);
      if (!(await cols("web_outputs")).has("assets_json")) await tx.exec("ALTER TABLE web_outputs ADD COLUMN assets_json TEXT NOT NULL DEFAULT '[]'");
      if (!(await cols("session_resets")).has("message_id_floor")) await tx.exec("ALTER TABLE session_resets ADD COLUMN message_id_floor INTEGER");
      await tx.exec(`CREATE UNIQUE INDEX IF NOT EXISTS outbox_delivery ON outbox(delivery_id); CREATE INDEX IF NOT EXISTS outgoing_intents_input ON outgoing_intents(input_id); CREATE INDEX IF NOT EXISTS inbound_turn ON inbound(turn_id); CREATE INDEX IF NOT EXISTS outbox_turn ON outbox(turn_id); CREATE INDEX IF NOT EXISTS inbound_platform ON inbound(platform_message_id,user_id,chat_kind,chat_id); CREATE INDEX IF NOT EXISTS outbox_message ON outbox(message_id); CREATE INDEX IF NOT EXISTS events_kind_at ON events(kind, at DESC); CREATE INDEX IF NOT EXISTS inbound_status_channel ON inbound(status, reply_channel); CREATE INDEX IF NOT EXISTS inbound_web_recent ON inbound(received_at DESC, message_id DESC) WHERE reply_channel='web' AND kind='message'; CREATE INDEX IF NOT EXISTS web_outputs_at ON web_outputs(at DESC, id DESC); CREATE INDEX IF NOT EXISTS inbound_empty_chat_id ON inbound(message_id) WHERE chat_id=''; CREATE INDEX IF NOT EXISTS inbound_empty_platform_id ON inbound(message_id) WHERE platform_message_id=''; CREATE INDEX IF NOT EXISTS subagents_unrevoked ON subagents(id) WHERE revoked=0;`);
      await dropLegacyProjections(tx);
      await tx.run("UPDATE subagents SET revoked=1 WHERE revoked=0 AND COALESCE(json_extract(origin_json,'$.sourceInputId'),'')=''");
      await tx.run("UPDATE inbound SET chat_id=user_id WHERE chat_id=''"); await tx.run("UPDATE inbound SET platform_message_id=message_id WHERE platform_message_id=''");
    }).catch(err => {
      this.initialized = undefined;
      throw err;
    });
  }
  async invalidateMindSystemPrompt(): Promise<void> {
    await this.ctx.storage.delete(MIND_SYSTEM_ACTIVE_AT_KEY);
  }
  async chatView(thread: string, delta?: { after: number; pending: string[]; revision?: number }, limit?: number) { await this.initialize(); await this.bindNamespace(thread); return queryChatView(this.database, await this.sessionGeneration(), delta, { switchCompacting: Boolean(this.switchCompacting), ...(limit !== undefined ? { limit } : {}) }); }
  async stats() {
    await this.initialize();
    const inbound = { queued: 0, done: 0, failed: 0 }, summaries = { day: 0, week: 0 };
    for (const r of await this.database.all<{ status: "queued" | "done" | "failed"; n: number }>("SELECT status,COUNT(*) AS n FROM inbound GROUP BY status")) inbound[r.status] = r.n;
    for (const r of await this.database.all<{ kind: "day" | "week"; n: number }>("SELECT kind,COUNT(*) AS n FROM summaries GROUP BY kind")) summaries[r.kind] = r.n;
    const out = await this.database.get<{ n: number; last: number | null }>("SELECT COUNT(*) AS n,MAX(sent_at) AS last FROM outbox"), maint = await this.ctx.storage.get<number>(["maint:aging_last_run", "maint:consolidate_last_run"]);
    const scalar = (q: string) => this.database.get<{ n: number }>(q).then(r => r?.n ?? 0);
    const mind = await this.env.MIND.getByName("main").overview().catch(() => undefined);
    return {
      inbound, outbox: out?.n ?? 0, ...(out?.last ? { lastSentAt: out.last } : {}), subagents: { running: await scalar("SELECT COUNT(*) AS n FROM subagents WHERE status='running'") },
      memory: { active: mind?.counts.memories ?? 0, profileBytes: mind ? new TextEncoder().encode(mind.owner.summary).byteLength : 0, extractQueue: await scalar("SELECT COUNT(*) AS n FROM extract_queue") },
      syncedAt: Date.now(), maintenance: { agingLastRun: maint.get("maint:aging_last_run") ?? null, consolidateLastRun: maint.get("maint:consolidate_last_run") ?? null, summaries },
    };
  }
  async events(q: EventQuery) { await this.initialize(); return queryEvents(this.database, q); }
  async mcpToolCounts(): Promise<Record<string, number>> { await this.initialize(); return Object.fromEntries((await this.database.all<{ server_id: string; n: number }>("SELECT server_id,COUNT(*) AS n FROM mcp_catalog GROUP BY server_id")).map(r => [r.server_id, r.n])); }
  async mcpHealth(windowMs = 86_400_000) { await this.initialize(); return queryMcpHealth(this.database, windowMs); }
  private async hasActiveCompactionTask(): Promise<boolean> {
    const hasTasks = await this.database.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_tasks'");
    return !!hasTasks && !!await this.database.get("SELECT 1 FROM pi_tasks WHERE kind='pi.compaction' AND status!='terminal' LIMIT 1");
  }
  async sessionHistory(thread: string, cursor?: string) {
    await this.initialize(); await this.bindNamespace(thread);
    return { ...await modelHistory(this.database, cursor), busy: !!await this.database.get("SELECT 1 FROM inbound WHERE status='queued' AND revoked=0 LIMIT 1"), compacting: await this.hasActiveCompactionTask() };
  }
  async hasActiveSandboxRef(sandboxId: string) {
    await this.initialize();
    return this.subagents.hasActiveWorkspaceReference({ sandboxId });
  }
  async subagentList() { await this.initialize(); return (await this.subagents.list()).map(i => ({ ...i, lastActiveAt: Math.max(i.createdAt, i.lastReportAt ?? 0, i.endedAt ?? 0) })); }
  async markSandboxReclaimed(sandboxId: string) { await this.initialize(); await this.subagents.markSandboxReclaimed(sandboxId); }
  async subagentHistory(id: string, cursor?: string) {
    await this.initialize();
    const child = await this.database.get<{ ended_at: number | null }>("SELECT ended_at FROM subagents WHERE id=?", id);
    if (!child || (child.ended_at !== null && Date.now() >= child.ended_at + RETENTION_MS)) return;
    return this.env.SUBAGENT.getByName(subagentName(await this.namespace(), id)).subagentConversation(cursor);
  }
  async ingest(input: InboundInput): Promise<{ repliedToSelf: boolean }> {
    await this.initialize(); if (input.kind === "subagent") return { repliedToSelf: false };
    const ns = this.deliveryHost.targetThread(input.target); if (input.kind === "event" && ns !== "owner") throw new Error("event input must bind the owner thread");
    await this.bindNamespace(ns);
    if ((input.kind ?? "message") === "message") {
      await this.database.transaction(tx => recordMessage(tx, input));
      notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
    }
    return { repliedToSelf: input.replyToId !== null && !!(await this.database.get("SELECT 1 FROM messages WHERE scope=? AND message_id=? AND is_self=1", scopeOf(input.target), input.replyToId)) };
  }
  private open() { return this.runtime ??= this.openRuntime().catch(error => { this.runtime = undefined; throw error; }); }
  private async currentInput(harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], callContext: typeof context): Promise<InboundRow | undefined> {
    const live = await read.snapshot(LiveDoc, conversationId, callContext);
    if (live?.run) {
      const keys: string[] = [];
      for (const id of live.run.inputs) { const r = await (await harness.submission(id, callContext))?.status(callContext); if (r?.requestId) keys.push(r.requestId); }
      const turnId = `turn:${live.run.inputs[0]}`;
      await this.database.transaction(async tx => { for (const k of keys) await tx.run("UPDATE inbound SET turn_id=? WHERE message_id=? OR coalesced_into=?", turnId, k, k); });
    }
    const inputId = live?.run?.inputs.at(-1), sub = await (inputId ? await harness.submission(inputId, callContext) : undefined)?.status(callContext);
    return sub?.requestId ? this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", sub.requestId) : undefined;
  }
  private async currentRunInputId(harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], callContext: typeof context) {
    const firstId = (await read.snapshot(LiveDoc, conversationId, callContext))?.run?.inputs[0];
    return (await (firstId ? await harness.submission(firstId, callContext) : undefined)?.status(callContext))?.requestId;
  }
  private models(): MutableModels { return this.modelsCache ??= openModels(this.env, remoteCredentials(() => this.env.REGISTRY.getByName("main")), this.modelAlarm.fetch, () => this.catalogs); }
  private async loadCodemodeWeights(): Promise<CodemodeWeights> {
    if (this.codemodeWeightsLoaded) return this.codemodeWeightsCache;
    if (this.codemodeWeightsLoad) return this.codemodeWeightsLoad;
    const epoch = this.codemodeWeightsEpoch;
    const load = (async () => {
      await this.initialize();
      const row = await this.database.get<{ weights_json: string }>("SELECT weights_json FROM codemode_rank_snapshot WHERE id = 1");
      if (this.codemodeWeightsEpoch === epoch && !this.codemodeWeightsLoaded) {
        this.codemodeWeightsCache = parseCodemodeWeightsJson(row?.weights_json);
        this.codemodeWeightsLoaded = true;
      }
      return this.codemodeWeightsCache;
    })().finally(() => {
      if (this.codemodeWeightsLoad === load) this.codemodeWeightsLoad = undefined;
    });
    this.codemodeWeightsLoad = load;
    return load;
  }
  private async openRuntime(): Promise<Runtime> {
    await this.initialize();
    if ((await this.namespace()) === "owner") await this.loadCodemodeWeights();
    return openThreadRuntime({
      env: this.env, ctx: this.ctx, database: this.database, skills: this.skills, subagents: this.subagents, namespace: () => this.namespace(), models: () => this.models(), modelFetch: this.modelAlarm.fetch, loadSettings: f => this.loadSettings(f), loadToolPolicy: f => this.loadToolPolicy(f), searchAllowed: () => this.currentSearchAllowed,
      codemodeWeights: () => this.loadCodemodeWeights(),
      currentInput: (h, r, id, c) => this.currentInput(h, r, id, c), currentRunInputId: (h, r, id, c) => this.currentRunInputId(h, r, id, c),
      prepareTurnContexts: (h, r, id, c, msgs) => prepareTurnContexts(this.turnContextDeps(), h, r, id, c, msgs), injectTurnContexts: (id, msgs) => injectTurnContexts(this.database, id, msgs, this.env),
      schedulePrewarm: t => this.schedulePrewarm(t),
      onWorkspaceUsed: name => this.recordWorkspaceUsed(name),
      onSandboxDeleted: name => this.handleSandboxDeleted(name),
      sessionGeneration: () => this.sessionGeneration(),
      codingPrincipal: i => this.policy.codingPrincipalForInput(i), policyPrincipal: i => this.policy.resolvePrincipal(i),
      subagentCaller: (i, sel) => this.subagentHost.subagentCaller(i, sel), scheduleAccess: i => this.scheduleAccess(i), mcpAuthority: i => this.policy.mcpAuthority(i),
      deliver: (i, t, o, opts) => this.deliveryHost.deliver(i, t, o, opts),
      hasPendingSubagentWork: async current => Boolean(
        await this.database.get("SELECT 1 FROM subagents WHERE status='running' AND revoked=0 LIMIT 1")
        || await this.database.get(
          "SELECT 1 FROM inbound WHERE kind='subagent' AND status='queued' AND revoked=0 AND message_id!=? AND COALESCE(coalesced_into,'')!=? AND (?='' OR COALESCE(turn_id,'')!=?) LIMIT 1",
          current.message_id, current.message_id, current.turn_id ?? "", current.turn_id ?? "",
        )
      ),
      imPendingWork: async (current, target) => {
        const chatId = target.kind === "group" ? target.groupId : target.userId;
        const [subRow, inboundRow] = await Promise.all([
          this.database.get<{ n: number }>(
            `SELECT COUNT(*) AS n
             FROM subagents
             WHERE status='running'
               AND revoked=0
               AND COALESCE(json_extract(origin_json,'$.replyChannel'),'qq')='qq'
               AND json_extract(origin_json,'$.target.kind')=?
               AND CASE
                 WHEN json_extract(origin_json,'$.target.kind')='group' THEN json_extract(origin_json,'$.target.groupId')
                 ELSE json_extract(origin_json,'$.target.userId')
               END = ?`,
            target.kind, chatId,
          ),
          this.database.get<{ subagent_reports: number | null; queued_messages: number | null }>(
            `SELECT
               SUM(CASE WHEN kind='subagent' THEN 1 ELSE 0 END) AS subagent_reports,
               SUM(CASE WHEN kind='message' AND turn_id IS NULL THEN 1 ELSE 0 END) AS queued_messages
             FROM inbound
             WHERE status='queued'
               AND revoked=0
               AND reply_channel='qq'
               AND chat_kind=?
               AND chat_id=?
               AND message_id!=?
               AND COALESCE(coalesced_into,'')!=?
               AND (?='' OR COALESCE(turn_id,'')!=?)`,
            target.kind, chatId, current.message_id, current.message_id, current.turn_id ?? "", current.turn_id ?? "",
          ),
        ]);
        return {
          runningSubagents: subRow?.n ?? 0,
          queuedSubagentReports: inboundRow?.subagent_reports ?? 0,
          queuedMessages: inboundRow?.queued_messages ?? 0,
        };
      },
      syncSelfModel: async () => { await this.loadSettings(true); },
      complete: (p, s) => this.complete(p, s),
      onCompactionStart: () => { this.hadCompaction = true; void this.namespace().then(ns => { if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" }); }).catch(() => {}); },
      audit: (k, d) => this.audit(k, d), runtimeWake: w => this.runtimeWake(w), closed: () => { this.runtime = undefined; this.runtimeStarted = false; },
    });
  }
  validateDeliverySource(source: DeliverySource, target: Target) { return this.deliveryHost.validateDeliverySource(source, target); }
  async markRecalled(scope: string, messageId: string) {
    await this.deliveryHost.markRecalled(scope, messageId);
    const ns = await this.namespace();
    if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
  }
  private audit(kind: string, detail: object, db: Pick<DurableObjectSqliteDatabase, "run"> = this.database) { return db.run("INSERT INTO events(at,kind,detail) VALUES (?,?,?)", Date.now(), kind, JSON.stringify(detail)); }
  async subagentAudit(kind: string, detail: object) { await this.initialize(); return this.audit(kind, detail); }

  private async admit({ harness, root, mcp }: Runtime, row: InboundRow, contentOverride?: string): Promise<Submission> {
    const ns = await this.namespace();
    await Promise.all([
      mcp.syncConfig(await this.env.REGISTRY.getByName("main").mcpConfig(ns)),
      this.loadToolPolicy(true),
    ]);
    let whenBusy = row.when_busy;
    if (!whenBusy) {
      const inbox = await harness.snapshot(InboxDoc, root.id, context), active = await this.currentInput(harness, harness, root.id, context);
      const canSteerCandidate = !isWeb(row) && !isInboundMail(row) && row.kind === "message" && active?.kind === "message" && !isWeb(active) && !isInboundMail(active) && active.user_id === row.user_id && active.chat_kind === row.chat_kind && active.chat_id === row.chat_id && !inbox?.items.some(i => i.mode === "write");
      if (canSteerCandidate) {
        const hasAnyQueuedFollowUp = Boolean(inbox?.items.some(i => i.mode === "followUp"));
        const hasSameChatFollowUp = hasAnyQueuedFollowUp && Boolean(await this.database.get(
          "SELECT 1 FROM inbound WHERE status='queued' AND revoked=0 AND when_busy='followUp' AND message_id!=? AND (?='' OR COALESCE(turn_id,'')!=?) AND kind='message' AND reply_channel='qq' AND mail_meta IS NULL AND user_id=? AND chat_kind=? AND chat_id=? LIMIT 1",
          active.message_id, active.turn_id ?? "", active.turn_id ?? "", row.user_id, row.chat_kind, row.chat_id,
        ));
        whenBusy = hasSameChatFollowUp ? "followUp" : "steer";
      } else {
        whenBusy = "followUp";
      }
      await this.database.run("UPDATE inbound SET when_busy=? WHERE message_id=?", whenBusy, row.message_id);
    }
    const content = contentOverride ?? (row.kind === "message" && !isWeb(row) && !isInboundMail(row) ? await withReplyContext(this.database, scopeOf(targetOf(row)), row.platform_message_id, row.text) : row.text);
    const submitted = await withTraceInput(row.message_id, () => root.submit({ type: "input", content, requestId: row.message_id, whenBusy }, context));
    await this.database.run("UPDATE inbound SET admitted_at=COALESCE(admitted_at,?) WHERE message_id=?", Date.now(), row.message_id);
    return submitted;
  }
  private async hasRunningSiblingReport(db: Pick<DurableObjectSqliteDatabase, "get">, reportMessageId: string): Promise<boolean> {
    const subId = subagentIdOfReport(reportMessageId);
    if (!subId) return false;
    return Boolean(await db.get(
      `SELECT 1 FROM subagents s
       WHERE s.status='running' AND s.revoked=0 AND s.id!=?
         AND COALESCE(json_extract(s.origin_json,'$.sourceInputId'),'')!=''
         AND json_extract(s.origin_json,'$.sourceInputId')=(SELECT json_extract(origin_json,'$.sourceInputId') FROM subagents WHERE id=?)
       LIMIT 1`,
      subId, subId,
    ));
  }
  private async recoverQueuedRows(runtime: Runtime): Promise<void> {
    const recoveredRows = await this.database.all<InboundRow>("SELECT * FROM inbound WHERE status='queued' AND revoked=0 AND when_busy IS NOT NULL ORDER BY rowid");
    const recoveredSubs = new Map<string, Submission>();
    for (const row of recoveredRows) {
      if (row.coalesced_into) continue;
      const followers = recoveredRows.filter(f => f.coalesced_into === row.message_id);
      const sub = await this.admit(runtime, row, followers.length ? [row.text, ...followers.map(f => f.text)].join("\n\n") : undefined);
      recoveredSubs.set(row.message_id, sub);
      this.track(row.message_id, sub);
    }
    for (const row of recoveredRows) {
      if (!row.coalesced_into) continue;
      const primarySub = recoveredSubs.get(row.coalesced_into);
      if (primarySub) { this.track(row.message_id, primarySub); continue; }
      const primary = await this.database.get<Pick<InboundRow, "status">>("SELECT status FROM inbound WHERE message_id=?", row.coalesced_into);
      if (primary && primary.status !== "queued") {
        await this.database.run("UPDATE inbound SET when_busy=NULL, coalesced_into=NULL WHERE message_id=? AND status='queued'", row.message_id);
      } else {
        this.track(row.message_id, await this.admit(runtime, row));
      }
    }
  }
  private async admitSubagentBatch(runtime: Runtime, batch: readonly InboundRow[]): Promise<void> {
    if (!batch.length) return;
    const primary = batch[0]!, followers = batch.slice(1);
    let sub: Submission | undefined;
    try {
      sub = await this.admit(runtime, primary, batch.map(r => r.text).join("\n\n"));
      const now = Date.now();
      if (followers.length) await this.database.transaction(async tx => {
        for (const follower of followers) {
          await tx.run("UPDATE inbound SET when_busy='followUp', coalesced_into=?, admitted_at=COALESCE(admitted_at,?) WHERE message_id=?", primary.message_id, now, follower.message_id);
        }
      });
    } catch (error) {
      const ns = await this.namespace();
      logDiag(this.env, this.ctx, { event: "thread_admit_failed", thread: ns, turnId: primary.turn_id ?? undefined, error, detail: { messageId: primary.message_id, kind: primary.kind, batchSize: batch.length } });
      await this.database.transaction(async tx => {
        for (const row of batch) await tx.run("UPDATE inbound SET status='failed' WHERE message_id=?", row.message_id);
      });
      if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
      for (const row of batch) {
        this.ctx.waitUntil(this.notifyPeerWaiters(row.message_id));
        this.track(row.message_id, undefined);
      }
      return;
    }
    for (const row of batch) this.track(row.message_id, sub);
    await this.audit("subagent_wake", { phase: "admit", size: batch.length });
  }
  private async syncModel(runtime: Runtime): Promise<"deferred" | undefined> {
    const selection = await this.loadSettings(true).then(s => s.model, () => runtime.selection);
    if (sameSelection(selection, runtime.selection)) return; if (this.switchCompacting) return "deferred";
    const [live, inbox] = await Promise.all([runtime.harness.snapshot(LiveDoc, runtime.root.id, context), runtime.harness.snapshot(InboxDoc, runtime.root.id, context)]);
    if (live?.run || live?.compactions?.length) return "deferred";
    const needsCompact = !(inbox?.items.length || (runtime.selection.provider === selection.provider && runtime.selection.id === selection.id)) && shouldSwitchCompact(await runtime.root.context(context));
    if (!needsCompact) { await runtime.root.configure(modelChange(selection), context); runtime.selection = selection; return; }
    const ns = await this.namespace().catch(() => "");
    const job = Promise.resolve().then(() => compactAndSwitchModel(runtime, () => this.models(), selection, {
      onPrimaryCompacted: async (taskId, from) => { await this.audit("session_compact", { taskId, status: "terminal", reason: "model_switch", model: `${from.provider}/${from.id}` }); },
      onPrimaryFailed: async (from, to, error) => { logDiag(this.env, this.ctx, { level: "warn", event: "model_switch_compact_failed", thread: ns || undefined, ...(error !== undefined ? { error } : {}), detail: { from: `${from.provider}/${from.id}`, to: `${to.provider}/${to.id}` } }); },
      onFallbackCompacted: async (taskId, to) => { await this.audit("session_compact", { taskId, status: "terminal", reason: "model_switch_fallback", model: `${to.provider}/${to.id}` }); },
      onFallbackFailed: async error => { logDiag(this.env, this.ctx, { level: "warn", event: "model_switch_fallback_compact_failed", thread: ns || undefined, error }); },
    }, { timeoutMs: this.switchCompactTimeoutMs })).catch(async error => { logDiag(this.env, this.ctx, { event: "model_switch_failed", thread: ns || undefined, error }); }).finally(async () => {
      this.switchCompacting = undefined;
      if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
      await this.requestPump().catch(() => {});
    });
    this.switchCompacting = job;
    if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
    this.ctx.waitUntil(job); return "deferred";
  }
  private async maybeByteCompact(runtime: Runtime): Promise<"deferred" | undefined> {
    if (this.switchCompacting) return "deferred";
    if (!await this.idle(runtime)) return;
    const plan = planByteCompaction(await runtime.root.context(context));
    if (plan.totalBytes < BYTE_COMPACT_THRESHOLD_BYTES) { this.byteCompactBlockedBytes = undefined; return; }
    if (!plan.shouldCompact || plan.keepRecentTokens === undefined) return;
    if (this.byteCompactBlockedBytes !== undefined && plan.totalBytes <= this.byteCompactBlockedBytes) return;
    const ns = await this.namespace().catch(() => "");
    const job = Promise.resolve().then(async () => {
      const res = await compactWithTimeout(runtime, { timeoutMs: this.switchCompactTimeoutMs, keepRecentTokens: plan.keepRecentTokens });
      if (res.status === "compacted") {
        this.byteCompactBlockedBytes = undefined;
        await this.audit("session_compact", { taskId: res.taskId, status: "terminal", reason: "byte_budget" });
      } else {
        this.byteCompactBlockedBytes = plan.totalBytes;
        if (res.status === "failed" || res.status === "timed_out") logDiag(this.env, this.ctx, { level: "warn", event: "byte_budget_compact_failed", thread: ns || undefined, detail: { taskId: res.taskId, status: res.status, totalBytes: plan.totalBytes } });
      }
    }).catch(error => {
      this.byteCompactBlockedBytes = plan.totalBytes;
      logDiag(this.env, this.ctx, { level: "warn", event: "byte_budget_compact_failed", thread: ns || undefined, error, detail: { totalBytes: plan.totalBytes } });
    }).finally(async () => {
      this.switchCompacting = undefined;
      if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
      await this.requestPump().catch(() => {});
    });
    this.switchCompacting = job;
    if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
    this.ctx.waitUntil(job); return "deferred";
  }
  private async idle({ harness, root }: Runtime): Promise<boolean> {
    if (this.switchCompacting) return false;
    const [live, inbox] = await Promise.all([harness.snapshot(LiveDoc, root.id, context), harness.snapshot(InboxDoc, root.id, context)]);
    return !live?.run && !live?.compactions?.length && !inbox?.items.length;
  }
  private track(key: string, submission: Submission | undefined): void {
    const waiter = this.waiters.get(key); this.waiters.delete(key); let admission = this.settling.get(key);
    if (!admission && submission) { admission = { completion: this.settle(key, submission).finally(() => { this.settling.delete(key); }) }; this.settling.set(key, admission); this.ctx.waitUntil(admission.completion.then(() => {}, () => {})); }
    waiter?.(admission);
  }
  private serial<T>(work: () => Promise<T>): Promise<T> { const run = this.admissions.then(work); this.admissions = run.then(() => {}, () => {}); return run; }
  private pump(): Promise<void> {
    return this.serial(async () => {
      for (const row of await this.database.all<{ message_id: string }>("UPDATE inbound SET status='failed' WHERE status='queued' AND when_busy IS NULL AND revoked=1 RETURNING message_id")) this.track(row.message_id, undefined);
      let runtime: Runtime;
      try { runtime = await this.open(); } catch (error) {
        const ns = await this.namespace(); logDiag(this.env, this.ctx, { event: "thread_runtime_open_failed", thread: ns, error });
        let updated = false;
        for (const row of await this.database.all<InboundRow>("SELECT * FROM inbound WHERE status='queued' AND revoked=0 ORDER BY rowid LIMIT 20")) {
          await this.database.run("UPDATE inbound SET status='failed' WHERE message_id=? AND status='queued'", row.message_id); this.track(row.message_id, undefined); updated = true;
          await this.env.REGISTRY.getByName("main").recordTurn({ scope: ns, origin: turnOrigin(row), outcome: error instanceof Error && /auth|unauthorized|credential/i.test(error.message) ? "auth_failed" : "failed" }).catch(err => logDiag(this.env, this.ctx, { event: "turn_outcome_report_failed", thread: ns, error: err }));
        }
        if (updated && ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
        return;
      }
      this.runtimeStarted = true;
      if (!runtime.recovered) { await this.recoverSessionReset(runtime.root); await this.recoverQueuedRows(runtime); runtime.recovered = true; }
      runtime.harness.resume();
      const deferred = new Set<string>(), github = (r: InboundRow) => r.kind === "event" && r.message_id.startsWith("evt_github_");
      const waitForIdle = () => {
        if (this.switchCompacting || this.idleWait) return;
        this.idleWait = runtime.harness.waitForIdle(context).finally(() => { this.idleWait = undefined; });
        this.ctx.waitUntil(this.idleWait.then(async () => {
          if (await this.idle(runtime)) await this.requestPump();
        }).catch(() => {}));
      };
      pumping: for (;;) {
        const pending = await this.database.all<InboundRow>("SELECT * FROM inbound WHERE status='queued' AND revoked=0 AND when_busy IS NULL ORDER BY rowid");
        let rows = pending.filter(r => !deferred.has(r.message_id));
        if (!rows.length && pending.length) return;
        const metas = await loadSubagentBatchMetas(this.database, rows);
        if (rows.length > 0 && rows.every(r => r.kind === "subagent" && !isLifecycleSubagentReport(r.message_id))) {
          const coalesceUntil = await readCoalesceUntil(this.ctx.storage);
          if (coalesceUntil !== undefined && Date.now() < coalesceUntil) {
            let waitingSibling = false;
            const head = rows[0]!;
            for (const r of rows) {
              if (r !== head && !canCoalesceSubagentRows(head, r, metas.get(head.message_id), metas.get(r.message_id))) break;
              if (await this.hasRunningSiblingReport(this.database, r.message_id)) { waitingSibling = true; break; }
            }
            if (waitingSibling) return;
          }
          if (coalesceUntil !== undefined) {
            await clearCoalesce(this.ctx.storage);
            await this.audit("subagent_wake", { phase: "release", coalesceAt: coalesceUntil });
          }
        } else {
          await clearCoalesce(this.ctx.storage);
        }
        if (rows.some(github) && !await this.idle(runtime)) { waitForIdle(); for (const r of rows) if (github(r)) deferred.add(r.message_id); rows = rows.filter(r => !deferred.has(r.message_id)); }
        const barrier = rows.findIndex(r => profileOf(r, this.env) !== runtime.profile), admissible = rows.slice(0, barrier < 0 ? rows.length : barrier);
        const steerCandidates = barrier >= 0 ? rows.slice(barrier + 1).filter(r => profileOf(r, this.env) === runtime.profile && !isWeb(r) && !isInboundMail(r) && r.kind === "message") : [];
        if (steerCandidates.length > 0 && runtime.root && !await this.idle(runtime)) {
          const [active, inbox] = await Promise.all([
            this.currentInput(runtime.harness, runtime.harness, runtime.root.id, context),
            runtime.harness.snapshot(InboxDoc, runtime.root.id, context),
          ]);
          if (active?.kind === "message" && !isWeb(active) && !isInboundMail(active) && !inbox?.items.some(i => i.mode === "write")) {
            for (const row of steerCandidates) {
              if (row.user_id === active.user_id && row.chat_kind === active.chat_kind && row.chat_id === active.chat_id) {
                admissible.push(row);
              }
            }
          }
        }
        if (admissible.length && await this.syncModel(runtime) === "deferred") { waitForIdle(); return; }
        if (admissible.length && await this.maybeByteCompact(runtime) === "deferred") { waitForIdle(); return; }
        for (let idx = 0; idx < admissible.length;) {
          const row = admissible[idx]!;
          if (row.kind === "subagent") {
            let end = idx + 1;
            if (!isLifecycleSubagentReport(row.message_id)) {
              while (end < admissible.length && canCoalesceSubagentRows(row, admissible[end]!, metas.get(row.message_id), metas.get(admissible[end]!.message_id))) end++;
            }
            if (!await this.idle(runtime)) {
              waitForIdle();
              for (let k = idx; k < end; k++) deferred.add(admissible[k]!.message_id);
              idx = end;
              continue;
            }
            await this.admitSubagentBatch(runtime, admissible.slice(idx, end));
            idx = end;
            continue;
          }
          idx++;
          if (github(row)) {
            if (!await this.idle(runtime)) { waitForIdle(); deferred.add(row.message_id); continue pumping; }
            const permit = await this.env.EVENTS.getByName("main").claimGitHubRun(row.message_id);
            if (permit === "wait") { deferred.add(row.message_id); continue pumping; }
            if (permit === "suppressed") { await this.database.run("UPDATE inbound SET status='done' WHERE message_id=?", row.message_id); notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: await this.namespace(), actor: "thread" }); await this.env.EVENTS.getByName("main").finishRun(row.message_id, "silent"); continue; }
          }
          let sub: Submission | undefined;
          try { sub = await this.admit(runtime, row); } catch (error) {
            const ns = await this.namespace();
            logDiag(this.env, this.ctx, { event: "thread_admit_failed", thread: ns, turnId: row.turn_id ?? undefined, error, detail: { messageId: row.message_id, kind: row.kind } });
            await this.database.run("UPDATE inbound SET status='failed' WHERE message_id=?", row.message_id);
            this.ctx.waitUntil(this.notifyPeerWaiters(row.message_id));
            if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
          }
          this.track(row.message_id, sub);
        }
        const next = rows.find(r => profileOf(r, this.env) !== runtime.profile); if (!next) return;
        if (!await this.idle(runtime)) { waitForIdle(); return; }
        await applyToolProfile(runtime, profileOf(next, this.env), this.ctx.storage);
      }
    }).catch(async error => { logDiag(this.env, this.ctx, { event: "thread_pump_failed", thread: await this.namespace().catch(() => undefined), error }); throw error; });
  }
  private async settle(messageId: string, submission: Submission): Promise<{ status: "done" | "failed" }> {
    let status: "done" | "failed" = "failed", authFailed = false, fallbackTurn: string | undefined, answer: Awaited<ReturnType<Submission["wait"]>>["answer"];
    const AUTH_RE = /\b(?:401|403)\b|unauthoriz|forbidden|invalid[_ -]?api[_ -]?key|auth[_ -]?fail|oauth|credential|token[_ -]?expired|refresh[_ -]?failed/i;
    try {
      const result = await submission.wait(context); status = result.status === "done" ? "done" : "failed";
      if (status !== "done" && AUTH_RE.test([result.reason ?? "", "detail" in result && typeof result.detail === "string" ? result.detail : ""].join(" "))) authFailed = true;
      answer = result.answer; fallbackTurn = answer === undefined ? undefined : `answer:${answer}`;
    } catch (error) {
      const info = classifyError(error), msg = error instanceof Error ? error.message : String(error ?? "");
      if (info.status === 401 || info.status === 403 || AUTH_RE.test(msg) || (info.code ? AUTH_RE.test(info.code) : false)) authFailed = true;
      throw error;
    } finally {
      const ns = await this.namespace(), extractor = await this.extractor(ns);
      const owners = ownerIds(this.env);
      const ownerIn = owners.length ? `user_id IN (${owners.map(() => "?").join(",")})` : "0";
      const extractableFilter = `(reply_channel='web' AND mail_meta IS NULL AND peer_meta IS NULL AND user_id IN ('owner','admin:web')) OR (reply_channel='qq' AND mail_meta IS NULL AND (self_id='' OR user_id!=self_id) AND (chat_kind='private' OR NOT (${ownerIn})))`;
      const row = await this.database.transaction(async tx => {
        const r = await tx.get<InboundRow>(
          "UPDATE inbound SET status=?,turn_id=COALESCE(turn_id, CASE WHEN coalesced_into IS NOT NULL THEN (SELECT p.turn_id FROM inbound p WHERE p.message_id=inbound.coalesced_into) END, ?) WHERE message_id=? RETURNING *",
          status, fallbackTurn ?? null, messageId,
        );
        if (status !== "done" || !r?.turn_id || await tx.get("SELECT 1 FROM inbound WHERE turn_id=? AND status!='done' LIMIT 1", r.turn_id)) return r;
        if (ns !== "owner" || !await tx.get(`SELECT 1 FROM inbound WHERE turn_id=? AND kind='message' AND (${extractableFilter}) LIMIT 1`, r.turn_id, ...owners)) return r;
        await extractor.enqueue(r.turn_id, tx); if (await tx.get("SELECT 1 FROM extract_queue LIMIT 1")) await this.wakeBy(Date.now() + EXTRACT_ALARM_DELAY_MS);
        return r;
      });
      if (row) {
        this.ctx.waitUntil(this.notifyPeerWaiters(messageId));
        notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
        await this.env.REGISTRY.getByName("main").recordTurn({ scope: ns, origin: turnOrigin(row), outcome: status === "done" ? "ok" : authFailed ? "auth_failed" : "failed" }).catch(err => logDiag(this.env, this.ctx, { event: "turn_outcome_report_failed", thread: ns, turnId: row.turn_id ?? undefined, error: err }));
        if (row.turn_id) {
          const settledAt = Date.now(), receivedAt = Math.round(row.received_at < 1e12 ? row.received_at * 1000 : row.received_at), admittedAt = row.admitted_at ?? receivedAt;
          const tq = (byTurn: boolean) => { const f = byTurn ? "IN (SELECT message_id FROM inbound WHERE turn_id=?)" : "=?"; return isWeb(row)
            ? `SELECT MIN(sent_at) AS first_sent,COALESCE(MAX(wait_ms),0) AS delivery_wait FROM (SELECT at AS sent_at,0 AS wait_ms FROM web_outputs WHERE input_id ${f} UNION ALL SELECT o.sent_at,o.sent_at-COALESCE(i.created_at,o.sent_at) AS wait_ms FROM outbox o LEFT JOIN outgoing_intents i ON i.id=o.delivery_id WHERE o.input_id ${f})`
            : `SELECT MIN(o.sent_at) AS first_sent,MAX(o.sent_at-COALESCE(i.created_at,o.sent_at)) AS delivery_wait FROM outbox o LEFT JOIN outgoing_intents i ON i.id=o.delivery_id WHERE o.input_id ${f}`; };
          let out = await this.database.get<{ first_sent: number | null; delivery_wait: number | null }>(tq(false), ...(isWeb(row) ? [messageId, messageId] : [messageId]));
          if (out?.first_sent == null) out = await this.database.get<{ first_sent: number | null; delivery_wait: number | null }>(tq(true), ...(isWeb(row) ? [row.turn_id, row.turn_id] : [row.turn_id]));
          this.ctx.waitUntil(this.env.REQUESTS.getByName("main").recordTurnTiming({ thread: ns, turnId: row.turn_id, inputId: messageId, kind: row.kind, origin: turnOrigin(row), status, receivedAt, admittedAt, queueWaitMs: Math.max(0, admittedAt - receivedAt), firstDeliveredAt: out?.first_sent ?? null, deliveryWaitMs: out?.first_sent != null && out.delivery_wait != null ? Math.max(0, out.delivery_wait) : null, endedAt: settledAt, totalMs: Math.max(0, settledAt - receivedAt) }).catch(err => logDiag(this.env, this.ctx, { event: "turn_timing_report_failed", thread: ns, turnId: row.turn_id ?? undefined, error: err })));
          if (this.runtime) await this.runtime.then(r => r.flushTelemetry()).catch(() => {});
          if (!await this.database.get("SELECT 1 FROM inbound WHERE turn_id=? AND status='queued' LIMIT 1", row.turn_id)) {
            if (this.runtime) await this.runtime.then(r => r.clearTraceBinding(row.turn_id!)).catch(() => {});
            this.ctx.waitUntil(this.env.REQUESTS.getByName("main").settleRunningTools(ns, "thread", row.turn_id, status === "done" ? "interrupted" : "aborted", settledAt).catch(() => {}));
          }
        }
      }
      if (!row?.turn_id && this.runtime && !await this.database.get("SELECT 1 FROM inbound WHERE status='queued' AND turn_id IS NOT NULL LIMIT 1")) {
        await this.runtime.then(async r => { if (await this.idle(r)) r.clearTraceBinding(); }).catch(() => {});
      }
      if (row?.kind === "schedule") await this.reportScheduleRun(row, status, answer);
      if (row) await this.ackExternalInboxRun(row, status);
      if (row?.kind === "event") { const outcome = await this.eventStatus(row); this.ctx.waitUntil(this.env.EVENTS.getByName("main").finishRun(messageId, outcome).catch(err => logDiag(this.env, this.ctx, { event: "event_finish_report_failed", thread: ns, turnId: row.turn_id ?? undefined, error: err, detail: { status: outcome } }))); }
      if (await this.database.get("SELECT 1 FROM inbound WHERE status='queued' AND revoked=0 AND when_busy IS NULL LIMIT 1")) await this.requestPump();
    }
    return { status };
  }
  private enqueue(input: InboundInput, wait: boolean): Promise<{ key: string; admitted?: Promise<Admission | undefined> } | undefined> {
    return this.serial(async () => {
      await this.ingest(input); const kind: TurnKind = input.kind ?? "message";
      if (kind === "subagent") { const id = subagentIdOfReport(input.messageId); if (!id || !await this.subagentHost.agentChildAllowed(id)) return; }
      const key = kind === "event" || kind === "subagent" ? input.messageId : inboundKey(input);
      if (kind !== "event" && kind !== "subagent" && await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=? AND self_id='' AND user_id=?", input.messageId, input.userId)) return;
      const inserted = await this.database.transaction(async tx => {
        const row = await tx.get<InboundRow>(`INSERT OR IGNORE INTO inbound (message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES (?,?,?,?,?,?,'queued',?,?,?,?,?,?,(SELECT generation FROM session_state WHERE id=1)) RETURNING *`,
          key, input.messageId, input.userId, input.selfId, input.text, input.time, input.target.kind, input.target.kind === "group" ? input.target.groupId : input.target.userId, input.nickname, input.scopeName ?? "", kind, input.replyChannel ?? "qq");
        if (row) {
          let coalesceAt: number | null = null;
          if (kind === "subagent" && !isLifecycleSubagentReport(key)
            && await this.hasRunningSiblingReport(tx, key)
            && !await tx.get("SELECT 1 FROM inbound WHERE status='queued' AND revoked=0 AND kind!='subagent' LIMIT 1")) {
            coalesceAt = await readCoalesceUntil(this.ctx.storage) ?? Date.now() + this.subagentCoalesceMs;
            await this.ctx.storage.put(SUBAGENT_COALESCE_KEY, coalesceAt);
            await this.wakeBy(coalesceAt);
          } else {
            await clearCoalesce(this.ctx.storage);
            await this.armPump();
          }
          if (kind === "subagent") await this.audit("subagent_wake", { phase: "enqueue", coalesceAt, alarmAt: await this.ctx.storage.getAlarm() }, tx);
        }
        return row;
      });
      if (!inserted) return;
      notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: await this.namespace(), actor: "thread" });
      return { key, ...(wait ? { admitted: new Promise<Admission | undefined>(resolve => this.waiters.set(key, resolve)) } : {}) };
    });
  }
  async submit(input: InboundInput): Promise<{ deduped: true } | { status: "done" | "failed" | "queued" }> {
    const q = await this.enqueue(input, true); if (!q?.admitted) return { deduped: true };
    const a = await q.admitted; return !a ? { status: "failed" } : input.kind === "schedule" ? { status: "queued" } : a.completion;
  }
  async deliverMessage(input: InboundInput): Promise<"accepted" | "duplicate"> { if ((input.kind ?? "message") !== "message") throw new Error("deliverMessage requires a message input"); return this.queueInput(input); }
  async deliverEvent(input: InboundInput): Promise<"accepted" | "duplicate"> { if (input.kind !== "event") throw new Error("deliverEvent requires an event input"); return this.queueInput(input); }
  async deliverMail(input: { messageId: string; text: string; sender: string; senderLabel?: string; mailbox: string; mailId: string; subject?: string }): Promise<"accepted" | "duplicate"> {
    if (!this.ctx.id.equals(this.env.THREAD.idFromName("owner"))) throw new Error("owner_thread_required");
    return this.serial(async () => {
      await this.initialize();
      await this.bindNamespace("owner");
      const meta = JSON.stringify({ mailbox: input.mailbox, mailId: input.mailId, sender: input.sender, senderLabel: input.senderLabel ?? input.sender, subject: input.subject ?? "" });
      const inserted = await this.database.transaction(async tx => {
        const row = await tx.get<InboundRow>(
          "INSERT OR IGNORE INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,mail_meta) VALUES(?,?,?,?,?,?,'queued','private',?,?,?,'message','web',(SELECT generation FROM session_state WHERE id=1),?) RETURNING *",
          input.messageId, input.mailId, input.sender, input.mailbox, input.text, Date.now() / 1000,
          `mail:${input.sender}`, input.senderLabel ?? input.sender, input.subject ?? "", meta,
        );
        if (row) { await clearCoalesce(this.ctx.storage); await this.armPump(); }
        return row;
      });
      if (inserted) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: "owner", actor: "thread" });
      return inserted ? "accepted" : "duplicate";
    });
  }
  async deliverAutonomous(input: { messageId: string; text: string; nickname?: string }): Promise<"accepted" | "duplicate"> {
    if (!this.ctx.id.equals(this.env.THREAD.idFromName("owner"))) throw new Error("owner_thread_required");
    return this.serial(async () => {
      await this.initialize();
      await this.bindNamespace("owner");
      const owner = ownerQqId(this.env);
      const inserted = await this.database.transaction(async tx => {
        const row = await tx.get<InboundRow>(
          "INSERT OR IGNORE INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES(?,?,?,?,?,?,'queued','private',?,?,?,'schedule',?,(SELECT generation FROM session_state WHERE id=1)) RETURNING *",
          input.messageId, input.messageId, owner ?? "owner", "", input.text, Date.now() / 1000,
          owner ?? "owner", input.nickname ?? "后台提醒", "", owner ? "qq" : "web",
        );
        if (row) { await clearCoalesce(this.ctx.storage); await this.armPump(); }
        return row;
      });
      if (inserted) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: "owner", actor: "thread" });
      return inserted ? "accepted" : "duplicate";
    });
  }
  private wakePeerKey(key: string): void {
    const set = this.peerWaiters.get(key);
    if (!set) return;
    this.peerWaiters.delete(key);
    for (const wake of set) wake();
  }
  private async notifyPeerWaiters(inputId: string): Promise<void> {
    this.wakePeerKey(inputId);
    const subId = subagentIdOfReport(inputId);
    if (!subId) return;
    try {
      const rec = await this.database.get<{ origin_json: string }>("SELECT origin_json FROM subagents WHERE id=?", subId);
      if (!rec) return;
      const origin = JSON.parse(rec.origin_json) as { sourceInputId?: unknown };
      if (typeof origin.sourceInputId === "string" && origin.sourceInputId) this.wakePeerKey(origin.sourceInputId);
    } catch {}
  }
  private async readPeerTurnState(turnId: string, peerId: string): Promise<
    | { ok: false; error: "not_found" }
    | { ok: true; turnId: string; status: "queued" | "working" | "completed" | "failed" | "canceled"; replies: string[]; messages: Array<{ id: string; text: string; at: number }>; pendingSubagents: number; retryAfterMs?: number }
  > {
    await this.initialize();
    const row = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", turnId);
    const peerMeta = row ? parsePeerMeta(row) : undefined;
    if (!row || !peerMeta || row.user_id !== `peer:${peerId}` || peerMeta.peerId !== peerId) return { ok: false, error: "not_found" };
    const subRows = await this.database.all<{ id: string; status: string }>(
      "SELECT id, status FROM subagents WHERE revoked=0 AND json_extract(origin_json,'$.sourceInputId')=?",
      turnId,
    );
    const subIds = subRows.map(s => s.id);
    const reportRows = subIds.length
      ? await this.database.all<{ message_id: string; status: string }>(
          `SELECT message_id, status FROM inbound WHERE kind='subagent' AND revoked=0 AND substr(message_id,17,36) IN (${subIds.map(() => "?").join(",")})`,
          ...subIds,
        )
      : [];
    const inputIds = [turnId, ...reportRows.map(r => r.message_id)];
    const outputRows = await this.database.all<{ id: string; text: string; at: number }>(
      `SELECT id, text, at FROM web_outputs WHERE input_id IN (${inputIds.map(() => "?").join(",")}) ORDER BY rowid ASC`,
      ...inputIds,
    );
    const messages = outputRows.map(o => ({ id: o.id, text: redactInPlace(o.text).text, at: o.at }));
    const pendingSubagents = subRows.filter(s => s.status === "running").length + reportRows.filter(r => r.status === "queued").length;
    const status: "queued" | "working" | "completed" | "failed" | "canceled" = row.revoked
      ? "canceled"
      : row.status === "failed"
        ? "failed"
        : row.status === "queued" && !row.turn_id
          ? "queued"
          : row.status === "queued" || pendingSubagents > 0
            ? "working"
            : "completed";
    if (status === "completed" && !messages.length && peerMeta.trust !== "sandboxed") {
      const hasPi = await this.database.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_submissions'");
      if (hasPi) {
        const fallback = await this.database.get<{ answer_id: number | null; at: number | null; body: string | null }>(
          `SELECT json_extract(s.record,'$.answer') AS answer_id,
                  json_extract(e.record,'$.model[0].timestamp') AS at,
                  (SELECT group_concat(json_extract(b.value,'$.text'), char(10)) FROM json_each(e.record,'$.model[0].content') b WHERE json_extract(b.value,'$.type')='text') AS body
           FROM pi_submissions s
           LEFT JOIN pi_entries e ON e.conversation_id=s.conversation_id AND e.id=json_extract(s.record,'$.answer')
           WHERE json_extract(s.record,'$.type')='input' AND json_extract(s.record,'$.requestId')=?
           ORDER BY s.rowid DESC LIMIT 1`,
          turnId,
        );
        const cleaned = fallback?.body ? cleanOutgoing(fallback.body).trim() : "";
        if (cleaned) {
          messages.push({
            id: `answer:${fallback?.answer_id ?? turnId}`,
            text: redactInPlace(cleaned).text,
            at: fallback?.at ?? Date.now(),
          });
        }
      }
    }
    return {
      ok: true,
      turnId,
      status,
      replies: messages.map(m => m.text),
      messages,
      pendingSubagents,
      ...(status === "working" || status === "queued" ? { retryAfterMs: 5000 } : {}),
    };
  }
  private async waitPeerTurn(turnId: string, peerId: string, waitMs: number) {
    const bounded = Math.max(0, Math.min(20_000, Math.trunc(waitMs)));
    const deadline = Date.now() + bounded;
    for (;;) {
      const state = await this.readPeerTurnState(turnId, peerId);
      if (!state.ok || state.status === "completed" || state.status === "failed" || state.status === "canceled") return state;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return state;
      await new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const set = this.peerWaiters.get(turnId);
          if (set) {
            set.delete(finish);
            if (!set.size) this.peerWaiters.delete(turnId);
          }
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        let set = this.peerWaiters.get(turnId);
        if (!set) { set = new Set(); this.peerWaiters.set(turnId, set); }
        set.add(finish);
      });
    }
  }
  async peerAsk(input: { peerId: string; peerName: string; trust: "trusted" | "sandboxed"; message: string; waitMs?: number }) {
    if (!this.ctx.id.equals(this.env.THREAD.idFromName("owner"))) throw new Error("owner_thread_required");
    const text = input.message.trim();
    if (!text || text.length > 16_000) throw new Error("invalid_peer_message");
    const turnId = `peer:${crypto.randomUUID()}`;
    const meta = JSON.stringify({ peerId: input.peerId, peerName: input.peerName, trust: input.trust });
    await this.serial(async () => {
      await this.initialize();
      await this.bindNamespace("owner");
      await this.database.transaction(async tx => {
        await tx.run(
          "INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,peer_meta) VALUES(?,?,?,?,?,?,'queued','private',?,?,?,'message','web',(SELECT generation FROM session_state WHERE id=1),?)",
          turnId, turnId, `peer:${input.peerId}`, "", text, Date.now() / 1000,
          `peer:${input.peerId}`, input.peerName, input.peerName, meta,
        );
        await clearCoalesce(this.ctx.storage);
        await this.armPump();
      });
      notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: "owner", actor: "thread" });
    });
    return this.waitPeerTurn(turnId, input.peerId, input.waitMs ?? 15_000);
  }
  async peerPoll(input: { peerId: string; turnId: string; waitMs?: number }) {
    if (!this.ctx.id.equals(this.env.THREAD.idFromName("owner"))) throw new Error("owner_thread_required");
    if (!/^peer:[0-9a-f-]{36}$/.test(input.turnId)) return { ok: false as const, error: "not_found" as const };
    return this.waitPeerTurn(input.turnId, input.peerId, input.waitMs ?? 15_000);
  }
  private async queueInput(input: InboundInput): Promise<"accepted" | "duplicate"> { return (await this.enqueue(input, false)) ? "accepted" : "duplicate"; }

  agentChildAllowed(id: string) { return this.subagentHost.agentChildAllowed(id); }
  agentChildWake(id: string) { return this.subagentHost.agentChildWake(id); }
  agentGeneration() { return this.subagentHost.agentGeneration(); }
  agentReceive(message: AgentMessage) { return this.subagentHost.agentReceive(message); }
  subagentContext(id: string, options: RecallOptions) { return this.subagentHost.subagentContext(id, options); }
  subagentMemory(...args: Parameters<ThreadSubagentRuntime["subagentMemory"]>) { return this.subagentHost.subagentMemory(...args); }
  private async recordWorkspaceUsed(sandboxName: string): Promise<void> {
    const generation = await this.sessionGeneration();
    await this.ctx.storage.put(ACTIVE_WORKSPACE_KEY, { name: sandboxName, at: Date.now(), generation });
  }
  private async handleSandboxDeleted(sandboxName: string): Promise<void> {
    const cur = await this.ctx.storage.get<{ name: string }>(ACTIVE_WORKSPACE_KEY);
    if (cur?.name === sandboxName) await this.ctx.storage.delete(ACTIVE_WORKSPACE_KEY);
    await this.removePrewarmTargets(name => name === sandboxName);
  }
  private async trackPrewarmTarget(sandboxName: string, threadId: string): Promise<void> {
    const prev = (await this.ctx.storage.get<Array<[string, string]>>(PREWARM_TARGETS_KEY)) ?? [];
    const filtered = prev.filter(([s, t]) => !(s === sandboxName && t === threadId));
    filtered.push([sandboxName, threadId]);
    await this.ctx.storage.put(PREWARM_TARGETS_KEY, filtered.slice(-16));
  }
  private async removePrewarmTargets(match: (sandboxName: string, threadId: string) => boolean): Promise<Array<[string, string]>> {
    const prev = (await this.ctx.storage.get<Array<[string, string]>>(PREWARM_TARGETS_KEY)) ?? [];
    if (!prev.length) return [];
    const removed: Array<[string, string]> = [];
    const kept: Array<[string, string]> = [];
    for (const entry of prev) {
      if (match(entry[0], entry[1])) removed.push(entry);
      else kept.push(entry);
    }
    if (!removed.length) return [];
    if (kept.length) await this.ctx.storage.put(PREWARM_TARGETS_KEY, kept);
    else await this.ctx.storage.delete(PREWARM_TARGETS_KEY);
    return removed;
  }
  private async cancelPrewarms(threadIdFilter?: string): Promise<void> {
    const targets = await this.removePrewarmTargets((_s, t) => !threadIdFilter || t === threadIdFilter);
    await Promise.all(targets.map(([sandboxName, threadId]) =>
      this.env.SANDBOX.getByName(sandboxName).cancelPrewarm({ threadId }).catch(() => {}),
    ));
  }
  private async dispatchPrewarm(sandboxName: string, lease: { threadId: string; turnId?: string; reason: string }, maxConcurrency: number): Promise<void> {
    if (this.activePrewarms.has(sandboxName)) return;
    if (this.activePrewarms.size >= Math.max(1, maxConcurrency)) return;
    await this.trackPrewarmTarget(sandboxName, lease.threadId);
    const run = this.env.SANDBOX.getByName(sandboxName).prewarm(lease).catch(() => undefined).finally(() => {
      if (this.activePrewarms.get(sandboxName) === run) this.activePrewarms.delete(sandboxName);
    });
    this.activePrewarms.set(sandboxName, run);
    await run;
  }
  private async schedulePrewarm(turn: PreparedTurnContext): Promise<void> {
    if (!turn.row || !turn.principal || turn.row.revoked || turn.principal.trust === "readonly") return;
    const coding = await this.policy.codingPrincipalForInput(turn.row);
    if (!coding) return;
    const generation = await this.sessionGeneration();
    if (turn.row.session_generation !== generation) return;
    const ops = await this.env.REGISTRY.getByName("main").opsSettings().catch(() => null);
    const prewarmPolicy = ops?.value?.sandbox?.prewarm ?? defaultSandboxLifecyclePolicy(this.env).prewarm;
    if (!prewarmPolicy.enabled) return;
    const recentWorkspace = await this.ctx.storage.get<{ name: string; at: number; generation: number }>(ACTIVE_WORKSPACE_KEY);
    const intent = resolvePrewarmIntent({
      text: turn.row.text,
      kind: turn.row.kind,
      inboundMail: isInboundMail(turn.row),
      recentWorkspace,
      currentGeneration: generation,
      recentWindowMs: prewarmPolicy.recentWindowMs,
    });
    if (!intent) return;
    const ns = await this.namespace();
    let sandboxName: string | null = null;
    if (coding.trust === "sandboxed") {
      if (intent.kind === "resource") return;
      sandboxName = "ext:" + coding.externalScope;
    } else if (intent.kind === "resource") {
      const resource = await this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(ns, intent.resourceId);
      sandboxName = resource?.name ?? null;
    } else if (intent.kind === "named") {
      if (intent.sandboxName === ns) sandboxName = ns;
      else {
        const listed = await this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").list(ns);
        sandboxName = listed.resources.some(i => i.name === intent.sandboxName) ? intent.sandboxName : null;
      }
    } else {
      sandboxName = ns;
    }
    if (!sandboxName) return;
    if (await this.sessionGeneration() !== generation) return;
    if (await this.database.get("SELECT 1 FROM inbound WHERE message_id=? AND revoked=1", turn.row.message_id)) return;
    if (!await this.policy.codingPrincipalForInput(turn.row)) return;
    await this.dispatchPrewarm(sandboxName, {
      threadId: ns,
      turnId: turn.row.turn_id ?? turn.row.message_id,
      reason: intent.reason,
    }, prewarmPolicy.maxConcurrency);
  }
  async prewarmSubagentWorkspace(id: string): Promise<void> {
    await this.initialize();
    const access = await this.subagentHost.validateSubagentAccess(id);
    if (!access?.capabilities.coding) return;
    const ops = await this.env.REGISTRY.getByName("main").opsSettings().catch(() => null);
    const prewarmPolicy = ops?.value?.sandbox?.prewarm ?? defaultSandboxLifecyclePolicy(this.env).prewarm;
    if (!prewarmPolicy.enabled) return;
    const row = await this.database.get<{ task: string; revoked: number }>("SELECT task, revoked FROM subagents WHERE id=?", id);
    if (!row || row.revoked) return;
    const explicitOrCodedIntent = access.capabilities.sandboxExplicit || Boolean(resolvePrewarmIntent({
      text: row.task,
      kind: "agent",
      currentGeneration: 0,
      recentWindowMs: prewarmPolicy.recentWindowMs,
    }));
    if (!explicitOrCodedIntent) return;
    const ns = await this.namespace();
    const sandboxName = access.sandboxName ?? access.sandbox?.name ?? subagentName(ns, id);
    if (!await this.subagentHost.validateSubagentAccess(id)) return;
    await this.dispatchPrewarm(sandboxName, {
      threadId: `${ns}:sub:${id}`,
      turnId: `sub:${id}`,
      reason: "subagent_targeted",
    }, prewarmPolicy.maxConcurrency);
  }
  async cancelSubagent(id: string) {
    const res = await this.cancelSubagentDetailed(id);
    return res?.status;
  }
  async cancelSubagentDetailed(id: string, confirmTimeoutMs?: number) {
    const res = await this.subagentHost.cancelSubagent(id, confirmTimeoutMs);
    const ns = await this.namespace();
    if (ns) this.ctx.waitUntil(this.cancelPrewarms(`${ns}:sub:${id}`).catch(() => {}));
    if (await readCoalesceUntil(this.ctx.storage) !== undefined) await this.requestPump();
    return res;
  }
  cancelSubagentWorkspace(id: string, confirmTimeoutMs?: number) { return this.subagentHost.cancelSubagentOperations(id, confirmTimeoutMs); }
  validateSubagentAccess(id: string) { return this.subagentHost.validateSubagentAccess(id); }
  subagentMcp(...args: Parameters<ThreadSubagentRuntime["subagentMcp"]>) { return this.subagentHost.subagentMcp(...args); }
  subagentSkill(...args: Parameters<ThreadSubagentRuntime["subagentSkill"]>) { return this.subagentHost.subagentSkill(...args); }
  subagentSkillList(id: string) { return this.subagentHost.subagentSkillList(id); }
  subagentSkillBash(...args: Parameters<ThreadSubagentRuntime["subagentSkillBash"]>) { return this.subagentHost.subagentSkillBash(...args); }
  subagentCoding(...args: Parameters<ThreadSubagentRuntime["subagentCoding"]>) { return this.subagentHost.subagentCoding(...args); }
  subagentImportFile(...args: Parameters<ThreadSubagentRuntime["subagentImportFile"]>) { return this.subagentHost.subagentImportFile(...args); }
  subagentReadBlob(id: string, path: string) { return this.subagentHost.subagentReadBlob(id, path); }
  subagentWriteFile(...args: Parameters<ThreadSubagentRuntime["subagentWriteFile"]>) { return this.subagentHost.subagentWriteFile(...args); }
  subagentCreateOutputPrefix(id: string, prefix?: string) { return this.subagentHost.subagentCreateOutputPrefix(id, prefix); }
  subagentReadObject(id: string, key: string) { return this.subagentHost.subagentReadObject(id, key); }
  subagentWriteObject(...args: Parameters<ThreadSubagentRuntime["subagentWriteObject"]>) { return this.subagentHost.subagentWriteObject(...args); }
  subagentListObjects(...args: Parameters<ThreadSubagentRuntime["subagentListObjects"]>) { return this.subagentHost.subagentListObjects(...args); }
  subagentTransferLink(...args: Parameters<ThreadSubagentRuntime["subagentTransferLink"]>) { return this.subagentHost.subagentTransferLink(...args); }

  private wakeBy(at: number) { return wakeAlarmBy(this.ctx.storage, at); }
  private async armPump() { await this.ctx.storage.put(AGENT_WAKE, true); await this.wakeBy(Date.now()); }
  private requestPump() { return this.database.transaction(() => this.armPump()); }
  private async runtimeWake(wake: ReturnType<Harness["wake"]>) {
    await this.database.transaction(async () => {
      const recoveryAt = wake.active ? Date.now() + (this.runtimeStarted ? RECOVERY_MS : 0) : undefined;
      const at = recoveryAt !== undefined && wake.at !== undefined ? Math.min(recoveryAt, wake.at) : (recoveryAt ?? wake.at);
      if (at === undefined) await this.ctx.storage.delete(RUNTIME_WAKE);
      else { await this.ctx.storage.put(RUNTIME_WAKE, at); await this.wakeBy(at); }
    });
    if (this.hadCompaction && !await this.hasActiveCompactionTask()) {
      this.hadCompaction = false;
      const ns = await this.namespace().catch(() => "");
      if (ns) notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread: ns, actor: "thread" });
    }
    if (!wake.active && wake.at === undefined) await this.rearmAlarm();
  }
  private async rearmAlarm(): Promise<void> {
    const runtime = this.runtimeStarted ? await this.runtime : undefined;
    const idle = !runtime || (!runtime.harness.wake().active && await this.idle(runtime));
    return this.database.transaction(async tx => {
      const [deadline, watchAt] = await Promise.all([this.subagents.nextDeadline(tx), this.subagents.nextWatch(tx)]);
      const now = Date.now(), extraction = await tx.get<{ at: number | null }>("SELECT CASE WHEN EXISTS(SELECT 1 FROM extract_queue) THEN ? END AS at", now + EXTRACT_ALARM_DELAY_MS);
      const runtimeAt = await this.ctx.storage.get<number>(RUNTIME_WAKE);
      const pending = await tx.get<{ kind: string }>("SELECT kind FROM inbound WHERE status='queued' AND revoked=0 AND when_busy IS NULL AND NOT (kind='event' AND message_id GLOB 'evt_github_*') LIMIT 1");
      let inboundAt = pending && await readCoalesceUntil(this.ctx.storage);
      if (pending && inboundAt === undefined && runtimeAt === undefined) inboundAt = idle && !this.switchCompacting ? now : now + RECOVERY_MS;
      const due = [
        await this.ctx.storage.get(AGENT_WAKE) !== undefined ? now : undefined,
        inboundAt,
        runtimeAt,
        extraction?.at ?? undefined,
        deadline === undefined ? undefined : deadline <= now ? now + 30_000 : deadline,
        watchAt === undefined ? undefined : watchAt <= now ? now + 30_000 : watchAt,
      ].filter(at => at !== undefined);
      const current = pending ? await this.ctx.storage.getAlarm() : null;
      if (this.modelAlarm.pending) due.push(Date.now());
      if (!due.length) return this.ctx.storage.deleteAlarm();
      const alarmAt = Math.min(...due);
      if (current !== null && current <= alarmAt) return;
      await this.ctx.storage.setAlarm(alarmAt);
      if (pending?.kind === "subagent" && alarmAt === inboundAt) await this.audit("subagent_wake", { phase: "rearm", alarmAt }, tx);
    });
  }
  private async onAlarm<T>(op: () => Promise<T>): Promise<T> { const res = Promise.withResolvers<T>(); this.alarmCommands.push(async () => { try { res.resolve(await op()); } catch (e) { res.reject(e); } }); await clearCoalesce(this.ctx.storage); await this.requestPump(); return res.promise; }
  private async eventStatus(row: InboundRow): Promise<EventRunStatus> {
    if (row.status !== "done") return row.status === "failed" ? "failed" : "queued";
    return (await this.database.get("SELECT 1 FROM outbox WHERE input_id=? UNION ALL SELECT 1 FROM web_outputs WHERE input_id=? LIMIT 1", row.message_id, row.message_id)) ? "sent" : "silent";
  }
  async eventOutcome(key: string): Promise<EventRunStatus | undefined> {
    await this.initialize(); const row = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=? AND kind='event'", key);
    if (!row) return; if (row.status === "queued" && !row.revoked && !this.settling.has(row.message_id)) await this.requestPump(); return this.eventStatus(row);
  }
  private async scheduleAccess(input: InboundRow | undefined): Promise<ScheduleAccess> {
    const p = await this.policy.resolvePrincipal(input);
    if (!p || p.trust !== "trusted" || p.delegated) return { kind: "none" };
    if (p.mode === "schedule") {
      if (!isCapabilityEnabled(await this.loadToolPolicy(), "background", "schedule")) return { kind: "none" };
      const k = parseScheduleInputKey(input!.message_id);
      return k ? { kind: "control", scheduleId: k.scheduleId, fireKey: k.fireKey } : { kind: "none" };
    }
    if (p.mode === "direct") {
      return { kind: "manage", actor: p.replyChannel === "web" || isWebAdmin(input!) ? "owner" : `qq:${p.actor}` };
    }
    return { kind: "none" };
  }
  private async ackExternalInboxRun(row: InboundRow, status: "done" | "failed"): Promise<void> {
    if (status !== "done" || !row.message_id.startsWith("external-inbox:")) return;
    const inboxId = row.message_id.slice("external-inbox:".length);
    if (!inboxId || !this.env.MIND) return;
    const sent = (await this.database.get<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM outbox WHERE input_id=?) + (SELECT COUNT(*) FROM web_outputs WHERE input_id=?) AS n",
      row.message_id, row.message_id,
    ))?.n ?? 0;
    if (!sent) return;
    try {
      await this.env.MIND.getByName("main").decideInbox(inboxId, "acked");
    } catch (error) {
      logDiag(this.env, this.ctx, { event: "external_inbox_ack_failed", thread: await this.namespace(), turnId: row.turn_id ?? undefined, error, detail: { inboxId } });
    }
  }
  private async reportScheduleRun(row: InboundRow, status: "done" | "failed", answer: Awaited<ReturnType<Submission["wait"]>>["answer"]): Promise<void> {
    const key = parseScheduleInputKey(row.message_id); if (!key) return;
    const sent = (await this.database.get<{ n: number }>("SELECT (SELECT COUNT(*) FROM outbox WHERE input_id=?) + (SELECT COUNT(*) FROM web_outputs WHERE input_id=?) AS n", row.message_id, row.message_id))?.n ?? 0;
    let note = ""; if (answer !== undefined) try { note = safeClip(await readAnswerText((await this.open()).harness, answer), 200).text; } catch {}
    try { await this.env.SCHEDULE.getByName("main").recordRun(key.scheduleId, { fire_key: key.fireKey, fire_at: key.fireAt, input_key: row.message_id, status: status === "failed" ? "failed" : sent ? "sent" : "silent", ...(status === "failed" ? { reason: "backend_failed" as const } : {}), sent, note, ended_at: Date.now() }); }
    catch (error) { logDiag(this.env, this.ctx, { event: "schedule_record_failed", thread: await this.namespace(), turnId: row.turn_id ?? undefined, error, detail: { key: row.message_id } }); }
  }
  async scheduleRunOutcome(key: string): Promise<{ status: "queued" | "done" | "failed" | "missing"; sent: number }> {
    await this.initialize(); const row = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=? AND kind='schedule'", key);
    if (row?.status === "queued" && !row.revoked && !this.settling.has(row.message_id)) await this.requestPump();
    return { status: row?.status ?? "missing", sent: (await this.database.get<{ n: number }>("SELECT (SELECT COUNT(*) FROM outbox WHERE input_id=?) + (SELECT COUNT(*) FROM web_outputs WHERE input_id=?) AS n", key, key))?.n ?? 0 };
  }
  async submitWeb(thread: string, requestId: string, text: string) {
    const key = "web:" + requestId;
    return this.serial(async () => {
      await this.initialize(); await this.bindNamespace(thread);
      const prev = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", key);
      if (prev) return prev.text === text ? { id: key, status: prev.status, duplicate: true } : { error: "request_conflict" as const };
      const owners = ownerIds(this.env);
      const last = thread === "owner"
        ? (owners.length
            ? await this.database.get<InboundRow>(
                `SELECT * FROM inbound WHERE reply_channel='qq' AND kind='message' AND chat_kind='private' AND mail_meta IS NULL AND user_id IN (${owners.map(() => "?").join(",")}) ORDER BY rowid DESC LIMIT 1`,
                ...owners,
              )
            : undefined)
        : await this.database.get<InboundRow>("SELECT * FROM inbound WHERE reply_channel='qq' AND kind='message' ORDER BY rowid DESC LIMIT 1");
      const kind = thread.startsWith("group:") ? "group" : "private", chatId = thread === "owner" ? last?.chat_id ?? ownerQqId(this.env) ?? "owner" : thread.slice(thread.indexOf(":") + 1);
      const scopeName = thread === "owner" ? "" : (last?.scope_name ?? "");
      await this.database.transaction(async tx => {
        await tx.run("INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,'message','web',(SELECT generation FROM session_state WHERE id=1))",
          key, requestId, thread === "owner" ? "owner" : "admin:web", last?.self_id ?? "", text, Date.now() / 1000, kind, chatId, "主人", scopeName);
        await clearCoalesce(this.ctx.storage);
        await this.armPump();
      });
      notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread, actor: "thread" });
      return { id: key, status: "queued" as const, duplicate: false };
    });
  }
  private async bindNamespace(ns: string) { if (!this.ctx.id.equals(this.env.THREAD.idFromName(ns))) throw new Error("thread namespace mismatch"); await this.database.run("INSERT OR IGNORE INTO thread_namespace(ns) VALUES (?)", ns); }
  private async namespace(): Promise<string> {
    const row = await this.database.get<{ ns: string }>("SELECT ns FROM thread_namespace LIMIT 1"); if (row) return row.ns;
    if (this.ctx.id.equals(this.env.THREAD.idFromName("owner"))) return "owner";
    const input = await this.database.get<InboundRow>("SELECT * FROM inbound ORDER BY rowid LIMIT 1"); if (!input) return "";
    const ns = scopeOf(targetOf(input)); await this.bindNamespace(ns); return ns;
  }
  override async alarm(): Promise<void> {
    this.modelAlarm.dispatch();
    await this.initialize(); const ns = await this.namespace();
    const requested = await this.database.transaction(async () => { const req = await this.ctx.storage.get<boolean>(AGENT_WAKE); await this.ctx.storage.delete(AGENT_WAKE); await this.ctx.storage.setAlarm(this.modelAlarm.pending ? Date.now() : Date.now() + RECOVERY_MS); return req; });
    try {
      for (const cmd of this.alarmCommands.splice(0)) await cmd();
      await this.subagents.expire(Date.now()).catch(async e => logDiag(this.env, this.ctx, { event: "subagent_expire_failed", thread: await this.namespace().catch(() => undefined), error: e }));
      await this.subagents.checkWatch(Date.now()).catch(async e => logDiag(this.env, this.ctx, { event: "subagent_watch_failed", thread: await this.namespace().catch(() => undefined), error: e }));
      if (requested !== undefined || await this.ctx.storage.get(RUNTIME_WAKE) !== undefined || await this.database.get("SELECT 1 FROM inbound WHERE status='queued' LIMIT 1")) await this.pump();
      const runtime = await this.runtime; if (runtime) await this.runtimeWake(runtime.harness.wake());
      const busy = Boolean(await this.database.get("SELECT 1 FROM inbound WHERE status='queued' AND revoked=0 LIMIT 1"));
      this.extracting ??= this.extractor(ns).then(e => e.drain(busy ? EXTRACT_ALARM_DELAY_MS : 0)).finally(async () => { this.extracting = undefined; await this.rearmAlarm(); });
      this.ctx.waitUntil(this.extracting);
    } finally { await this.rearmAlarm(); }
  }
  async consolidateMind() {
    await this.initialize();
    return runConsolidate({ db: this.database, kv: this.ctx.storage, mind: this.env.MIND.getByName("main"), complete: this.consolidateComplete, now: Date.now() }, { force: true });
  }
  async maintain(job: MaintenanceJob): Promise<MaintenanceReport> {
    await this.initialize();
    if (job.kind === "codemode_rank") {
      if ((await this.namespace()) !== "owner") {
        return { kind: "codemode_rank", ranked: 0, settledAt: job.now };
      }
      const settled = await settleCodemodeRank(this.database, job.now);
      this.codemodeWeightsEpoch++;
      this.codemodeWeightsCache = settled.weights;
      this.codemodeWeightsLoaded = true;
      return settled.report;
    }
    await this.deliveryHost.syncDeliveries(); if (job.kind === "retention") await this.collectAssets();
    const config = threadOpsSettings((await this.env.REGISTRY.getByName("main").opsSettings()).value, await this.namespace());
    if (job.kind === "consolidate" && !config.consolidate) return { kind: "consolidate", status: "skipped" };
    const complete = job.kind === "consolidate" ? this.consolidateComplete : this.complete;
    return runMaintenanceJob(job.kind, { db: this.database, kv: this.ctx.storage, mind: this.env.MIND.getByName("main"), complete, config, now: job.now });
  }
  private async sessionGeneration() { return (await this.database.get<{ generation: number }>("SELECT generation FROM session_state WHERE id=1"))?.generation ?? 0; }
  private async recoverSessionReset(root: Conversation): Promise<void> {
    for (const cmd of await this.database.all<{ request_id: string; generation: number; label: string; at: number }>("SELECT * FROM session_resets WHERE status='pending' ORDER BY generation")) {
      await root.submit({ type: "write", requestId: "admin-reset:" + cmd.request_id, entry: { kind: "pi.reset", head: "self", data: { label: cmd.label, at: cmd.at, generation: cmd.generation } } }, context);
      await this.database.run("UPDATE session_resets SET status='done' WHERE request_id=?", cmd.request_id);
    }
  }
  async resetSession(thread: string, requestId: string, label: string): Promise<{ status: "reset"; generation: number } | { error: "busy" | "request_conflict" }> {
    return this.onAlarm(() => this.serial(async () => {
      await this.initialize(); await this.bindNamespace(thread);
      const normalized = label.trim() || "已归档会话", prev = await this.database.get<{ generation: number; label: string }>("SELECT * FROM session_resets WHERE request_id=?", requestId);
      if (prev && prev.label !== normalized) return { error: "request_conflict" };
      const runtime = await this.open(); if (prev) { await this.recoverSessionReset(runtime.root); return { status: "reset", generation: prev.generation }; }
      if (!await this.idle(runtime) || await this.database.get("SELECT 1 FROM inbound WHERE status='queued' AND revoked=0 LIMIT 1")) return { error: "busy" };
      const gen = await this.sessionGeneration();
      await this.env.BRIDGE.getByName("napcat").cancelQueued({ thread, generation: gen });
      await Promise.all((await this.subagents.list()).filter(i => i.status === "running").map(i => this.subagents.cancel(i.id)));
      await Promise.all([this.cancelPrewarms(), this.ctx.storage.delete(ACTIVE_WORKSPACE_KEY)]);
      await this.database.transaction(async tx => {
        const msgFloor = (await tx.get<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM messages"))?.id ?? 0;
        await tx.run("INSERT INTO session_resets (request_id, generation, label, at, status, message_id_floor) VALUES (?,?,?,?,'pending',?)", requestId, gen + 1, normalized, Date.now(), msgFloor);
        await tx.run("UPDATE session_state SET generation=? WHERE id=1", gen + 1);
      });
      await this.recoverSessionReset(runtime.root); await this.audit("session_reset", { requestId, generation: gen + 1 });
      notifyAdmin(this.env, this.ctx, { topics: ["chat", "subagents"], thread, actor: "thread" });
      return { status: "reset", generation: gen + 1 };
    }));
  }
  async compactSession(thread: string, instructions?: string): Promise<{ status: "started"; taskId: number } | { error: "busy" }> {
    return this.onAlarm(() => this.serial(async () => {
      await this.initialize(); await this.bindNamespace(thread);
      const runtime = await this.open(), { root, harness } = runtime, live = await harness.snapshot(LiveDoc, root.id, context);
      if (live?.compactions?.length || this.switchCompacting) return { error: "busy" as const };
      const desired = await this.loadSettings(true).then(s => s.model, () => runtime.selection);
      if (!sameSelection(desired, runtime.selection) && await this.idle(runtime) && !await isModelCallable(this.models(), runtime.selection)) { await root.configure(modelChange(desired), context); runtime.selection = desired; }
      if (await this.idle(runtime)) runtime.clearTraceBinding();
      const task = await withTraceInput(`compact:${crypto.randomUUID()}`, () => root.compact(instructions, context));
      notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread, actor: "thread" });
      this.ctx.waitUntil(harness.waitForTask(task, context).then(async r => {
        if (!sameSelection(desired, runtime.selection) && await this.idle(runtime)) { await root.configure(modelChange(desired), context); runtime.selection = desired; }
        await this.audit("session_compact", { taskId: Number(task), status: r.state.status });
      }).catch(() => {}).finally(() => {
        notifyAdmin(this.env, this.ctx, { topics: ["chat"], thread, actor: "thread" });
      }));
      return { status: "started" as const, taskId: Number(task) };
    }));
  }
  async stop(): Promise<{ stopped: boolean }> {
    await this.initialize();
    await this.database.transaction(async tx => {
      await tx.run("UPDATE inbound SET revoked=1 WHERE revoked=0");
      await tx.run("UPDATE subagents SET revoked=1 WHERE revoked=0");
    });
    for (const key of [...this.peerWaiters.keys()]) this.wakePeerKey(key);
    const children = (await this.subagents.list()).filter(c => c.status === "running"); await Promise.all(children.map(c => this.subagents.cancel(c.id)));
    this.ctx.waitUntil(this.cancelPrewarms().catch(() => {}));
    if (!await this.database.get("SELECT 1 FROM inbound WHERE status='queued' LIMIT 1")) {
      const nsIdle = await this.namespace();
      if (nsIdle && children.length > 0) notifyAdmin(this.env, this.ctx, { topics: ["chat", "subagents"], thread: nsIdle, actor: "thread" });
      return { stopped: children.length > 0 };
    }
    const idle = await this.onAlarm(() => this.serial(async () => {
      for (const row of await this.database.all<{ message_id: string }>("UPDATE inbound SET status='failed' WHERE status='queued' AND when_busy IS NULL AND revoked=1 RETURNING message_id")) this.track(row.message_id, undefined);
      return { completion: (await this.open()).root.abort(context) };
    }));
    this.ctx.waitUntil(idle.completion); const ns = await this.namespace();
    if (ns) {
      if (this.runtime) await this.runtime.then(r => { r.clearTraceBinding(); return r.flushTelemetry(); }).catch(() => {});
      this.ctx.waitUntil(this.env.REQUESTS.getByName("main").settleRunningTools(ns, "thread", undefined, "aborted", Date.now()).catch(() => {}));
      notifyAdmin(this.env, this.ctx, { topics: ["chat", "subagents"], thread: ns, actor: "thread" });
    }
    await Promise.race([idle.completion, scheduler.wait(2000)]); return { stopped: true };
  }
  private async collectAssets(): Promise<void> {
    const ns = await this.namespace(); if (!ns) return;
    await this.env.SANDBOX.getByName(ns).gc({ dryRun: false, batchSize: 100 });
    const resources = await this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").maintenancePage(ns, await this.ctx.storage.get<string>("asset-gc-resource"));
    for (const r of resources.resources) if (r.name !== ns) await this.env.SANDBOX.getByName(r.name).gc({ dryRun: false, batchSize: 100 });
    if (resources.cursor) await this.ctx.storage.put("asset-gc-resource", resources.cursor); else await this.ctx.storage.delete("asset-gc-resource");
    if (ns === "owner") {
      const res = await gcMediaTickets(this.env.ASSETS, { limit: 1000, cursor: await this.ctx.storage.get<string>("asset-gc-tickets") });
      if (res.cursor) await this.ctx.storage.put("asset-gc-tickets", res.cursor); else await this.ctx.storage.delete("asset-gc-tickets");
    }
  }
  refreshMcp(...args: Parameters<McpAdmin["refreshMcp"]>) { return this.mcpAdmin.refreshMcp(...args); }
  recordMcpChange(...args: Parameters<McpAdmin["recordMcpChange"]>) { return this.mcpAdmin.recordMcpChange(...args); }
  private completeWith(defaultEffort: ThinkingLevel): ExtractComplete {
    return async (prompt, signal) => {
      const s = await this.loadSettings(), envModel = this.env.MEMORY_EXTRACT_MODEL?.trim(), sel = envModel ? { provider: s.model.provider, id: envModel } : s.backgroundModel ?? s.subagentModel ?? s.model;
      signal.throwIfAborted();
      return directComplete(
        captureModels(this.models(), this.env, this.ctx, { thread: await this.namespace(), actor: "thread", purpose: "background" }),
        sel.provider,
        sel.id,
        sel.reasoningEffort ?? defaultEffort,
      )(prompt, signal);
    };
  }
  private readonly complete: ExtractComplete = this.completeWith("low");
  private readonly consolidateComplete: ExtractComplete = this.completeWith("high");
  private async loadToolPolicy(fresh = false): Promise<ToolPolicyConfig> {
    let cache = this.toolPolicyCache;
    if (fresh || !cache || Date.now() - cache.at >= TOOL_POLICY_TTL_MS) {
      const load = this.env.REGISTRY.getByName("main").toolPolicy().then(r => r.value, () => DEFAULT_TOOL_POLICY);
      cache = this.toolPolicyCache = { at: Date.now(), load };
      load.catch(() => { if (this.toolPolicyCache?.load === load) this.toolPolicyCache = undefined; });
    }
    return cache.load;
  }
  private async loadSettings(fresh = false): Promise<Settings> {
    let cache = this.settingsCache;
    if (fresh || !cache || Date.now() - cache.at >= SETTINGS_TTL_MS) {
      const load: Promise<Settings> = this.env.REGISTRY.getByName("main").executionSettings().then(s => { if (this.settingsCache && this.settingsCache.load !== load) return this.settingsCache.load; this.catalogs = hydrateCatalogs(s); return effectiveSettings(this.env, s.overrides); });
      cache = this.settingsCache = { at: Date.now(), load }; load.catch(() => { if (this.settingsCache?.load === load) this.settingsCache = undefined; });
    }
    return cache.load;
  }
  private async extractor(ns: string): Promise<MemoryExtractor> {
    let enabled = false;
    if (ns === "owner") try { enabled = (await this.loadSettings()).extractNamespaces.includes("owner"); } catch {}
    return new MemoryExtractor(this.database, this.env, () => this.env.MIND.getByName("main"), this.complete, () => enabled);
  }
}
