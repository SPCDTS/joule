import { LAYERFS_COMMIT_STATUSES, parseCommitFailure, parseWorkspaceSetupFailure, type CliSteps, type CommitFailure, type LayerfsCommitStatus, type LayerfsCommitTiming, type SandboxOpTiming, type SandboxResourceSnapshot, type WorkspaceSetupFailure } from "./client";
import type { MountLockTiming, MountTiming } from "./mount-profile";

export const layerfsMountProbeEnabled = (env: { PUBLIC_ORIGIN?: string; SANDBOX_COLD_TIMING?: string }) =>
  env.PUBLIC_ORIGIN === "https://joule-staging.spcdts.dev" && env.SANDBOX_COLD_TIMING === "1";

export const layerfsTimingEnabled = (env: { SANDBOX_COLD_TIMING?: string }) =>
  env.SANDBOX_COLD_TIMING !== "0";

export const MAX_WARM_BUCKET_SAMPLES = 128;

export type LayerfsOperationKind = "exec" | "read" | "write" | "writeBytes" | "edit";
export type WarmOperationGroup = "read" | "exec" | "mutate";
export type LayerfsTimingPhase = "reset" | "credentials" | "mount" | "execute" | "commit";
export type WorkspaceCommitMode = "inline" | "separate" | "skipped";

export type ColdStart = Partial<MountLockTiming> & {
  startedAt: number;
  operation: LayerfsOperationKind;
  totalMs: number;
  phases: Partial<Record<LayerfsTimingPhase, number>>;
  helper?: MountTiming;
  executeDetail?: SandboxOpTiming;
  commitDetail?: LayerfsCommitTiming;
  setupFailure?: WorkspaceSetupFailure;
  commitFailure?: CommitFailure;
  failedAt?: LayerfsTimingPhase;
  commitStatus: LayerfsCommitStatus;
  committed: boolean;
  commitMode?: WorkspaceCommitMode;
  samplingOverheadMs?: number;
};

export type WarmOperationSample = {
  startedAt: number;
  operation: LayerfsOperationKind;
  outcome: "ok" | "failed" | "unknown";
  commitStatus: LayerfsCommitStatus;
  committed: boolean;
  commitMode?: WorkspaceCommitMode;
  totalMs: number;
  executeMs?: number;
  commitMs?: number;
  executeDetail?: SandboxOpTiming;
  commitDetail?: LayerfsCommitTiming;
  commitFailure?: CommitFailure;
  samplingOverheadMs?: number;
};

const BREAKDOWN_KEYS = [
  "containerMs",
  "execRequestMs",
  "ipcMs",
  "startupMs",
  "helperMs",
  "commandMs",
  "resolveMs",
  "ioMs",
  "cliMs",
  "daemonMs",
  "dispatchMs",
  "byNameMs",
  "recordsMs",
  "hostArgsMs",
  "storeOpenMs",
  "commitRpcMs",
  "closeStoresMs",
  "closeSessionsMs",
  "cgroupMemKb",
  "daemonRssKb",
] as const;

const METRIC_KEYS = [
  "totalMs",
  "executeMs",
  "commitMs",
  ...BREAKDOWN_KEYS,
  "overheadMs",
] as const;
type MetricKey = typeof METRIC_KEYS[number];
type CompactSample = Partial<Record<MetricKey, number>>;

export type PercentileStats = {
  count: number;
  windowCount: number;
  p50: number;
  p95: number;
  min: number;
  max: number;
  avg: number;
};

export type WarmBreakdownStats = Partial<Record<Exclude<MetricKey, "totalMs" | "executeMs" | "commitMs" | "overheadMs">, PercentileStats>>;

export type WarmGroupSummary = {
  count: number;
  windowCount: number;
  failedCount: number;
  commitCounts: Record<LayerfsCommitStatus, number>;
  totalMs: PercentileStats;
  executeMs?: PercentileStats;
  commitMs?: PercentileStats;
  breakdown: WarmBreakdownStats;
};

export type LayerfsWarmSummary = {
  updatedAt: number | null;
  windowSize: number;
  totalOps: number;
  coldStarts: number;
  commitCounts: Record<LayerfsCommitStatus, number>;
  coldCommitCounts: Record<LayerfsCommitStatus, number>;
  byOperation: Partial<Record<WarmOperationGroup, WarmGroupSummary>>;
  byCommitStatus: Partial<Record<LayerfsCommitStatus, WarmGroupSummary>>;
  samplingOverheadMs?: PercentileStats;
  commitModes?: Record<WorkspaceCommitMode, number>;
  lastResources?: SandboxResourceSnapshot;
  lastSample?: WarmOperationSample;
};

type WarmBucket = {
  opGroup: WarmOperationGroup;
  commitStatus: LayerfsCommitStatus;
  count: number;
  failedCount: number;
  samples: CompactSample[];
  sums: Partial<Record<MetricKey, number>>;
  counts: Partial<Record<MetricKey, number>>;
};

export type LayerfsTimingState = {
  version: 1;
  updatedAt: number | null;
  coldStarts: number;
  coldCommitCounts: Record<LayerfsCommitStatus, number>;
  lastColdStart?: ColdStart;
  lastColdStartFailure?: ColdStart;
  warmTotalOps: number;
  warmCommitCounts: Record<LayerfsCommitStatus, number>;
  warmCommitModes?: Record<WorkspaceCommitMode, number>;
  lastResources?: SandboxResourceSnapshot;
  buckets: Record<string, WarmBucket>;
  lastWarmSample?: WarmOperationSample;
};

const roundMs = (n: number): number => Math.max(0, Math.round(n * 100) / 100);
const emptyCommitCounts = (): Record<LayerfsCommitStatus, number> => ({
  committed: 0, unchanged: 0, skipped: 0, failed: 0, unknown: 0,
});
const emptyCommitModes = (): Record<WorkspaceCommitMode, number> => ({
  inline: 0, separate: 0, skipped: 0,
});
const COMMIT_MODES = ["inline", "separate", "skipped"] as const;
export const operationGroupFor = (op: LayerfsOperationKind): WarmOperationGroup =>
  op === "read" ? "read" : op === "exec" ? "exec" : "mutate";

export function createEmptyTimingState(): LayerfsTimingState {
  return {
    version: 1,
    updatedAt: null,
    coldStarts: 0,
    coldCommitCounts: emptyCommitCounts(),
    warmTotalOps: 0,
    warmCommitCounts: emptyCommitCounts(),
    buckets: {},
  };
}

function parseColdStart(raw: unknown): ColdStart | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const cold = { ...(raw as ColdStart) };
  if (cold.setupFailure !== undefined && !parseWorkspaceSetupFailure(cold.setupFailure)) delete cold.setupFailure;
  if (cold.commitFailure !== undefined && !parseCommitFailure(cold.commitFailure)) delete cold.commitFailure;
  return cold;
}

export function parseLayerfsTimingState(raw: string | null | undefined): LayerfsTimingState {
  if (!raw) return createEmptyTimingState();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return createEmptyTimingState();
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1 || !rec.buckets || typeof rec.buckets !== "object" || Array.isArray(rec.buckets)) {
      return createEmptyTimingState();
    }
    const base = createEmptyTimingState();
    if (typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt)) base.updatedAt = rec.updatedAt;
    if (typeof rec.coldStarts === "number" && Number.isInteger(rec.coldStarts) && rec.coldStarts >= 0) base.coldStarts = rec.coldStarts;
    if (typeof rec.warmTotalOps === "number" && Number.isInteger(rec.warmTotalOps) && rec.warmTotalOps >= 0) base.warmTotalOps = rec.warmTotalOps;
    const copyCounts = (src: unknown, dst: Record<LayerfsCommitStatus, number>) => {
      if (!src || typeof src !== "object" || Array.isArray(src)) return;
      for (const status of LAYERFS_COMMIT_STATUSES) {
        const val = (src as Record<string, unknown>)[status];
        if (typeof val === "number" && Number.isInteger(val) && val >= 0) dst[status] = val;
      }
    };
    copyCounts(rec.coldCommitCounts, base.coldCommitCounts);
    copyCounts(rec.warmCommitCounts, base.warmCommitCounts);
    if (rec.warmCommitModes && typeof rec.warmCommitModes === "object" && !Array.isArray(rec.warmCommitModes)) {
      const modes = emptyCommitModes();
      let hasAny = false;
      for (const mode of COMMIT_MODES) {
        const val = (rec.warmCommitModes as Record<string, unknown>)[mode];
        if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
          modes[mode] = val;
          hasAny = true;
        }
      }
      if (hasAny) base.warmCommitModes = modes;
    }
    if (rec.lastResources && typeof rec.lastResources === "object" && !Array.isArray(rec.lastResources)) {
      const cleanRes: SandboxResourceSnapshot = {};
      for (const [k, v] of Object.entries(rec.lastResources as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          (cleanRes as Record<string, number>)[k] = v;
        }
      }
      if (Object.keys(cleanRes).length) base.lastResources = cleanRes;
    }
    for (const key of ["lastColdStart", "lastColdStartFailure"] as const) {
      const cold = parseColdStart(rec[key]);
      if (cold) base[key] = cold;
    }
    if (rec.lastWarmSample && typeof rec.lastWarmSample === "object" && !Array.isArray(rec.lastWarmSample)) {
      const warmSample = { ...(rec.lastWarmSample as WarmOperationSample) };
      if (warmSample.commitFailure !== undefined) {
        const validCommit = parseCommitFailure(warmSample.commitFailure);
        if (validCommit) warmSample.commitFailure = validCommit; else delete warmSample.commitFailure;
      }
      base.lastWarmSample = warmSample;
    }
    for (const [key, rawBucket] of Object.entries(rec.buckets as Record<string, unknown>)) {
      if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
      const b = rawBucket as Record<string, unknown>;
      if ((b.opGroup !== "read" && b.opGroup !== "exec" && b.opGroup !== "mutate") || !LAYERFS_COMMIT_STATUSES.includes(b.commitStatus as LayerfsCommitStatus)) {
        continue;
      }
      if (typeof b.count !== "number" || !Number.isInteger(b.count) || b.count < 0 || !Array.isArray(b.samples)) continue;
      const samples = b.samples
        .filter((s): s is CompactSample => Boolean(s && typeof s === "object" && !Array.isArray(s)))
        .slice(-MAX_WARM_BUCKET_SAMPLES);
      base.buckets[key] = {
        opGroup: b.opGroup,
        commitStatus: b.commitStatus as LayerfsCommitStatus,
        count: b.count,
        failedCount: typeof b.failedCount === "number" && Number.isInteger(b.failedCount) && b.failedCount >= 0 ? b.failedCount : 0,
        samples,
        sums: b.sums && typeof b.sums === "object" && !Array.isArray(b.sums) ? { ...(b.sums as Partial<Record<MetricKey, number>>) } : {},
        counts: b.counts && typeof b.counts === "object" && !Array.isArray(b.counts) ? { ...(b.counts as Partial<Record<MetricKey, number>>) } : {},
      };
    }
    return base;
  } catch {
    return createEmptyTimingState();
  }
}

function toCompactSample(sample: WarmOperationSample): CompactSample {
  const exec = sample.executeDetail;
  const commit = sample.commitDetail;
  const steps: CliSteps | undefined = commit?.cliSteps;
  const res: SandboxResourceSnapshot | undefined = commit?.resources ?? exec?.resources;
  const pick = (v?: number) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? roundMs(v) : undefined;
  const add = (a?: number, b?: number) => a === undefined && b === undefined ? undefined : roundMs((a ?? 0) + (b ?? 0));
  const raw: CompactSample = {
    totalMs: roundMs(sample.totalMs),
    executeMs: pick(sample.executeMs),
    commitMs: pick(sample.commitMs),
    containerMs: add(pick(exec?.containerMs), pick(commit?.containerMs)),
    execRequestMs: add(pick(exec?.execRequestMs), pick(commit?.execRequestMs)),
    ipcMs: add(pick(exec?.ipcMs), pick(commit?.ipcMs)),
    startupMs: add(pick(exec?.startupMs), pick(commit?.startupMs)),
    helperMs: add(pick(exec?.helperMs), pick(commit?.helperMs)),
    commandMs: pick(exec?.commandMs),
    resolveMs: pick(exec?.resolveMs),
    ioMs: pick(exec?.ioMs),
    cliMs: pick(commit?.cliMs),
    daemonMs: pick(commit?.daemonMs),
    dispatchMs: pick(steps?.dispatchMs),
    byNameMs: pick(steps?.byNameMs),
    recordsMs: pick(steps?.recordsMs),
    hostArgsMs: pick(steps?.hostArgsMs),
    storeOpenMs: pick(steps?.storeOpenMs),
    commitRpcMs: pick(steps?.commitRpcMs),
    closeStoresMs: pick(steps?.closeStoresMs),
    closeSessionsMs: pick(steps?.closeSessionsMs),
    cgroupMemKb: res?.cgroupMemoryBytes !== undefined ? Math.round(res.cgroupMemoryBytes / 1024) : undefined,
    daemonRssKb: pick(res?.daemonRssKb),
    overheadMs: pick(sample.samplingOverheadMs !== undefined || commit?.traceReadMs !== undefined
      ? (sample.samplingOverheadMs ?? 0) + (commit?.traceReadMs ?? 0)
      : undefined),
  };
  const compact: CompactSample = {};
  for (const key of METRIC_KEYS) {
    const val = raw[key];
    if (val !== undefined) compact[key] = val;
  }
  return compact;
}

export function recordColdSample(state: LayerfsTimingState, sample: ColdStart): void {
  state.coldStarts += 1;
  state.coldCommitCounts[sample.commitStatus] = (state.coldCommitCounts[sample.commitStatus] ?? 0) + 1;
  state.lastColdStart = sample;
  if (sample.failedAt !== undefined || sample.setupFailure !== undefined || sample.commitFailure !== undefined
    || sample.commitStatus === "failed" || sample.commitStatus === "unknown") {
    state.lastColdStartFailure = sample;
  }
  const res = sample.commitDetail?.resources ?? sample.executeDetail?.resources;
  if (res) state.lastResources = res;
  state.updatedAt = Math.max(state.updatedAt ?? 0, sample.startedAt);
}

export function recordWarmSample(state: LayerfsTimingState, sample: WarmOperationSample): void {
  const opGroup = operationGroupFor(sample.operation);
  const key = `${opGroup}:${sample.commitStatus}`;
  let bucket = state.buckets[key];
  if (!bucket) {
    bucket = { opGroup, commitStatus: sample.commitStatus, count: 0, failedCount: 0, samples: [], sums: {}, counts: {} };
    state.buckets[key] = bucket;
  }
  const compact = toCompactSample(sample);
  bucket.count += 1;
  if (sample.outcome !== "ok") bucket.failedCount += 1;
  if (bucket.samples.length >= MAX_WARM_BUCKET_SAMPLES) bucket.samples.shift();
  bucket.samples.push(compact);
  for (const metric of METRIC_KEYS) {
    const val = compact[metric];
    if (val === undefined) continue;
    bucket.sums[metric] = roundMs((bucket.sums[metric] ?? 0) + val);
    bucket.counts[metric] = (bucket.counts[metric] ?? 0) + 1;
  }
  state.warmTotalOps += 1;
  state.warmCommitCounts[sample.commitStatus] = (state.warmCommitCounts[sample.commitStatus] ?? 0) + 1;
  if (sample.commitMode) {
    state.warmCommitModes ??= emptyCommitModes();
    state.warmCommitModes[sample.commitMode] = (state.warmCommitModes[sample.commitMode] ?? 0) + 1;
  }
  const res = sample.commitDetail?.resources ?? sample.executeDetail?.resources;
  if (res) state.lastResources = res;
  state.lastWarmSample = sample;
  state.updatedAt = Math.max(state.updatedAt ?? 0, sample.startedAt);
}

function computePercentiles(values: number[], totalCount: number, totalSum: number): PercentileStats | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const pickRank = (q: number) => sorted[Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1))]!;
  const count = Math.max(totalCount, n);
  const sum = totalCount >= n ? totalSum : sorted.reduce((acc, v) => acc + v, 0);
  return {
    count,
    windowCount: n,
    p50: roundMs(pickRank(0.5)),
    p95: roundMs(pickRank(0.95)),
    min: roundMs(sorted[0]!),
    max: roundMs(sorted[n - 1]!),
    avg: roundMs(sum / count),
  };
}

function summarizeBucketList(buckets: WarmBucket[]): WarmGroupSummary | undefined {
  if (!buckets.length) return undefined;
  let count = 0;
  let windowCount = 0;
  let failedCount = 0;
  const commitCounts = emptyCommitCounts();
  const valuesByMetric = Object.fromEntries(METRIC_KEYS.map(k => [k, [] as number[]])) as Record<MetricKey, number[]>;
  const sumsByMetric = Object.fromEntries(METRIC_KEYS.map(k => [k, 0])) as Record<MetricKey, number>;
  const countsByMetric = Object.fromEntries(METRIC_KEYS.map(k => [k, 0])) as Record<MetricKey, number>;

  for (const b of buckets) {
    count += b.count;
    windowCount += b.samples.length;
    failedCount += b.failedCount;
    commitCounts[b.commitStatus] = (commitCounts[b.commitStatus] ?? 0) + b.count;
    for (const metric of METRIC_KEYS) {
      sumsByMetric[metric] += b.sums[metric] ?? 0;
      countsByMetric[metric] += b.counts[metric] ?? 0;
    }
    for (const sample of b.samples) {
      for (const metric of METRIC_KEYS) {
        const val = sample[metric];
        if (val !== undefined) valuesByMetric[metric].push(val);
      }
    }
  }

  const totalStats = computePercentiles(valuesByMetric.totalMs, countsByMetric.totalMs, sumsByMetric.totalMs);
  if (!totalStats) return undefined;
  const executeStats = computePercentiles(valuesByMetric.executeMs, countsByMetric.executeMs, sumsByMetric.executeMs);
  const commitStats = computePercentiles(valuesByMetric.commitMs, countsByMetric.commitMs, sumsByMetric.commitMs);
  const breakdown: WarmBreakdownStats = {};
  for (const key of BREAKDOWN_KEYS) {
    const stats = computePercentiles(valuesByMetric[key], countsByMetric[key], sumsByMetric[key]);
    if (stats) breakdown[key] = stats;
  }

  return {
    count,
    windowCount,
    failedCount,
    commitCounts,
    totalMs: totalStats,
    ...(executeStats ? { executeMs: executeStats } : {}),
    ...(commitStats ? { commitMs: commitStats } : {}),
    breakdown,
  };
}

export function summarizeWarmTiming(state: LayerfsTimingState): LayerfsWarmSummary | undefined {
  if (state.warmTotalOps === 0 && state.coldStarts === 0) return undefined;
  const buckets = Object.values(state.buckets);
  const byOperation: LayerfsWarmSummary["byOperation"] = {};
  for (const op of ["read", "exec", "mutate"] as const) {
    const summary = summarizeBucketList(buckets.filter(b => b.opGroup === op));
    if (summary) byOperation[op] = summary;
  }
  const byCommitStatus: LayerfsWarmSummary["byCommitStatus"] = {};
  for (const status of LAYERFS_COMMIT_STATUSES) {
    const summary = summarizeBucketList(buckets.filter(b => b.commitStatus === status));
    if (summary) byCommitStatus[status] = summary;
  }
  const overheadValues: number[] = [];
  let overheadSum = 0;
  let overheadCount = 0;
  for (const b of buckets) {
    overheadSum += b.sums.overheadMs ?? 0;
    overheadCount += b.counts.overheadMs ?? 0;
    for (const s of b.samples) {
      if (s.overheadMs !== undefined) overheadValues.push(s.overheadMs);
    }
  }
  const samplingOverheadMs = computePercentiles(overheadValues, overheadCount, overheadSum);
  const hasCommitModes = state.warmCommitModes && COMMIT_MODES.some(m => (state.warmCommitModes![m] ?? 0) > 0);
  return {
    updatedAt: state.updatedAt,
    windowSize: MAX_WARM_BUCKET_SAMPLES,
    totalOps: state.warmTotalOps,
    coldStarts: state.coldStarts,
    commitCounts: { ...state.warmCommitCounts },
    coldCommitCounts: { ...state.coldCommitCounts },
    byOperation,
    byCommitStatus,
    ...(samplingOverheadMs ? { samplingOverheadMs } : {}),
    ...(hasCommitModes ? { commitModes: { ...state.warmCommitModes! } } : {}),
    ...(state.lastResources ? { lastResources: state.lastResources } : {}),
    ...(state.lastWarmSample ? { lastSample: state.lastWarmSample } : {}),
  };
}

// 统一记录冷/热工作区操作耗时。总时钟覆盖串行队列、操作登记与结果保存，嵌套阶段不能重复加总。
export class LayerfsOpTimer {
  readonly cold: boolean;
  readonly startedAt: number;
  readonly operation: LayerfsOperationKind;
  readonly phases: Partial<Record<LayerfsTimingPhase, number>> = {};
  mountLock?: MountLockTiming;
  helper?: MountTiming;
  executeDetail?: SandboxOpTiming;
  commitDetail?: LayerfsCommitTiming;
  setupFailure?: WorkspaceSetupFailure;
  commitFailure?: CommitFailure;
  failedAt?: LayerfsTimingPhase;
  outcome: "ok" | "failed" | "unknown" = "ok";
  commitStatus: LayerfsCommitStatus = "skipped";
  commitMode?: WorkspaceCommitMode;

  constructor(startedAt: number, operation: LayerfsOperationKind, cold: boolean) {
    this.startedAt = startedAt;
    this.operation = operation;
    this.cold = cold;
  }

  async measure<T>(phase: LayerfsTimingPhase, run: () => Promise<T>): Promise<T> {
    const start = Date.now();
    try {
      return await run();
    } catch (error) {
      this.failedAt = phase;
      throw error;
    } finally {
      this.phases[phase] = Math.max(0, Date.now() - start);
    }
  }

  finishCold(samplingOverheadMs?: number): ColdStart {
    return {
      startedAt: this.startedAt,
      operation: this.operation,
      totalMs: roundMs(Math.max(0, Date.now() - this.startedAt)),
      phases: this.phases,
      ...this.mountLock,
      ...(this.helper ? { helper: this.helper } : {}),
      ...(this.executeDetail ? { executeDetail: this.executeDetail } : {}),
      ...(this.commitDetail ? { commitDetail: this.commitDetail } : {}),
      ...(this.setupFailure ? { setupFailure: this.setupFailure } : {}),
      ...(this.commitFailure ? { commitFailure: this.commitFailure } : {}),
      ...(this.failedAt ? { failedAt: this.failedAt } : {}),
      commitStatus: this.commitStatus,
      committed: this.commitStatus === "committed",
      ...(this.commitMode ? { commitMode: this.commitMode } : {}),
      ...(samplingOverheadMs !== undefined ? { samplingOverheadMs: roundMs(samplingOverheadMs) } : {}),
    };
  }

  finishWarm(samplingOverheadMs?: number): WarmOperationSample {
    return {
      startedAt: this.startedAt,
      operation: this.operation,
      outcome: this.outcome,
      commitStatus: this.commitStatus,
      committed: this.commitStatus === "committed",
      ...(this.commitMode ? { commitMode: this.commitMode } : {}),
      totalMs: roundMs(Math.max(0, Date.now() - this.startedAt)),
      ...(this.phases.execute !== undefined ? { executeMs: this.phases.execute } : {}),
      ...(this.phases.commit !== undefined ? { commitMs: this.phases.commit } : {}),
      ...(this.executeDetail ? { executeDetail: this.executeDetail } : {}),
      ...(this.commitDetail ? { commitDetail: this.commitDetail } : {}),
      ...(this.commitFailure ? { commitFailure: this.commitFailure } : {}),
      ...(samplingOverheadMs !== undefined ? { samplingOverheadMs: roundMs(samplingOverheadMs) } : {}),
    };
  }
}
