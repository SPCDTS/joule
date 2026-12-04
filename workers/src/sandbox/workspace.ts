import type { DirectoryBackupRecord } from "@cloudflare/sandbox";
import { FILE_MAX_BYTES, sha256 } from "../media/model";
import { classifyError } from "../shared/diagnostics";
import { scopePrefix } from "../media/repository";
import {
  SCRATCH_ROOT,
  SandboxError,
  relativeSandboxPath,
  sandboxPath,
  type ExecResult,
  type ExportedOutput,
  type FileEdit,
  type ReadResult,
  type SandboxClient,
  type ScratchStamp,
  type SkillDirPackage,
} from "./client";

export const SCRATCH_TTL_MS = 48 * 3600_000;
export const SCRATCH_MAX_BYTES = 32 * 1024 * 1024;
export const SCRATCH_MAX_FILES = 5000;
const OUT_MAX_FILES = 10;
const OUT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const OP_RESULT_RETENTION = 32;
const OP_HISTORY_RETENTION_MS = 30 * 86400_000;
const OP_HISTORY_MAX_ROWS = 500;
const EPOCH = "workspace:epoch";

export type WorkspaceOperation = { kind: "exec"; command: string; cwd?: string; timeoutMs?: number }
  | { kind: "read"; path: string; offset?: number; limit?: number }
  | { kind: "write"; path: string; text: string }
  | { kind: "writeBytes"; path: string; data: Uint8Array }
  | { kind: "mkdir" | "remove"; path: string }
  | { kind: "edit"; path: string; edits: FileEdit[] };
export type WorkspaceOperationResult = ExecResult | ReadResult | { bytes: number } | { replaced: number } | { done: true };
export type WorkspaceRunResult = { status: "committed"; persistence: "committed"; result: WorkspaceOperationResult }
  | { status: "unknown"; persistence: "unknown"; operationId: string }
  | { status: "failed"; persistence: "failed"; error: string; issues?: unknown };
export type WorkspaceStorage = Pick<DurableObjectStorage, "get" | "put" | "delete" | "sql" | "transaction">;
export type ScratchStatus = { hasBackup: boolean; sizeBytes: number; updatedAt: number | null; expiresAt: number | null };
export type ScratchGcOptions = { dryRun?: boolean; graceMs?: number; batchSize?: number };
export type ScratchGcReport = { scanned: number; candidates: number; deleted: number; dryRun: boolean };

type OperationResultRef = { kind: "inline"; value: WorkspaceOperationResult } | { kind: "r2"; key: string };
type OperationRecord = { fingerprint: string; state: "executing" | "unknown" }
  | { fingerprint: string; state: "committed"; result: OperationResultRef }
  | { fingerprint: string; state: "expired" }
  | { fingerprint: string; state: "failed"; error: string; issues?: unknown };
type OpRow = { op_key: string; fingerprint: string; state: string; result_json: string | null; error: string | null; issues_json: string | null; updated_at: number };
type ScratchRow = { record_json: string; signature: string; updated_at: number; expires_at: number };
type ScratchSyncPlan =
  | { kind: "noop" }
  | { kind: "delete"; oldRecordJson: string }
  | { kind: "touch"; expiresAt: number }
  | { kind: "replace"; record: DirectoryBackupRecord; signature: string; updatedAt: number; expiresAt: number; oldRecordJson?: string };

function isScratchPath(path: string): boolean {
  return path === SCRATCH_ROOT || path.startsWith(SCRATCH_ROOT + "/");
}

/** 管理沙箱容器（/scratch 48h 归档、/out 自动导出、幂等回执）；长期资产统一存 ObjectFiles r2://。 */
export class WorkspaceManager {
  private queue: Promise<unknown> = Promise.resolve();
  private hydrated = false;
  private tablesReady = false;
  constructor(private readonly deps: {
    workspace: string;
    bucket: R2Bucket;
    storage: WorkspaceStorage;
    runtime: SandboxClient;
    resetRuntime(): Promise<unknown>;
    runtimeReady(): boolean;
    exportOutput?(relativePath: string, bytes: Uint8Array): Promise<ExportedOutput>;
    discardOutput?(ref: string): Promise<void>;
    onScratchChanged?(): Promise<void>;
    onDiag?(input: { level?: "warn" | "error"; event: string; error?: unknown; code?: string; detail?: Record<string, string | number | boolean | null> }): void;
    onTelemetryEvent?(kind: "scratch_restore_failed" | "out_export_failed"): void;
  }) {}

  private diag(input: { level?: "warn" | "error"; event: string; error?: unknown; code?: string; detail?: Record<string, string | number | boolean | null> }) {
    if (this.deps.onDiag) {
      this.deps.onDiag(input);
      return;
    }
    const payload = {
      event: input.event,
      ...(input.code ? { code: input.code } : {}),
      ...(input.error !== undefined ? classifyError(input.error) : {}),
      ...(input.detail ?? {}),
    };
    if (input.level === "error") console.error(payload);
    else console.warn(payload);
  }
  serial<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(work, work);
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  private ensureTables() {
    if (this.tablesReady) return;
    this.deps.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS workspace_ops (
        op_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL,
        revision TEXT NOT NULL,
        result_json TEXT,
        error TEXT,
        issues_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_ops_state_idx ON workspace_ops(state, updated_at);
      CREATE TABLE IF NOT EXISTS workspace_scratch (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        record_json TEXT NOT NULL,
        signature TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    this.tablesReady = true;
  }

  private loadOp(opKey: string): OperationRecord | undefined {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<OpRow>("SELECT op_key, fingerprint, state, result_json, error, issues_json, updated_at FROM workspace_ops WHERE op_key = ?", opKey).toArray()[0];
    if (!row) return undefined;
    if (row.state === "committed" && row.result_json) {
      return { fingerprint: row.fingerprint, state: "committed", result: JSON.parse(row.result_json) as OperationResultRef };
    }
    if (row.state === "failed") {
      return { fingerprint: row.fingerprint, state: "failed", error: row.error ?? "sandbox_error", ...(row.issues_json ? { issues: JSON.parse(row.issues_json) as unknown } : {}) };
    }
    if (row.state === "expired") return { fingerprint: row.fingerprint, state: "expired" };
    return { fingerprint: row.fingerprint, state: row.state === "unknown" ? "unknown" : "executing" };
  }

  private saveOp(opKey: string, record: OperationRecord, now = Date.now()) {
    this.ensureTables();
    const resultJson = record.state === "committed" ? JSON.stringify(record.result) : null;
    const error = record.state === "failed" ? record.error : null;
    const issuesJson = record.state === "failed" && record.issues !== undefined ? JSON.stringify(record.issues) : null;
    this.deps.storage.sql.exec(
      `INSERT INTO workspace_ops(op_key, fingerprint, state, revision, result_json, error, issues_json, updated_at)
       VALUES (?, ?, ?, '0', ?, ?, ?, ?)
       ON CONFLICT(op_key) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         state = excluded.state,
         result_json = excluded.result_json,
         error = excluded.error,
         issues_json = excluded.issues_json,
         updated_at = excluded.updated_at`,
      opKey, record.fingerprint, record.state, resultJson, error, issuesJson, now,
    );
  }

  private async expireOldOps(now = Date.now()) {
    this.ensureTables();
    const staleCommitted = this.deps.storage.sql.exec<{ op_key: string; result_json: string }>(
      `SELECT op_key, result_json FROM workspace_ops
       WHERE state = 'committed' AND result_json IS NOT NULL
       ORDER BY rowid DESC LIMIT -1 OFFSET ?`,
      OP_RESULT_RETENTION,
    ).toArray();
    const r2Keys: string[] = [];
    for (const row of staleCommitted) {
      this.deps.storage.sql.exec("UPDATE workspace_ops SET state = 'expired', result_json = NULL WHERE op_key = ?", row.op_key);
      try {
        const parsed = JSON.parse(row.result_json) as OperationResultRef;
        if (parsed.kind === "r2") r2Keys.push(parsed.key);
      } catch { /* ignore malformed historical entry */ }
    }
    if (r2Keys.length) {
      await this.deps.bucket.delete(r2Keys).catch(error => this.diag({ level: "error", event: "workspace_result_cleanup_failed", error, detail: { count: r2Keys.length } }));
    }
    this.deps.storage.sql.exec(
      "DELETE FROM workspace_ops WHERE state IN ('expired', 'failed') AND updated_at < ?",
      now - OP_HISTORY_RETENTION_MS,
    );
    this.deps.storage.sql.exec(
      `DELETE FROM workspace_ops WHERE state IN ('expired', 'failed') AND op_key IN (
         SELECT op_key FROM workspace_ops ORDER BY rowid DESC LIMIT -1 OFFSET ?
       )`,
      OP_HISTORY_MAX_ROWS,
    );
  }

  private async resultsPrefix(): Promise<string> { return `${await scopePrefix(this.deps.workspace)}/sandbox/results`; }
  private async scratchPrefix(): Promise<string> { return `${await scopePrefix(this.deps.workspace)}/scratch`; }

  private parseScratchRecord(recordJson: string): DirectoryBackupRecord | undefined {
    try { return JSON.parse(recordJson) as DirectoryBackupRecord; }
    catch { return undefined; }
  }

  private async deleteScratchObjectById(id: string, strict = false) {
    try {
      await this.deps.bucket.delete(`${await this.scratchPrefix()}/${id}.tar.zst`);
    } catch (error) {
      if (strict) throw error;
      this.diag({ level: "warn", event: "workspace_scratch_cleanup_failed", error });
    }
  }

  private async deleteScratchObject(recordJson: string, strict = false) {
    const parsed = this.parseScratchRecord(recordJson);
    if (parsed?.id) await this.deleteScratchObjectById(parsed.id, strict);
  }

  private async notifyScratchChanged() {
    try { await this.deps.onScratchChanged?.(); }
    catch (error) { this.diag({ level: "warn", event: "workspace_scratch_alarm_failed", error }); }
  }

  nextScratchExpiry(): number | null {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<{ expires_at: number }>("SELECT expires_at FROM workspace_scratch WHERE id = 1").toArray()[0];
    return row ? row.expires_at : null;
  }

  scratchStatus(): ScratchStatus {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, signature, updated_at, expires_at FROM workspace_scratch WHERE id = 1").toArray()[0];
    if (!row) return { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null };
    const parsed = this.parseScratchRecord(row.record_json);
    return { hasBackup: true, sizeBytes: parsed?.size ?? 0, updatedAt: row.updated_at, expiresAt: row.expires_at };
  }

  private async restoreScratchOnBoot() {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, signature, updated_at, expires_at FROM workspace_scratch WHERE id = 1").toArray()[0];
    if (!row) return;
    if (Date.now() >= row.expires_at) {
      await this.deleteScratchObject(row.record_json);
      this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id = 1");
      await this.notifyScratchChanged();
      return;
    }
    if (!this.deps.runtime.restoreScratch) return;
    try {
      const record = JSON.parse(row.record_json) as DirectoryBackupRecord;
      await this.deps.runtime.restoreScratch(record);
    } catch (error) {
      this.diag({ level: "warn", event: "workspace_scratch_restore_failed", error });
      this.deps.onTelemetryEvent?.("scratch_restore_failed");
      this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id = 1");
      await this.notifyScratchChanged();
    }
  }

  private async prepareScratchSync(inlineFingerprint?: ScratchStamp): Promise<ScratchSyncPlan> {
    if (!this.deps.runtime.backupScratch) return { kind: "noop" };
    const fp = inlineFingerprint ?? (this.deps.runtime.scratchFingerprint ? await this.deps.runtime.scratchFingerprint() : undefined);
    if (!fp) return { kind: "noop" };
    if (fp.overLimit || (fp.totalBytes ?? 0) > SCRATCH_MAX_BYTES || (fp.fileCount ?? 0) > SCRATCH_MAX_FILES) {
      throw new SandboxError("workspace_quota", [{
        path: SCRATCH_ROOT, code: "scratch_too_large",
        bytes: fp.totalBytes ?? 0, limit: SCRATCH_MAX_BYTES,
        files: fp.fileCount ?? 0, fileLimit: SCRATCH_MAX_FILES,
      }]);
    }
    this.ensureTables();
    const existing = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, signature, updated_at, expires_at FROM workspace_scratch WHERE id = 1").toArray()[0];
    if (fp.empty) return existing ? { kind: "delete", oldRecordJson: existing.record_json } : { kind: "noop" };
    const now = Date.now();
    if (existing && existing.signature === fp.signature) return { kind: "touch", expiresAt: now + SCRATCH_TTL_MS };
    const record = await this.deps.runtime.backupScratch();
    return {
      kind: "replace", record, signature: fp.signature, updatedAt: now, expiresAt: now + SCRATCH_TTL_MS,
      ...(existing ? { oldRecordJson: existing.record_json } : {}),
    };
  }

  private applyScratchPlan(plan: ScratchSyncPlan) {
    if (plan.kind === "noop") return;
    this.ensureTables();
    if (plan.kind === "delete") {
      this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id = 1");
      return;
    }
    if (plan.kind === "touch") {
      this.deps.storage.sql.exec("UPDATE workspace_scratch SET expires_at = ? WHERE id = 1", plan.expiresAt);
      return;
    }
    this.deps.storage.sql.exec(
      `INSERT INTO workspace_scratch(id, record_json, signature, updated_at, expires_at) VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET record_json = excluded.record_json, signature = excluded.signature, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
      JSON.stringify(plan.record), plan.signature, plan.updatedAt, plan.expiresAt,
    );
  }

  private async cleanupCommittedScratch(plan: ScratchSyncPlan) {
    if (plan.kind === "delete") {
      await this.deleteScratchObject(plan.oldRecordJson);
    } else if (plan.kind === "replace" && plan.oldRecordJson) {
      if (this.parseScratchRecord(plan.oldRecordJson)?.id !== plan.record.id) await this.deleteScratchObject(plan.oldRecordJson);
    }
  }

  private async ensureRuntime(): Promise<void> {
    if (this.hydrated && this.deps.runtimeReady()) return;
    this.hydrated = false;
    // DO 重新实例化时先杀旧容器，防止此前失联的命令继续写入。
    await this.deps.resetRuntime();
    await this.restoreScratchOnBoot();
    this.hydrated = true;
  }
  private async collectExecOutputs(exec: ExecResult): Promise<ExecResult> {
    if (exec.timedOut || exec.code === null) return exec;
    if (exec.outError) {
      if (exec.outError !== "output_limit") this.deps.onTelemetryEvent?.("out_export_failed");
      this.diag({ level: "warn", event: "workspace_out_export_failed", code: exec.outError });
      throw new Error(exec.outError);
    }
    const items = exec.outFiles ?? [];
    if (!items.length || !this.deps.runtime.readOutBlob || !this.deps.runtime.clearOut || !this.deps.exportOutput) {
      const { outFiles: _f, outError: _e, scratch: _s, ...clean } = exec;
      return clean;
    }
    if (items.length > OUT_MAX_FILES) {
      this.diag({ level: "warn", event: "workspace_out_export_failed", code: "output_limit" });
      throw new Error("output_limit");
    }
    let totalBytes = 0;
    for (const item of items) {
      relativeSandboxPath(item.path);
      totalBytes += item.bytes;
      if (item.bytes > FILE_MAX_BYTES || totalBytes > OUT_MAX_TOTAL_BYTES) {
        this.diag({ level: "warn", event: "workspace_out_export_failed", code: "output_limit" });
        throw new Error("output_limit");
      }
    }
    const outputs: ExportedOutput[] = [];
    try {
      for (const item of items) {
        const rel = relativeSandboxPath(item.path);
        const bytes = await this.deps.runtime.readOutBlob(rel);
        if (bytes.byteLength !== item.bytes || await sha256(bytes) !== item.sha256) throw new Error("blob_corrupt");
        outputs.push(await this.deps.exportOutput(rel, bytes));
      }
      await this.deps.runtime.clearOut();
    } catch (error) {
      this.deps.onTelemetryEvent?.("out_export_failed");
      this.diag({ level: "warn", event: "workspace_out_export_failed", error });
      if (outputs.length && this.deps.discardOutput) {
        await Promise.all(outputs.map(out => this.deps.discardOutput!(out.path).catch(() => {})));
      }
      throw error;
    }
    const { outFiles: _f, outError: _e, scratch: _s, ...clean } = exec;
    return { ...clean, outputs };
  }

  private async execute(operation: WorkspaceOperation): Promise<WorkspaceOperationResult> {
    switch (operation.kind) {
      case "exec": return this.deps.runtime.exec(operation.command, { cwd: operation.cwd, timeoutMs: operation.timeoutMs ?? 60000 });
      case "read": return this.deps.runtime.readFile(operation.path, { offset: operation.offset, limit: operation.limit });
      case "write": return this.deps.runtime.writeFile(operation.path, operation.text);
      case "writeBytes": return this.deps.runtime.writeFile(operation.path, operation.data);
      case "mkdir": await this.deps.runtime.mkdir(operation.path); return { done: true };
      case "remove": await this.deps.runtime.remove(operation.path); return { done: true };
      case "edit": return this.deps.runtime.editFile(operation.path, operation.edits);
      default: { const exhaustive: never = operation; throw new Error(`invalid_operation:${exhaustive}`); }
    }
  }

  run(input: { operationId: string; operation: WorkspaceOperation }): Promise<WorkspaceRunResult> {
    return this.serial(async () => {
      if (!input.operationId || input.operationId.length > 240) throw new Error("invalid_request");
      if (input.operation.kind === "read") {
        await this.ensureRuntime();
        return { status: "committed", persistence: "committed", result: await this.execute(input.operation) };
      }
      if (input.operation.kind === "writeBytes" && (!(input.operation.data instanceof Uint8Array) || input.operation.data.byteLength > FILE_MAX_BYTES)) throw new Error("too_large");
      const digest = input.operation.kind === "writeBytes" ? await sha256(input.operation.data) : undefined;
      const fingerprint = await sha256(JSON.stringify(input.operation.kind === "writeBytes"
        ? { ...input.operation, data: digest } : input.operation)), key = `workspace:op:${await sha256(input.operationId)}`;
      const previous = this.loadOp(key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error("operation_conflict");
        switch (previous.state) {
          case "executing": case "unknown":
            this.hydrated = false;
            this.saveOp(key, { ...previous, state: "unknown" });
            await this.deps.storage.put(EPOCH, (await this.deps.storage.get<number>(EPOCH) ?? 0) + 1);
            await this.deps.resetRuntime();
            return { status: "unknown", persistence: "unknown", operationId: input.operationId };
          case "expired": return { status: "failed", persistence: "failed", error: "operation_expired" };
          case "failed": return { status: "failed", persistence: "failed", error: previous.error, issues: previous.issues };
          case "committed": {
            if (previous.result.kind === "inline") return { status: "committed", persistence: "committed", result: previous.result.value };
            const object = await this.deps.bucket.get(previous.result.key);
            if (!object) throw new Error("workspace_result_missing");
            const result = await object.json<WorkspaceOperationResult>();
            return { status: "committed", persistence: "committed", result };
          }
        }
      }
      await this.ensureRuntime();
      const epoch = (await this.deps.storage.get<number>(EPOCH) ?? 0) + 1;
      await this.deps.storage.put(EPOCH, epoch);
      this.saveOp(key, { fingerprint, state: "executing" });
      let executed = false;
      let pendingScratch: ScratchSyncPlan = { kind: "noop" };
      let exportedOutputs: ExportedOutput[] = [];
      try {
        const rawResult = await this.execute(input.operation);
        executed = true;
        const inlineScratch = input.operation.kind === "exec" && "stdout" in rawResult ? rawResult.scratch : undefined;
        if ((input.operation.kind === "exec" && inlineScratch) || (input.operation.kind !== "exec" && isScratchPath(sandboxPath(input.operation.path)))) {
          pendingScratch = await this.prepareScratchSync(inlineScratch);
        }
        if (await this.deps.storage.get<number>(EPOCH) !== epoch) throw new Error("workspace_conflict");
        const result = input.operation.kind === "exec" && "stdout" in rawResult
          ? await this.collectExecOutputs(rawResult)
          : rawResult;
        if (input.operation.kind === "exec" && "outputs" in result && result.outputs?.length) exportedOutputs = result.outputs;
        const resultKey = `${await this.resultsPrefix()}/${await sha256(input.operationId)}`;
        const encodedResult = JSON.stringify(result);
        const storedResult: OperationResultRef = new TextEncoder().encode(encodedResult).length <= 32768 ? { kind: "inline", value: result } : { kind: "r2", key: resultKey };
        if (storedResult.kind === "r2") await this.deps.bucket.put(resultKey, encodedResult, { httpMetadata: { contentType: "application/json" } });
        await this.deps.storage.transaction(async tx => {
          if (await tx.get<number>(EPOCH) !== epoch) throw new Error("workspace_conflict");
        });
        this.applyScratchPlan(pendingScratch);
        this.saveOp(key, { fingerprint, state: "committed", result: storedResult });
        const committedScratch = pendingScratch;
        pendingScratch = { kind: "noop" };
        exportedOutputs = [];
        if (committedScratch.kind !== "noop") {
          await this.cleanupCommittedScratch(committedScratch);
          await this.notifyScratchChanged();
        }
        await this.expireOldOps();
        return { status: "committed", persistence: "committed", result };
      } catch (error) {
        if (pendingScratch.kind === "replace") await this.deleteScratchObjectById(pendingScratch.record.id);
        if (exportedOutputs.length && this.deps.discardOutput) {
          await Promise.all(exportedOutputs.map(item => this.deps.discardOutput!(item.path).catch(() => {})));
        }
        this.hydrated = false;
        const code = error instanceof Error ? error.message : "sandbox_error";
        if (!executed && code === "sandbox_unavailable" && input.operation.kind === "exec") {
          this.saveOp(key, { fingerprint, state: "unknown" });
          await this.deps.resetRuntime();
          return { status: "unknown", persistence: "unknown", operationId: input.operationId };
        }
        const passthrough = ["workspace_quota", "blob_corrupt", "workspace_conflict", "output_limit", "path_denied"];
        const failure = {
          fingerprint, state: "failed",
          error: executed && !passthrough.includes(code) ? "persistence_failed" : code,
          ...(error instanceof SandboxError && error.issues !== undefined ? { issues: error.issues } : {}),
        } satisfies OperationRecord;
        this.saveOp(key, failure);
        await this.deps.resetRuntime();
        return { status: "failed", persistence: "failed", error: failure.error, ...("issues" in failure ? { issues: failure.issues } : {}) };
      }
    });
  }

  readBlob(path: string, maxBytes = FILE_MAX_BYTES): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
    return this.serial(async () => {
      await this.ensureRuntime();
      const normalized = sandboxPath(path);
      const bytes = await this.deps.runtime.readBlob(normalized);
      if (bytes.byteLength > maxBytes) throw new Error("file_too_large");
      return { bytes, mime: "application/octet-stream", name: normalized.split("/").at(-1) ?? "file" };
    });
  }

  readSkillDir(path: string): Promise<SkillDirPackage> {
    return this.serial(async () => {
      await this.ensureRuntime();
      if (!this.deps.runtime.readSkillDir) throw new Error("sandbox_unavailable");
      return this.deps.runtime.readSkillDir(sandboxPath(path));
    });
  }

  list(path: string): ReturnType<SandboxClient["list"]> {
    return this.serial(async () => { await this.ensureRuntime(); return this.deps.runtime.list(path); });
  }

  resetRuntime(): Promise<{ reset: boolean }> {
    return this.serial(async () => {
      this.hydrated = false;
      await this.deps.storage.put(EPOCH, (await this.deps.storage.get<number>(EPOCH) ?? 0) + 1);
      return { reset: Boolean(await this.deps.resetRuntime()) };
    });
  }

  cleanupExpiredScratch(): Promise<{ cleared: boolean }> {
    return this.serial(() => this.cleanupExpiredScratchImpl());
  }

  private async cleanupExpiredScratchImpl() {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, expires_at FROM workspace_scratch WHERE id = 1").toArray()[0];
    if (!row || Date.now() < row.expires_at) return { cleared: false };
    await this.deleteScratchObject(row.record_json, true);
    this.deps.storage.sql.exec("DELETE FROM workspace_scratch WHERE id = 1");
    await this.notifyScratchChanged();
    return { cleared: true };
  }

  private async sweepPrefix(prefix: string, batch: number, dryRun: boolean, keep: (key: string, uploadedMs: number) => boolean) {
    let scanned = 0, candidates = 0, deleted = 0, cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
      const page = await this.deps.bucket.list({ prefix, limit: batch, ...(cursor ? { cursor } : {}) });
      scanned += page.objects.length;
      const keys = page.objects.filter(obj => !keep(obj.key, obj.uploaded.getTime())).map(obj => obj.key);
      candidates += keys.length;
      if (!dryRun && keys.length) {
        await this.deps.bucket.delete(keys);
        deleted += keys.length;
      }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    return { scanned, candidates, deleted };
  }

  gc(options: ScratchGcOptions = {}): Promise<ScratchGcReport> {
    return this.serial(async () => {
      const dryRun = options.dryRun ?? true;
      const now = Date.now();
      const grace = Math.max(3600_000, options.graceMs ?? 86400_000);
      const batch = Math.max(1, Math.min(500, options.batchSize ?? 100));
      this.ensureTables();

      if (!dryRun) await this.cleanupExpiredScratchImpl();

      const scratchRoot = await this.scratchPrefix();
      const row = this.deps.storage.sql.exec<ScratchRow>("SELECT record_json, expires_at FROM workspace_scratch WHERE id = 1").toArray()[0];
      const activeId = row && row.expires_at > now ? this.parseScratchRecord(row.record_json)?.id : undefined;
      const activeScratch = activeId ? `${scratchRoot}/${activeId}.tar.zst` : undefined;
      const scratchSweep = await this.sweepPrefix(
        `${scratchRoot}/`,
        batch,
        dryRun,
        (key, uploadedMs) => key === activeScratch || uploadedMs > now - grace,
      );

      const resultsRoot = await this.resultsPrefix();
      const recentResults = new Set(
        this.deps.storage.sql.exec<{ op_key: string }>("SELECT op_key FROM workspace_ops WHERE state='committed' AND result_json IS NOT NULL")
          .toArray().map(r => `${resultsRoot}/${r.op_key.slice("workspace:op:".length)}`),
      );
      const resultsSweep = await this.sweepPrefix(
        `${resultsRoot}/`,
        batch,
        dryRun,
        (key, uploadedMs) => recentResults.has(key) || uploadedMs > now - OP_HISTORY_RETENTION_MS,
      );

      return {
        scanned: scratchSweep.scanned + resultsSweep.scanned,
        candidates: scratchSweep.candidates + resultsSweep.candidates,
        deleted: scratchSweep.deleted + resultsSweep.deleted,
        dryRun,
      };
    });
  }
}
