import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
const ms = Type.Number({ minimum: 0, maximum: 600_000 });
const span = Type.Object({
  name: Type.Union(["probe", "health", "discover", "r2", "open", "catalog", "lease", "daemon", "bind", "fuse"].map(s => Type.Literal(s))),
  us: Type.Integer({ minimum: 0, maximum: 999_999_999 }),
}, strict);
const step = Type.Object({
  name: Type.Union(["home", "machine", "connect", "attach", "project", "branch", "mount"].map(s => Type.Literal(s))),
  ms, spans: Type.Array(span, { maxItems: 24 }),
}, strict);
const profile = Type.Object({ ms, steps: Type.Array(step, { maxItems: 7 }) }, strict);
export const MountProfile = Type.Object({
  mounted: Type.Literal(true), path: Type.String(), timing: Type.Optional(profile),
}, strict);
export type MountTiming = Static<typeof profile> & { containerMs?: number; execRequestMs?: number };

type Phase = "reset" | "credentials" | "mount" | "execute" | "commit";
export type ColdStart = {
  startedAt: number; operation: "exec" | "read" | "write" | "writeBytes" | "edit"; totalMs: number;
  phases: Partial<Record<Phase, number>>; helper?: MountTiming;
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
