import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { logDiag } from "../shared/diagnostics";
import {
  LayerfsQuotaLedger,
  type BeginDeleteResult,
  type CommitPutResult,
  type LayerfsLedgerStatus,
  type LayerfsQuotaSummary,
  type ReservePutResult,
  type SettlePutErrorResult,
} from "./layerfs-quota-ledger";

/** Per-Store Durable Object hosting LayerfsQuotaLedger over Cloudflare DO SQLite. */
export class LayerfsQuotaDO extends DurableObject<Env> {
  private readonly ledger: LayerfsQuotaLedger;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ledger = new LayerfsQuotaLedger(this.ctx.storage.sql, this.env.ASSETS, {
      scheduleAlarm: async atMs => {
        if (atMs === null) {
          if ((await this.ctx.storage.getAlarm()) !== null) await this.ctx.storage.deleteAlarm();
          return;
        }
        const current = await this.ctx.storage.getAlarm();
        if (current !== atMs) await this.ctx.storage.setAlarm(atMs);
      },
      onDiag: input => {
        logDiag(this.env, this.ctx, { subsystem: "sandbox", ...input });
      },
    });
  }

  reservePut(input: Parameters<LayerfsQuotaLedger["reservePut"]>[0]): Promise<ReservePutResult> {
    return this.ledger.reservePut(input);
  }

  commitPut(input: Parameters<LayerfsQuotaLedger["commitPut"]>[0]): Promise<CommitPutResult> {
    return this.ledger.commitPut(input);
  }

  settlePutAfterError(input: Parameters<LayerfsQuotaLedger["settlePutAfterError"]>[0]): Promise<SettlePutErrorResult> {
    return this.ledger.settlePutAfterError(input);
  }

  markUnknown(input: Parameters<LayerfsQuotaLedger["markUnknown"]>[0]): Promise<{ status: LayerfsLedgerStatus }> {
    return this.ledger.markUnknown(input);
  }

  beginDelete(input: Parameters<LayerfsQuotaLedger["beginDelete"]>[0]): Promise<BeginDeleteResult> {
    return this.ledger.beginDelete(input);
  }

  commitDelete(input: Parameters<LayerfsQuotaLedger["commitDelete"]>[0]): Promise<{ status: LayerfsLedgerStatus }> {
    return this.ledger.commitDelete(input);
  }

  releaseDelete(input: Parameters<LayerfsQuotaLedger["releaseDelete"]>[0]): Promise<{ status: LayerfsLedgerStatus }> {
    return this.ledger.releaseDelete(input);
  }

  recordRead(input: Parameters<LayerfsQuotaLedger["recordRead"]>[0]): Promise<void> {
    return this.ledger.recordRead(input);
  }

  reconcile(input: Parameters<LayerfsQuotaLedger["reconcile"]>[0]): Promise<LayerfsQuotaSummary & { reconciled: boolean }> {
    return this.ledger.reconcile(input);
  }

  summary(input: { storeKey: string; maxBytes: number; skipAutoReconcile?: boolean }): Promise<LayerfsQuotaSummary> {
    return this.ledger.summary(input);
  }

  markPurged(input: Parameters<LayerfsQuotaLedger["markPurged"]>[0]): Promise<{ status: LayerfsLedgerStatus; generation: number }> {
    return this.ledger.markPurged(input);
  }

  override async alarm(): Promise<void> {
    await this.ledger.onAlarm();
  }
}
