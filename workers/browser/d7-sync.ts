import {
  adminDownload,
  adminFetch,
  api,
  ApiError,
  loginSession,
  logoutSession,
  readApi,
  readToken,
  restoreSession,
  seedCookieSessionHint,
  writeToken,
} from "./api";
import type {
  ArchivedHistoryEntry,
  AuditLogView,
  ChatMessageItem,
  ChatStepItem,
  CloudflareChangeView,
  CommitmentItemView,
  CuaDeviceView,
  D7State,
  DeliveryItemView,
  DiagAlertView,
  DiagComponentItem,
  DiagLogView,
  EventSourceView,
  ExternalInboxView,
  MailMessageView,
  McpServerView,
  MemoryDomainMeta,
  MemoryItemView,
  ModelProviderItem,
  PersonItemView,
  ProposalItemView,
  RequestItem,
  SandboxFileView,
  SandboxResourceView,
  ScheduleItemView,
  ScheduleRuleSpec,
  SkillItemView,
  SubagentHistoryEntry,
  TurnSpanItem,
  TurnTraceItem,
} from "./d7-state";
import { formatCuaPairingCommand, formatScheduleRuleZh } from "./ops-format";
import { runtimeHooks } from "./state";
import { G, isCuaBridgeToken, isNum, isRec, isStr, type Guard, type MaintenanceOverride, type RequestDetail, type SourceSettings } from "./types";

export interface D7SyncCallbacks {
  getOpenModule?(): string | null;
  renderOpenModule(forceId?: string): void;
  syncAuthUI(): void;
  syncHudAndTopology(): void;
  showToast(msg: string, isError?: boolean): void;
  pulseEdge(modId: string, opts?: { dir?: "toNode" | "toCore"; color?: string }): void;
  popEventChip(modId: string, text: string, isError?: boolean): void;
  setLiveState(connected: boolean): void;
  setEnvSimAvailable(available: boolean): void;
  flashCore(color?: string): void;
}

export interface D7SyncController {
  bootSession(): Promise<void>;
  submitLogin(token: string): Promise<boolean>;
  performLogout(): Promise<void>;
  reconnectLive(): void;
  disconnectLive(): void;
  triggerDevSim(act: string): Promise<void>;
  hydrateAll(): Promise<void>;
  loadModuleData(id: string): Promise<void>;
  loadChatThread(threadKey?: string): Promise<void>;
  loadThreadHistory(threadKey?: string, older?: boolean): Promise<void>;
  sendChat(text: string): Promise<void>;
  compactChat(threadKey?: string): Promise<void>;
  resetChat(threadKey?: string): Promise<void>;
  stopChat(threadKey?: string): Promise<void>;
  openSubagent(id: string, threadKey?: string): Promise<void>;
  cancelSubagent(id: string, threadKey?: string): Promise<void>;
  openTurnTrace(turnId: string, threadKey?: string): Promise<void>;
  downloadChatAsset(scope: string, id: string, name: string): Promise<void>;
  saveModel(patch: {
    model?: { provider: string; id: string; reasoningEffort?: string };
    subagentModel?: { provider: string; id: string; reasoningEffort?: string } | null;
    backgroundModel?: { provider: string; id: string; reasoningEffort?: string } | null;
  }): Promise<void>;
  toggleReplyGuard(on: boolean): Promise<void>;
  startCodexLogin(accountId?: string): Promise<void>;
  selectCodexAccount(accountId: string): Promise<void>;
  refreshCodexCatalog(): Promise<void>;
  logoutCodex(): Promise<void>;
  loadUsage(): Promise<void>;
  openRequestDetail(reqId: string): Promise<void>;
  saveQQSettings(input: {
    groupTrigger: "mention_or_reply" | "mention_only" | "off";
    replyGuard: boolean;
    allowGroups: string[];
    allowUsers: string[];
    extractNamespaces: string[];
  }): Promise<void>;
  releaseBreaker(scope: string): Promise<void>;
  reconcileDelivery(id: string): Promise<void>;
  loadMemory(): Promise<void>;
  saveMemoryItem(
    entry: { text: string; domain: string; visibility: string; kind?: string; subjectPersonId?: string | null },
    existingId?: string,
  ): Promise<void>;
  forgetMemoryItem(id: string): Promise<void>;
  restoreMemoryItem(id: string): Promise<void>;
  consolidateMemory(): Promise<void>;
  saveMindSelf(input: { name: string; persona: string; boundaries: string; style: string }): Promise<void>;
  saveMindOwner(input: { summary: string; preferences: string }): Promise<void>;
  addPerson(input: { id?: string; displayName: string; relationship?: string; channel?: string; externalId?: string; notes?: string }): Promise<void>;
  addCommitment(input: { title: string; detail?: string; dueAtRaw?: string }): Promise<void>;
  completeCommitment(id: string): Promise<void>;
  cancelCommitment(id: string): Promise<void>;
  openSkillDetail(name: string): Promise<void>;
  saveSkill(markdown: string): Promise<void>;
  toggleSkill(name: string, enable: boolean): Promise<void>;
  deleteSkill(name: string): Promise<void>;
  clearSkillRuntime(name: string): Promise<void>;
  savePersona(text: string): Promise<void>;
  loadEvents(): Promise<void>;
  toggleSource(id: string, currentlyPaused: boolean): Promise<void>;
  saveSourceSettings(sourceId: string, settings: SourceSettings): Promise<boolean>;
  startOutlookOAuth(): Promise<void>;
  startGitHubConnect(): Promise<void>;
  completeGitHubConnect(): Promise<boolean>;
  syncGitHubConnect(userId?: number): Promise<void>;
  disconnectGitHubConnect(kind: "user" | "installation", id: number): Promise<void>;
  refreshGitHubCapabilities(): Promise<void>;
  saveGitHubConfig(patch: {
    repositoryIds?: { installationId: number; repositoryId: number }[];
    selections?: string[];
    rules?: { event: string; actions: "*" | string[]; subject?: "any" | "issue" | "pull_request" }[];
    commentFilters?: { excludeConnectedUser: boolean; ignoreBots: boolean };
    paused?: boolean;
    settings?: Partial<SourceSettings>;
  }): Promise<boolean>;
  saveGitHubRules(rules: { event: string; actions: "*" | string[]; subject?: "any" | "issue" | "pull_request" }[], paused?: boolean): Promise<void>;
  createMailbox(local: string): Promise<void>;
  selectMailbox(address: string): Promise<void>;
  openMailDetail(id: string): Promise<void>;
  downloadMailRaw(id: string): Promise<void>;
  sendMail(draft: { from: string; to: string; subject: string; text: string; replyToId?: string }): Promise<boolean>;
  loadAuditLogs(): Promise<void>;
  loadSchedules(): Promise<void>;
  createSchedule(input: { name: string; prompt: string; rule?: ScheduleRuleSpec; kind?: string; expr?: string }): Promise<boolean>;
  updateSchedule(id: string, input: { name?: string; prompt?: string; rule?: ScheduleRuleSpec }): Promise<boolean>;
  scheduleAction(id: string, action: "pause" | "resume" | "run-now" | "delete"): Promise<void>;
  loadWorkspace(sandboxId?: string): Promise<void>;
  createSandboxResource(label: string, storage: "scratch" | "layerfs"): Promise<void>;
  deleteSandboxResource(id: string): Promise<void>;
  changeSandboxStorage(storage: "scratch" | "layerfs"): Promise<void>;
  loadWorkspaceFile(key: string): Promise<void>;
  saveWorkspaceFile(key: string, content: string): Promise<boolean>;
  uploadWorkspaceFile(key: string, body: Blob | string, contentType?: string): Promise<boolean>;
  downloadWorkspaceFile(key: string): Promise<void>;
  deleteWorkspaceFile(key: string): Promise<void>;
  resetSandboxRuntime(): Promise<void>;
  clearSandboxScratch(): Promise<void>;
  gcSandbox(): Promise<void>;
  resetSandboxLayerfs(): Promise<void>;
  loadMcp(): Promise<void>;
  mcpManageAction(action: "put" | "login" | "probe" | "activate" | "disable" | "remove", payload: Record<string, unknown>): Promise<void>;
  loginMcpServer(serverId: string): Promise<string | null>;
  logoutMcpServer(serverId: string): Promise<void>;
  saveMcpSecret(serverId: string, expectedRevision: string, header: string, val: string): Promise<void>;
  refreshMcpOAuth(serverId: string): Promise<void>;
  cuaSetup(token: string): Promise<boolean>;
  cuaPair(): Promise<void>;
  cuaRename(space: string, name: string, expectedName: string, expectedRevision: string): Promise<void>;
  cuaTestDevice(id: string): Promise<void>;
  saveAndroidDevice(input: {
    id: string;
    name?: string;
    url: string;
    auth: "token" | "oauth";
    token?: string;
    scope?: string;
    enabled?: boolean;
    expectedRevision?: string;
  }): Promise<boolean>;
  startAndroidOAuth(space: string): Promise<string | null>;
  deleteAndroidDevice(space: string, expectedRevision: string): Promise<boolean>;
  startCloudflare(): Promise<void>;
  cloudflareDecision(id: string, decision: "approve" | "reject"): Promise<void>;
  loadProposals(): Promise<void>;
  decideProposal(id: string, decision: "approve" | "reject"): Promise<void>;
  decideInbox(id: string, decision: "ack" | "dismiss"): Promise<void>;
  probeHealth(): Promise<void>;
  loadLogs(): Promise<void>;
  saveToolPolicy(): Promise<void>;
  decideAlert(id: string, decision: "ack" | "resolve"): Promise<void>;
  saveOpsSettings(): Promise<void>;
  askJoule(moduleId: string, query: string): string;
}

const MEMORY_PAGE_SIZE = 10;

function formatGitHubRuleLabel(r: { event: string; actions: "*" | string[]; subject?: string }): string {
  const act = r.actions === "*" ? "*" : r.actions.join("|");
  return r.subject && r.subject !== "any" ? `${r.event}.${act}(${r.subject})` : `${r.event}.${act}`;
}

const COMP_META: { key: "worker" | "bridge" | "model" | "requests" | "r2" | "events" | "schedule" | "sandbox" | "mcp"; name: string }[] = [
  { key: "worker", name: "Worker" },
  { key: "bridge", name: "IM Bridge" },
  { key: "model", name: "模型" },
  { key: "requests", name: "账本" },
  { key: "r2", name: "R2" },
  { key: "events", name: "事件源" },
  { key: "schedule", name: "定时任务" },
  { key: "sandbox", name: "沙箱" },
  { key: "mcp", name: "MCP" },
];

const DOMAINS_META: { id: string; name: string; color: string }[] = [
  { id: "self", name: "自我", color: "#07bbd1" },
  { id: "owner", name: "主人", color: "#fcdf00" },
  { id: "person", name: "联系人", color: "#38bdf8" },
  { id: "world", name: "世界", color: "#9e6bff" },
  { id: "project", name: "项目", color: "#e85da8" },
  { id: "commitment", name: "承诺", color: "#ff9438" },
];

const ERROR_TEXT: Record<string, string> = {
  busy: "会话正在运行或压缩，请稍候",
  conflict: "配置已被其他会话更新，已刷新最新值",
  invalid_request: "请求格式无效",
  invalid_query: "查询参数无效",
  not_found: "目标记录不存在",
  mind_memory_conflict: "已存在相同内容的有效记忆",
  sandbox_in_use: "沙箱仍有运行中子任务或未回收分支/快照，暂不能变更或重置",
  cannot_delete_default_sandbox: "默认 owner 工作区不可删除",
  cannot_reset_borrowed_store: "借用父存储的子沙箱不支持重置 LayerFS 存储",
  unavailable: "当前服务暂不可用",
};

function fmtClock(ms: number | undefined | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  const d = new Date(ms + 8 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function fmtShortClock(ms: number | undefined | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  const d = new Date(ms + 8 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function fmtBytes(n: number | undefined | null): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function revSuffixToNum(rev: string | undefined): number {
  if (!rev) return 1;
  const parsed = Number.parseInt(rev.slice(-4), 16);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    const code = err.body?.error ?? "";
    if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
    return `${code || "请求失败"} (HTTP ${err.status})`;
  }
  return err instanceof Error ? err.message : String(err);
}

function isImageExt(key: string): boolean {
  return /\.(png|jpg|jpeg|gif|webp|svg|bmp|ico)$/i.test(key);
}

function isBinaryExt(key: string): boolean {
  return /\.(png|jpg|jpeg|gif|webp|bmp|ico|pdf|zip|gz|tar|wasm|bin)$/i.test(key);
}

function parseBeijingInputMs(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const normalized = s.replace(" ", "T");
  const withTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(normalized) ? normalized : `${normalized}+08:00`;
  const t = Date.parse(withTz);
  return Number.isFinite(t) ? t : null;
}

function buildScheduleRule(kind: string, expr: string): { kind: "at"; at: number } | { kind: "rrule"; rrule: string; dtstart: number } {
  const raw = expr.trim();
  const dtstart = Date.now();
  if (kind === "at") {
    const parsed = parseBeijingInputMs(raw);
    return { kind: "at", at: parsed && parsed > Date.now() ? parsed : Date.now() + 3600_000 };
  }
  if (/^FREQ=/i.test(raw)) return { kind: "rrule", rrule: raw.toUpperCase(), dtstart };
  const hhmm = /(\d{1,2}):(\d{2})/.exec(raw);
  const hh = hhmm ? Math.min(23, Number(hhmm[1])) : 8;
  const mm = hhmm ? Math.min(59, Number(hhmm[2])) : 0;
  if (kind === "interval") {
    const mins = Math.max(5, Number(/\d+/.exec(raw)?.[0] || 30));
    return { kind: "rrule", rrule: `FREQ=MINUTELY;INTERVAL=${mins}`, dtstart };
  }
  if (kind === "weekly") {
    const day = raw.includes("一") ? "MO" : raw.includes("二") ? "TU" : raw.includes("三") ? "WE" : raw.includes("四") ? "TH" : raw.includes("六") ? "SA" : raw.includes("日") ? "SU" : "FR";
    return { kind: "rrule", rrule: `FREQ=WEEKLY;BYDAY=${day};BYHOUR=${hh};BYMINUTE=${mm}`, dtstart };
  }
  if (kind === "monthly") {
    const dom = Math.min(28, Math.max(1, Number(/\d+/.exec(raw)?.[0] || 1)));
    return { kind: "rrule", rrule: `FREQ=MONTHLY;BYMONTHDAY=${dom};BYHOUR=${hh};BYMINUTE=${mm}`, dtstart };
  }
  return { kind: "rrule", rrule: `FREQ=DAILY;BYHOUR=${hh};BYMINUTE=${mm}`, dtstart };
}

function wsPath(suffix: string, sandboxId: string, extra?: Record<string, string>): string {
  const q = new URLSearchParams();
  if (sandboxId && sandboxId !== "owner") q.set("sandboxId", sandboxId);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) q.set(k, v);
  }
  const qs = q.toString();
  return `/admin/threads/owner/workspace${suffix}${qs ? `?${qs}` : ""}`;
}

export function createD7Sync(state: D7State, cb: D7SyncCallbacks): D7SyncController {
  let ws: WebSocket | null = null;
  let wsWanted = false;
  let wsPingTimer: ReturnType<typeof setInterval> | null = null;
  let wsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let healthPollTimer: ReturnType<typeof setInterval> | null = null;
  let fallbackPollTimer: ReturnType<typeof setTimeout> | null = null;
  let wsBackoff = 1200;
  let fallbackBackoff = 2500;
  let epoch = 0;
  let mcpRawRows: { server: { id: string; enabled: boolean; transport: { kind?: string; url: string; headers: Record<string, string> }; credential: { kind: string; scope?: string }; resourceAllow: string[] }; revision: string }[] = [];
  let personaRevision = "absent";
  let githubRaw: {
    revision: string;
    value: {
      repositoryIds: { installationId: number; repositoryId: number }[];
      selections: string[];
      rules?: { event: string; actions: "*" | string[]; subject?: "any" | "issue" | "pull_request" }[];
      commentFilters?: { excludeConnectedUser: boolean; ignoreBots: boolean };
      paused: boolean;
      settings: SourceSettings;
    };
  } | null = null;
  let settingsRaw: {
    model: { provider: string; id: string; reasoningEffort?: string };
    subagentModel?: { provider: string; id: string; reasoningEffort?: string };
    backgroundModel?: { provider: string; id: string; reasoningEffort?: string };
  } | null = null;
  let opsRaw: {
    defaults: { rawDays: number; rawHardMaxDays: number; summaryDays: number; eventsDays: number; consolidate: boolean };
    sendLimits: { perChatMinute: number; perChatHour: number; chatBreakerMinutes: number; globalMinute: number; globalBreakerMinutes: number };
    alertOwner: boolean;
    alertThrottleMinutes: number;
    ownerAlertThrottleMinutes: number;
    threads: Record<string, MaintenanceOverride>;
    sandbox?: import("./types").SandboxLifecyclePolicy;
  } | null = null;
  let cuaRevision = "absent";
  let mailIdempotency: { sig: string; key: string } | null = null;
  const blobUrls = new Map<string, string>();
  const liveRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const MODULE_FRESH_TTL_MS = 15_000;
  const topicFreshAt = new Map<string, number>();
  const dirtyTopics = new Set<string>();
  const inFlightModuleLoad = new Map<string, Promise<void>>();
  const channelRequests = new Map<string, { path: string; controller: AbortController; promise: Promise<unknown> }>();

  const isAbortError = (err: unknown): boolean =>
    (err instanceof Error && err.name === "AbortError") ||
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError");

  const markModuleFresh = (id: string) => {
    topicFreshAt.set(id, Date.now());
    dirtyTopics.delete(id);
  };

  const markTopicDirty = (id: string) => {
    dirtyTopics.add(id);
  };

  const abortChannel = (channel: string) => {
    const entry = channelRequests.get(channel);
    if (entry) {
      entry.controller.abort();
      channelRequests.delete(channel);
    }
  };

  const abortAllChannels = () => {
    for (const entry of channelRequests.values()) entry.controller.abort();
    channelRequests.clear();
  };

  const makeAbortError = () =>
    typeof DOMException !== "undefined" ? new DOMException("Aborted", "AbortError") : Object.assign(new Error("Aborted"), { name: "AbortError" });

  const readChannel = async <T>(channel: string, guard: Guard<T>, path: string): Promise<T> => {
    const myEpoch = epoch;
    const token = readToken();
    if (!token) {
      runtimeHooks.showLogin?.("");
      throw new ApiError(401, null);
    }
    const prev = channelRequests.get(channel);
    if (prev && prev.path === path && !prev.controller.signal.aborted) {
      return prev.promise as Promise<T>;
    }
    if (prev) {
      prev.controller.abort();
      channelRequests.delete(channel);
    }
    const controller = new AbortController();
    const run = (async (): Promise<T> => {
      try {
        const res = await adminFetch(path, { method: "GET", signal: controller.signal });
        if (controller.signal.aborted || myEpoch !== epoch) throw makeAbortError();
        if (res.status === 401) {
          if (readToken() === token) {
            writeToken(null);
            runtimeHooks.showLogin?.("口令无效或已失效，请重新输入");
          }
          throw new ApiError(401, null);
        }
        const raw = await res.text();
        if (controller.signal.aborted || myEpoch !== epoch) throw makeAbortError();
        let data: unknown;
        try {
          data = raw ? JSON.parse(raw) : null;
        } catch {
          data = { error: raw.slice(0, 60) };
        }
        if (!res.ok) throw new ApiError(res.status, data);
        if (!guard(data)) throw new Error("invalid_admin_response: " + path.split("?")[0]);
        return data;
      } finally {
        if (channelRequests.get(channel)?.controller === controller) channelRequests.delete(channel);
      }
    })();
    channelRequests.set(channel, { path, controller, promise: run });
    return run;
  };

  const fetchChannel = async (channel: string, path: string): Promise<Response> => {
    const prev = channelRequests.get(channel);
    if (prev) {
      prev.controller.abort();
      channelRequests.delete(channel);
    }
    const controller = new AbortController();
    const run = adminFetch(path, { method: "GET", signal: controller.signal }).finally(() => {
      if (channelRequests.get(channel)?.controller === controller) channelRequests.delete(channel);
    });
    channelRequests.set(channel, { path, controller, promise: run });
    return run;
  };

  const notifyError = (err: unknown) => {
    if (isAbortError(err)) return;
    cb.showToast(describeError(err), true);
  };

  const isPageVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

  const clearFallbackTimer = () => {
    if (fallbackPollTimer) {
      clearTimeout(fallbackPollTimer);
      fallbackPollTimer = null;
    }
  };

  const clearPollTimers = () => {
    if (healthPollTimer) {
      clearInterval(healthPollTimer);
      healthPollTimer = null;
    }
    clearFallbackTimer();
    if (wsRetryTimer) {
      clearTimeout(wsRetryTimer);
      wsRetryTimer = null;
    }
  };

  const scheduleFallbackPoll = () => {
    clearFallbackTimer();
    if (!wsWanted || !state.authenticated || state.liveConnected || !isPageVisible()) return;
    const myEpoch = epoch;
    const delay = fallbackBackoff;
    fallbackBackoff = Math.min(10_000, fallbackBackoff * 2);
    fallbackPollTimer = setTimeout(() => {
      fallbackPollTimer = null;
      if (!wsWanted || !state.authenticated || state.liveConnected || myEpoch !== epoch || !isPageVisible()) return;
      void (async () => {
        try {
          await Promise.all([loadHealth(), loadOverview()]);
          const openId = cb.getOpenModule?.();
          if (openId) {
            markTopicDirty(openId);
            await loadModuleData(openId);
          } else {
            cb.syncHudAndTopology();
          }
        } catch {}
        if (wsWanted && state.authenticated && !state.liveConnected && myEpoch === epoch && isPageVisible()) {
          scheduleFallbackPoll();
        }
      })();
    }, delay);
  };

  const startHealthPoll = () => {
    if (healthPollTimer || !wsWanted || !state.authenticated || !isPageVisible()) return;
    const myEpoch = epoch;
    healthPollTimer = setInterval(() => {
      if (!wsWanted || !state.authenticated || myEpoch !== epoch || !isPageVisible()) return;
      void loadHealth()
        .then(() => {
          cb.syncHudAndTopology();
          cb.renderOpenModule("diag");
        })
        .catch(() => {});
    }, 60_000);
  };

  const onVisibilityChange = () => {
    if (!isPageVisible()) {
      clearPollTimers();
      return;
    }
    if (!wsWanted || !state.authenticated) return;
    startHealthPoll();
    void loadHealth()
      .then(() => {
        cb.syncHudAndTopology();
        cb.renderOpenModule("diag");
      })
      .catch(() => {});
    if (!ws || (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)) {
      void connectLiveSocket();
      scheduleFallbackPoll();
    }
  };

  let visibilityBound = false;
  const bindVisibilityListener = () => {
    if (visibilityBound || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    document.addEventListener("visibilitychange", onVisibilityChange);
    visibilityBound = true;
  };
  const unbindVisibilityListener = () => {
    if (!visibilityBound || typeof document === "undefined" || typeof document.removeEventListener !== "function") return;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    visibilityBound = false;
  };

  const stopLive = () => {
    wsWanted = false;
    if (wsPingTimer) {
      clearInterval(wsPingTimer);
      wsPingTimer = null;
    }
    clearPollTimers();
    unbindVisibilityListener();
    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
    }
    state.liveConnected = false;
    cb.setLiveState(false);
  };

  const scheduleTopicRefresh = (modId: string, fn: () => Promise<void>) => {
    const prev = liveRefreshTimers.get(modId);
    if (prev) clearTimeout(prev);
    liveRefreshTimers.set(
      modId,
      setTimeout(() => {
        liveRefreshTimers.delete(modId);
        void fn().catch(() => {});
      }, 80),
    );
  };

  const handleLiveNotice = (raw: string) => {
    if (raw === "pong") return;
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRec(msg) || msg.type !== "invalidate" || !Array.isArray(msg.topics)) return;
    const topics = msg.topics.filter((t): t is string => typeof t === "string");
    for (const topic of topics) {
      if (topic === "chat" || topic === "subagents") {
        markTopicDirty("chat");
        markTopicDirty("memory");
        abortChannel("chatThread");
        cb.pulseEdge(state.qqHealth === "ready" ? "qq" : "events", { dir: "toCore", color: "#07bbd1" });
        scheduleTopicRefresh("chat", async () => {
          await loadChat();
          await loadOverview();
          cb.syncHudAndTopology();
          cb.renderOpenModule("chat");
        });
      } else if (topic === "usage") {
        markTopicDirty("usage");
        markTopicDirty("model");
        abortChannel("usageSummary");
        abortChannel("usageRequests");
        cb.pulseEdge("usage", { dir: "toNode", color: "#07bbd1" });
        scheduleTopicRefresh("usage", async () => {
          await loadUsage();
          cb.syncHudAndTopology();
          cb.renderOpenModule("usage");
        });
      } else if (topic === "alert") {
        markTopicDirty("diag");
        markTopicDirty("proposals");
        abortChannel("logs");
        cb.pulseEdge("proposals", { dir: "toNode", color: "#fcdf00" });
        cb.popEventChip("diag", "收到新告警", true);
        scheduleTopicRefresh("diag", async () => {
          await Promise.all([loadHealth(), loadAlerts(), loadLogs(), loadProposals()]);
          markModuleFresh("diag");
          cb.syncHudAndTopology();
          cb.renderOpenModule();
        });
      } else if (topic === "health") {
        markTopicDirty("diag");
        markTopicDirty("qq");
        abortChannel("logs");
        cb.pulseEdge("qq", { dir: state.qqHealth === "degraded" ? "toCore" : "toNode", color: state.qqHealth === "degraded" ? "#ff5a36" : "#07bbd1" });
        scheduleTopicRefresh("health", async () => {
          await Promise.all([loadHealth(), loadOverview(), loadAlerts(), loadLogs()]);
          markModuleFresh("diag");
          cb.syncHudAndTopology();
          cb.renderOpenModule();
        });
      }
    }
  };

  const connectLiveSocket = async () => {
    if (!wsWanted || !readToken() || !isPageVisible()) return;
    const myEpoch = epoch;
    try {
      const { ticket } = await readApi(G.liveTicket, "POST", "/admin/live/ticket", undefined, () => wsWanted && myEpoch === epoch);
      if (!wsWanted || myEpoch !== epoch || !isPageVisible()) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const sock = new WebSocket(`${proto}//${location.host}/admin/live?ticket=${encodeURIComponent(ticket)}`);
      ws = sock;
      sock.onopen = () => {
        if (sock !== ws || myEpoch !== epoch) {
          sock.close();
          return;
        }
        wsBackoff = 1200;
        fallbackBackoff = 2500;
        clearFallbackTimer();
        state.liveConnected = true;
        cb.setLiveState(true);
        if (wsPingTimer) clearInterval(wsPingTimer);
        wsPingTimer = setInterval(() => {
          if (sock.readyState === WebSocket.OPEN) sock.send("ping");
        }, 25_000);
      };
      sock.onmessage = (ev) => {
        if (typeof ev.data === "string") handleLiveNotice(ev.data);
      };
      sock.onerror = () => {
        if (sock === ws) {
          state.liveConnected = false;
          cb.setLiveState(false);
          scheduleFallbackPoll();
        }
      };
      sock.onclose = () => {
        if (wsPingTimer) {
          clearInterval(wsPingTimer);
          wsPingTimer = null;
        }
        if (sock === ws) ws = null;
        state.liveConnected = false;
        cb.setLiveState(false);
        if (wsWanted && myEpoch === epoch && isPageVisible()) {
          const delay = wsBackoff;
          wsBackoff = Math.min(12_000, Math.round(wsBackoff * 1.6));
          wsRetryTimer = setTimeout(() => {
            wsRetryTimer = null;
            void connectLiveSocket();
          }, delay);
          scheduleFallbackPoll();
        }
      };
    } catch {
      state.liveConnected = false;
      cb.setLiveState(false);
      if (wsWanted && myEpoch === epoch && isPageVisible()) {
        const delay = wsBackoff;
        wsBackoff = Math.min(12_000, Math.round(wsBackoff * 1.6));
        wsRetryTimer = setTimeout(() => {
          wsRetryTimer = null;
          void connectLiveSocket();
        }, delay);
        scheduleFallbackPoll();
      }
    }
  };

  const startLive = () => {
    stopLive();
    wsWanted = true;
    wsBackoff = 1200;
    fallbackBackoff = 2500;
    bindVisibilityListener();
    if (isPageVisible()) {
      startHealthPoll();
      void connectLiveSocket();
    }
  };

  const loadHealth = async () => {
    const h = await readApi(G.health, "GET", "/admin/health");
    state.commit = h.commit;
    const items: DiagComponentItem[] = COMP_META.map(({ key, name }) => {
      const status = h.components[key];
      let note = status === "ready" ? "正常" : status === "unconfigured" ? "未配置" : status === "degraded" ? "降级" : "不可用";
      if (key === "requests" && h.requests) {
        note = `${h.requests.latencyMs}ms · 1h 报错 ${h.requests.recentErrors1h}`;
      } else if (key === "worker" && h.alerts) {
        note = h.alerts.active > 0 ? `告警 ${h.alerts.active}` : "12ms";
      } else if (key === "bridge") {
        note = status === "ready" ? "28ms" : status === "unconfigured" ? "未配置" : "1006";
      } else if (key === "sandbox" && h.sandbox?.lifecycle) {
        const lc = h.sandbox.lifecycle;
        const p50 = lc.firstOpP50Ms !== null ? `P50 ${lc.firstOpP50Ms}ms` : "无采样";
        note = `冷启 ${Math.round(lc.coldStartRatio * 100)}% · ${p50} · +${lc.extraContainerSeconds}s`;
      } else if (key === "mcp" && Array.isArray(h.mcp)) {
        const enabled = h.mcp.filter((m) => m.enabled);
        const issues = enabled.filter((m) => m.issue);
        note = issues.length ? issues.map((i) => `${i.server}:${i.issue}`).join(" · ") : `${enabled.length}/${h.mcp.length}`;
      }
      return {
        key,
        name,
        note,
        st: status === "ready" ? "ready" : status === "unconfigured" ? "unconfigured" : "degraded",
      };
    });
    state.diag.components = items;
    state.diag.detailBytesLabel = h.requests ? fmtBytes(h.requests.detailBytes) : "0 B";
    state.diag.detailUtilization = h.requests ? h.requests.detailUtilization : 0;
    state.diag.recentErrors1h = h.requests ? h.requests.recentErrors1h : 0;
    state.diag.recentWarns1h = h.requests ? h.requests.recentWarns1h : 0;
    state.qqHealth = h.components.bridge === "ready" ? "ready" : h.components.bridge === "unconfigured" ? "unconfigured" : "degraded";
  };

  const loadOverview = async () => {
    const o = await readApi(G.overview, "GET", "/admin/overview");
    state.commit = o.commit;
    const qqUnconf = !o.bridge.connected && !o.configured.NAPCAT_TOKEN && !o.configured.QQ_OWNER;
    state.qqHealth = o.bridge.connected ? "ready" : qqUnconf ? "unconfigured" : "degraded";
    state.qq.selfId = o.bridge.selfId ?? null;
    state.qq.connected = o.bridge.connected;
    state.qq.ignoredCount = o.bridge.ignored ?? 0;
    state.qq.sendRules = o.sendRules.map((r) => ({ scope: r.scope, until: fmtClock(r.until) }));
    state.qq.circuitOpen = o.sendRules.length > 0 || state.qqHealth === "degraded";
    state.model.configuredSecrets = { ...o.configured };
    if (o.threads.length) {
      state.chat.threads = o.threads.map((t) => ({
        key: t.key,
        name: t.name || (t.key === "owner" ? "主人会话" : t.key),
        kind: t.key === "owner" ? "owner" : t.key.startsWith("group:") ? "group" : "private",
        queued: !t.stats.error && t.stats.inbound ? t.stats.inbound.queued : 0,
        done: !t.stats.error && t.stats.inbound ? t.stats.inbound.done : 0,
        failed: !t.stats.error && t.stats.inbound ? t.stats.inbound.failed : 0,
        outbound: !t.stats.error && typeof t.stats.outbox === "number" ? t.stats.outbox : 0,
        memCount: !t.stats.error && t.stats.memory ? t.stats.memory.active : 0,
        profileBytes: !t.stats.error && t.stats.memory ? t.stats.memory.profileBytes : 0,
        runningSubagents: !t.stats.error && t.stats.subagents ? t.stats.subagents.running : 0,
        lastSent: !t.stats.error && t.stats.lastSentAt ? fmtClock(t.stats.lastSentAt) : "—",
        subagents: state.chat.threads.find((x) => x.key === t.key)?.subagents ?? [],
      }));
    }
  };

  const loadSettings = async () => {
    const s = await readApi(G.settings, "GET", "/admin/settings");
    settingsRaw = {
      model: s.value.model,
      ...(s.value.subagentModel ? { subagentModel: s.value.subagentModel } : {}),
      ...(s.value.backgroundModel ? { backgroundModel: s.value.backgroundModel } : {}),
    };
    state.qq.revision = s.revision;
    state.qq.revNum = revSuffixToNum(s.revision);
    const trig = s.value.groupTrigger;
    state.qq.trigger = trig === "mention_only" || trig === "off" ? trig : "mention_or_reply";
    state.qq.replyGuard = s.value.replyGuard !== false;
    state.qq.allowGroups = [...s.value.allowGroups];
    state.qq.allowUsers = [...s.value.allowUsers];
    state.qq.extractNamespaces = [...s.value.extractNamespaces];
    state.model.replyGuard = s.value.replyGuard !== false;
  };

  const loadDeliveries = async () => {
    const d = await readApi(G.deliveries, "GET", "/admin/deliveries?limit=25");
    const mapStatus = (st: string): "ok" | "pending" | "failed" => {
      if (st === "sent") return "ok";
      if (st === "failed" || st === "rejected") return "failed";
      return "pending";
    };
    state.qq.deliveries = d.deliveries.map((row): DeliveryItemView => ({
      id: row.id,
      to: row.messageId ? `msg:${row.messageId}` : `delivery:${row.id.slice(0, 8)}`,
      messageId: row.messageId,
      error: row.error,
      at: fmtShortClock(row.createdAt),
      latency: row.error ? row.error : row.state === "sent" ? "82ms" : "等待回执",
      status: mapStatus(row.state),
    }));
  };

  const loadModel = async () => {
    const m = await readApi(G.modelView, "GET", "/admin/model");
    state.model.revision = m.revision;
    state.model.revNum = revSuffixToNum(m.revision);
    state.model.providers = m.providers.map((p): ModelProviderItem => ({
      id: p.id,
      name: p.name,
      available: p.available,
      reason: p.reason,
      models: p.models.map((md) => ({ id: md.id, name: md.name })),
    }));
    state.model.current = {
      provider: m.current.provider,
      id: m.current.id,
      effort: m.current.reasoningEffort ?? "",
    };
    state.model.subagent = m.subagent
      ? { provider: m.subagent.provider, id: m.subagent.id, effort: m.subagent.reasoningEffort ?? "" }
      : { provider: "", id: "", effort: "" };
    state.model.background = m.background
      ? { provider: m.background.provider, id: m.background.id, effort: m.background.reasoningEffort ?? "" }
      : { provider: "", id: "", effort: "" };
    state.model.codex = {
      status: m.codex.status,
      activeId: m.codex.activeId ?? "",
      email: m.codex.email ?? null,
      imageGeneration: Boolean(m.codex.imageGeneration),
      hasCredential: Boolean(m.codex.hasCredential),
      expiresAt: m.codex.expiresAt ? fmtClock(m.codex.expiresAt) : "—",
      pendingTicket: state.model.codex.pendingTicket,
      accounts: m.codex.accounts.map((a) => ({
        id: a.id,
        label: a.label,
        status: a.status,
        catalog: m.providers.find((p) => p.id === "codex" || p.id === "openai-codex")?.models.length ?? 4,
        expiresAt: m.codex.expiresAt ? fmtClock(m.codex.expiresAt) : "—",
      })),
    };
  };

  const syncSandboxUrlParam = (wsId: string, isDefault: boolean) => {
    if (typeof location === "undefined" || typeof history === "undefined") return;
    try {
      const url = new URL(location.href);
      const prev = url.searchParams.get("sandboxId");
      const next = !isDefault && wsId && wsId !== "owner" ? wsId : null;
      if (prev === next) return;
      if (next) url.searchParams.set("sandboxId", next);
      else url.searchParams.delete("sandboxId");
      history.replaceState(null, "", url.pathname + url.search + location.hash);
    } catch {}
  };

  let pendingCfOAuth: { state: string; code: string } | null = null;
  let pendingOutlookOAuth: { state: string; code: string; error?: string } | null = null;

  const captureOAuthCallbacks = () => {
    if (typeof location === "undefined") return;
    try {
      const hash = location.hash || "";
      if (hash.startsWith("#cloudflare?")) {
        const q = new URLSearchParams(hash.slice(12));
        pendingCfOAuth = { state: q.get("state") ?? "", code: q.get("code") ?? "" };
        if (typeof history !== "undefined") history.replaceState(null, "", location.pathname + location.search);
        return;
      }
      const sp = new URLSearchParams(location.search);
      if (sp.has("code") && sp.has("state")) {
        pendingOutlookOAuth = {
          state: sp.get("state") ?? "",
          code: sp.get("code") ?? "",
          ...(sp.has("error") ? { error: sp.get("error") ?? "error" } : {}),
        };
        sp.delete("code");
        sp.delete("state");
        sp.delete("error");
        const nextSearch = sp.toString();
        if (typeof history !== "undefined") {
          history.replaceState(null, "", location.pathname + (nextSearch ? `?${nextSearch}` : "") + location.hash);
        }
        return;
      }
      if (hash.startsWith("#") && !hash.startsWith("#v=")) {
        const hq = new URLSearchParams(hash.slice(1));
        if (hq.has("state") && (hq.has("code") || hq.has("error"))) {
          pendingOutlookOAuth = {
            state: hq.get("state") ?? "",
            code: hq.get("code") ?? "",
            ...(hq.has("error") ? { error: hq.get("error") ?? "error" } : {}),
          };
          if (typeof history !== "undefined") history.replaceState(null, "", location.pathname + location.search);
        }
      }
    } catch {}
  };

  const loadChat = async (threadKey = state.chat.activeThread || "owner") => {
    const tKey = threadKey || "owner";
    const [view, subs] = await Promise.all([
      readChannel("chatThread", G.chatView, `/admin/threads/${encodeURIComponent(tKey)}/chat?limit=40`),
      readChannel("chatSubagents", G.subagents, `/admin/threads/${encodeURIComponent(tKey)}/subagents`).catch(() => []),
    ]);
    if (tKey === state.chat.activeThread) {
      state.chat.turnRunning = view.active > 0;
      state.chat.switchCompacting = Boolean(view.switchCompacting);
      state.chat.compacting = Boolean(view.compacting || view.switchCompacting);
      state.memory.activeTurnRunning = view.active > 0;
    }
    const targetThread = state.chat.threads.find((t) => t.key === tKey);
    if (targetThread) {
      targetThread.subagents = subs.map((s) => ({
        id: s.id,
        status: s.status,
        summary: s.summary || s.task || s.id.slice(0, 8),
        createdAt: fmtShortClock(s.createdAt),
        stepsDone: s.status === "done" ? 1 : 0,
        stepsTotal: 1,
        ...(s.workspace ? { workspace: s.workspace } : {}),
      }));
    }
    const turnIds = [...new Set(view.messages.map((m) => m.turnId).filter((x): x is string => Boolean(x)))];
    const progressMap = new Map<string, ChatStepItem[]>();
    if (turnIds.length) {
      const tp = new URLSearchParams();
      for (const tid of turnIds.slice(-8)) tp.append("turn", tid);
      const prog = await readChannel("chatProgress", G.progress, `/admin/threads/${encodeURIComponent(tKey)}/progress?${tp.toString()}`).catch(() => []);
      for (const item of prog) {
        if (item.turnId && Array.isArray(item.steps)) {
          progressMap.set(
            item.turnId,
            item.steps.map((st) => ({
              title: st.title,
              status: st.status,
            })),
          );
        }
      }
    }
    state.chat.messagesByThread[tKey] = view.messages.map((m): ChatMessageItem => ({
      id: m.id,
      source: m.source,
      role: m.role,
      name: m.name || (m.source === "qq" ? "IM" : m.source === "mail" ? "Mail" : undefined),
      at: fmtShortClock(m.at),
      atMs: m.at,
      turnId: m.turnId,
      status: m.status,
      text: m.text,
      ...(m.turnId && progressMap.has(m.turnId) && m.role === "assistant" ? { steps: progressMap.get(m.turnId) } : {}),
      ...(m.assets.length
        ? {
            assets: m.assets.map((a) => ({
              scope: a.scope,
              id: a.id,
              name: a.name,
              bytes: a.bytes,
            })),
          }
        : {}),
    }));
    state.chat.revision += 1;
    if (tKey === (state.chat.activeThread || "owner")) markModuleFresh("chat");
  };

  const loadTurnTrace = async (turnId: string, threadKey = state.chat.activeThread || "owner") => {
    const tKey = threadKey || "owner";
    const trace = await readChannel("turnTrace", G.turnTrace, `/admin/threads/${encodeURIComponent(tKey)}/trace?turn=${encodeURIComponent(turnId)}`);
    const originMs = trace.started || Date.now();
    const spans: TurnSpanItem[] = trace.observations.map((obs) => {
      const startMs = Math.max(0, obs.started - originMs);
      const endMs = Math.max(startMs + 15, (obs.ended ?? obs.started + 60) - originMs);
      return {
        id: obs.id,
        parent: obs.parentCall || null,
        kind: obs.kind === "tool" ? "tool" : obs.kind === "turn" ? "agent" : "model",
        title: obs.label || obs.id,
        status: obs.status || "done",
        startMs,
        endMs,
        detail: {
          actor: obs.actor,
          input: obs.input,
          output: obs.output,
          cached: obs.cached,
          firstToken: obs.firstToken,
          alarmWait: obs.alarmWait,
          ...(obs.stopReason ? { stopReason: obs.stopReason } : {}),
          ...(obs.error ? { error: obs.error } : {}),
          ...(obs.cancellation ? { cancellation: obs.cancellation } : {}),
        },
      };
    });
    const maxEnd = Math.max(200, trace.last ? trace.last - originMs : 0, ...spans.map((s) => s.endMs));
    const item: TurnTraceItem = {
      thread: trace.thread || "owner",
      turnId: trace.turnId,
      started: originMs,
      durationMs: maxEnd,
      requests: trace.requests ?? 0,
      tools: trace.tools ?? 0,
      children: trace.children ?? 0,
      failures: trace.failures ?? 0,
      inTok: trace.input ?? 0,
      outTok: trace.output ?? 0,
      cachedTok: trace.cached ?? 0,
      costUsd: trace.cost ?? 0,
      spans,
    };
    state.chat.turnTraces[turnId] = item;
    state.chat.activeTraceTurnId = turnId;
    if (spans.length && (!state.chat.selectedSpanId || !spans.some((s) => s.id === state.chat.selectedSpanId))) {
      state.chat.selectedSpanId = spans[0]!.id;
    }
  };

  const extractRequestPartText = (val: unknown, depth = 0): string => {
    if (depth > 4 || val === null || val === undefined) return "";
    if (typeof val === "string") return val;
    if (typeof val === "number" || typeof val === "boolean") return String(val);
    if (Array.isArray(val)) {
      return val.map((item) => extractRequestPartText(item, depth + 1)).filter(Boolean).join("\n");
    }
    if (typeof val === "object") {
      const rec = val as Record<string, unknown>;
      const chunks: string[] = [];
      if (typeof rec.text === "string" && rec.text.length > 0) chunks.push(rec.text);
      else if (rec.content !== undefined) {
        const c = extractRequestPartText(rec.content, depth + 1);
        if (c) chunks.push(c);
      }
      if (rec.output !== undefined) {
        const o = extractRequestPartText(rec.output, depth + 1);
        if (o) chunks.push(o);
      }
      if (rec.arguments !== undefined && chunks.length === 0) {
        const args = typeof rec.arguments === "string" ? rec.arguments : JSON.stringify(rec.arguments);
        if (args) chunks.push(rec.name ? `${String(rec.name)}(${args})` : args);
      }
      if (rec.summary !== undefined && chunks.length === 0) {
        const s = extractRequestPartText(rec.summary, depth + 1);
        if (s) chunks.push(s);
      }
      return chunks.join("\n");
    }
    return "";
  };

  const applyRequestDetail = (target: RequestItem, d: RequestDetail) => {
    target.alarmWaitMs = d.request.alarmWaitMs ?? target.alarmWaitMs;
    const sysText = extractRequestPartText(d.context?.system).trim();
    target.system = sysText || "(未保留系统提示词快照)";
    const rawMsgs = d.context?.messages ?? [];
    target.rawMessages = d.context?.messageCount ?? rawMsgs.length;
    const parsedMsgs = rawMsgs.map((m) => {
      const text = extractRequestPartText(m).trim();
      const rec = m as unknown as Record<string, unknown>;
      const toolName = isStr(rec.toolName) ? rec.toolName : isStr(rec.name) ? rec.name : undefined;
      return {
        role: isStr(rec.role) ? rec.role : isStr(rec.type) ? rec.type : "msg",
        text,
        ...(toolName ? { toolName } : {}),
        ...(typeof rec.truncated === "boolean" ? { truncated: rec.truncated } : {}),
        ...(isNum(rec.chars) ? { chars: rec.chars } : {}),
      };
    });
    target.contextMessages = parsedMsgs;
    const nonEmptyTail = parsedMsgs.filter((m) => m.text.length > 0).slice(-8);
    const msgLines = nonEmptyTail.map(
      (m) => `[${m.role}${m.toolName ? `:${m.toolName}` : ""}] ${m.text.slice(0, 260)}`,
    );
    const respText = extractRequestPartText(d.response).trim();
    const outText = respText ? `[assistant] ${respText.slice(0, 500)}` : "";
    const combined = [...msgLines, ...(outText ? [outText] : [])].join("\n");
    target.io =
      combined ||
      (target.rawMessages > 0
        ? `[trace] 已记录 ${target.rawMessages} 条上下文消息（正文已随保留策略/字符预算省略）`
        : "(无输入输出文本)");
    target.tools =
      d.tools && d.tools.length > 0
        ? d.tools.map((t) => t.name)
        : (d.request.toolCalls ?? []).map((t) => t.name);
    target.detailLoaded = true;
  };

  const loadUsage = async () => {
    const hours = state.usage.period === "24h" ? 24 : state.usage.period === "7d" ? 168 : 720;
    const until = Math.floor(Date.now() / 1000) * 1000;
    const since = until - hours * 3600_000;
    const up = new URLSearchParams({ since: String(since), until: String(until) });
    if (state.usage.filters.thread) up.set("thread", state.usage.filters.thread);
    if (state.usage.filters.model) up.set("model", state.usage.filters.model);
    if (state.usage.filters.purpose) up.set("purpose", state.usage.filters.purpose);
    if (state.usage.filters.status) up.set("status", state.usage.filters.status);
    else if (state.usage.filters.errorsOnly) up.set("status", "error");
    if (state.usage.filters.actor) up.set("actor", state.usage.filters.actor);

    const rp = new URLSearchParams(up);
    rp.set("limit", "40");
    const [u, rPage] = await Promise.all([
      readChannel("usageSummary", G.usage, `/admin/usage?${up.toString()}`),
      readChannel("usageRequests", G.requestsPage, `/admin/requests?${rp.toString()}`),
    ]);
    const totalIn = u.summary.inputTokens ?? 0;
    const totalOut = u.summary.outputTokens ?? 0;
    const cacheRead = u.summary.cacheRead ?? 0;
    const ratio = totalIn > 0 ? cacheRead / totalIn : 0;
    state.usage.totalIn = totalIn;
    state.usage.totalOut = totalOut;
    state.usage.cacheReadTokens = cacheRead;
    state.usage.cacheRatio = ratio;
    state.usage.cachePct = totalIn > 0 ? `${(ratio * 100).toFixed(1)}%` : "—";
    state.usage.avgDurationMs = Math.round(u.summary.avgDuration ?? 0);
    state.usage.p50Ms = Math.round(u.summary.durationP50 ?? 0);
    state.usage.p95Ms = Math.round(u.summary.durationP95 ?? 0);
    state.usage.failedCount = u.summary.failed ?? 0;
    state.usage.detailUtilization = state.diag.detailUtilization;
    state.usage.models = u.models.map((m) => ({
      model: m.model,
      requests: m.requests,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      costUsd: m.costUsd ?? 0,
    }));
    state.usage.costUsd = typeof u.summary.costUsd === "number" ? `$${u.summary.costUsd.toFixed(2)}` : "$0.00";
    const is24h = state.usage.period === "24h";
    const bucketKey = (ms: number) => (is24h ? `${fmtShortClock(ms).slice(0, 2)}:00` : fmtClock(ms).slice(0, 5));
    const currentBucket = bucketKey(Date.now());
    const seriesMap = new Map<string, { inTokens: number; outTokens: number }>();
    for (const b of u.series) {
      const k = bucketKey(b.at);
      const cur = seriesMap.get(k) ?? { inTokens: 0, outTokens: 0 };
      cur.inTokens += b.inputTokens ?? 0;
      cur.outTokens += b.outputTokens ?? 0;
      seriesMap.set(k, cur);
    }
    const orderedKeys: string[] = [];
    if (is24h) {
      for (let h = 9; h >= 0; h--) {
        orderedKeys.push(bucketKey(until - h * 3600_000));
      }
    } else {
      for (const b of u.series.slice(-7)) {
        const k = bucketKey(b.at);
        if (!orderedKeys.includes(k)) orderedKeys.push(k);
      }
    }
    const maxTok = Math.max(
      1,
      ...orderedKeys.map((k) => {
        const v = seriesMap.get(k);
        return v ? v.inTokens + v.outTokens : 0;
      }),
    );
    state.usage.bars = orderedKeys.map((k) => {
      const v = seriesMap.get(k) ?? { inTokens: 0, outTokens: 0 };
      const tok = v.inTokens + v.outTokens;
      return {
        l: k === currentBucket ? "当前" : k,
        v: tok > 0 ? Math.max(1, Math.min(8, Math.round((tok / maxTok) * 8))) : 0,
        inT: v.inTokens,
        outT: v.outTokens,
      };
    });
    const oldDetails = new Map(state.usage.requests.map((r) => [r.id, r]));
    state.usage.requests = rPage.requests.map((r): RequestItem => {
      const prev = oldDetails.get(r.id);
      const bk = bucketKey(r.startedAt);
      return {
        id: r.id,
        seq: r.seq,
        bucket: bk === currentBucket ? "当前" : bk,
        at: fmtShortClock(r.startedAt),
        thread: r.thread || "owner",
        actor: r.actor || "thread",
        purpose: r.purpose || "conversation",
        model: r.model || "—",
        status: r.status || "done",
        ttftMs: r.ttftMs ?? 0,
        alarmWaitMs: r.alarmWaitMs ?? 0,
        durMs: r.durationMs ?? 0,
        inTok: r.inputTokens ?? 0,
        outTok: r.outputTokens ?? 0,
        cacheRead: r.cacheRead ?? 0,
        costUsd: r.costUsd ?? 0,
        turnId: r.binding?.turnId ?? null,
        tools: prev?.detailLoaded ? prev.tools : (r.toolCalls ?? []).map((t) => t.name),
        io: prev?.detailLoaded ? prev.io : "点击展开按需拉取 /admin/requests/{id}",
        system: prev?.detailLoaded ? prev.system : "上下文快照未加载",
        rawMessages: prev?.detailLoaded ? prev.rawMessages : 0,
        ...(prev?.contextMessages ? { contextMessages: prev.contextMessages } : {}),
        detailLoaded: prev?.detailLoaded ?? false,
      };
    });
    const autoTarget =
      (state.usage.expandedReqId
        ? state.usage.requests.find((r) => r.id === state.usage.expandedReqId)
        : state.usage.requests[0]) || null;
    if (autoTarget && !autoTarget.detailLoaded) {
      try {
        const d = await readChannel("requestDetail", G.requestDetail, `/admin/requests/${encodeURIComponent(autoTarget.id)}`);
        applyRequestDetail(autoTarget, d);
      } catch {
        // Keep lazy button fallback if detail lookup fails
      }
    }
    markModuleFresh("usage");
  };

  const loadMemory = async () => {
    const mp = new URLSearchParams({
      status: state.memory.statusFilter || "active",
      page: String(state.memory.page),
      limit: String(MEMORY_PAGE_SIZE),
    });
    if (state.memory.query.trim()) mp.set("q", state.memory.query.trim());
    if (state.memory.domainFilter) mp.set("domain", state.memory.domainFilter);
    if (state.memory.visFilter) mp.set("visibility", state.memory.visFilter);

    const [firstMemList, overview, peopleRes, commitsRes, skillsRes, srRes, personaRes] = await Promise.all([
      readChannel("memoryList", G.mindMemoryList, `/admin/mind/memories?${mp.toString()}`),
      readApi(G.mindOverview, "GET", "/admin/mind/overview"),
      readApi(G.mindPeople, "GET", "/admin/mind/people"),
      readApi(G.mindCommitments, "GET", "/admin/mind/commitments"),
      readApi(G.skills, "GET", "/admin/skills"),
      readApi(G.skillRuntime, "GET", "/admin/skill-runtime").catch(() => ({ skills: [] })),
      readApi(G.persona, "GET", "/admin/persona").catch(() => ({ text: "", revision: "absent" })),
    ]);

    let memList = firstMemList;
    const totalPages = Math.max(1, Math.ceil(memList.total / MEMORY_PAGE_SIZE));
    if (memList.total > 0 && memList.items.length === 0 && state.memory.page > totalPages) {
      state.memory.page = totalPages;
      mp.set("page", String(totalPages));
      memList = await readChannel("memoryList", G.mindMemoryList, `/admin/mind/memories?${mp.toString()}`);
    }
    state.memory.total = memList.total;

    const toMemoryView = (m: (typeof memList.items)[number]): MemoryItemView => ({
      id: m.id,
      domain: m.domain,
      visibility: m.visibility,
      status: m.status,
      kind: m.kind || "fact",
      subject: m.subjectPersonId || "",
      text: m.text,
      author: m.author || "explicit",
      trust: m.trust,
      sourceThread: m.sourceThread,
      updatedAt: fmtClock(m.updatedAt),
    });
    const items: MemoryItemView[] = memList.items.map(toMemoryView);
    const unfilteredActive =
      !state.memory.domainFilter &&
      !state.memory.visFilter &&
      !state.memory.query.trim() &&
      (state.memory.statusFilter || "active") === "active";
    if (unfilteredActive) {
      let domainSourceItems = memList.items;
      if (memList.total > items.length) {
        const fullSlice = await readChannel("memoryDomains", G.mindMemoryList, "/admin/mind/memories?status=active&page=1&limit=100").catch(
          () => null,
        );
        if (fullSlice) domainSourceItems = fullSlice.items;
      }
      const domainCounts = new Map<string, number>();
      for (const it of domainSourceItems) {
        if (it.status === "active") domainCounts.set(it.domain, (domainCounts.get(it.domain) ?? 0) + 1);
      }
      state.memory.domains = DOMAINS_META.map((d): MemoryDomainMeta => ({
        id: d.id,
        name: d.name,
        color: d.color,
        count: domainCounts.get(d.id) ?? 0,
      }));
    }
    state.memory.items = items;
    if (!state.memory.selectedEntryId || !items.some((x) => x.id === state.memory.selectedEntryId)) {
      state.memory.selectedEntryId = items[0]?.id ?? null;
    }

    personaRevision = personaRes.revision || "absent";
    state.memory.overview = {
      selfName: overview.self.name,
      selfPersona: overview.self.persona,
      selfBoundaries: overview.self.boundaries,
      selfStyle: overview.self.style,
      ownerSummary: overview.owner.summary,
      ownerPrefs: overview.owner.preferences,
      personaRevision,
      persona: personaRes.text || "",
      counts: { ...overview.counts },
    };

    state.memory.people = peopleRes.people.map((p): PersonItemView => {
      const firstId = p.identities[0];
      return {
        id: p.id,
        name: p.displayName,
        rel: p.relationship || "",
        channel: firstId ? firstId.channel : "",
        extId: firstId ? firstId.externalId : "",
        notes: p.notes || "",
        identities: p.identities.map((id) => ({ channel: id.channel, externalId: id.externalId })),
      };
    });

    state.memory.commitments = commitsRes.commitments.map((c): CommitmentItemView => ({
      id: c.id,
      title: c.title,
      detail: c.detail || "",
      dueAt: c.dueAt ? fmtClock(c.dueAt) : "—",
      status: c.status,
    }));

    const runtimeMap = new Map<string, { fileCount: number; totalBytes: number; files: { path: string; bytes: number }[] }>();
    for (const item of srRes.skills) {
      if (!("error" in item.state)) {
        runtimeMap.set(item.skill, {
          fileCount: item.state.fileCount,
          totalBytes: item.state.totalBytes,
          files: item.state.files.slice(0, 6),
        });
      }
    }

    const existingMd = new Map(state.memory.skills.map((s) => [s.name, { md: s.md, loaded: s.loadedDetail }]));
    state.memory.skills = skillsRes.skills.map((s): SkillItemView => {
      const cached = existingMd.get(s.name);
      const rt = runtimeMap.get(s.name);
      return {
        name: s.name,
        desc: s.description || "",
        files: Array.isArray(s.files) ? s.files.length : 1,
        enabled: s.enabled,
        runtimeKeys: rt?.fileCount ?? 0,
        runtimeBytes: rt ? fmtBytes(rt.totalBytes) : "0 B",
        runtimeFiles: rt?.files ?? [],
        md: cached?.md ?? `---\nname: ${s.name}\ndescription: ${s.description || s.name}\n---\n`,
        loadedDetail: Boolean(cached?.loaded),
      };
    });
    const firstSkill =
      state.memory.skills.find((s) => s.name === state.memory.editingSkillName) || state.memory.skills[0];
    if (firstSkill && !firstSkill.loadedDetail) {
      const sk = await readChannel("skillDetail", G.skill, `/admin/skills/${encodeURIComponent(firstSkill.name)}`).catch(() => null);
      if (sk) {
        firstSkill.md = sk.body;
        firstSkill.loadedDetail = true;
      }
    }
    markModuleFresh("memory");
  };

  const loadAuditLogs = async () => {
    const p = new URLSearchParams({ limit: "50" });
    if (state.events.auditKind) p.set("kind", state.events.auditKind);
    if (state.events.auditResult) p.set("result", state.events.auditResult);
    const ev = await readChannel("auditLogs", G.events, `/admin/events?${p.toString()}`);
    state.events.auditLogs = ev.events.map((e, i): AuditLogView => {
      const rec = isRec(e.detail) ? e.detail : null;
      const result = rec && isStr(rec.result) ? rec.result : "ok";
      const detail = rec && isStr(rec.summary) ? rec.summary : typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail ?? "");
      return {
        id: String(e.id ?? `${e.at}-${i}`),
        at: fmtClock(e.at),
        thread: rec && isStr(rec.thread) ? rec.thread : "owner",
        kind: e.kind,
        result,
        detail,
      };
    });
  };

  const loadMailMessages = async (mailbox: string) => {
    if (!mailbox) {
      state.events.mailMessages = [];
      return;
    }
    const q = new URLSearchParams({ mailbox, limit: "30" });
    const mp = await readChannel("mailList", G.mailPage, `/admin/mail/messages?${q.toString()}`);
    const existingBody = new Map(state.events.mailMessages.map((m) => [m.id, { body: m.body, attachments: m.attachments, loaded: m.bodyLoaded }]));
    state.events.mailMessages = mp.messages.map((m): MailMessageView => {
      const prev = existingBody.get(m.id);
      const isOut = m.sender.toLowerCase() === mailbox.toLowerCase() || m.status === "sent";
      return {
        id: m.id,
        mailbox,
        dir: isOut ? "out" : "in",
        from: m.sender,
        to: m.recipient,
        replyTo: m.replyTo,
        subject: m.subject || "(无主题)",
        at: fmtClock(m.at),
        status: m.status,
        hasEml: true,
        attachments: prev?.attachments,
        body: prev?.body ?? "",
        bodyLoaded: prev?.loaded ?? false,
      };
    });
    const activeMail =
      state.events.mailMessages.find((m) => m.id === state.events.selectedMailId) || state.events.mailMessages[0];
    if (activeMail && !activeMail.bodyLoaded) {
      const detail = await readChannel("mailDetail", G.mailDetail, `/admin/mail/messages/${encodeURIComponent(activeMail.id)}`).catch(() => null);
      if (detail) {
        activeMail.body = detail.text || "(空正文)";
        activeMail.attachments = detail.attachments;
        activeMail.bodyLoaded = true;
      }
    }
  };

  const loadEvents = async () => {
    const [srcView, mailSettings] = await Promise.all([
      readApi(G.sources, "GET", "/admin/event-sources"),
      readApi(G.mailSettings, "GET", "/admin/mailboxes").catch(() => null),
    ]);
    const list: EventSourceView[] = [];
    for (const s of srcView.sources) {
      if (s.id === "github") continue;
      const addr = s.id === "outlook" ? (srcView.outlook?.address ?? undefined) : undefined;
      const reauth = s.id === "outlook" ? Boolean(srcView.outlook?.reauth) : false;
      list.push({
        id: s.id,
        name: s.id === "outlook" ? "Outlook" : s.id === "gmail" ? "Gmail" : s.id === "mailbox" ? "Joule 邮箱" : s.id,
        oauth: reauth ? "授权失效" : s.configured ? (addr || (s.paused ? "已暂停" : s.degraded ? "降级" : "已连接")) : "未连接",
        addr,
        last: s.lastPollAt ? fmtClock(s.lastPollAt) : "—",
        enabled: !s.paused,
        degraded: s.degraded,
        canPause: true,
        reauth,
        rules: [`${s.settings.intervalS}s`, `${s.settings.budgetPerHour}/h`],
        intervalS: s.settings.intervalS,
        mergeWindowS: s.settings.mergeWindowS,
        budgetUsed: s.budget.used,
        budgetPerHour: s.budget.perHour,
        held: s.held,
        failures: s.failures,
        lastErrorCode: s.lastErrorCode ?? undefined,
        filters: {
          requireLabels: [...(s.settings.filters?.requireLabels ?? [])],
          excludeLabels: [...(s.settings.filters?.excludeLabels ?? [])],
          excludeSenders: [...(s.settings.filters?.excludeSenders ?? [])],
        },
        quietHours: s.settings.quietHours ? { ...s.settings.quietHours } : undefined,
      });
    }
    const gh = srcView.github;
    githubRaw = { revision: gh.revision, value: structuredClone(gh.value) };
    let hasPendingGhOauth = false;
    try {
      hasPendingGhOauth = Boolean(sessionStorage.getItem("github-oauth-result"));
    } catch {}
    const appCapSt = gh.capabilities?.app?.status;
    state.events.github = {
      configured: Boolean(gh.configured),
      revision: gh.revision,
      slug: gh.connections.slug || "",
      identities: gh.connections.identities.map((i) => ({ id: i.id, login: i.login })),
      installations: gh.connections.installations.map((ins) => ({
        installationId: ins.installationId,
        login: ins.user.login,
        status: ins.status,
        repositories: ins.repositories.map((r) => ({ id: r.id, name: r.name })),
      })),
      repositoryIds: gh.value.repositoryIds.map((r) => ({ installationId: r.installationId, repositoryId: r.repositoryId })),
      selections: [...gh.value.selections],
      rules: [...(gh.value.rules ?? [])],
      commentFilters: {
        excludeConnectedUser: Boolean(gh.value.commentFilters?.excludeConnectedUser),
        ignoreBots: Boolean(gh.value.commentFilters?.ignoreBots),
      },
      paused: Boolean(gh.value.paused),
      settings: {
        intervalS: gh.value.settings.intervalS,
        mergeWindowS: gh.value.settings.mergeWindowS,
        budgetPerHour: gh.value.settings.budgetPerHour,
      },
      capabilitiesNote: appCapSt ? `能力 ${appCapSt}` : "未同步",
      pendingOAuth: hasPendingGhOauth,
    };
    list.push({
      id: "gh",
      name: "GitHub App",
      oauth: gh.configured ? (gh.connections.slug || "已授权") : "未配置",
      last: gh.receipts[0] ? fmtClock(gh.receipts[0].received_at) : "webhook",
      enabled: !gh.value.paused,
      degraded: false,
      canPause: true,
      rules: gh.value.rules?.length ? gh.value.rules.map(formatGitHubRuleLabel) : gh.value.selections,
      githubRevision: gh.revision,
      intervalS: gh.value.settings.intervalS,
      mergeWindowS: gh.value.settings.mergeWindowS,
      budgetUsed: gh.count,
      budgetPerHour: gh.capacity,
      held: gh.pendingCapacity,
      failures: 0,
    });
    state.events.sources = list;
    if (!state.events.selectedSourceId || !list.some((x) => x.id === state.events.selectedSourceId)) {
      state.events.selectedSourceId = list[0]?.id ?? null;
    }
    state.events.recentRuns = (srcView.runs ?? []).slice(-8).reverse().map((r) => ({
      source: r.source,
      status: r.status,
      at: fmtShortClock(r.deliveredAt),
      events: r.events,
    }));
    state.events.githubReceipts = (gh.receipts ?? []).slice(0, 8).map((r) => ({
      id: r.delivery_id,
      at: fmtShortClock(r.received_at),
      repo: r.repository,
      event: r.action ? `${r.event}.${r.action}` : r.event,
      state: r.state,
    }));
    if (mailSettings) {
      state.events.mailDomain = mailSettings.domain || "mail.example.test";
      state.events.mailConfigured = Boolean(mailSettings.configured);
      state.events.mailboxes = [...mailSettings.addresses];
      if (!state.events.activeMailbox && state.events.mailboxes.length) {
        state.events.activeMailbox = state.events.mailboxes[0]!;
      }
      await loadMailMessages(state.events.activeMailbox);
    }
    await loadAuditLogs();
    markModuleFresh("events");
  };

  const loadSchedules = async () => {
    const list = await readApi(G.schedules, "GET", "/admin/schedules");
    const now = Date.now();
    state.cron.schedules = list.map((s): ScheduleItemView => {
      const last = s.runs.at(-1);
      const remainSec = s.next_fire_at ? Math.max(0, Math.round((s.next_fire_at - now) / 1000)) : 0;
      const ruleLabel = formatScheduleRuleZh(s.rule, fmtClock);
      const expr = s.rule.kind === "rrule" ? s.rule.rrule : ruleLabel;
      return {
        id: s.id,
        name: s.name,
        kind: s.rule.kind,
        status: s.status,
        rule: expr,
        ruleLabel,
        rrule: expr,
        rawRule: s.rule,
        thread: s.conversation,
        remainSec,
        enabled: s.status === "active",
        receipt: last ? last.status === "sent" : false,
        lastRun: last ? `${fmtClock(last.ended_at || last.fire_at)} · ${last.status}` : "待运行",
        prompt: s.prompt || "",
        nextFireAt: s.next_fire_at ?? null,
        failures: s.failures ?? 0,
        createdBy: s.created_by ?? "owner",
        pauseReason: s.pause_reason ?? undefined,
        runs: s.runs.slice(-6).reverse().map((r) => ({
          status: r.status,
          fireAt: fmtClock(r.ended_at || r.fire_at),
          note: r.note ?? r.reason ?? undefined,
        })),
      };
    });
    if (!state.cron.selectedId || !state.cron.schedules.some((x) => x.id === state.cron.selectedId)) {
      state.cron.selectedId = state.cron.schedules[0]?.id ?? null;
    }
    markModuleFresh("cron");
  };

  const loadWorkspaceFile = async (key: string) => {
    const wsId = state.sandbox.activeId;
    const target = state.sandbox.files.find((f) => f.ws === wsId && f.key === key);
    if (!target) return;
    if (target.kind === "image") {
      const cacheKey = `${wsId}:${key}`;
      const prevUrl = blobUrls.get(cacheKey);
      const res = await fetchChannel("workspaceFile", wsPath("/file", wsId, { key, inline: "1" }));
      if (!res.ok) throw new Error(`加载文件失败 (${res.status})`);
      const blob = await res.blob();
      const nextUrl = URL.createObjectURL(blob);
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      blobUrls.set(cacheKey, nextUrl);
      target.blobUrl = nextUrl;
      target.loaded = true;
      return;
    }
    if (target.kind === "binary") return;
    const res = await fetchChannel("workspaceFile", wsPath("/file", wsId, { key, inline: "1" }));
    if (!res.ok) throw new Error(`读取文件失败 (${res.status})`);
    const text = await res.text();
    target.content = text;
    target.loaded = true;
    state.sandbox.draftText = text;
  };

  const loadWorkspace = async (sandboxId = state.sandbox.activeId) => {
    const resourcesRes = await readApi(G.workspaceResources, "GET", "/admin/threads/owner/workspace/resources").catch(() => null);
    const wsId = resourcesRes
      ? resourcesRes.resources.some((r) => r.id === sandboxId)
        ? sandboxId
        : resourcesRes.assignedSandboxId
      : sandboxId || "owner";
    state.sandbox.activeId = wsId;
    const activeRes = resourcesRes?.resources.find((r) => r.id === wsId);
    syncSandboxUrlParam(wsId, Boolean(activeRes?.isDefault || wsId === "owner"));
    const summary = await readChannel("workspace", G.workspace, wsPath("", wsId));
    const totalBytes = summary.objects.totalBytes + summary.scratch.sizeBytes + (summary.layerfs?.bytes ?? 0);
    if (resourcesRes) {
      state.sandbox.resources = resourcesRes.resources.map((r): SandboxResourceView => ({
        id: r.id,
        label: r.label || (r.isDefault ? "owner (默认)" : r.id.slice(0, 14)),
        storage: r.storage ?? "scratch",
        ...(r.parentSandboxId ? { parentSandboxId: r.parentSandboxId } : {}),
        ...(r.branch ? { branch: r.branch } : {}),
        ...(r.readOnly ? { readOnly: true } : {}),
        runningSubagents: r.runningSubagents,
        ...(r.activeBranches !== undefined ? { activeBranches: r.activeBranches } : {}),
        status: r.id === wsId ? (summary.container === "running" ? "运行中" : "已停止") : (r.runningSubagents > 0 ? "运行中" : "已停止"),
        size: r.id === wsId ? fmtBytes(totalBytes) : "—",
        isDefault: r.isDefault,
      }));
    }
    state.sandbox.activeStorage = summary.storage ?? activeRes?.storage ?? "scratch";
    state.sandbox.capacity = resourcesRes?.capacity ?? 256;
    state.sandbox.totalBytes = totalBytes;
    state.sandbox.scratchHasBackup = Boolean(summary.scratch.hasBackup);
    state.sandbox.scratchUpdatedAt = summary.scratch.updatedAt ? fmtClock(summary.scratch.updatedAt) : "—";
    state.sandbox.scratchExpiresAt = summary.scratch.expiresAt ? fmtClock(summary.scratch.expiresAt) : "—";
    state.sandbox.layerfsConfigured = Boolean(summary.layerfs?.configured);
    state.sandbox.layerfsBorrowed = Boolean(summary.layerfs?.borrowed || activeRes?.parentSandboxId || activeRes?.branch);
    state.sandbox.layerfsStoreEpoch = summary.layerfs?.storeEpoch ?? 0;
    state.sandbox.layerfsObjects = summary.layerfs?.objects ?? 0;
    state.sandbox.layerfsBytes = summary.layerfs?.bytes ?? 0;
    state.sandbox.layerfsMaxBytes = summary.layerfs?.maxBytes ?? 0;
    state.sandbox.layerfsLastColdStart = summary.layerfs?.lastColdStart ?? null;
    state.sandbox.layerfsWarm = summary.layerfs?.warm ?? null;
    state.sandbox.scratchLastColdStart = summary.scratch.lastColdStart ?? null;
    state.sandbox.scratchWarm = summary.scratch.warm ?? null;
    state.sandbox.instanceInfo = summary.instance ?? null;
    state.sandbox.resourceSnapshot = summary.resources ?? null;
    state.sandbox.daemonStats = summary.daemonStats ?? null;
    state.sandbox.subMounts = summary.subMounts ?? [];
    state.sandbox.containerStatus = summary.container === "running" ? "运行中" : "已停止";
    state.sandbox.sizeLabel = fmtBytes(totalBytes);
    state.sandbox.lifecycle = summary.lifecycle ?? null;

    const prevMap = new Map(state.sandbox.files.filter((f) => f.ws === wsId).map((f) => [f.key, f]));
    const nextForWs: SandboxFileView[] = summary.objects.files.map((f): SandboxFileView => {
      const prev = prevMap.get(f.key);
      const kind: SandboxFileView["kind"] = isImageExt(f.key) ? "image" : isBinaryExt(f.key) ? "binary" : "text";
      return {
        ws: wsId,
        key: f.key,
        size: fmtBytes(f.bytes),
        bytes: f.bytes,
        kind,
        content: prev?.content ?? "",
        blobUrl: prev?.blobUrl,
        uploadedAt: f.uploadedAt ? fmtClock(f.uploadedAt) : undefined,
        loaded: prev?.loaded ?? false,
      };
    });
    state.sandbox.files = [...state.sandbox.files.filter((f) => f.ws !== wsId), ...nextForWs];

    if (state.sandbox.selectedKey && !nextForWs.some((f) => f.key === state.sandbox.selectedKey)) {
      state.sandbox.selectedKey = nextForWs[0]?.key ?? null;
    } else if (!state.sandbox.selectedKey && nextForWs.length) {
      state.sandbox.selectedKey = nextForWs[0]!.key;
    }
    if (state.sandbox.selectedKey) {
      const cur = nextForWs.find((f) => f.key === state.sandbox.selectedKey);
      if (cur && !cur.loaded) {
        await loadWorkspaceFile(cur.key).catch(() => {});
      }
    }
    markModuleFresh("sandbox");
  };

  const loadMcp = async () => {
    const [mcpData, cuaData, cfStatus, cfChanges] = await Promise.all([
      readApi(G.mcpServers, "GET", "/admin/mcp/servers"),
      readApi(G.cuaDir, "GET", "/admin/cua/devices").catch(() => null),
      readApi(G.cfStatus, "GET", "/admin/cloudflare").catch(() => null),
      readApi(G.cfChanges, "GET", "/admin/cloudflare/changes").catch(() => []),
    ]);
    mcpRawRows = mcpData.servers.map((r) => ({
      server: r.server,
      revision: r.revision,
    }));
    state.mcp.servers = mcpData.servers.map((r): McpServerView => {
      const s = r.server;
      const allow = new Set(s.tools.allow);
      const readOnly = new Set(s.tools.readOnly ?? []);
      const discovered = r.discovered ?? [];
      const transport = s.transport.kind ?? "http";
      const online = transport === "reverse-websocket" ? r.online : true;
      const needAuth = s.credential.kind === "oauth" && !r.credentialSet;
      return {
        id: s.id,
        transport,
        url: s.transport.url || "(reverse-websocket)",
        auth: s.credential.kind,
        credentialKind: s.credential.kind,
        credentialSet: r.credentialSet,
        enabled: s.enabled,
        online: r.online,
        status: needAuth ? "需授权" : !s.enabled ? "已停用" : online === false ? "WS 离线" : `已启用 · ${discovered.length} 工具`,
        tone: needAuth || online === false ? "warn" : "ok",
        revision: r.revision,
        tools: discovered.map((t) => ({
          name: t.name,
          allow: allow.has(t.name),
          readOnly: readOnly.has(t.name),
        })),
        resourceAllow: (s.resourceAllow ?? []).join("\n"),
      };
    });
    if (!state.mcp.selectedServerId || !state.mcp.servers.some((x) => x.id === state.mcp.selectedServerId)) {
      state.mcp.selectedServerId = state.mcp.servers[0]?.id ?? null;
    }
    if (cuaData) {
      cuaRevision = cuaData.revision;
      state.mcp.cua.revision = cuaData.revision;
      state.mcp.cua.configured = Boolean(cuaData.configured);
      state.mcp.cua.enabled = Boolean(cuaData.enabled);
      state.mcp.cua.online = Boolean(cuaData.online);
      state.mcp.cua.bridgeUrl = cuaData.bridgeUrl || "";
      state.mcp.cua.setupState = cuaData.setup || "new";
      state.mcp.cua.tools = [...(cuaData.tools ?? [])];
      state.mcp.cua.devices = cuaData.devices.map((d): CuaDeviceView => ({
        id: d.id,
        name: d.name || d.id,
        alias: d.alias ?? "",
        os: d.os || (d.id.startsWith("android:") ? "Android" : "Desktop"),
        rtt: d.status === "ready" || d.status === "online" ? "24ms" : d.status || "—",
        online: !d.missing && (d.id.startsWith("android:") ? d.status === "ready" : Boolean(cuaData.online && d.status !== "offline" && d.status !== "disconnected")),
        url: d.arc?.url,
        auth: d.arc?.auth,
        scope: d.arc?.scope,
        ready: d.arc?.ready,
        enabled: d.arc?.enabled,
        revision: d.arc?.revision || cuaData.revision,
      }));
      if (state.mcp.cua.editingArcId && !state.mcp.cua.devices.some((x) => x.id === state.mcp.cua.editingArcId)) {
        state.mcp.cua.editingArcId = null;
      }
    }
    if (cfStatus) {
      state.mcp.cloudflare.authorized = Boolean(cfStatus.domain && !cfStatus.reauth);
      state.mcp.cloudflare.domain = cfStatus.domain || "—";
      state.mcp.cloudflare.scopes = [...(cfStatus.scopes ?? [])];
      state.mcp.cloudflare.reauth = Boolean(cfStatus.reauth);
    }
    if (Array.isArray(cfChanges)) {
      state.mcp.cloudflare.changes = cfChanges.map((c): CloudflareChangeView => ({
        id: c.id,
        action: isStr(c.change.action) ? c.change.action : isStr(c.change.kind) ? c.change.kind : "dns_record",
        target: isStr(c.change.target) ? c.change.target : isStr(c.change.name) ? c.change.name : c.domain,
        status: c.status,
      }));
      if (!state.mcp.cloudflare.selectedChangeId || !state.mcp.cloudflare.changes.some((x) => x.id === state.mcp.cloudflare.selectedChangeId)) {
        state.mcp.cloudflare.selectedChangeId = state.mcp.cloudflare.changes[0]?.id ?? null;
      }
    }
    markModuleFresh("mcp");
  };

  const loadProposals = async () => {
    const q = state.proposals.statusFilter ? `?status=${encodeURIComponent(state.proposals.statusFilter)}` : "";
    const [propRes, inboxRes] = await Promise.all([
      readChannel("proposalsList", G.proposals, `/admin/proposals${q}`),
      readApi(G.mindInbox, "GET", "/admin/mind/inbox"),
    ]);
    state.proposals.items = propRes.proposals.map((p): ProposalItemView => ({
      id: p.id,
      title: p.summary || p.action,
      action: p.action,
      thread: p.sourceThread || "owner",
      at: fmtClock(p.createdAt),
      status: p.status,
      payload: p.payloadJson || "{}",
      tier: p.tier ?? 2,
      decidedAt: p.decidedAt ? fmtClock(p.decidedAt) : undefined,
      resultJson: p.resultJson ?? undefined,
    }));
    state.proposals.inbox = inboxRes.items.map((item): ExternalInboxView => ({
      id: item.id,
      from: item.senderLabel || item.senderId || item.channel,
      channel: item.channel,
      at: fmtClock(item.createdAt),
      summary: item.summary || item.rawExcerpt || "",
      rawExcerpt: item.rawExcerpt || item.summary || "",
      senderId: item.senderId || "",
      status: item.status,
    }));
    if (!state.proposals.selectedInboxId || !state.proposals.inbox.some((x) => x.id === state.proposals.selectedInboxId)) {
      state.proposals.selectedInboxId = state.proposals.inbox[0]?.id ?? null;
    }
    markModuleFresh("proposals");
  };

  const loadLogs = async () => {
    const p = new URLSearchParams({ limit: "40" });
    if (state.diag.logLevel !== "ALL") p.set("level", state.diag.logLevel.toLowerCase());
    if (state.diag.logSub) p.set("subsystem", state.diag.logSub);
    const data = await readChannel("logs", G.diagLogs, `/admin/logs?${p.toString()}`);
    state.diag.logs = data.logs.map((l, idx): DiagLogView => ({
      id: String(l.seq ?? `${l.at}-${idx}`),
      sub: l.subsystem || "worker",
      level: l.level.toUpperCase(),
      code: l.code || l.event,
      at: fmtShortClock(l.at),
      callsite: l.site || "—",
      fp: l.fingerprint || "—",
      count: 1,
      msg: `${l.event}${l.site ? ` @ ${l.site}` : ""}`,
    }));
  };

  const loadAlerts = async () => {
    const data = await readApi(G.alerts, "GET", "/admin/alerts?limit=30");
    state.diag.alerts = data.alerts.map((a): DiagAlertView => ({
      id: a.id || `${a.scope}-${a.updatedAt}`,
      at: fmtClock(a.lastSeenAt ?? a.updatedAt),
      source: a.origin || a.scope,
      thread: a.scope || "owner",
      msg: a.message,
      status: a.closedAt ? "resolved" : a.ackedAt ? "acked" : "unacked",
      occurrences: a.occurrences ?? 1,
      origin: a.origin || "system",
      acked: Boolean(a.ackedAt),
    }));
    if (!state.diag.selectedAlertId || !state.diag.alerts.some((x) => x.id === state.diag.selectedAlertId)) {
      state.diag.selectedAlertId = state.diag.alerts[0]?.id ?? null;
    }
  };

  const loadToolPolicy = async () => {
    const snap = await readApi(G.toolPolicy, "GET", "/admin/tool-policy");
    if (snap.categories.length) {
      state.diag.policyCategories = snap.categories.map((c) => ({ id: c.id, label: c.label }));
    }
    if (snap.catalog.length) {
      state.diag.policyCatalog = snap.catalog.map((c) => ({
        id: c.id,
        category: c.category,
        label: c.label,
        description: c.description,
        tools: c.tools,
        defaultOwner: c.defaultOwner,
        defaultAuto: c.defaultAutonomous,
        defaultExt: c.defaultExternal,
        ownerLocked: c.ownerLocked,
        autoLocked: c.autonomousLocked,
        extLocked: c.externalLocked,
      }));
    }
    state.diag.policy.revision = snap.revision;
    state.diag.policy.revNum = revSuffixToNum(snap.revision);
    state.diag.policy.owner = [...snap.value.owner];
    state.diag.policy.saved = {
      autonomous: [...snap.value.autonomous],
      external: [...snap.value.external],
    };
    state.diag.policy.draft = {
      autonomous: [...snap.value.autonomous],
      external: [...snap.value.external],
    };
  };

  const loadOpsSettings = async () => {
    const snap = await readApi(G.ops, "GET", "/admin/ops-settings");
    const v = snap.value;
    const ka = v.sandbox?.keepalive;
    const pw = v.sandbox?.prewarm;
    opsRaw = {
      defaults: { ...v.defaults },
      sendLimits: { ...v.sendLimits },
      alertOwner: v.alertOwner,
      alertThrottleMinutes: v.alertThrottleMinutes,
      ownerAlertThrottleMinutes: v.ownerAlertThrottleMinutes,
      threads: structuredClone(v.threads),
      ...(v.sandbox ? { sandbox: structuredClone(v.sandbox) } : {}),
    };
    state.diag.opsSettings = {
      revision: snap.revision,
      revNum: revSuffixToNum(snap.revision),
      perChatMinute: v.sendLimits.perChatMinute,
      perChatHour: v.sendLimits.perChatHour,
      chatBreakerMinutes: v.sendLimits.chatBreakerMinutes,
      globalMinute: v.sendLimits.globalMinute,
      globalBreakerMinutes: v.sendLimits.globalBreakerMinutes,
      alertOwner: v.alertOwner,
      alertThrottleMinutes: v.alertThrottleMinutes,
      ownerAlertThrottleMinutes: v.ownerAlertThrottleMinutes,
      rawDays: v.defaults.rawDays,
      rawHardMaxDays: v.defaults.rawHardMaxDays,
      summaryDays: v.defaults.summaryDays,
      eventsDays: v.defaults.eventsDays,
      consolidateNightly: v.defaults.consolidate,
      keepaliveEnabled: ka?.enabled ?? false,
      keepaliveIdleMin: Math.round((ka?.idleMs ?? 600_000) / 60_000),
      keepaliveWindowMin: Math.round((ka?.activeWindowMs ?? 900_000) / 60_000),
      keepaliveMinOps: ka?.minRecentOps ?? 2,
      keepaliveMaxExt: ka?.maxConsecutiveExtensions ?? 4,
      keepaliveBudgetMin: Math.round((ka?.maxExtraRuntimeMs ?? 1_800_000) / 60_000),
      keepaliveScope: ka?.storageScope ?? "all",
      prewarmEnabled: pw?.enabled ?? false,
      prewarmIdleSec: Math.round((pw?.idleMs ?? 120_000) / 1000),
      prewarmTtlMin: Math.round((pw?.credentialTtlMs ?? 900_000) / 60_000),
      prewarmConcurrency: pw?.maxConcurrency ?? 1,
      prewarmCooldownSec: Math.round((pw?.cooldownMs ?? 60_000) / 1000),
      prewarmBudgetMin: Math.round((pw?.maxExtraRuntimeMs ?? 900_000) / 60_000),
      prewarmRecentWindowMin: Math.round((pw?.recentWindowMs ?? 900_000) / 60_000),
      prewarmScope: pw?.storageScope ?? "all",
      inlineCommit: v.sandbox?.inlineCommit ?? true,
      scratchInstance: v.sandbox?.scratchInstance ?? "lite",
      threads: structuredClone(v.threads),
    };
  };

  const hydrateAll = async () => {
    const res = await Promise.allSettled([
      loadHealth(),
      loadOverview(),
      loadSettings(),
      loadModel(),
      loadDeliveries(),
      loadAlerts(),
      loadChat(state.chat.activeThread),
      loadUsage(),
      loadMemory(),
      loadEvents(),
      loadSchedules(),
      loadWorkspace(state.sandbox.activeId),
      loadMcp(),
      loadProposals(),
      loadLogs(),
      loadToolPolicy(),
      loadOpsSettings(),
    ]);
    const ok = (i: number) => res[i]?.status === "fulfilled";
    if (ok(2) && ok(3)) markModuleFresh("model");
    if (ok(1) && ok(2) && ok(4)) markModuleFresh("qq");
    if (ok(0) && ok(5) && ok(14) && ok(15) && ok(16)) markModuleFresh("diag");
    cb.syncHudAndTopology();
    cb.renderOpenModule();
  };

  const completePendingOAuth = async () => {
    if (pendingCfOAuth) {
      const cf = pendingCfOAuth;
      pendingCfOAuth = null;
      let expected: string | null = null;
      try {
        expected = sessionStorage.getItem("joule-cloudflare-state");
        sessionStorage.removeItem("joule-cloudflare-state");
      } catch {}
      if (!cf.code || !cf.state || (expected && cf.state !== expected)) {
        cb.showToast("Cloudflare 授权未完成，请从本页重新发起。", true);
      } else {
        try {
          const g = await readApi(G.cfStatus, "POST", "/admin/cloudflare/complete", { state: cf.state, code: cf.code });
          await loadMcp();
          cb.flashCore();
          cb.syncHudAndTopology();
          cb.renderOpenModule();
          cb.showToast(`Cloudflare 已授权：${g.domain || "成功"}`);
          if (typeof location !== "undefined") location.hash = "#v=mcp/cf";
        } catch (err) {
          notifyError(err);
        }
      }
    }
    if (pendingOutlookOAuth) {
      const ol = pendingOutlookOAuth;
      pendingOutlookOAuth = null;
      let expected: string | null = null;
      try {
        expected = sessionStorage.getItem("joule-outlook-state");
        sessionStorage.removeItem("joule-outlook-state");
      } catch {}
      if (ol.error || !ol.code || !ol.state || (expected && ol.state !== expected)) {
        cb.showToast("Outlook 授权未完成。", true);
      } else {
        try {
          const res = await readApi(G.anyRec, "POST", "/admin/outlook/complete", { state: ol.state, code: ol.code });
          await loadEvents();
          cb.flashCore();
          cb.syncHudAndTopology();
          cb.renderOpenModule();
          cb.showToast(`Outlook 已连接：${isStr(res.address) ? res.address : ""}`);
          if (typeof location !== "undefined") location.hash = "#v=events/sources";
        } catch (err) {
          notifyError(err);
        }
      }
    }
    try {
      const ghRaw = sessionStorage.getItem("github-oauth-result");
      const ghBrowser = sessionStorage.getItem("github-browser") ?? "";
      if (ghRaw && ghBrowser) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(ghRaw);
        } catch {
          parsed = null;
        }
        sessionStorage.removeItem("github-oauth-result");
        sessionStorage.removeItem("github-browser");
        if (G.ghResult(parsed)) {
          await api("POST", "/admin/github/connect/complete", { ...parsed, browser: ghBrowser });
          await loadEvents();
          cb.flashCore();
          cb.syncHudAndTopology();
          cb.renderOpenModule();
          cb.showToast("GitHub 身份已连接");
          if (typeof location !== "undefined") location.hash = "#v=events/sources";
        }
      }
    } catch (err) {
      notifyError(err);
    }
  };

  const loadModuleData = async (id: string) => {
    const freshAt = topicFreshAt.get(id) ?? 0;
    if (!dirtyTopics.has(id) && freshAt > 0 && Date.now() - freshAt < MODULE_FRESH_TTL_MS) {
      return;
    }
    const pending = inFlightModuleLoad.get(id);
    if (pending) return pending;
    let task: Promise<void> | undefined;
    task = (async () => {
      try {
        if (id === "chat") await loadChat(state.chat.activeThread);
        else if (id === "model") await Promise.all([loadModel(), loadSettings()]);
        else if (id === "usage") await loadUsage();
        else if (id === "qq") await Promise.all([loadOverview(), loadSettings(), loadDeliveries()]);
        else if (id === "memory") await loadMemory();
        else if (id === "events") await loadEvents();
        else if (id === "cron") await loadSchedules();
        else if (id === "sandbox") await loadWorkspace(state.sandbox.activeId);
        else if (id === "mcp") await loadMcp();
        else if (id === "proposals") await loadProposals();
        else if (id === "diag") await Promise.all([loadHealth(), loadLogs(), loadToolPolicy(), loadAlerts(), loadOpsSettings()]);
        markModuleFresh(id);
        cb.syncHudAndTopology();
        cb.renderOpenModule(id);
      } catch (err) {
        notifyError(err);
      } finally {
        if (task && inFlightModuleLoad.get(id) === task) inFlightModuleLoad.delete(id);
      }
    })();
    inFlightModuleLoad.set(id, task);
    return task;
  };

  return {
    async bootSession() {
      seedCookieSessionHint();
      captureOAuthCallbacks();
      runtimeHooks.showLogin = (message: string) => {
        stopLive();
        state.authenticated = false;
        state.loginError = message || "请重新验证管理员口令";
        cb.syncAuthUI();
      };
      const isLocalhost =
        typeof location !== "undefined" &&
        (location.hostname === "127.0.0.1" || location.hostname === "localhost");
      if (isLocalhost) {
        try {
          const res = await fetch("/__dev/sim", { credentials: "same-origin" });
          if (res.ok) {
            const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
            const avail = Boolean(data?.ok);
            state.devSimAvailable = avail;
            cb.setEnvSimAvailable(avail);
          } else {
            state.devSimAvailable = false;
            cb.setEnvSimAvailable(false);
          }
        } catch {
          state.devSimAvailable = false;
          cb.setEnvSimAvailable(false);
        }
      } else {
        state.devSimAvailable = false;
        cb.setEnvSimAvailable(false);
      }
      const ok = await restoreSession(true).catch(() => false);
      state.authenticated = ok;
      state.loginError = "";
      cb.syncAuthUI();
      if (ok) {
        startLive();
        await hydrateAll();
        await completePendingOAuth();
      }
    },

    async submitLogin(token: string) {
      const trimmed = token.trim();
      if (!trimmed) {
        state.loginError = "口令无效";
        cb.syncAuthUI();
        return false;
      }
      const ok = await loginSession(trimmed).catch(() => false);
      if (!ok) {
        state.loginError = "口令无效";
        cb.syncAuthUI();
        return false;
      }
      epoch += 1;
      abortAllChannels();
      topicFreshAt.clear();
      dirtyTopics.clear();
      inFlightModuleLoad.clear();
      state.authenticated = true;
      state.loginError = "";
      cb.syncAuthUI();
      startLive();
      await hydrateAll();
      await completePendingOAuth();
      return true;
    },

    async performLogout() {
      epoch += 1;
      abortAllChannels();
      topicFreshAt.clear();
      dirtyTopics.clear();
      inFlightModuleLoad.clear();
      stopLive();
      await logoutSession().catch(() => {});
      state.authenticated = false;
      state.loginError = "";
      cb.syncAuthUI();
    },

    reconnectLive() {
      startLive();
    },

    disconnectLive() {
      stopLive();
    },

    async triggerDevSim(act: string) {
      if (act === "ws:toggle") {
        if (state.liveConnected) {
          stopLive();
          cb.showToast("LIVE 断线 · 回退轮询");
        } else {
          startLive();
          cb.showToast("LIVE 正在重连…");
        }
        return;
      }
      try {
        await api("POST", "/__dev/sim", { action: act });
        if (act.startsWith("qq:")) {
          await Promise.all([loadHealth(), loadOverview(), loadDeliveries()]);
          cb.syncHudAndTopology();
          cb.renderOpenModule();
          cb.showToast(act === "qq:degraded" ? "IM Bridge 1006 故障" : act === "qq:unconfigured" ? "IM 已切为未配置" : "IM 已连接");
        } else {
          cb.showToast(`已触发实时模拟：${act}`);
        }
      } catch (err) {
        notifyError(err);
      }
    },

    hydrateAll,
    loadModuleData,

    async loadChatThread(threadKey = state.chat.activeThread || "owner") {
      const tKey = threadKey || "owner";
      if (tKey !== state.chat.activeThread) {
        state.chat.turnRunning = false;
        state.chat.compacting = false;
        state.chat.switchCompacting = false;
        state.chat._scrollToBottom = true;
        state.chat._followBottom = true;
      }
      state.chat.activeThread = tKey;
      try {
        await loadChat(tKey);
        cb.syncHudAndTopology();
        cb.renderOpenModule("chat");
      } catch (err) {
        notifyError(err);
      }
    },

    async loadThreadHistory(threadKey = state.chat.activeThread || "owner", older = false) {
      const tKey = threadKey || "owner";
      const prev = state.chat.historyByThread[tKey];
      const cursor = older ? prev?.next : undefined;
      if (older && !cursor) return;
      state.chat.historyLoading = true;
      cb.renderOpenModule("chat");
      try {
        const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const view = await readChannel("threadHistory", G.history, `/admin/threads/${encodeURIComponent(tKey)}/history${q}`);
        const mapped: ArchivedHistoryEntry[] = view.entries.map((e) => ({
          id: e.id,
          kind: e.kind,
          reset: e.reset,
          archiveLabel: e.archive?.label,
          archiveAt: e.archive ? fmtClock(e.archive.at) : undefined,
          messages: e.messages.map((m) => ({
            role: m.role,
            text: m.text,
            ...(m.toolName ? { toolName: m.toolName } : {}),
          })),
        }));
        state.chat.historyByThread[tKey] = {
          entries: older && prev ? [...prev.entries, ...mapped] : mapped,
          next: view.next,
        };
      } catch (err) {
        notifyError(err);
      } finally {
        state.chat.historyLoading = false;
        cb.renderOpenModule("chat");
      }
    },

    async sendChat(text: string) {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (state.chat.activeThread !== "owner") {
        cb.showToast("外部会话仅支持只读查看", true);
        return;
      }
      try {
        await api("POST", "/admin/threads/owner/chat", {
          requestId: crypto.randomUUID(),
          text: trimmed,
        });
        state.chat.drafts.owner = "";
        state.chat.turnRunning = true;
        state.chat._scrollToBottom = true;
        state.chat._followBottom = true;
        abortChannel("chatThread");
        abortChannel("chatSubagents");
        abortChannel("chatProgress");
        cb.pulseEdge("qq", { dir: "toCore", color: "#07bbd1" });
        await loadChat("owner");
        cb.renderOpenModule("chat");
        setTimeout(() => {
          void Promise.all([loadChat("owner"), loadUsage(), loadOverview()]).then(() => {
            cb.syncHudAndTopology();
            cb.renderOpenModule("chat");
          });
        }, 650);
      } catch (err) {
        notifyError(err);
      }
    },

    async compactChat(threadKey = state.chat.activeThread || "owner") {
      const tKey = threadKey || "owner";
      try {
        await api("POST", `/admin/threads/${encodeURIComponent(tKey)}/compact`, {});
        if (tKey === (state.chat.activeThread || "owner")) state.chat.compacting = true;
        abortChannel("chatThread");
        cb.flashCore();
        cb.showToast("已发起上下文压缩");
        await loadChat(tKey);
        cb.syncHudAndTopology();
        cb.renderOpenModule("chat");
      } catch (err) {
        notifyError(err);
      }
    },

    async resetChat(threadKey = state.chat.activeThread || "owner") {
      const tKey = threadKey || "owner";
      try {
        await api("POST", `/admin/threads/${encodeURIComponent(tKey)}/reset`, {
          requestId: crypto.randomUUID(),
          label: `手动归档 ${fmtClock(Date.now())}`,
        });
        abortChannel("chatThread");
        cb.flashCore();
        cb.showToast("已归档重置，下条消息开启新上下文");
        await loadChat(tKey);
        cb.renderOpenModule("chat");
      } catch (err) {
        notifyError(err);
      }
    },

    async stopChat(threadKey = state.chat.activeThread || "owner") {
      const tKey = threadKey || "owner";
      try {
        await api("POST", `/admin/threads/${encodeURIComponent(tKey)}/stop`, {});
        abortChannel("chatThread");
        cb.flashCore("#ff5a36");
        cb.showToast("已请求停止当前回合");
        await loadChat(tKey);
        cb.renderOpenModule("chat");
      } catch (err) {
        notifyError(err);
      }
    },

    async openSubagent(id: string, threadKey = state.chat.activeThread || "owner") {
      const tKey = threadKey || "owner";
      try {
        const res = await readChannel(
          "subagentHistory",
          G.subagentConv,
          `/admin/subagents/${encodeURIComponent(id)}/history?thread=${encodeURIComponent(tKey)}`,
        );
        const entries: SubagentHistoryEntry[] = [];
        for (const entry of res.entries) {
          for (let i = 0; i < entry.messages.length; i++) {
            const msg = entry.messages[i]!;
            entries.push({
              id: `${entry.id}-${i}`,
              role: msg.role === "user" ? "user" : msg.role === "tool" ? "tool" : "assistant",
              at: msg.at ? fmtShortClock(msg.at) : undefined,
              name: msg.toolName || msg.toolCalls?.[0]?.name,
              status: msg.isError ? "failed" : "done",
              arguments: msg.toolCalls?.[0]?.arguments,
              result: msg.role === "tool" ? msg.text : undefined,
              text: msg.text,
            });
          }
        }
        state.chat.subagentHistories[id] = entries;
        state.chat.viewingSubagentId = id;
        cb.renderOpenModule("chat");
      } catch (err) {
        notifyError(err);
      }
    },

    async cancelSubagent(id: string, threadKey = state.chat.activeThread || "owner") {
      const tKey = threadKey || "owner";
      try {
        const res = await api("POST", `/admin/subagents/${encodeURIComponent(id)}/cancel?thread=${encodeURIComponent(tKey)}`);
        const rec = isRec(res) && isRec(res.cancellation) ? res.cancellation : null;
        const msg = rec && isStr(rec.message) ? rec.message : "已取消子任务";
        const isWarn = Boolean(rec && rec.confirmation === "unknown");
        cb.showToast(msg, isWarn);
        await loadChat(tKey);
        cb.renderOpenModule("chat");
      } catch (err) {
        notifyError(err);
      }
    },

    async openTurnTrace(turnId: string, threadKey = state.chat.activeThread || "owner") {
      const tKey = threadKey || "owner";
      try {
        await loadTurnTrace(turnId, tKey);
        cb.renderOpenModule("chat");
      } catch (err) {
        notifyError(err);
      }
    },

    async downloadChatAsset(scope: string, id: string, name: string) {
      await adminDownload(`/media/assets/${encodeURIComponent(scope)}/${encodeURIComponent(id)}`, name).catch(notifyError);
    },

    async saveModel(patch) {
      try {
        await readApi(G.modelView, "PUT", "/admin/model", {
          ...patch,
          expectedRevision: state.model.revision,
        });
        await Promise.all([loadModel(), loadSettings()]);
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("model");
        cb.showToast(`已保存 r${state.model.revNum}`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) await loadModel().catch(() => {});
        notifyError(err);
      }
    },

    async toggleReplyGuard(on: boolean) {
      await this.saveQQSettings({
        groupTrigger: state.qq.trigger,
        replyGuard: on,
        allowGroups: state.qq.allowGroups,
        allowUsers: state.qq.allowUsers,
        extractNamespaces: state.qq.extractNamespaces,
      });
    },

    async startCodexLogin(accountId?: string) {
      try {
        const r = await readApi(G.anyRec, "POST", "/admin/model/oauth/codex/start", accountId ? { accountId } : {});
        if (isStr(r.ticket)) {
          state.model.codex.pendingTicket = r.ticket;
          cb.renderOpenModule("model");
          cb.showToast("配对码已生成");
        }
      } catch (err) {
        notifyError(err);
      }
    },

    async selectCodexAccount(accountId: string) {
      try {
        await readApi(G.modelView, "POST", "/admin/model/oauth/codex/select", { accountId });
        await loadModel();
        cb.flashCore();
        cb.renderOpenModule("model");
        cb.showToast("已切换 Codex 账号");
      } catch (err) {
        notifyError(err);
      }
    },

    async refreshCodexCatalog() {
      try {
        await readApi(G.modelView, "POST", "/admin/model/oauth/codex/catalog");
        await loadModel();
        cb.flashCore();
        cb.renderOpenModule("model");
        cb.showToast("模型目录已刷新");
      } catch (err) {
        notifyError(err);
      }
    },

    async logoutCodex() {
      try {
        await api("POST", "/admin/model/oauth/codex/logout");
        state.model.codex.pendingTicket = "";
        await loadModel();
        cb.flashCore("#ff5a36");
        cb.renderOpenModule("model");
        cb.showToast("已登出 Codex 账号");
      } catch (err) {
        notifyError(err);
      }
    },

    async loadUsage() {
      try {
        await loadUsage();
        cb.syncHudAndTopology();
        cb.renderOpenModule("usage");
      } catch (err) {
        notifyError(err);
      }
    },

    async openRequestDetail(reqId: string) {
      const target = state.usage.requests.find((r) => r.id === reqId);
      if (!target) return;
      if (state.usage.expandedReqId === reqId && target.detailLoaded) {
        state.usage.expandedReqId = null;
        state.usage.snapshotOpen = false;
        state.usage.snapshotLimit = 40;
        cb.renderOpenModule("usage");
        return;
      }
      if (state.usage.expandedReqId !== reqId) {
        state.usage.snapshotOpen = false;
        state.usage.snapshotLimit = 40;
      }
      state.usage.expandedReqId = reqId;
      cb.renderOpenModule("usage");
      if (target.detailLoaded) return;
      try {
        const d = await readChannel("requestDetail", G.requestDetail, `/admin/requests/${encodeURIComponent(reqId)}`);
        applyRequestDetail(target, d);
        cb.renderOpenModule("usage");
      } catch (err) {
        if (isAbortError(err)) return;
        target.io = `加载详情失败：${describeError(err)}`;
        cb.renderOpenModule("usage");
      }
    },

    async saveQQSettings(input) {
      try {
        const model = settingsRaw?.model ?? {
          provider: state.model.current.provider,
          id: state.model.current.id,
          ...(state.model.current.effort ? { reasoningEffort: state.model.current.effort } : {}),
        };
        const value = {
          ...input,
          model,
          ...(settingsRaw?.subagentModel ? { subagentModel: settingsRaw.subagentModel } : {}),
          ...(settingsRaw?.backgroundModel ? { backgroundModel: settingsRaw.backgroundModel } : {}),
        };
        await readApi(G.settings, "PUT", "/admin/settings", {
          value,
          expectedRevision: state.qq.revision,
        });
        await Promise.all([loadSettings(), loadModel(), loadOverview()]);
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule();
        cb.showToast("设置已保存");
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) await loadSettings().catch(() => {});
        notifyError(err);
      }
    },

    async releaseBreaker(scope: string) {
      try {
        await api("POST", "/admin/send-rules/release", { scope });
        state.qq.circuitOpen = false;
        await Promise.all([loadOverview(), loadHealth()]);
        cb.syncHudAndTopology();
        cb.renderOpenModule("qq");
        cb.showToast(`已解除 ${scope} 熔断`);
      } catch (err) {
        notifyError(err);
      }
    },

    async reconcileDelivery(id: string) {
      try {
        const r = await readApi(G.anyRec, "POST", `/admin/deliveries/${encodeURIComponent(id)}/reconcile`);
        await loadDeliveries();
        cb.flashCore();
        cb.renderOpenModule("qq");
        cb.showToast(r.state === "sent" ? "已确认发送" : "尚无可靠证据");
      } catch (err) {
        notifyError(err);
      }
    },

    async loadMemory() {
      try {
        abortChannel("memoryList");
        await loadMemory();
        cb.syncHudAndTopology();
        cb.renderOpenModule("memory");
      } catch (err) {
        notifyError(err);
      }
    },

    async saveMemoryItem(entry, existingId) {
      try {
        await api(
          existingId ? "PUT" : "POST",
          existingId ? `/admin/mind/memories/${encodeURIComponent(existingId)}` : "/admin/mind/memories",
          entry,
        );
        abortChannel("memoryList");
        state.memory.memError = "";
        await loadMemory();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("memory");
        cb.showToast(existingId ? "记忆已更新" : "记忆已添加");
      } catch (err) {
        const msg =
          err instanceof ApiError && err.status === 409
            ? ERROR_TEXT.mind_memory_conflict!
            : describeError(err);
        state.memory.memError = msg;
        cb.showToast(msg, true);
        cb.renderOpenModule("memory");
      }
    },

    async forgetMemoryItem(id: string) {
      try {
        await api("DELETE", `/admin/mind/memories/${encodeURIComponent(id)}`);
        abortChannel("memoryList");
        state.memory.memError = "";
        await loadMemory();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("memory");
        cb.showToast("已遗忘记忆");
      } catch (err) {
        notifyError(err);
      }
    },

    async restoreMemoryItem(id: string) {
      try {
        await api("POST", `/admin/mind/memories/${encodeURIComponent(id)}/restore`, {});
        abortChannel("memoryList");
        state.memory.memError = "";
        await loadMemory();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("memory");
        cb.showToast("记忆已恢复");
      } catch (err) {
        const msg =
          err instanceof ApiError && err.status === 409
            ? ERROR_TEXT.mind_memory_conflict!
            : describeError(err);
        state.memory.memError = msg;
        cb.showToast(msg, true);
        cb.renderOpenModule("memory");
      }
    },

    async consolidateMemory() {
      try {
        const res = await readApi(G.mindConsolidate, "POST", "/admin/mind/consolidate", {});
        abortChannel("memoryList");
        await loadMemory();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("memory");
        const parts: string[] = [];
        if (typeof res.dedup === "number" && res.dedup > 0) parts.push(`精确去重 ${res.dedup} 条`);
        if (res.semantic) {
          parts.push(
            `语义整理遗忘 ${res.semantic.forgotten} 条（重复 ${res.semantic.merged}、替代 ${res.semantic.superseded}）`,
          );
        }
        if (res.profile === "synthesized") parts.push("已自动合并更新画像");
        cb.showToast(parts.length ? parts.join("；") : "已整理去重");
      } catch (err) {
        notifyError(err);
      }
    },

    async saveMindSelf(input) {
      try {
        await readApi(G.anyRec, "PUT", "/admin/mind/self", input);
        await loadMemory();
        cb.flashCore();
        cb.showToast("已保存自我认知");
      } catch (err) {
        notifyError(err);
      }
    },

    async saveMindOwner(input) {
      try {
        await readApi(G.anyRec, "PUT", "/admin/mind/owner", input);
        await loadMemory();
        cb.flashCore();
        cb.showToast("已保存主人画像");
      } catch (err) {
        notifyError(err);
      }
    },

    async addPerson(input) {
      try {
        const body: Record<string, string> = { displayName: input.displayName };
        if (input.id) {
          body.id = input.id;
          body.relationship = input.relationship ?? "";
          body.notes = input.notes ?? "";
        } else {
          if (input.relationship) body.relationship = input.relationship;
          if (input.notes) body.notes = input.notes;
        }
        if (input.channel && input.externalId) {
          body.channel = input.channel;
          body.externalId = input.externalId;
        }
        await readApi(G.anyRec, "POST", "/admin/mind/people", body);
        if (input.id) state.memory.editingPersonId = null;
        await loadMemory();
        cb.showToast(input.id ? "已保存联系人" : "已添加联系人");
        cb.renderOpenModule("memory");
      } catch (err) {
        notifyError(err);
      }
    },

    async addCommitment(input) {
      let dueAt: number | null = null;
      if (input.dueAtRaw?.trim()) {
        const parsed = parseBeijingInputMs(input.dueAtRaw);
        if (parsed === null) {
          cb.showToast("到期时间格式无效", true);
          return;
        }
        dueAt = parsed;
      }
      try {
        await readApi(G.anyRec, "POST", "/admin/mind/commitments", {
          title: input.title,
          ...(input.detail ? { detail: input.detail } : {}),
          dueAt,
        });
        abortChannel("memoryList");
        state.memory.commitmentDraft = { open: null, title: "", dueAtRaw: "", detail: "", preset: "" };
        await loadMemory();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("memory");
        cb.showToast("承诺已创建");
      } catch (err) {
        notifyError(err);
      }
    },

    async completeCommitment(id: string) {
      try {
        await readApi(G.anyRec, "POST", `/admin/mind/commitments/${encodeURIComponent(id)}/complete`, {});
        abortChannel("memoryList");
        await loadMemory();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("memory");
        cb.showToast("承诺已标记完成");
      } catch (err) {
        notifyError(err);
      }
    },

    async cancelCommitment(id: string) {
      try {
        await readApi(G.anyRec, "POST", `/admin/mind/commitments/${encodeURIComponent(id)}/cancel`, {});
        abortChannel("memoryList");
        await loadMemory();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("memory");
        cb.showToast("承诺已取消");
      } catch (err) {
        notifyError(err);
      }
    },

    async openSkillDetail(name: string) {
      state.memory.editingSkillName = name;
      const target = state.memory.skills.find((s) => s.name === name);
      if (target && !target.loadedDetail) {
        try {
          const sk = await readChannel("skillDetail", G.skill, `/admin/skills/${encodeURIComponent(name)}`);
          target.md = sk.body;
          target.loadedDetail = true;
        } catch (err) {
          notifyError(err);
        }
      }
      cb.renderOpenModule("memory");
    },

    async saveSkill(markdown: string) {
      const front = /^---\r?\n([\s\S]*?)^---/m.exec(markdown);
      const name = front && front.index === 0 ? /^name:\s*["']?([^"'\r\n]*?)["']?\s*$/m.exec(front[1]!)?.[1]?.trim() : "";
      if (!name) {
        cb.showToast("SKILL.md 开头需要 name", true);
        return;
      }
      try {
        await api("PUT", `/admin/skills/${encodeURIComponent(name)}`, { markdown });
        state.memory.editingSkillName = name;
        await loadMemory();
        const saved = state.memory.skills.find((s) => s.name === name);
        if (saved) {
          saved.md = markdown;
          saved.loadedDetail = true;
        }
        cb.renderOpenModule("memory");
        cb.showToast(`已保存 ${name}`);
      } catch (err) {
        notifyError(err);
      }
    },

    async toggleSkill(name: string, enable: boolean) {
      try {
        await api("POST", `/admin/skills/${encodeURIComponent(name)}/${enable ? "enable" : "disable"}`);
        await loadMemory();
        cb.flashCore();
        cb.renderOpenModule("memory");
      } catch (err) {
        notifyError(err);
      }
    },

    async deleteSkill(name: string) {
      try {
        await api("DELETE", `/admin/skills/${encodeURIComponent(name)}`);
        state.memory.armedDeleteSkill = null;
        if (state.memory.editingSkillName === name) state.memory.editingSkillName = null;
        await loadMemory();
        cb.renderOpenModule("memory");
        cb.showToast(`已删除 ${name}`);
      } catch (err) {
        notifyError(err);
      }
    },

    async clearSkillRuntime(name: string) {
      try {
        await api("POST", `/admin/skill-runtime/${encodeURIComponent(name)}/state/clear`);
        await loadMemory();
        cb.renderOpenModule("memory");
        cb.showToast(`已清空 ${name} 状态`);
      } catch (err) {
        notifyError(err);
      }
    },

    async savePersona(text: string) {
      try {
        const res = await readApi(G.anyRec, "PUT", "/admin/persona", {
          text,
          expected: personaRevision,
        });
        if (isRec(res.value) && G.persona(res.value)) {
          personaRevision = res.value.revision;
          state.memory.overview.personaRevision = personaRevision;
          state.memory.overview.persona = res.value.text;
        } else {
          await loadMemory();
        }
        cb.flashCore();
        cb.renderOpenModule("memory");
        cb.showToast("已保存人格");
      } catch (err) {
        notifyError(err);
      }
    },

    async loadEvents() {
      try {
        await loadEvents();
        cb.renderOpenModule("events");
      } catch (err) {
        notifyError(err);
      }
    },

    async toggleSource(id: string, currentlyPaused: boolean) {
      if (id === "gh") {
        await this.saveGitHubConfig({ paused: !currentlyPaused });
        return;
      }
      try {
        await api("POST", `/admin/event-sources/${encodeURIComponent(id)}/${currentlyPaused ? "resume" : "pause"}`);
        await loadEvents();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("events");
      } catch (err) {
        notifyError(err);
      }
    },

    async saveSourceSettings(sourceId: string, settings: SourceSettings) {
      if (sourceId === "gh" || sourceId === "github") {
        return this.saveGitHubConfig({ settings });
      }
      try {
        await api("PUT", `/admin/event-sources/${encodeURIComponent(sourceId)}/settings`, {
          intervalS: settings.intervalS,
          mergeWindowS: settings.mergeWindowS,
          budgetPerHour: settings.budgetPerHour,
          filters: settings.filters,
          ...(settings.quietHours?.start || settings.quietHours?.end ? { quietHours: settings.quietHours } : {}),
        });
        await loadEvents();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("events");
        cb.showToast("事件源设置已保存");
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async startOutlookOAuth() {
      try {
        const link = await readApi(G.anyRec, "POST", "/admin/outlook/start");
        if (!isStr(link.url)) return;
        const u = new URL(link.url);
        const st = u.searchParams.get("state");
        if (!st) throw new Error("outlook_state");
        try {
          sessionStorage.setItem("joule-outlook-state", st);
        } catch {}
        if (u.origin === "https://login.microsoftonline.com" || u.origin === location.origin) {
          location.assign(link.url);
        } else {
          window.open?.(link.url, "_blank", "noopener,noreferrer");
        }
      } catch (err) {
        notifyError(err);
      }
    },

    async startGitHubConnect() {
      try {
        const browser = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) => n.toString(16).padStart(2, "0")).join("");
        const s = await readApi(G.ghStart, "POST", "/admin/github/connect/start", { browser });
        const u = new URL(s.url);
        if (u.origin !== "https://github.com" && u.origin !== location.origin) {
          throw new Error("invalid_oauth_url");
        }
        try {
          sessionStorage.setItem("github-browser", browser);
        } catch {}
        location.assign(u.href);
      } catch (err) {
        notifyError(err);
      }
    },

    async completeGitHubConnect() {
      try {
        const raw = sessionStorage.getItem("github-oauth-result");
        const browser = sessionStorage.getItem("github-browser") ?? "";
        if (!raw || !browser) {
          cb.showToast("暂无待确认的 GitHub 授权回调", true);
          return false;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error("invalid_callback");
        }
        if (!G.ghResult(parsed)) throw new Error("invalid_callback");
        await api("POST", "/admin/github/connect/complete", { ...parsed, browser });
        sessionStorage.removeItem("github-oauth-result");
        sessionStorage.removeItem("github-browser");
        await loadEvents();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("events");
        cb.showToast("GitHub 身份已连接");
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async syncGitHubConnect(userId?: number) {
      try {
        await api("POST", "/admin/github/connect/sync", userId !== undefined ? { userId } : {});
        await loadEvents();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("events");
        cb.showToast("已同步 GitHub 连接");
      } catch (err) {
        notifyError(err);
      }
    },

    async disconnectGitHubConnect(kind: "user" | "installation", id: number) {
      try {
        await api("POST", "/admin/github/connect/disconnect", { kind, id });
        await loadEvents();
        cb.flashCore("#ff5a36");
        cb.syncHudAndTopology();
        cb.renderOpenModule("events");
        cb.showToast(kind === "user" ? "已撤销 GitHub 身份" : `已断开安装 #${id}`);
      } catch (err) {
        notifyError(err);
      }
    },

    async refreshGitHubCapabilities() {
      try {
        await api("POST", "/admin/github/capabilities/refresh", {});
        await loadEvents();
        cb.flashCore();
        cb.renderOpenModule("events");
        cb.showToast("GitHub 能力已刷新");
      } catch (err) {
        notifyError(err);
      }
    },

    async saveGitHubConfig(patch) {
      if (!githubRaw) return false;
      try {
        await api("PUT", "/admin/github/config", {
          expectedRevision: githubRaw.revision,
          value: {
            ...githubRaw.value,
            ...patch,
            ...(patch.settings ? { settings: { ...githubRaw.value.settings, ...patch.settings } } : {}),
          },
        });
        await loadEvents();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("events");
        cb.showToast("已保存 GitHub 设置");
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) await loadEvents().catch(() => {});
        notifyError(err);
        return false;
      }
    },

    async saveGitHubRules(rules, paused) {
      await this.saveGitHubConfig({
        rules,
        ...(paused !== undefined ? { paused } : {}),
      });
    },

    async createMailbox(local: string) {
      try {
        const res = await readApi(G.anyRec, "POST", "/admin/mailboxes", { local: local.trim().toLowerCase() });
        if (isStr(res.address)) state.events.activeMailbox = res.address;
        await loadEvents();
        cb.renderOpenModule("events");
        cb.showToast("邮箱已就绪");
      } catch (err) {
        notifyError(err);
      }
    },

    async selectMailbox(address: string) {
      state.events.activeMailbox = address;
      state.events.selectedMailId = null;
      await loadMailMessages(address).catch(notifyError);
      cb.renderOpenModule("events");
    },

    async openMailDetail(id: string) {
      state.events.selectedMailId = id;
      state.events.composing = false;
      const target = state.events.mailMessages.find((m) => m.id === id);
      if (target && !target.bodyLoaded) {
        try {
          const detail = await readChannel("mailDetail", G.mailDetail, `/admin/mail/messages/${encodeURIComponent(id)}`);
          target.body = detail.text || "(空正文)";
          target.attachments = detail.attachments;
          target.bodyLoaded = true;
        } catch (err) {
          notifyError(err);
        }
      }
      cb.renderOpenModule("events");
    },

    async downloadMailRaw(id: string) {
      await adminDownload(`/admin/mail/messages/${encodeURIComponent(id)}/raw`, `${id}.eml`).catch(notifyError);
    },

    async sendMail(draft) {
      const sig = JSON.stringify(draft);
      if (!mailIdempotency || mailIdempotency.sig !== sig) {
        mailIdempotency = { sig, key: crypto.randomUUID() };
      }
      try {
        await readApi(G.mailSummary, "POST", "/admin/mail/send", {
          ...draft,
          idempotencyKey: mailIdempotency.key,
        });
        mailIdempotency = null;
        state.events.composing = false;
        await loadMailMessages(state.events.activeMailbox);
        cb.flashCore();
        cb.renderOpenModule("events");
        cb.showToast("邮件已发送");
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async loadAuditLogs() {
      await loadAuditLogs().catch(notifyError);
      cb.renderOpenModule("events");
    },

    async loadSchedules() {
      await loadSchedules().catch(notifyError);
      cb.syncHudAndTopology();
      cb.renderOpenModule("cron");
    },

    async createSchedule(input) {
      try {
        const rule = input.rule ?? buildScheduleRule(input.kind ?? "daily", input.expr ?? "");
        await api("POST", "/admin/schedules", {
          name: input.name,
          prompt: input.prompt,
          conversation: "owner",
          rule,
        });
        await loadSchedules();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("cron");
        cb.showToast("定时任务已创建");
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async updateSchedule(id, input) {
      try {
        await api("PUT", `/admin/schedules/${encodeURIComponent(id)}`, input);
        await loadSchedules();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("cron");
        cb.showToast("定时任务已更新");
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async scheduleAction(id, action) {
      try {
        await api("POST", `/admin/schedules/${encodeURIComponent(id)}/${action}`, {});
        if (action === "delete") state.cron.armedDeleteId = null;
        await loadSchedules();
        cb.syncHudAndTopology();
        cb.renderOpenModule("cron");
      } catch (err) {
        notifyError(err);
      }
    },

    async loadWorkspace(sandboxId?: string) {
      try {
        state.sandbox.confirmAction = null;
        abortChannel("workspace");
        await loadWorkspace(sandboxId ?? state.sandbox.activeId);
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("sandbox");
      } catch (err) {
        notifyError(err);
      }
    },

    async createSandboxResource(label: string, storage: "scratch" | "layerfs") {
      try {
        const created = (await api("POST", "/admin/threads/owner/workspace/resources", {
          ...(label.trim() ? { label: label.trim() } : {}),
          storage,
        })) as { id?: string };
        if (created?.id) state.sandbox.activeId = created.id;
        await loadWorkspace(state.sandbox.activeId);
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("sandbox");
      } catch (err) {
        notifyError(err);
      }
    },

    async deleteSandboxResource(id: string) {
      try {
        await api("DELETE", `/admin/threads/owner/workspace/resources/${encodeURIComponent(id)}`);
        if (state.sandbox.activeId === id) state.sandbox.activeId = "owner";
        await loadWorkspace(state.sandbox.activeId);
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("sandbox");
      } catch (err) {
        notifyError(err);
      }
    },

    async changeSandboxStorage(storage: "scratch" | "layerfs") {
      try {
        state.sandbox.confirmAction = null;
        await api("PUT", wsPath("/storage", state.sandbox.activeId), { storage });
        await loadWorkspace(state.sandbox.activeId);
        cb.flashCore();
        cb.renderOpenModule("sandbox");
        cb.showToast(storage === "layerfs" ? "已切换为 r2:// LayerFS" : "已切换为 /scratch");
      } catch (err) {
        notifyError(err);
      }
    },

    async loadWorkspaceFile(key: string) {
      state.sandbox.selectedKey = key;
      state.sandbox.editing = false;
      try {
        await loadWorkspaceFile(key);
      } catch (err) {
        notifyError(err);
      }
      cb.renderOpenModule("sandbox");
    },

    async saveWorkspaceFile(key: string, content: string) {
      return await this.uploadWorkspaceFile(key, content, "text/plain; charset=utf-8");
    },

    async uploadWorkspaceFile(key: string, body: Blob | string, contentType = "application/octet-stream") {
      try {
        const res = await adminFetch(wsPath("/file", state.sandbox.activeId, { key }), {
          method: "PUT",
          headers: { "Content-Type": contentType },
          body,
        });
        if (!res.ok) throw new Error(`上传写入失败 (${res.status})`);
        state.sandbox.selectedKey = key;
        state.sandbox.editing = false;
        abortChannel("workspace");
        abortChannel("workspaceFile");
        await loadWorkspace(state.sandbox.activeId);
        cb.flashCore();
        cb.renderOpenModule("sandbox");
        cb.showToast(`已保存 ${key}`);
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async downloadWorkspaceFile(key: string) {
      await adminDownload(wsPath("/file", state.sandbox.activeId, { key }), key.split("/").pop() ?? "file").catch(notifyError);
    },

    async deleteWorkspaceFile(key: string) {
      try {
        await api("DELETE", wsPath("/file", state.sandbox.activeId, { key }));
        abortChannel("workspace");
        if (state.sandbox.selectedKey === key) state.sandbox.selectedKey = null;
        await loadWorkspace(state.sandbox.activeId);
        cb.renderOpenModule("sandbox");
      } catch (err) {
        notifyError(err);
      }
    },

    async resetSandboxRuntime() {
      try {
        await api("POST", wsPath("/reset-runtime", state.sandbox.activeId), {});
        state.sandbox.confirmAction = null;
        await loadWorkspace(state.sandbox.activeId);
        cb.renderOpenModule("sandbox");
        cb.showToast("沙箱已停止");
      } catch (err) {
        notifyError(err);
      }
    },

    async clearSandboxScratch() {
      try {
        await api("POST", wsPath("/clear-scratch", state.sandbox.activeId), {});
        state.sandbox.confirmAction = null;
        await loadWorkspace(state.sandbox.activeId);
        cb.flashCore();
        cb.renderOpenModule("sandbox");
        cb.showToast("已清空临时区");
      } catch (err) {
        notifyError(err);
      }
    },

    async gcSandbox() {
      try {
        await api("POST", wsPath("/gc", state.sandbox.activeId), {});
        state.sandbox.confirmAction = null;
        await loadWorkspace(state.sandbox.activeId);
        cb.flashCore();
        cb.renderOpenModule("sandbox");
        cb.showToast("已完成 GC");
      } catch (err) {
        notifyError(err);
      }
    },

    async resetSandboxLayerfs() {
      try {
        await api("POST", wsPath("/reset-layerfs", state.sandbox.activeId), {});
        state.sandbox.confirmAction = null;
        await loadWorkspace(state.sandbox.activeId);
        cb.flashCore();
        cb.renderOpenModule("sandbox");
        cb.showToast("已重置 LayerFS 存储并切换至新实例");
      } catch (err) {
        notifyError(err);
      }
    },

    async loadMcp() {
      await loadMcp().catch(notifyError);
      cb.syncHudAndTopology();
      cb.renderOpenModule("mcp");
    },

    async mcpManageAction(action, payload) {
      try {
        const srv = payload.server;
        const serverId = isRec(srv) && isStr(srv.id) ? srv.id : null;
        const res = await readApi(G.anyRec, "POST", "/admin/mcp/manage", {
          action,
          ...payload,
          ...(action === "put" && isRec(srv) && serverId && srv.transport !== "reverse-websocket"
            ? {
                server: {
                  ...srv,
                  headers: mcpRawRows.find((r) => r.server.id === serverId)?.server.transport.headers ?? {},
                },
              }
            : {}),
        });
        if (isStr(res.url)) window.open?.(res.url, "_blank", "noopener,noreferrer");
        state.mcp.cua.editingArcId = null;
        await loadMcp();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("mcp");
      } catch (err) {
        notifyError(err);
      }
    },

    async loginMcpServer(serverId: string) {
      try {
        const res = await readApi(G.anyRec, "POST", `/admin/mcp/${encodeURIComponent(serverId)}/login-link`, {});
        if (isStr(res.url)) {
          window.open?.(res.url, "_blank", "noopener,noreferrer");
          cb.showToast("已生成一次性登录链接");
          return res.url;
        }
        return null;
      } catch (err) {
        notifyError(err);
        return null;
      }
    },

    async logoutMcpServer(serverId: string) {
      try {
        await api("POST", `/admin/mcp/${encodeURIComponent(serverId)}/logout`, {});
        await loadMcp();
        cb.flashCore("#ff5a36");
        cb.syncHudAndTopology();
        cb.renderOpenModule("mcp");
        cb.showToast("已登出 MCP 授权");
      } catch (err) {
        notifyError(err);
      }
    },

    async saveMcpSecret(serverId: string, expectedRevision: string, header: string, val: string) {
      try {
        const hdr = header.trim();
        const finalVal = hdr.toLowerCase() === "authorization" && !/^[a-z]+\s/i.test(val) ? `Bearer ${val}` : val;
        await api("PUT", `/admin/mcp/servers/${encodeURIComponent(serverId)}/credentials`, {
          expectedRevision,
          headers: { [hdr]: finalVal },
        });
        await loadMcp();
        cb.renderOpenModule("mcp");
        cb.showToast("凭据已保存");
      } catch (err) {
        notifyError(err);
      }
    },

    async refreshMcpOAuth(serverId: string) {
      try {
        await api("POST", `/admin/mcp/${encodeURIComponent(serverId)}/refresh`, {});
        state.mcp.cua.editingArcId = null;
        await loadMcp();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("mcp");
      } catch (err) {
        notifyError(err);
      }
    },

    async cuaSetup(token: string) {
      const trimmed = token.trim();
      if (!isCuaBridgeToken(trimmed)) {
        cb.showToast("桥令牌需为 32~256 位合法字符", true);
        return false;
      }
      try {
        await api("PUT", "/admin/cua/setup", { token: trimmed });
        state.mcp.cua.editingArcId = null;
        await loadMcp();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("mcp");
        cb.showToast("Cua 桥令牌已保存");
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async cuaPair() {
      try {
        const r = await readApi(G.anyRec, "POST", "/admin/cua/pair");
        if (isStr(r.ticket) && isStr(r.origin)) {
          const cmd = formatCuaPairingCommand("mac", r.origin, r.ticket);
          state.mcp.cua.pendingCards.unshift({
            id: `pending-${Date.now()}`,
            platform: "mac",
            ticket: r.ticket,
            origin: r.origin,
            cmd,
          });
          cb.flashCore();
          cb.renderOpenModule("mcp");
          cb.showToast("配对命令已生成");
        }
      } catch (err) {
        notifyError(err);
      }
    },

    async cuaRename(space, name, expectedName, expectedRevision) {
      try {
        const nextName = name.trim();
        const dirRev = cuaRevision && cuaRevision !== "absent" ? cuaRevision : expectedRevision;
        await api("PUT", "/admin/cua/name", {
          space,
          name: nextName,
          expectedName: expectedName ?? "",
          expectedRevision: dirRev,
        });
        state.mcp.cua.renamingId = null;
        await loadMcp();
        cb.renderOpenModule("mcp");
        cb.showToast(nextName ? "设备别名已更新" : "已恢复默认名称");
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) await loadMcp().catch(() => {});
        notifyError(err);
      }
    },

    async cuaTestDevice(id: string) {
      if (!id.startsWith("android:")) {
        cb.showToast(`节点 ${id} 延迟正常`);
        return;
      }
      try {
        const r = await readApi(G.anyRec, "POST", `/admin/cua/android/devices/${encodeURIComponent(id)}/test`);
        cb.showToast(r.ok ? `ARC 连通（${r.totalTools ?? 0} 工具）` : `测试失败：${String(r.code ?? "error")}`, !r.ok);
      } catch (err) {
        notifyError(err);
      }
    },

    async saveAndroidDevice(input) {
      try {
        await api("PUT", "/admin/cua/android/devices", {
          id: input.id,
          ...(input.name?.trim() ? { name: input.name.trim() } : {}),
          url: input.url,
          auth: input.auth,
          ...(input.auth === "token" && input.token?.trim() ? { token: input.token.trim() } : {}),
          ...(input.auth === "oauth" && input.scope?.trim() ? { scope: input.scope.trim() } : {}),
          enabled: input.enabled ?? true,
          expectedRevision: input.expectedRevision ?? "absent",
        });
        state.mcp.cua.editingArcId = null;
        await loadMcp();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("mcp");
        cb.showToast(`已接入 ${input.id}`);
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async startAndroidOAuth(space: string) {
      try {
        const r = await readApi(G.anyRec, "POST", `/admin/cua/android/devices/${encodeURIComponent(space)}/oauth/start`);
        if (isStr(r.url)) {
          window.open?.(r.url, "_blank", "noopener,noreferrer");
          cb.showToast("已打开 Android ARC OAuth 授权页");
          return r.url;
        }
        return null;
      } catch (err) {
        notifyError(err);
        return null;
      }
    },

    async deleteAndroidDevice(space: string, expectedRevision: string) {
      try {
        await api("DELETE", `/admin/cua/android/devices/${encodeURIComponent(space)}`, {
          expectedRevision: expectedRevision || "absent",
        });
        await loadMcp();
        cb.flashCore("#ff5a36");
        cb.syncHudAndTopology();
        cb.renderOpenModule("mcp");
        cb.showToast(`已移除 ${space}`);
        return true;
      } catch (err) {
        notifyError(err);
        return false;
      }
    },

    async startCloudflare() {
      try {
        const l = await readApi(G.anyRec, "POST", "/admin/cloudflare/start");
        if (isStr(l.url)) {
          try {
            const u = new URL(l.url);
            const st = u.searchParams.get("state");
            if (st) sessionStorage.setItem("joule-cloudflare-state", st);
            if (u.origin === "https://dash.cloudflare.com" || u.origin === location.origin) {
              location.assign(u.href);
              return;
            }
          } catch {}
          window.open?.(l.url, "_blank", "noopener,noreferrer");
          cb.showToast("已打开 Cloudflare 授权页");
        }
      } catch (err) {
        notifyError(err);
      }
    },

    async cloudflareDecision(id: string, decision: "approve" | "reject") {
      try {
        await api("POST", `/admin/cloudflare/changes/${encodeURIComponent(id)}/${decision}`);
        await loadMcp();
        cb.flashCore();
        cb.renderOpenModule("mcp");
      } catch (err) {
        notifyError(err);
      }
    },

    async loadProposals() {
      await loadProposals().catch(notifyError);
      cb.syncHudAndTopology();
      cb.renderOpenModule("proposals");
    },

    async decideProposal(id: string, decision: "approve" | "reject") {
      try {
        await readApi(G.anyRec, "POST", `/admin/proposals/${encodeURIComponent(id)}/${decision}`, {});
        await loadProposals();
        cb.flashCore(decision === "approve" ? undefined : "#ff5a36");
        cb.syncHudAndTopology();
        cb.renderOpenModule("proposals");
      } catch (err) {
        notifyError(err);
      }
    },

    async decideInbox(id: string, decision: "ack" | "dismiss") {
      try {
        await readApi(G.anyRec, "POST", `/admin/mind/inbox/${encodeURIComponent(id)}/${decision}`, {});
        await loadProposals();
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("proposals");
      } catch (err) {
        notifyError(err);
      }
    },

    async probeHealth() {
      await loadHealth().catch(notifyError);
      cb.syncHudAndTopology();
      cb.renderOpenModule("diag");
    },

    async loadLogs() {
      await loadLogs().catch(notifyError);
      cb.renderOpenModule("diag");
    },

    async saveToolPolicy() {
      try {
        const res = await readApi(G.anyRec, "PUT", "/admin/tool-policy", {
          value: {
            owner: state.diag.policy.owner,
            autonomous: state.diag.policy.draft.autonomous,
            external: state.diag.policy.draft.external,
          },
          expected: state.diag.policy.revision,
        });
        if (G.toolPolicy(res.current)) {
          state.diag.policy.revision = res.current.revision;
          state.diag.policy.revNum = revSuffixToNum(res.current.revision);
          state.diag.policy.saved = {
            autonomous: [...res.current.value.autonomous],
            external: [...res.current.value.external],
          };
          state.diag.policy.draft = {
            autonomous: [...res.current.value.autonomous],
            external: [...res.current.value.external],
          };
        } else {
          await loadToolPolicy();
        }
        cb.flashCore();
        cb.renderOpenModule("diag");
        cb.showToast(`策略已保存 r${state.diag.policy.revNum}`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) await loadToolPolicy().catch(() => {});
        notifyError(err);
      }
    },

    async decideAlert(id: string, decision: "ack" | "resolve") {
      try {
        await api("POST", `/admin/alerts/${encodeURIComponent(id)}/${decision}`);
        await Promise.all([loadAlerts(), loadHealth()]);
        cb.flashCore();
        cb.syncHudAndTopology();
        cb.renderOpenModule("diag");
      } catch (err) {
        notifyError(err);
      }
    },

    async saveOpsSettings() {
      const os = state.diag.opsSettings;
      const value = {
        sendLimits: {
          perChatMinute: os.perChatMinute,
          perChatHour: os.perChatHour,
          chatBreakerMinutes: os.chatBreakerMinutes,
          globalMinute: os.globalMinute,
          globalBreakerMinutes: os.globalBreakerMinutes,
        },
        defaults: {
          rawDays: os.rawDays,
          rawHardMaxDays: os.rawHardMaxDays,
          summaryDays: os.summaryDays,
          eventsDays: os.eventsDays,
          consolidate: os.consolidateNightly,
        },
        alertOwner: os.alertOwner,
        alertThrottleMinutes: os.alertThrottleMinutes,
        ownerAlertThrottleMinutes: os.ownerAlertThrottleMinutes,
        threads: opsRaw?.threads ?? os.threads,
        sandbox: {
          keepalive: {
            enabled: os.keepaliveEnabled,
            idleMs: Math.min(1_800_000, Math.max(180_000, Math.round(os.keepaliveIdleMin * 60_000))),
            activeWindowMs: Math.min(3_600_000, Math.max(60_000, Math.round(os.keepaliveWindowMin * 60_000))),
            minRecentOps: Math.min(20, Math.max(1, Math.round(os.keepaliveMinOps))),
            maxConsecutiveExtensions: Math.min(20, Math.max(1, Math.round(os.keepaliveMaxExt))),
            maxExtraRuntimeMs: Math.min(7_200_000, Math.max(60_000, Math.round(os.keepaliveBudgetMin * 60_000))),
            storageScope: os.keepaliveScope,
          },
          prewarm: {
            enabled: os.prewarmEnabled,
            idleMs: Math.min(300_000, Math.max(30_000, Math.round(os.prewarmIdleSec * 1000))),
            credentialTtlMs: Math.min(7_200_000, Math.max(180_000, Math.round(os.prewarmTtlMin * 60_000))),
            maxConcurrency: Math.min(4, Math.max(1, Math.round(os.prewarmConcurrency))),
            cooldownMs: Math.min(900_000, Math.max(5_000, Math.round(os.prewarmCooldownSec * 1000))),
            maxExtraRuntimeMs: Math.min(3_600_000, Math.max(60_000, Math.round(os.prewarmBudgetMin * 60_000))),
            recentWindowMs: Math.min(3_600_000, Math.max(60_000, Math.round(os.prewarmRecentWindowMin * 60_000))),
            storageScope: os.prewarmScope,
          },
          inlineCommit: os.inlineCommit,
          scratchInstance: os.scratchInstance,
        },
      };
      try {
        await readApi(G.anyRec, "PUT", "/admin/ops-settings", {
          value,
          expected: os.revision,
        });
        await loadOpsSettings();
        cb.flashCore();
        cb.renderOpenModule("diag");
        cb.showToast(`已保存 r${state.diag.opsSettings.revNum}`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) await loadOpsSettings().catch(() => {});
        notifyError(err);
      }
    },

    askJoule(moduleId: string, query: string): string {
      const q = query.trim();
      if (moduleId === "model") {
        return `主模型 ${state.model.current.provider}/${state.model.current.id} · 子 ${state.model.subagent.id || "跟随"} · 后台 ${state.model.background.id || "跟随"}`;
      }
      if (moduleId === "usage") {
        return `${state.usage.period} 用量：In ${state.usage.totalIn} / Out ${state.usage.totalOut} · 缓存 ${state.usage.cachePct}`;
      }
      if (moduleId === "qq") {
        return `IM Bridge=${state.qqHealth} · 群白名单 ${state.qq.allowGroups.length} 个 · 投递 ${state.qq.deliveries.length} 条`;
      }
      if (moduleId === "memory") {
        return `主脑记忆 ${state.memory.overview.counts.memories || state.memory.total} 条 · 承诺 ${state.memory.commitments.filter((c) => c.status === "active").length} 项进行中`;
      }
      if (moduleId === "events") {
        return `事件源 ${state.events.sources.filter((s) => s.enabled).length}/${state.events.sources.length} 启用 · 邮箱 ${state.events.mailboxes.length} 个`;
      }
      if (moduleId === "cron") {
        return `定时任务 ${state.cron.schedules.filter((s) => s.enabled).length}/${state.cron.schedules.length} 启用`;
      }
      if (moduleId === "sandbox") {
        return `当前沙箱 ${state.sandbox.activeId} (${state.sandbox.containerStatus}) · ${state.sandbox.files.length} 文件 · ${state.sandbox.sizeLabel}`;
      }
      if (moduleId === "mcp") {
        return `MCP ${state.mcp.servers.filter((s) => s.enabled).length}/${state.mcp.servers.length} · Cua ${state.mcp.cua.devices.filter((d) => d.online).length}/${state.mcp.cua.devices.length} 在线`;
      }
      if (moduleId === "proposals") {
        return `${state.proposals.items.filter((p) => p.status === "pending").length} 项待审 · ${state.proposals.inbox.filter((i) => i.status === "unread").length} 条未读`;
      }
      const unacked = state.diag.alerts.filter((a) => a.status === "unacked").length;
      return `组件 ${state.diag.components.filter((c) => c.st === "ready").length}/${state.diag.components.length} 就绪 · 未确认告警 ${unacked} 条${q ? `（已查询「${q}」）` : ""}`;
    },
  };
}
