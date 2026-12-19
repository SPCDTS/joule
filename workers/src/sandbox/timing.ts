import type { WorkspaceStorageKind } from "./client";
import type { MountLockTiming, MountTiming } from "./mount-profile";

export type WorkspaceOpKind = "exec" | "read" | "write" | "writeBytes" | "edit";
export type WorkspaceRunOutcomeStatus = "committed" | "unknown" | "failed" | "error";

export type WorkspaceMountTiming = Partial<MountLockTiming> & { helperMs?: number; steps?: MountTiming["steps"] };
type MountStepName = MountTiming["steps"][number]["name"];

type MountSummary = {
  mountLockCount: number;
  mountLockContendedCount: number;
  maxMountLockWaitMs: number;
  avgMountLockWaitMs: number;
  avgMountLockHoldMs: number;
  helperCount: number;
  avgHelperMs: number;
  avgStepMs: Partial<Record<MountStepName, number>>;
};

export type WorkspaceRunTiming = WorkspaceMountTiming & {
  mode: WorkspaceStorageKind;
  op: WorkspaceOpKind;
  status: WorkspaceRunOutcomeStatus;
  cold: boolean;
  replayed: boolean;
  queuedAhead: number;
  queueMs: number;
  setupMs: number;
  executeMs: number;
  commitMs: number;
  totalMs: number;
};

export type WorkspacePhaseSummary = Partial<MountSummary> & {
  count: number;
  contendedCount: number;
  coldCount: number;
  replayedCount: number;
  maxQueueMs: number;
  avgQueueMs: number;
  avgSetupMs: number;
  avgExecuteMs: number;
  avgCommitMs: number;
  avgTotalMs: number;
  p50TotalMs: number;
  p95TotalMs: number;
};

export type WorkspaceTimingSummary = Partial<MountSummary> & {
  totalOps: number;
  contendedOps: number;
  maxQueueMs: number;
  lastRun?: WorkspaceRunTiming;
  lastMount?: WorkspaceMountTiming;
  containerMountLock?: Record<"mount" | "remount" | "unmount", MountSummary>;
  byOp: Partial<Record<WorkspaceOpKind, WorkspacePhaseSummary>>;
};

const MAX_WINDOW_SAMPLES = 64;

type OpAccumulator = {
  mounts?: MountTimingTracker;
  count: number;
  contendedCount: number;
  coldCount: number;
  replayedCount: number;
  maxQueueMs: number;
  sumQueueMs: number;
  sumSetupMs: number;
  sumExecuteMs: number;
  sumCommitMs: number;
  sumTotalMs: number;
  totalsWindow: number[];
};

const roundMs = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.round(value * 100) / 100) : 0;

function percentile(values: readonly number[], q: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return roundMs(sorted[rank]!);
}

// 空队列也需要等一个微任务，跨过时钟刻度的这段时间只计入总耗时。
export const workspaceQueueWaitMs = (queuedAhead: number, elapsedMs: number): number =>
  queuedAhead > 0 ? Math.max(0, elapsedMs) : 0;

export const isWorkspaceRunContended = (timing: Pick<WorkspaceRunTiming, "queuedAhead" | "queueMs">): boolean =>
  timing.queuedAhead > 0 || timing.queueMs > 0;

export class MountTimingTracker {
  private count = 0;
  private contended = 0;
  private maxWait = 0;
  private wait = 0;
  private hold = 0;
  private helperCount = 0;
  private sumHelperMs = 0;
  private readonly steps = new Map<MountStepName, { sum: number; count: number }>();

  record(sample: WorkspaceMountTiming): void {
    if (sample.mountLockWaitMs !== undefined) {
      this.count++;
      if (sample.mountLockQueuedAhead || sample.mountLockWaitMs > 0) this.contended++;
      this.maxWait = Math.max(this.maxWait, sample.mountLockWaitMs);
      this.wait += sample.mountLockWaitMs;
      this.hold += sample.mountLockHoldMs ?? 0;
    }
    if (sample.helperMs !== undefined) {
      this.helperCount++;
      this.sumHelperMs += sample.helperMs;
      for (const { name, ms } of sample.steps ?? []) {
        const step = this.steps.get(name) ?? { sum: 0, count: 0 };
        step.sum += ms;
        step.count++;
        this.steps.set(name, step);
      }
    }
  }

  summary(): MountSummary {
    return {
      mountLockCount: this.count,
      mountLockContendedCount: this.contended,
      maxMountLockWaitMs: this.maxWait,
      avgMountLockWaitMs: roundMs(this.wait / this.count),
      avgMountLockHoldMs: roundMs(this.hold / this.count),
      helperCount: this.helperCount,
      avgHelperMs: roundMs(this.sumHelperMs / this.helperCount),
      avgStepMs: Object.fromEntries(Array.from(this.steps, ([name, step]) => [name, roundMs(step.sum / step.count)])),
    };
  }
}

/** Bounded in-memory aggregator for WorkspaceManager phase and queue wait timings. */
export class WorkspaceTimingTracker {
  private totalOps = 0;
  private contendedOps = 0;
  private maxQueueMs = 0;
  private lastRun?: WorkspaceRunTiming;
  private lastMount?: WorkspaceMountTiming;
  private mounts = new MountTimingTracker();
  private readonly buckets = new Map<WorkspaceOpKind, OpAccumulator>();

  record(sample: WorkspaceRunTiming): void {
    const contended = isWorkspaceRunContended(sample);
    this.totalOps += 1;
    if (contended) this.contendedOps += 1;
    if (sample.queueMs > this.maxQueueMs) this.maxQueueMs = roundMs(sample.queueMs);
    this.lastRun = { ...sample };

    let acc = this.buckets.get(sample.op);
    if (!acc) {
      acc = {
        count: 0,
        contendedCount: 0,
        coldCount: 0,
        replayedCount: 0,
        maxQueueMs: 0,
        sumQueueMs: 0,
        sumSetupMs: 0,
        sumExecuteMs: 0,
        sumCommitMs: 0,
        sumTotalMs: 0,
        totalsWindow: [],
      };
      this.buckets.set(sample.op, acc);
    }
    acc.count += 1;
    if (sample.mountLockWaitMs !== undefined || sample.helperMs !== undefined) {
      const { mountLockQueuedAhead, mountLockWaitMs, mountLockHoldMs, helperMs, steps } = sample;
      this.lastMount = { mountLockQueuedAhead, mountLockWaitMs, mountLockHoldMs, helperMs, steps };
      this.mounts.record(sample);
      acc.mounts ??= new MountTimingTracker();
      acc.mounts.record(sample);
    }
    if (contended) acc.contendedCount += 1;
    if (sample.cold) acc.coldCount += 1;
    if (sample.replayed) acc.replayedCount += 1;
    if (sample.queueMs > acc.maxQueueMs) acc.maxQueueMs = roundMs(sample.queueMs);
    acc.sumQueueMs += sample.queueMs;
    acc.sumSetupMs += sample.setupMs;
    acc.sumExecuteMs += sample.executeMs;
    acc.sumCommitMs += sample.commitMs;
    acc.sumTotalMs += sample.totalMs;
    if (acc.totalsWindow.length >= MAX_WINDOW_SAMPLES) acc.totalsWindow.shift();
    acc.totalsWindow.push(sample.totalMs);
  }

  summary(): WorkspaceTimingSummary {
    const byOp: Partial<Record<WorkspaceOpKind, WorkspacePhaseSummary>> = {};
    for (const [op, acc] of this.buckets.entries()) {
      const denom = Math.max(1, acc.count);
      byOp[op] = {
        ...acc.mounts?.summary(),
        count: acc.count,
        contendedCount: acc.contendedCount,
        coldCount: acc.coldCount,
        replayedCount: acc.replayedCount,
        maxQueueMs: acc.maxQueueMs,
        avgQueueMs: roundMs(acc.sumQueueMs / denom),
        avgSetupMs: roundMs(acc.sumSetupMs / denom),
        avgExecuteMs: roundMs(acc.sumExecuteMs / denom),
        avgCommitMs: roundMs(acc.sumCommitMs / denom),
        avgTotalMs: roundMs(acc.sumTotalMs / denom),
        p50TotalMs: percentile(acc.totalsWindow, 0.5),
        p95TotalMs: percentile(acc.totalsWindow, 0.95),
      };
    }
    return {
      totalOps: this.totalOps,
      contendedOps: this.contendedOps,
      maxQueueMs: this.maxQueueMs,
      ...(this.lastMount ? { ...this.mounts.summary(), lastMount: this.lastMount } : {}),
      ...(this.lastRun ? { lastRun: { ...this.lastRun } } : {}),
      byOp,
    };
  }

  reset(): void {
    this.totalOps = 0;
    this.contendedOps = 0;
    this.maxQueueMs = 0;
    this.lastRun = undefined;
    this.lastMount = undefined;
    this.mounts = new MountTimingTracker();
    this.buckets.clear();
  }
}
