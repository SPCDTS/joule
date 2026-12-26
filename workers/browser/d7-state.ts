import type { LunarRule } from "../src/shared/lunar";
import type { LayerfsColdStartView, LayerfsWarmSummaryView, SubagentWorkspaceView, WorkspaceSubMountView } from "./types";

export interface ToolCategoryMeta {
  id: string;
  label: string;
}

export interface ToolPolicyCatalogItem {
  id: string;
  category: string;
  label: string;
  description?: string;
  tools?: string[];
  defaultBg: boolean;
  defaultExt: boolean;
  bgLocked?: boolean;
  extLocked?: boolean;
  tier2InBackground?: boolean;
  externalIsolated?: boolean;
}

export interface ModelProviderItem {
  id: string;
  name: string;
  available: boolean;
  reason?: string;
  models: { id: string; name: string; efforts?: string[] }[];
}

export interface SubagentSummaryItem {
  id: string;
  status: string;
  summary: string;
  createdAt: string;
  stepsDone: number;
  stepsTotal: number;
  workspace?: SubagentWorkspaceView;
}

export interface ChatThreadItem {
  key: string;
  name: string;
  kind: string;
  queued: number;
  done: number;
  failed: number;
  outbound: number;
  memCount: number;
  profileBytes: number;
  runningSubagents: number;
  lastSent: string;
  subagents: SubagentSummaryItem[];
}

export interface ChatBatchItem {
  ref: string;
  title: string;
  actor: string;
  time: string;
  summary: string;
}

export interface ChatAssetItem {
  scope: string;
  id: string;
  name: string;
  bytes: number;
}

export interface ChatStepItem {
  title: string;
  status: "pending" | "in_progress" | "done" | "failed" | "skipped";
}

export interface ChatMessageItem {
  id: string;
  source: string;
  role: string;
  name?: string;
  at: string;
  atMs?: number;
  turnId?: string | null;
  status?: string | null;
  text?: string;
  optimistic?: boolean;
  batch?: {
    source: string;
    heading?: string;
    time?: string;
    count: number;
    extra?: number;
    tail?: string;
    items: ChatBatchItem[];
  };
  steps?: ChatStepItem[];
  assets?: ChatAssetItem[];
}

export interface SubagentHistoryEntry {
  id: string;
  role: "user" | "assistant" | "tool";
  at?: string;
  name?: string;
  status?: string;
  arguments?: string;
  result?: string;
  text?: string;
}

export interface ChatLastResetItem {
  label: string;
  at: string;
  atMs: number;
  generation: number;
}

export interface ArchivedHistoryEntry {
  id: number;
  kind: string;
  reset: boolean;
  archiveLabel?: string;
  archiveAt?: string;
  messages: { role: string; text: string; toolName?: string }[];
}

export interface TurnSpanItem {
  id: string;
  parent: string | null;
  kind: "agent" | "model" | "tool";
  title: string;
  status: string;
  startMs: number;
  endMs: number;
  detail: Record<string, unknown>;
}

export type TraceViewMode = "styled" | "raw";

export interface TraceSystemSection {
  key: string;
  start: number;
  end: number;
  chars: number;
}

export interface TraceContentBlock {
  kind: string;
  start: number;
  end: number;
  id?: string;
  name?: string;
}

export interface TraceSpanContextMessage {
  role: string;
  text: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  chars?: number;
  truncated?: boolean;
  blocks?: TraceContentBlock[];
}

export interface TraceSpanModelDetail {
  kind: "model";
  status: "loaded";
  detailAvailable: boolean;
  responseAvailable: boolean;
  id: string;
  provider: string;
  model: string;
  actor: string;
  purpose: string;
  thread: string;
  statusText: string;
  startedAt: string;
  durationMs: number | null;
  ttftMs: number | null;
  firstEventMs: number | null;
  alarmWaitMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  contextWindow: number;
  stopReason?: string;
  error?: string;
  system: string;
  systemChars: number;
  systemTruncated: boolean;
  systemSections?: TraceSystemSection[];
  messageCount: number;
  omittedMessages: number;
  contextTruncated: boolean;
  messages: TraceSpanContextMessage[];
  responseText: string;
  responseChars: number;
  responseTruncated: boolean;
  responseBlocks: TraceContentBlock[];
  declaredTools: { name: string; text: string; chars?: number; truncated?: boolean }[];
  tools: { id: string; callId: string; name: string; status: string; detailAvailable?: boolean }[];
}

export interface TraceSpanToolDetail {
  kind: "tool";
  status: "loaded";
  detailAvailable: boolean;
  id: string;
  name: string;
  statusText: string;
  actor: string;
  callId: string;
  startedAt: string;
  durationMs: number | null;
  argumentsText: string;
  argumentsChars: number;
  argumentsTruncated: boolean;
  resultText: string;
  resultChars: number;
  resultTruncated: boolean;
  structuredResultText: string;
  structuredResultChars: number;
  structuredResultTruncated: boolean;
  dispatchActor?: string;
  cancellation?: Record<string, unknown>;
}

export type TraceSpanDetailEntry =
  | { kind: "model"; status: "loading" }
  | { kind: "model"; status: "error"; error: string }
  | TraceSpanModelDetail
  | { kind: "tool"; status: "loading" }
  | { kind: "tool"; status: "error"; error: string }
  | TraceSpanToolDetail;

export interface TurnTraceItem {
  thread: string;
  turnId: string;
  started: number;
  durationMs: number;
  requests: number;
  tools: number;
  children: number;
  failures: number;
  inTok: number;
  outTok: number;
  cachedTok: number;
  costUsd: number;
  spans: TurnSpanItem[];
}

export interface CodexAccountItem {
  id: string;
  label: string;
  status: string;
  catalog: number;
  expiresAt: string;
}

export interface UsageBucketBar {
  l: string;
  v: number;
  inT: number;
  outT: number;
}

export interface RequestContextMessageView {
  role: string;
  text: string;
  toolName?: string;
  isError?: boolean;
  truncated?: boolean;
  chars?: number;
  blocks?: TraceContentBlock[];
}

export interface RequestItem {
  id: string;
  seq?: number;
  bucket: string;
  at: string;
  thread: string;
  actor: string;
  purpose: string;
  model: string;
  status: string;
  ttftMs: number;
  alarmWaitMs: number;
  durMs: number;
  inTok: number;
  outTok: number;
  cacheRead: number;
  costUsd: number | null;
  turnId: string | null;
  tools: string[];
  io: string;
  system: string;
  systemChars?: number;
  systemTruncated?: boolean;
  systemSections?: TraceSystemSection[];
  rawMessages: number;
  contextMessages?: RequestContextMessageView[];
  detailLoaded?: boolean;
}

export interface UsageModelStat {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  costMeasured?: number;
}

export interface DeliveryItemView {
  id: string;
  to: string;
  messageId?: string;
  error?: string;
  at: string;
  latency: string;
  status: "ok" | "pending" | "failed";
}

export interface MemoryDomainMeta {
  id: string;
  name: string;
  count: number;
  color: string;
}

export interface MemoryItemView {
  id: string;
  domain: string;
  visibility: "owner_private" | "shared_with_person" | "public_self";
  status: "active" | "forgotten" | "done";
  forgottenReason?: string;
  subjectLabel: string;
  subject: string;
  validFrom: number | null;
  validUntil: number | null;
  text: string;
  author: string;
  trust?: string;
  sourceThread?: string;
  updatedAt?: string;
}

export interface PersonItemView {
  id: string;
  name: string;
  rel: string;
  channel: string;
  extId: string;
  notes: string;
  identities?: { channel: string; externalId: string }[];
}

export interface SkillItemView {
  name: string;
  desc: string;
  files: number;
  enabled: boolean;
  runtimeKeys: number;
  runtimeBytes?: string;
  runtimeFiles?: { path: string; bytes: number }[];
  md: string;
  loadedDetail?: boolean;
}

export interface EventSourceView {
  id: string;
  name: string;
  oauth: string;
  addr?: string;
  last: string;
  enabled: boolean;
  degraded?: boolean;
  canPause?: boolean;
  reauth?: boolean;
  rules?: string[];
  githubRevision?: string;
  intervalS?: number;
  mergeWindowS?: number;
  budgetUsed?: number;
  budgetPerHour?: number;
  held?: number;
  failures?: number;
  lastErrorCode?: string;
  filters?: { requireLabels: string[]; excludeLabels: string[]; excludeSenders: string[] };
  quietHours?: { start: string; end: string };
}

export interface GitHubConfigState {
  configured: boolean;
  revision: string;
  slug: string;
  identities: { id: number; login: string }[];
  installations: {
    installationId: number;
    login: string;
    status: string;
    repositories: { id: number; name: string }[];
  }[];
  repositoryIds: { installationId: number; repositoryId: number }[];
  selections: string[];
  rules: { event: string; actions: "*" | string[]; subject?: "any" | "issue" | "pull_request" }[];
  commentFilters: { excludeConnectedUser: boolean; ignoreBots: boolean };
  paused: boolean;
  settings: { intervalS: number; mergeWindowS: number; budgetPerHour: number };
  capabilitiesNote: string;
  pendingOAuth: boolean;
}

export interface MailMessageView {
  id: string;
  mailbox: string;
  dir: "in" | "out";
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  at: string;
  status: string;
  hasEml: boolean;
  attachments?: string[];
  body: string;
  bodyLoaded?: boolean;
}

export interface AuditLogView {
  id: string;
  at: string;
  thread: string;
  kind: string;
  result: string;
  detail: string;
}

export type ScheduleRuleSpec =
  | { kind: "rrule"; rrule: string; dtstart?: number | null }
  | { kind: "at"; at: number }
  | LunarRule;

export interface ScheduleItemView {
  id: string;
  name: string;
  kind: string;
  status: string;
  rule: string;
  ruleLabel: string;
  rrule: string;
  rawRule: ScheduleRuleSpec;
  thread: string;
  remainSec: number;
  enabled: boolean;
  receipt: boolean;
  lastRun: string;
  prompt: string;
  nextFireAt: number | null;
  failures?: number;
  createdBy?: string;
  pauseReason?: string;
  runs?: { status: string; fireAt: string; note?: string }[];
}

export interface SandboxResourceView {
  id: string;
  label: string;
  storage: "scratch" | "layerfs";
  parentSandboxId?: string;
  branch?: string;
  readOnly?: boolean;
  runningSubagents: number;
  activeBranches?: number;
  status: string;
  size: string;
  isDefault: boolean;
}

export interface SandboxFileView {
  ws: string;
  key: string;
  size: string;
  bytes: number;
  kind: "text" | "image" | "binary";
  content: string;
  blobUrl?: string;
  uploadedAt?: string;
  loaded?: boolean;
}

export interface McpToolItem {
  name: string;
  allow: boolean;
  readOnly: boolean;
}

export interface AgentPeerView {
  id: string;
  name: string;
  trust: "trusted" | "sandboxed";
  enabled: boolean;
  tokenPrefix: string;
  revision: string;
  createdAt: number;
  updatedAt: number;
  online?: boolean;
  pendingCount?: number;
}

export interface McpServerView {
  id: string;
  transport: string;
  url: string;
  auth: string;
  credentialKind?: string;
  credentialSet?: boolean;
  enabled: boolean;
  online?: boolean;
  status: string;
  tone: "ok" | "warn";
  revision: string;
  tools: McpToolItem[];
  resourceAllow: string;
}

export interface CuaDeviceView {
  id: string;
  name: string;
  alias?: string;
  os: string;
  rtt: string;
  online: boolean;
  url?: string;
  auth?: string;
  scope?: string;
  ready?: boolean;
  enabled?: boolean;
  revision?: string;
}

export interface PendingCuaCard {
  id: string;
  platform: "mac" | "win";
  ticket: string;
  origin?: string;
  cmd: string;
}

export interface CloudflareChangeView {
  id: string;
  action: string;
  target: string;
  status: string;
}

export interface ProposalItemView {
  id: string;
  title: string;
  action: string;
  thread: string;
  at: string;
  status: string;
  payload: string;
  tier?: number;
  decidedAt?: string;
  resultJson?: string;
}

export interface ExternalInboxView {
  id: string;
  from: string;
  channel: string;
  at: string;
  summary: string;
  rawExcerpt?: string;
  senderId?: string;
  status: string;
}

export interface DiagComponentItem {
  name: string;
  key: string;
  note: string;
  st?: "ready" | "degraded" | "unconfigured";
}

export interface DiagLogView {
  id: string;
  sub: string;
  level: string;
  code: string;
  at: string;
  callsite: string;
  fp: string;
  count: number;
  msg: string;
}

export interface DiagAlertView {
  id: string;
  at: string;
  source: string;
  thread: string;
  msg: string;
  status: string;
  occurrences?: number;
  origin?: string;
  acked?: boolean;
}

export interface D7State {
  authenticated: boolean;
  loginError: string;
  devSimAvailable: boolean;
  commit: string;
  liveConnected: boolean;
  envMenuOpen: boolean;
  qqHealth: "ready" | "unconfigured" | "degraded";

  chat: {
    activeThread: string;
    viewingSubagentId: string | null;
    railOpen: boolean;
    activeTraceTurnId: string | null;
    traceIssuesOnly: boolean;
    selectedSpanId: string | null;
    traceDetailExpanded: boolean;
    traceViewMode: TraceViewMode;
    traceDetailContextLimit: number;
    traceSpanDetails: Record<string, TraceSpanDetailEntry>;
    turnRunning: boolean;
    compacting: boolean;
    switchCompacting: boolean;
    revision: number;
    historyOpen: boolean;
    historyLoading: boolean;
    loadedThreads: Record<string, boolean>;
    loadFailedThreads: Record<string, boolean>;
    loadingThread: string | null;
    sending: boolean;
    draftRestoreSeq: number;
    resetArmedAt: number | null;
    brbFiringUntil: number | null;
    showAllSubagents: boolean;
    drafts: Record<string, string>;
    threads: ChatThreadItem[];
    messagesByThread: Record<string, ChatMessageItem[]>;
    lastResetByThread: Record<string, ChatLastResetItem | null>;
    historyByThread: Record<string, { entries: ArchivedHistoryEntry[]; next?: string }>;
    subagentHistories: Record<string, SubagentHistoryEntry[]>;
    turnTraces: Record<string, TurnTraceItem>;
    _scrollToBottom?: boolean;
    _justScrolledBottom?: boolean;
    _followBottom?: boolean;
  };

  model: {
    revision: string;
    revNum: number;
    providers: ModelProviderItem[];
    configuredSecrets: Record<string, boolean>;
    current: { provider: string; id: string; effort: string };
    subagent: { provider: string; id: string; effort: string };
    background: { provider: string; id: string; effort: string };
    replyGuard: boolean;
    codex: {
      status: string;
      activeId: string;
      email: string | null;
      imageGeneration: boolean;
      hasCredential: boolean;
      expiresAt: string;
      pendingTicket: string;
      accounts: CodexAccountItem[];
    };
  };

  usage: {
    period: "24h" | "7d" | "30d";
    selectedBucket: string | null;
    filters: { thread: string; model: string; purpose: string; status: string; actor: string; errorsOnly: boolean };
    page: number;
    expandedReqId: string | null;
    snapshotOpen: boolean;
    snapshotViewMode: TraceViewMode;
    snapshotLimit: number;
    expandedToolsReqId: string | null;
    reqTab: string;
    bars: UsageBucketBar[];
    totalIn: number;
    totalOut: number;
    cacheReadTokens: number;
    cachePct: string;
    cacheRatio: number;
    avgDurationMs: number;
    p50Ms: number;
    p95Ms: number;
    failedCount: number;
    detailUtilization: number;
    costUsd: string;
    costValue: number | null;
    costMeasured: number;
    costRequests: number;
    choices: string[];
    models: UsageModelStat[];
    requests: RequestItem[];
  };

  qq: {
    revision: string;
    revNum: number;
    selfId: string | null;
    connected: boolean;
    ignoredCount: number;
    sendRules: { scope: string; until: string }[];
    trigger: "mention_or_reply" | "mention_only" | "off";
    replyGuard: boolean;
    allowGroups: string[];
    allowUsers: string[];
    extractNamespaces: string[];
    circuitOpen: boolean;
    deliveries: DeliveryItemView[];
  };

  memory: {
    subtab: "entries" | "mind" | "skills" | "threads";
    query: string;
    statusFilter: string;
    domainFilter: string;
    visFilter: string;
    page: number;
    total: number;
    selectedEntryId: string | null;
    memError: string;
    activeTurnRunning: boolean;
    domains: MemoryDomainMeta[];
    items: MemoryItemView[];
    overview: {
      selfPersona: string;
      ownerSummary: string;
      counts: { people: number; memories: number; inboxUnread: number; proposalsPending: number; conversations: number };
      byVisibility: { owner_private: number; shared_with_person: number; public_self: number };
    };
    people: PersonItemView[];
    editingPersonId: string | null;
    armedDeletePersonId: string | null;
    skills: SkillItemView[];
    editingSkillName: string | null;
    armedDeleteSkill: string | null;
  };

  events: {
    subtab: "sources" | "mail" | "audit";
    filter: string;
    selectedSourceId: string | null;
    expandedFeedId: string | null;
    sources: EventSourceView[];
    github: GitHubConfigState;
    recentRuns: { source: string; status: string; at: string; events: number }[];
    githubReceipts: { id: string; at: string; repo: string; event: string; state: string }[];
    mailDomain: string;
    mailConfigured: boolean;
    mailboxes: string[];
    activeMailbox: string;
    selectedMailId: string | null;
    replyToId: string | null;
    composing: boolean;
    mailMessages: MailMessageView[];
    auditThread: string;
    auditResult: string;
    auditKind: string;
    auditPage: number;
    expandedAuditId: string | null;
    auditLogs: AuditLogView[];
  };

  cron: {
    query: string;
    filter: "all" | "active" | "paused";
    selectedId: string | null;
    expandedId: string | null;
    armedDeleteId: string | null;
    composeOpen: boolean;
    schedules: ScheduleItemView[];
  };

  sandbox: {
    activeId: string;
    activeStorage: "scratch" | "layerfs";
    capacity: number;
    totalBytes: number;
    scratchHasBackup: boolean;
    scratchUpdatedAt: string;
    scratchExpiresAt: string;
    layerfsConfigured: boolean;
    layerfsBorrowed: boolean;
    layerfsStoreEpoch: number;
    layerfsObjects: number;
    layerfsBytes: number;
    layerfsMaxBytes: number;
    layerfsLastColdStart: LayerfsColdStartView | null;
    layerfsLastColdStartFailure: LayerfsColdStartView | null;
    layerfsWarm: LayerfsWarmSummaryView | null;
    scratchLastColdStart: LayerfsColdStartView | null;
    scratchLastColdStartFailure: LayerfsColdStartView | null;
    scratchWarm: LayerfsWarmSummaryView | null;
    instanceInfo: import("./types").WorkspaceInstanceView | null;
    resourceSnapshot: import("./types").SandboxResourceSnapshotView | null;
    daemonStats: import("./types").SandboxDaemonStatsView | null;
    subMounts: WorkspaceSubMountView[];
    resources: SandboxResourceView[];
    scope: "all" | "home" | "other";
    query: string;
    selectedKey: string | null;
    editing: boolean;
    draftText: string;
    confirmAction: "stop" | "clear" | "gc" | "reset_layerfs" | null;
    containerStatus: string;
    sizeLabel: string;
    lifecycle: import("./types").SandboxLifecycleSnapshot | null;
    files: SandboxFileView[];
  };

  mcp: {
    subtab: "servers" | "cua" | "cf" | "peers";
    selectedServerId: string | null;
    expandedId: string | null;
    servers: McpServerView[];
    peers: AgentPeerView[];
    peerEndpoint: string;
    selectedPeerId: string | null;
    peerRevealed: { id: string; token: string; config: string } | null;
    cua: {
      configured: boolean;
      enabled: boolean;
      online: boolean;
      bridgeUrl: string;
      setupState: string;
      revision: string;
      tools: string[];
      filter: "all" | "online" | "offline";
      query: string;
      renamingId: string | null;
      editingArcId: string | null;
      pendingCards: PendingCuaCard[];
      devices: CuaDeviceView[];
    };
    cloudflare: {
      authorized: boolean;
      domain: string;
      scopes: string[];
      reauth: boolean;
      selectedChangeId: string | null;
      changes: CloudflareChangeView[];
    };
  };

  proposals: {
    subtab: "proposals" | "inbox";
    statusFilter: string;
    selectedId: string | null;
    selectedInboxId: string | null;
    items: ProposalItemView[];
    inbox: ExternalInboxView[];
  };

  diag: {
    subtab: "health" | "policy" | "alerts" | "ops";
    probing: boolean;
    sweepIdx: number;
    selectedCompKey: string | null;
    selectedAlertId: string | null;
    detailBytesLabel: string;
    detailUtilization: number;
    recentErrors1h: number;
    recentWarns1h: number;
    components: DiagComponentItem[];
    logLevel: "ALL" | "ERROR" | "WARN";
    logSub: string;
    logQuery: string;
    logPage: number;
    logs: DiagLogView[];
    policyCategories: ToolCategoryMeta[];
    policyCatalog: ToolPolicyCatalogItem[];
    policy: {
      revision: string;
      revNum: number;
      query: string;
      category: string;
      saved: { background: string[]; external: string[] };
      draft: { background: string[]; external: string[] };
    };
    alerts: DiagAlertView[];
    opsSettings: {
      revision: string;
      revNum: number;
      perChatMinute: number;
      perChatHour: number;
      chatBreakerMinutes: number;
      globalMinute: number;
      globalBreakerMinutes: number;
      alertOwner: boolean;
      alertThrottleMinutes: number;
      ownerAlertThrottleMinutes: number;
      rawDays: number;
      rawHardMaxDays: number;
      summaryDays: number;
      eventsDays: number;
      consolidateNightly: boolean;
      keepaliveEnabled: boolean;
      keepaliveIdleMin: number;
      keepaliveWindowMin: number;
      keepaliveMinOps: number;
      keepaliveMaxExt: number;
      keepaliveBudgetMin: number;
      keepaliveScope: "all" | "layerfs";
      prewarmEnabled: boolean;
      prewarmIdleSec: number;
      prewarmTtlMin: number;
      prewarmConcurrency: number;
      prewarmCooldownSec: number;
      prewarmBudgetMin: number;
      prewarmRecentWindowMin: number;
      prewarmScope: "all" | "layerfs";
      inlineCommit: boolean;
      scratchInstance: "lite" | "basic";
      threads: Record<string, { rawDays?: number; summaryDays?: number; consolidate?: boolean }>;
    };
  };
}

export const MODEL_PROVIDERS_FALLBACK: ModelProviderItem[] = [
  {
    id: "faux",
    name: "Faux（本地 Mock）",
    available: true,
    models: [
      { id: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
      { id: "gpt-5.2-codex", name: "GPT-5.2 Codex" },
      { id: "claude-sonnet-4.5", name: "Sonnet 4.5" },
      { id: "deepseek-chat", name: "DeepSeek Chat" },
      { id: "deepseek-flash", name: "DeepSeek Flash" },
    ],
  },
];

export const TOOL_POLICY_CATEGORIES_DEFAULT: ToolCategoryMeta[] = [
  { id: "messaging", label: "消息媒体" },
  { id: "web", label: "联网文档" },
  { id: "sandbox", label: "沙箱存储" },
  { id: "orchestration", label: "子任务" },
  { id: "mind", label: "大脑记忆" },
  { id: "integrations", label: "邮件与MCP" },
  { id: "admin", label: "控制面" },
];

export const TOOL_POLICY_CATALOG_DEFAULT: ToolPolicyCatalogItem[] = [
  { id: "sendIM", category: "messaging", label: "发送消息与附件", defaultBg: true, defaultExt: true, externalIsolated: true },
  { id: "readIM", category: "messaging", label: "读取聊天与媒体", defaultBg: true, defaultExt: true, externalIsolated: true },
  { id: "generate_image", category: "messaging", label: "订阅生图与改图", defaultBg: true, defaultExt: true, externalIsolated: true },
  { id: "external_action", category: "messaging", label: "外部观察与转达", defaultBg: false, defaultExt: true, bgLocked: true },
  { id: "web_search", category: "web", label: "服务端联网搜索", defaultBg: true, defaultExt: true },
  { id: "web_page", category: "web", label: "读取公开网页", defaultBg: true, defaultExt: true },
  { id: "read_skill", category: "web", label: "查阅已启用技能", defaultBg: true, defaultExt: true },
  { id: "coding", category: "sandbox", label: "编码沙箱与文件", defaultBg: true, defaultExt: true, externalIsolated: true },
  { id: "sandbox_manage", category: "sandbox", label: "管理沙箱资源池", defaultBg: false, defaultExt: false, bgLocked: true, extLocked: true },
  { id: "subagent", category: "orchestration", label: "派发异步子任务", defaultBg: true, defaultExt: true, externalIsolated: true },
  { id: "update_steps", category: "orchestration", label: "维护任务进度卡", defaultBg: false, defaultExt: false, extLocked: true },
  { id: "mind_recall", category: "mind", label: "只读检索记忆", defaultBg: true, defaultExt: true, externalIsolated: true },
  { id: "mind_write", category: "mind", label: "写入记忆与联系人", defaultBg: true, defaultExt: false, extLocked: true },
  { id: "mind_admin", category: "mind", label: "收件箱与提案审批", defaultBg: false, defaultExt: false, bgLocked: true, extLocked: true },
  { id: "mail_read", category: "integrations", label: "读取主人邮箱", defaultBg: true, defaultExt: false, extLocked: true },
  { id: "mail_send", category: "integrations", label: "对外发送邮件", defaultBg: true, defaultExt: false, extLocked: true, tier2InBackground: true },
  { id: "mcp_tools", category: "integrations", label: "扩展 MCP 与设备节点", defaultBg: true, defaultExt: false, extLocked: true },
  { id: "schedule", category: "integrations", label: "定时任务管理", defaultBg: true, defaultExt: false, extLocked: true },
  { id: "skill_bash", category: "admin", label: "运行加密技能沙箱", defaultBg: true, defaultExt: false, extLocked: true },
  { id: "skill_publish", category: "admin", label: "发布全局技能", defaultBg: false, defaultExt: false, bgLocked: true, extLocked: true },
  { id: "control_plane", category: "admin", label: "运维、模型与配对", defaultBg: false, defaultExt: false, bgLocked: true, extLocked: true },
];

export const STRICT_EXTERNAL_CAPS = ["sendIM", "readIM", "web_page", "external_action"];

export const CHAT_16 = [
  "....OOOOOOOO....",
  "..OOCCCCCCCCOO..",
  ".OCLLCCCCCCLLCO.",
  ".OCLWWCCCCWWLCO.",
  ".OCLLCCCCCCLLCO.",
  ".OCCCCCCCCCCCCO.",
  ".OCYYCCCCCCYYCO.",
  "..OOCCCCCCCCOO..",
  "....OOCYYCOO....",
  "..OOSSCCCCCCCCO.",
  ".OSDDDDDDDDDDSO.",
  ".OSDCCCCCCPPDSO.",
  "..OCCCCCCCCCCOO.",
  "....OOOOOOOO....",
  "......O..O......",
  "................",
];

export function createInitialState(): D7State {
  const hintAuthed =
    typeof document !== "undefined" && document.body?.dataset?.sessionHint === "1";
  const initialSandboxId =
    typeof location !== "undefined"
      ? (new URLSearchParams(location.search).get("sandboxId")?.trim() || "owner")
      : "owner";

  return {
    authenticated: hintAuthed,
    loginError: "",
    devSimAvailable: false,
    commit: "dev",
    liveConnected: false,
    envMenuOpen: false,
    qqHealth: "ready",

    chat: {
      activeThread: "owner",
      viewingSubagentId: null,
      railOpen: true,
      activeTraceTurnId: null,
      traceIssuesOnly: false,
      selectedSpanId: null,
      traceDetailExpanded: false,
      traceViewMode: "styled",
      traceDetailContextLimit: 24,
      traceSpanDetails: {},
      turnRunning: false,
      compacting: false,
      switchCompacting: false,
      revision: 0,
      historyOpen: false,
      historyLoading: false,
      loadedThreads: {},
      loadFailedThreads: {},
      loadingThread: null,
      sending: false,
      draftRestoreSeq: 0,
      resetArmedAt: null,
      brbFiringUntil: null,
      showAllSubagents: false,
      drafts: { owner: "" },
      threads: [
        {
          key: "owner",
          name: "主人会话",
          kind: "owner",
          queued: 0,
          done: 0,
          failed: 0,
          outbound: 0,
          memCount: 0,
          profileBytes: 0,
          runningSubagents: 0,
          lastSent: "—",
          subagents: [],
        },
      ],
      messagesByThread: { owner: [] },
      lastResetByThread: {},
      historyByThread: {},
      subagentHistories: {},
      turnTraces: {},
      _scrollToBottom: true,
      _followBottom: true,
    },

    model: {
      revision: "",
      revNum: 1,
      providers: MODEL_PROVIDERS_FALLBACK,
      configuredSecrets: {},
      current: { provider: "faux", id: "gpt-5.3-codex", effort: "medium" },
      subagent: { provider: "", id: "", effort: "" },
      background: { provider: "", id: "", effort: "" },
      replyGuard: true,
      codex: {
        status: "logged_out",
        activeId: "",
        email: null,
        imageGeneration: false,
        hasCredential: false,
        expiresAt: "—",
        pendingTicket: "",
        accounts: [],
      },
    },

    usage: {
      period: "24h",
      selectedBucket: null,
      filters: { thread: "", model: "", purpose: "", status: "", actor: "", errorsOnly: false },
      page: 1,
      expandedReqId: null,
      snapshotOpen: false,
      snapshotViewMode: "styled",
      snapshotLimit: 40,
      expandedToolsReqId: null,
      reqTab: "snapshot",
      bars: [],
      totalIn: 0,
      totalOut: 0,
      cacheReadTokens: 0,
      cachePct: "—",
      cacheRatio: 0,
      avgDurationMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      failedCount: 0,
      detailUtilization: 0,
      costUsd: "—",
      costValue: null,
      costMeasured: 0,
      costRequests: 0,
      choices: [],
      models: [],
      requests: [],
    },

    qq: {
      revision: "",
      revNum: 1,
      selfId: null,
      connected: false,
      ignoredCount: 0,
      sendRules: [],
      trigger: "mention_or_reply",
      replyGuard: true,
      allowGroups: [],
      allowUsers: [],
      extractNamespaces: ["owner"],
      circuitOpen: false,
      deliveries: [],
    },

    memory: {
      subtab: "entries",
      query: "",
      statusFilter: "active",
      domainFilter: "",
      visFilter: "",
      page: 1,
      total: 0,
      selectedEntryId: null,
      memError: "",
      activeTurnRunning: false,
      domains: [
        { id: "self", name: "自我", count: 0, color: "#07bbd1" },
        { id: "owner", name: "主人", count: 0, color: "#fcdf00" },
        { id: "person", name: "联系人", count: 0, color: "#38bdf8" },
        { id: "world", name: "世界", count: 0, color: "#9e6bff" },
        { id: "project", name: "项目", count: 0, color: "#e85da8" },
      ],
      items: [],
      overview: {
        selfPersona: "",
        ownerSummary: "",
        counts: { people: 0, memories: 0, inboxUnread: 0, proposalsPending: 0, conversations: 1 },
        byVisibility: { owner_private: 0, shared_with_person: 0, public_self: 0 },
      },
      people: [],
      editingPersonId: null,
      armedDeletePersonId: null,
      skills: [],
      editingSkillName: null,
      armedDeleteSkill: null,
    },

    events: {
      subtab: "sources",
      filter: "all",
      selectedSourceId: null,
      expandedFeedId: null,
      sources: [],
      github: {
        configured: false,
        revision: "0",
        slug: "",
        identities: [],
        installations: [],
        repositoryIds: [],
        selections: [],
        rules: [],
        commentFilters: { excludeConnectedUser: false, ignoreBots: false },
        paused: false,
        settings: { intervalS: 60, mergeWindowS: 30, budgetPerHour: 20 },
        capabilitiesNote: "未同步",
        pendingOAuth: false,
      },
      recentRuns: [],
      githubReceipts: [],
      mailDomain: "mail.example.test",
      mailConfigured: false,
      mailboxes: [],
      activeMailbox: "",
      selectedMailId: null,
      replyToId: null,
      composing: false,
      mailMessages: [],
      auditThread: "",
      auditResult: "",
      auditKind: "",
      auditPage: 1,
      expandedAuditId: null,
      auditLogs: [],
    },

    cron: {
      query: "",
      filter: "all",
      selectedId: null,
      expandedId: null,
      armedDeleteId: null,
      composeOpen: false,
      schedules: [],
    },

    sandbox: {
      activeId: initialSandboxId,
      activeStorage: "scratch",
      capacity: 256,
      totalBytes: 0,
      scratchHasBackup: false,
      scratchUpdatedAt: "—",
      scratchExpiresAt: "—",
      layerfsConfigured: false,
      layerfsBorrowed: false,
      layerfsStoreEpoch: 0,
      layerfsObjects: 0,
      layerfsBytes: 0,
      layerfsMaxBytes: 0,
      layerfsLastColdStart: null,
      layerfsLastColdStartFailure: null,
      layerfsWarm: null,
      scratchLastColdStart: null,
      scratchLastColdStartFailure: null,
      scratchWarm: null,
      instanceInfo: null,
      resourceSnapshot: null,
      daemonStats: null,
      subMounts: [],
      resources: [
        { id: "owner", label: "owner", storage: "scratch", runningSubagents: 0, status: "stopped", size: "0 B", isDefault: true },
      ],
      scope: "all",
      query: "",
      selectedKey: null,
      editing: false,
      draftText: "",
      confirmAction: null,
      containerStatus: "stopped",
      sizeLabel: "0 B",
      lifecycle: null,
      files: [],
    },

    mcp: {
      subtab: "servers",
      selectedServerId: null,
      expandedId: null,
      servers: [],
      peers: [],
      peerEndpoint: "",
      selectedPeerId: null,
      peerRevealed: null,
      cua: {
        configured: false,
        enabled: false,
        online: false,
        bridgeUrl: "",
        setupState: "new",
        revision: "",
        tools: [],
        filter: "all",
        query: "",
        renamingId: null,
        editingArcId: null,
        pendingCards: [],
        devices: [],
      },
      cloudflare: {
        authorized: false,
        domain: "—",
        scopes: [],
        reauth: false,
        selectedChangeId: null,
        changes: [],
      },
    },

    proposals: {
      subtab: "proposals",
      statusFilter: "pending",
      selectedId: null,
      selectedInboxId: null,
      items: [],
      inbox: [],
    },

    diag: {
      subtab: "health",
      probing: false,
      sweepIdx: -1,
      selectedCompKey: null,
      selectedAlertId: null,
      detailBytesLabel: "0 B",
      detailUtilization: 0,
      recentErrors1h: 0,
      recentWarns1h: 0,
      components: [
        { name: "Worker", key: "worker", note: "ready" },
        { name: "IM Bridge", key: "bridge", note: "—" },
        { name: "模型", key: "model", note: "—" },
        { name: "账本", key: "requests", note: "—" },
        { name: "R2", key: "r2", note: "—" },
        { name: "事件源", key: "events", note: "—" },
        { name: "定时任务", key: "schedule", note: "—" },
        { name: "沙箱", key: "sandbox", note: "—" },
        { name: "MCP", key: "mcp", note: "—" },
      ],
      logLevel: "ALL",
      logSub: "",
      logQuery: "",
      logPage: 1,
      logs: [],
      policyCategories: TOOL_POLICY_CATEGORIES_DEFAULT,
      policyCatalog: TOOL_POLICY_CATALOG_DEFAULT,
      policy: {
        revision: "",
        revNum: 1,
        query: "",
        category: "all",
        saved: {
          background: TOOL_POLICY_CATALOG_DEFAULT.filter((c) => c.defaultBg).map((c) => c.id),
          external: TOOL_POLICY_CATALOG_DEFAULT.filter((c) => c.defaultExt).map((c) => c.id),
        },
        draft: {
          background: TOOL_POLICY_CATALOG_DEFAULT.filter((c) => c.defaultBg).map((c) => c.id),
          external: TOOL_POLICY_CATALOG_DEFAULT.filter((c) => c.defaultExt).map((c) => c.id),
        },
      },
      alerts: [],
      opsSettings: {
        revision: "",
        revNum: 1,
        perChatMinute: 6,
        perChatHour: 60,
        chatBreakerMinutes: 60,
        globalMinute: 30,
        globalBreakerMinutes: 10,
        alertOwner: true,
        alertThrottleMinutes: 10,
        ownerAlertThrottleMinutes: 30,
        rawDays: 30,
        rawHardMaxDays: 90,
        summaryDays: 365,
        eventsDays: 30,
        consolidateNightly: true,
        keepaliveEnabled: false,
        keepaliveIdleMin: 10,
        keepaliveWindowMin: 15,
        keepaliveMinOps: 2,
        keepaliveMaxExt: 4,
        keepaliveBudgetMin: 30,
        keepaliveScope: "all",
        prewarmEnabled: false,
        prewarmIdleSec: 120,
        prewarmTtlMin: 15,
        prewarmConcurrency: 1,
        prewarmCooldownSec: 60,
        prewarmBudgetMin: 15,
        prewarmRecentWindowMin: 15,
        prewarmScope: "all",
        inlineCommit: true,
        scratchInstance: "lite",
        threads: {},
      },
    },
  };
}
