import { Type, type Static } from "typebox";

export const SANDBOX_BASE_IDLE_MS = 3 * 60 * 1000;
export const DEFAULT_KEEPALIVE_IDLE_MS = 10 * 60 * 1000;
export const DEFAULT_KEEPALIVE_ACTIVE_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_KEEPALIVE_MIN_RECENT_OPS = 2;
export const DEFAULT_KEEPALIVE_MAX_CONSECUTIVE_EXTENSIONS = 4;
export const DEFAULT_KEEPALIVE_MAX_EXTRA_RUNTIME_MS = 30 * 60 * 1000;

export const DEFAULT_PREWARM_IDLE_MS = 2 * 60 * 1000;
export const DEFAULT_PREWARM_CREDENTIAL_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_PREWARM_MAX_CONCURRENCY = 1;
export const DEFAULT_PREWARM_COOLDOWN_MS = 60 * 1000;
export const DEFAULT_PREWARM_MAX_EXTRA_RUNTIME_MS = 15 * 60 * 1000;
export const DEFAULT_PREWARM_RECENT_WINDOW_MS = 15 * 60 * 1000;

export const LIFECYCLE_BUDGET_WINDOW_MS = 60 * 60 * 1000;
const FIRST_OP_TURN_GAP_MS = 30 * 1000;
const MAX_RECENT_OPS = 64;
const MAX_BUDGET_ENTRIES = 64;
const MAX_FIRST_OP_SAMPLES = 128;

export const SandboxStorageScopeSchema = Type.Union([Type.Literal("all"), Type.Literal("layerfs")]);
export type SandboxStorageScope = Static<typeof SandboxStorageScopeSchema>;

export const SandboxKeepalivePolicySchema = Type.Object({
  enabled: Type.Boolean(),
  idleMs: Type.Integer({ minimum: SANDBOX_BASE_IDLE_MS, maximum: 1_800_000 }),
  activeWindowMs: Type.Integer({ minimum: 60_000, maximum: 3_600_000 }),
  minRecentOps: Type.Integer({ minimum: 1, maximum: 20 }),
  maxConsecutiveExtensions: Type.Integer({ minimum: 1, maximum: 20 }),
  maxExtraRuntimeMs: Type.Integer({ minimum: 60_000, maximum: 7_200_000 }),
  storageScope: SandboxStorageScopeSchema,
}, { additionalProperties: false });
export type SandboxKeepalivePolicy = Static<typeof SandboxKeepalivePolicySchema>;

export const SandboxPrewarmPolicySchema = Type.Object({
  enabled: Type.Boolean(),
  idleMs: Type.Integer({ minimum: 30_000, maximum: 300_000 }),
  credentialTtlMs: Type.Integer({ minimum: 180_000, maximum: 7_200_000 }),
  maxConcurrency: Type.Integer({ minimum: 1, maximum: 4 }),
  cooldownMs: Type.Integer({ minimum: 5_000, maximum: 900_000 }),
  maxExtraRuntimeMs: Type.Integer({ minimum: 60_000, maximum: 3_600_000 }),
  recentWindowMs: Type.Integer({ minimum: 60_000, maximum: 3_600_000 }),
  storageScope: SandboxStorageScopeSchema,
}, { additionalProperties: false });
export type SandboxPrewarmPolicy = Static<typeof SandboxPrewarmPolicySchema>;

export const SandboxScratchInstanceSchema = Type.Union([Type.Literal("lite"), Type.Literal("basic")]);
export type SandboxScratchInstance = Static<typeof SandboxScratchInstanceSchema>;

export const SandboxLifecyclePolicySchema = Type.Object({
  keepalive: SandboxKeepalivePolicySchema,
  prewarm: SandboxPrewarmPolicySchema,
  inlineCommit: Type.Optional(Type.Boolean()),
  scratchInstance: Type.Optional(SandboxScratchInstanceSchema),
}, { additionalProperties: false });
export type SandboxLifecyclePolicy = Static<typeof SandboxLifecyclePolicySchema>;

export type SandboxPolicyEnv = {
  SANDBOX_KEEPALIVE_ENABLED?: string;
  SANDBOX_PREWARM_ENABLED?: string;
  SANDBOX_INLINE_COMMIT?: string;
  SANDBOX_SCRATCH_INSTANCE?: string;
};

export function defaultSandboxInlineCommit(env: Pick<SandboxPolicyEnv, "SANDBOX_INLINE_COMMIT"> = {}): boolean {
  return env.SANDBOX_INLINE_COMMIT !== "0" && env.SANDBOX_INLINE_COMMIT !== "false";
}

export function defaultSandboxScratchInstance(env: Pick<SandboxPolicyEnv, "SANDBOX_SCRATCH_INSTANCE"> = {}): SandboxScratchInstance {
  return env.SANDBOX_SCRATCH_INSTANCE === "basic" ? "basic" : "lite";
}

export function effectiveSandboxInlineCommit(
  policy: Pick<SandboxLifecyclePolicy, "inlineCommit"> | undefined,
  env?: Pick<SandboxPolicyEnv, "SANDBOX_INLINE_COMMIT">,
): boolean {
  return policy?.inlineCommit ?? defaultSandboxInlineCommit(env);
}

export function effectiveSandboxScratchInstance(
  policy: Pick<SandboxLifecyclePolicy, "scratchInstance"> | undefined,
  env?: Pick<SandboxPolicyEnv, "SANDBOX_SCRATCH_INSTANCE">,
): SandboxScratchInstance {
  return policy?.scratchInstance ?? defaultSandboxScratchInstance(env);
}

export function defaultSandboxLifecyclePolicy(
  env: SandboxPolicyEnv = {},
): SandboxLifecyclePolicy {
  return {
    keepalive: {
      enabled: env.SANDBOX_KEEPALIVE_ENABLED === "true" || env.SANDBOX_KEEPALIVE_ENABLED === "1",
      idleMs: DEFAULT_KEEPALIVE_IDLE_MS,
      activeWindowMs: DEFAULT_KEEPALIVE_ACTIVE_WINDOW_MS,
      minRecentOps: DEFAULT_KEEPALIVE_MIN_RECENT_OPS,
      maxConsecutiveExtensions: DEFAULT_KEEPALIVE_MAX_CONSECUTIVE_EXTENSIONS,
      maxExtraRuntimeMs: DEFAULT_KEEPALIVE_MAX_EXTRA_RUNTIME_MS,
      storageScope: "all",
    },
    prewarm: {
      enabled: env.SANDBOX_PREWARM_ENABLED === "true" || env.SANDBOX_PREWARM_ENABLED === "1",
      idleMs: DEFAULT_PREWARM_IDLE_MS,
      credentialTtlMs: DEFAULT_PREWARM_CREDENTIAL_TTL_MS,
      maxConcurrency: DEFAULT_PREWARM_MAX_CONCURRENCY,
      cooldownMs: DEFAULT_PREWARM_COOLDOWN_MS,
      maxExtraRuntimeMs: DEFAULT_PREWARM_MAX_EXTRA_RUNTIME_MS,
      recentWindowMs: DEFAULT_PREWARM_RECENT_WINDOW_MS,
      storageScope: "all",
    },
    inlineCommit: defaultSandboxInlineCommit(env),
    scratchInstance: defaultSandboxScratchInstance(env),
  };
}

export type RuntimePhase = "stopped" | "unavailable" | "running_base" | "running_keepalive" | "running_prewarmed";

export type ActiveContainerEpisode = {
  origin: "demand" | "prewarm";
  bootedAt: number;
  lastOpAt: number | null;
  appliedIdleMs: number;
  lastTimeoutSetAt: number;
  extensionCount: number;
  extraKeepaliveMs: number;
  prewarmWaitMs: number;
  lastTurnKey?: string;
};

export type BudgetEntry = { at: number; ms: number };

export type SandboxLifecycleMetrics = {
  containerActiveMs: number;
  workspaceOpCount: number;
  coldStartCount: number;
  warmHitCount: number;
  workspaceErrorCount: number;
  keepaliveArmedCount: number;
  keepaliveHitCount: number;
  keepaliveCappedCount: number;
  keepaliveExtraMs: number;
  prewarmAttempts: number;
  prewarmCoalesced: number;
  prewarmHits: number;
  prewarmWasted: number;
  prewarmFailures: number;
  prewarmSkippedCooldown: number;
  prewarmSkippedBudget: number;
  prewarmExtraMs: number;
  lastFirstOpMs: number | null;
};

export type SandboxLifecycleState = {
  recentOpAt: number[];
  episode: ActiveContainerEpisode | null;
  keepaliveBudgetWindow: BudgetEntry[];
  prewarmBudgetWindow: BudgetEntry[];
  lastPrewarmAttemptAt: number | null;
  lastPrewarmFailedAt: number | null;
  lastPrewarmWastedAt: number | null;
  firstOpSamplesMs: number[];
  metrics: SandboxLifecycleMetrics;
};

export function emptyLifecycleState(): SandboxLifecycleState {
  return {
    recentOpAt: [],
    episode: null,
    keepaliveBudgetWindow: [],
    prewarmBudgetWindow: [],
    lastPrewarmAttemptAt: null,
    lastPrewarmFailedAt: null,
    lastPrewarmWastedAt: null,
    firstOpSamplesMs: [],
    metrics: {
      containerActiveMs: 0,
      workspaceOpCount: 0,
      coldStartCount: 0,
      warmHitCount: 0,
      workspaceErrorCount: 0,
      keepaliveArmedCount: 0,
      keepaliveHitCount: 0,
      keepaliveCappedCount: 0,
      keepaliveExtraMs: 0,
      prewarmAttempts: 0,
      prewarmCoalesced: 0,
      prewarmHits: 0,
      prewarmWasted: 0,
      prewarmFailures: 0,
      prewarmSkippedCooldown: 0,
      prewarmSkippedBudget: 0,
      prewarmExtraMs: 0,
      lastFirstOpMs: null,
    },
  };
}

export function cloneLifecycleState(raw?: Partial<SandboxLifecycleState> | null): SandboxLifecycleState {
  const base = emptyLifecycleState();
  if (!raw) return base;
  return {
    recentOpAt: Array.isArray(raw.recentOpAt) ? raw.recentOpAt.filter(n => typeof n === "number" && Number.isFinite(n)).slice(-MAX_RECENT_OPS) : [],
    episode: raw.episode ? { ...raw.episode } : null,
    keepaliveBudgetWindow: Array.isArray(raw.keepaliveBudgetWindow) ? raw.keepaliveBudgetWindow.slice(-MAX_BUDGET_ENTRIES) : [],
    prewarmBudgetWindow: Array.isArray(raw.prewarmBudgetWindow) ? raw.prewarmBudgetWindow.slice(-MAX_BUDGET_ENTRIES) : [],
    lastPrewarmAttemptAt: typeof raw.lastPrewarmAttemptAt === "number" ? raw.lastPrewarmAttemptAt : null,
    lastPrewarmFailedAt: typeof raw.lastPrewarmFailedAt === "number" ? raw.lastPrewarmFailedAt : null,
    lastPrewarmWastedAt: typeof raw.lastPrewarmWastedAt === "number" ? raw.lastPrewarmWastedAt : null,
    firstOpSamplesMs: Array.isArray(raw.firstOpSamplesMs) ? raw.firstOpSamplesMs.filter(n => typeof n === "number" && Number.isFinite(n) && n >= 0).slice(-MAX_FIRST_OP_SAMPLES) : [],
    metrics: { ...base.metrics, ...(raw.metrics ?? {}) },
  };
}

function pruneBudgetWindow(entries: BudgetEntry[], now: number): BudgetEntry[] {
  const floor = now - LIFECYCLE_BUDGET_WINDOW_MS;
  return entries.filter(e => e.at >= floor && e.ms > 0).slice(-MAX_BUDGET_ENTRIES);
}

function pushBudgetEntry(entries: BudgetEntry[], at: number, ms: number): BudgetEntry[] {
  const pruned = pruneBudgetWindow(entries, at);
  if (ms <= 0) return pruned;
  pruned.push({ at, ms });
  return pruned.slice(-MAX_BUDGET_ENTRIES);
}

function sumBudgetWindow(entries: readonly BudgetEntry[], now: number): number {
  const floor = now - LIFECYCLE_BUDGET_WINDOW_MS;
  let total = 0;
  for (const e of entries) if (e.at >= floor && e.ms > 0) total += e.ms;
  return total;
}

/** 返回当前容器运行周期的绝对空闲到期时间戳（毫秒）。 */
export function episodeIdleDeadline(episode: ActiveContainerEpisode | null): number | null {
  if (!episode) return null;
  return (episode.lastOpAt ?? episode.bootedAt) + episode.appliedIdleMs;
}

/** 计算当前运行中容器已进入保温延长期（超过 3 分钟基线）的实时增量毫秒数。 */
export function liveEpisodeKeepaliveTailMs(episode: ActiveContainerEpisode | null, now: number): number {
  if (!episode || episode.lastOpAt === null || episode.appliedIdleMs <= SANDBOX_BASE_IDLE_MS) return 0;
  const baseDeadline = episode.lastOpAt + SANDBOX_BASE_IDLE_MS;
  const maxDeadline = episode.lastOpAt + episode.appliedIdleMs;
  return Math.max(0, Math.min(now, maxDeadline) - baseDeadline);
}

/** 计算当前尚未消费的预启动容器已占用的实时毫秒数。 */
export function liveEpisodePrewarmMs(episode: ActiveContainerEpisode | null, now: number): number {
  if (!episode || episode.origin !== "prewarm" || episode.lastOpAt !== null) return 0;
  return liveEpisodeActiveMs(episode, now);
}

function boundedEpisodeEndAt(episode: ActiveContainerEpisode, now: number): number {
  const anchor = episode.lastOpAt ?? episode.bootedAt;
  const maxEnd = anchor + episode.appliedIdleMs;
  return Math.max(anchor, Math.min(now, maxEnd));
}

export function liveEpisodeActiveMs(episode: ActiveContainerEpisode | null, now: number): number {
  if (!episode) return 0;
  return Math.max(0, boundedEpisodeEndAt(episode, now) - episode.bootedAt);
}

export function settleEpisodeOnStop(
  state: SandboxLifecycleState,
  now: number,
  reason: "explicit_stop" | "observed_stopped",
): boolean {
  const ep = state.episode;
  if (!ep) return false;
  const endedAt = boundedEpisodeEndAt(ep, now);
  const activeMs = Math.max(0, endedAt - ep.bootedAt);
  state.metrics.containerActiveMs += activeMs;
  if (ep.origin === "prewarm" && ep.lastOpAt === null) {
    state.metrics.prewarmWasted += 1;
    state.metrics.prewarmExtraMs += activeMs;
    state.lastPrewarmWastedAt = endedAt;
    state.prewarmBudgetWindow = pushBudgetEntry(state.prewarmBudgetWindow, endedAt, activeMs);
  } else if (ep.lastOpAt !== null && ep.appliedIdleMs > SANDBOX_BASE_IDLE_MS) {
    const tailMs = Math.max(0, endedAt - (ep.lastOpAt + SANDBOX_BASE_IDLE_MS));
    if (tailMs > 0) {
      state.metrics.keepaliveExtraMs += tailMs;
      state.keepaliveBudgetWindow = pushBudgetEntry(state.keepaliveBudgetWindow, endedAt, tailMs);
    }
  }
  void reason;
  state.episode = null;
  return true;
}

export type KeepaliveDecision = {
  idleMs: number;
  extended: boolean;
  reason: "disabled" | "storage_scope" | "not_active" | "capped_extensions" | "capped_extra_runtime" | "active";
};

export function evaluateKeepalive(
  state: SandboxLifecycleState,
  policy: SandboxLifecyclePolicy,
  storageMode: "scratch" | "layerfs",
  now: number,
): KeepaliveDecision {
  const ka = policy.keepalive;
  if (!ka.enabled) return { idleMs: SANDBOX_BASE_IDLE_MS, extended: false, reason: "disabled" };
  if (ka.storageScope === "layerfs" && storageMode !== "layerfs") {
    return { idleMs: SANDBOX_BASE_IDLE_MS, extended: false, reason: "storage_scope" };
  }
  const windowFloor = now - ka.activeWindowMs;
  const recentOpsIncludingCurrent = state.recentOpAt.filter(t => t >= windowFloor && t <= now).length + 1;
  if (recentOpsIncludingCurrent < ka.minRecentOps) {
    return { idleMs: SANDBOX_BASE_IDLE_MS, extended: false, reason: "not_active" };
  }

  const ep = state.episode;
  const crossedBaseIdle = Boolean(ep && ep.lastOpAt !== null && ep.appliedIdleMs > SANDBOX_BASE_IDLE_MS && now > ep.lastOpAt + SANDBOX_BASE_IDLE_MS);
  const nextExtensions = !ep || ep.extensionCount === 0
    ? 1
    : ep.extensionCount + (crossedBaseIdle || ep.appliedIdleMs <= SANDBOX_BASE_IDLE_MS ? 1 : 0);
  if (nextExtensions > ka.maxConsecutiveExtensions) {
    return { idleMs: SANDBOX_BASE_IDLE_MS, extended: false, reason: "capped_extensions" };
  }

  const pendingTail = liveEpisodeKeepaliveTailMs(ep, now);
  const usedExtraMs = sumBudgetWindow(state.keepaliveBudgetWindow, now) + pendingTail;
  const remainingExtraMs = ka.maxExtraRuntimeMs - usedExtraMs;
  if (remainingExtraMs < 60_000) {
    return { idleMs: SANDBOX_BASE_IDLE_MS, extended: false, reason: "capped_extra_runtime" };
  }

  const desiredExtraMs = Math.max(0, ka.idleMs - SANDBOX_BASE_IDLE_MS);
  const grantedIdleMs = Math.max(SANDBOX_BASE_IDLE_MS, Math.min(ka.idleMs, SANDBOX_BASE_IDLE_MS + Math.min(desiredExtraMs, remainingExtraMs)));
  if (grantedIdleMs <= SANDBOX_BASE_IDLE_MS) {
    return { idleMs: SANDBOX_BASE_IDLE_MS, extended: false, reason: "capped_extra_runtime" };
  }
  return { idleMs: grantedIdleMs, extended: true, reason: "active" };
}

export type PrewarmEligibility =
  | { allowed: true; idleMs: number; credentialTtlMs: number }
  | { allowed: false; reason: "disabled" | "storage_scope" | "cooldown" | "budget" };

export function evaluatePrewarmEligibility(
  state: SandboxLifecycleState,
  policy: SandboxLifecyclePolicy,
  storageMode: "scratch" | "layerfs",
  now: number,
): PrewarmEligibility {
  const pw = policy.prewarm;
  if (!pw.enabled) return { allowed: false, reason: "disabled" };
  if (pw.storageScope === "layerfs" && storageMode !== "layerfs") {
    return { allowed: false, reason: "storage_scope" };
  }
  const latestNegativeAt = Math.max(state.lastPrewarmFailedAt ?? 0, state.lastPrewarmWastedAt ?? 0);
  if (latestNegativeAt > 0 && now - latestNegativeAt < pw.cooldownMs) {
    return { allowed: false, reason: "cooldown" };
  }
  const usedPrewarmMs = sumBudgetWindow(state.prewarmBudgetWindow, now) + liveEpisodePrewarmMs(state.episode, now);
  if (usedPrewarmMs >= pw.maxExtraRuntimeMs) {
    return { allowed: false, reason: "budget" };
  }
  return {
    allowed: true,
    idleMs: Math.max(30_000, Math.min(300_000, pw.idleMs)),
    credentialTtlMs: Math.max(180_000, Math.min(2 * 3600_000, pw.credentialTtlMs)),
  };
}

function newEpisode(origin: ActiveContainerEpisode["origin"], idleMs: number, now: number): ActiveContainerEpisode {
  return {
    origin,
    bootedAt: now,
    lastOpAt: null,
    appliedIdleMs: idleMs,
    lastTimeoutSetAt: now,
    extensionCount: 0,
    extraKeepaliveMs: 0,
    prewarmWaitMs: 0,
  };
}

export function recordContainerStart(
  state: SandboxLifecycleState,
  idleMs: number,
  now: number,
  preservePrewarm = true,
): void {
  if (preservePrewarm && state.episode?.origin === "prewarm" && state.episode.lastOpAt === null) return;
  settleEpisodeOnStop(state, now, "observed_stopped");
  state.metrics.coldStartCount += 1;
  state.episode = newEpisode("demand", idleMs, now);
}

export function recordDemandActivity(state: SandboxLifecycleState, now: number): boolean {
  const ep = state.episode;
  if (!ep || ep.origin !== "demand") return false;
  if (ep.lastOpAt === null) {
    ep.lastOpAt = now;
    return true;
  }
  if (ep.appliedIdleMs <= SANDBOX_BASE_IDLE_MS) {
    const next = Math.max(ep.lastOpAt, now);
    if (ep.lastOpAt === next) return false;
    ep.lastOpAt = next;
    return true;
  }
  if (now <= ep.lastOpAt) return false;
  const baseDeadline = ep.lastOpAt + SANDBOX_BASE_IDLE_MS;
  const maxDeadline = ep.lastOpAt + ep.appliedIdleMs;
  if (now + SANDBOX_BASE_IDLE_MS <= maxDeadline) return false;
  const tailMs = Math.max(0, Math.min(now, maxDeadline) - baseDeadline);
  if (tailMs > 0) {
    ep.extraKeepaliveMs += tailMs;
    state.metrics.keepaliveExtraMs += tailMs;
    state.keepaliveBudgetWindow = pushBudgetEntry(state.keepaliveBudgetWindow, now, tailMs);
  }
  ep.lastOpAt = now;
  ep.appliedIdleMs = SANDBOX_BASE_IDLE_MS;
  ep.lastTimeoutSetAt = now;
  return true;
}

export function beginPrewarmEpisode(state: SandboxLifecycleState, idleMs: number, now: number): void {
  state.lastPrewarmAttemptAt = now;
  state.metrics.prewarmAttempts += 1;
  state.episode = newEpisode("prewarm", idleMs, now);
}

export function recordPrewarmFailure(state: SandboxLifecycleState, now: number): void {
  state.metrics.prewarmFailures += 1;
  state.lastPrewarmFailedAt = now;
  if (state.episode?.origin === "prewarm" && state.episode.lastOpAt === null) {
    const elapsed = Math.max(0, now - state.episode.bootedAt);
    state.metrics.containerActiveMs += elapsed;
    state.metrics.prewarmExtraMs += elapsed;
    state.prewarmBudgetWindow = pushBudgetEntry(state.prewarmBudgetWindow, now, elapsed);
    state.episode = null;
  }
}

export type WorkspaceOpTransition = {
  wasColdStart: boolean;
  wasPrewarmHit: boolean;
  wasKeepaliveHit: boolean;
  isFirstOp: boolean;
};

export function recordWorkspaceOpBegin(
  state: SandboxLifecycleState,
  opts: {
    now: number;
    coldBoot: boolean;
    containerRunning?: boolean;
    keepalive: KeepaliveDecision;
    turnId?: string;
    turnFirst?: boolean;
  },
): WorkspaceOpTransition {
  const { now, coldBoot, containerRunning = true, keepalive, turnId, turnFirst } = opts;
  state.metrics.workspaceOpCount += 1;
  if (!containerRunning) settleEpisodeOnStop(state, now, "observed_stopped");

  const ep = state.episode;
  const prevTurnKey = ep?.lastTurnKey;
  const wasPrewarmHit = !coldBoot && ep?.origin === "prewarm" && ep.lastOpAt === null;
  const prevLastOpAt = ep?.lastOpAt ?? null;
  const prevAppliedIdleMs = ep?.appliedIdleMs ?? SANDBOX_BASE_IDLE_MS;
  const wasKeepaliveHit = !coldBoot && !wasPrewarmHit && prevLastOpAt !== null && prevAppliedIdleMs > SANDBOX_BASE_IDLE_MS && now > prevLastOpAt + SANDBOX_BASE_IDLE_MS;

  if (coldBoot) {
    const adoptedDemand = containerRunning && ep?.origin === "demand" && ep.lastOpAt === null;
    if (!adoptedDemand) settleEpisodeOnStop(state, now, "observed_stopped");
    if (containerRunning && !adoptedDemand) state.metrics.coldStartCount += 1;
    if (containerRunning) {
      const demand = state.episode ??= newEpisode("demand", keepalive.idleMs, now);
      demand.lastOpAt = now;
      demand.appliedIdleMs = keepalive.idleMs;
      demand.lastTimeoutSetAt = now;
      demand.extensionCount = keepalive.extended ? 1 : 0;
    }
    if (keepalive.extended) state.metrics.keepaliveArmedCount += 1;
    else if (keepalive.reason === "capped_extensions" || keepalive.reason === "capped_extra_runtime") state.metrics.keepaliveCappedCount += 1;
  } else if (wasPrewarmHit && ep) {
    state.metrics.prewarmHits += 1;
    state.metrics.warmHitCount += 1;
    const prewarmWaitMs = Math.max(0, now - ep.bootedAt);
    state.metrics.prewarmExtraMs += prewarmWaitMs;
    state.prewarmBudgetWindow = pushBudgetEntry(state.prewarmBudgetWindow, now, prewarmWaitMs);
    ep.lastOpAt = now;
    ep.prewarmWaitMs = prewarmWaitMs;
    ep.appliedIdleMs = keepalive.idleMs;
    ep.lastTimeoutSetAt = now;
    ep.extensionCount = keepalive.extended ? 1 : 0;
    if (turnId) ep.lastTurnKey = turnId;
    if (keepalive.extended) state.metrics.keepaliveArmedCount += 1;
    else if (keepalive.reason === "capped_extensions" || keepalive.reason === "capped_extra_runtime") state.metrics.keepaliveCappedCount += 1;
  } else if (ep) {
    state.metrics.warmHitCount += 1;
    if (wasKeepaliveHit && prevLastOpAt !== null) {
      state.metrics.keepaliveHitCount += 1;
      const tailMs = Math.max(0, Math.min(prevAppliedIdleMs - SANDBOX_BASE_IDLE_MS, now - (prevLastOpAt + SANDBOX_BASE_IDLE_MS)));
      if (tailMs > 0) {
        ep.extraKeepaliveMs += tailMs;
        state.metrics.keepaliveExtraMs += tailMs;
        state.keepaliveBudgetWindow = pushBudgetEntry(state.keepaliveBudgetWindow, now, tailMs);
      }
      if (keepalive.extended) ep.extensionCount += 1;
    } else if (keepalive.extended && ep.extensionCount === 0) {
      ep.extensionCount = 1;
    }
    if (keepalive.extended && (ep.appliedIdleMs <= SANDBOX_BASE_IDLE_MS || wasKeepaliveHit)) {
      state.metrics.keepaliveArmedCount += 1;
    } else if (keepalive.reason === "capped_extensions" || keepalive.reason === "capped_extra_runtime") {
      state.metrics.keepaliveCappedCount += 1;
    }
    ep.lastOpAt = now;
    ep.appliedIdleMs = keepalive.idleMs;
    ep.lastTimeoutSetAt = now;
    if (turnId) ep.lastTurnKey = turnId;
  } else {
    state.metrics.warmHitCount += 1;
    if (containerRunning) {
      state.episode = newEpisode("demand", keepalive.idleMs, now);
      state.episode.lastOpAt = now;
      state.episode.extensionCount = keepalive.extended ? 1 : 0;
    }
  }

  state.recentOpAt.push(now);
  if (state.recentOpAt.length > MAX_RECENT_OPS) state.recentOpAt = state.recentOpAt.slice(-MAX_RECENT_OPS);

  const isNewTurnForSandbox = turnId !== undefined ? (prevLastOpAt === null || prevTurnKey !== turnId) : false;
  const isFirstOp = turnFirst !== undefined
    ? Boolean(turnFirst || coldBoot || wasPrewarmHit || isNewTurnForSandbox)
    : turnId !== undefined
      ? Boolean(coldBoot || wasPrewarmHit || prevLastOpAt === null || prevTurnKey !== turnId)
      : Boolean(coldBoot || wasPrewarmHit || prevLastOpAt === null || now - prevLastOpAt >= FIRST_OP_TURN_GAP_MS);
  if (state.episode && turnId) state.episode.lastTurnKey = turnId;
  return { wasColdStart: coldBoot, wasPrewarmHit, wasKeepaliveHit, isFirstOp };
}

export function recordWorkspaceOpEnd(
  state: SandboxLifecycleState,
  opts: { finishedAt: number; durationMs: number; isFirstOp: boolean; failed: boolean; turnId?: string },
): void {
  const ep = state.episode;
  if (ep?.origin === "demand" && ep.lastOpAt === null) {
    ep.lastOpAt = opts.finishedAt;
    ep.extensionCount = ep.appliedIdleMs > SANDBOX_BASE_IDLE_MS ? 1 : 0;
    if (opts.turnId) ep.lastTurnKey = opts.turnId;
  } else if (ep && ep.lastOpAt !== null) {
    ep.lastOpAt = Math.max(ep.lastOpAt, opts.finishedAt);
  }
  if (opts.failed) {
    state.metrics.workspaceErrorCount += 1;
  }
  if (opts.isFirstOp && !opts.failed && Number.isFinite(opts.durationMs) && opts.durationMs >= 0) {
    const rounded = Math.round(opts.durationMs);
    state.metrics.lastFirstOpMs = rounded;
    state.firstOpSamplesMs.push(rounded);
    if (state.firstOpSamplesMs.length > MAX_FIRST_OP_SAMPLES) {
      state.firstOpSamplesMs = state.firstOpSamplesMs.slice(-MAX_FIRST_OP_SAMPLES);
    }
  }
}

export function percentileMs(samples: readonly number[], quantile: number): number | null {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1));
  return sorted[idx]!;
}

export type SandboxLifecycleSnapshot = {
  phase: RuntimePhase;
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
  totalContainerSeconds: number;
  extraContainerSeconds: number;
  firstOpCount: number;
  lastFirstOpMs: number | null;
  firstOpP50Ms: number | null;
  firstOpP95Ms: number | null;
};

export function buildLifecycleSnapshot(
  state: SandboxLifecycleState,
  policy: SandboxLifecyclePolicy,
  opts: { containerAvailable: boolean; containerRunning: boolean; now: number },
): SandboxLifecycleSnapshot {
  const { containerAvailable, containerRunning, now } = opts;
  const ep = containerAvailable && containerRunning ? state.episode : null;
  let phase: RuntimePhase;
  let keepaliveActive = false;
  let keepaliveArmed = false;
  let prewarmedPending = false;
  let idleTimeoutMs: number | null = null;
  let baseExpiresAt: number | null = null;
  let idleExpiresAt: number | null = null;

  if (!containerAvailable) {
    phase = "unavailable";
  } else if (!containerRunning) {
    phase = "stopped";
  } else if (ep?.origin === "prewarm" && ep.lastOpAt === null) {
    phase = "running_prewarmed";
    prewarmedPending = true;
    idleTimeoutMs = ep.appliedIdleMs;
    idleExpiresAt = episodeIdleDeadline(ep);
  } else if (ep && ep.lastOpAt !== null) {
    idleTimeoutMs = ep.appliedIdleMs;
    baseExpiresAt = ep.lastOpAt + SANDBOX_BASE_IDLE_MS;
    idleExpiresAt = episodeIdleDeadline(ep);
    keepaliveArmed = ep.appliedIdleMs > SANDBOX_BASE_IDLE_MS;
    keepaliveActive = keepaliveArmed && now > baseExpiresAt;
    phase = keepaliveActive ? "running_keepalive" : "running_base";
  } else {
    phase = "running_base";
    idleTimeoutMs = ep?.appliedIdleMs ?? SANDBOX_BASE_IDLE_MS;
    idleExpiresAt = episodeIdleDeadline(ep);
  }

  const liveKaMs = liveEpisodeKeepaliveTailMs(ep, now);
  const livePwMs = liveEpisodePrewarmMs(ep, now);
  const totalKeepaliveMs = state.metrics.keepaliveExtraMs + liveKaMs;
  const totalPrewarmMs = state.metrics.prewarmExtraMs + livePwMs;
  const roundSec = (ms: number) => Math.round(ms / 100) / 10;
  const roundRate = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10_000) / 10_000 : 0);

  const settledPrewarms = state.metrics.prewarmHits + state.metrics.prewarmWasted;
  const recentActiveOps = state.recentOpAt.filter(t => t >= now - policy.keepalive.activeWindowMs && t <= now).length;

  return {
    phase,
    keepaliveActive,
    keepaliveArmed,
    prewarmedPending,
    idleTimeoutMs,
    baseExpiresAt,
    idleExpiresAt,
    recentActiveOps,
    workspaceOpCount: state.metrics.workspaceOpCount,
    coldStartCount: state.metrics.coldStartCount,
    coldStartRatio: roundRate(state.metrics.coldStartCount, state.metrics.workspaceOpCount),
    warmHitCount: state.metrics.warmHitCount,
    workspaceErrorCount: state.metrics.workspaceErrorCount,
    workspaceErrorRate: roundRate(state.metrics.workspaceErrorCount, state.metrics.workspaceOpCount),
    keepaliveArmedCount: state.metrics.keepaliveArmedCount,
    keepaliveHitCount: state.metrics.keepaliveHitCount,
    keepaliveCappedCount: state.metrics.keepaliveCappedCount,
    keepaliveExtraSec: roundSec(totalKeepaliveMs),
    prewarmAttempts: state.metrics.prewarmAttempts,
    prewarmCoalesced: state.metrics.prewarmCoalesced,
    prewarmHits: state.metrics.prewarmHits,
    prewarmWasted: state.metrics.prewarmWasted,
    prewarmFailures: state.metrics.prewarmFailures,
    prewarmErrorRate: roundRate(state.metrics.prewarmFailures, state.metrics.prewarmAttempts),
    prewarmHitRate: roundRate(state.metrics.prewarmHits, settledPrewarms),
    prewarmExtraSec: roundSec(totalPrewarmMs),
    totalContainerSeconds: roundSec(state.metrics.containerActiveMs + liveEpisodeActiveMs(ep, now)),
    extraContainerSeconds: roundSec(totalKeepaliveMs + totalPrewarmMs),
    firstOpCount: state.firstOpSamplesMs.length,
    lastFirstOpMs: state.metrics.lastFirstOpMs,
    firstOpP50Ms: percentileMs(state.firstOpSamplesMs, 0.5),
    firstOpP95Ms: percentileMs(state.firstOpSamplesMs, 0.95),
  };
}

export type PrewarmIntentInput = {
  text: string;
  kind: "message" | "schedule" | "event" | "subagent" | "agent";
  inboundMail?: boolean;
  explicitSandboxId?: string;
  recentWorkspace?: { name: string; at: number; generation: number };
  currentGeneration: number;
  recentWindowMs: number;
  nowMs?: number;
};

export type PrewarmTarget =
  | { kind: "resource"; resourceId: string; reason: "explicit_sandbox_id" | "message_sandbox_id" }
  | { kind: "named"; sandboxName: string; reason: "recent_workspace" }
  | { kind: "default"; reason: "explicit_workspace_path" | "explicit_workspace_command" };

const SANDBOX_ID_IN_TEXT_RE = /\bsbx:[a-f0-9-]{36,64}\b/;
const EXPLICIT_PATH_RE = /(?:^|[\s`"'(:：])\/(?:workspace|scratch|out)(?:\/[^\s`"'）)]*|(?=[\s`"'),.;:!?，。；：！？]|$))/i;
const EXPLICIT_TOOL_RE = /\b(?:bash|layerfs)\b/i;
const R2_ONLY_RE = /\br2:\/\/|\br2_(?:list|read|write)\b/i;
const WORKSPACE_NOUN_RE = /(?:沙箱|工作区|sandbox)/i;
const ACTION_VERB_RE = /(?:运行|执行|跑|测试|检查|编译|构建|安装|调试|读取|写入|修改|编辑|创建|删除|列出|查看|\bls\b|\bcat\b|\bpython3?\b|\bnode\b|\bpytest\b|\bnpm\b|\bgit\b|\bsh\b|script|脚本|代码|文件|目录|命令|报错|继续|再试|\brun\b|\btest\b|\bexec\b|\bbuild\b|\bcheck\b|\bretry\b)/i;
const DOC_QUESTION_RE = /(?:是什么意思|怎么用|如何工作|介绍一下|是什么[？?]?$)/;
const TRIVIAL_CHAT_RE = /^(?:你好|您好|谢谢|感谢|好的|好呀|嗯|收到|明白|了解|晚安|早安|再见|拜拜|哈哈|ok|thanks|thank you)[!！。,.？?\s]*$/i;

export function resolvePrewarmIntent(input: PrewarmIntentInput): PrewarmTarget | null {
  if (input.kind === "event" || input.inboundMail) return null;
  if (input.explicitSandboxId) {
    return { kind: "resource", resourceId: input.explicitSandboxId, reason: "explicit_sandbox_id" };
  }
  const text = input.text.trim();
  if (!text || TRIVIAL_CHAT_RE.test(text)) return null;

  const idMatch = SANDBOX_ID_IN_TEXT_RE.exec(text);
  if (idMatch) {
    return { kind: "resource", resourceId: idMatch[0], reason: "message_sandbox_id" };
  }

  // Subagent completion reports commonly summarize results without reopening containers unless explicitly named.
  if (input.kind === "subagent") return null;

  const now = input.nowMs ?? Date.now();
  const hasRecent = Boolean(
    input.recentWorkspace
    && input.recentWorkspace.generation === input.currentGeneration
    && now - input.recentWorkspace.at <= input.recentWindowMs,
  );

  if (EXPLICIT_PATH_RE.test(text)) {
    if (hasRecent && input.recentWorkspace!.name.startsWith("resource:")) {
      return { kind: "named", sandboxName: input.recentWorkspace!.name, reason: "recent_workspace" };
    }
    return { kind: "default", reason: "explicit_workspace_path" };
  }

  if (EXPLICIT_TOOL_RE.test(text) && !DOC_QUESTION_RE.test(text)) {
    if (hasRecent && input.recentWorkspace!.name.startsWith("resource:")) {
      return { kind: "named", sandboxName: input.recentWorkspace!.name, reason: "recent_workspace" };
    }
    return { kind: "default", reason: "explicit_workspace_command" };
  }

  const r2Only = R2_ONLY_RE.test(text);
  if (!r2Only && WORKSPACE_NOUN_RE.test(text) && ACTION_VERB_RE.test(text) && !DOC_QUESTION_RE.test(text)) {
    if (hasRecent && input.recentWorkspace!.name.startsWith("resource:")) {
      return { kind: "named", sandboxName: input.recentWorkspace!.name, reason: "recent_workspace" };
    }
    return { kind: "default", reason: "explicit_workspace_command" };
  }

  if (hasRecent && !r2Only && ACTION_VERB_RE.test(text)) {
    return { kind: "named", sandboxName: input.recentWorkspace!.name, reason: "recent_workspace" };
  }

  return null;
}
