import type { WorkspaceSetupFailure } from "./client";
import type { MountTiming } from "./mount-profile";

export const layerfsColdTimingEnabled = (env: { PUBLIC_ORIGIN: string; SANDBOX_COLD_TIMING?: string }) =>
  env.PUBLIC_ORIGIN === "https://joule-staging.spcdts.dev" && env.SANDBOX_COLD_TIMING === "1";

type Phase = "reset" | "credentials" | "mount" | "execute" | "commit";
export type ColdStart = {
  startedAt: number; operation: "exec" | "read" | "write" | "writeBytes" | "edit"; totalMs: number;
  phases: Partial<Record<Phase, number>>; helper?: MountTiming;
  setupFailure?: WorkspaceSetupFailure;
  failedAt?: Phase; committed?: boolean;
};

// 仅记录本次冷启动。总时钟覆盖串行队列、操作登记和结果保存，嵌套阶段不能重复加总。
export class ColdStartTimer {
  readonly sample: ColdStart;
  constructor(startedAt: number, operation: ColdStart["operation"]) {
    this.sample = { startedAt, operation, totalMs: 0, phases: {} };
  }
  async measure<T>(phase: Phase, run: () => Promise<T>): Promise<T> {
    const start = Date.now();
    try { return await run(); }
    catch (error) { this.sample.failedAt = phase; throw error; }
    finally { this.sample.phases[phase] = Math.max(0, Date.now() - start); }
  }
  finish(): ColdStart {
    this.sample.totalMs = Math.max(0, Date.now() - this.sample.startedAt);
    return this.sample;
  }
}
