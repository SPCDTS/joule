import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { PolicyPrincipal } from "../auth/policy";
import { recall, type RecallOptions } from "../context";
import type { Env } from "../env";
import { runConsolidate, synthesizeProfile } from "../maintenance/consolidate";
import { MemoryExtractor, directComplete, type ExtractComplete } from "../memory/extractor";
import { MemoryStore, MemoryStoreError } from "../memory/store";
import type { MemoryBinding } from "../memory/tools";
import type { MemoryEditor, MemoryInput, Profile } from "../memory/types";
import { hydrateCatalogs, type ProviderCatalogs } from "../models";
import { ownerIds, scopeOf, type TurnKind } from "../policy";
import { captureModels } from "../requests/capture";
import { effectiveSettings, type Settings } from "../settings";
import { logDiag } from "../shared/diagnostics";
import { containsSecret } from "../shared/redact";
import { isWeb, isWebAdmin, targetOf, type InboundRow } from "./model";

const SETTINGS_TTL_MS = 60_000;

export interface ThreadMemoryDeps {
  env: Env;
  ctx: DurableObjectState;
  database: DurableObjectSqliteDatabase;
  projectionFlush(): Promise<void>;
  initialize(): Promise<void>;
  bindNamespace(ns: string): Promise<void>;
  namespace(): Promise<string>;
  sessionGeneration(): Promise<number>;
  models(): MutableModels;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>;
  ownerTurnKind(input: InboundRow): TurnKind | undefined;
}

/** 记忆存储、抽取、整理与执行设置缓存宿主。 */
export class ThreadMemoryHost {
  private catalogs: ProviderCatalogs = {};
  private settingsCache?: { at: number; load: Promise<Settings> };
  private selfHealingProfile?: Promise<void>;
  private selfHealRerun = false;

  constructor(private readonly deps: ThreadMemoryDeps) {}

  getCatalogs(): ProviderCatalogs {
    return this.catalogs;
  }

  async recallForOwner(ns: string, scope: string, options: RecallOptions, source: { inputId: string; generation: number }): Promise<string> {
    if (!await this.deps.env.THREAD.getByName("owner").validateMemorySource(source)) throw new Error("context_denied");
    await this.deps.initialize();
    await this.deps.bindNamespace(ns);
    if (scope !== ns && !(ns === "owner" && scope.startsWith("private:") && ownerIds(this.deps.env).includes(scope.slice(8)))) throw new Error("context_denied");
    return recall(this.deps.database, scope, options);
  }

  async validateMemorySource(source: { inputId: string; generation: number }) {
    await this.deps.initialize();
    if (await this.deps.namespace() !== "owner" || source.generation !== await this.deps.sessionGeneration()) return;
    const input = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", source.inputId);
    if (!input || input.session_generation !== source.generation || this.deps.ownerTurnKind(input) !== "message" || input.user_id === input.self_id) return;
    return {
      author: isWebAdmin(input) ? "admin:web" : "qq:" + input.user_id,
      source_scope: isWeb(input) ? "web:owner" : scopeOf(targetOf(input)),
      source_message_id: input.platform_message_id,
      source_turn_id: input.turn_id,
    };
  }

  async memoryStore(ns: string): Promise<MemoryStore> {
    await this.deps.initialize();
    await this.deps.bindNamespace(ns);
    return new MemoryStore(this.deps.database, ns, undefined, ownerIds(this.deps.env));
  }

  async rememberFromOwner(
    ns: string,
    input: Omit<MemoryInput, "ns">,
    options: { supersedes?: number },
    source: { inputId: string; generation: number },
  ): ReturnType<MemoryStore["remember"]> {
    const origin = await this.deps.env.THREAD.getByName("owner").validateMemorySource(source);
    if (!origin) throw new Error("memory_source_denied");
    return (await this.memoryStore(ns)).remember({ ...input, ...origin }, options);
  }

  async memoryBinding(input: InboundRow, ns: string): Promise<MemoryBinding | undefined> {
    const principal = await this.deps.resolvePolicyPrincipal(input);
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
    const owner = isWebAdmin(input) ? true : ownerIds(this.deps.env).includes(input.user_id);
    const expected = isWebAdmin(input) ? ns : owner && input.chat_kind === "private" ? "owner" : scopeOf(targetOf(input));
    if (expected !== ns || input.user_id === input.self_id) return;
    // 事件回合绑定 owner 只为读取范围；写记忆须经主人的一句话，因此不给写权限。
    return { ns, origin: isWeb(input) ? "web" : input.kind, owner: owner && input.kind !== "event", userId: input.user_id, turnId: input.turn_id!, scope: scopeOf(targetOf(input)), messageId: input.platform_message_id };
  }

  // 抽取、摘要与整理都是无工具的单次补全，优先使用独立后台轻量模型（其次子任务模型，最后主模型）；MEMORY_EXTRACT_MODEL 环境变量可显式覆盖模型 id。
  readonly complete: ExtractComplete = async (prompt, signal) => {
    const settings = await this.loadSettings();
    const envModel = this.deps.env.MEMORY_EXTRACT_MODEL?.trim();
    const selection = envModel
      ? { provider: settings.model.provider, id: envModel }
      : settings.backgroundModel ?? settings.subagentModel ?? settings.model;
    signal.throwIfAborted();
    return directComplete(
      captureModels(this.deps.models(), this.deps.env, this.deps.ctx, { thread: await this.deps.namespace(), actor: "thread", purpose: "background" }),
      selection.provider,
      selection.id,
      selection.reasoningEffort,
    )(prompt, signal);
  };

  /** 抽取判定读 60 秒缓存；接纳输入时传 fresh，面板改的模型下一回合就生效。 */
  async loadSettings(fresh = false): Promise<Settings> {
    let cache = this.settingsCache;
    if (fresh || !cache || Date.now() - cache.at >= SETTINGS_TTL_MS) {
      const load: Promise<Settings> = this.deps.env.REGISTRY.getByName("main").executionSettings().then(snapshot => {
        const current = this.settingsCache;
        if (current && current.load !== load) return current.load;
        this.catalogs = hydrateCatalogs(snapshot);
        return effectiveSettings(this.deps.env, snapshot.overrides);
      });
      cache = this.settingsCache = { at: Date.now(), load };
      load.catch(() => { if (this.settingsCache?.load === load) this.settingsCache = undefined; });
    }
    return cache.load;
  }

  async extractEnabled(ns: string): Promise<boolean> {
    if (!ns) return false;
    // 取不到设置时不抽取：面板可能刚关掉这个命名空间，宁可漏一轮也不按过期配置调用模型。
    try { return (await this.loadSettings()).extractNamespaces.includes(ns); }
    catch { return false; }
  }

  async extractor(store: MemoryStore): Promise<MemoryExtractor> {
    const enabled = await this.extractEnabled(store.ns);
    return new MemoryExtractor(store, this.complete, () => enabled);
  }

  scheduleProfileSelfHeal(ns: string): void {
    if (!ns) return;
    if (this.selfHealingProfile) { this.selfHealRerun = true; return; }
    this.selfHealRerun = false;
    const job = (async () => {
      try {
        const store = new MemoryStore(this.deps.database, ns, undefined, ownerIds(this.deps.env));
        do {
          this.selfHealRerun = false;
          if (!(await store.profile()).text.trim()) break;
          await synthesizeProfile(store, this.complete, { force: true, rebuild: true });
          await this.deps.projectionFlush();
        } while (this.selfHealRerun);
      } catch (error) {
        logDiag(this.deps.env, this.deps.ctx, { level: "warn", event: "profile_self_heal_failed", thread: ns, error });
      } finally {
        this.selfHealingProfile = undefined;
        if (this.selfHealRerun) {
          this.selfHealRerun = false;
          this.scheduleProfileSelfHeal(ns);
        }
      }
    })();
    this.selfHealingProfile = job;
    this.deps.ctx.waitUntil(job);
  }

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
      await this.deps.projectionFlush();
      return row;
    } catch (error) {
      if (error instanceof MemoryStoreError) throw new Error(error.message === "not_found" ? "memory_admin:not_found" : "memory_admin:invalid");
      throw error;
    }
  }

  async forgetMemory(ns: string, id: number): Promise<{ status: "forgotten" | "not_found" }> {
    const store = await this.memoryStore(ns);
    if (!await store.forget(id)) return { status: "not_found" };
    await this.deps.projectionFlush();
    this.scheduleProfileSelfHeal(ns);
    return { status: "forgotten" };
  }

  async restoreMemory(ns: string, id: number) {
    const store = await this.memoryStore(ns);
    const row = await store.restore(id);
    if (!row) throw new Error("memory_admin:not_found");
    await this.deps.projectionFlush();
    return row;
  }

  async consolidateMemory(ns: string) {
    const store = await this.memoryStore(ns);
    const report = await runConsolidate({ store, kv: this.deps.ctx.storage, complete: this.complete, now: Date.now() }, { force: true });
    await this.deps.projectionFlush();
    return report;
  }

  async writeProfile(ns: string, text: string, expected: string): Promise<{ status: "ok" | "conflict"; current: Profile } | { status: "invalid"; reason: string }> {
    const store = await this.memoryStore(ns);
    try {
      const result = await store.writeProfile(text, expected);
      await this.deps.projectionFlush();
      return { status: result.ok ? "ok" : "conflict", current: result.current };
    } catch (error) {
      if (error instanceof MemoryStoreError) return { status: "invalid", reason: error.message };
      throw error;
    }
  }
}
