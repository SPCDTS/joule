import { settleCodemodeRank } from "../codemode-rank";
import type { Env } from "../env";
import { logDiag } from "../shared/diagnostics";
import { RETENTION_MS } from "../subagent/model";
import { runAging, runConsolidate, type MaintenanceConfig, type MaintenanceContext } from "./consolidate";

export type { MaintenanceConfig, MaintenanceContext };
const DAY_MS = 86400_000, INBOUND_DAYS = 30, OUTBOX_DAYS = 30, EXTRACT_QUEUE_DAYS = 7;

export async function runRetention({ db, config, now }: MaintenanceContext) {
  return db.transaction(async tx => {
    const count = async (sql: string, cutoff: number) => (await tx.all(sql + " RETURNING 1", cutoff)).length;
    return {
      kind: "retention" as const,
      events: config.eventsDays > 0 ? await count("DELETE FROM events WHERE at < ?", now - config.eventsDays * DAY_MS) : 0,
      inbound: await count("DELETE FROM inbound WHERE status IN ('done', 'failed') AND received_at < ?", Math.floor((now - INBOUND_DAYS * DAY_MS) / 1000)),
      outbox: await count("DELETE FROM outbox WHERE sent_at < ?", now - OUTBOX_DAYS * DAY_MS),
      extractQueue: await count("DELETE FROM extract_queue WHERE enqueued_at < ?", now - EXTRACT_QUEUE_DAYS * DAY_MS),
      subagents: await count("DELETE FROM subagents WHERE status != 'running' AND ended_at < ?", now - RETENTION_MS),
    };
  });
}

export async function runCodemodeRank({ db, now }: Pick<MaintenanceContext, "db" | "now">) {
  return (await settleCodemodeRank(db, now)).report;
}

export const MAINTENANCE_CRON = "30 19 * * *";
export const MAINTENANCE_KINDS = ["aging", "consolidate", "retention", "codemode_rank"] as const;
export type MaintenanceJob = { kind: typeof MAINTENANCE_KINDS[number]; now: number };
const JOBS = { aging: runAging, consolidate: runConsolidate, retention: runRetention, codemode_rank: runCodemodeRank } satisfies Record<MaintenanceJob["kind"], (context: MaintenanceContext) => Promise<object>>;
export type MaintenanceReport = Awaited<ReturnType<typeof JOBS[MaintenanceJob["kind"]]>> | { kind: "consolidate"; status: "skipped" };
export const runMaintenanceJob = (kind: MaintenanceJob["kind"], context: MaintenanceContext): Promise<MaintenanceReport> => JOBS[kind](context);

export async function runMaintenance(env: Env, now: number, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<void> {
  const thread = env.THREAD.getByName("owner");
  for (const kind of MAINTENANCE_KINDS) {
    try { console.log({ event: "maintenance", thread: "owner", ...await thread.maintain({ kind, now }) }); }
    catch (error) { logDiag(env, ctx, { event: "maintenance_failed", subsystem: "maintenance", thread: "owner", error, detail: { kind } }); }
  }
}
