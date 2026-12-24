import type { LunarRule } from "../src/shared/lunar";
export type Guard<T> = (v: unknown) => v is T;
export const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isStr = (v: unknown): v is string => typeof v === "string";
export const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const isBool = (v: unknown): v is boolean => typeof v === "boolean";
export const isArr = (v: unknown): v is unknown[] => Array.isArray(v);
export const optStr = (v: unknown) => v === undefined || v === null || isStr(v);
export const optNum = (v: unknown) => v === undefined || v === null || isNum(v);
export const asRec = <T extends object>(check: (r: Record<string, unknown>) => boolean): Guard<T> => (v): v is T => isRec(v) && check(v);
export const asList = <T>(key: string, checkItem: Guard<T>): Guard<Record<string, unknown>> => (v): v is Record<string, unknown> => isRec(v) && isArr(v[key]) && (v[key] as unknown[]).every(checkItem);

export interface RefreshDiagnostic { kind: string; status?: number; oauthCode?: string; challenge?: boolean; format?: string; requestId?: string; cfRay?: string }
export interface ModelSelection { provider: string; id: string; reasoningEffort?: string }
export interface ModelView {
  revision: string; current: ModelSelection; subagent?: ModelSelection; background?: ModelSelection;
  providers: { id: string; name: string; available: boolean; reason?: string; models: { id: string; name: string }[] }[];
  codex: { status: string; loggedIn: boolean; needsReauth?: boolean; email?: string | null; imageGeneration?: boolean; hasCredential: boolean; flow?: string | null; expiresAt?: number | null; refreshFailure?: (RefreshDiagnostic & { at: number }) | null; catalogFailure?: RefreshDiagnostic | null; accounts: { id: string; label: string; status: string; catalogFailure?: RefreshDiagnostic | null }[]; activeId?: string | null };
}
export interface SettingsValue { groupTrigger: string; allowGroups: string[]; allowUsers: string[]; extractNamespaces: string[]; replyGuard?: boolean; model: ModelSelection; subagentModel?: ModelSelection; backgroundModel?: ModelSelection }
export interface Settings { value: SettingsValue; defaults: SettingsValue; overrides: SettingsValue | null; revision: string; updatedAt?: number | null; applied?: boolean }
export type HealthState = "ready" | "degraded" | "unavailable";
export interface HealthReport {
  overall: HealthState; sampledAt: number; commit: string;
  components: { bridge: HealthState | "unconfigured" } & Record<"worker" | "model" | "requests" | "r2" | "events" | "schedule" | "sandbox" | "mcp", HealthState>;
  alerts: { active: number; unacked: number } | null;
  requests: { detailBytes: number; maxDetailBytes: number; detailUtilization: number; recentErrors1h: number; recentWarns1h: number; latencyMs: number } | null;
  r2: { status: HealthState }; mcp?: { server: string; enabled: boolean; login: string; tools: number | null; issue?: string; health?: Record<string, unknown> }[] | null;
  sandbox?: { status: string; lifecycle?: SandboxLifecycleSnapshot } | null;
}
export interface ThreadStats { error?: string; inbound?: { queued: number; done: number; failed: number }; outbox?: number; memory?: { active: number; profileBytes: number }; subagents?: { running: number }; lastSentAt?: number | null }
export interface Overview {
  commit: string; bridge: { connected: boolean; selfId?: string | null; ignored: number };
  model: (ModelSelection & { subagentModel?: ModelSelection; backgroundModel?: ModelSelection; codexLoggedIn?: boolean }) | { unavailable: string };
  threads: { key: string; name?: string; kind: string; stats: ThreadStats; sandbox?: string }[];
  sendRules: { scope: string; until: number }[]; schedule: { error: string } | { active: number; paused: number }; events: { error: string } | { held: number };
  mind?: MindOverview | null;
  mcp: { server: string; login: string; credential: string; enabled: boolean; tools: number | null }[]; configured: Record<string, boolean>;
}
export interface TextPart { text: string; chars?: number; truncated?: boolean }
export interface SystemSectionSpan { key: string; start: number; end: number; chars?: number }
export interface SystemPart extends TextPart { sections?: SystemSectionSpan[] }
export interface MessagePart extends TextPart { blocks?: { kind: string; start: number; end: number; id?: string; name?: string }[] }
export interface RequestRecord {
  seq?: number; id: string; thread: string; actor: string; purpose: string; startedAt: number; endedAt: number | null; provider: string; model: string; status: string;
  inputTokens: number | null; outputTokens: number | null; cacheRead: number | null; cacheWrite: number | null; durationMs: number | null; contextWindow: number;
  reasoningTokens?: number | null; costUsd?: number | null; ttftMs?: number | null; firstEventMs?: number | null; alarmWaitMs?: number | null; stopReason?: string; error?: string; detailAvailable?: boolean;
  binding?: { turnId: string; runInputId?: string; inputId: string; generation: number }; toolCalls?: { id: string; name: string }[];
}
export interface RequestsPage { requests: RequestRecord[]; next?: number }
export interface ContextSnapshot { system: SystemPart; messages: (MessagePart & { role: string; toolName?: string; toolCallId?: string; isError?: boolean })[]; tools: (TextPart & { name: string })[]; messageCount: number; toolCount: number; omittedMessages: number; truncated: boolean; chars: { system: number; messages: number; tools: number } }
export interface RequestToolSummary { id: string; callId: string; parentCallId?: string; name: string; status: string; detailAvailable?: boolean }
export interface RequestDetail { request: RequestRecord; detailAvailable: boolean; bodyDeferred?: boolean; responseAvailable?: boolean; context?: ContextSnapshot; response?: MessagePart; tools?: RequestToolSummary[] }
export interface ToolDetail {
  id: string;
  name: string;
  status: string;
  thread?: string;
  actor?: string;
  callId?: string;
  parentCallId?: string;
  dispatch?: { actor: string; inputId: string };
  cancellation?: ToolCancellationInfo;
  startedAt: number;
  endedAt?: number | null;
  arguments?: TextPart;
  result?: TextPart;
  structuredResult?: TextPart;
  detailAvailable?: boolean;
}
export interface Usage {
  summary: { inputTokens: number; outputTokens: number; requests: number; failed: number; running: number; measured: number; cacheRead: number; cacheInputTokens: number; cacheMeasured: number; avgDuration: number | null; reasoningTokens?: number; costUsd?: number | null; costMeasured?: number; avgTtft?: number | null; avgFirstEvent?: number | null; durationP50?: number | null; durationP95?: number | null; doneCount?: number };
  series: { inputTokens: number; outputTokens: number; at: number }[]; models: { inputTokens: number; outputTokens: number; model: string; requests: number; costUsd?: number | null; costMeasured?: number; reasoningTokens?: number }[];
  choices: string[]; bucket: number; retainedSince: number | null; retention?: { metadataDays: number; detailsDays: number; maxRequests: number; maxDetailBytes: number };
}
export interface Asset { scope: string; id: string; name: string; bytes: number }
export interface ChatMessage { id: string; role: string; source: string; name: string; text: string; at: number; status: string | null; turnId: string | null; assets: Asset[] }
export interface ChatResetMeta { label: string; at: number; generation: number }
export interface ChatView { messages: ChatMessage[]; revision?: number; delta: boolean; active: number; compacting?: boolean; switchCompacting?: boolean; lastReset?: ChatResetMeta | null; syncedAt?: number }
export interface StepItem { title: string; status: "pending" | "in_progress" | "done" | "failed" | "skipped" }
export interface TurnProgress { turnId: string; active: boolean; steps: StepItem[] }
export interface ToolCancellationInfo {
  cancelScheduling: boolean;
  abortRequested: boolean;
  confirmation: "confirmed" | "unknown";
  stage: string;
  status: string;
  mayHaveSideEffects: boolean;
  message: string;
  committingIds?: string[];
  committedIds?: string[];
}
export interface TraceObservation {
  id: string; kind: "model" | "tool" | "turn"; actor: string; turn: string; inputId: string; label: string; status: string;
  started: number; ended: number | null; input: number | null; output: number | null; cached: number | null; written: number | null;
  reasoning: number | null; cost: number | null; firstEvent: number | null; firstToken: number | null; alarmWait: number | null;
  stopReason?: string; error?: string; callId: string; calls: string[]; parentCall: string; dispatch: string; dispatchActor?: string;
  timing?: { queue: number; firstVisible: number | null; delivery: number | null };
  cancellation?: ToolCancellationInfo;
}
export interface TurnTrace {
  thread: string; turnId: string; started: number; last: number; requests: number; tools: number; children: number; failures: number; running: number;
  input: number | null; output: number | null; cached: number | null; cacheInput: number | null; cost: number | null;
  truncated: boolean; observations: TraceObservation[];
}
export type ChatTarget = { kind: "thread"; thread: string } | { kind: "subagent"; thread: string; id: string; summary: string };
export interface SubagentWorkspaceView {
  parentSandboxId: string;
  mode: "shared" | "isolated" | "branch" | "snapshot";
  placement: "shared" | "isolated";
  storageKind: "scratch" | "layerfs";
  project: string;
  parentBranch?: string;
  branch?: string;
  mountPath?: string;
  baselineCommit?: string | null;
  baselineDirtyParent?: boolean;
  headCommit?: string | null;
  diffSummary?: { files: number; paths: string[] };
  mergeStatus: "none" | "pending" | "merged" | "fast_forward" | "conflict" | "skipped";
  mergeCommit?: string | null;
  reclaimStatus: "active" | "reclaimed" | "blocked_unknown" | "blocked_pinned" | "failed";
}
export interface SubagentItem { id: string; task: string; summary: string; status: string; createdAt: number; lastActiveAt: number; model?: ModelSelection; deadline?: number | null; endedAt?: number | null; spawner?: string | null; workspace?: SubagentWorkspaceView }
export interface SessionHistory { entries: { id: number; kind: string; reset: boolean; archive?: { label: string; at: number }; messages: { role: string; text: string; toolName?: string }[] }[]; next?: string }
export interface SubagentConversation { entries: { id: number; kind: string; reset: boolean; archive?: { label: string; at: number }; messages: { role: string; text: string; at?: number; toolName?: string; isError?: boolean; toolCalls?: { id: string; name: string; arguments: string }[] }[] }[]; next?: string; status: "running" | "done" | "failed" | "cancelled"; summary: string; syncedAt?: number }
export interface MindMemoryRow { id: string; domain: "self" | "owner" | "person" | "world" | "project"; visibility: "owner_private" | "shared_with_person" | "public_self"; trust: string; subject: string | null; text: string; subjectPersonId: string | null; sourceThread: string; author: string; validFrom: number | null; validUntil: number | null; status: "active" | "forgotten" | "done"; forgottenReason?: string | null; createdAt: number; updatedAt: number }
export interface MindMemoryList { items: MindMemoryRow[]; total: number; page: number; limit: number }
export interface SkillSummary { name: string; description: string; files: unknown[]; enabled: boolean }
export interface SkillDetail { name: string; body: string; files: Record<string, string> }
export interface Schedule { id: string; name: string; prompt?: string; conversation: string; status: string; rule: { kind: "rrule"; rrule: string; dtstart?: number | null } | { kind: "at"; at: number } | LunarRule; runs: { status: string; ended_at?: number | null; started_at?: number | null; fire_at: number; reason?: string | null; skipped_count?: number | null; note?: string | null }[]; pause_reason?: string | null; next_fire_at?: number | null; failures: number; created_by?: string | null }
export interface SourceSettings { intervalS: number; mergeWindowS: number; budgetPerHour: number; filters: { requireLabels: string[]; excludeLabels: string[]; excludeSenders: string[] }; quietHours?: { start: string; end: string } }
export interface GitHubRule { event: string; actions: "*" | string[]; subject?: "any" | "issue" | "pull_request" }
type CapRead = { status: string; fetchedAt?: number; lastAttemptAt?: number; error?: string; data?: { events: string[]; permissions: unknown; repositorySelection?: string; suspendedAt?: string } };
export interface GitHubCapabilities { app: CapRead; installations: { installationId: number; read: CapRead }[] }
export interface GitHubView {
  connections: { configured: boolean; slug: string; identities: { id: number; login: string }[]; installations: { installationId: number; user: { id: number; login: string }; repositories: { id: number; name: string }[]; status: string; until: number }[] };
  capabilities?: GitHubCapabilities; diagnostics?: { generic?: { count: number; capacity: number; pendingCapacity: number }; control: { count: number; capacity: number }; noise: { count: number; capacity: number } };
  configured: boolean; revision: string; count: number; capacity: number; pendingCapacity: number;
  value: { repositoryIds: { installationId: number; repositoryId: number }[]; selections: string[]; rules?: GitHubRule[]; commentFilters?: { excludeConnectedUser: boolean; ignoreBots: boolean }; paused: boolean; settings: SourceSettings };
  receipts: { delivery_id: string; received_at: number; repository: string; event: string; action: string; state: string; reason: string | null; outcome: string | null }[];
}
export interface Sources { sources: { id: string; paused: boolean; degraded: boolean; cursor: unknown; lastPollAt?: number | null; held: number; budget: { used: number; perHour: number }; pauseReason?: string | null; failures: number; lastErrorCode?: string | null; configured: boolean; settings: SourceSettings }[]; outlook?: { address?: string | null; reauth: boolean }; github: GitHubView; watch: { topic: boolean; expiration?: number | null }; runs: { source: string; status: string; deliveredAt: number; events: number; endedAt?: number | null }[] }
export interface MailSummary { id: string; at: number; status: string; sender: string; recipient: string; replyTo: string; subject: string }
export interface MailSettings { domain: string; configured: boolean; addresses: string[] }
export interface MailPage { messages: MailSummary[]; next: number | null }
export interface MailDetail { message: MailSummary; text: string; attachments: string[] }
export interface MaintenanceOverride { rawDays?: number; rawHardMaxDays?: number; summaryDays?: number; eventsDays?: number; consolidate?: boolean }
export interface SandboxLifecyclePolicy {
  keepalive: { enabled: boolean; idleMs: number; activeWindowMs: number; minRecentOps: number; maxConsecutiveExtensions: number; maxExtraRuntimeMs: number; storageScope: "all" | "layerfs" };
  prewarm: { enabled: boolean; idleMs: number; credentialTtlMs: number; maxConcurrency: number; cooldownMs: number; maxExtraRuntimeMs: number; recentWindowMs: number; storageScope: "all" | "layerfs" };
  inlineCommit?: boolean;
  scratchInstance?: "lite" | "basic";
}
export interface SandboxLifecycleSnapshot {
  phase: "stopped" | "unavailable" | "running_base" | "running_keepalive" | "running_prewarmed";
  keepaliveActive: boolean;
  keepaliveArmed: boolean;
  prewarmedPending: boolean;
  idleTimeoutMs: number | null;
  baseExpiresAt: number | null;
  idleExpiresAt: number | null;
  recentActiveOps: number;
  workspaceOpCount: number;
  coldStartCount: number;
  coldStartRatio: number;
  warmHitCount: number;
  workspaceErrorCount: number;
  workspaceErrorRate: number;
  keepaliveArmedCount: number;
  keepaliveHitCount: number;
  keepaliveCappedCount: number;
  keepaliveExtraSec: number;
  prewarmAttempts: number;
  prewarmCoalesced: number;
  prewarmHits: number;
  prewarmWasted: number;
  prewarmFailures: number;
  prewarmErrorRate: number;
  prewarmHitRate: number;
  prewarmExtraSec: number;
  extraContainerSeconds: number;
  firstOpCount: number;
  lastFirstOpMs: number | null;
  firstOpP50Ms: number | null;
  firstOpP95Ms: number | null;
}
export interface OpsValue { sendLimits: Record<"perChatMinute" | "perChatHour" | "chatBreakerMinutes" | "globalMinute" | "globalBreakerMinutes", number>; alertOwner: boolean; alertThrottleMinutes: number; ownerAlertThrottleMinutes: number; defaults: Required<MaintenanceOverride>; threads: Record<string, MaintenanceOverride>; sandbox?: SandboxLifecyclePolicy }
export type ToolDomainId = "owner" | "autonomous" | "external";
export interface ToolPolicyConfig { owner: string[]; autonomous: string[]; external: string[] }
export interface ToolDomainMeta { id: ToolDomainId; label: string; badge: string; summary: string; isolation: string }
export interface ToolCategoryMeta { id: string; label: string; description: string }
export interface ToolCapabilitySpec {
  id: string; category: string; label: string; description: string; tools: string[];
  codemode?: boolean; defaultOwner: boolean; defaultAutonomous: boolean; defaultExternal: boolean;
  ownerLocked?: boolean; autonomousLocked?: boolean; externalLocked?: boolean;
  externalIsolated?: boolean; tier2InAutonomous?: boolean; lockReason?: string; externalNote?: string;
}
export interface ToolPolicySnapshot {
  value: ToolPolicyConfig; defaults: ToolPolicyConfig; revision: string; updatedAt: number | null;
  domains: ToolDomainMeta[]; categories: ToolCategoryMeta[]; catalog: ToolCapabilitySpec[];
}
export interface OpsSnapshot { value: OpsValue; revision: string }
export interface AlertItem { id?: string; updatedAt: number; scope: string; origin: string; message: string; status: string; closedAt: number | null; ackedAt?: number | null; occurrences?: number; lastSeenAt?: number | null }
export interface DiagLog { seq?: number; at: number; level: "warn" | "error"; event: string; subsystem?: string; code?: string; site?: string; fingerprint?: string; thread?: string; turnId?: string; actor?: string }
export interface AuditEvent { id?: number | string; at: number; kind: string; detail: unknown }
export interface DeliveryItem { id: string; createdAt: number; state: string; messageId?: string; error?: string }
export interface WorkspaceObject { key: string; bytes: number; uploadedAt: number }
export type LayerfsCommitStatus = "committed" | "unchanged" | "skipped" | "failed" | "unknown";
export interface LayerfsPercentileStats { count: number; windowCount: number; p50: number; p95: number; min: number; max: number; avg: number }
export interface SandboxCliStepsView { dispatchMs?: number; byNameMs?: number; recordsMs?: number; hostArgsMs?: number; storeOpenMs?: number; commitRpcMs?: number; closeStoresMs?: number; closeSessionsMs?: number }
export interface SandboxResourceSnapshotView {
  capturedAt?: number;
  helperUserCpuMs?: number;
  helperSysCpuMs?: number;
  helperMaxRssKb?: number;
  cgroupMemoryBytes?: number;
  cgroupMemoryPeakBytes?: number;
  cgroupMemoryLimitBytes?: number;
  cgroupCpuUsageMs?: number;
  cgroupCpuUserMs?: number;
  cgroupCpuSysMs?: number;
  cgroupNrThrottled?: number;
  cgroupThrottledMs?: number;
  cgroupPidsCurrent?: number;
  daemonPid?: number;
  daemonRssKb?: number;
  daemonHwmKb?: number;
  daemonThreads?: number;
  daemonCpuMs?: number;
}
export interface SandboxDaemonStatsView {
  daemonPid?: number;
  daemonStartedAt?: number;
  poolVacant?: number;
  poolRunning?: number;
  reservedVacant?: number;
  reservedRunning?: number;
  retainedCount?: number;
  overlayBytes?: number;
  sampledAt: number;
}
export interface WorkspaceInstanceView {
  active: "lite" | "basic" | null;
  configured: "lite" | "basic";
  configuredScratch: "lite" | "basic";
  inlineCommit: boolean;
  restartRequired: boolean;
}
export interface LayerfsOpDetailView { containerMs?: number; execRequestMs?: number; ipcMs?: number; startupMs?: number; helperMs?: number; commandMs?: number; resolveMs?: number; ioMs?: number; cliMs?: number; daemonMs?: number; cliSteps?: SandboxCliStepsView; traceReadMs?: number; resources?: SandboxResourceSnapshotView }
export interface LayerfsCommitFailureView { stage: string; errorClass: string; cliCode?: string; cliPhase?: string; attempted?: boolean; oomKilled?: boolean; exitCode?: number; signal?: string; quotaRejected?: number; ms: number }
export interface LayerfsColdStartView {
  startedAt: number; operation: string; totalMs: number; phases: Record<string, number>;
  mountLockWaitMs?: number; mountLockHoldMs?: number;
  helper?: { ms: number; startupMs?: number; containerMs?: number; execRequestMs?: number; ipcMs?: number; steps: { name: string; ms: number; spans: { name: string; us: number }[] }[] };
  executeDetail?: LayerfsOpDetailView; commitDetail?: LayerfsOpDetailView;
  setupFailure?: { failedStep: string; subStep?: string; lastCompletedStep: string; errorClass: string; cliCode?: string; cliDetailCode?: string; cliPhase?: string; connectionStep?: string; exitCode?: number; signal?: string; ms: number };
  commitFailure?: LayerfsCommitFailureView;
  failedAt?: string; commitStatus: LayerfsCommitStatus; committed: boolean; commitMode?: "inline" | "separate" | "skipped"; samplingOverheadMs?: number;
}
export type WarmBreakdownKey =
  | "containerMs" | "execRequestMs" | "ipcMs" | "startupMs" | "helperMs" | "commandMs" | "resolveMs" | "ioMs" | "cliMs" | "daemonMs"
  | "dispatchMs" | "byNameMs" | "recordsMs" | "hostArgsMs" | "storeOpenMs" | "commitRpcMs" | "closeStoresMs" | "closeSessionsMs"
  | "cgroupMemKb" | "daemonRssKb";
export interface LayerfsWarmGroupView {
  count: number; windowCount: number; failedCount: number; commitCounts: Record<LayerfsCommitStatus, number>;
  totalMs: LayerfsPercentileStats; executeMs?: LayerfsPercentileStats; commitMs?: LayerfsPercentileStats;
  breakdown: Partial<Record<WarmBreakdownKey, LayerfsPercentileStats>>;
}
export interface LayerfsWarmSummaryView {
  updatedAt: number | null; windowSize: number; totalOps: number; coldStarts: number;
  commitCounts: Record<LayerfsCommitStatus, number>; coldCommitCounts: Record<LayerfsCommitStatus, number>;
  byOperation: Partial<Record<"read" | "exec" | "mutate", LayerfsWarmGroupView>>;
  byCommitStatus: Partial<Record<LayerfsCommitStatus, LayerfsWarmGroupView>>;
  samplingOverheadMs?: LayerfsPercentileStats;
  commitModes?: Record<"inline" | "separate" | "skipped", number>;
  lastResources?: SandboxResourceSnapshotView;
  lastSample?: { startedAt: number; operation: string; outcome: string; commitStatus: LayerfsCommitStatus; committed: boolean; commitMode?: "inline" | "separate" | "skipped"; totalMs: number; executeMs?: number; commitMs?: number; executeDetail?: LayerfsOpDetailView; commitDetail?: LayerfsOpDetailView; commitFailure?: LayerfsCommitFailureView; samplingOverheadMs?: number };
}
export interface LayerfsSummary {
  configured: boolean;
  storeKey: string;
  storeEpoch?: number;
  borrowed?: boolean;
  objects: number;
  bytes: number;
  maxBytes: number;
  truncated: boolean;
  reservedBytes?: number;
  ledgerStatus?: string;
  reconciledAt?: number | null;
  driftBytes?: number;
  lastColdStart?: LayerfsColdStartView | null;
  lastColdStartFailure?: LayerfsColdStartView | null;
  warm?: LayerfsWarmSummaryView | null;
}
export interface WorkspaceSubMountView { mountKey: string; mountPath: string; branch: string; readOnly: boolean }
export interface WorkspaceSummary {
  container: string;
  storage?: "scratch" | "layerfs";
  instance?: WorkspaceInstanceView;
  resources?: SandboxResourceSnapshotView;
  daemonStats?: SandboxDaemonStatsView;
  layerfs?: LayerfsSummary | null;
  scratch: { hasBackup: boolean; sizeBytes: number; updatedAt: number | null; expiresAt: number | null; lastColdStart?: LayerfsColdStartView | null; lastColdStartFailure?: LayerfsColdStartView | null; warm?: LayerfsWarmSummaryView | null };
  subMounts?: WorkspaceSubMountView[];
  objects: { files: WorkspaceObject[]; totalBytes: number; truncated: boolean };
  lifecycle?: SandboxLifecycleSnapshot;
}
export interface WorkspaceResourceItem { id: string; owner: string; createdAt: number; kind: "cloudflare"; providerId: "cloudflare"; name: string; sourceId?: string; label?: string; storage?: "scratch" | "layerfs"; parentSandboxId?: string; branch?: string; readOnly?: boolean; isDefault: boolean; runningSubagents: number; activeBranches?: number }
export interface WorkspaceResourcesResponse { assignedSandboxId: string; capacity: number; resources: WorkspaceResourceItem[] }
export interface AgentPeerRecord {
  id: string;
  name: string;
  domain: "autonomous" | "external";
  enabled: boolean;
  tokenPrefix: string;
  revision: string;
  createdAt: number;
  updatedAt: number;
}
export interface McpServerRecord { online?: boolean; server: { id: string; enabled: boolean; transport: { kind?: string; url: string; headers: Record<string, string> }; credential: { kind: string; scope?: string }; resourceAllow: string[]; access: { revision?: string }; tools: { allow: string[]; readOnly?: string[] } }; revision: string; credentialSet: boolean; discovered: { name: string; description: string; declaration?: string; inputSchema?: string; outputSchema?: string; schemaTruncated?: boolean }[] | null }
export interface SkillRuntimeOverview { skills: { skill: string; description: string; enabled: boolean; deps: string | null; state: { error: "unavailable" } | { skill: string; updatedAt: number; totalBytes: number; fileCount: number; files: { path: string; bytes: number }[] } }[] }
export interface CuaDevice { id: string; name: string; os: string; status: string; defaultName?: string; alias?: string; missing?: boolean; arc?: { url: string; auth: "token" | "oauth"; scope?: string; enabled: boolean; revision: string; credentialSet: boolean; ready: boolean; oauthStatus?: string } }
export interface CuaDirectory { setup?: "new" | "pending" | "managed"; bridgeUrl?: string; configured: boolean; online: boolean; enabled: boolean; available: boolean; error?: string; tools?: string[]; revision: string; devices: CuaDevice[] }
export type AdminLiveTopic = "chat" | "subagents" | "usage" | "health" | "alert";
export interface AdminLiveNotice { type: "invalidate"; topics: AdminLiveTopic[]; thread?: string; actor?: string; at: number }
export interface AdminLiveTicket { ticket: string; expiresAt: number }

export interface MindSelfIdentity { persona: string; updatedAt: number }
export interface MindOwnerProfile { summary: string; updatedAt: number }
export interface MindOverview {
  self: MindSelfIdentity;
  owner: MindOwnerProfile;
  counts: { people: number; memories: number; inboxUnread: number; proposalsPending: number; conversations: number };
  byDomain?: Record<string, number>;
  byVisibility?: Record<string, number>;
}
export interface MindPerson {
  id: string; displayName: string; relationship: string; notes: string; updatedAt: number;
  identities: { channel: string; externalId: string }[];
}
export interface MindInboxItem {
  id: string; channel: "qq" | "email"; sourceThread: string; senderId: string; senderLabel: string; summary: string; rawExcerpt: string; status: "unread" | "acked" | "dismissed"; createdAt: number; updatedAt: number;
}
export interface ActionProposal {
  id: string; tier: number; action: string; summary: string; payloadJson: string; sourceThread: string; status: "pending" | "approved" | "rejected" | "executed" | "expired"; resultJson: string | null; createdAt: number; decidedAt: number | null;
}
export interface MindConsolidateSemantic {
  status: string; clusters: number; candidates: number; merged: number; superseded: number; forgotten: number; rejected?: number;
}
export interface MindConsolidateResult {
  kind?: string; status: string; expired?: number; dedup?: number; semantic?: MindConsolidateSemantic; profile?: string; ms?: number;
}

export const ENV_TOOLS = new Set(["env_list", "env_status", "env_submit", "env_job_get", "env_job_cancel", "env_close"]);
export const isEnvironmentTool = (name: string) => ENV_TOOLS.has(name);
export const GITHUB_CHOICES = ["issues.opened", "issues.reopened", "issues.closed", "pull_request.opened", "pull_request.reopened", "pull_request.closed", "pull_request.ready_for_review", "release.published", "workflow_run.completed", "push"] as const;
const GH_RESERVED = new Set(["ping", "installation", "installation_repositories", "repository", "github_app_authorization", "meta", "membership", "organization", "org_block", "team", "team_add", "personal_access_token_request", "deployment_protection_rule"]);
export const reservedEvent = (ev: string) => GH_RESERVED.has(ev);
export const validGitHubRule = (r: GitHubRule) => /^[a-z_]{1,40}$/.test(r.event) && !GH_RESERVED.has(r.event) && (r.actions === "*" || (Array.isArray(r.actions) && r.actions.length >= 1 && r.actions.length <= 32 && new Set(r.actions).size === r.actions.length && r.actions.every(a => /^(?:[a-z_]{1,40})?$/.test(a)))) && (!r.subject || r.subject === "any" || r.subject === "issue" || r.subject === "pull_request");
export const isCuaDeviceId = (id: string) => id.length <= 256 && /^(?:android:[a-z0-9][a-z0-9-]{0,47}|relay:[a-z0-9][a-z0-9-]{6,62}[a-z0-9]|direct:(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\]):[0-9]{1,5})$/.test(id);
export const isCuaBridgeToken = (t: string) => t.length >= 32 && t.length <= 256 && /^[A-Za-z0-9._~-]+$/.test(t);

const BJ_MS = 8 * 3600_000;
export const formatBeijingTime = (ms: number) => new Date(ms + BJ_MS).toISOString().slice(0, 16).replace("T", " ");
export function parseMemoryTime(value: string, field = "时间"): number {
  const full = value.length === 10 ? value + " 00:00" : value, ms = Date.parse(full.replace(" ", "T") + ":00+08:00");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(full) || !Number.isFinite(ms) || Number(full.slice(0, 4)) < 1970 || Number(full.slice(0, 4)) > 9998 || formatBeijingTime(ms) !== full) {
    throw new Error(`${field} 的北京时间日期或时分无效；请使用有效的 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（年份 1970～9998）。`);
  }
  return Math.floor(ms / 1000);
}
export function parseValidityTimeMs(value: string, bound: "from" | "until", field = "时间"): number {
  const trimmed = value.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const sec = parseMemoryTime(trimmed, field);
  return dateOnly && bound === "until" ? sec * 1000 + 86_399_999 : sec * 1000;
}
export function formatValidityInput(ms: number | null | undefined, bound: "from" | "until"): string {
  if (ms == null) return "";
  const timeOfDayMs = ((ms + BJ_MS) % 86_400_000 + 86_400_000) % 86_400_000;
  const full = formatBeijingTime(ms);
  if (bound === "from" && timeOfDayMs === 0) return full.slice(0, 10);
  if (bound === "until" && timeOfDayMs === 86_399_999) return full.slice(0, 10);
  return full;
}

export const G = {
  overview: asRec<Overview>(r => isStr(r.commit) && isRec(r.bridge) && isRec(r.model) && isArr(r.threads) && isArr(r.sendRules) && isArr(r.mcp) && isRec(r.configured)),
  health: asRec<HealthReport>(r => isStr(r.overall) && isNum(r.sampledAt) && isRec(r.components)),
  usage: asRec<Usage>(r => isRec(r.summary) && isNum(r.summary.requests) && isArr(r.series) && isArr(r.models) && isArr(r.choices) && isNum(r.bucket)),
  requestsPage: asRec<RequestsPage>(r => isArr(r.requests)),
  requestDetail: asRec<RequestDetail>(r => isRec(r.request) && isStr(r.request.id) && isBool(r.detailAvailable) && (r.tools === undefined || isArr(r.tools))),
  toolDetail: asRec<ToolDetail>(r => isStr(r.id) && isStr(r.name) && isStr(r.status)),
  chatView: asRec<ChatView>(r =>
    isArr(r.messages) &&
    isBool(r.delta) &&
    isNum(r.active) &&
    (r.compacting === undefined || isBool(r.compacting)) &&
    (r.switchCompacting === undefined || isBool(r.switchCompacting)) &&
    (r.lastReset === undefined ||
      r.lastReset === null ||
      (isRec(r.lastReset) && isStr(r.lastReset.label) && isNum(r.lastReset.at) && isNum(r.lastReset.generation))),
  ),
  progress: (v: unknown): v is TurnProgress[] => isArr(v) && v.every(x => isRec(x) && isStr(x.turnId) && isArr(x.steps)),
  turnTrace: asRec<TurnTrace>(r => isStr(r.thread) && isStr(r.turnId) && isArr(r.observations)),
  subagents: (v: unknown): v is SubagentItem[] => isArr(v) && v.every(x => isRec(x) && isStr(x.id) && isStr(x.status)),
  history: asRec<SessionHistory>(r => isArr(r.entries)),
  subagentConv: asRec<SubagentConversation>(r => isArr(r.entries) && isStr(r.status) && isStr(r.summary)),
  settings: asRec<Settings>(r => isRec(r.value) && isRec(r.defaults) && isStr(r.revision)),
  modelView: asRec<ModelView>(r => isStr(r.revision) && isRec(r.current) && isArr(r.providers) && isRec(r.codex)),
  mindMemoryList: asRec<MindMemoryList>(r => isArr(r.items) && isNum(r.total) && isNum(r.page) && isNum(r.limit)),
  skills: asRec<{ skills: SkillSummary[] }>(r => isArr(r.skills)),
  skill: asRec<SkillDetail>(r => isStr(r.name) && isStr(r.body) && isRec(r.files)),
  schedules: (v: unknown): v is Schedule[] => isArr(v) && v.every(x => isRec(x) && isStr(x.id) && isStr(x.name)),
  sources: asRec<Sources>(r => isArr(r.sources) && isRec(r.github) && isRec(r.watch) && isArr(r.runs)),
  events: asRec<{ events: AuditEvent[]; next?: number }>(r => isArr(r.events)),
  toolPolicy: asRec<ToolPolicySnapshot>(r => isRec(r.value) && isRec(r.defaults) && isStr(r.revision) && isArr(r.domains) && isArr(r.categories) && isArr(r.catalog)),
  ops: asRec<OpsSnapshot>(r => isRec(r.value) && isStr(r.revision)),
  alerts: asRec<{ alerts: AlertItem[]; next?: string }>(r => isArr(r.alerts)),
  deliveries: asRec<{ deliveries: DeliveryItem[]; next?: string }>(r => isArr(r.deliveries)),
  diagLogs: asRec<{ logs: DiagLog[]; next?: number }>(r => isArr(r.logs)),
  workspace: asRec<WorkspaceSummary>(r => isStr(r.container) && isRec(r.scratch) && isRec(r.objects) && isArr(r.objects.files)),
  workspaceResources: asRec<WorkspaceResourcesResponse>(r => isStr(r.assignedSandboxId) && isNum(r.capacity) && isArr(r.resources)),
  mcpServers: asRec<{ servers: McpServerRecord[] }>(r => isArr(r.servers)),
  agentPeers: asRec<{ endpoint: string; peers: AgentPeerRecord[] }>(r => isStr(r.endpoint) && isArr(r.peers)),
  agentPeerResult: asRec<{ peer: AgentPeerRecord; endpoint: string; token?: string; config?: string }>(r => isRec(r.peer) && isStr(r.endpoint) && optStr(r.token) && optStr(r.config)),
  cuaDir: asRec<CuaDirectory>(r => isStr(r.revision) && isArr(r.devices)),
  mailSettings: asRec<MailSettings>(r => isStr(r.domain) && isBool(r.configured) && isArr(r.addresses)),
  mailPage: asRec<MailPage>(r => isArr(r.messages)),
  mailDetail: asRec<MailDetail>(r => isRec(r.message) && isStr(r.text) && isArr(r.attachments)),
  mailSummary: asRec<MailSummary>(r => isStr(r.id) && isStr(r.status)),
  skillRuntime: asRec<SkillRuntimeOverview>(r => isArr(r.skills)),
  cfStatus: asRec<{ available: boolean; domain?: string | null; scopes: string[]; reauth?: boolean }>(r => isBool(r.available) && isArr(r.scopes)),
  cfChanges: (v: unknown): v is { id: string; domain: string; account: string; status: string; change: Record<string, unknown> }[] => isArr(v),
  ghStart: asRec<{ url: string; installationUrl?: string }>(r => isStr(r.url) && optStr(r.installationUrl)),
  ghResult: asRec<{ state: string; code: string }>(r => isStr(r.state) && r.state.length <= 100 && isStr(r.code) && r.code.length <= 512),
  liveTicket: asRec<AdminLiveTicket>(r => isStr(r.ticket) && isNum(r.expiresAt)),
  liveNotice: asRec<AdminLiveNotice>(r => r.type === "invalidate" && isArr(r.topics) && r.topics.length > 0 && r.topics.every(t => t === "chat" || t === "subagents" || t === "usage" || t === "health" || t === "alert") && (r.thread === undefined || isStr(r.thread)) && (r.actor === undefined || isStr(r.actor)) && isNum(r.at)),
  mindOverview: asRec<MindOverview>(r => isRec(r.self) && isRec(r.owner) && isRec(r.counts)),
  mindPeople: asRec<{ people: MindPerson[] }>(r => isArr(r.people)),
  mindInbox: asRec<{ items: MindInboxItem[] }>(r => isArr(r.items) && r.items.every(i => isRec(i) && isStr(i.id) && isStr(i.summary) && isStr(i.status))),
  proposals: asRec<{ proposals: ActionProposal[] }>(r => isArr(r.proposals) && r.proposals.every(p => isRec(p) && isStr(p.id) && isStr(p.action) && isStr(p.summary) && isStr(p.status))),
  mindConsolidate: asRec<MindConsolidateResult>(r => isStr(r.status) && optStr(r.profile) && optNum(r.expired) && optNum(r.dedup) && (r.semantic === undefined || (isRec(r.semantic) && isStr(r.semantic.status) && isNum(r.semantic.forgotten)))),
  anyRec: asRec<Record<string, unknown>>(() => true),
};
