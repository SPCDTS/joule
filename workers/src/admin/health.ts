import type { Env } from "../env";
import { threadView } from "./read-views";

export type HealthState = "ready" | "degraded" | "unavailable";
export const HEALTH_TIMEOUT_MS = 3_000;
const R2_PROBE_TTL_MS = 300_000;
const SANDBOX_RECENT_FAILURE_MS = 15 * 60 * 1000;

let cachedR2Probe: { checkedAt: number; state: HealthState } | undefined;
let inFlightHealthReports = new WeakMap<Env, Promise<Awaited<ReturnType<typeof computeHealthReport>>>>();

export function resetHealthProbeCacheForTest(): void {
  cachedR2Probe = undefined;
  inFlightHealthReports = new WeakMap();
}

async function withTimeout<T>(work: Promise<T>, fallback: T, ms = HEALTH_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => fallback),
      new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function probeR2(env: Env, timeoutMs: number): Promise<HealthState> {
  const now = Date.now();
  if (cachedR2Probe && cachedR2Probe.state === "ready" && now - cachedR2Probe.checkedAt < R2_PROBE_TTL_MS) {
    return cachedR2Probe.state;
  }
  if (!env.ASSETS || typeof env.ASSETS.head !== "function") return "unavailable";
  const state = await withTimeout(
    env.ASSETS.head("__healthz_probe__").then(() => "ready" as const, () => "unavailable" as const),
    "unavailable" as const,
    timeoutMs,
  );
  if (state === "ready") cachedR2Probe = { checkedAt: now, state };
  else cachedR2Probe = undefined;
  return state;
}

type McpHealthSummary = {
  calls: number;
  failed: number;
  lastCallOk?: boolean;
  consecutiveFailures?: number;
  lastError?: string;
  catalogStatus?: string;
  catalogCode?: string;
};

export function mcpServerIssue(
  account: { enabled: boolean; login: string },
  health?: McpHealthSummary,
): string | undefined {
  if (!account.enabled) return undefined;
  if (account.login === "error") return "auth_error";
  if (account.login !== "ok") return undefined;
  if (health?.catalogStatus === "error" || health?.catalogStatus === "restore_rejected") {
    return health.catalogCode ?? health.catalogStatus;
  }
  if (health && health.lastCallOk === false && ((health.consecutiveFailures ?? 0) >= 2 || /auth_(failed|required)/.test(health.lastError ?? ""))) {
    return health.lastError ?? "call_failed";
  }
  return undefined;
}

/** 管理员详情查询；公开存活探针不进入这里，也不读取任何 DO。 */
export async function healthReport(env: Env, options: { timeoutMs?: number } = {}) {
  if (options.timeoutMs === undefined) {
    const existing = inFlightHealthReports.get(env);
    if (existing) return existing;
    const pending = computeHealthReport(env, HEALTH_TIMEOUT_MS).finally(() => {
      if (inFlightHealthReports.get(env) === pending) inFlightHealthReports.delete(env);
    });
    inFlightHealthReports.set(env, pending);
    return pending;
  }
  return computeHealthReport(env, options.timeoutMs);
}

async function computeHealthReport(env: Env, timeoutMs: number) {
  const owner = threadView(env, "owner"), registry = env.REGISTRY.getByName("main"), requestsStub = env.REQUESTS.getByName("main");
  const unavailable = () => ({ error: "unavailable" as const });
  const reqStarted = Date.now();
  const [bridge, model, thread, accounts, counts, mcpHealth, schedule, events, sandbox, alerts, requests, r2] = await Promise.all([
    withTimeout(env.BRIDGE.getByName("napcat").status().catch(() => undefined), undefined, timeoutMs),
    withTimeout(registry.modelStatus().catch(() => ({ unavailable: "status_unavailable" })), { unavailable: "status_unavailable" }, timeoutMs),
    withTimeout(
      owner.stats().catch(error => ({ error: error instanceof Error && error.message.includes("view_pending") ? "view_pending" : "unavailable" })),
      unavailable(),
      timeoutMs,
    ),
    withTimeout(registry.status().catch(() => null), null, timeoutMs),
    withTimeout(owner.mcpToolCounts().catch(() => null), null, timeoutMs),
    withTimeout(owner.mcpHealth().catch(() => null), null, timeoutMs),
    withTimeout(env.SCHEDULE.getByName("main").status().catch(unavailable), unavailable(), timeoutMs),
    withTimeout(env.EVENTS.getByName("main").health().catch(unavailable), unavailable(), timeoutMs),
    withTimeout(env.SANDBOX.getByName("owner").telemetry().catch(() => ({ status: "unavailable" as const })), { status: "unavailable" as const }, timeoutMs),
    withTimeout(
      Promise.all([registry.activeAlertCount(), registry.unackedAlertCount()]).then(([active, unacked]) => ({ active, unacked })).catch(() => null),
      null,
      timeoutMs,
    ),
    withTimeout(
      requestsStub.healthSummary().then(summary => ({ ...summary, latencyMs: Math.max(0, Date.now() - reqStarted) })).catch(() => null),
      null,
      timeoutMs,
    ),
    probeR2(env, timeoutMs),
  ]);

  const now = Date.now();
  const sandboxExitedUnrecovered = "lastExitAt" in sandbox
    && sandbox.lastExitAt !== null
    && (sandbox.lastBootAt === null || sandbox.lastExitAt > sandbox.lastBootAt);
  const sandboxRecentStorageFailure =
    ("lastScratchRestoreFailureAt" in sandbox && typeof sandbox.lastScratchRestoreFailureAt === "number" && now - sandbox.lastScratchRestoreFailureAt < SANDBOX_RECENT_FAILURE_MS)
    || ("lastOutExportFailureAt" in sandbox && typeof sandbox.lastOutExportFailureAt === "number" && now - sandbox.lastOutExportFailureAt < SANDBOX_RECENT_FAILURE_MS);
  const sandboxIssue = sandboxExitedUnrecovered || sandboxRecentStorageFailure;
  const components = {
    worker: "ready",
    bridge: bridge === undefined ? "unavailable" : bridge.connected ? ((bridge.sendRules?.length ?? 0) > 0 ? "degraded" : "ready") : "degraded",
    model: "unavailable" in model ? "unavailable" : "ready",
    requests: requests === null ? "unavailable" : requests.detailUtilization >= 0.9 || requests.recentErrors1h >= 20 ? "degraded" : "ready",
    r2,
    events: "error" in events ? "unavailable" : events.sources.some(s => s.degraded || s.paused) ? "degraded" : "ready",
    schedule: "error" in schedule ? "unavailable" : schedule.paused > 0 ? "degraded" : "ready",
    sandbox: sandbox.status === "unavailable" ? "degraded" : sandboxIssue ? "degraded" : "ready",
    mcp: accounts === null ? "unavailable" : accounts.some(a => mcpServerIssue(a, mcpHealth?.[a.server]) !== undefined) ? "degraded" : "ready",
  } satisfies Record<"worker" | "bridge" | "model" | "requests" | "r2" | "events" | "schedule" | "sandbox" | "mcp", HealthState>;

  const coreDead = components.bridge === "unavailable" && components.model === "unavailable" && components.requests === "unavailable";
  const allHealthy = (["bridge", "model", "requests", "r2", "events", "schedule", "mcp"] as const).every(k => components[k] === "ready")
    && (!sandboxIssue);
  const overall: HealthState = coreDead ? "unavailable" : allHealthy ? "ready" : "degraded";

  const { threads, sendRules, ...connection } = bridge ?? { threads: null, sendRules: null, error: "unavailable" };
  return {
    overall,
    sampledAt: now,
    components,
    commit: env.JOULE_COMMIT,
    bridge: connection,
    model,
    thread,
    threads,
    sendRules,
    requests,
    r2: { status: r2 },
    mcp: accounts?.map(account => ({
      ...account,
      tools: counts === null ? null : counts[account.server] ?? 0,
      ...(mcpHealth?.[account.server] ? { health: mcpHealth[account.server] } : {}),
    })) ?? null,
    schedule,
    events,
    sandbox,
    alerts,
  };
}
