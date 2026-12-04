import { assertNoCredentials, childAddress, fingerprint, type AgentMessage, type AgentReceipt, type AgentSend } from "./communication/model";
import { importFiles, incomingText, proves, reserveAgent, sendAgent, verifyMessage, type AgentTicket } from "./communication/service";
import { McpAdmin } from "./mcp/admin";
import { openThreadRuntime, applyToolProfile, type Runtime } from "./thread/runtime";
import { isWeb, isWebAdmin, profileOf, targetOf, type InboundRow, type ToolProfile } from "./thread/model";
import { sandboxFailure, sandboxPath, SCRATCH_ROOT, workPath } from "./sandbox/client";
import type { WorkspaceOperation } from "./sandbox/workspace";
import { decodeFileRead } from "./sandbox/read";
import { ProjectionPublisher, observeWrites } from "./requests/projection";
import { MCP_POLICY_SCHEMA } from "./mcp/policy";
import { createWorkspaceAdminApi, type WorkspaceAdminApi, type WorkspaceMergeInput } from "./sandbox/admin";
import type { Delivery, DeliverySource } from "./delivery";
import { MediaRepository, gcMediaTickets, type AssetRef } from "./media/repository";
import { type McpAuthority, type McpToolSelection } from "./mcp/access";
import type { SubagentCodingOperation, SubagentCapabilityHost } from "./mcp/delegated";
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Static } from "typebox";
import { InboxDoc, LiveDoc, type Harness, type Conversation, type SettledSubmissionRecord, type Submission } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { Env } from "./env";
import { withTraceInput } from "./requests/pi-telemetry";
import { inboundKey, ownerIds, scopeOf, type InboundInput, type Target, type TurnKind } from "./policy";
import { threadOpsSettings, effectiveSettings, replyGuardEnabled, type ModelSelection, type Settings } from "./settings";
import { attachTurnContext, escapeTurnContextTags, EVENT_TURN_IDENTITY, formatTurnTime, renderTurnContext, subagentTurnIdentity, turnIdentity } from "./prompt";
import { MESSAGE_SCHEMA, markMessageRecalled, recordMessage, recall, withReplyContext, type RecallOptions } from "./context";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { ModelAlarm, hydrateCatalogs, modelChange, modelEgressDiagnostics, openModels, planSwitchCompaction, remoteCredentials, sameSelection, type ProviderCatalogs } from "./models";
import { captureModels } from "./requests/capture";
import { classifyError, logDiag } from "./shared/diagnostics";
import { safeClip } from "./shared/redact";
import { MEMORY_SCHEMA, MemoryStore, MemoryStoreError } from "./memory/store";
import { containsSecret } from "./memory/secrets";
import { renderCommitmentsSection } from "./memory/render";
import type { MemoryEditor, MemoryInput, Profile } from "./memory/types";
import { searchMemory, type MemoryBinding } from "./memory/tools";
import type { memoryParameters } from "./memory/contracts";
import { MemoryExtractor, directComplete, EXTRACT_ALARM_DELAY_MS, type ExtractComplete } from "./memory/extractor";
import { runMaintenanceJob, type MaintenanceJob, type MaintenanceReport } from "./maintenance";
import { runConsolidate, synthesizeProfile } from "./maintenance/consolidate";
import { MCP_CATALOG_SCHEMA } from "./mcp/catalog";
import type { ScheduleAccess } from "./schedule/tools";
import { parseScheduleInputKey } from "./schedule/run";
import type { EventRunStatus } from "./events/model";
import { SkillCatalog } from "./skills";
import { executeResolvedSkillBash, jsonToolResult, skillRuntimeErrorCode } from "./skill-runtime/tools";
import { formatTurnStepsContext, loadActiveThreadSteps } from "./tools/steps";
import { ParentSubagents, SUBAGENT_SCHEMA, type SubagentCaller, type SubagentOrigin } from "./subagent/parent";
import { subagentName, RETENTION_MS, type SubagentIdentity, type ParentSubagentStatus, type SubagentReport } from "./subagent/model";
import { SandboxTasks, SANDBOX_TASK_SCHEMA, type SandboxTask, type SandboxSubject } from "./sandbox/task-access";
import {
  MISSION_SCHEMA, MissionStore, canUseSkillRuntime, canDeliverCrossScope, canMessageChild, canOrchestrateSubagents, canUseCoding, canUseSteps, type PolicyPrincipal,
} from "./auth/policy";

const context = BACKGROUND_CONTEXT;
type TurnResult = { status: "done" | "failed" };
type Admission = { completion: Promise<TurnResult> };
const AGENT_WAKE = "agent_wake";
const RUNTIME_WAKE = "runtime_wake";
const RECOVERY_MS = 65_000;
const SETTINGS_TTL_MS = 60_000;

export class ThreadDO extends DurableObject<Env> {
  private readonly modelAlarm = new ModelAlarm(this.ctx);
  private readonly projection = new ProjectionPublisher(this.ctx, this.env, async () => { const ns = await this.namespace(); return ns ? "thread:" + ns : ""; }, at => this.wakeBy(at));
  private readonly observedStorage = observeWrites(this.ctx.storage, () => this.projection.changed());
  private readonly database = new DurableObjectSqliteDatabase(this.observedStorage);
  private readonly sandboxTasks = new SandboxTasks(this.database);
  private readonly missions = new MissionStore(this.database);
  private initialized?: Promise<void>;
  private catalogs: ProviderCatalogs = {};
  private modelsCache?: MutableModels;
  private runtime?: Promise<Runtime>;
  private admissions: Promise<void> = Promise.resolve();
  private settingsCache?: { at: number; load: Promise<Settings> };
  private readonly waiters = new Map<string, (admission: Admission | undefined) => void>();
  private readonly settling = new Map<string, Admission>();
  private readonly alarmCommands: (() => Promise<void>)[] = [];
  private runtimeStarted = false;
  private extracting?: Promise<void>;
  private selfHealingProfile?: Promise<void>;
  private selfHealRerun = false;
  private idleWait?: Promise<void>;
  private switchCompacting?: Promise<void>;
  private readonly skills = new SkillCatalog(() => this.env.REGISTRY.getByName("main"));
  private readonly subagents = new ParentSubagents({ db: this.database, env: this.env, ctx: this.ctx, thread: () => this.namespace(),
    communicate: (to, text, seed, identity, ticket, childModel, childSteer) =>
      this.sendAgentMessage({ to, text, ...(childModel ? { childModel } : {}), ...(childSteer ? { childSteer: true as const } : {}) }, seed, undefined, identity, ticket),
    reserveCommunication: (args, seed, at, generation) => this.reserveAgentMessage(args, seed, at, generation),
    wake: input => this.queueInput(input), wakeBy: at => this.wakeBy(at), audit: (kind, detail) => this.audit(kind, detail) });

  private readonly mcpAdmin = new McpAdmin({
    env: this.env, initialize: () => this.initialize(),
    prepare: async scope => { await this.initialize(); await this.bindNamespace(scope); }, open: async () => (await this.open()).mcp,
    generation: () => this.sessionGeneration(), currentAuthority: original => this.currentMcpAuthority(original),
    publish: () => this.projection.flush(), audit: (kind, detail) => this.audit(kind, detail),
  });

  private initialize(): Promise<void> {
    return this.initialized ??= this.database.transaction(async tx => {
      await tx.exec(`
        CREATE TABLE IF NOT EXISTS inbound (
          message_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, text TEXT NOT NULL,
          received_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('queued', 'done', 'failed'))
        );
        CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, message_id TEXT NOT NULL, text TEXT NOT NULL, sent_at INTEGER NOT NULL);
        ${MESSAGE_SCHEMA}
        ${MEMORY_SCHEMA}
        ${MCP_CATALOG_SCHEMA}
        ${MCP_POLICY_SCHEMA}
        ${SUBAGENT_SCHEMA}
        ${SANDBOX_TASK_SCHEMA}
        ${MISSION_SCHEMA}
        CREATE TABLE IF NOT EXISTS session_state (id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL);
        INSERT OR IGNORE INTO session_state VALUES (1,0);
        CREATE TABLE IF NOT EXISTS session_resets (request_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, label TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS outgoing_intents(id TEXT PRIMARY KEY,input_id TEXT NOT NULL,target_json TEXT NOT NULL,text TEXT NOT NULL,assets_json TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS web_outputs (id TEXT PRIMARY KEY, input_id TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
      `);
      // 已部署的 P0 表与 submission.requestId 必须保留，新增列用默认值兼容旧回合恢复。
      const columns = await tx.all<{ name: string }>("PRAGMA table_info(inbound)");
      for (const [name, definition] of Object.entries({
        chat_kind: "TEXT NOT NULL DEFAULT 'private'", chat_id: "TEXT NOT NULL DEFAULT ''",
        nickname: "TEXT NOT NULL DEFAULT ''", self_id: "TEXT NOT NULL DEFAULT ''",
        scope_name: "TEXT NOT NULL DEFAULT ''", platform_message_id: "TEXT NOT NULL DEFAULT ''", when_busy: "TEXT", turn_id: "TEXT",
        persona_text: "TEXT", session_generation: "INTEGER NOT NULL DEFAULT 0", kind: "TEXT NOT NULL DEFAULT 'message'", reply_channel: "TEXT NOT NULL DEFAULT 'qq'",
        admitted_at: "INTEGER", agent_from: "TEXT", agent_hash: "TEXT", agent_files: "TEXT", agent_authority: "TEXT", mission_id: "TEXT", turn_context: "TEXT",
      })) if (!columns.some(column => column.name === name)) await tx.exec(`ALTER TABLE inbound ADD COLUMN ${name} ${definition}`);
      const outboxColumns = await tx.all<{ name: string }>("PRAGMA table_info(outbox)");
      const subagentColumns = await tx.all<{ name: string }>("PRAGMA table_info(subagents)");
      if (!subagentColumns.some(c => c.name === "summary")) await tx.exec("ALTER TABLE subagents ADD COLUMN summary TEXT");
      if (!subagentColumns.some(c => c.name === "mission_id")) await tx.exec("ALTER TABLE subagents ADD COLUMN mission_id TEXT");
      if (!outboxColumns.some(column => column.name === "turn_id")) await tx.exec("ALTER TABLE outbox ADD COLUMN turn_id TEXT");
      if (!outboxColumns.some(column => column.name === "delivery_id")) await tx.exec("ALTER TABLE outbox ADD COLUMN delivery_id TEXT");
      await tx.exec("CREATE UNIQUE INDEX IF NOT EXISTS outbox_delivery ON outbox(delivery_id)");
      if (!(await tx.all<{name:string}>("PRAGMA table_info(web_outputs)")).some(c=>c.name==="assets_json")) await tx.exec("ALTER TABLE web_outputs ADD COLUMN assets_json TEXT NOT NULL DEFAULT '[]'");
      // 跟进输入会并入同一 Pi run、共用 turn_id；定时运行的发送条数只能按输入计。
      if (!outboxColumns.some(column => column.name === "input_id")) await tx.exec("ALTER TABLE outbox ADD COLUMN input_id TEXT");
      await tx.exec("CREATE INDEX IF NOT EXISTS outgoing_intents_input ON outgoing_intents(input_id)");
      await tx.exec("CREATE INDEX IF NOT EXISTS inbound_turn ON inbound(turn_id); CREATE INDEX IF NOT EXISTS outbox_turn ON outbox(turn_id)");
      await tx.exec("CREATE INDEX IF NOT EXISTS inbound_platform ON inbound(platform_message_id,user_id,chat_kind,chat_id); CREATE INDEX IF NOT EXISTS outbox_message ON outbox(message_id)");
      await tx.run("UPDATE inbound SET chat_id = user_id WHERE chat_id = ''");
      await tx.run("UPDATE inbound SET platform_message_id = message_id WHERE platform_message_id = ''");
    }).then(async () => {
      this.projection.install();
    });
  }

  async syncAdminView(thread: string): Promise<void> {
    await this.initialize();
    await this.bindNamespace(thread);
    this.projection.install();
    await this.projection.flush();
    if (this.projection.retryAt !== undefined) throw new Error("view_sync_failed");
    for (const {id} of await this.database.all<{id:string}>("SELECT id FROM subagents WHERE ended_at IS NULL OR ended_at>?", Date.now() - RETENTION_MS)) {
      await this.env.SUBAGENT.getByName(subagentName(await this.namespace(), id)).syncAdminView();
    }
  }

  private targetThread(target: Target): string {
    return target.kind === "private" && ownerIds(this.env).includes(target.userId) ? "owner" : scopeOf(target);
  }

  async ingest(input: InboundInput): Promise<{ repliedToSelf: boolean }> {
    await this.initialize();
    // 汇报来自本线程自己派出的子 agent，命名空间在派出时已绑定；userId 可能为空（基础权限），不能按它重算命名空间。
    if (input.kind === "subagent") return { repliedToSelf: false };
    const ns = this.targetThread(input.target);
    if (input.kind === "event" && ns !== "owner") throw new Error("event input must bind the owner thread");
    await this.bindNamespace(ns);
    // 定时与事件等非聊天输入不进消息库，qq_context 与记忆抽取只看到真实聊天。
    if ((input.kind ?? "message") === "message") await this.database.transaction(tx => recordMessage(tx, input));
    const replied = input.replyToId === null ? undefined
      : await this.database.get("SELECT 1 FROM messages WHERE scope = ? AND message_id = ? AND is_self = 1", scopeOf(input.target), input.replyToId);
    return { repliedToSelf: replied !== undefined };
  }

  private open(): Promise<Runtime> {
    return this.runtime ??= this.openRuntime().catch(error => {
      this.runtime = undefined;
      throw error;
    });
  }

  private async currentInput(harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], callContext: Context): Promise<InboundRow | undefined> {
    const live = await read.snapshot(LiveDoc, conversationId, callContext);
    // Pi 的 run.taskId 会随工具续轮变化；首条输入 id 在续轮和插话期间稳定，作为宿主回合键。
    if (live?.run) {
      const keys: string[] = [];
      for (const id of live.run.inputs) {
        const record = await (await harness.submission(id, callContext))?.status(callContext);
        if (record?.requestId) keys.push(record.requestId);
      }
      const turnId = `turn:${live.run.inputs[0]}`;
      await this.database.transaction(async tx => {
        for (const key of keys) await tx.run("UPDATE inbound SET turn_id = ? WHERE message_id = ?", turnId, key);
      });
    }
    const inputId = live?.run?.inputs.at(-1);
    const handle = inputId ? await harness.submission(inputId, callContext) : undefined;
    const submission = await handle?.status(callContext);
    return submission?.requestId ? this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id = ?", submission.requestId) : undefined;
  }

  private async currentRunInputId(harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], callContext: Context): Promise<string | undefined> {
    const live = await read.snapshot(LiveDoc, conversationId, callContext);
    const firstId = live?.run?.inputs[0];
    const handle = firstId ? await harness.submission(firstId, callContext) : undefined;
    const submission = await handle?.status(callContext);
    return submission?.requestId;
  }

  // 回合与记忆抽取共用一个 Models；OAuth 凭据经 Registry 读写，刷新也在 Registry 的锁里串行。
  private models(): MutableModels {
    return this.modelsCache ??= openModels(this.env, remoteCredentials(() => this.env.REGISTRY.getByName("main")), this.modelAlarm.fetch, () => this.catalogs);
  }

  private async openRuntime(): Promise<Runtime> {
    await this.initialize();
    return openThreadRuntime({
      env: this.env, ctx: this.ctx, observedStorage: this.observedStorage, database: this.database, skills: this.skills, subagents: this.subagents,
      namespace: () => this.namespace(), models: () => this.models(), modelFetch: this.modelAlarm.fetch, loadSettings: fresh => this.loadSettings(fresh),
      installProjection: () => this.projection.install(), currentInput: (harness, read, id, context) => this.currentInput(harness, read, id, context),
      currentRunInputId: (harness, read, id, context) => this.currentRunInputId(harness, read, id, context),
      prepareTurnContexts: (harness, read, id, context) => this.prepareTurnContexts(harness, read, id, context),
      injectTurnContexts: (id, messages) => this.injectTurnContexts(id, messages),
      memoryBinding: (input, ns) => this.memoryBinding(input, ns), sessionGeneration: () => this.sessionGeneration(),
      agentSend: (input, args, seed, ticket) => this.sendAgentMessage(args, seed, input, undefined, ticket),
      agentReserve: async (input, args, seed, at) => {
        if (input.session_generation !== await this.sessionGeneration()) throw new Error("agent_session_revoked");
        await this.narrowAgentRecipient(args, input);
        return this.reserveAgentMessage(args, seed, at, input.session_generation);
      },
      exportAgentFile: async (input, path, scope, name) => {
        const file = await this.readAgentBlob(input, path);
        assertNoCredentials(new TextDecoder().decode(file.bytes), path);
        assertNoCredentials("", name);
        return new MediaRepository({ bucket: this.env.ASSETS, scope }).put({ ...file, name: name ?? file.name });
      },
      readAgentFile: async (input, path, options) => decodeFileRead((await this.readAgentBlob(input, path)).bytes, options),
      ownerTurnKind: input => this.ownerTurnKind(input), sandboxTaskForInput: input => this.sandboxTaskForInput(input),
      policyPrincipal: input => this.resolvePolicyPrincipal(input),
      subagentCaller: (input, selection) => this.subagentCaller(input, selection), scheduleAccess: input => this.scheduleAccess(input),
      mcpAuthority: input => this.mcpAuthority(input), deliver: (input, text, outputId, options) => this.deliver(input, text, outputId, options),
      syncSelfModel: async () => {
        // 仅刷新本线程设置与动态目录缓存；运行中的回合继续用原模型收尾，新模型在 pump() 的空闲边界生效。
        await this.loadSettings(true);
      },
      scheduleProfileSelfHeal: ns => this.scheduleProfileSelfHeal(ns),
      audit: (kind, detail) => this.audit(kind, detail), runtimeWake: wake => this.runtimeWake(wake),
      closed: () => { this.runtime = undefined; this.runtimeStarted = false; },
    });
  }

  /** 网页默认只写本线程 web_outputs；仅直接人类管理员显式指定 target 时走 Bridge 稳定意图投递到授权 QQ 会话。 */
  private async deliver(input: InboundRow, text: string, outputId: string, options: { target?: Target; attachments?: AssetRef[] } = {}): Promise<{ status: string; message_id?: string; reason?: string }> {
    if (input.kind === "agent") assertNoCredentials(text);
    if (input.session_generation !== await this.sessionGeneration()) return { status: "rejected", reason: "session_generation_revoked" };
    if (isWeb(input)) {
      if (!options.target) {
        await this.database.run("INSERT OR IGNORE INTO web_outputs(id,input_id,text,at,assets_json) VALUES(?,?,?,?,?)", outputId, input.message_id, text, Date.now(), JSON.stringify(options.attachments ?? []));
        return { status: "sent", message_id: outputId };
      }
      if (input.kind !== "message" || !isWebAdmin(input)) return { status: "rejected", reason: "web_reply_only" };
    }
    const thread = await this.namespace(), target = options.target ?? targetOf(input), id = thread + ":" + input.session_generation + ":" + outputId;
    const source = { thread, inputId: input.message_id, generation: input.session_generation, scope: scopeOf(targetOf(input)) };
    if (!/^(group|private):[1-9][0-9]{0,19}$/.test(source.scope) || !await this.validateDeliverySource(source, target)) return { status: "rejected", reason: "send_denied" };
    // 同一 SQL 写入同时预留名额，避免并发工具调用越限；稳定 id 重试仍读取原意图。
    const agentTurn = input.kind === "agent" && (await this.resolvePolicyPrincipal(input))?.domain === "external_untrusted";
    const withinBudget = agentTurn ? ` WHERE (SELECT COUNT(*) FROM outgoing_intents WHERE input_id IN
      (SELECT message_id FROM inbound WHERE message_id=? OR (kind='agent' AND turn_id=? AND session_generation=?))) < 2` : "";
    await this.database.run("INSERT OR IGNORE INTO outgoing_intents(id,input_id,target_json,text,assets_json,state,created_at) SELECT ?,?,?,?,?,'queued',?" + withinBudget,
      id, input.message_id, JSON.stringify(target), text, JSON.stringify(options.attachments ?? []), Date.now(),
      ...(agentTurn ? [input.message_id, input.turn_id, input.session_generation] : []));
    const operation = await this.database.get<{created_at:number}>("SELECT created_at FROM outgoing_intents WHERE id=?",id);
    if (!operation && agentTurn) return { status: "rejected", reason: "agent_turn_send_limit" };
    if(!operation)throw new Error("delivery_missing");
    const bridge = this.env.BRIDGE.getByName("napcat");
    let receipt: Delivery | undefined;
    try {
      receipt = await bridge.deliver({ id, operationAt: operation.created_at,
        runId: thread + ":" + (input.turn_id ?? input.message_id), target, text, source, attachments: options.attachments,
        ...(target.kind === "group" && !isWeb(input) && input.kind === "message" && scopeOf(target) === source.scope ? { atUserId: input.user_id } : {}) });
    } catch (error) {
      receipt = await bridge.delivery(id).catch(() => undefined);
      if (!receipt) throw error;
    }
    await this.projectDelivery(receipt);
    return { status: receipt.state, ...(receipt.messageId ? { message_id: receipt.messageId } : {}), ...(receipt.error ? { reason: receipt.error } : {}) };
  }

  async validateDeliverySource(source: DeliverySource, target: Target): Promise<boolean> {
    await this.initialize();
    if (source.thread !== await this.namespace() || source.generation !== await this.sessionGeneration()) return false;
    const input = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", source.inputId);
    if (!input || input.session_generation !== source.generation || source.scope !== scopeOf(targetOf(input))) return false;
    if (isWeb(input)) {
      const principal = await this.resolvePolicyPrincipal(input);
      return !!principal?.admin && canDeliverCrossScope(principal) && (principal.owner || scopeOf(target) === source.scope);
    }
    if (input.user_id === input.self_id) return false;
    if (input.kind === "agent") return scopeOf(target) === source.scope && !!await this.outgoingSelfId(this.database, input);
    if (scopeOf(target) === source.scope) return true;
    return input.kind === "message" && this.env.REGISTRY.getByName("main").canAccess({ user: "qq:" + input.user_id, cap: "send", scope: source.scope, target: "qq:" + scopeOf(target) });
  }

  // 新回合在接收时固定机器人身份；旧版已入箱的回合只查当时绑定的同代次记录。
  private async outgoingSelfId(db: Pick<DurableObjectSqliteDatabase, "get">, input: InboundRow) {
    if (input.kind !== "agent" || input.self_id !== "agent") return input.self_id;
    return (await db.get<{ self_id: string }>("SELECT self_id FROM inbound WHERE message_id=? AND session_generation=? AND kind='message'",
      input.agent_authority ?? null, input.session_generation))?.self_id;
  }

  private async projectDelivery(receipt: Delivery): Promise<void> {
    const currentNs = await this.namespace();
    let crossTarget: { ns: string; message: InboundInput } | undefined;
    await this.database.transaction(async tx => {
      const pending = await tx.get<{ input_id: string; target_json: string; text: string; assets_json: string }>("SELECT * FROM outgoing_intents WHERE id=?", receipt.id);
      if (!pending) return;
      await tx.run("UPDATE outgoing_intents SET state=? WHERE id=?", receipt.state, receipt.id);
      if (receipt.state !== "sent") return;
      const input = await tx.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", pending.input_id);
      if (!input || await tx.get("SELECT 1 FROM outbox WHERE delivery_id=?", receipt.id)) return;
      await tx.run("INSERT INTO outbox(message_id,text,sent_at,turn_id,input_id,delivery_id) VALUES(?,?,?,?,?,?)", receipt.messageId ?? "", pending.text, receipt.updatedAt, input.turn_id, input.message_id, receipt.id);
      const target: Target = JSON.parse(pending.target_json);
      if (!receipt.messageId) return;
      const selfId = receipt.senderId || await this.outgoingSelfId(tx, input);
      if (!selfId) return;
      const targetNs = this.targetThread(target);
      const sameScope = scopeOf(target) === scopeOf(targetOf(input));
      const selfMessage: InboundInput = {
        messageId: receipt.messageId, selfId, userId: selfId,
        nickname: "机器人", target, text: pending.text || "[附件]", routeText: pending.text, time: Math.floor(receipt.updatedAt / 1000),
        mentionedSelf: false, replyToId: !isWeb(input) && input.kind === "message" && sameScope ? input.platform_message_id : null,
        imageCount: 0, ...(sameScope && input.scope_name ? { scopeName: input.scope_name } : {}),
      };
      if (targetNs === currentNs) await recordMessage(tx, selfMessage, true);
      else crossTarget = { ns: targetNs, message: selfMessage };
    });
    const targetCopy = crossTarget as { ns: string; message: InboundInput } | undefined;
    if (targetCopy) {
      this.ctx.waitUntil(this.env.THREAD.getByName(targetCopy.ns).ingest(targetCopy.message).catch(error => {
        logDiag(this.env, this.ctx, { event: "cross_thread_self_ingest_failed", thread: currentNs, error, detail: { target: targetCopy.ns } });
      }));
    }
  }

  async syncDeliveries(): Promise<void> {
    await this.initialize();
    for (const row of await this.database.all<{ id: string }>("SELECT id FROM outgoing_intents WHERE state IN ('queued','sending','unknown') ORDER BY rowid LIMIT 10")) {
      const receipt = await this.env.BRIDGE.getByName("napcat").delivery(row.id);
      if (receipt) await this.projectDelivery(receipt);
    }
  }

  async markRecalled(scope: string, messageId: string): Promise<void> {
    await this.initialize();
    const ns = await this.namespace();
    if (scope !== ns && !(ns === "owner" && scope.startsWith("private:") && ownerIds(this.env).includes(scope.slice(8)))) return;
    await markMessageRecalled(this.database, scope, messageId);
  }

  private audit(kind: string, detail: object): Promise<unknown> {
    return this.database.run("INSERT INTO events(at, kind, detail) VALUES (?, ?, ?)", Date.now(), kind, JSON.stringify(detail));
  }

  private async prepareTurnContexts(harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], callContext: Context): Promise<void> {
    const live = await read.snapshot(LiveDoc, conversationId, callContext);
    if (!live?.run?.inputs.length) return;
    const keys: string[] = [];
    for (const id of live.run.inputs) {
      const record = await (await harness.submission(id, callContext))?.status(callContext);
      if (record?.requestId) keys.push(record.requestId);
    }
    if (!keys.length) return;
    const turnId = `turn:${live.run.inputs[0]}`;
    await this.database.transaction(async tx => {
      for (const key of keys) await tx.run("UPDATE inbound SET turn_id = ? WHERE message_id = ?", turnId, key);
    });
    for (const key of keys) {
      const row = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id = ?", key);
      if (!row || row.turn_context !== null) continue;
      const block = renderTurnContext(await this.turnContextSections(row));
      await this.database.run("UPDATE inbound SET turn_context = ? WHERE message_id = ? AND turn_context IS NULL", block, key);
    }
  }

  private async injectTurnContexts(conversationId: Conversation["id"], messages: readonly Message[]): Promise<{ messages: readonly Message[] } | undefined> {
    const userTimestamps: number[] = [];
    for (const message of messages) {
      if (message.role === "user") userTimestamps.push(message.timestamp);
    }
    if (!userTimestamps.length) return undefined;
    const minTs = Math.min(...userTimestamps);
    const maxTs = Math.max(...userTimestamps);
    const rows = await this.database.all<{ ts: number; content: string | null; content_type: string | null; turn_context: string }>(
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

  private async turnContextSections(row: InboundRow): Promise<{ key: string; value?: string }[]> {
    const ns = await this.namespace();
    const owners = ownerIds(this.env);
    const principal = await this.resolvePolicyPrincipal(row, { readOnly: true });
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
      const remindSend = row.kind === "message" && replyGuardEnabled(await this.loadSettings(), this.env);
      identity = isWeb(row)
        ? "本回合来自已通过管理口令认证的网页管理员（管理台网页入口），当前会话：" + ns + "；管理员权限只作用于本会话范围。" + (remindSend ? "直接输出文字对方不可见，需要回复时请调用 send_message。" : "")
        : turnIdentity({ userId: row.user_id, nickname: row.nickname, target: targetOf(row), scopeName: row.scope_name }, owners.includes(row.user_id), remindSend);
    }
    const time = formatTurnTime(row.received_at);
    const commitments = await renderCommitmentsSection(new MemoryStore(this.database, ns, undefined, owners));
    const generation = await this.sessionGeneration();
    const activeSteps = principal && canUseSteps(principal) && row.session_generation === generation
      ? await loadActiveThreadSteps(this.ctx.storage, generation)
      : undefined;
    const steps = activeSteps ? formatTurnStepsContext(activeSteps) : undefined;
    return [
      { key: "turn-identity", value: identity },
      { key: "time", value: time },
      { key: "commitments", value: commitments },
      { key: "turn-steps", value: steps },
    ];
  }

  private async admit({ harness, root, mcp, syncSchedule }: Runtime, row: InboundRow): Promise<Submission> {
    await syncSchedule(isWebAdmin(row) || row.kind === "schedule");
    if (mcp) await mcp.syncConfig(await this.env.REGISTRY.getByName("main").mcpConfig(await this.namespace()));
    if (row.persona_text === null) await this.database.run("UPDATE inbound SET persona_text=? WHERE message_id=? AND persona_text IS NULL", (await this.env.REGISTRY.getByName("main").persona()).text, row.message_id);
    let whenBusy = row.when_busy;
    if (!whenBusy) {
      // 先查排队，再读当前回合；已有他人排队时，后来的同人消息也不能越过队首。
      // 定时与事件输入不插话；它们的回合里来的消息也排到其后，不能并入这些运行。
      const inbox = await harness.snapshot(InboxDoc, root.id, context);
      const active = await this.currentInput(harness, harness, root.id, context);
      whenBusy = !isWeb(row) && row.kind === "message" && active?.kind === "message" && !isWeb(active) && active.user_id === row.user_id && !inbox?.items.some(item => item.mode === "followUp") ? "steer" : "followUp";
      await this.database.run("UPDATE inbound SET when_busy = ? WHERE message_id = ?", whenBusy, row.message_id);
    }
    const content = row.kind === "message" && !isWeb(row)
      ? await withReplyContext(this.database, scopeOf(targetOf(row)), row.platform_message_id, row.text) : row.text;
    const submitted = await withTraceInput(row.message_id, () => root.submit({ type: "input", content, requestId: row.message_id, whenBusy }, context));
    await this.database.run("UPDATE inbound SET admitted_at = COALESCE(admitted_at, ?) WHERE message_id = ?", Date.now(), row.message_id);
    return submitted;
  }

  private applyProfile(runtime: Runtime, profile: ToolProfile): Promise<void> {
    return applyToolProfile(runtime, profile, this.ctx.storage);
  }

  private async modelCallable(selection: ModelSelection): Promise<boolean> {
    const models = this.models();
    return Boolean(models.getModel(selection.provider, selection.id))
      && Boolean(await models.checkAuth(selection.provider).catch(() => false));
  }

  private async runSwitchCompact(runtime: Runtime, keepRecentTokens: number): Promise<{ status: "compacted" | "noop" | "failed"; taskId: number }> {
    runtime.switchCompactKeepTokens = keepRecentTokens;
    runtime.clearTraceBinding();
    try {
      const task = await withTraceInput(`compact:${crypto.randomUUID()}`, () => runtime.root.compact(undefined, context));
      const done = await runtime.harness.waitForTask(task, context);
      if (done.state.status === "terminal" && done.state.outcome.status === "completed") {
        const subId = done.state.outcome.result.submissionId;
        if (subId !== undefined) {
          await (await runtime.harness.submission(subId, context))?.wait(context);
          return { status: "compacted", taskId: Number(task) };
        }
        return { status: "noop", taskId: Number(task) };
      }
      return { status: "failed", taskId: Number(task) };
    } finally {
      runtime.switchCompactKeepTokens = undefined;
    }
  }

  private async compactAndSwitchModel(runtime: Runtime, selection: ModelSelection, keepRecentTokens: number): Promise<void> {
    const from = runtime.selection;
    let settled = false;
    if (await this.modelCallable(from)) {
      try {
        const res = await this.runSwitchCompact(runtime, keepRecentTokens);
        settled = res.status !== "failed";
        if (res.status === "compacted") {
          await this.audit("session_compact", { taskId: res.taskId, status: "terminal", reason: "model_switch", model: `${from.provider}/${from.id}` });
        } else if (res.status === "failed") {
          logDiag(this.env, this.ctx, { level: "warn", event: "model_switch_compact_failed", thread: await this.namespace(), detail: { from: `${from.provider}/${from.id}`, to: `${selection.provider}/${selection.id}` } });
        }
      } catch (error) {
        logDiag(this.env, this.ctx, { level: "warn", event: "model_switch_compact_failed", thread: await this.namespace(), error, detail: { from: `${from.provider}/${from.id}`, to: `${selection.provider}/${selection.id}` } });
      }
    }
    await runtime.root.configure(modelChange(selection), context);
    runtime.selection = selection;
    if (!settled && await this.modelCallable(selection)) {
      try {
        const res = await this.runSwitchCompact(runtime, keepRecentTokens);
        if (res.status === "compacted") {
          await this.audit("session_compact", { taskId: res.taskId, status: "terminal", reason: "model_switch_fallback", model: `${selection.provider}/${selection.id}` });
        }
      } catch (error) {
        logDiag(this.env, this.ctx, { level: "warn", event: "model_switch_fallback_compact_failed", thread: await this.namespace(), error });
      }
    }
  }

  // 改了模型后等当前运行空闲，先用原模型压缩历史再切换，节省新模型冷启动开销并避免小窗口溢出。
  private async syncModel(runtime: Runtime): Promise<"deferred" | undefined> {
    const selection = await this.loadSettings(true).then(settings => settings.model, () => runtime.selection);
    if (sameSelection(selection, runtime.selection)) return;
    if (this.switchCompacting) return "deferred";
    const [live, inbox] = await Promise.all([
      runtime.harness.snapshot(LiveDoc, runtime.root.id, context),
      runtime.harness.snapshot(InboxDoc, runtime.root.id, context),
    ]);
    if (live?.run || live?.compactions?.length) return "deferred";
    // 失败 run 保留在 InboxDoc 的待决项（live.run 为空）不能视作运行中，否则 waitForIdle 立即结算会永久卡死队列；
    // 此时也不能调 root.compact() 提交 write，否则会先把滞留项在旧模型上拉起运行，因此直接切换至新模型交由下一轮接管。
    if (inbox?.items.length) {
      await runtime.root.configure(modelChange(selection), context);
      runtime.selection = selection;
      return;
    }
    const view = await runtime.root.context(context);
    const plan = runtime.selection.provider === selection.provider && runtime.selection.id === selection.id
      ? undefined
      : planSwitchCompaction(view);
    if (!plan) {
      await runtime.root.configure(modelChange(selection), context);
      runtime.selection = selection;
      return;
    }
    const job = this.compactAndSwitchModel(runtime, selection, plan.keepRecentTokens)
      .catch(async error => {
        logDiag(this.env, this.ctx, { event: "model_switch_failed", thread: await this.namespace().catch(() => undefined), error });
      })
      .finally(async () => {
        this.switchCompacting = undefined;
        await this.requestPump(true).catch(() => {});
      });
    this.switchCompacting = job;
    this.ctx.waitUntil(job);
    return "deferred";
  }

  private async idle({ harness, root }: Runtime): Promise<boolean> {
    if (this.switchCompacting) return false;
    const [live, inbox] = await Promise.all([harness.snapshot(LiveDoc, root.id, context), harness.snapshot(InboxDoc, root.id, context)]);
    return !live?.run && !live?.compactions?.length && !inbox?.items.length;
  }

  private track(key: string, submission: Submission | undefined): void {
    const waiter = this.waiters.get(key);
    this.waiters.delete(key);
    let admission = this.settling.get(key);
    if (!admission && submission) {
      admission = { completion: this.settle(key, submission).finally(() => { this.settling.delete(key); }) };
      this.settling.set(key, admission);
      this.ctx.waitUntil(admission.completion.then(() => {}, () => {}));
    }
    waiter?.(admission);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.admissions.then(work);
    this.admissions = run.then(() => {}, () => {});
    return run;
  }

  // 只接纳队首连续的同档输入；跨来源等待空闲再切换，防止 QQ 与网页混入同一 run。
  private pump(afterIdle = false): Promise<void> {
    return this.serial(async () => {
      let runtime: Runtime;
      try { runtime = await this.open(); }
      catch(error) {
        const ns = await this.namespace();
        logDiag(this.env, this.ctx, { event: "thread_runtime_open_failed", thread: ns, error });
        const rows=await this.database.all<InboundRow>("SELECT * FROM inbound WHERE status='queued' ORDER BY rowid LIMIT 20");
        for (const row of rows) {
          await this.database.run("UPDATE inbound SET status = 'failed' WHERE message_id = ? AND status = 'queued'", row.message_id);
          this.track(row.message_id, undefined);
          await this.env.REGISTRY.getByName("main").recordTurn({scope:ns,origin:isWeb(row)?"web":"qq",
            outcome:error instanceof Error&&/auth|unauthorized|credential/i.test(error.message)?"auth_failed":"failed"}).catch(err => {
            logDiag(this.env, this.ctx, { event: "turn_outcome_report_failed", thread: ns, error: err });
          });
        }
        return;
      }
      this.runtimeStarted = true;
      if (!runtime.recovered) {
        await this.recoverSessionReset(runtime.root);
        // 驱逐后的重交复用 requestId；只在 alarm 内恢复，读取页面不接纳输入。
        for (const row of await this.database.all<InboundRow>("SELECT * FROM inbound WHERE status = 'queued' AND when_busy IS NOT NULL ORDER BY rowid")) {
          this.track(row.message_id, await this.admit(runtime, row));
        }
        runtime.recovered = true;
      }
      runtime.harness.resume();
      // Deferred GitHub inputs stay durable and unadmitted. Exclude them only for this
      // pump, before computing profile barriers, so ordinary inputs keep their order.
      const deferred = new Set<string>();
      const github = (row: InboundRow) => row.kind === "event" && row.message_id.startsWith("evt_github_");
      const waitForIdle = () => {
        if (!afterIdle && !this.idleWait) {
          this.idleWait = runtime.harness.waitForIdle(context).then(() => { this.idleWait = undefined; return this.requestPump(true); });
          this.ctx.waitUntil(this.idleWait);
        }
      };
      pumping: for (;;) {
        // Scan the whole pending queue: a fixed leading batch of deferred events
        // must not hide later owner input forever.
        let rows = (await this.database.all<InboundRow>("SELECT * FROM inbound WHERE status = 'queued' AND when_busy IS NULL ORDER BY rowid"))
          .filter(row => !deferred.has(row.message_id));
        if (rows.some(github) && !await this.idle(runtime)) {
          waitForIdle();
          for (const row of rows) if (github(row)) deferred.add(row.message_id);
          rows = rows.filter(row => !deferred.has(row.message_id));
        }
        const barrier = rows.findIndex(row => profileOf(row) !== runtime.profile);
        const admissible = rows.slice(0, barrier < 0 ? rows.length : barrier);
        if (admissible.length && await this.syncModel(runtime) === "deferred") {
          if (!this.switchCompacting) waitForIdle();
          return;
        }
        for (const row of admissible) {
          if (row.kind === "event" && row.message_id.startsWith("evt_github_")) {
            // Do not put GitHub work into Harness's busy queue: authorize only at an idle admission boundary.
            if (!await this.idle(runtime)) {
              waitForIdle();
              deferred.add(row.message_id);
              continue pumping;
            }
            const permit = await this.env.EVENTS.getByName("main").claimGitHubRun(row.message_id);
            if (permit === "wait") {
              // Config edits/reconciliation wake a fresh pump; do not spin on this row.
              deferred.add(row.message_id);
              continue pumping;
            }
            if (permit === "suppressed") {
              await this.database.run("UPDATE inbound SET status='done' WHERE message_id=?", row.message_id);
              await this.env.EVENTS.getByName("main").finishRun(row.message_id, "silent");
              continue;
            }
          }
          let submission: Submission | undefined;
          try { submission = await this.admit(runtime, row); }
          catch (error) {
            logDiag(this.env, this.ctx, { event: "thread_admit_failed", thread: await this.namespace(), turnId: row.turn_id ?? undefined, error, detail: { messageId: row.message_id, kind: row.kind } });
            await this.database.run("UPDATE inbound SET status = 'failed' WHERE message_id = ?", row.message_id);
          }
          this.track(row.message_id, submission);
        }
        const next = rows.find(row => profileOf(row) !== runtime.profile);
        if (!next) return;
        if (!await this.idle(runtime)) {
          // 失败 run 保留的排队项要等下一条输入才放行；空闲等待只重试一次，避免空转。
          waitForIdle();
          return;
        }
        await this.applyProfile(runtime, profileOf(next));
      }
    }).catch(async error => {
      logDiag(this.env, this.ctx, { event: "thread_pump_failed", thread: await this.namespace().catch(() => undefined), error });
      throw error;
    });
  }

  private async eventStatus(row: InboundRow): Promise<EventRunStatus> {
    if (row.status !== "done") return row.status === "failed" ? "failed" : "queued";
    return await this.database.get("SELECT 1 FROM outbox WHERE input_id = ? LIMIT 1", row.message_id) ? "sent" : "silent";
  }

  private async settle(messageId: string, submission: Submission): Promise<{ status: "done" | "failed" }> {
    let status: "done" | "failed" = "failed";
    let authFailed = false;
    let fallbackTurn: string | undefined;
    let answer: SettledSubmissionRecord["answer"];
    const AUTH_ERROR_RE = /\b(?:401|403)\b|unauthoriz|forbidden|invalid[_ -]?api[_ -]?key|auth[_ -]?fail|oauth|credential|token[_ -]?expired|refresh[_ -]?failed/i;
    try {
      const result = await submission.wait(context);
      status = result.status === "done" ? "done" : "failed";
      if (status !== "done") {
        const text = [result.reason ?? "", "detail" in result && typeof result.detail === "string" ? result.detail : ""].join(" ");
        if (AUTH_ERROR_RE.test(text)) authFailed = true;
      }
      answer = result.answer;
      fallbackTurn = result.answer === undefined ? undefined : `answer:${result.answer}`;
    } catch (error) {
      const info = classifyError(error);
      const message = error instanceof Error ? error.message : String(error ?? "");
      if (info.status === 401 || info.status === 403 || AUTH_ERROR_RE.test(message) || (info.code ? AUTH_ERROR_RE.test(info.code) : false)) {
        authFailed = true;
      }
      throw error;
    } finally {
      const currentNs = await this.namespace();
      const extractor = await this.extractor(new MemoryStore(this.database, currentNs));
      const row = await this.database.transaction(async tx => {
        const row = await tx.get<InboundRow>("UPDATE inbound SET status = ?, turn_id = COALESCE(turn_id, ?) WHERE message_id = ? RETURNING *", status, fallbackTurn ?? null, messageId);
        if (status !== "done" || !row?.turn_id) return row;
        const unfinished = await tx.get("SELECT 1 FROM inbound WHERE turn_id = ? AND status != 'done' LIMIT 1", row.turn_id);
        if (unfinished) return row;
        // 定时与事件回合不抽取；网页对话仅在 owner 会话开放自动抽取，群聊与非主人私聊的网页管理会话保持静默隔离。
        if (!await tx.get(
          "SELECT 1 FROM inbound WHERE turn_id = ? AND kind = 'message' AND (reply_channel = 'qq' OR (reply_channel = 'web' AND ? = 'owner')) LIMIT 1",
          row.turn_id, currentNs,
        )) return row;
        await extractor.enqueue(row.turn_id, tx);
        if (await tx.get("SELECT 1 FROM extract_queue LIMIT 1")) await this.wakeBy(Date.now() + EXTRACT_ALARM_DELAY_MS);
        return row;
      });
      const ns = currentNs;
      if (row) {
        await this.env.REGISTRY.getByName("main").recordTurn({
          scope: ns,
          origin: isWeb(row) ? "web" : "qq",
          outcome: status === "done" ? "ok" : authFailed ? "auth_failed" : "failed",
        }).catch(err => {
          logDiag(this.env, this.ctx, { event: "turn_outcome_report_failed", thread: ns, turnId: row.turn_id ?? undefined, error: err });
        });
        if (row.turn_id) {
          const settledAt = Date.now();
          const receivedAt = Math.round(row.received_at < 1e12 ? row.received_at * 1000 : row.received_at);
          const effectiveAdmittedAt = row.admitted_at ?? receivedAt;
          let out = isWeb(row)
            ? await this.database.get<{ first_sent: number | null; delivery_wait: number | null }>(
                `SELECT MIN(sent_at) AS first_sent, COALESCE(MAX(wait_ms), 0) AS delivery_wait FROM (
                   SELECT at AS sent_at, 0 AS wait_ms FROM web_outputs WHERE input_id = ?
                   UNION ALL
                   SELECT o.sent_at, o.sent_at - COALESCE(i.created_at, o.sent_at) AS wait_ms FROM outbox o LEFT JOIN outgoing_intents i ON i.id = o.delivery_id WHERE o.input_id = ?
                 )`,
                messageId, messageId,
              )
            : await this.database.get<{ first_sent: number | null; delivery_wait: number | null }>(
                "SELECT MIN(o.sent_at) AS first_sent, MAX(o.sent_at - COALESCE(i.created_at, o.sent_at)) AS delivery_wait FROM outbox o LEFT JOIN outgoing_intents i ON i.id = o.delivery_id WHERE o.input_id = ?",
                messageId,
              );
          if (out?.first_sent == null) {
            out = isWeb(row)
              ? await this.database.get<{ first_sent: number | null; delivery_wait: number | null }>(
                  `SELECT MIN(sent_at) AS first_sent, COALESCE(MAX(wait_ms), 0) AS delivery_wait FROM (
                     SELECT at AS sent_at, 0 AS wait_ms FROM web_outputs WHERE input_id IN (SELECT message_id FROM inbound WHERE turn_id = ?)
                     UNION ALL
                     SELECT o.sent_at, o.sent_at - COALESCE(i.created_at, o.sent_at) AS wait_ms FROM outbox o LEFT JOIN outgoing_intents i ON i.id = o.delivery_id WHERE o.input_id IN (SELECT message_id FROM inbound WHERE turn_id = ?)
                   )`,
                  row.turn_id, row.turn_id,
                )
              : await this.database.get<{ first_sent: number | null; delivery_wait: number | null }>(
                  "SELECT MIN(o.sent_at) AS first_sent, MAX(o.sent_at - COALESCE(i.created_at, o.sent_at)) AS delivery_wait FROM outbox o LEFT JOIN outgoing_intents i ON i.id = o.delivery_id WHERE o.input_id IN (SELECT message_id FROM inbound WHERE turn_id = ?)",
                  row.turn_id,
                );
          }
          this.ctx.waitUntil(this.env.REQUESTS.getByName("main").recordTurnTiming({
            thread: ns, turnId: row.turn_id, inputId: messageId, kind: row.kind, origin: isWeb(row) ? "web" : "qq", status,
            receivedAt, admittedAt: effectiveAdmittedAt,
            queueWaitMs: Math.max(0, effectiveAdmittedAt - receivedAt),
            firstDeliveredAt: out?.first_sent ?? null,
            deliveryWaitMs: out?.first_sent != null && out.delivery_wait != null ? Math.max(0, out.delivery_wait) : null,
            endedAt: settledAt,
            totalMs: Math.max(0, settledAt - receivedAt),
          }).catch(err => {
            logDiag(this.env, this.ctx, { event: "turn_timing_report_failed", thread: ns, turnId: row.turn_id ?? undefined, error: err });
          }));
          if (this.runtime) await this.runtime.then(runtime => runtime.flushTelemetry()).catch(() => {});
          const activeSibling = await this.database.get("SELECT 1 FROM inbound WHERE turn_id = ? AND status = 'queued' LIMIT 1", row.turn_id);
          if (!activeSibling) {
            if (this.runtime) await this.runtime.then(runtime => runtime.clearTraceBinding()).catch(() => {});
            this.ctx.waitUntil(
              this.env.REQUESTS.getByName("main").settleRunningTools(ns, "thread", row.turn_id, status === "done" ? "interrupted" : "aborted", settledAt).catch(() => {}),
            );
          }
        }
      }
      if (!row?.turn_id && this.runtime && !await this.database.get("SELECT 1 FROM inbound WHERE status = 'queued' AND turn_id IS NOT NULL LIMIT 1")) {
        await this.runtime.then(runtime => runtime.clearTraceBinding()).catch(() => {});
      }
      if (row?.kind === "schedule") await this.reportScheduleRun(row, status, answer);
      if (row?.kind === "event") {
        const outcome = await this.eventStatus(row);
        this.ctx.waitUntil(this.env.EVENTS.getByName("main").finishRun(messageId, outcome).catch(err => {
          logDiag(this.env, this.ctx, { event: "event_finish_report_failed", thread: ns, turnId: row.turn_id ?? undefined, error: err, detail: { status: outcome } });
        }));
      }
      if (await this.database.get("SELECT 1 FROM inbound WHERE status='queued' AND when_busy IS NULL LIMIT 1")) await this.requestPump();
    }
    return { status };
  }

  private enqueue(input: InboundInput, wait: boolean): Promise<{ key: string; admitted?: Promise<Admission | undefined> } | undefined> {
    return this.serial(async () => {
      await this.ingest(input);
      const kind: TurnKind = input.kind ?? "message";
      if (kind === "subagent") {
        const id = /^subagent-report:([0-9a-f-]{36}):/.exec(input.messageId)?.[1];
        const source = id && await this.database.get<{ generation: number | null; status: string }>("SELECT json_extract(origin_json, '$.generation') AS generation,status FROM subagents WHERE id=?", id);
        if (!source || source.status === "cancelled" || source.status === "timeout" || (source.generation ?? 0) !== await this.sessionGeneration()) return;
      }
      // 事件与子 agent 汇报的入站键由投递方生成（来源与外部 id、子 agent 与请求），旧版无 self_id 的兼容判断不适用。
      const key = kind === "event" || kind === "subagent" ? input.messageId : inboundKey(input);
      if (kind !== "event" && kind !== "subagent" && await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id = ? AND self_id = '' AND user_id = ?", input.messageId, input.userId)) return;
      const inserted = await this.database.transaction(async tx => {
        const row = await tx.get<InboundRow>(`INSERT OR IGNORE INTO inbound
        (message_id, platform_message_id, user_id, self_id, text, received_at, status, chat_kind, chat_id, nickname, scope_name, kind, reply_channel, session_generation)
        VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, (SELECT generation FROM session_state WHERE id=1)) RETURNING *`, key, input.messageId, input.userId, input.selfId, input.text, input.time,
        input.target.kind, input.target.kind === "group" ? input.target.groupId : input.target.userId, input.nickname, input.scopeName ?? "", kind, input.replyChannel ?? "qq");
        if (row) await this.armPump();
        return row;
      });
      if (!inserted) return;
      // 等待者必须在本串行段内登记，之后的 pump 才能把接纳结果交回调用方。
      return { key, ...(wait ? { admitted: new Promise<Admission | undefined>(resolve => this.waiters.set(key, resolve)) } : {}) };
    });
  }

  async submit(input: InboundInput): Promise<{ deduped: true } | { status: "done" | "failed" | "queued" }> {
    // 只串行接纳，不串行等待回合，否则同一发送者的插话也会被堵到回合结束。
    const queued = await this.enqueue(input, true);
    if (!queued?.admitted) return { deduped: true };
    const admission = await queued.admitted;
    if (!admission) return { status: "failed" };
    // ScheduleDO 只等接纳不等回合：结果由 settle 回写，alarm 不被长回合占住。
    if (input.kind === "schedule") {
      return { status: "queued" };
    }
    return admission.completion;
  }

  /** QQ 桥接的投递入口：入站行落库并唤醒 alarm 后立即返回，避免桥接长连接 RPC 在整轮期间占用执行 DO 的出站上下文。 */
  async deliverMessage(input: InboundInput): Promise<"accepted" | "duplicate"> {
    if ((input.kind ?? "message") !== "message") throw new Error("deliverMessage requires a message input");
    return this.queueInput(input);
  }

  /** 事件服务的投递入口：入站行落库即返回，回合结果由 settle 回报事件服务。 */
  async deliverEvent(input: InboundInput): Promise<"accepted" | "duplicate"> {
    if (input.kind !== "event") throw new Error("deliverEvent requires an event input");
    return this.queueInput(input);
  }

  /** 入站行落库即返回，回合由 pump 接纳；同一入站键只入队一次。 */
  private async queueInput(input: InboundInput): Promise<"accepted" | "duplicate"> {
    const queued = await this.enqueue(input, false);
    if (!queued) return "duplicate";
    return "accepted";
  }

  /** 子 agent 的汇报：作为 kind=subagent 的输入入队，归 chat 档、排在当前回合之后、不进消息库、不参与记忆抽取。 */
  async subagentReport(report: SubagentReport): Promise<"accepted" | "duplicate" | "ignored"> {
    await this.initialize();
    const source = await this.database.get<{ generation: number | null }>("SELECT json_extract(origin_json, '$.generation') AS generation FROM subagents WHERE id=?", report.subagentId);
    if (!source || (source.generation ?? 0) !== await this.sessionGeneration()) return "ignored";
    return this.subagents.report(report);
  }


  /** 通信身份不是 QQ 用户；工具上下文只取接收方既有记录。 */
  private async agentAuthority(input: InboundRow | undefined): Promise<InboundRow | undefined> {
    if (input?.kind !== "agent") return input;
    if (!input.agent_authority || input.session_generation !== await this.sessionGeneration()) return;
    return this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=? AND kind='message' AND session_generation=?", input.agent_authority, input.session_generation);
  }
  async agentChildAllowed(id: string): Promise<boolean> {
    await this.initialize();
    const access = await this.subagents.access(id, true);
    return !!access && (access.origin.generation ?? 0) === await this.sessionGeneration();
  }
  async agentChildWake(id: string): Promise<void> {
    if (!await this.agentChildAllowed(id)) throw new Error("agent_session_revoked");
    await this.subagents.refresh(id);
  }

  async agentGeneration(): Promise<number> { await this.initialize(); return this.sessionGeneration(); }
  private async reserveAgentMessage(args: AgentSend, seed: string, startedAt: number, expectedGeneration?: number): Promise<AgentTicket> {
    await this.initialize();
    const generation = await this.sessionGeneration();
    if (expectedGeneration !== undefined && generation !== expectedGeneration) throw new Error("agent_session_revoked");
    return reserveAgent({ env: this.env, storage: this.ctx.storage, agentSessionId: await this.namespace(), generation }, args, seed, startedAt);
  }
  async agentProof(id: string, hash: string): Promise<boolean> {
    await this.initialize();
    return proves(this.ctx.storage, id, hash, await this.sessionGeneration());
  }
  private async narrowAgentRecipient(args: AgentSend, input?: InboundRow, caller?: SubagentIdentity): Promise<void> {
    const child = childAddress(args.to);
    if (child?.parent !== await this.namespace()) return;
    let identity: SubagentIdentity | undefined = caller;
    if (!identity) {
      const principal = await this.resolvePolicyPrincipal(input);
      if (principal && canOrchestrateSubagents(principal)) {
        identity = {
          turn: principal.domain === "direct_human" ? "message" : "subagent",
          as: {
            userId: principal.actor,
            nickname: input?.nickname ?? "",
            owner: principal.owner,
            ...(principal.admin ? { admin: true as const } : {}),
          },
        };
      } else {
        identity = { turn: "agent" };
      }
    }
    await this.subagents.narrow(child.id, identity);
  }
  private async sendAgentMessage(args: AgentSend, seed: string, input?: InboundRow, caller?: SubagentIdentity, ticket?: AgentTicket): Promise<AgentReceipt> {
    await this.initialize();
    const generation = await this.sessionGeneration();
    if (input && input.session_generation !== generation) throw new Error("agent_session_revoked");
    if (input && (input.kind === "schedule" || input.kind === "event")) throw new Error("agent_turn_denied");
    // 模型变更仅由已确认 owner 的父任务交互入口附带；普通 Agent 通信没有此管理能力。
    if (args.childModel && (caller?.turn !== "message" || !caller.as?.owner || childAddress(args.to)?.parent !== await this.namespace())) throw new Error("agent_model_denied");
    // 即时纠偏仅允许父任务经 subagent(action="message", mode="steer") 发起，且不能与模型切换混用。
    if (args.childSteer && (!caller || args.childModel || childAddress(args.to)?.parent !== await this.namespace())) throw new Error("agent_invalid_message");
    await this.narrowAgentRecipient(args, input, caller);
    const receipt = await sendAgent({ env: this.env, storage: this.ctx.storage, agentSessionId: await this.namespace(), generation,
      readFile: async path => {
        const task = input && await this.sandboxTaskForInput(input);
        if (input?.kind === "agent" && !task?.permissions.coding) return this.readAgentBlob(input, path);
        if (!task?.permissions.coding) throw new Error("agent_file_access_denied");
        return this.env.SANDBOX.getByName(await this.namespace()).readBlob(path);
      },
    }, args, seed, undefined, ticket);
    await this.audit("agent_send", { to: args.to, messageId: receipt.messageId, status: receipt.status, files: receipt.files.length });
    return receipt;
  }
  private async readAgentBlob(input: InboundRow, path: string) {
    if (input.kind !== "agent" || input.session_generation !== await this.sessionGeneration()) throw new Error("agent_file_access_denied");
    const normalized = workPath(path);
    const allowed = await this.database.get("SELECT 1 FROM inbound,json_each(inbound.agent_files) WHERE inbound.kind='agent' AND inbound.session_generation=? AND json_each.value=? LIMIT 1", input.session_generation, normalized);
    if (!allowed) throw new Error("agent_file_access_denied");
    return this.env.SANDBOX.getByName(await this.namespace()).readBlob(normalized);
  }
  async agentChildNarrow(id: string): Promise<void> {
    if (!await this.agentChildAllowed(id)) throw new Error("agent_session_revoked");
    await this.subagents.narrow(id, { turn: "agent" });
  }
  async agentReceive(message: AgentMessage): Promise<AgentReceipt> {
    await this.initialize();
    const ns = await this.namespace();
    if (!ns || !this.ctx.id.equals(this.env.THREAD.idFromName(message.to))) throw new Error("agent_recipient_not_ready");
    await verifyMessage(this.env, ns, message, await this.sessionGeneration());
    if (message.report) {
      const source = /^sub:(.+):([0-9a-f-]{36})$/.exec(message.from);
      if (!source || source[1] !== ns || source[2] !== message.report.subagentId) throw new Error("agent_source_unverified");
      const result = await this.subagentReport(message.report);
      if (result === "ignored") throw new Error("agent_session_revoked");
      return { messageId: message.id, status: result, files: [] };
    }
    return this.serial(async () => {
      const hash = fingerprint(message);
      const existing = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", message.id);
      if (message.targetGeneration !== undefined && message.targetGeneration !== await this.sessionGeneration()) throw new Error("agent_session_revoked");
      if (existing) {
        if (existing.session_generation !== await this.sessionGeneration()) throw new Error("agent_session_revoked");
        if (existing.agent_hash !== hash) throw new Error("agent_message_conflict");
        if (message.targetGeneration !== undefined && message.files.length) await this.env.SANDBOX.getByName(ns).retireAgentAttachments(message.id, message.files.length);
        return { messageId: message.id, status: "duplicate" as const, files: JSON.parse(existing.agent_files ?? "[]") as string[] };
      }
      const generation = await this.sessionGeneration();
      const ownChild = !message.report ? childAddress(message.from) : undefined;
      const ownAccess = ownChild?.parent === ns ? await this.subagentAccess(ownChild.id, true) : undefined;
      const authority = ownAccess ? undefined : await this.database.get<InboundRow>(
        "SELECT * FROM inbound WHERE kind='message' AND session_generation=? AND turn_id IS NOT NULL AND user_id<>self_id ORDER BY rowid DESC LIMIT 1",
        generation,
      );
      if (!ownAccess && !authority) throw new Error("agent_recipient_not_ready");
      const missionId = ownAccess?.missionId ?? null;
      const replyChannel: "qq" | "web" = ownAccess ? (ownAccess.origin.replyChannel ?? "qq") : "qq";
      const selfId = ownAccess ? ownAccess.origin.selfId : authority!.self_id;
      const chatKind = ownAccess ? ownAccess.origin.target.kind : authority!.chat_kind;
      const chatId = ownAccess
        ? (ownAccess.origin.target.kind === "group" ? ownAccess.origin.target.groupId : ownAccess.origin.target.userId)
        : authority!.chat_id;
      const scopeName = ownAccess ? ownAccess.origin.scopeName : authority!.scope_name;
      const agentAuthority = ownAccess ? null : authority!.message_id;
      if (missionId) {
        await this.missions.bind(message.id, missionId);
        if (ownAccess?.sandboxTask) await this.sandboxTasks.bind(message.id, ownAccess.sandboxTask.id);
      }
      const paths = await importFiles(this.env, message, async (path, bytes, operationId) => {
        await this.env.SANDBOX.getByName(ns).writeFile(path, bytes, operationId, true);
      });
      await this.database.transaction(async tx => {
        await tx.run("INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation,when_busy,agent_from,agent_hash,agent_files,agent_authority,mission_id) VALUES(?,?,'',?,?,?,'queued',?,?,?,?,'agent',?,?,NULL,?,?,?,?,?)",
          message.id, message.id, selfId, incomingText(message, paths), Date.now(), chatKind, chatId, "", scopeName,
          replyChannel, generation, message.from, hash, JSON.stringify(paths), agentAuthority, missionId);
        await this.armPump();
      });
      if (message.targetGeneration !== undefined && message.files.length) await this.env.SANDBOX.getByName(ns).retireAgentAttachments(message.id, message.files.length);
      return { messageId: message.id, status: "accepted" as const, files: paths };
    });
  }

  /** 子 agent 的 qq_context：只读派出它的会话。 */
  async subagentContext(id: string, options: RecallOptions): Promise<string> {
    await this.initialize();
    const access = await this.subagents.access(id);
    if (!access) throw new Error("subagent_unknown");
    return recall(this.database, access.scope, options);
  }

  /** 子 agent 的 mem_search：与 memoryBinding 同一条线，owner 命名空间只对确证的 owner 派出者开放，其他会话读本会话。 */
  async subagentMemory(id: string, args: Static<typeof memoryParameters.mem_search>): Promise<{ text: string; error?: true }> {
    await this.initialize();
    const access = await this.subagents.access(id), ns = await this.namespace();
    if (!access || !ns || ns === "owner" && !access.identity.as?.owner) return { text: "本轮身份未确证，不能访问记忆；本轮请勿重试。", error: true };
    try { return { text: await searchMemory(new MemoryStore(this.database, ns), args) }; }
    catch (error) { return { text: error instanceof Error ? error.message : "记忆操作失败", error: true }; }
  }

  async cancelSubagent(id: string): Promise<ParentSubagentStatus | undefined> {
    await this.initialize();
    return this.subagents.cancel(id);
  }

  /** 全线程单一权限入口：按执行域与有效任务租约解析主体，不再由各工具各自判断 kind。 */
  private async resolvePolicyPrincipal(input: InboundRow | undefined, { readOnly = false }: { readOnly?: boolean } = {}): Promise<PolicyPrincipal | undefined> {
    if (!input) return;
    const generation = await this.sessionGeneration();
    const scope = await this.namespace();
    if (input.session_generation !== generation || !scope) return;
    if (input.kind === "agent") {
      const child = input.agent_from ? childAddress(input.agent_from) : undefined;
      if (input.mission_id) {
        if (child?.parent !== scope || !input.turn_id) return;
        const access = await this.subagentAccess(child.id, true);
        const expectedChannel: "qq" | "web" = access?.origin.replyChannel ?? "qq";
        if (!access || access.origin.missionId !== input.mission_id || input.reply_channel !== expectedChannel) return;
        const as = access.identity.as;
        if (!as) return;
        const liveOwner = as.admin ? scope === "owner" : ownerIds(this.env).includes(as.userId);
        const lease = await this.missions.resolve(input.mission_id, {
          scope, generation, actor: as.userId, replyChannel: expectedChannel, liveOwner,
        });
        if (!lease) return;
        return {
          domain: "mission_continuation", scope: lease.scope, actor: lease.actor, owner: lease.owner,
          ...(lease.admin ? { admin: true as const } : {}), generation: lease.generation, replyChannel: lease.replyChannel,
          missionId: lease.id, sourceChildId: child.id, turnId: input.turn_id, inputId: input.message_id,
        };
      }
      if (!await this.agentAuthority(input)) return;
      return {
        domain: "external_untrusted", scope, actor: "agent:" + scope, owner: false,
        generation, replyChannel: "qq", ...(input.turn_id ? { turnId: input.turn_id } : {}), inputId: input.message_id,
      };
    }
    if (!input.turn_id || input.user_id === input.self_id) return;
    if (input.kind === "message") {
      const liveOwner = isWebAdmin(input) ? scope === "owner" : ownerIds(this.env).includes(input.user_id);
      if (scope === "owner" && !liveOwner) return;
      if (!isWebAdmin(input) && !scope.startsWith("private:") && scope !== "owner" && scopeOf(targetOf(input)) !== scope) return;
      if (scope.startsWith("private:") && !isWebAdmin(input) && scope !== `private:${input.user_id}`) return;
      const existingId = input.mission_id ?? await this.missions.inputMission(input.message_id);
      if (existingId === null) return;
      let lease;
      if (existingId) {
        lease = await this.missions.resolve(existingId, {
          scope, generation, actor: input.user_id, replyChannel: input.reply_channel, liveOwner,
        });
      } else if (readOnly) {
        return {
          domain: "direct_human", scope, actor: input.user_id, owner: liveOwner,
          ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: input.reply_channel,
          missionId: "", turnId: input.turn_id, inputId: input.message_id,
        };
      } else {
        try {
          lease = await this.missions.issue({
            sourceInputId: input.message_id, scope, actor: input.user_id, owner: liveOwner,
            ...(isWebAdmin(input) ? { admin: true } : {}), generation, replyChannel: input.reply_channel,
          });
        } catch (error) {
          if (error instanceof Error && (error.message === "mission_revoked" || error.message === "mission_binding_conflict")) return;
          throw error;
        }
      }
      if (!lease) return;
      if (!readOnly && !input.mission_id) await this.database.run("UPDATE inbound SET mission_id = ? WHERE message_id = ? AND mission_id IS NULL", lease.id, input.message_id);
      return {
        domain: "direct_human", scope, actor: input.user_id, owner: liveOwner,
        ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: input.reply_channel,
        missionId: lease.id, turnId: input.turn_id, inputId: input.message_id,
      };
    }
    if (input.kind === "subagent") {
      const report = await this.subagentReportSource(input);
      if (!report) return;
      if (!readOnly) {
        try { await this.missions.bind(input.message_id, report.sourceAccess.missionId); }
        catch (error) {
          if (error instanceof Error && (error.message === "mission_revoked" || error.message === "mission_binding_conflict")) return;
          throw error;
        }
        if (!input.mission_id) await this.database.run("UPDATE inbound SET mission_id = ? WHERE message_id = ? AND mission_id IS NULL", report.sourceAccess.missionId, input.message_id);
      }
      return {
        domain: "mission_continuation", scope, actor: report.sourceAccess.authority.actor, owner: report.owner,
        ...(isWebAdmin(input) ? { admin: true as const } : {}), generation, replyChannel: report.sourceAccess.authority.replyChannel,
        missionId: report.sourceAccess.missionId, sourceChildId: report.sourceId, turnId: input.turn_id, inputId: input.message_id,
      };
    }
    if (input.kind === "schedule") {
      const liveOwner = isWebAdmin(input) ? scope === "owner" : ownerIds(this.env).includes(input.user_id);
      return {
        domain: "schedule_run", scope, actor: input.user_id, owner: liveOwner,
        generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id,
      };
    }
    if (input.kind === "event") {
      return {
        domain: "external_untrusted", scope, actor: input.user_id || "event", owner: false,
        generation, replyChannel: input.reply_channel, turnId: input.turn_id, inputId: input.message_id,
      };
    }
    return;
  }

  // 私聊任务绑定签发时的授权；撤销后再授权也只能签发新任务。
  private async codingAccess(principal: Parameters<typeof canUseCoding>[0]): Promise<true | string | undefined> {
    if (canUseCoding(principal)) return true;
    if (!canUseCoding(principal, true)) return;
    return this.env.REGISTRY.getByName("main").privateWorkspaceEpoch("qq:" + principal.actor, principal.scope);
  }

  private async sandboxTaskForInput(input: InboundRow | undefined): Promise<SandboxTask | undefined> {
    const principal = await this.resolvePolicyPrincipal(input);
    if (!principal) return;
    const access = await this.codingAccess(principal);
    if (!access) return;
    if (principal.domain === "mission_continuation" && principal.sourceChildId) {
      const access = await this.subagentAccess(principal.sourceChildId, true);
      if (!access?.sandboxTask) return;
      const task = await this.sandboxTasks.resolve(access.sandboxTask.id, {
        scope: principal.scope, actor: principal.actor, generation: principal.generation,
        replyChannel: principal.replyChannel, owner: principal.owner,
      });
      if (!task) return;
      await this.sandboxTasks.bind(input!.message_id, task.id);
      return { ...task, permissions: { coding: task.permissions.coding && !!access.capabilities.coding } };
    }
    const subject = {
      scope: principal.scope, actor: principal.actor, generation: principal.generation,
      replyChannel: principal.replyChannel, owner: principal.owner,
    };
    let id = await this.sandboxTasks.inputTask(input!.message_id);
    if (id === undefined && principal.domain === "direct_human") {
      const task = await this.sandboxTasks.issue({
        sourceInputId: input!.message_id, subject, workspace: this.env.SANDBOX.idFromName(principal.scope).toString(),
        ...(typeof access === "string" ? { workspaceEpoch: access } : {}),
        permissions: { coding: true },
      });
      id = task.id;
    }
    const task = id ? await this.sandboxTasks.resolve(id, subject) : undefined;
    return access === true || task?.workspaceEpoch === access ? task : undefined;
  }

  private async mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined> {
    if (input?.kind === "event" && input.turn_id && input.session_generation === await this.sessionGeneration()) {
      return {
        kind: "event", scope: await this.namespace(), actor: input.user_id,
        owner: isWebAdmin(input) || ownerIds(this.env).includes(input.user_id),
        generation: input.session_generation, replyChannel: input.reply_channel,
      };
    }
    const principal = await this.resolvePolicyPrincipal(input);
    if (!principal) return;
    if (principal.domain === "external_untrusted") {
      return {
        kind: input?.kind === "event" ? "event" : "agent", scope: principal.scope, actor: principal.actor,
        owner: false, generation: principal.generation, replyChannel: principal.replyChannel,
      };
    }
    return {
      kind: principal.domain === "mission_continuation" ? "subagent" : principal.domain === "schedule_run" ? "schedule" : "message",
      scope: principal.scope, actor: principal.actor, owner: principal.owner,
      generation: principal.generation, replyChannel: principal.replyChannel,
      ...(principal.sourceChildId ? { subagentId: principal.sourceChildId, continuationInputId: principal.inputId } : {}),
    };
  }

  async validateSubagentAccess(id: string): ReturnType<SubagentCapabilityHost["validateSubagentAccess"]> {
    return this.subagentAccess(id);
  }
  private async subagentAccess(id: string, completed = false) {
    await this.initialize();
    const access = await this.subagents.access(id, completed), as = access?.identity.as;
    const generation = await this.sessionGeneration();
    if (!access || !as || access.origin.generation === undefined || access.origin.generation !== generation) return;
    const scope = await this.namespace();
    const replyChannel: "qq" | "web" = access.origin.replyChannel === "web" ? "web" : "qq";
    const liveOwner = as.admin ? scope === "owner" : ownerIds(this.env).includes(as.userId);
    if (as.owner !== liveOwner) return;
    let missionId = access.origin.missionId;
    if (!missionId) {
      try {
        const legacyLease = await this.missions.issue({
          sourceInputId: "legacy-mission:" + id, scope, actor: as.userId, owner: as.owner,
          ...(as.admin ? { admin: true } : {}), generation, replyChannel,
        });
        missionId = legacyLease.id;
        await this.database.run("UPDATE subagents SET mission_id = ?, origin_json = json_set(origin_json, '$.missionId', ?) WHERE id = ?", missionId, missionId, id);
      } catch (error) {
        if (error instanceof Error && (error.message === "mission_revoked" || error.message === "mission_binding_conflict")) return;
        throw error;
      }
    }
    const lease = await this.missions.resolve(missionId, { scope, generation, actor: as.userId, replyChannel, liveOwner });
    if (!lease) return;
    const { sandboxId, sandboxTask, coding, mcp, skillRuntime } = access.origin.capabilities ?? {};
    const capabilities = {
      ...(sandboxId === undefined ? {} : { sandboxId }),
      ...(sandboxTask ? { sandboxTask } : {}),
      ...(mcp ? { mcp } : {}),
      ...(skillRuntime ? { skillRuntime } : {}),
      coding: !!coding,
    };
    const subject = { scope, actor: as.userId, owner: as.owner, generation: access.origin.generation, replyChannel } satisfies SandboxSubject;
    // 兼容旧子任务：只从宿主保存且当前仍有效的身份和能力迁移一次授权。
    if (!capabilities.sandboxTask && capabilities.coding && !scope.startsWith("private:")) {
      const task = await this.sandboxTasks.issue({ sourceInputId: "legacy-child:" + id, subject, workspace: this.env.SANDBOX.idFromName(scope).toString(),
        permissions: { coding: true } });
      capabilities.sandboxTask = task.id;
      await this.database.run("UPDATE subagents SET origin_json=json_set(origin_json,'$.capabilities.sandboxTask',?) WHERE id=?", task.id, id);
    }
    const task = capabilities.sandboxTask ? await this.sandboxTasks.resolve(capabilities.sandboxTask, subject) : undefined;
    const sandbox = sandboxId === undefined ? null : await this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, sandboxId);
    const accessGrant = coding && await this.codingAccess({ ...subject, domain: "mission_subagent" });
    const scopeCoding = accessGrant === true || typeof accessGrant === "string" && task?.workspaceEpoch === accessGrant;
    // 显式分配的旧远程资源或缺失资源一律拒绝，只有从未绑定 ID 的旧子任务沿用原工作区。
    capabilities.coding = !!task?.permissions.coding && !!coding && scopeCoding && (sandboxId === undefined || !!sandbox);
    return {
      missionId: lease.id,
      ...(sandbox ? { sandbox } : {}),
      ...(task ? { sandboxTask: task } : {}),
      origin: { ...access.origin, missionId: lease.id },
      identity: access.identity,
      authority: { kind: "subagent" as const, scope, actor: as.userId, owner: as.owner,
        generation: access.origin.generation, replyChannel, subagentId: id },
      capabilities,
    };
  }
  async subagentMcp(id: string, call: { name: string; args: unknown; operationId: string }): ReturnType<SubagentCapabilityHost["subagentMcp"]> {
    const access = await this.validateSubagentAccess(id), { mcp } = await this.open();
    if (!access?.capabilities.mcp || !mcp) return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    return mcp.invoke({ ...call, operationId: "sub:" + id + ":" + call.operationId, snapshot: access.capabilities.mcp },
      async () => (await this.validateSubagentAccess(id))?.authority);
  }
  async subagentSkill(id: string, input: { name: string; path?: string }): ReturnType<SubagentCapabilityHost["subagentSkill"]> {
    if (!await this.validateSubagentAccess(id)) return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    return { output: [{ type: "text", text: await this.skills.read(input.name, input.path) }] };
  }
  async subagentSkillList(id: string): ReturnType<SubagentCapabilityHost["subagentSkillList"]> {
    const access = await this.validateSubagentAccess(id);
    const snapshot = access?.capabilities.skillRuntime;
    if (!access || !snapshot || snapshot.scope !== access.authority.scope) {
      return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    }
    const skills = await this.env.REGISTRY.getByName("main").skillRuntimeListForSnapshot(access.authority.scope, snapshot);
    return jsonToolResult({ skills });
  }
  async subagentSkillBash(id: string, call: { skill: string; command: string; timeoutSec?: number; operationId: string }): ReturnType<SubagentCapabilityHost["subagentSkillBash"]> {
    const started = Date.now();
    const access = await this.validateSubagentAccess(id);
    const snapshot = access?.capabilities.skillRuntime;
    if (!access || !snapshot || snapshot.scope !== access.authority.scope) {
      return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    }
    let outcome = "error";
    let code: number | null | undefined;
    try {
      const result = await executeResolvedSkillBash({
        scope: access.authority.scope,
        skill: call.skill,
        command: call.command,
        timeoutSec: call.timeoutSec,
        snapshot,
        registry: this.env.REGISTRY.getByName("main"),
        stateSandbox: this.env.SANDBOX.getByName("skill-state:" + call.skill),
        outputSandbox: this.env.SANDBOX.getByName(access.sandbox?.name ?? access.authority.scope),
        recheckAccess: async () => {
          const after = await this.validateSubagentAccess(id);
          if (!after?.capabilities.skillRuntime || after.capabilities.skillRuntime.scope !== after.authority.scope) {
            throw new Error("delegation_denied");
          }
        },
      });
      code = result.code;
      outcome = "ok";
      return jsonToolResult(result);
    } catch (error) {
      outcome = skillRuntimeErrorCode(error);
      return { isError: true, output: [{ type: "text", text: outcome }] };
    } finally {
      await this.audit("skill_runtime", {
        op: "subagent_bash",
        subagentId: id,
        skill: call.skill,
        scope: access.authority.scope,
        result: outcome,
        ...(code !== undefined ? { code } : {}),
        ms: Date.now() - started,
      }).catch(() => {});
    }
  }
  async subagentCoding(id: string, operation: SubagentCodingOperation): ReturnType<SubagentCapabilityHost["subagentCoding"]> {
    const access = await this.validateSubagentAccess(id);
    if (operation.kind === "read" && access && !access.capabilities.coding) {
      try {
        const file = decodeFileRead((await this.subagentReadBlob(id, operation.path)).bytes, operation);
        if ("kind" in file) {
          const image = { type: "image" as const, data: file.data, mimeType: file.mimeType };
          return { output: [image], structuredOutput: { kind: "image", image } };
        }
        const text = JSON.stringify({ status: "committed", result: file });
        return { output: [{ type: "text", text }], structuredOutput: { kind: "text", text } };
      } catch { return { isError: true, output: [{ type: "text", text: "delegation_denied" }] }; }
    }
    if (!access?.capabilities.coding) return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    const name = access.sandbox?.name ?? subagentName(await this.namespace(), id), sandbox = this.env.SANDBOX.getByName(name);
    // 旧子任务沿用原资源目录；创建 subagent 不触发初始化或克隆。
    let op: WorkspaceOperation;
    try {
      op = operation.kind === "write"
        ? { kind: "write", path: sandboxPath(operation.path, SCRATCH_ROOT), text: operation.content }
        : operation.kind === "exec"
          ? { kind: "exec", command: operation.command, cwd: sandboxPath(operation.cwd ?? SCRATCH_ROOT, SCRATCH_ROOT), timeoutMs: operation.timeoutMs }
          : { ...operation, path: sandboxPath(operation.path, SCRATCH_ROOT) };
    } catch (error) {
      return { isError: true, output: [{ type: "text", text: sandboxFailure(error) }] };
    }
    const result = await sandbox.run({ operationId: "sub:" + id + ":" + operation.operationId, operation: op });
    if (result.status === "committed" && "kind" in result.result && result.result.kind === "image")
      return { output: [{ type: "image", data: result.result.data, mimeType: result.result.mimeType }],
        structuredOutput: { kind: "image", image: { type: "image", data: result.result.data, mimeType: result.result.mimeType } } };
    const value = JSON.stringify(result);
    return { ...(result.status === "committed" ? {} : { isError: true }), output: [{ type: "text", text: value }],
      ...(operation.kind === "read" && result.status === "committed" ? { structuredOutput: { kind: "text", text: value } } : {}) };
  }

  private async subagentWorkspaceFiles(id: string, completed = false) {
    const access = await this.subagentAccess(id, completed);
    if (!access?.capabilities.coding) throw new Error("delegation_denied");
    return this.env.SANDBOX.getByName(access.sandbox?.name ?? subagentName(await this.namespace(), id));
  }
  private async subagentAttachmentWorkspace(id: string) {
    await this.initialize();
    const access = await this.subagents.access(id, true), scope = await this.namespace();
    if (!access?.identity.as || access.origin.generation !== await this.sessionGeneration()) throw new Error("delegation_denied");
    const resourceId = access.origin.capabilities?.sandboxId;
    const resource = resourceId ? await this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, resourceId) : undefined;
    if (resourceId && !resource) throw new Error("delegation_denied");
    return this.env.SANDBOX.getByName(resource?.name ?? subagentName(scope, id));
  }
  async subagentImportFile(id: string, path: string, bytes: Uint8Array, operationId?: string): Promise<void> {
    const normalized = workPath(path);
    if (!/^\/work\/agent-files\/[0-9a-f]{64}\/[0-9]+-/.test(normalized)) throw new Error("agent_file_access_denied");
    // 收件方只等持久提交完成；跨 DO 只传成功或错误，避免把沙箱 RPC 回执转交给子会话。
    await (await this.subagentAttachmentWorkspace(id)).writeFile(normalized, bytes, operationId, true);
  }
  async subagentRetireAttachments(id: string, messageId: string, count: number): Promise<void> {
    await (await this.subagentAttachmentWorkspace(id)).retireAgentAttachments(messageId, count);
  }
  async subagentReadBlob(id: string, path: string) {
    const normalized = workPath(path), access = await this.subagentAccess(id);
    if (access?.capabilities.coding) return (await this.subagentWorkspaceFiles(id)).readBlob(normalized);
    if (!await this.env.SUBAGENT.getByName(subagentName(await this.namespace(), id)).agentFileAllowed(normalized)) throw new Error("delegation_denied");
    return (await this.subagentAttachmentWorkspace(id)).readBlob(normalized);
  }
  async subagentWriteFile(id: string, path: string, content: string | Uint8Array, operationId?: string) {
    const { bytes } = await (await this.subagentWorkspaceFiles(id)).writeFile(workPath(path), content, operationId);
    return { bytes };
  }
  async subagentCreateOutputPrefix(id: string, prefix?: string) { return (await this.subagentWorkspaceFiles(id)).createOutputPrefix(prefix); }
  async subagentReadObject(id: string, key: string) { return (await this.subagentWorkspaceFiles(id)).readObject(key); }
  async subagentWriteObject(id: string, key: string, content: string | Uint8Array) {
    const { bytes } = await (await this.subagentWorkspaceFiles(id)).writeObject(key, content);
    return { bytes };
  }

  private async subagentReportSource(input: InboundRow | undefined) {
    if (input?.kind !== "subagent" || !input.turn_id || input.user_id === input.self_id || input.session_generation !== await this.sessionGeneration()) return;
    const sourceId = /^subagent-report:([0-9a-f-]{36}):/.exec(input.message_id)?.[1];
    if (!sourceId) return;
    const sourceAccess = await this.subagentAccess(sourceId, true);
    if (!sourceAccess) return;
    const owner = isWebAdmin(input) ? this.ctx.id.equals(this.env.THREAD.idFromName("owner")) : ownerIds(this.env).includes(input.user_id);
    if (sourceAccess.authority.actor !== input.user_id
      || sourceAccess.authority.generation !== input.session_generation
      || sourceAccess.authority.replyChannel !== input.reply_channel
      || sourceAccess.authority.owner !== owner) return;
    return { sourceId, sourceAccess, owner };
  }

  private async subagentCaller(input: InboundRow | undefined, { spawn = false, sandboxId, mcpTools }: { spawn?: boolean; sandboxId?: string; mcpTools?: McpToolSelection }): Promise<SubagentCaller | undefined> {
    const principal = await this.resolvePolicyPrincipal(input);
    if (!principal || !canOrchestrateSubagents(principal)) return;
    const sourceAccess = principal.sourceChildId ? await this.subagentAccess(principal.sourceChildId, true) : undefined;
    let capabilities: SubagentCaller["origin"]["capabilities"] = { coding: false };
    if (spawn) {
      const authority = await this.mcpAuthority(input);
      const { mcp } = await this.open();
      const task = await this.sandboxTaskForInput(input);
      const scope = principal.scope;
      const coding = !!task?.permissions.coding;
      let resource;
      if (coding) {
        const resources = this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
        // 同域有效任务（owner 或群聊）默认沿用来源子任务的工作区或本域默认工作区；禁止跨 scope 绑定。
        const id = sandboxId ?? sourceAccess?.capabilities.sandboxId ?? (await resources.list(scope)).assignedSandboxId;
        resource = await resources.get(scope, id);
        if (!resource) throw new Error("sandbox_not_assigned");
      } else if (sandboxId) throw new Error("permission_denied");
      const freshMcp = authority && mcp
        ? await mcp.captureCapabilities(authority, mcpTools)
        : undefined;
      const skillRuntime = canUseSkillRuntime(principal)
        ? await this.env.REGISTRY.getByName("main").skillRuntimeSnapshot(scope)
        : undefined;
      capabilities = {
        coding,
        ...(resource ? { sandboxId: resource.id } : {}),
        ...(task ? { sandboxTask: task.id } : {}),
        ...(freshMcp && (freshMcp.tools.length || freshMcp.resourceAllow?.length) ? { mcp: freshMcp } : {}),
        ...(skillRuntime?.grants.length ? { skillRuntime } : {}),
      };
    }
    return {
      identity: {
        turn: principal.domain === "direct_human" ? "message" : "subagent",
        as: {
          userId: principal.actor,
          nickname: input?.nickname ?? "",
          owner: principal.owner,
          ...(principal.admin ? { admin: true as const } : {}),
        },
      },
      origin: {
        ...(principal.missionId ? { missionId: principal.missionId } : {}),
        capabilities,
        generation: principal.generation,
        target: targetOf(input!),
        selfId: input!.self_id,
        scopeName: input!.scope_name,
        ...(principal.replyChannel === "web" ? { replyChannel: "web" as const } : {}),
      },
    };
  }

  /** 调用方在数据库事务内合并时间，避免入站、模型恢复和维护任务覆盖彼此。 */
  private async wakeBy(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  private async armPump(afterIdle = false): Promise<void> {
    const previous = await this.ctx.storage.get<boolean>(AGENT_WAKE);
    await this.ctx.storage.put(AGENT_WAKE, previous === false ? false : afterIdle);
    await this.wakeBy(Date.now());
  }

  private requestPump(afterIdle = false): Promise<void> {
    return this.database.transaction(() => this.armPump(afterIdle));
  }

  private async runtimeWake(wake: ReturnType<Harness["wake"]>): Promise<void> {
    await this.database.transaction(async () => {
      const at = wake.active ? Date.now() + (this.runtimeStarted ? RECOVERY_MS : 0) : wake.at;
      if (at === undefined) await this.ctx.storage.delete(RUNTIME_WAKE);
      else { await this.ctx.storage.put(RUNTIME_WAKE, at); await this.wakeBy(at); }
    });
    if (!wake.active && wake.at === undefined) await this.rearmAlarm();
  }

  private rearmAlarm(): Promise<void> {
    return this.database.transaction(async tx => {
      const deadline = await this.subagents.nextDeadline(tx), now = Date.now();
      const extraction = await tx.get<{ at: number | null }>("SELECT CASE WHEN EXISTS(SELECT 1 FROM extract_queue) THEN ? END AS at", now + EXTRACT_ALARM_DELAY_MS);
      const due = [await this.ctx.storage.get(AGENT_WAKE) !== undefined ? now : undefined,
        await this.ctx.storage.get<number>(RUNTIME_WAKE),
        extraction?.at ?? undefined,
        deadline === undefined ? undefined : deadline <= now ? now + 30_000 : deadline].filter(at => at !== undefined);
      if (this.modelAlarm.pending) due.push(Date.now());
      if (this.projection.retryAt !== undefined) due.push(this.projection.retryAt);
      if (due.length) await this.ctx.storage.setAlarm(Math.min(...due));
      else await this.ctx.storage.deleteAlarm();
    });
  }

  /** 管理命令等到 alarm 接管才调用会隐式 resume 的 Pi API；RPC 返回前保持等待。 */
  private async onAlarm<T>(operation: () => Promise<T>): Promise<T> {
    const result = Promise.withResolvers<T>();
    this.alarmCommands.push(async () => { try { result.resolve(await operation()); } catch (error) { result.reject(error); } });
    await this.requestPump();
    return result.promise;
  }

  /** 事件服务对账：未知返回 undefined；仍在排队时顺带唤醒接纳，覆盖冷启动后无人触发的情况。 */
  async eventOutcome(key: string): Promise<EventRunStatus | undefined> {
    await this.initialize();
    const row = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id = ? AND kind = 'event'", key);
    if (!row) return;
    if (row.status === "queued" && !this.settling.has(row.message_id)) await this.requestPump();
    return this.eventStatus(row);
  }

  private ownerTurnKind(input: InboundRow): TurnKind | undefined {
    if (isWebAdmin(input) && this.ctx.id.equals(this.env.THREAD.idFromName("owner"))) return input.kind;
    if (!input.turn_id || input.chat_kind !== "private" || !ownerIds(this.env).includes(input.user_id)) return;
    return input.kind;
  }

  private async scheduleAccess(input: InboundRow | undefined): Promise<ScheduleAccess> {
    const principal = await this.resolvePolicyPrincipal(input);
    if (!principal || principal.domain === "external_untrusted") return { kind: "none" };
    if (principal.domain === "schedule_run") {
      const key = parseScheduleInputKey(input!.message_id);
      return key ? { kind: "control", scheduleId: key.scheduleId, fireKey: key.fireKey } : { kind: "none" };
    }
    if (principal.replyChannel === "web" || isWebAdmin(input!)) return { kind: "manage", actor: "admin:web" };
    // 任务续推（汇报或自有子任务通信）继承发起者身份；实际管理权仍以 Registry 授权为准。
    return await this.env.REGISTRY.getByName("main").canAccess({ user: "qq:" + principal.actor, cap: "schedule", scope: scopeOf(targetOf(input!)) })
      ? { kind: "manage", actor: `qq:${principal.actor}` }
      : { kind: "none" };
  }

  private async reportScheduleRun(row: InboundRow, status: "done" | "failed", answer: SettledSubmissionRecord["answer"]): Promise<void> {
    const key = parseScheduleInputKey(row.message_id);
    if (!key) return;
    const sent = (await this.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE input_id = ?", row.message_id))?.n ?? 0;
    let note = "";
    if (answer !== undefined) {
      try {
        const { harness } = await this.open();
        const message = (await harness.commit(tx => tx.entry(answer), context))?.model?.find(item => item.role === "assistant");
        if (message?.role === "assistant") note = safeClip(message.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""), 200).text;
      } catch { /* 摘要只是记录，读不到不影响结果 */ }
    }
    try {
      await this.env.SCHEDULE.getByName("main").recordRun(key.scheduleId, { fire_key: key.fireKey, fire_at: key.fireAt, input_key: row.message_id,
        status: status === "failed" ? "failed" : sent ? "sent" : "silent", ...(status === "failed" ? { reason: "backend_failed" as const } : {}),
        sent, note, ended_at: Date.now() });
    } catch (error) {
      // ScheduleDO 下次触发前会经 scheduleRunOutcome 补查，这里只记日志。
      logDiag(this.env, this.ctx, { event: "schedule_record_failed", thread: await this.namespace(), turnId: row.turn_id ?? undefined, error, detail: { key: row.message_id } });
    }
  }

  /** ScheduleDO 补查定时输入的结果；仍在排队时顺带唤醒接纳，让驱逐前的输入恢复执行。 */
  async scheduleRunOutcome(key: string): Promise<{ status: "queued" | "done" | "failed" | "missing"; sent: number }> {
    await this.initialize();
    const row = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id = ? AND kind = 'schedule'", key);
    if (row?.status === "queued" && !this.settling.has(row.message_id)) await this.requestPump();
    const sent = (await this.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE input_id = ?", key))?.n ?? 0;
    return { status: row?.status ?? "missing", sent };
  }

  /** 管理员网页输入复用当前 Harness root，但不伪造 QQ 入站或写进 QQ 消息库。 */
  async submitWeb(thread: string, requestId: string, text: string) {
    const key = "web:" + requestId;
    const result = await this.serial(async () => {
      await this.initialize();
      await this.bindNamespace(thread);
      const previous = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", key);
      if (previous) return previous.text === text ? { id: key, status: previous.status, duplicate: true } : { error: "request_conflict" as const };
      const last = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE reply_channel='qq' AND kind='message' ORDER BY rowid DESC LIMIT 1");
      const kind = thread.startsWith("group:") ? "group" : "private";
      const chatId = thread === "owner" ? last?.chat_id ?? ownerIds(this.env)[0] ?? "web" : thread.slice(thread.indexOf(":") + 1);
      await this.database.transaction(async tx => {
        await tx.run("INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,'message','web',(SELECT generation FROM session_state WHERE id=1))",
        key, requestId, "admin:web", last?.self_id ?? "", text, Date.now() / 1000, kind, chatId, "网页管理员", last?.scope_name ?? "");
        await this.armPump();
      });
      return { id: key, status: "queued" as const, duplicate: false };
    });
    return result;
  }

  modelEgressDiagnostics() { return modelEgressDiagnostics(); }

  private async bindNamespace(ns: string): Promise<void> {
    // RPC 的 ns 不能把不同会话的数据塞进同一个 DO；名称经绑定的 idFromName 复核。
    if (!this.ctx.id.equals(this.env.THREAD.idFromName(ns))) throw new Error("thread namespace mismatch");
    await this.database.run("INSERT OR IGNORE INTO thread_namespace(ns) VALUES (?)", ns);
  }

  private async namespace(): Promise<string> {
    const row = await this.database.get<{ ns: string }>("SELECT ns FROM thread_namespace LIMIT 1");
    if (row) return row.ns;
    if (this.ctx.id.equals(this.env.THREAD.idFromName("owner"))) return "owner";
    // P0/P1a 冷启动可从已有输入恢复；不能从客户端的显示名猜测命名空间。
    const input = await this.database.get<InboundRow>("SELECT * FROM inbound ORDER BY rowid LIMIT 1");
    if (!input) return "";
    const ns = scopeOf(targetOf(input));
    await this.bindNamespace(ns);
    return ns;
  }

  async recallForOwner(ns: string, scope: string, options: RecallOptions, source: {inputId:string;generation:number}):Promise<string> {
    if(!await this.env.THREAD.getByName("owner").validateMemorySource(source))throw new Error("context_denied");
    await this.initialize();await this.bindNamespace(ns);
    if(scope!==ns&&!(ns==="owner"&&scope.startsWith("private:")&&ownerIds(this.env).includes(scope.slice(8))))throw new Error("context_denied");
    return recall(this.database,scope,options);
  }

  async validateMemorySource(source: { inputId: string; generation: number }) {
    await this.initialize();
    if (await this.namespace() !== "owner" || source.generation !== await this.sessionGeneration()) return;
    const input = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", source.inputId);
    if (!input || input.session_generation !== source.generation || this.ownerTurnKind(input) !== "message" || input.user_id === input.self_id) return;
    return {
      author: isWebAdmin(input) ? "admin:web" : "qq:" + input.user_id,
      source_scope: isWeb(input) ? "web:owner" : scopeOf(targetOf(input)),
      source_message_id: input.platform_message_id,
      source_turn_id: input.turn_id,
    };
  }

  private async memoryStore(ns: string): Promise<MemoryStore> {
    await this.initialize();
    await this.bindNamespace(ns);
    return new MemoryStore(this.database, ns, undefined, ownerIds(this.env));
  }

  async rememberFromOwner(ns: string, input: Omit<MemoryInput, "ns">, options: { supersedes?: number }, source: { inputId: string; generation: number }): ReturnType<MemoryStore["remember"]> {
    const origin = await this.env.THREAD.getByName("owner").validateMemorySource(source);
    if (!origin) throw new Error("memory_source_denied");
    return (await this.memoryStore(ns)).remember({ ...input, ...origin }, options);
  }

  private async memoryBinding(input: InboundRow, ns: string): Promise<MemoryBinding | undefined> {
    const principal = await this.resolvePolicyPrincipal(input);
    if (!principal) return;
    if (principal.domain === "external_untrusted" && input.kind === "agent") {
      return { ns, origin: "agent", owner: false, userId: "", turnId: input.turn_id ?? "", scope: ns, messageId: input.message_id };
    }
    if (principal.domain === "mission_continuation") {
      return {
        ns,
        origin: "subagent",
        owner: principal.owner,
        userId: principal.actor,
        turnId: input.turn_id!,
        scope: principal.replyChannel === "web" ? `web:${ns}` : ns === "owner" ? `private:${principal.actor}` : ns,
        messageId: input.message_id,
      };
    }
    // 已通过管理口令认证的网页管理员即 owner 本人，在群或私聊网页入口同样具备当前会话 mem_profile 写权限。
    const owner = isWebAdmin(input) ? true : ownerIds(this.env).includes(input.user_id);
    const expected = isWebAdmin(input) ? ns : owner && input.chat_kind === "private" ? "owner" : scopeOf(targetOf(input));
    if (expected !== ns || input.user_id === input.self_id) return;
    // 事件回合绑定 owner 只为读取范围；写记忆须经主人的一句话，因此不给写权限。
    return { ns, origin: isWeb(input) ? "web" : input.kind, owner: owner && input.kind !== "event", userId: input.user_id, turnId: input.turn_id!, scope: scopeOf(targetOf(input)), messageId: input.platform_message_id };
  }

  // 抽取、摘要与整理都是无工具的单次补全，优先使用独立后台轻量模型（其次子任务模型，最后主模型）；MEMORY_EXTRACT_MODEL 环境变量可显式覆盖模型 id。
  private readonly complete: ExtractComplete = async (prompt, signal) => {
    const settings = await this.loadSettings();
    const envModel = this.env.MEMORY_EXTRACT_MODEL?.trim();
    const selection = envModel
      ? { provider: settings.model.provider, id: envModel }
      : settings.backgroundModel ?? settings.subagentModel ?? settings.model;
    signal.throwIfAborted();
    return directComplete(
      captureModels(this.models(), this.env, this.ctx, { thread: await this.namespace(), actor: "thread", purpose: "background" }),
      selection.provider,
      selection.id,
      selection.reasoningEffort,
    )(prompt, signal);
  };

  /** 抽取判定读 60 秒缓存；接纳输入时传 fresh，面板改的模型下一回合就生效。 */
  private async loadSettings(fresh = false): Promise<Settings> {
    let cache = this.settingsCache;
    if (fresh || !cache || Date.now() - cache.at >= SETTINGS_TTL_MS) {
      const load: Promise<Settings> = this.env.REGISTRY.getByName("main").executionSettings().then(snapshot => {
        const current = this.settingsCache;
        if (current && current.load !== load) return current.load;
        this.catalogs = hydrateCatalogs(snapshot);
        return effectiveSettings(this.env, snapshot.overrides);
      });
      cache = this.settingsCache = { at: Date.now(), load };
      load.catch(() => { if (this.settingsCache?.load === load) this.settingsCache = undefined; });
    }
    return cache.load;
  }

  private async extractEnabled(ns: string): Promise<boolean> {
    if (!ns) return false;
    // 取不到设置时不抽取：面板可能刚关掉这个命名空间，宁可漏一轮也不按过期配置调用模型。
    try { return (await this.loadSettings()).extractNamespaces.includes(ns); }
    catch { return false; }
  }

  private async extractor(store: MemoryStore): Promise<MemoryExtractor> {
    const enabled = await this.extractEnabled(store.ns);
    return new MemoryExtractor(store, this.complete, () => enabled);
  }

  private scheduleProfileSelfHeal(ns: string): void {
    if (!ns) return;
    if (this.selfHealingProfile) { this.selfHealRerun = true; return; }
    this.selfHealRerun = false;
    const job = (async () => {
      try {
        const store = new MemoryStore(this.database, ns, undefined, ownerIds(this.env));
        do {
          this.selfHealRerun = false;
          if (!(await store.profile()).text.trim()) break;
          await synthesizeProfile(store, this.complete, { force: true, rebuild: true });
          await this.projection.flush();
        } while (this.selfHealRerun);
      } catch (error) {
        logDiag(this.env, this.ctx, { level: "warn", event: "profile_self_heal_failed", thread: ns, error });
      } finally {
        this.selfHealingProfile = undefined;
        if (this.selfHealRerun) {
          this.selfHealRerun = false;
          this.scheduleProfileSelfHeal(ns);
        }
      }
    })();
    this.selfHealingProfile = job;
    this.ctx.waitUntil(job);
  }

  override async alarm(): Promise<void> {
    this.modelAlarm.dispatch();
    await this.initialize();
    this.ctx.waitUntil(this.projection.flush());
    const store = new MemoryStore(this.database, await this.namespace());
    // 先续约再领取；同时到达的新输入会重新设置 AGENT_WAKE，finally 不会丢掉它。
    const requested = await this.database.transaction(async () => {
      const requested = await this.ctx.storage.get<boolean>(AGENT_WAKE);
      await this.ctx.storage.delete(AGENT_WAKE);
      await this.ctx.storage.setAlarm(this.modelAlarm.pending ? Date.now() : Date.now() + RECOVERY_MS);
      return requested;
    });
    try {
      for (const command of this.alarmCommands.splice(0)) await command();
      await this.subagents.expire(Date.now()).catch(async error => {
        logDiag(this.env, this.ctx, { event: "subagent_expire_failed", thread: await this.namespace().catch(() => undefined), error });
      });
      if (requested !== undefined || await this.ctx.storage.get(RUNTIME_WAKE) !== undefined ||
          await this.database.get("SELECT 1 FROM inbound WHERE status='queued' LIMIT 1")) {
        await this.pump(requested ?? false);
      }
      const runtime = await this.runtime;
      if (runtime) await this.runtimeWake(runtime.harness.wake());
      // 抽取可能等待模型；后台继续，避免占住唯一的 alarm、阻塞新消息和插话。有进行中回合时刚入队项尊重冷却窗口。
      const busy = Boolean(await this.database.get("SELECT 1 FROM inbound WHERE status='queued' LIMIT 1"));
      this.extracting ??= this.extractor(store).then(extractor => extractor.drain(busy ? EXTRACT_ALARM_DELAY_MS : 0)).finally(async () => {
        this.extracting = undefined;
        await this.rearmAlarm();
      });
      this.ctx.waitUntil(this.extracting);
    } finally {
      await this.rearmAlarm();
    }
  }

  async maintain(job: MaintenanceJob): Promise<MaintenanceReport> {
    await this.initialize();
    await this.syncDeliveries();
    if(job.kind==="retention")await this.collectAssets();
    const config = threadOpsSettings((await this.env.REGISTRY.getByName("main").opsSettings()).value, await this.namespace());
    if (job.kind === "consolidate" && !config.consolidate) return { kind: "consolidate", status: "skipped" };
    return runMaintenanceJob(job.kind, { db: this.database, kv: this.ctx.storage, store: new MemoryStore(this.database, await this.namespace(), undefined, ownerIds(this.env)),
      complete: this.complete, config, now: job.now });
  }

  private async sessionGeneration(): Promise<number> {
    return (await this.database.get<{ generation: number }>("SELECT generation FROM session_state WHERE id=1"))?.generation ?? 0;
  }

  /** 原生 write 的 requestId 是唯一恢复凭据；SQLite 元数据先占新代，恢复时只补同一 reset。 */
  private async recoverSessionReset(root: Conversation): Promise<void> {
    const pending = await this.database.all<{ request_id: string; generation: number; label: string; at: number }>(
      "SELECT * FROM session_resets WHERE status='pending' ORDER BY generation");
    for (const command of pending) {
      await root.submit({ type: "write", requestId: "admin-reset:" + command.request_id,
        entry: { kind: "pi.reset", head: "self", data: { label: command.label, at: command.at, generation: command.generation } } }, context);
      await this.database.run("UPDATE session_resets SET status='done' WHERE request_id=?", command.request_id);
    }
  }

  async resetSession(thread: string, requestId: string, label: string): Promise<{ status: "reset"; generation: number } | { error: "busy" | "request_conflict" }> {
    return this.onAlarm(() => this.serial(async () => {
      await this.initialize();
      await this.bindNamespace(thread);
      const normalized = label.trim() || "已归档会话";
      const previous = await this.database.get<{ generation: number; label: string }>("SELECT * FROM session_resets WHERE request_id=?", requestId);
      if (previous && previous.label !== normalized) return { error: "request_conflict" };
      const runtime = await this.open();
      if (previous) { await this.recoverSessionReset(runtime.root); return { status: "reset", generation: previous.generation }; }
      if (!await this.idle(runtime) || await this.database.get("SELECT 1 FROM inbound WHERE status='queued' LIMIT 1")) return { error: "busy" };
      const live = await runtime.harness.snapshot(LiveDoc, runtime.root.id, context);
      if (live?.compactions?.length) return { error: "busy" };
      const generation = await this.sessionGeneration();
      await this.env.BRIDGE.getByName("napcat").cancelQueued({thread,generation});
      // 先取消子任务；并发的迟到汇报会由 generation 检查拒绝。
      await Promise.all((await this.subagents.list()).filter(item => item.status === "running").map(item => this.subagents.cancel(item.id)));
      await this.database.transaction(async tx => {
        await tx.run("INSERT INTO session_resets VALUES (?,?,?,?,'pending')", requestId, generation + 1, normalized, Date.now());
        await tx.run("UPDATE session_state SET generation=? WHERE id=1", generation + 1);
      });
      await this.recoverSessionReset(runtime.root);
      await this.audit("session_reset", { requestId, generation: generation + 1 });
      return { status: "reset", generation: generation + 1 };
    }));
  }

  async compactSession(thread: string, instructions?: string): Promise<{ status: "started"; taskId: number } | { error: "busy" }> {
    return this.onAlarm(() => this.serial(async () => {
      await this.initialize();
      await this.bindNamespace(thread);
      const runtime = await this.open();
      const { root, harness } = runtime;
      const live = await harness.snapshot(LiveDoc, root.id, context);
      if (live?.compactions?.length || this.switchCompacting) return { error: "busy" as const };
      const desired = await this.loadSettings(true).then(s => s.model, () => runtime.selection);
      if (!sameSelection(desired, runtime.selection) && await this.idle(runtime) && !await this.modelCallable(runtime.selection)) {
        await root.configure(modelChange(desired), context);
        runtime.selection = desired;
      }
      if (await this.idle(runtime)) runtime.clearTraceBinding();
      const task = await withTraceInput(`compact:${crypto.randomUUID()}`, () => root.compact(instructions, context));
      this.ctx.waitUntil(harness.waitForTask(task, context).then(async result => {
        if (!sameSelection(desired, runtime.selection) && await this.idle(runtime)) {
          await root.configure(modelChange(desired), context);
          runtime.selection = desired;
        }
        await this.audit("session_compact", { taskId: Number(task), status: result.state.status });
      }).catch(() => {}));
      return { status: "started" as const, taskId: Number(task) };
    }));
  }

  async stop(): Promise<{ stopped: boolean }> {
    await this.initialize();
    const queuedIds = (await this.database.all<{ message_id: string }>("SELECT message_id FROM inbound WHERE status='queued'")).map(row => row.message_id);
    await Promise.all([
      this.sandboxTasks.revokeAll(queuedIds),
      this.missions.revokeAll(queuedIds),
    ]);
    const children = (await this.subagents.list()).filter(child => child.status === "running");
    await Promise.all(children.map(child => this.subagents.cancel(child.id)));
    if (!await this.database.get("SELECT 1 FROM inbound WHERE status = 'queued' LIMIT 1")) return { stopped: children.length > 0 };
    const idle = await this.onAlarm(() => this.serial(async () => {
      const waiting = await this.database.all<{ message_id: string }>("UPDATE inbound SET status='failed' WHERE status='queued' AND when_busy IS NULL RETURNING message_id");
      for (const row of waiting) this.track(row.message_id, undefined);
      return { completion: (await this.open()).root.abort(context) };
    }));
    this.ctx.waitUntil(idle.completion);
    const ns = await this.namespace();
    if (ns) {
      if (this.runtime) await this.runtime.then(runtime => { runtime.clearTraceBinding(); return runtime.flushTelemetry(); }).catch(() => {});
      this.ctx.waitUntil(this.env.REQUESTS.getByName("main").settleRunningTools(ns, "thread", undefined, "aborted", Date.now()).catch(() => {}));
    }
    // 中止在第一次提交时就已生效；等待 QQ 回执的发送工具要到自身超时才结束，不让管理请求一直挂着。
    await Promise.race([idle.completion, scheduler.wait(2000)]);
    return { stopped: true };
  }



  private async workspaceAdmin(thread:string):Promise<WorkspaceAdminApi>{
    await this.initialize();await this.bindNamespace(thread);
    return createWorkspaceAdminApi({
      authorize:async()=>{},
      current:()=>this.env.SANDBOX.getByName(thread),
      child:async id=>{
        const row=await this.database.get<{origin_json:string;identity_json:string}>("SELECT origin_json,identity_json FROM subagents WHERE id=?",id);
        if(!row||thread!=="owner")throw new Error("workspace_denied");
        const origin=JSON.parse(row.origin_json) as SubagentOrigin,identity=JSON.parse(row.identity_json) as SubagentIdentity;
        if(origin.generation!==await this.sessionGeneration()||!origin.capabilities?.coding||!identity.as?.owner)throw new Error("workspace_denied");
        const idOfResource=origin.capabilities.sandboxId;
        const resource=idOfResource===undefined ? null : await this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(thread,idOfResource);
        if(idOfResource!==undefined&&!resource)throw new Error("workspace_denied");
        const sourceName=resource?.name ?? subagentName(thread,id);
        return {sourceName,sandbox:this.env.SANDBOX.getByName(sourceName)};
      },
    });
  }
  async workspaceResetRuntime(thread:string){return (await this.workspaceAdmin(thread)).resetRuntime();}
  async workspaceMergeChild(thread:string,input:WorkspaceMergeInput){return (await this.workspaceAdmin(thread)).mergeChild(input);}

  private async collectAssets():Promise<void>{
    const ns=await this.namespace();
    if(!ns)return;
    await this.env.SANDBOX.getByName(ns).gc({dryRun:false,batchSize:100});
    const resources=await this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner")
      .maintenancePage(ns,await this.ctx.storage.get<string>("asset-gc-resource"));
    for(const resource of resources.resources)if(resource.name!==ns)await this.env.SANDBOX.getByName(resource.name).gc({dryRun:false,batchSize:100});
    if(resources.cursor)await this.ctx.storage.put("asset-gc-resource",resources.cursor);else await this.ctx.storage.delete("asset-gc-resource");
    const after=await this.ctx.storage.get<number>("asset-gc-child")??0;
    const children=await this.database.all<{rowid:number;id:string}>("SELECT rowid,id FROM subagents WHERE rowid>? ORDER BY rowid LIMIT 5",after);
    for(const child of children)await this.env.SANDBOX.getByName(subagentName(ns,child.id)).gc({dryRun:false,batchSize:100});
    await this.ctx.storage.put("asset-gc-child",children.length===5?children[children.length-1]!.rowid:0);
    if(ns==="owner"){
      const result=await gcMediaTickets(this.env.ASSETS,{limit:1000,cursor:await this.ctx.storage.get<string>("asset-gc-tickets")});
      if(result.cursor)await this.ctx.storage.put("asset-gc-tickets",result.cursor);else await this.ctx.storage.delete("asset-gc-tickets");
    }
  }

  private async currentMcpAuthority(original: McpAuthority) {
    if (original.continuationInputId) {
      const input = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", original.continuationInputId);
      return this.mcpAuthority(input);
    }
    if (original.kind === "agent") {
      const scope = await this.namespace();
      if (original.scope !== scope || original.actor !== "agent:" + scope || original.replyChannel !== "qq"
        || original.generation !== await this.sessionGeneration()) return;
      const input = await this.database.get<InboundRow>("SELECT * FROM inbound WHERE kind='agent' AND session_generation=? ORDER BY rowid DESC LIMIT 1", original.generation);
      return this.mcpAuthority(input);
    }
    if (original.subagentId) {
      const access = await this.subagentAccess(original.subagentId, true), snapshot = access?.capabilities.mcp;
      return access && snapshot && snapshot.scope === original.scope && snapshot.actor === original.actor && snapshot.generation === original.generation
        && snapshot.replyChannel === original.replyChannel ? { authority: access.authority, snapshot } : undefined;
    }
    const input = await this.database.get<InboundRow>('SELECT * FROM inbound WHERE user_id=? AND reply_channel=? AND session_generation=? AND kind=? ORDER BY rowid DESC LIMIT 1',
      original.actor, original.replyChannel, original.generation, original.kind);
    return this.mcpAuthority(input);
  }

  private async hasMcpGrants(scope: string) {
    if (!this.ctx.id.equals(this.env.THREAD.idFromName(scope))) throw new Error("thread namespace mismatch");
    return !!await this.database.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcp_access'");
  }
  async mcpGrants(scope: string) {
    if (!await this.hasMcpGrants(scope)) return [];
    const rows = await this.database.all<{ value_json: string }>("SELECT value_json FROM mcp_access WHERE scope=? ORDER BY server_id", scope);
    return rows.map(row => JSON.parse(row.value_json) as import("./mcp/policy").McpGrant);
  }
  async mcpGrant(scope: string, server: string) {
    if (!await this.hasMcpGrants(scope)) return null;
    const row = await this.database.get<{ value_json: string }>("SELECT value_json FROM mcp_access WHERE scope=? AND server_id=?", scope, server);
    return row ? JSON.parse(row.value_json) as import("./mcp/policy").McpGrant : null;
  }
  mcpSetAccess(...args: Parameters<McpAdmin['mcpSetAccess']>): ReturnType<McpAdmin['mcpSetAccess']> { return this.mcpAdmin.mcpSetAccess(...args); }
  mcpReviewApproval(...args: Parameters<McpAdmin['mcpReviewApproval']>): ReturnType<McpAdmin['mcpReviewApproval']> { return this.mcpAdmin.mcpReviewApproval(...args); }
  refreshMcp(...args: Parameters<McpAdmin['refreshMcp']>): ReturnType<McpAdmin['refreshMcp']> { return this.mcpAdmin.refreshMcp(...args); }
  recordMcpChange(...args: Parameters<McpAdmin['recordMcpChange']>): ReturnType<McpAdmin['recordMcpChange']> { return this.mcpAdmin.recordMcpChange(...args); }

  async saveMemory(ns: string, id: number | null, input: MemoryEditor) {
    if (containsSecret(input.text) || input.subject && containsSecret(input.subject) || !input.text.trim()
      || input.until != null && input.since != null && input.until <= input.since
      || input.kind !== "commitment" && (input.due_at != null || input.done_at != null)) throw new Error("memory_admin:invalid");
    const store = await this.memoryStore(ns);
    if (input.kind === "commitment") {
      if (id === null) throw new Error("memory_admin:invalid");
      const before = await store.get(id);
      if (!before) throw new Error("memory_admin:not_found");
      if (before.kind !== "commitment") throw new Error("memory_admin:invalid");
    }
    try {
      const row = id === null ? (await store.remember({ ...input, author: "dashboard" })).row : await store.update(id, input, "dashboard");
      await this.projection.flush();
      return row;
    } catch (error) {
      if (error instanceof MemoryStoreError) throw new Error(error.message === "not_found" ? "memory_admin:not_found" : "memory_admin:invalid");
      throw error;
    }
  }
  async forgetMemory(ns: string, id: number): Promise<{ status: "forgotten" | "not_found" }> {
    const store = await this.memoryStore(ns);
    if (!await store.forget(id)) return { status: "not_found" };
    await this.projection.flush();
    this.scheduleProfileSelfHeal(ns);
    return { status: "forgotten" };
  }
  async restoreMemory(ns: string, id: number) {
    const store = await this.memoryStore(ns);
    const row = await store.restore(id);
    if (!row) throw new Error("memory_admin:not_found");
    await this.projection.flush();
    return row;
  }
  async consolidateMemory(ns: string) {
    const store = await this.memoryStore(ns);
    const report = await runConsolidate({ store, kv: this.ctx.storage, complete: this.complete, now: Date.now() }, { force: true });
    await this.projection.flush();
    return report;
  }
  async writeProfile(ns: string, text: string, expected: string): Promise<{ status: "ok" | "conflict"; current: Profile } | { status: "invalid"; reason: string }> {
    const store = await this.memoryStore(ns);
    try {
      const result = await store.writeProfile(text, expected);
      await this.projection.flush();
      return { status: result.ok ? "ok" : "conflict", current: result.current };
    } catch (error) {
      if (error instanceof MemoryStoreError) return { status: "invalid", reason: error.message };
      throw error;
    }
  }

}
