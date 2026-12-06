import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, SettledSubmissionRecord } from "@earendil-works/pi-durable";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { PolicyPrincipal } from "../auth/policy";
import type { Env } from "../env";
import type { EventRunStatus } from "../events/model";
import { ownerIds, scopeOf, type TurnKind } from "../policy";
import { parseScheduleInputKey } from "../schedule/run";
import type { ScheduleAccess } from "../schedule/tools";
import { logDiag } from "../shared/diagnostics";
import { safeClip } from "../shared/redact";
import { isWebAdmin, targetOf, type InboundRow } from "./model";

const context = BACKGROUND_CONTEXT;

export interface ThreadScheduleDeps {
  env: Env;
  ctx: DurableObjectState;
  database: DurableObjectSqliteDatabase;
  settling: ReadonlyMap<string, unknown>;
  initialize(): Promise<void>;
  namespace(): Promise<string>;
  openHarness(): Promise<Harness>;
  requestPump(afterIdle?: boolean): Promise<void>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>;
}

/** 定时任务与事件对账宿主：负责定时权限判定、运行结果上报与事件结果对账。 */
export class ThreadScheduleHost {
  constructor(private readonly deps: ThreadScheduleDeps) {}

  async eventStatus(row: InboundRow): Promise<EventRunStatus> {
    if (row.status !== "done") return row.status === "failed" ? "failed" : "queued";
    return await this.deps.database.get("SELECT 1 FROM outbox WHERE input_id = ? LIMIT 1", row.message_id) ? "sent" : "silent";
  }

  /** 事件服务对账：未知返回 undefined；仍在排队时顺带唤醒接纳，覆盖冷启动后无人触发的情况。 */
  async eventOutcome(key: string): Promise<EventRunStatus | undefined> {
    await this.deps.initialize();
    const row = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id = ? AND kind = 'event'", key);
    if (!row) return;
    if (row.status === "queued" && !this.deps.settling.has(row.message_id)) await this.deps.requestPump();
    return this.eventStatus(row);
  }

  ownerTurnKind(input: InboundRow): TurnKind | undefined {
    if (isWebAdmin(input) && this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName("owner"))) return input.kind;
    if (!input.turn_id || input.chat_kind !== "private" || !ownerIds(this.deps.env).includes(input.user_id)) return;
    return input.kind;
  }

  async scheduleAccess(input: InboundRow | undefined): Promise<ScheduleAccess> {
    const principal = await this.deps.resolvePolicyPrincipal(input);
    if (!principal || principal.domain === "external_untrusted") return { kind: "none" };
    if (principal.domain === "schedule_run") {
      const key = parseScheduleInputKey(input!.message_id);
      return key ? { kind: "control", scheduleId: key.scheduleId, fireKey: key.fireKey } : { kind: "none" };
    }
    if (principal.replyChannel === "web" || isWebAdmin(input!)) return { kind: "manage", actor: "admin:web" };
    // 任务续推（汇报或自有子任务通信）继承发起者身份；实际管理权仍以 Registry 授权为准。
    return await this.deps.env.REGISTRY.getByName("main").canAccess({ user: "qq:" + principal.actor, cap: "schedule", scope: scopeOf(targetOf(input!)) })
      ? { kind: "manage", actor: `qq:${principal.actor}` }
      : { kind: "none" };
  }

  async reportScheduleRun(row: InboundRow, status: "done" | "failed", answer: SettledSubmissionRecord["answer"]): Promise<void> {
    const key = parseScheduleInputKey(row.message_id);
    if (!key) return;
    const sent = (await this.deps.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE input_id = ?", row.message_id))?.n ?? 0;
    let note = "";
    if (answer !== undefined) {
      try {
        const harness = await this.deps.openHarness();
        const message = (await harness.commit(tx => tx.entry(answer), context))?.model?.find(item => item.role === "assistant");
        if (message?.role === "assistant") note = safeClip(message.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""), 200).text;
      } catch { /* 摘要只是记录，读不到不影响结果 */ }
    }
    try {
      await this.deps.env.SCHEDULE.getByName("main").recordRun(key.scheduleId, {
        fire_key: key.fireKey, fire_at: key.fireAt, input_key: row.message_id,
        status: status === "failed" ? "failed" : sent ? "sent" : "silent", ...(status === "failed" ? { reason: "backend_failed" as const } : {}),
        sent, note, ended_at: Date.now(),
      });
    } catch (error) {
      // ScheduleDO 下次触发前会经 scheduleRunOutcome 补查，这里只记日志。
      logDiag(this.deps.env, this.deps.ctx, { event: "schedule_record_failed", thread: await this.deps.namespace(), turnId: row.turn_id ?? undefined, error, detail: { key: row.message_id } });
    }
  }

  /** ScheduleDO 补查定时输入的结果；仍在排队时顺带唤醒接纳，让驱逐前的输入恢复执行。 */
  async scheduleRunOutcome(key: string): Promise<{ status: "queued" | "done" | "failed" | "missing"; sent: number }> {
    await this.deps.initialize();
    const row = await this.deps.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id = ? AND kind = 'schedule'", key);
    if (row?.status === "queued" && !this.deps.settling.has(row.message_id)) await this.deps.requestPump();
    const sent = (await this.deps.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE input_id = ?", key))?.n ?? 0;
    return { status: row?.status ?? "missing", sent };
  }
}
