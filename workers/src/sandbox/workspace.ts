import type { DirectoryBackupRecord } from "@cloudflare/sandbox";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { WorkspaceGc, type GcOptions } from "./workspace-gc";
import { FILE_MAX_BYTES, WORKSPACE_MAX_BYTES, sha256 } from "../media/model";
import { classifyError } from "../shared/diagnostics";
import { legacyScopePrefix, scopePrefix } from "../media/repository";
import {
  OUT_ROOT,
  SCRATCH_ROOT,
  SandboxError,
  type ExecResult,
  type ExportedOutput,
  type FileEdit,
  type ReadResult,
  type RuntimeSnapshot,
  type SandboxClient,
  type ScratchStamp,
} from "./client";

export const WORK_PERSISTENT_LIMIT = 10 * 1024 * 1024;
export const SCRATCH_TTL_MS = 48 * 3600_000;
export const SCRATCH_MAX_BYTES = 32 * 1024 * 1024;
export const SCRATCH_MAX_FILES = 5000;
const OUT_MAX_FILES = 10;
const OUT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const ALLOWED_ENV_NAMES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist", ".env.test"]);

/** 仅用于明文 /work 的敏感落盘拦截；绝不复用进 skill-state 加密通道。 */
export function findSensitiveWorkPaths(paths: readonly string[]): string[] {
  return paths.filter(rel => {
    const base = (rel.split("/").at(-1) ?? "").toLowerCase();
    if (!base) return false;
    if (base === ".env" || (base.startsWith(".env.") && !ALLOWED_ENV_NAMES.has(base))) return true;
    if (base === ".netrc" || base === "cookies.json" || base === "id_rsa" || base === "id_ed25519") return true;
    return /\.(?:pem|key|p12|pfx|sqlite|sqlite3|sqlite-wal|sqlite-shm)$/.test(base);
  });
}

const FileSchema = Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }), sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  bytes: Type.Integer({ minimum: 0, maximum: FILE_MAX_BYTES }), mime: Type.String({ maxLength: 200 }), mode: Type.Integer({ minimum: 0, maximum: 511 }) }, { additionalProperties: false });
const ManifestSchema = Type.Object({ schemaVersion: Type.Literal(1), workspace: Type.String({ minLength: 1, maxLength: 240 }),
  revision: Type.String({ pattern: "^[a-f0-9-]{1,64}$" }), parentRevision: Type.Union([Type.Null(), Type.String({ pattern: "^[a-f0-9-]{1,64}$" })]),
  files: Type.Array(FileSchema, { maxItems: 20000 }), directories: Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 20000 }),
  totalBytes: Type.Integer({ minimum: 0, maximum: WORKSPACE_MAX_BYTES }) }, { additionalProperties: false });
export type WorkspaceManifest = Static<typeof ManifestSchema>;
export type WorkspaceOperation = { kind: "exec"; command: string; cwd?: string; timeoutMs?: number }
  | { kind: "read"; path: string; offset?: number; limit?: number }
  | { kind: "write"; path: string; text: string }
  | { kind: "writeBytes"; path: string; data: Uint8Array; createOnly?: boolean }
  | { kind: "mkdir" | "remove"; path: string }
  | { kind: "edit"; path: string; edits: FileEdit[] };
export type WorkspaceOperationResult = ExecResult | ReadResult | { bytes: number } | { replaced: number } | { done: true };
export type WorkspaceRunResult = { status: "committed"; persistence: "committed"; revision: string; result: WorkspaceOperationResult }
  | { status: "unknown"; persistence: "unknown"; revision: string; operationId: string }
  | { status: "failed"; persistence: "failed"; revision: string; error: string; issues?: unknown };
export type WorkspaceCompareResult = { ok: true; manifest: WorkspaceManifest } | { ok: false; conflict: WorkspaceManifest };
export type WorkspaceStorage = Pick<DurableObjectStorage, "get" | "put" | "delete" | "sql" | "transaction">;
type OperationResultRef = { kind: "inline"; value: WorkspaceOperationResult } | { kind: "r2"; key: string };
type OperationRecord = { fingerprint: string; state: "executing" | "unknown"; revision: string }
  | { fingerprint: string; state: "committed"; revision: string; result: OperationResultRef }
  | { fingerprint: string; state: "expired"; revision: string }
  | { fingerprint: string; state: "failed"; revision: string; error: string; issues?: unknown };
type OpRow = { op_key: string; fingerprint: string; state: string; revision: string; result_json: string | null; error: string | null; issues_json: string | null; updated_at: number };
type ScratchRow = { record_json: string; signature: string; updated_at: number; expires_at: number };
type ScratchSyncPlan =
  | { kind: "noop" }
  | { kind: "delete"; oldRecordJson: string }
  | { kind: "touch"; expiresAt: number }
  | { kind: "replace"; record: DirectoryBackupRecord; signature: string; updatedAt: number; expiresAt: number; oldRecordJson?: string };
export type WorkspaceArchive = { savedAt: number; revision: string; record: DirectoryBackupRecord };
export const ARCHIVE = "workspace:archive";
const ARCHIVE_INTERVAL_MS = 15 * 60_000;
const OP_RESULT_RETENTION = 32;
const OP_HISTORY_RETENTION_MS = 30 * 86400_000;
const OP_HISTORY_MAX_ROWS = 500;
const HEAD = "workspace:head", EPOCH = "workspace:epoch";

export function relativeWorkPath(raw: string): string {
  const relative = raw.startsWith("/work/") ? raw.slice(6) : raw;
  if (!relative || relative.length > 1024 || relative.includes("\\") || relative.includes("\0") || relative.startsWith("/") || relative.split("/").some(part => !part || part === "." || part === "..")) throw new Error("path_denied");
  return relative;
}
function isScratchPath(path: string): boolean {
  return path === SCRATCH_ROOT || path.startsWith(SCRATCH_ROOT + "/");
}
function isNonWorkPath(path: string): boolean {
  return isScratchPath(path) || path === OUT_ROOT || path.startsWith(OUT_ROOT + "/");
}
export function parseManifest(value: unknown): WorkspaceManifest {
  if (!Check(ManifestSchema, value)) throw new Error("invalid_request");
  const paths = new Set<string>();
  let bytes = 0;
  for (const file of value.files) {
    relativeWorkPath(file.path);
    if (paths.has(file.path)) throw new Error("invalid_request");
    paths.add(file.path); bytes += file.bytes;
  }
  for (const dir of value.directories) {
    relativeWorkPath(dir);
    if (paths.has(dir)) throw new Error("invalid_request");
    paths.add(dir);
  }
  // 一个文件不能同时是另一个条目的祖先目录。
  const filePaths = new Set(value.files.map(file => file.path));
  for (const item of paths) {
    const parts = item.split("/");
    for (let end = 1; end < parts.length; end++) if (filePaths.has(parts.slice(0, end).join("/"))) throw new Error("invalid_request");
  }
  if (bytes !== value.totalBytes) throw new Error("invalid_request");
  return value;
}

/** manifest 是事实源；容器仅是可丢弃的物化视图。所有公开操作经同一队列，副作用命令从不自动重放。 */
export class WorkspaceManager {
  private queue: Promise<unknown> = Promise.resolve();
  private hydrated = false;
  private tablesReady = false;
  private nextBackupAttempt = 0;
  private readonly collector: WorkspaceGc;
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
  }) {
    this.collector = new WorkspaceGc({
      ...deps,
      prefix: () => this.prefix(),
      legacyPrefix: () => this.legacyPrefix(),
      scratchPrefix: () => this.scratchPrefix(),
      parse: parseManifest,
    });
  }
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
  private async loadOp(opKey: string): Promise<OperationRecord | undefined> {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<OpRow>("SELECT * FROM workspace_ops WHERE op_key = ?", opKey).toArray()[0];
    if (row) {
      if (row.state === "committed" && row.result_json) {
        return { fingerprint: row.fingerprint, state: "committed", revision: row.revision, result: JSON.parse(row.result_json) as OperationResultRef };
      }
      if (row.state === "failed") {
        return { fingerprint: row.fingerprint, state: "failed", revision: row.revision, error: row.error ?? "sandbox_error", ...(row.issues_json ? { issues: JSON.parse(row.issues_json) as unknown } : {}) };
      }
      if (row.state === "expired") return { fingerprint: row.fingerprint, state: "expired", revision: row.revision };
      return { fingerprint: row.fingerprint, state: row.state === "unknown" ? "unknown" : "executing", revision: row.revision };
    }
    return this.deps.storage.get<OperationRecord>(opKey);
  }
  private saveOp(opKey: string, record: OperationRecord, now = Date.now()) {
    this.ensureTables();
    const resultJson = record.state === "committed" ? JSON.stringify(record.result) : null;
    const error = record.state === "failed" ? record.error : null;
    const issuesJson = record.state === "failed" && record.issues !== undefined ? JSON.stringify(record.issues) : null;
    this.deps.storage.sql.exec(
      `INSERT INTO workspace_ops(op_key, fingerprint, state, revision, result_json, error, issues_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(op_key) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         state = excluded.state,
         revision = excluded.revision,
         result_json = excluded.result_json,
         error = excluded.error,
         issues_json = excluded.issues_json,
         updated_at = excluded.updated_at`,
      opKey, record.fingerprint, record.state, record.revision, resultJson, error, issuesJson, now,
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
  private async prefix(): Promise<string> { return `${await scopePrefix(this.deps.workspace)}/workspace`; }
  private async legacyPrefix(): Promise<string> { return `${await legacyScopePrefix(this.deps.workspace)}/workspace`; }
  private async scratchPrefix(): Promise<string> { return `${await scopePrefix(this.deps.workspace)}/scratch`; }
  private empty(): WorkspaceManifest { return { schemaVersion: 1, workspace: this.deps.workspace, revision: "0", parentRevision: null, files: [], directories: [], totalBytes: 0 }; }
  private async manifest(revision?: string): Promise<WorkspaceManifest> {
    const requested = revision ?? await this.deps.storage.get<string>(HEAD) ?? "0";
    if (requested === "0") return this.empty();
    if (!/^[a-f0-9-]{1,64}$/.test(requested)) throw new Error("invalid_request");
    const object = await this.deps.bucket.get(`${await this.prefix()}/manifests/${requested}`)
      ?? await this.deps.bucket.get(`${await this.legacyPrefix()}/manifests/${requested}`);
    if (!object) throw new Error("workspace_manifest_missing");
    const manifest = parseManifest(await object.json());
    if (manifest.workspace !== this.deps.workspace || manifest.revision !== requested) throw new Error("workspace_manifest_corrupt");
    return manifest;
  }
  files(revision?: string): Promise<WorkspaceManifest> {
    return this.serial(async () => {
      const manifest = await this.manifest(revision), now = Date.now();
      const pins = await this.deps.storage.get<Record<string, number>>("workspace:pins") ?? {};
      for (const [id, expires] of Object.entries(pins)) if (expires < now) delete pins[id];
      if (Object.keys(pins).length >= 512 && !pins[manifest.revision]) throw new Error("workspace_lease_limit");
      pins[manifest.revision] = now + 3600000;
      await this.deps.storage.put("workspace:pins", pins);
      return manifest;
    });
  }
  private async blob(file: WorkspaceManifest["files"][number], workspace = this.deps.workspace): Promise<Uint8Array> {
    const object = await this.deps.bucket.get(`${await scopePrefix(workspace)}/workspace/blobs/${file.sha256}`)
      ?? await this.deps.bucket.get(`${await legacyScopePrefix(workspace)}/workspace/blobs/${file.sha256}`);
    if (!object || object.size !== file.bytes || object.size > FILE_MAX_BYTES) throw new Error("blob_corrupt");
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (await sha256(bytes) !== file.sha256) throw new Error("blob_corrupt");
    return bytes;
  }
  readBlob(path: string, revision?: string, maxBytes = FILE_MAX_BYTES): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
    return this.serial(async () => {
      const manifest = await this.manifest(revision), relative = relativeWorkPath(path), file = manifest.files.find(file => file.path === relative);
      if (!file) throw new Error("not_found");
      if (file.bytes > maxBytes) throw new Error("file_too_large");
      return { bytes: await this.blob(file), mime: file.mime, name: file.path.split("/").at(-1) ?? "file" };
    });
  }
  /** 附件不是容器命令：只提交已校验字节、manifest 与成功回执，失败不留下不可重试的命令状态。 */
  private async createFile(path: string, bytes: Uint8Array, operationId: string): Promise<WorkspaceRunResult> {
    const relative = relativeWorkPath(path);
    if (relative.split("/").some(part => [".git", ".wrangler", "node_modules"].includes(part))) throw new Error("path_denied");
    const sensitive = findSensitiveWorkPaths([relative]);
    if (sensitive.length) throw new SandboxError("workspace_sensitive_file", sensitive.map(item => ({ path: item, code: "sensitive_file" })));
    const hash = await sha256(bytes), fingerprint = await sha256(JSON.stringify([relative, hash]));
    const receiptKey = "workspace:attachment:" + await sha256(operationId);
    const receipt = await this.deps.storage.get<{ fingerprint: string; revision?: string }>(receiptKey);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) throw new Error("operation_conflict");
      return { status: "committed", persistence: "committed", revision: receipt.revision ?? await this.deps.storage.get<string>(HEAD) ?? "0", result: { bytes: bytes.length } };
    }
    const current = await this.manifest(), existing = current.files.find(file => file.path === relative);
    if (existing && existing.sha256 !== hash || current.directories.includes(relative)
      || current.files.some(file => relative.startsWith(file.path + "/"))) throw new Error("workspace_conflict");
    const parts = relative.split("/"), directories = [...new Set([...current.directories,
      ...parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"))])];
    const file = { path: relative, sha256: hash, bytes: bytes.byteLength, mime: "application/octet-stream", mode: 420 };
    const manifest = existing ? current : parseManifest({ ...current, revision: crypto.randomUUID(), parentRevision: current.revision,
      files: [...current.files, file], directories, totalBytes: current.totalBytes + bytes.byteLength });
    if (!existing && manifest.totalBytes > WORK_PERSISTENT_LIMIT && manifest.totalBytes > current.totalBytes) {
      throw new SandboxError("workspace_quota", [{ path: ".", code: "work_persistent_limit", bytes: manifest.totalBytes, limit: WORK_PERSISTENT_LIMIT }]);
    }
    if (!existing) {
      await this.deps.bucket.put(`${await this.prefix()}/blobs/${hash}`, bytes);
      await this.deps.bucket.put(`${await this.prefix()}/manifests/${manifest.revision}`, JSON.stringify(manifest));
    }
    // 只有清单变化才需重新物化；已写入相同内容时保留热容器。
    if (!existing) this.hydrated = false;
    await this.deps.storage.transaction(async tx => {
      if ((await tx.get<string>(HEAD) ?? "0") !== current.revision) throw new Error("workspace_conflict");
      await tx.put({ [HEAD]: manifest.revision, [EPOCH]: (await tx.get<number>(EPOCH) ?? 0) + 1, [receiptKey]: { fingerprint, revision: manifest.revision } });
    });
    return { status: "committed", persistence: "committed", revision: manifest.revision, result: { bytes: bytes.length } };
  }

  /** 仅在接收方已持久入箱后调用；部分导入或 unknown 不得释放附件证明。 */
  retireAttachments(operationIds: string[]): Promise<void> {
    return this.serial(async () => {
      const keys = await Promise.all(operationIds.map(async id => "workspace:attachment:" + await sha256(id)));
      if (keys.length) await this.deps.storage.delete(keys);
    });
  }

  nextScratchExpiry(): number | null {
    this.ensureTables();
    const row = this.deps.storage.sql.exec<{ expires_at: number }>("SELECT expires_at FROM workspace_scratch WHERE id = 1").toArray()[0];
    return row ? row.expires_at : null;
  }
  private parseScratchId(recordJson: string): string | undefined {
    try {
      const parsed = JSON.parse(recordJson) as DirectoryBackupRecord;
      return parsed?.id;
    } catch {
      return undefined;
    }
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
    const id = this.parseScratchId(recordJson);
    if (id) await this.deleteScratchObjectById(id, strict);
  }
  private async notifyScratchChanged() {
    try { await this.deps.onScratchChanged?.(); }
    catch (error) { this.diag({ level: "warn", event: "workspace_scratch_alarm_failed", error }); }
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
      if (this.parseScratchId(plan.oldRecordJson) !== plan.record.id) await this.deleteScratchObject(plan.oldRecordJson);
    }
  }
  cleanupExpiredScratch(): Promise<{ cleared: boolean }> {
    return this.serial(() => this.cleanupExpiredScratchImpl());
  }

  private async ensureRuntime(manifest: WorkspaceManifest): Promise<void> {
    if (this.hydrated && this.deps.runtimeReady()) return;
    this.hydrated = false;
    // DO 重新实例化时先杀旧容器，防止此前失联的命令在恢复后继续写入。
    await this.deps.resetRuntime();
    const runtime = this.deps.runtime;
    const archive = await this.deps.storage.get<WorkspaceArchive>(ARCHIVE);
    let base: WorkspaceManifest | undefined;
    let workHydrated = false;
    if (archive && runtime.restoreDirectory) {
      try {
        await runtime.restoreDirectory(archive.record);
        if (archive.revision === manifest.revision) workHydrated = true;
        else base = await this.manifest(archive.revision);
      } catch (error) {
        this.diag({ level: "warn", event: "workspace_archive_restore_failed", error });
      }
    }
    if (!workHydrated) {
      await runtime.restore(manifest, file => this.blob(file), base);
      // 旧工作区和新导入的版本在首次物化后升级，后续冷启动直接恢复一个归档。
      const next = await this.makeArchive(manifest, base ? archive : undefined);
      if (next) {
        await this.deps.storage.put(ARCHIVE, next);
        await this.discardArchive(archive);
      }
    }
    await this.restoreScratchOnBoot();
    this.hydrated = true;
  }
  private async makeArchive(manifest: WorkspaceManifest, previous?: WorkspaceArchive): Promise<WorkspaceArchive | undefined> {
    const now = Date.now();
    if (!this.deps.runtime.backupDirectory || manifest.revision === "0" || manifest.revision === previous?.revision
      || now < Math.max(this.nextBackupAttempt, previous ? previous.savedAt + ARCHIVE_INTERVAL_MS : 0)) return;
    this.nextBackupAttempt = now + ARCHIVE_INTERVAL_MS;
    try { return { savedAt: now, revision: manifest.revision, record: await this.deps.runtime.backupDirectory(manifest) }; }
    catch (error) { this.diag({ level: "warn", event: "workspace_archive_create_failed", error }); }
  }
  private async discardArchive(old?: WorkspaceArchive): Promise<void> {
    if (!old) return;
    try {
      await this.deps.bucket.delete([
        `${await this.prefix()}/archives/${old.record.id}.tar.zst`,
        `${await this.legacyPrefix()}/archives/${old.record.id}.tar.zst`,
      ]);
    } catch (error) { this.diag({ level: "warn", event: "workspace_archive_cleanup_failed", error }); }
  }
  private async commit(snapshot: RuntimeSnapshot, previous: WorkspaceManifest, epoch: number): Promise<WorkspaceManifest> {
    const manifest = parseManifest({ ...snapshot, schemaVersion: 1, workspace: this.deps.workspace, revision: crypto.randomUUID(), parentRevision: previous.revision });
    if (JSON.stringify(snapshot.files) === JSON.stringify(previous.files) && JSON.stringify(snapshot.directories) === JSON.stringify(previous.directories)) return previous;
    const prevByPath = new Map(previous.files.map(file => [file.path, file.sha256]));
    const sensitive = findSensitiveWorkPaths(manifest.files.filter(file => prevByPath.get(file.path) !== file.sha256).map(file => file.path));
    if (sensitive.length) {
      throw new SandboxError("workspace_sensitive_file", sensitive.map(path => ({ path, code: "sensitive_file" })));
    }
    if (manifest.totalBytes > WORK_PERSISTENT_LIMIT && manifest.totalBytes > previous.totalBytes) {
      throw new SandboxError("workspace_quota", [{ path: ".", code: "work_persistent_limit", bytes: manifest.totalBytes, limit: WORK_PERSISTENT_LIMIT }]);
    }
    const previousHashes = new Set(previous.files.map(file => file.sha256));
    for (const file of manifest.files) {
      if (previousHashes.has(file.sha256)) continue;
      const bytes = await this.deps.runtime.readBlob(file.path);
      if (bytes.byteLength !== file.bytes || await sha256(bytes) !== file.sha256) throw new Error("blob_corrupt");
      await this.deps.bucket.put(`${await this.prefix()}/blobs/${file.sha256}`, bytes);
      previousHashes.add(file.sha256);
    }
    if (await this.deps.storage.get<number>(EPOCH) !== epoch) throw new Error("workspace_conflict");
    await this.deps.bucket.put(`${await this.prefix()}/manifests/${manifest.revision}`, JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
    if (await this.deps.storage.get<number>(EPOCH) !== epoch) throw new Error("workspace_conflict");
    return manifest;
  }
  private async collectExecOutputs(exec: ExecResult): Promise<ExecResult> {
    if (exec.timedOut || exec.code === null) return exec;
    if (exec.outError) {
      this.deps.onTelemetryEvent?.("out_export_failed");
      this.diag({ level: "warn", event: "workspace_out_export_failed", code: exec.outError });
      throw new Error(exec.outError);
    }
    const items = exec.outFiles ?? [];
    if (!items.length || !this.deps.runtime.readOutBlob || !this.deps.runtime.clearOut || !this.deps.exportOutput) {
      const { outFiles: _f, outError: _e, scratch: _s, ...clean } = exec;
      return clean;
    }
    if (items.length > OUT_MAX_FILES) {
      this.deps.onTelemetryEvent?.("out_export_failed");
      this.diag({ level: "warn", event: "workspace_out_export_failed", code: "output_limit" });
      throw new Error("output_limit");
    }
    let totalBytes = 0;
    for (const item of items) {
      relativeWorkPath(item.path);
      totalBytes += item.bytes;
      if (item.bytes > FILE_MAX_BYTES || totalBytes > OUT_MAX_TOTAL_BYTES) {
        this.deps.onTelemetryEvent?.("out_export_failed");
        this.diag({ level: "warn", event: "workspace_out_export_failed", code: "output_limit" });
        throw new Error("output_limit");
      }
    }
    const outputs: ExportedOutput[] = [];
    try {
      for (const item of items) {
        const rel = relativeWorkPath(item.path);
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
        const manifest = await this.manifest();
        await this.ensureRuntime(manifest);
        return { status: "committed", persistence: "committed", revision: manifest.revision, result: await this.execute(input.operation) };
      }
      if (input.operation.kind === "writeBytes" && (!(input.operation.data instanceof Uint8Array) || input.operation.data.byteLength > FILE_MAX_BYTES)) throw new Error("too_large");
      const digest = input.operation.kind === "writeBytes" ? await sha256(input.operation.data) : undefined;
      const fingerprint = await sha256(JSON.stringify(input.operation.kind === "writeBytes"
        ? { ...input.operation, data: digest } : input.operation)), key = `workspace:op:${await sha256(input.operationId)}`;
      const previous = await this.loadOp(key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error("operation_conflict");
        switch (previous.state) {
          case "executing": case "unknown":
            this.hydrated = false;
            this.saveOp(key, { ...previous, state: "unknown" });
            await this.deps.storage.put(EPOCH, (await this.deps.storage.get<number>(EPOCH) ?? 0) + 1);
            await this.deps.resetRuntime();
            return { status: "unknown", persistence: "unknown", revision: previous.revision, operationId: input.operationId };
          case "expired": return { status: "failed", persistence: "failed", revision: previous.revision, error: "operation_expired" };
          case "failed": return { status: "failed", persistence: "failed", revision: previous.revision, error: previous.error, issues: previous.issues };
          case "committed": {
            if (previous.result.kind === "inline") return { status: "committed", persistence: "committed", revision: previous.revision, result: previous.result.value };
            const object = await this.deps.bucket.get(previous.result.key);
            if (!object) throw new Error("workspace_result_missing");
            // 该对象只由 execute 的已验证控制服务响应写入，不接受外部导入覆盖。
            const result = await object.json<WorkspaceOperationResult>();
            return { status: "committed", persistence: "committed", revision: previous.revision, result };
          }
        }
      }
      if (input.operation.kind === "writeBytes" && input.operation.createOnly) return this.createFile(input.operation.path, input.operation.data, input.operationId);
      const manifest = await this.manifest();
      await this.ensureRuntime(manifest);
      const epoch = (await this.deps.storage.get<number>(EPOCH) ?? 0) + 1;
      await this.deps.storage.put(EPOCH, epoch);
      this.saveOp(key, { fingerprint, state: "executing", revision: manifest.revision });
      const skipWorkSnapshot = input.operation.kind !== "exec" && isNonWorkPath(input.operation.path);
      let executed = false;
      let pendingArchive: WorkspaceArchive | undefined;
      let pendingScratch: ScratchSyncPlan = { kind: "noop" };
      let exportedOutputs: ExportedOutput[] = [];
      try {
        const rawResult = await this.execute(input.operation);
        executed = true;
        const inlineScratch = input.operation.kind === "exec" && "stdout" in rawResult ? rawResult.scratch : undefined;
        let committed = manifest;
        let previousArchive: WorkspaceArchive | undefined;
        if (!skipWorkSnapshot) {
          const retainedPaths = [...manifest.files.map(file => file.path), ...manifest.directories];
          const snapshot = await this.deps.runtime.snapshot(retainedPaths);
          committed = await this.commit(snapshot, manifest, epoch);
          previousArchive = await this.deps.storage.get<WorkspaceArchive>(ARCHIVE);
          // 每次提交都保存差量，整目录备份限频；旧归档到 head 的差量在恢复时补齐。
          pendingArchive = await this.makeArchive(committed, previousArchive);
        }
        if ((input.operation.kind === "exec" && inlineScratch) || (input.operation.kind !== "exec" && isScratchPath(input.operation.path))) {
          pendingScratch = await this.prepareScratchSync(inlineScratch);
        }
        if (await this.deps.storage.get<number>(EPOCH) !== epoch) throw new Error("workspace_conflict");
        const result = input.operation.kind === "exec" && "stdout" in rawResult
          ? await this.collectExecOutputs(rawResult)
          : rawResult;
        if (input.operation.kind === "exec" && "outputs" in result && result.outputs?.length) exportedOutputs = result.outputs;
        const resultKey = `${await this.prefix()}/results/${await sha256(input.operationId)}`;
        const encodedResult = JSON.stringify(result);
        const storedResult: OperationResultRef = new TextEncoder().encode(encodedResult).length <= 32768 ? { kind: "inline", value: result } : { kind: "r2", key: resultKey };
        if (storedResult.kind === "r2") await this.deps.bucket.put(resultKey, encodedResult, { httpMetadata: { contentType: "application/json" } });
        await this.deps.storage.transaction(async tx => {
          if (await tx.get<number>(EPOCH) !== epoch) throw new Error("workspace_conflict");
          if (pendingArchive || committed.revision !== manifest.revision) {
            await tx.put({ ...(pendingArchive ? { [ARCHIVE]: pendingArchive } : {}), [HEAD]: committed.revision });
          }
        });
        this.applyScratchPlan(pendingScratch);
        this.saveOp(key, { fingerprint, state: "committed", revision: committed.revision, result: storedResult });
        const committedArchive = pendingArchive;
        pendingArchive = undefined;
        const committedScratch = pendingScratch;
        pendingScratch = { kind: "noop" };
        exportedOutputs = [];
        if (committedScratch.kind !== "noop") {
          await this.cleanupCommittedScratch(committedScratch);
          await this.notifyScratchChanged();
        }
        await this.expireOldOps();
        if (committedArchive) await this.discardArchive(previousArchive);
        return { status: "committed", persistence: "committed", revision: committed.revision, result };
      } catch (error) {
        if (pendingScratch.kind === "replace") await this.deleteScratchObjectById(pendingScratch.record.id);
        if (pendingArchive) await this.discardArchive(pendingArchive);
        if (exportedOutputs.length && this.deps.discardOutput) {
          await Promise.all(exportedOutputs.map(item => this.deps.discardOutput!(item.path).catch(() => {})));
        }
        this.hydrated = false;
        const code = error instanceof Error ? error.message : "sandbox_error";
        if (!executed && code === "sandbox_unavailable" && input.operation.kind === "exec") {
          this.saveOp(key, { fingerprint, state: "unknown", revision: manifest.revision });
          // 原生执行中断时助手可能还未收尾；先销毁容器，不能让后台写入进入后续快照。
          await this.deps.resetRuntime();
          return { status: "unknown", persistence: "unknown", revision: manifest.revision, operationId: input.operationId };
        }
        const passthrough = ["workspace_quota", "blob_corrupt", "workspace_conflict", "workspace_sensitive_file", "output_limit", "path_denied"];
        const failure = {
          fingerprint, state: "failed", revision: manifest.revision,
          error: executed && !passthrough.includes(code) ? "persistence_failed" : code,
          ...(error instanceof SandboxError && error.issues !== undefined ? { issues: error.issues } : {}),
        } satisfies OperationRecord;
        this.saveOp(key, failure);
        // 容器里未提交的文件不可冒充成功，也不能留给下一条命令继续使用。
        await this.deps.resetRuntime();
        return { status: "failed", persistence: "failed", revision: manifest.revision, error: failure.error, ...("issues" in failure ? { issues: failure.issues } : {}) };
      }
    });
  }
  list(path: string): ReturnType<SandboxClient["list"]> {
    return this.serial(async () => { await this.ensureRuntime(await this.manifest()); return this.deps.runtime.list(path); });
  }
  resetRuntime(): Promise<{ reset: boolean }> {
    return this.serial(async () => { this.hydrated = false; await this.deps.storage.put(EPOCH, (await this.deps.storage.get<number>(EPOCH) ?? 0) + 1); return { reset: Boolean(await this.deps.resetRuntime()) }; });
  }
  gc(options: GcOptions = {}) {
    return this.serial(async () => {
      if (options.dryRun === false) await this.cleanupExpiredScratchImpl();
      return this.collector.run(options);
    });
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
  resumeGc() { return this.serial(() => this.collector.resume()); }
  importSnapshot(input: { manifest: WorkspaceManifest; expectedRevision: string; paths?: string[]; operationId?: string }): Promise<WorkspaceCompareResult> {
    return this.serial(async () => {
      const source = parseManifest(input.manifest), current = await this.manifest();
      const receiptKey = input.operationId ? "workspace:import:" + await sha256(new TextEncoder().encode(input.operationId)) : undefined;
      const fingerprint = await sha256(new TextEncoder().encode(JSON.stringify(input)));
      const receipt = receiptKey ? await this.deps.storage.get<{ fingerprint: string; revision: string }>(receiptKey) : undefined;
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) throw new Error("operation_conflict");
        return { ok: true, manifest: await this.manifest(receipt.revision) };
      }
      if (current.revision !== input.expectedRevision) return { ok: false, conflict: current };
      const selected = input.paths ? new Set(input.paths.map(relativeWorkPath)) : undefined;
      const changed = source.files.filter(file => !selected || selected.has(file.path));
      const files = selected ? [...current.files.filter(file => !selected.has(file.path)), ...changed] : changed;
      const directories = [...new Set([...(selected ? current.directories : []), ...source.directories])].filter(dir => !files.some(file => file.path === dir));
      const manifest = parseManifest({ schemaVersion: 1, workspace: this.deps.workspace, revision: crypto.randomUUID(), parentRevision: current.revision,
        files, directories, totalBytes: files.reduce((sum, file) => sum + file.bytes, 0) });
      // 在提交 head 前验证并复制每个被引用的源 blob；父子 scope 永不通过模型路径共享。
      for (const file of changed) await this.deps.bucket.put(`${await this.prefix()}/blobs/${file.sha256}`, await this.blob(file, source.workspace));
      await this.deps.bucket.put(`${await this.prefix()}/manifests/${manifest.revision}`, JSON.stringify(manifest));
      await this.deps.storage.transaction(async tx => {
        if ((await tx.get<string>(HEAD) ?? "0") !== current.revision) throw new Error("workspace_conflict");
        await tx.put({ [HEAD]: manifest.revision, [EPOCH]: (await tx.get<number>(EPOCH) ?? 0) + 1,
          ...(receiptKey ? { [receiptKey]: { fingerprint, revision: manifest.revision } } : {}) });
      });
      this.hydrated = false;
      if (this.deps.runtimeReady()) await this.deps.resetRuntime();
      return { ok: true, manifest };
    });
  }
}
