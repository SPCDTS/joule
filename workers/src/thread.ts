import type { AgentMessage, AgentSend } from "./communication/model";
import type { AgentTicket } from "./communication/service";
import { McpAdmin } from "./mcp/admin";
import { openThreadRuntime, applyToolProfile, type Runtime } from "./thread/runtime";
import { isWeb, isWebAdmin, profileOf, targetOf, type InboundRow, type ToolProfile } from "./thread/model";
import { ThreadAgentComm } from "./thread/agent-comm";
import { ThreadDeliveryHost } from "./thread/delivery-host";
import { ThreadMemoryHost } from "./thread/memory-host";
import { ThreadPolicyHost } from "./thread/policy-host";
import { ThreadScheduleHost } from "./thread/schedule-host";
import { ThreadSubagentHost } from "./thread/subagent-host";
import { injectTurnContexts, prepareTurnContexts, type TurnContextDeps } from "./thread/turn-context";
import { decodeFileRead } from "./sandbox/read";
import { ProjectionPublisher, observeWrites } from "./requests/projection";
import { MCP_POLICY_SCHEMA } from "./mcp/policy";
import type { DeliverySource } from "./delivery";
import { MediaRepository, gcMediaTickets, type AssetRef } from "./media/repository";
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type Harness, type Conversation, type Submission } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { Env } from "./env";
import { withTraceInput } from "./requests/pi-telemetry";
import { inboundKey, ownerIds, scopeOf, type InboundInput, type Target, type TurnKind } from "./policy";
import { threadOpsSettings, type ModelSelection } from "./settings";
import { MESSAGE_SCHEMA, recordMessage, withReplyContext } from "./context";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { ModelAlarm, compactAndSwitchModel, isModelCallable, modelChange, openModels, planSwitchCompaction, remoteCredentials, sameSelection } from "./models";
import { classifyError, logDiag } from "./shared/diagnostics";
import { wakeBy as wakeAlarmBy } from "./shared/alarm";
import { MEMORY_SCHEMA, MemoryStore } from "./memory/store";
import { EXTRACT_ALARM_DELAY_MS } from "./memory/extractor";
import { runMaintenanceJob, type MaintenanceJob, type MaintenanceReport } from "./maintenance";
import { MCP_CATALOG_SCHEMA } from "./mcp/catalog";
import { SkillCatalog } from "./skills";
import { ParentSubagents, SUBAGENT_SCHEMA } from "./subagent/parent";
import { subagentName, RETENTION_MS } from "./subagent/model";
import { MISSION_SCHEMA, MissionStore } from "./auth/policy";

const context = BACKGROUND_CONTEXT;
type TurnResult = { status: "done" | "failed" };
type Admission = { completion: Promise<TurnResult> };
const AGENT_WAKE = "agent_wake";
const RUNTIME_WAKE = "runtime_wake";
const RECOVERY_MS = 65_000;

export class ThreadDO extends DurableObject<Env> {
  private readonly modelAlarm = new ModelAlarm(this.ctx);
  private readonly projection = new ProjectionPublisher(this.ctx, this.env, async () => { const ns = await this.namespace(); return ns ? "thread:" + ns : ""; }, at => this.wakeBy(at));
  private readonly observedStorage = observeWrites(this.ctx.storage, () => this.projection.changed());
  private readonly database = new DurableObjectSqliteDatabase(this.observedStorage);
  private readonly missions = new MissionStore(this.database);
  private initialized?: Promise<void>;
  private modelsCache?: MutableModels;
  private runtime?: Promise<Runtime>;
  private admissions: Promise<void> = Promise.resolve();
  private readonly waiters = new Map<string, (admission: Admission | undefined) => void>();
  private readonly settling = new Map<string, Admission>();
  private readonly alarmCommands: (() => Promise<void>)[] = [];
  private runtimeStarted = false;
  private extracting?: Promise<void>;
  private idleWait?: Promise<void>;
  private switchCompacting?: Promise<void>;
  private readonly skills = new SkillCatalog(() => this.env.REGISTRY.getByName("main"));
  private readonly subagents = new ParentSubagents({
    db: this.database, env: this.env, ctx: this.ctx, thread: () => this.namespace(),
    communicate: (to, text, seed, identity, ticket, childModel, childSteer) =>
      this.sendAgentMessage({ to, text, ...(childModel ? { childModel } : {}), ...(childSteer ? { childSteer: true as const } : {}) }, seed, ticket, undefined, identity),
    reserveCommunication: (args, seed, at, generation) => this.reserveAgentMessage(args, seed, at, generation),
    wake: input => this.queueInput(input), wakeBy: at => this.wakeBy(at), audit: (kind, detail) => this.audit(kind, detail),
  });

  private readonly deliveryHost = new ThreadDeliveryHost({
    env: this.env, ctx: this.ctx, database: this.database,
    initialize: () => this.initialize(), namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(),
    resolvePolicyPrincipal: (input, opts) => this.resolvePolicyPrincipal(input, opts),
  });
  private readonly policyHost = new ThreadPolicyHost({
    env: this.env, database: this.database, missions: this.missions,
    namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(),
    subagentAccess: (id, completed) => this.subagentAccess(id, completed),
    agentAuthority: input => this.agentComm.agentAuthority(input),
    subagentReportSource: input => this.subagentHost.subagentReportSource(input),
  });
  private readonly scheduleHost = new ThreadScheduleHost({
    env: this.env, ctx: this.ctx, database: this.database, settling: this.settling,
    initialize: () => this.initialize(), namespace: () => this.namespace(),
    openHarness: async () => (await this.open()).harness, requestPump: afterIdle => this.requestPump(afterIdle),
    resolvePolicyPrincipal: (input, opts) => this.resolvePolicyPrincipal(input, opts),
  });
  private readonly agentComm = new ThreadAgentComm({
    env: this.env, ctx: this.ctx, database: this.database, missions: this.missions, subagents: this.subagents,
    initialize: () => this.initialize(), namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(),
    serial: work => this.serial(work), armPump: afterIdle => this.armPump(afterIdle), audit: (kind, detail) => this.audit(kind, detail),
    resolvePolicyPrincipal: (input, opts) => this.resolvePolicyPrincipal(input, opts),
    codingPrincipalForInput: input => this.codingPrincipalForInput(input),
    subagentAccess: (id, completed) => this.subagentAccess(id, completed),
  });
  private readonly subagentHost = new ThreadSubagentHost({
    env: this.env, ctx: this.ctx, database: this.database, missions: this.missions, subagents: this.subagents, skills: this.skills,
    initialize: () => this.initialize(), namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(),
    openMcp: async () => (await this.open()).mcp, audit: (kind, detail) => this.audit(kind, detail),
    resolvePolicyPrincipal: (input, opts) => this.resolvePolicyPrincipal(input, opts),
    codingAccess: principal => this.policyHost.codingAccess(principal),
    codingPrincipalForInput: input => this.codingPrincipalForInput(input),
    mcpAuthority: input => this.policyHost.mcpAuthority(input),
  });
  private readonly memoryHost = new ThreadMemoryHost({
    env: this.env, ctx: this.ctx, database: this.database, projectionFlush: () => this.projection.flush(),
    initialize: () => this.initialize(), bindNamespace: ns => this.bindNamespace(ns), namespace: () => this.namespace(),
    sessionGeneration: () => this.sessionGeneration(), models: () => this.models(),
    resolvePolicyPrincipal: (input, opts) => this.resolvePolicyPrincipal(input, opts),
    ownerTurnKind: input => this.scheduleHost.ownerTurnKind(input),
  });
  private readonly mcpAdmin = new McpAdmin({
    env: this.env, initialize: () => this.initialize(),
    prepare: async scope => { await this.initialize(); await this.bindNamespace(scope); }, open: async () => (await this.open()).mcp,
    generation: () => this.sessionGeneration(), currentAuthority: original => this.policyHost.currentMcpAuthority(original),
    publish: () => this.projection.flush(), audit: (kind, detail) => this.audit(kind, detail),
  });

  private turnContextDeps(): TurnContextDeps {
    return {
      env: this.env, ctx: this.ctx, database: this.database,
      namespace: () => this.namespace(), sessionGeneration: () => this.sessionGeneration(),
      resolvePolicyPrincipal: (input, opts) => this.resolvePolicyPrincipal(input, opts),
      loadSettings: () => this.loadSettings(),
    };
  }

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
      await this.missions.ensureWorkspaceEpochColumn(tx);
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

  async ingest(input: InboundInput): Promise<{ repliedToSelf: boolean }> {
    await this.initialize();
    // 汇报来自本线程自己派出的子 agent，命名空间在派出时已绑定；userId 可能为空（基础权限），不能按它重算命名空间。
    if (input.kind === "subagent") return { repliedToSelf: false };
    const ns = this.deliveryHost.targetThread(input.target);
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
    return this.modelsCache ??= openModels(this.env, remoteCredentials(() => this.env.REGISTRY.getByName("main")), this.modelAlarm.fetch, () => this.memoryHost.getCatalogs());
  }

  private async openRuntime(): Promise<Runtime> {
    await this.initialize();
    return openThreadRuntime({
      env: this.env, ctx: this.ctx, observedStorage: this.observedStorage, database: this.database, skills: this.skills, subagents: this.subagents,
      namespace: () => this.namespace(), models: () => this.models(), modelFetch: this.modelAlarm.fetch, loadSettings: fresh => this.loadSettings(fresh),
      installProjection: () => this.projection.install(), currentInput: (harness, read, id, ctx) => this.currentInput(harness, read, id, ctx),
      currentRunInputId: (harness, read, id, ctx) => this.currentRunInputId(harness, read, id, ctx),
      prepareTurnContexts: (harness, read, id, ctx) => prepareTurnContexts(this.turnContextDeps(), harness, read, id, ctx),
      injectTurnContexts: (id, messages) => injectTurnContexts(this.database, id, messages),
      memoryBinding: (input, ns) => this.memoryHost.memoryBinding(input, ns), sessionGeneration: () => this.sessionGeneration(),
      agentSend: (input, args, seed, ticket) => this.sendAgentMessage(args, seed, ticket, input),
      agentReserve: async (input, args, seed, at) => {
        if (input.session_generation !== await this.sessionGeneration()) throw new Error("agent_session_revoked");
        await this.agentComm.narrowAgentRecipient(args, input);
        return this.reserveAgentMessage(args, seed, at, input.session_generation);
      },
      exportAgentFile: async (input, path, scope, name) => {
        const file = await this.agentComm.readAgentBlob(input, path);
        const { assertNoCredentials } = await import("./communication/model");
        assertNoCredentials(new TextDecoder().decode(file.bytes), path);
        assertNoCredentials("", name);
        return new MediaRepository({ bucket: this.env.ASSETS, scope }).put({ ...file, name: name ?? file.name });
      },
      readAgentFile: async (input, path, options) => decodeFileRead((await this.agentComm.readAgentBlob(input, path)).bytes, options),
      ownerTurnKind: input => this.scheduleHost.ownerTurnKind(input),
      codingPrincipal: input => this.codingPrincipalForInput(input),
      policyPrincipal: input => this.resolvePolicyPrincipal(input),
      subagentCaller: (input, selection) => this.subagentCaller(input, selection), scheduleAccess: input => this.scheduleAccess(input),
      mcpAuthority: input => this.policyHost.mcpAuthority(input), deliver: (input, text, outputId, options) => this.deliver(input, text, outputId, options),
      syncSelfModel: async () => {
        // 仅刷新本线程设置与动态目录缓存；运行中的回合继续用原模型收尾，新模型在 pump() 的空闲边界生效。
        await this.loadSettings(true);
      },
      scheduleProfileSelfHeal: ns => this.memoryHost.scheduleProfileSelfHeal(ns),
      audit: (kind, detail) => this.audit(kind, detail), runtimeWake: wake => this.runtimeWake(wake),
      closed: () => { this.runtime = undefined; this.runtimeStarted = false; },
    });
  }

  private deliver(input: InboundRow, text: string, outputId: string, options?: { target?: Target; attachments?: AssetRef[] }) {
    return this.deliveryHost.deliver(input, text, outputId, options);
  }
  validateDeliverySource(source: DeliverySource, target: Target): Promise<boolean> { return this.deliveryHost.validateDeliverySource(source, target); }
  markRecalled(scope: string, messageId: string): Promise<void> { return this.deliveryHost.markRecalled(scope, messageId); }

  private audit(kind: string, detail: object): Promise<unknown> {
    return this.database.run("INSERT INTO events(at, kind, detail) VALUES (?, ?, ?)", Date.now(), kind, JSON.stringify(detail));
  }

  private async admit({ harness, root, mcp, syncSchedule }: Runtime, row: InboundRow): Promise<Submission> {
    await syncSchedule(isWebAdmin(row) || row.kind === "schedule");
    await mcp.syncConfig(await this.env.REGISTRY.getByName("main").mcpConfig(await this.namespace()));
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

  private async compactAndSwitchModel(runtime: Runtime, selection: ModelSelection, keepRecentTokens: number): Promise<void> {
    await compactAndSwitchModel(runtime, () => this.models(), selection, keepRecentTokens, {
      onPrimaryCompacted: async (taskId, from) => {
        await this.audit("session_compact", { taskId, status: "terminal", reason: "model_switch", model: `${from.provider}/${from.id}` });
      },
      onPrimaryFailed: async (from, to, error) => {
        logDiag(this.env, this.ctx, { level: "warn", event: "model_switch_compact_failed", thread: await this.namespace().catch(() => undefined), ...(error !== undefined ? { error } : {}), detail: { from: `${from.provider}/${from.id}`, to: `${to.provider}/${to.id}` } });
      },
      onFallbackCompacted: async (taskId, to) => {
        await this.audit("session_compact", { taskId, status: "terminal", reason: "model_switch_fallback", model: `${to.provider}/${to.id}` });
      },
      onFallbackFailed: async error => {
        logDiag(this.env, this.ctx, { level: "warn", event: "model_switch_fallback_compact_failed", thread: await this.namespace().catch(() => undefined), error });
      },
    });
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
      catch (error) {
        const ns = await this.namespace();
        logDiag(this.env, this.ctx, { event: "thread_runtime_open_failed", thread: ns, error });
        const rows = await this.database.all<InboundRow>("SELECT * FROM inbound WHERE status='queued' ORDER BY rowid LIMIT 20");
        for (const row of rows) {
          await this.database.run("UPDATE inbound SET status = 'failed' WHERE message_id = ? AND status = 'queued'", row.message_id);
          this.track(row.message_id, undefined);
          await this.env.REGISTRY.getByName("main").recordTurn({
            scope: ns, origin: isWeb(row) ? "web" : "qq",
            outcome: error instanceof Error && /auth|unauthorized|credential/i.test(error.message) ? "auth_failed" : "failed",
          }).catch(err => {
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

  private async settle(messageId: string, submission: Submission): Promise<{ status: "done" | "failed" }> {
    let status: "done" | "failed" = "failed";
    let authFailed = false;
    let fallbackTurn: string | undefined;
    let answer: Awaited<ReturnType<Submission["wait"]>>["answer"];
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
      const extractor = await this.memoryHost.extractor(new MemoryStore(this.database, currentNs));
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
          scope: ns, origin: isWeb(row) ? "web" : "qq", outcome: status === "done" ? "ok" : authFailed ? "auth_failed" : "failed",
        }).catch(err => {
          logDiag(this.env, this.ctx, { event: "turn_outcome_report_failed", thread: ns, turnId: row.turn_id ?? undefined, error: err });
        });
        if (row.turn_id) {
          const settledAt = Date.now();
          const receivedAt = Math.round(row.received_at < 1e12 ? row.received_at * 1000 : row.received_at);
          const effectiveAdmittedAt = row.admitted_at ?? receivedAt;
          const timingQuery = (byTurn: boolean) => isWeb(row)
            ? `SELECT MIN(sent_at) AS first_sent, COALESCE(MAX(wait_ms), 0) AS delivery_wait FROM (
                 SELECT at AS sent_at, 0 AS wait_ms FROM web_outputs WHERE input_id ${byTurn ? "IN (SELECT message_id FROM inbound WHERE turn_id = ?)" : "= ?"}
                 UNION ALL
                 SELECT o.sent_at, o.sent_at - COALESCE(i.created_at, o.sent_at) AS wait_ms FROM outbox o LEFT JOIN outgoing_intents i ON i.id = o.delivery_id WHERE o.input_id ${byTurn ? "IN (SELECT message_id FROM inbound WHERE turn_id = ?)" : "= ?"}
               )`
            : `SELECT MIN(o.sent_at) AS first_sent, MAX(o.sent_at - COALESCE(i.created_at, o.sent_at)) AS delivery_wait FROM outbox o LEFT JOIN outgoing_intents i ON i.id = o.delivery_id WHERE o.input_id ${byTurn ? "IN (SELECT message_id FROM inbound WHERE turn_id = ?)" : "= ?"}`;
          let out = await this.database.get<{ first_sent: number | null; delivery_wait: number | null }>(
            timingQuery(false), ...(isWeb(row) ? [messageId, messageId] : [messageId]),
          );
          if (out?.first_sent == null) {
            out = await this.database.get<{ first_sent: number | null; delivery_wait: number | null }>(
              timingQuery(true), ...(isWeb(row) ? [row.turn_id, row.turn_id] : [row.turn_id]),
            );
          }
          this.ctx.waitUntil(this.env.REQUESTS.getByName("main").recordTurnTiming({
            thread: ns, turnId: row.turn_id, inputId: messageId, kind: row.kind, origin: isWeb(row) ? "web" : "qq", status,
            receivedAt, admittedAt: effectiveAdmittedAt, queueWaitMs: Math.max(0, effectiveAdmittedAt - receivedAt),
            firstDeliveredAt: out?.first_sent ?? null,
            deliveryWaitMs: out?.first_sent != null && out.delivery_wait != null ? Math.max(0, out.delivery_wait) : null,
            endedAt: settledAt, totalMs: Math.max(0, settledAt - receivedAt),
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
      if (row?.kind === "schedule") await this.scheduleHost.reportScheduleRun(row, status, answer);
      if (row?.kind === "event") {
        const outcome = await this.scheduleHost.eventStatus(row);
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
        const row = await tx.get<InboundRow>(
          `INSERT OR IGNORE INTO inbound
          (message_id, platform_message_id, user_id, self_id, text, received_at, status, chat_kind, chat_id, nickname, scope_name, kind, reply_channel, session_generation)
          VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, (SELECT generation FROM session_state WHERE id=1)) RETURNING *`,
          key, input.messageId, input.userId, input.selfId, input.text, input.time,
          input.target.kind, input.target.kind === "group" ? input.target.groupId : input.target.userId, input.nickname, input.scopeName ?? "", kind, input.replyChannel ?? "qq",
        );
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
    if (input.kind === "schedule") return { status: "queued" };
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
    return (await this.enqueue(input, false)) ? "accepted" : "duplicate";
  }

  private subagentReport(...args: Parameters<ThreadAgentComm["subagentReport"]>) { return this.agentComm.subagentReport(...args); }
  agentChildAllowed(...args: Parameters<ThreadAgentComm["agentChildAllowed"]>) { return this.agentComm.agentChildAllowed(...args); }
  agentChildWake(...args: Parameters<ThreadAgentComm["agentChildWake"]>) { return this.agentComm.agentChildWake(...args); }
  agentGeneration() { return this.agentComm.agentGeneration(); }
  private reserveAgentMessage(...args: Parameters<ThreadAgentComm["reserveAgentMessage"]>) { return this.agentComm.reserveAgentMessage(...args); }
  agentProof(...args: Parameters<ThreadAgentComm["agentProof"]>) { return this.agentComm.agentProof(...args); }
  private sendAgentMessage(...args: Parameters<ThreadAgentComm["sendAgentMessage"]>) { return this.agentComm.sendAgentMessage(...args); }
  private readAgentBlob(...args: Parameters<ThreadAgentComm["readAgentBlob"]>) { return this.agentComm.readAgentBlob(...args); }
  agentChildNarrow(...args: Parameters<ThreadAgentComm["agentChildNarrow"]>) { return this.agentComm.agentChildNarrow(...args); }
  agentReceive(message: AgentMessage) { return this.agentComm.agentReceive(message); }

  subagentContext(...args: Parameters<ThreadSubagentHost["subagentContext"]>) { return this.subagentHost.subagentContext(...args); }
  subagentMemory(...args: Parameters<ThreadSubagentHost["subagentMemory"]>) { return this.subagentHost.subagentMemory(...args); }
  cancelSubagent(...args: Parameters<ThreadSubagentHost["cancelSubagent"]>) { return this.subagentHost.cancelSubagent(...args); }
  validateSubagentAccess(...args: Parameters<ThreadSubagentHost["validateSubagentAccess"]>) { return this.subagentHost.validateSubagentAccess(...args); }
  private subagentAccess(...args: Parameters<ThreadSubagentHost["subagentAccess"]>) { return this.subagentHost.subagentAccess(...args); }
  subagentMcp(...args: Parameters<ThreadSubagentHost["subagentMcp"]>) { return this.subagentHost.subagentMcp(...args); }
  subagentSkill(...args: Parameters<ThreadSubagentHost["subagentSkill"]>) { return this.subagentHost.subagentSkill(...args); }
  subagentSkillList(...args: Parameters<ThreadSubagentHost["subagentSkillList"]>) { return this.subagentHost.subagentSkillList(...args); }
  subagentSkillBash(...args: Parameters<ThreadSubagentHost["subagentSkillBash"]>) { return this.subagentHost.subagentSkillBash(...args); }
  subagentCoding(...args: Parameters<ThreadSubagentHost["subagentCoding"]>) { return this.subagentHost.subagentCoding(...args); }
  subagentImportFile(...args: Parameters<ThreadSubagentHost["subagentImportFile"]>) { return this.subagentHost.subagentImportFile(...args); }
  subagentReadBlob(...args: Parameters<ThreadSubagentHost["subagentReadBlob"]>) { return this.subagentHost.subagentReadBlob(...args); }
  subagentWriteFile(...args: Parameters<ThreadSubagentHost["subagentWriteFile"]>) { return this.subagentHost.subagentWriteFile(...args); }
  subagentCreateOutputPrefix(...args: Parameters<ThreadSubagentHost["subagentCreateOutputPrefix"]>) { return this.subagentHost.subagentCreateOutputPrefix(...args); }
  subagentReadObject(...args: Parameters<ThreadSubagentHost["subagentReadObject"]>) { return this.subagentHost.subagentReadObject(...args); }
  subagentWriteObject(...args: Parameters<ThreadSubagentHost["subagentWriteObject"]>) { return this.subagentHost.subagentWriteObject(...args); }
  private subagentCaller(...args: Parameters<ThreadSubagentHost["subagentCaller"]>) { return this.subagentHost.subagentCaller(...args); }

  private resolvePolicyPrincipal(...args: Parameters<ThreadPolicyHost["resolvePolicyPrincipal"]>) { return this.policyHost.resolvePolicyPrincipal(...args); }
  private codingPrincipalForInput(...args: Parameters<ThreadPolicyHost["codingPrincipalForInput"]>) { return this.policyHost.codingPrincipalForInput(...args); }
  private mcpAuthority(...args: Parameters<ThreadPolicyHost["mcpAuthority"]>) { return this.policyHost.mcpAuthority(...args); }
  private currentMcpAuthority(...args: Parameters<ThreadPolicyHost["currentMcpAuthority"]>) { return this.policyHost.currentMcpAuthority(...args); }

  /** 调用方在数据库事务内合并时间，避免入站、模型恢复和维护任务覆盖彼此。 */
  private wakeBy(at: number): Promise<void> { return wakeAlarmBy(this.ctx.storage, at); }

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

  eventOutcome(...args: Parameters<ThreadScheduleHost["eventOutcome"]>) { return this.scheduleHost.eventOutcome(...args); }
  private scheduleAccess(...args: Parameters<ThreadScheduleHost["scheduleAccess"]>) { return this.scheduleHost.scheduleAccess(...args); }
  scheduleRunOutcome(...args: Parameters<ThreadScheduleHost["scheduleRunOutcome"]>) { return this.scheduleHost.scheduleRunOutcome(...args); }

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
        await tx.run(
          "INSERT INTO inbound(message_id,platform_message_id,user_id,self_id,text,received_at,status,chat_kind,chat_id,nickname,scope_name,kind,reply_channel,session_generation) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,'message','web',(SELECT generation FROM session_state WHERE id=1))",
          key, requestId, "admin:web", last?.self_id ?? "", text, Date.now() / 1000, kind, chatId, "网页管理员", last?.scope_name ?? "",
        );
        await this.armPump();
      });
      return { id: key, status: "queued" as const, duplicate: false };
    });
    return result;
  }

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

  recallForOwner(...args: Parameters<ThreadMemoryHost["recallForOwner"]>) { return this.memoryHost.recallForOwner(...args); }
  validateMemorySource(...args: Parameters<ThreadMemoryHost["validateMemorySource"]>) { return this.memoryHost.validateMemorySource(...args); }
  rememberFromOwner(...args: Parameters<ThreadMemoryHost["rememberFromOwner"]>) { return this.memoryHost.rememberFromOwner(...args); }
  private loadSettings(fresh = false) { return this.memoryHost.loadSettings(fresh); }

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
      this.extracting ??= this.memoryHost.extractor(store).then(extractor => extractor.drain(busy ? EXTRACT_ALARM_DELAY_MS : 0)).finally(async () => {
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
    await this.deliveryHost.syncDeliveries();
    if (job.kind === "retention") await this.collectAssets();
    const config = threadOpsSettings((await this.env.REGISTRY.getByName("main").opsSettings()).value, await this.namespace());
    if (job.kind === "consolidate" && !config.consolidate) return { kind: "consolidate", status: "skipped" };
    return runMaintenanceJob(job.kind, {
      db: this.database, kv: this.ctx.storage, store: new MemoryStore(this.database, await this.namespace(), undefined, ownerIds(this.env)),
      complete: this.memoryHost.complete, config, now: job.now,
    });
  }

  private async sessionGeneration(): Promise<number> {
    return (await this.database.get<{ generation: number }>("SELECT generation FROM session_state WHERE id=1"))?.generation ?? 0;
  }

  /** 原生 write 的 requestId 是唯一恢复凭据；SQLite 元数据先占新代，恢复时只补同一 reset。 */
  private async recoverSessionReset(root: Conversation): Promise<void> {
    const pending = await this.database.all<{ request_id: string; generation: number; label: string; at: number }>(
      "SELECT * FROM session_resets WHERE status='pending' ORDER BY generation");
    for (const command of pending) {
      await root.submit({
        type: "write", requestId: "admin-reset:" + command.request_id,
        entry: { kind: "pi.reset", head: "self", data: { label: command.label, at: command.at, generation: command.generation } },
      }, context);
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
      const generation = await this.sessionGeneration();
      await this.env.BRIDGE.getByName("napcat").cancelQueued({ thread, generation });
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
      if (!sameSelection(desired, runtime.selection) && await this.idle(runtime) && !await isModelCallable(this.models(), runtime.selection)) {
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
    await this.missions.revokeAll(queuedIds);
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

  private async collectAssets(): Promise<void> {
    const ns = await this.namespace();
    if (!ns) return;
    await this.env.SANDBOX.getByName(ns).gc({ dryRun: false, batchSize: 100 });
    const resources = await this.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner")
      .maintenancePage(ns, await this.ctx.storage.get<string>("asset-gc-resource"));
    for (const resource of resources.resources) if (resource.name !== ns) await this.env.SANDBOX.getByName(resource.name).gc({ dryRun: false, batchSize: 100 });
    if (resources.cursor) await this.ctx.storage.put("asset-gc-resource", resources.cursor); else await this.ctx.storage.delete("asset-gc-resource");
    if (ns === "owner") {
      const result = await gcMediaTickets(this.env.ASSETS, { limit: 1000, cursor: await this.ctx.storage.get<string>("asset-gc-tickets") });
      if (result.cursor) await this.ctx.storage.put("asset-gc-tickets", result.cursor); else await this.ctx.storage.delete("asset-gc-tickets");
    }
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

  saveMemory(...args: Parameters<ThreadMemoryHost["saveMemory"]>) { return this.memoryHost.saveMemory(...args); }
  forgetMemory(...args: Parameters<ThreadMemoryHost["forgetMemory"]>) { return this.memoryHost.forgetMemory(...args); }
  restoreMemory(...args: Parameters<ThreadMemoryHost["restoreMemory"]>) { return this.memoryHost.restoreMemory(...args); }
  consolidateMemory(...args: Parameters<ThreadMemoryHost["consolidateMemory"]>) { return this.memoryHost.consolidateMemory(...args); }
  writeProfile(...args: Parameters<ThreadMemoryHost["writeProfile"]>) { return this.memoryHost.writeProfile(...args); }
}
