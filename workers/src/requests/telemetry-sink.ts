import type { Env } from "../env";
import { logDiag } from "../shared/diagnostics";
import type { TelemetryBatchItem } from "./do";
import type { ToolTrace } from "./types";

const BATCH_LIMIT = 16;
const MAX_QUEUE = 128;
const RETRY_DELAY_MS = 300;

const wait = (ms: number): Promise<void> =>
  typeof scheduler !== "undefined" && typeof scheduler.wait === "function"
    ? scheduler.wait(ms)
    : new Promise(resolve => setTimeout(resolve, ms));

export class TelemetrySink {
  private readonly queue: TelemetryBatchItem[] = [];
  private scheduled = false;
  private drainPromise: Promise<void> | null = null;

  constructor(
    private readonly env: Env,
    private readonly ctx: Pick<DurableObjectState, "waitUntil"> | undefined,
    private readonly thread: string,
    private readonly actor: string,
  ) {}

  enqueueTool(trace: ToolTrace): void {
    const existingIdx = this.queue.findIndex(item => item.kind === "tool" && item.trace.id === trace.id);
    if (existingIdx !== -1) {
      this.queue[existingIdx] = { kind: "tool", trace };
    } else {
      if (this.queue.length >= MAX_QUEUE) {
        const runningIdx = this.queue.findIndex(item => item.kind === "tool" && item.trace.status === "running");
        this.queue.splice(runningIdx !== -1 ? runningIdx : 0, 1);
      }
      this.queue.push({ kind: "tool", trace });
    }
    this.schedule();
  }

  enqueueSettle(turnId: string | undefined, status: "aborted" | "interrupted", endedAt = Date.now()): void {
    if (this.queue.length >= MAX_QUEUE) this.queue.shift();
    this.queue.push({ kind: "settle_tools", thread: this.thread, actor: this.actor, turnId, status, endedAt });
    this.schedule();
  }

  private schedule(): void {
    if (this.scheduled || this.drainPromise) return;
    this.scheduled = true;
    const immediate = this.queue.length >= BATCH_LIMIT;
    const work = (async () => {
      try {
        if (!immediate) await Promise.resolve();
      } finally {
        this.scheduled = false;
      }
      await this.drain();
    })();
    if (this.ctx) this.ctx.waitUntil(work);
    else void work;
  }

  private drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    const run = (async () => {
      try {
        while (this.queue.length > 0) {
          const chunk = this.queue.splice(0, BATCH_LIMIT);
          await this.sendChunkWithRetry(chunk);
        }
      } finally {
        this.drainPromise = null;
        if (this.queue.length > 0 && !this.scheduled) this.schedule();
      }
    })();
    this.drainPromise = run;
    return run;
  }

  async flush(): Promise<void> {
    if (this.scheduled) await Promise.resolve();
    while (this.drainPromise || this.queue.length > 0) {
      if (this.drainPromise) await this.drainPromise;
      else await this.drain();
    }
  }

  private async sendChunkWithRetry(chunk: TelemetryBatchItem[]): Promise<void> {
    const store = this.env.REQUESTS.getByName("main");
    try {
      await store.recordBatch(chunk);
    } catch {
      try {
        await wait(RETRY_DELAY_MS);
        await store.recordBatch(chunk);
      } catch (error) {
        logDiag(this.env, this.ctx, {
          event: "telemetry_flush_failed",
          subsystem: "requests",
          thread: this.thread,
          actor: this.actor,
          error,
          detail: { count: chunk.length },
        });
      }
    }
  }
}
