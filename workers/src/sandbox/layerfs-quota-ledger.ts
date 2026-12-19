import { sha256Hex } from "../shared/hash";

export const LAYERFS_STORE_KEY_PATTERN = /^[0-9a-f]{32}$/;
export const LAYERFS_DEFAULT_MAX_PAGES = 100;
export const LAYERFS_DEFAULT_PAGE_LIMIT = 1000;
export const LAYERFS_DEFAULT_LEASE_TTL_MS = 45_000;
export const LAYERFS_SAME_KEY_WAIT_MS = 15_000;
export const LAYERFS_RECONCILE_INTERVAL_MS = 6 * 3600_000;

export type LayerfsLedgerStatus = "uninitialized" | "ready" | "reconcile_required" | "truncated";

export interface LayerfsUsage {
  objects: number;
  bytes: number;
  truncated: boolean;
}

export interface LayerfsScanResult extends LayerfsUsage {
  listCalls: number;
  listPages: number;
  listMs: number;
}

export interface LayerfsDeleteAllResult {
  deleted: number;
  truncated: boolean;
  listCalls: number;
  listPages: number;
  listMs: number;
  deleteCalls: number;
  deleteMs: number;
}

export interface LayerfsStorageOpMetrics {
  listRequests: number;
  listPages: number;
  listMs: number;
  headRequests: number;
  headMs: number;
  getRequests: number;
  getBytes: number;
  rangeGetRequests: number;
  rangeGetBytes: number;
  putRequests: number;
  putMs: number;
  deleteRequests: number;
  deleteMs: number;
}

export interface LayerfsStoreMetrics extends LayerfsStorageOpMetrics {
  putAllowed: number;
  putRejectedQuota: number;
  putFailed: number;
  putUnknown: number;
  reconcileCount: number;
  lastReconcileAt: number | null;
  lastReconcileMs: number;
  lastDriftBytes: number;
  lastDriftObjects: number;
}

export interface LayerfsQuotaSummary {
  storeKey: string;
  status: LayerfsLedgerStatus;
  objects: number;
  bytes: number;
  reservedBytes: number;
  maxBytes: number;
  truncated: boolean;
  reconciledAt: number | null;
  driftBytes: number;
  driftObjects: number;
  generation: number;
  metrics: LayerfsStoreMetrics;
}

export type ReservePutResult =
  | { ok: true; leaseId: string; generation: number; status: LayerfsLedgerStatus; opMetrics: LayerfsStorageOpMetrics }
  | { ok: false; kind: "quota_exceeded" | "unavailable"; code: string; message: string; status: LayerfsLedgerStatus; opMetrics: LayerfsStorageOpMetrics };

export type CommitPutResult = {
  ok: boolean;
  status: LayerfsLedgerStatus;
  objects: number;
  bytes: number;
  staleGeneration?: boolean;
};

export type SettlePutErrorResult = {
  outcome: "released" | "committed_on_probe" | "unknown";
  status: LayerfsLedgerStatus;
  headRequests: number;
  headMs: number;
};

export type BeginDeleteResult =
  | { ok: true; leaseId: string; generation: number; status: LayerfsLedgerStatus; opMetrics: LayerfsStorageOpMetrics }
  | { ok: false; code: string; message: string; status: LayerfsLedgerStatus; opMetrics: LayerfsStorageOpMetrics };

export type QuotaSqlRow = Record<string, ArrayBuffer | string | number | null>;

export interface QuotaSqlCursor<T extends QuotaSqlRow> {
  toArray(): T[];
}

export interface QuotaSqlStorage {
  exec<T extends QuotaSqlRow>(query: string, ...bindings: unknown[]): QuotaSqlCursor<T>;
}

export interface LayerfsQuotaLedgerOptions {
  maxPages?: number;
  pageLimit?: number;
  leaseTtlMs?: number;
  sameKeyWaitMs?: number;
  reconcileIntervalMs?: number;
  now?: () => number;
  scheduleAlarm?: (atMs: number | null) => Promise<void>;
  onDiag?: (input: { level: "warn" | "error"; event: string; code?: string; detail: Record<string, string | number | boolean | null> }) => void;
}

type StoreStateRow = {
  store_key: string;
  status: string;
  committed_bytes: number;
  committed_objects: number;
  generation: number;
  initialized_at: number | null;
  reconciled_at: number | null;
  last_reconcile_ms: number;
  last_drift_bytes: number;
  last_drift_objects: number;
  reconcile_count: number;
};

type ReservationRow = {
  lease_id: string;
  object_key: string;
  op: string;
  old_size: number | null;
  old_etag: string | null;
  new_bytes: number;
  reserved_delta: number;
  status: string;
  generation: number;
  created_at: number;
  expires_at: number;
};

type MetricsRow = {
  list_requests: number;
  list_pages: number;
  list_ms: number;
  head_requests: number;
  head_ms: number;
  get_requests: number;
  get_bytes: number;
  range_get_requests: number;
  range_get_bytes: number;
  put_requests: number;
  put_ms: number;
  delete_requests: number;
  delete_ms: number;
  put_allowed: number;
  put_rejected_quota: number;
  put_failed: number;
  put_unknown: number;
};

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS store_state (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    store_key TEXT NOT NULL,
    status TEXT NOT NULL,
    committed_bytes INTEGER NOT NULL DEFAULT 0,
    committed_objects INTEGER NOT NULL DEFAULT 0,
    generation INTEGER NOT NULL DEFAULT 0,
    initialized_at INTEGER,
    reconciled_at INTEGER,
    last_reconcile_ms INTEGER NOT NULL DEFAULT 0,
    last_drift_bytes INTEGER NOT NULL DEFAULT 0,
    last_drift_objects INTEGER NOT NULL DEFAULT 0,
    reconcile_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS reservations (
    lease_id TEXT PRIMARY KEY,
    object_key TEXT NOT NULL,
    op TEXT NOT NULL,
    old_size INTEGER,
    old_etag TEXT,
    new_bytes INTEGER NOT NULL,
    reserved_delta INTEGER NOT NULL,
    status TEXT NOT NULL,
    generation INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS reservations_key_status_idx ON reservations(object_key, status)",
  "CREATE INDEX IF NOT EXISTS reservations_status_exp_idx ON reservations(status, expires_at)",
  `CREATE TABLE IF NOT EXISTS store_metrics (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    list_requests INTEGER NOT NULL DEFAULT 0,
    list_pages INTEGER NOT NULL DEFAULT 0,
    list_ms INTEGER NOT NULL DEFAULT 0,
    head_requests INTEGER NOT NULL DEFAULT 0,
    head_ms INTEGER NOT NULL DEFAULT 0,
    get_requests INTEGER NOT NULL DEFAULT 0,
    get_bytes INTEGER NOT NULL DEFAULT 0,
    range_get_requests INTEGER NOT NULL DEFAULT 0,
    range_get_bytes INTEGER NOT NULL DEFAULT 0,
    put_requests INTEGER NOT NULL DEFAULT 0,
    put_ms INTEGER NOT NULL DEFAULT 0,
    delete_requests INTEGER NOT NULL DEFAULT 0,
    delete_ms INTEGER NOT NULL DEFAULT 0,
    put_allowed INTEGER NOT NULL DEFAULT 0,
    put_rejected_quota INTEGER NOT NULL DEFAULT 0,
    put_failed INTEGER NOT NULL DEFAULT 0,
    put_unknown INTEGER NOT NULL DEFAULT 0
  )`,
] as const;

const STATE_COLS =
  "store_key, status, committed_bytes, committed_objects, generation, initialized_at, reconciled_at, last_reconcile_ms, last_drift_bytes, last_drift_objects, reconcile_count";
const LEASE_COLS =
  "lease_id, object_key, op, old_size, old_etag, new_bytes, reserved_delta, status, generation, created_at, expires_at";

export const layerfsStoreKey = (workspace: string): string => sha256Hex(`layerfs:${workspace}`).slice(0, 32);
export const layerfsR2Prefix = (storeKey: string): string => `layerfs/${storeKey}/`;

export function emptyStorageOpMetrics(): LayerfsStorageOpMetrics {
  return {
    listRequests: 0, listPages: 0, listMs: 0, headRequests: 0, headMs: 0,
    getRequests: 0, getBytes: 0, rangeGetRequests: 0, rangeGetBytes: 0,
    putRequests: 0, putMs: 0, deleteRequests: 0, deleteMs: 0,
  };
}

async function paginateLayerfsPrefix(
  bucket: R2Bucket,
  storeKey: string,
  options: { maxPages?: number; pageLimit?: number },
  onPage: (objects: R2Object[]) => Promise<void> | void,
): Promise<{ truncated: boolean; listCalls: number; listPages: number; listMs: number }> {
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? LAYERFS_DEFAULT_MAX_PAGES));
  const pageLimit = Math.max(1, Math.min(1000, Math.trunc(options.pageLimit ?? LAYERFS_DEFAULT_PAGE_LIMIT)));
  const prefix = layerfsR2Prefix(storeKey);
  let listCalls = 0;
  let listPages = 0;
  let listMs = 0;
  let cursor: string | undefined;
  let truncated = false;
  for (let i = 0; i < maxPages; i++) {
    const t0 = performance.now();
    const page = await bucket.list({ prefix, limit: pageLimit, ...(cursor ? { cursor } : {}) });
    listMs += Math.max(0, performance.now() - t0);
    listCalls += 1;
    listPages += 1;
    await onPage(page.objects);
    if (!page.truncated) {
      truncated = false;
      break;
    }
    truncated = true;
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  return { truncated, listCalls, listPages, listMs: Math.round(listMs) };
}

/** Bounded prefix scan returning object count, bytes, truncation state, and LIST pagination timings. */
export async function scanLayerfsUsage(
  bucket: R2Bucket,
  storeKey: string,
  options: { maxPages?: number; pageLimit?: number } = {},
): Promise<LayerfsScanResult> {
  let objects = 0;
  let bytes = 0;
  const pageStats = await paginateLayerfsPrefix(bucket, storeKey, options, list => {
    for (const obj of list) {
      objects += 1;
      bytes += obj.size;
    }
  });
  return { objects, bytes, ...pageStats };
}

export async function computeLayerfsUsage(bucket: R2Bucket, storeKey: string, maxPages = LAYERFS_DEFAULT_MAX_PAGES): Promise<LayerfsUsage> {
  const scan = await scanLayerfsUsage(bucket, storeKey, { maxPages });
  return { objects: scan.objects, bytes: scan.bytes, truncated: scan.truncated };
}

/** Bounded store prefix deletion returning deletion count, truncation state, and R2 request timings. */
export async function deleteLayerfsObjectsWithStats(
  bucket: R2Bucket,
  storeKey: string,
  options: { maxPages?: number; pageLimit?: number } = {},
): Promise<LayerfsDeleteAllResult> {
  let deleted = 0;
  let deleteCalls = 0;
  let deleteMs = 0;
  const pageStats = await paginateLayerfsPrefix(bucket, storeKey, options, async list => {
    if (list.length === 0) return;
    const keys = list.map(o => o.key);
    const t0 = performance.now();
    await bucket.delete(keys);
    deleteMs += Math.max(0, performance.now() - t0);
    deleteCalls += 1;
    deleted += keys.length;
  });
  return { deleted, ...pageStats, deleteCalls, deleteMs: Math.round(deleteMs) };
}

export async function deleteLayerfsObjects(bucket: R2Bucket, storeKey: string): Promise<number> {
  return (await deleteLayerfsObjectsWithStats(bucket, storeKey)).deleted;
}

function asLedgerStatus(raw: string): LayerfsLedgerStatus {
  return raw === "ready" || raw === "reconcile_required" || raw === "truncated" ? raw : "uninitialized";
}

function clampDurationMs(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

function waitOnSignalSet(set: Set<() => void>, maxWaitMs: number, onEmpty?: () => void): Promise<void> {
  return new Promise(resolve => {
    let settled = false;
    const onWake = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      set.delete(onWake);
      if (set.size === 0) onEmpty?.();
      resolve();
    };
    const timer = setTimeout(onWake, Math.max(1, maxWaitMs));
    set.add(onWake);
  });
}

/**
 * Per-Store atomic quota ledger backed by SQLite.
 * Coordinates same-key serialization, atomic capacity reservations, error probes, and bounded R2 reconciliation.
 */
export class LayerfsQuotaLedger {
  private tablesReady = false;
  private maxPages: number;
  private pageLimit: number;
  private readonly leaseTtlMs: number;
  private readonly sameKeyWaitMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly now: () => number;
  private readonly scheduleAlarm?: (atMs: number | null) => Promise<void>;
  private readonly onDiag?: LayerfsQuotaLedgerOptions["onDiag"];

  private readonly activeLeaseIds = new Set<string>();
  private readonly keyMutexes = new Map<string, Promise<void>>();
  private readonly keyWaiters = new Map<string, Set<() => void>>();
  private readonly reconcileWaiters = new Set<() => void>();
  private alarmQueue: Promise<void> = Promise.resolve();
  private reconcilePromise: Promise<{ reconciled: boolean; status: LayerfsLedgerStatus }> | null = null;
  private reconcileWaiting = false;

  constructor(
    private readonly sql: QuotaSqlStorage,
    private readonly bucket: R2Bucket,
    options: LayerfsQuotaLedgerOptions = {},
  ) {
    this.maxPages = Math.max(1, Math.trunc(options.maxPages ?? LAYERFS_DEFAULT_MAX_PAGES));
    this.pageLimit = Math.max(1, Math.min(1000, Math.trunc(options.pageLimit ?? LAYERFS_DEFAULT_PAGE_LIMIT)));
    this.leaseTtlMs = Math.max(50, Math.trunc(options.leaseTtlMs ?? LAYERFS_DEFAULT_LEASE_TTL_MS));
    this.sameKeyWaitMs = Math.max(50, Math.trunc(options.sameKeyWaitMs ?? LAYERFS_SAME_KEY_WAIT_MS));
    this.reconcileIntervalMs = Math.max(0, Math.trunc(options.reconcileIntervalMs ?? LAYERFS_RECONCILE_INTERVAL_MS));
    this.now = options.now ?? (() => Date.now());
    this.scheduleAlarm = options.scheduleAlarm;
    this.onDiag = options.onDiag;
  }

  /** Adjust default LIST page bounds (intended for small-page truncation tests). */
  setScanBounds(bounds: { maxPages?: number; pageLimit?: number }): void {
    if (bounds.maxPages !== undefined) this.maxPages = Math.max(1, Math.trunc(bounds.maxPages));
    if (bounds.pageLimit !== undefined) this.pageLimit = Math.max(1, Math.min(1000, Math.trunc(bounds.pageLimit)));
  }

  private ensureTables(): void {
    if (this.tablesReady) return;
    for (const stmt of DDL_STATEMENTS) this.sql.exec(stmt);
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(store_metrics)").toArray().map(row => row.name);
    for (const name of ["get_requests", "get_bytes", "range_get_requests", "range_get_bytes"]) {
      if (!columns.includes(name)) this.sql.exec(`ALTER TABLE store_metrics ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
    }
    this.tablesReady = true;
  }

  private assertValidScope(storeKey: string, objectKey?: string): void {
    if (!LAYERFS_STORE_KEY_PATTERN.test(storeKey)) throw new Error("invalid_store_key");
    if (objectKey !== undefined && !objectKey.startsWith(layerfsR2Prefix(storeKey))) {
      throw new Error("object_key_out_of_scope");
    }
  }

  private ensureStoreSync(storeKey: string): StoreStateRow {
    this.assertValidScope(storeKey);
    this.ensureTables();
    const existing = this.sql.exec<StoreStateRow>(`SELECT ${STATE_COLS} FROM store_state WHERE id = 1`).toArray()[0];
    if (existing) {
      if (existing.store_key !== storeKey) throw new Error("store_key_mismatch");
      return existing;
    }
    this.sql.exec("INSERT INTO store_state (id, store_key, status, committed_bytes, committed_objects, generation) VALUES (1, ?, 'uninitialized', 0, 0, 0)", storeKey);
    this.sql.exec("INSERT OR IGNORE INTO store_metrics (id) VALUES (1)");
    return this.sql.exec<StoreStateRow>(`SELECT ${STATE_COLS} FROM store_state WHERE id = 1`).toArray()[0]!;
  }

  private loadMetricsSync(): LayerfsStoreMetrics {
    this.ensureTables();
    const row = this.sql.exec<MetricsRow>(
      `SELECT list_requests, list_pages, list_ms, head_requests, head_ms, get_requests, get_bytes, range_get_requests, range_get_bytes,
        put_requests, put_ms, delete_requests, delete_ms, put_allowed, put_rejected_quota, put_failed, put_unknown FROM store_metrics WHERE id = 1`,
    ).toArray()[0];
    const state = this.sql.exec<Pick<StoreStateRow, "reconcile_count" | "reconciled_at" | "last_reconcile_ms" | "last_drift_bytes" | "last_drift_objects">>(
      "SELECT reconcile_count, reconciled_at, last_reconcile_ms, last_drift_bytes, last_drift_objects FROM store_state WHERE id = 1",
    ).toArray()[0];
    return {
      listRequests: row?.list_requests ?? 0,
      listPages: row?.list_pages ?? 0,
      listMs: row?.list_ms ?? 0,
      headRequests: row?.head_requests ?? 0,
      headMs: row?.head_ms ?? 0,
      getRequests: row?.get_requests ?? 0,
      getBytes: row?.get_bytes ?? 0,
      rangeGetRequests: row?.range_get_requests ?? 0,
      rangeGetBytes: row?.range_get_bytes ?? 0,
      putRequests: row?.put_requests ?? 0,
      putMs: row?.put_ms ?? 0,
      deleteRequests: row?.delete_requests ?? 0,
      deleteMs: row?.delete_ms ?? 0,
      putAllowed: row?.put_allowed ?? 0,
      putRejectedQuota: row?.put_rejected_quota ?? 0,
      putFailed: row?.put_failed ?? 0,
      putUnknown: row?.put_unknown ?? 0,
      reconcileCount: state?.reconcile_count ?? 0,
      lastReconcileAt: state?.reconciled_at ?? null,
      lastReconcileMs: state?.last_reconcile_ms ?? 0,
      lastDriftBytes: state?.last_drift_bytes ?? 0,
      lastDriftObjects: state?.last_drift_objects ?? 0,
    };
  }

  private addMetricsSync(delta: Partial<Record<keyof LayerfsStorageOpMetrics | "putAllowed" | "putRejectedQuota" | "putFailed" | "putUnknown", number>>): void {
    this.ensureTables();
    this.sql.exec("INSERT OR IGNORE INTO store_metrics (id) VALUES (1)");
    this.sql.exec(
      `UPDATE store_metrics SET
        list_requests = list_requests + ?, list_pages = list_pages + ?, list_ms = list_ms + ?,
        head_requests = head_requests + ?, head_ms = head_ms + ?,
        get_requests = get_requests + ?, get_bytes = get_bytes + ?,
        range_get_requests = range_get_requests + ?, range_get_bytes = range_get_bytes + ?,
        put_requests = put_requests + ?, put_ms = put_ms + ?,
        delete_requests = delete_requests + ?, delete_ms = delete_ms + ?,
        put_allowed = put_allowed + ?, put_rejected_quota = put_rejected_quota + ?,
        put_failed = put_failed + ?, put_unknown = put_unknown + ?
      WHERE id = 1`,
      delta.listRequests ?? 0, delta.listPages ?? 0, clampDurationMs(delta.listMs ?? 0),
      delta.headRequests ?? 0, clampDurationMs(delta.headMs ?? 0),
      delta.getRequests ?? 0, delta.getBytes ?? 0,
      delta.rangeGetRequests ?? 0, delta.rangeGetBytes ?? 0,
      delta.putRequests ?? 0, clampDurationMs(delta.putMs ?? 0),
      delta.deleteRequests ?? 0, clampDurationMs(delta.deleteMs ?? 0),
      delta.putAllowed ?? 0, delta.putRejectedQuota ?? 0, delta.putFailed ?? 0, delta.putUnknown ?? 0,
    );
  }

  private expireStaleLeasesSync(nowMs: number): void {
    const expired = this.sql.exec<Pick<ReservationRow, "lease_id" | "object_key" | "op">>(
      "SELECT lease_id, object_key, op FROM reservations WHERE status = 'reserved' AND expires_at <= ?",
      nowMs,
    ).toArray();
    if (expired.length === 0) return;

    let unknownPuts = 0;
    const keysToWake = new Set<string>();
    for (const row of expired) {
      this.activeLeaseIds.delete(row.lease_id);
      keysToWake.add(row.object_key);
      if (row.op !== "delete") unknownPuts += 1;
      this.sql.exec("UPDATE reservations SET status = 'unknown' WHERE lease_id = ?", row.lease_id);
    }
    const state = this.sql.exec<Pick<StoreStateRow, "store_key" | "status">>("SELECT store_key, status FROM store_state WHERE id = 1").toArray()[0];
    if (state?.status === "ready") this.sql.exec("UPDATE store_state SET status = 'reconcile_required' WHERE id = 1");
    if (unknownPuts > 0) this.addMetricsSync({ putUnknown: unknownPuts });
    this.onDiag?.({
      level: "warn",
      event: "layerfs_quota_lease_expired",
      code: "lease_expired",
      detail: { expiredCount: expired.length, storeKeyPrefix: state?.store_key.slice(0, 8) ?? "" },
    });
    for (const key of keysToWake) this.wakeKey(key);
  }

  private activeReservedSumSync(): number {
    return this.sql.exec<{ total: number }>(
      "SELECT COALESCE(SUM(reserved_delta), 0) AS total FROM reservations WHERE status IN ('reserved', 'unknown')",
    ).toArray()[0]?.total ?? 0;
  }

  private wakeKey(objectKey: string): void {
    const set = this.keyWaiters.get(objectKey);
    if (!set) return;
    this.keyWaiters.delete(objectKey);
    for (const wake of set) wake();
  }

  private wakeReconcileWaiters(): void {
    for (const wake of this.reconcileWaiters) wake();
    this.reconcileWaiters.clear();
  }

  private waitForKey(objectKey: string, maxWaitMs: number): Promise<void> {
    let set = this.keyWaiters.get(objectKey);
    if (!set) {
      set = new Set();
      this.keyWaiters.set(objectKey, set);
    }
    return waitOnSignalSet(set, maxWaitMs, () => {
      if (this.keyWaiters.get(objectKey) === set) this.keyWaiters.delete(objectKey);
    });
  }

  private async withKeyMutex<T>(objectKey: string, work: () => Promise<T>): Promise<T> {
    const prior = this.keyMutexes.get(objectKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = prior.then(() => current);
    this.keyMutexes.set(objectKey, tail);
    await prior;
    try {
      return await work();
    } finally {
      release();
      if (this.keyMutexes.get(objectKey) === tail) this.keyMutexes.delete(objectKey);
    }
  }

  private syncAlarm(retryBackoffMs?: number): Promise<void> {
    if (!this.scheduleAlarm) return Promise.resolve();
    this.alarmQueue = this.alarmQueue.then(async () => {
      const state = this.sql.exec<Pick<StoreStateRow, "status" | "reconciled_at">>("SELECT status, reconciled_at FROM store_state WHERE id = 1").toArray()[0];
      if (!state) {
        await this.scheduleAlarm!(null);
        return;
      }
      const nextLease = this.sql.exec<{ min_exp: number | null }>("SELECT MIN(expires_at) AS min_exp FROM reservations WHERE status = 'reserved'").toArray()[0]?.min_exp ?? null;
      const now = this.now();
      let desired: number | null = nextLease;
      if (state.status === "reconcile_required") {
        const soon = now + Math.max(250, retryBackoffMs ?? 1_000);
        desired = desired === null ? soon : Math.min(desired, soon);
      } else if (state.status === "ready" && this.reconcileIntervalMs > 0 && state.reconciled_at !== null) {
        const periodicAt = state.reconciled_at + this.reconcileIntervalMs;
        desired = desired === null ? periodicAt : Math.min(desired, periodicAt);
      }
      await this.scheduleAlarm!(desired);
    }).catch(() => {});
    return this.alarmQueue;
  }

  private async runReconcileSingleFlight(
    storeKey: string,
    options: { force?: boolean; maxPages?: number; pageLimit?: number; opMetrics?: LayerfsStorageOpMetrics } = {},
  ): Promise<{ reconciled: boolean; status: LayerfsLedgerStatus }> {
    while (this.reconcilePromise) {
      const prev = await this.reconcilePromise;
      if (!options.force) return prev;
    }

    const work = (async (): Promise<{ reconciled: boolean; status: LayerfsLedgerStatus }> => {
      this.reconcileWaiting = true;
      try {
        const drainDeadline = this.now() + this.sameKeyWaitMs;
        const drainStartWall = performance.now();
        while (true) {
          const now = this.now();
          this.expireStaleLeasesSync(now);
          const active = this.sql.exec<{ cnt: number; min_exp: number | null }>(
            "SELECT COUNT(*) AS cnt, MIN(expires_at) AS min_exp FROM reservations WHERE status = 'reserved'",
          ).toArray()[0];
          if (!active || active.cnt === 0) break;
          const remaining = Math.min(drainDeadline - now, this.sameKeyWaitMs - (performance.now() - drainStartWall));
          if (remaining <= 0) {
            const cur = this.ensureStoreSync(storeKey);
            await this.syncAlarm();
            return { reconciled: false, status: asLedgerStatus(cur.status) };
          }
          await waitOnSignalSet(this.reconcileWaiters, Math.min(remaining, Math.max(5, (active.min_exp ?? now) - now + 5)));
        }

        const beforeState = this.ensureStoreSync(storeKey);
        const startGen = beforeState.generation;
        const startedAt = this.now();
        let scan: LayerfsScanResult;
        try {
          scan = await scanLayerfsUsage(this.bucket, storeKey, {
            maxPages: options.maxPages ?? this.maxPages,
            pageLimit: options.pageLimit ?? this.pageLimit,
          });
        } catch {
          const cur = this.ensureStoreSync(storeKey);
          if (cur.status === "ready") this.sql.exec("UPDATE store_state SET status = 'reconcile_required' WHERE id = 1");
          this.onDiag?.({ level: "error", event: "layerfs_quota_reconcile_failed", code: "r2_list_failed", detail: { storeKeyPrefix: storeKey.slice(0, 8), status: cur.status } });
          await this.syncAlarm(5_000);
          return { reconciled: false, status: asLedgerStatus(this.ensureStoreSync(storeKey).status) };
        }

        this.addMetricsSync({ listRequests: scan.listCalls, listPages: scan.listPages, listMs: scan.listMs });
        if (options.opMetrics) {
          options.opMetrics.listRequests += scan.listCalls;
          options.opMetrics.listPages += scan.listPages;
          options.opMetrics.listMs += scan.listMs;
        }

        const currentState = this.ensureStoreSync(storeKey);
        if (currentState.generation !== startGen) return { reconciled: true, status: asLedgerStatus(currentState.status) };

        const finishedAt = this.now();
        const reconcileMs = Math.max(0, finishedAt - startedAt);
        const driftBytes = scan.bytes - currentState.committed_bytes;
        const driftObjects = scan.objects - currentState.committed_objects;
        const nextStatus: LayerfsLedgerStatus = scan.truncated ? "truncated" : "ready";

        if (!scan.truncated) this.sql.exec("DELETE FROM reservations WHERE status = 'unknown'");
        this.sql.exec(
          `UPDATE store_state SET
            status = ?, committed_bytes = ?, committed_objects = ?,
            generation = generation + CASE WHEN ? = 1 THEN 0 ELSE 1 END,
            initialized_at = COALESCE(initialized_at, ?),
            reconciled_at = CASE WHEN ? = 1 THEN reconciled_at ELSE ? END,
            last_reconcile_ms = ?,
            last_drift_bytes = CASE WHEN ? = 1 THEN last_drift_bytes ELSE ? END,
            last_drift_objects = CASE WHEN ? = 1 THEN last_drift_objects ELSE ? END,
            reconcile_count = reconcile_count + CASE WHEN ? = 1 THEN 0 ELSE 1 END
          WHERE id = 1`,
          nextStatus, scan.bytes, scan.objects,
          scan.truncated ? 1 : 0,
          finishedAt,
          scan.truncated ? 1 : 0, finishedAt, reconcileMs,
          scan.truncated ? 1 : 0, driftBytes,
          scan.truncated ? 1 : 0, driftObjects,
          scan.truncated ? 1 : 0,
        );

        if (scan.truncated) {
          this.onDiag?.({ level: "warn", event: "layerfs_quota_truncated", code: "listing_truncated", detail: { storeKeyPrefix: storeKey.slice(0, 8), partialObjects: scan.objects, partialBytes: scan.bytes, listPages: scan.listPages } });
        } else if (currentState.status !== "uninitialized" && (driftBytes !== 0 || driftObjects !== 0)) {
          this.onDiag?.({ level: "warn", event: "layerfs_quota_reconcile_drift", code: "quota_drift", detail: { storeKeyPrefix: storeKey.slice(0, 8), driftBytes, driftObjects, objects: scan.objects, bytes: scan.bytes } });
        }
        await this.syncAlarm();
        return { reconciled: true, status: nextStatus };
      } finally {
        this.reconcileWaiting = false;
        this.reconcilePromise = null;
        this.wakeReconcileWaiters();
        for (const key of this.keyWaiters.keys()) this.wakeKey(key);
      }
    })();

    this.reconcilePromise = work;
    return work;
  }

  /**
   * Shared per-key turn acquisition loop for PUT and DELETE:
   * optionally reconciles uninitialized/unknown state, waits for active same-key leases, and executes `work` under `keyMutex`.
   */
  private async runWithKeySlot<T>(
    storeKey: string,
    objectKey: string,
    options: { requireReady: boolean; opMetrics: LayerfsStorageOpMetrics },
    onUnavailable: (code: string, message: string, status: LayerfsLedgerStatus) => T,
    work: (state: StoreStateRow, remainingWaitMs: number) => Promise<{ kind: "done"; value: T } | { kind: "wait"; waitMs: number } | { kind: "retry" }>,
  ): Promise<T> {
    const waitDeadline = this.now() + this.sameKeyWaitMs;
    const waitStartWall = performance.now();

    while (true) {
      const now = this.now();
      const state = this.ensureStoreSync(storeKey);
      this.expireStaleLeasesSync(now);
      const remaining = Math.min(waitDeadline - now, this.sameKeyWaitMs - (performance.now() - waitStartWall));

      if (this.reconcileWaiting) {
        if (remaining <= 0) return onUnavailable("ServiceUnavailable", "Store quota reconciliation in progress", asLedgerStatus(state.status));
        await waitOnSignalSet(this.reconcileWaiters, remaining);
        continue;
      }

      const refreshed = this.ensureStoreSync(storeKey);
      const status = asLedgerStatus(refreshed.status);

      if (options.requireReady && (status === "uninitialized" || status === "reconcile_required")) {
        const rec = await this.runReconcileSingleFlight(storeKey, { opMetrics: options.opMetrics });
        if (!rec.reconciled) return onUnavailable("ServiceUnavailable", "Unable to verify store quota via reconciliation", rec.status);
        continue;
      }

      if (options.requireReady && status === "truncated") {
        return onUnavailable("InsufficientStorage", `Store quota unverified: object listing truncated (partial ${refreshed.committed_bytes})`, status);
      }

      const step = await this.withKeyMutex(objectKey, async () => {
        const innerNow = this.now();
        this.expireStaleLeasesSync(innerNow);
        const curState = this.ensureStoreSync(storeKey);
        if (this.reconcileWaiting || (options.requireReady && asLedgerStatus(curState.status) !== "ready")) {
          return { kind: "retry" as const };
        }
        const statusFilter = options.requireReady ? "('reserved', 'unknown')" : "('reserved')";
        const active = this.sql.exec<Pick<ReservationRow, "lease_id" | "status" | "expires_at">>(
          `SELECT lease_id, status, expires_at FROM reservations WHERE object_key = ? AND status IN ${statusFilter} LIMIT 1`,
          objectKey,
        ).toArray()[0];

        if (active) {
          if (active.status === "unknown") {
            this.sql.exec("UPDATE store_state SET status = 'reconcile_required' WHERE id = 1");
            return { kind: "retry" as const };
          }
          const rem = Math.min(waitDeadline - innerNow, this.sameKeyWaitMs - (performance.now() - waitStartWall));
          if (rem <= 0) {
            return { kind: "done" as const, value: onUnavailable("ServiceUnavailable", "Concurrent operation on same object key timed out", asLedgerStatus(curState.status)) };
          }
          return { kind: "wait" as const, waitMs: Math.min(rem, Math.max(5, active.expires_at - innerNow + 5)) };
        }
        return work(curState, Math.min(waitDeadline - innerNow, this.sameKeyWaitMs - (performance.now() - waitStartWall)));
      });

      if (step.kind === "done") return step.value;
      if (step.kind === "wait") await this.waitForKey(objectKey, step.waitMs);
    }
  }

  private applyPutSettlementSync(state: StoreStateRow, lease: ReservationRow): { nextBytes: number; nextObjects: number } {
    const nextBytes = Math.max(0, state.committed_bytes + lease.new_bytes - (lease.old_size ?? 0));
    const nextObjects = Math.max(0, state.committed_objects + (lease.old_size === null ? 1 : 0));
    this.sql.exec("UPDATE store_state SET committed_bytes = ?, committed_objects = ? WHERE id = 1", nextBytes, nextObjects);
    this.sql.exec("DELETE FROM reservations WHERE lease_id = ?", lease.lease_id);
    this.activeLeaseIds.delete(lease.lease_id);
    return { nextBytes, nextObjects };
  }

  private loadLeaseSync(leaseId: string): ReservationRow | undefined {
    return this.sql.exec<ReservationRow>(`SELECT ${LEASE_COLS} FROM reservations WHERE lease_id = ?`, leaseId).toArray()[0];
  }

  private recordStaleGenerationMutation(state: StoreStateRow, lease: ReservationRow | undefined, opDelta: Partial<Record<keyof LayerfsStorageOpMetrics | "putUnknown", number>>): LayerfsLedgerStatus {
    if (lease) {
      this.sql.exec("DELETE FROM reservations WHERE lease_id = ?", lease.lease_id);
      this.activeLeaseIds.delete(lease.lease_id);
      this.wakeKey(lease.object_key);
    }
    this.addMetricsSync(opDelta);
    if (state.status === "ready") this.sql.exec("UPDATE store_state SET status = 'reconcile_required' WHERE id = 1");
    this.wakeReconcileWaiters();
    return asLedgerStatus(this.sql.exec<Pick<StoreStateRow, "status">>("SELECT status FROM store_state WHERE id = 1").toArray()[0]!.status);
  }

  /** Atomically reserve quota for an object PUT, serializing same-key mutations cleanly. */
  async reservePut(input: { storeKey: string; objectKey: string; newBytes: number; maxBytes: number; leaseTtlMs?: number }): Promise<ReservePutResult> {
    this.assertValidScope(input.storeKey, input.objectKey);
    if (!Number.isSafeInteger(input.newBytes) || input.newBytes < 0 || !Number.isFinite(input.maxBytes) || input.maxBytes <= 0) {
      throw new Error("invalid_quota_request");
    }
    const opMetrics = emptyStorageOpMetrics();
    const ttlMs = Math.max(50, Math.min(300_000, Math.trunc(input.leaseTtlMs ?? this.leaseTtlMs)));

    return this.runWithKeySlot<ReservePutResult>(
      input.storeKey,
      input.objectKey,
      { requireReady: true, opMetrics },
      (code, message, status) => {
        if (code === "InsufficientStorage") this.addMetricsSync({ putRejectedQuota: 1 });
        return { ok: false, kind: code === "InsufficientStorage" ? "quota_exceeded" : "unavailable", code, message, status, opMetrics };
      },
      async curState => {
        const startGen = curState.generation;
        const headStart = performance.now();
        let headObj: R2Object | null;
        try {
          headObj = await this.bucket.head(input.objectKey);
        } catch {
          const headMs = Math.round(Math.max(0, performance.now() - headStart));
          opMetrics.headRequests += 1;
          opMetrics.headMs += headMs;
          this.addMetricsSync({ headRequests: 1, headMs });
          return { kind: "done", value: { ok: false, kind: "unavailable", code: "ServiceUnavailable", message: "Failed to inspect existing object size", status: asLedgerStatus(curState.status), opMetrics } };
        }
        const headMs = Math.round(Math.max(0, performance.now() - headStart));
        opMetrics.headRequests += 1;
        opMetrics.headMs += headMs;
        this.addMetricsSync({ headRequests: 1, headMs });

        const postNow = this.now();
        this.expireStaleLeasesSync(postNow);
        const latest = this.ensureStoreSync(input.storeKey);
        if (latest.generation !== startGen || asLedgerStatus(latest.status) !== "ready" || this.reconcileWaiting) {
          return { kind: "retry" };
        }

        const oldSize = headObj ? headObj.size : null;
        const oldEtag = headObj ? headObj.httpEtag : null;
        const projectedBytes = latest.committed_bytes + this.activeReservedSumSync() + input.newBytes - (oldSize ?? 0);
        if (projectedBytes > input.maxBytes) {
          this.addMetricsSync({ putRejectedQuota: 1 });
          return { kind: "done", value: { ok: false, kind: "quota_exceeded", code: "InsufficientStorage", message: `Store quota exceeded (${projectedBytes} > ${input.maxBytes})`, status: asLedgerStatus(latest.status), opMetrics } };
        }

        const leaseId = crypto.randomUUID();
        this.sql.exec(
          `INSERT INTO reservations (lease_id, object_key, op, old_size, old_etag, new_bytes, reserved_delta, status, generation, created_at, expires_at)
           VALUES (?, ?, 'put', ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
          leaseId, input.objectKey, oldSize, oldEtag, input.newBytes, Math.max(0, input.newBytes - (oldSize ?? 0)),
          latest.generation, postNow, postNow + ttlMs,
        );
        this.activeLeaseIds.add(leaseId);
        this.addMetricsSync({ putAllowed: 1 });
        await this.syncAlarm();
        return { kind: "done", value: { ok: true, leaseId, generation: latest.generation, status: asLedgerStatus(latest.status), opMetrics } };
      },
    );
  }

  /** Settle a successful R2 PUT idempotently and record PUT latency. */
  async commitPut(input: { storeKey: string; leaseId: string; generation: number; putMs: number }): Promise<CommitPutResult> {
    const state = this.ensureStoreSync(input.storeKey);
    const lease = this.loadLeaseSync(input.leaseId);
    if (!lease) {
      if (input.generation !== state.generation) {
        const nextStatus = this.recordStaleGenerationMutation(state, undefined, {});
        await this.syncAlarm();
        const after = this.ensureStoreSync(input.storeKey);
        return { ok: true, staleGeneration: true, status: nextStatus, objects: after.committed_objects, bytes: after.committed_bytes };
      }
      return { ok: true, status: asLedgerStatus(state.status), objects: state.committed_objects, bytes: state.committed_bytes };
    }

    if (lease.generation !== state.generation) {
      const nextStatus = this.recordStaleGenerationMutation(state, lease, { putRequests: 1, putMs: input.putMs });
      await this.syncAlarm();
      const after = this.ensureStoreSync(input.storeKey);
      return { ok: true, staleGeneration: true, status: nextStatus, objects: after.committed_objects, bytes: after.committed_bytes };
    }

    const { nextBytes, nextObjects } = this.applyPutSettlementSync(state, lease);
    this.addMetricsSync({ putRequests: 1, putMs: input.putMs });
    this.wakeKey(lease.object_key);
    this.wakeReconcileWaiters();
    await this.syncAlarm();
    return { ok: true, status: asLedgerStatus(state.status), objects: nextObjects, bytes: nextBytes };
  }

  /**
   * Verify R2 object state after a failed/errored PUT:
   * releases lease if R2 is definitively unchanged, commits if R2 actually persisted the new object,
   * or retains the reservation as unknown/reconcile_required when outcome cannot be proven.
   */
  async settlePutAfterError(input: { storeKey: string; leaseId: string; generation: number; putMs: number }): Promise<SettlePutErrorResult> {
    const initialState = this.ensureStoreSync(input.storeKey);
    const initialLease = this.loadLeaseSync(input.leaseId);
    if (!initialLease) {
      this.activeLeaseIds.delete(input.leaseId);
      if (input.generation !== initialState.generation) {
        const nextStatus = this.recordStaleGenerationMutation(initialState, undefined, {});
        await this.syncAlarm();
        return { outcome: "unknown", status: nextStatus, headRequests: 0, headMs: 0 };
      }
      return { outcome: "released", status: asLedgerStatus(initialState.status), headRequests: 0, headMs: 0 };
    }

    return this.withKeyMutex(initialLease.object_key, async () => {
      const state = this.ensureStoreSync(input.storeKey);
      const lease = this.loadLeaseSync(input.leaseId);
      if (!lease) {
        this.activeLeaseIds.delete(input.leaseId);
        if (input.generation !== state.generation) {
          const nextStatus = this.recordStaleGenerationMutation(state, undefined, {});
          await this.syncAlarm();
          return { outcome: "unknown", status: nextStatus, headRequests: 0, headMs: 0 };
        }
        return { outcome: "released", status: asLedgerStatus(state.status), headRequests: 0, headMs: 0 };
      }
      if (lease.generation !== state.generation) {
        const nextStatus = this.recordStaleGenerationMutation(state, lease, { putRequests: 1, putMs: input.putMs, putUnknown: 1 });
        await this.syncAlarm();
        return { outcome: "unknown", status: nextStatus, headRequests: 0, headMs: 0 };
      }

      const objectKey = lease.object_key;
      const oldSize = lease.old_size;
      const oldEtag = lease.old_etag;
      const newBytes = lease.new_bytes;

      const headStart = performance.now();
      let headObj: R2Object | null | undefined;
      let headFailed = false;
      try {
        headObj = await this.bucket.head(objectKey);
      } catch {
        headFailed = true;
      }
      const headMs = Math.round(Math.max(0, performance.now() - headStart));

      // Re-read store_state and lease after async R2 HEAD because concurrent other-key settlements,
      // lease expiry, reconciliation, or purge may have mutated SQLite while HEAD was in flight.
      const latestState = this.ensureStoreSync(input.storeKey);
      const latestLease = this.loadLeaseSync(input.leaseId);
      if (!latestLease) {
        this.activeLeaseIds.delete(input.leaseId);
        if (input.generation !== latestState.generation) {
          const nextStatus = this.recordStaleGenerationMutation(latestState, undefined, {
            headRequests: 1,
            headMs,
            putRequests: 1,
            putMs: input.putMs,
            putUnknown: 1,
          });
          await this.syncAlarm();
          return { outcome: "unknown", status: nextStatus, headRequests: 1, headMs };
        }
        this.addMetricsSync({ headRequests: 1, headMs });
        await this.syncAlarm();
        return { outcome: "released", status: asLedgerStatus(latestState.status), headRequests: 1, headMs };
      }

      if (latestLease.generation !== latestState.generation) {
        const nextStatus = this.recordStaleGenerationMutation(latestState, latestLease, {
          headRequests: 1,
          headMs,
          putRequests: 1,
          putMs: input.putMs,
          putUnknown: 1,
        });
        await this.syncAlarm();
        return { outcome: "unknown", status: nextStatus, headRequests: 1, headMs };
      }

      if (!headFailed) {
        const unchanged =
          (oldSize === null && headObj === null) ||
          (oldSize !== null && headObj !== null && headObj !== undefined && headObj.size === oldSize && headObj.httpEtag === oldEtag);

        if (unchanged) {
          this.sql.exec("DELETE FROM reservations WHERE lease_id = ?", input.leaseId);
          this.activeLeaseIds.delete(input.leaseId);
          this.addMetricsSync({ headRequests: 1, headMs, putRequests: 1, putMs: input.putMs, putFailed: 1 });
          this.wakeKey(objectKey);
          this.wakeReconcileWaiters();
          await this.syncAlarm();
          return { outcome: "released", status: asLedgerStatus(this.ensureStoreSync(input.storeKey).status), headRequests: 1, headMs };
        }

        const committedOnProbe =
          headObj !== null && headObj !== undefined && headObj.size === newBytes && (oldSize === null || headObj.httpEtag !== oldEtag);
        if (committedOnProbe) {
          this.applyPutSettlementSync(latestState, latestLease);
          this.addMetricsSync({ headRequests: 1, headMs, putRequests: 1, putMs: input.putMs });
          this.wakeKey(objectKey);
          this.wakeReconcileWaiters();
          await this.syncAlarm();
          return { outcome: "committed_on_probe", status: asLedgerStatus(this.ensureStoreSync(input.storeKey).status), headRequests: 1, headMs };
        }
      }

      this.sql.exec("UPDATE reservations SET status = 'unknown' WHERE lease_id = ?", input.leaseId);
      this.activeLeaseIds.delete(input.leaseId);
      if (latestState.status === "ready") this.sql.exec("UPDATE store_state SET status = 'reconcile_required' WHERE id = 1");
      this.addMetricsSync({ headRequests: 1, headMs, putRequests: 1, putMs: input.putMs, putUnknown: 1 });
      this.onDiag?.({
        level: "warn",
        event: "layerfs_quota_unknown",
        code: headFailed ? "head_probe_failed" : "write_outcome_unknown",
        detail: { storeKeyPrefix: input.storeKey.slice(0, 8), reservedDelta: latestLease.reserved_delta },
      });
      this.wakeKey(objectKey);
      this.wakeReconcileWaiters();
      await this.syncAlarm();
      return { outcome: "unknown", status: asLedgerStatus(this.ensureStoreSync(input.storeKey).status), headRequests: 1, headMs };
    });
  }

  /** Explicitly transition an active PUT lease to unknown/reconcile_required without releasing reserved capacity. */
  async markUnknown(input: { storeKey: string; leaseId: string; putMs?: number }): Promise<{ status: LayerfsLedgerStatus }> {
    const state = this.ensureStoreSync(input.storeKey);
    const lease = this.loadLeaseSync(input.leaseId);
    if (!lease) {
      this.activeLeaseIds.delete(input.leaseId);
      return { status: asLedgerStatus(state.status) };
    }
    this.sql.exec("UPDATE reservations SET status = 'unknown' WHERE lease_id = ?", input.leaseId);
    this.activeLeaseIds.delete(input.leaseId);
    if (state.status === "ready") this.sql.exec("UPDATE store_state SET status = 'reconcile_required' WHERE id = 1");
    this.addMetricsSync({ putRequests: 1, putMs: input.putMs ?? 0, putUnknown: 1 });
    this.wakeKey(lease.object_key);
    this.wakeReconcileWaiters();
    await this.syncAlarm();
    return { status: asLedgerStatus(this.ensureStoreSync(input.storeKey).status) };
  }

  /** Begin an object DELETE (never blocked by quota/truncation so users can always free space). */
  async beginDelete(input: { storeKey: string; objectKey: string; leaseTtlMs?: number }): Promise<BeginDeleteResult> {
    this.assertValidScope(input.storeKey, input.objectKey);
    const opMetrics = emptyStorageOpMetrics();
    const ttlMs = Math.max(50, Math.min(300_000, Math.trunc(input.leaseTtlMs ?? this.leaseTtlMs)));

    return this.runWithKeySlot<BeginDeleteResult>(
      input.storeKey,
      input.objectKey,
      { requireReady: false, opMetrics },
      (code, message, status) => ({ ok: false, code, message, status, opMetrics }),
      async curState => {
        const startGen = curState.generation;
        const headStart = performance.now();
        let oldSize: number | null = null;
        let oldEtag: string | null = null;
        let headKnown = true;
        try {
          const headObj = await this.bucket.head(input.objectKey);
          oldSize = headObj ? headObj.size : null;
          oldEtag = headObj ? headObj.httpEtag : null;
        } catch {
          headKnown = false;
        }
        const headMs = Math.round(Math.max(0, performance.now() - headStart));
        opMetrics.headRequests += 1;
        opMetrics.headMs += headMs;
        this.addMetricsSync({ headRequests: 1, headMs });

        const postNow = this.now();
        const latest = this.ensureStoreSync(input.storeKey);
        if (latest.generation !== startGen || this.reconcileWaiting) return { kind: "retry" };

        const leaseId = crypto.randomUUID();
        this.sql.exec(
          `INSERT INTO reservations (lease_id, object_key, op, old_size, old_etag, new_bytes, reserved_delta, status, generation, created_at, expires_at)
           VALUES (?, ?, 'delete', ?, ?, 0, 0, 'reserved', ?, ?, ?)`,
          leaseId, input.objectKey, headKnown ? oldSize : -1, oldEtag, latest.generation, postNow, postNow + ttlMs,
        );
        this.activeLeaseIds.add(leaseId);
        await this.syncAlarm();
        return { kind: "done", value: { ok: true, leaseId, generation: latest.generation, status: asLedgerStatus(latest.status), opMetrics } };
      },
    );
  }

  /** Finalize an object DELETE and update committed usage or flag reconciliation if truncated/unknown. */
  async commitDelete(input: { storeKey: string; leaseId: string; generation: number; deleteMs: number }): Promise<{ status: LayerfsLedgerStatus }> {
    const state = this.ensureStoreSync(input.storeKey);
    const lease = this.loadLeaseSync(input.leaseId);
    if (!lease) return { status: asLedgerStatus(state.status) };

    this.sql.exec("DELETE FROM reservations WHERE lease_id = ?", input.leaseId);
    this.activeLeaseIds.delete(input.leaseId);
    this.addMetricsSync({ deleteRequests: 1, deleteMs: input.deleteMs });

    if (lease.generation === state.generation) {
      const curStatus = asLedgerStatus(state.status);
      if (curStatus === "ready" && lease.old_size !== -1) {
        if (lease.old_size !== null) {
          this.sql.exec(
            "UPDATE store_state SET committed_bytes = ?, committed_objects = ? WHERE id = 1",
            Math.max(0, state.committed_bytes - lease.old_size),
            Math.max(0, state.committed_objects - 1),
          );
        }
      } else if (curStatus !== "uninitialized") {
        this.sql.exec("UPDATE store_state SET status = 'reconcile_required' WHERE id = 1");
      }
    }

    this.wakeKey(lease.object_key);
    this.wakeReconcileWaiters();
    await this.syncAlarm();
    return { status: asLedgerStatus(this.ensureStoreSync(input.storeKey).status) };
  }

  /** Release a DELETE reservation when R2 delete itself failed. */
  async releaseDelete(input: { storeKey: string; leaseId: string; generation: number; deleteMs: number }): Promise<{ status: LayerfsLedgerStatus }> {
    const state = this.ensureStoreSync(input.storeKey);
    const lease = this.loadLeaseSync(input.leaseId);
    if (lease) {
      this.sql.exec("DELETE FROM reservations WHERE lease_id = ?", input.leaseId);
      this.activeLeaseIds.delete(input.leaseId);
      this.addMetricsSync({ deleteRequests: 1, deleteMs: input.deleteMs });
      this.wakeKey(lease.object_key);
      this.wakeReconcileWaiters();
      await this.syncAlarm();
    }
    return { status: asLedgerStatus(state.status) };
  }

  async recordRead(input: { storeKey: string; kind: "get" | "range_get"; bytes: number }): Promise<void> {
    this.ensureStoreSync(input.storeKey);
    const bytes = Number.isFinite(input.bytes) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(input.bytes))) : 0;
    this.addMetricsSync(input.kind === "get" ? { getRequests: 1, getBytes: bytes } : { rangeGetRequests: 1, rangeGetBytes: bytes });
  }

  /** Force or lazily initialize/reconcile Store usage from R2 within bounded LIST pages. */
  async reconcile(input: { storeKey: string; force?: boolean; maxPages?: number; pageLimit?: number }): Promise<LayerfsQuotaSummary & { reconciled: boolean }> {
    this.ensureStoreSync(input.storeKey);
    const res = await this.runReconcileSingleFlight(input.storeKey, { force: input.force ?? true, maxPages: input.maxPages, pageLimit: input.pageLimit });
    return { ...(await this.summary({ storeKey: input.storeKey, maxBytes: Number.MAX_SAFE_INTEGER, skipAutoReconcile: true })), reconciled: res.reconciled };
  }

  /** Return authoritative Store quota summary, bootstrapping/reconciling once if state is uninitialized or unknown. */
  async summary(input: { storeKey: string; maxBytes: number; skipAutoReconcile?: boolean }): Promise<LayerfsQuotaSummary> {
    this.ensureStoreSync(input.storeKey);
    this.expireStaleLeasesSync(this.now());
    const status = asLedgerStatus(this.ensureStoreSync(input.storeKey).status);
    if (!input.skipAutoReconcile && (status === "uninitialized" || status === "reconcile_required")) {
      await this.runReconcileSingleFlight(input.storeKey);
    }

    const finalState = this.ensureStoreSync(input.storeKey);
    const finalStatus = asLedgerStatus(finalState.status);
    return {
      storeKey: input.storeKey,
      status: finalStatus,
      objects: finalState.committed_objects,
      bytes: finalState.committed_bytes,
      reservedBytes: this.activeReservedSumSync(),
      maxBytes: input.maxBytes,
      truncated: finalStatus === "truncated",
      reconciledAt: finalState.reconciled_at ?? null,
      driftBytes: finalState.last_drift_bytes,
      driftObjects: finalState.last_drift_objects,
      generation: finalState.generation,
      metrics: this.loadMetricsSync(),
    };
  }

  /** Reset ledger after a Store prefix purge, invalidating pre-purge in-flight leases via generation++. */
  async markPurged(input: {
    storeKey: string;
    truncated: boolean;
    listCalls?: number;
    listPages?: number;
    listMs?: number;
    deleteCalls?: number;
    deleteMs?: number;
  }): Promise<{ status: LayerfsLedgerStatus; generation: number }> {
    const state = this.ensureStoreSync(input.storeKey);
    const nextGen = state.generation + 1;
    const now = this.now();
    const nextStatus: LayerfsLedgerStatus = input.truncated ? "truncated" : "ready";
    const keys = this.sql.exec<Pick<ReservationRow, "object_key">>("SELECT DISTINCT object_key FROM reservations").toArray();
    this.sql.exec("DELETE FROM reservations");
    this.activeLeaseIds.clear();
    this.sql.exec(
      `UPDATE store_state SET
        status = ?, committed_bytes = 0, committed_objects = 0, generation = ?,
        initialized_at = COALESCE(initialized_at, ?),
        reconciled_at = CASE WHEN ? = 1 THEN reconciled_at ELSE ? END,
        last_drift_bytes = 0, last_drift_objects = 0
      WHERE id = 1`,
      nextStatus, nextGen, now, input.truncated ? 1 : 0, now,
    );
    this.addMetricsSync({
      listRequests: input.listCalls ?? 0, listPages: input.listPages ?? 0, listMs: input.listMs ?? 0,
      deleteRequests: input.deleteCalls ?? 0, deleteMs: input.deleteMs ?? 0,
    });
    for (const row of keys) this.wakeKey(row.object_key);
    this.wakeReconcileWaiters();
    await this.syncAlarm();
    return { status: nextStatus, generation: nextGen };
  }

  /** Alarm handler: promote expired leases and run periodic or recovery reconciliation. */
  async onAlarm(): Promise<{ reconciled: boolean; status: LayerfsLedgerStatus } | null> {
    this.ensureTables();
    const state = this.sql.exec<StoreStateRow>(`SELECT ${STATE_COLS} FROM store_state WHERE id = 1`).toArray()[0];
    if (!state) return null;

    const now = this.now();
    this.expireStaleLeasesSync(now);
    const refreshed = this.ensureStoreSync(state.store_key);
    const status = asLedgerStatus(refreshed.status);
    const periodicDue =
      status === "ready" &&
      this.reconcileIntervalMs > 0 &&
      refreshed.reconciled_at !== null &&
      now - refreshed.reconciled_at >= this.reconcileIntervalMs;

    if (status === "reconcile_required" || periodicDue) {
      const res = await this.runReconcileSingleFlight(state.store_key);
      await this.syncAlarm();
      return res;
    }
    await this.syncAlarm();
    return { reconciled: false, status };
  }
}
