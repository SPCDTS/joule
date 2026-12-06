import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Type, type Static, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import { LastErrorSchema, LedgerCountsSchema, LedgerStorageSchema, logRunner, sha256, type Backend, type Command, type EnvironmentStatus, type Execution, type ExecutionStatus, type Readiness, type Subject, type Target } from './config.ts';

export function acquireServiceLock(stateDir: string): () => void {
  const lock = new DatabaseSync(path.join(stateDir, 'service-lock.sqlite'));
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY)'); }
  catch (e) { lock.close(); throw new Error('service_lock_unavailable', { cause: e }); }
  let closed = false; return () => { if (!closed) { closed = true; lock.close(); } };
}

export const COMPLETED_DETAILS_RETENTION_MS = 7 * 86400_000;
const resultSchema = Type.Object({ exitCode: Type.Integer(), stdout: Type.String(), stderr: Type.String(), truncated: Type.Boolean() });
const summarySchema = Type.Union([
  Type.Object({ state: Type.Literal('running') }), Type.Object({ state: Type.Literal('unknown'), error: Type.String() }),
  Type.Object({ state: Type.Literal('failed'), error: Type.String() }), Type.Object({ state: Type.Literal('cancelled') }),
  Type.Object({ state: Type.Literal('succeeded'), resultSummary: Type.Object({ exitCode: Type.Integer(), truncated: Type.Boolean() }) }),
]);
type Summary = Static<typeof summarySchema>;
const metadataSchema = Type.Object({ deadline: Type.Number(), sessionId: Type.String() });
const executionSchema = Type.Object({
  id: Type.String(), requestId: Type.String(), deadline: Type.Number(), sessionId: Type.String(),
  subject: Type.Object({ principal: Type.String(), scope: Type.String() }),
  target: Type.Object({ id: Type.String(), instructions: Type.Optional(Type.String()), kind: Type.Literal('wsb'), memoryMb: Type.Number(), idleTimeoutMs: Type.Number(), maxLifetimeMs: Type.Number() }),
  command: Type.Object({ kind: Type.Literal('powershell'), script: Type.String(), cwd: Type.Optional(Type.String()), timeoutMs: Type.Number() }),
});
const checked = <T extends TSchema>(s: T, raw: string, err: string): Static<T> => { const v: unknown = JSON.parse(raw); if (!Check(s, v)) throw new Error(err); return v; };

export class JobDetails {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS job_payloads (id TEXT PRIMARY KEY, execution TEXT NOT NULL, result TEXT);
      CREATE INDEX IF NOT EXISTS jobs_active_created ON jobs(created) WHERE phase!='terminal'; CREATE INDEX IF NOT EXISTS jobs_finished ON jobs(finished);`);
  }
  insert(ex: Execution) { this.db.prepare('INSERT INTO job_payloads(id,execution) VALUES(?,?)').run(ex.id, JSON.stringify(ex)); }
  execution(id: string): Execution { const r = this.db.prepare('SELECT execution FROM job_payloads WHERE id=?').get(id); if (!r || typeof r.execution !== 'string') throw new Error('job_execution_unavailable'); return checked(executionSchema, r.execution, 'job_execution_unavailable'); }
  metadata(encoded: string) { const v = checked(metadataSchema, encoded, 'job_metadata_invalid'); return { deadline: v.deadline, sessionId: v.sessionId }; }
  summarize(id: string, status: ExecutionStatus): Summary {
    if (status.state !== 'succeeded') return status;
    this.db.prepare('UPDATE job_payloads SET result=? WHERE id=?').run(JSON.stringify(status.result), id);
    return { state: 'succeeded', resultSummary: { exitCode: status.result.exitCode, truncated: status.result.truncated } };
  }
  read(id: string, encoded: string): { details: 'retained' | 'archived'; status: ExecutionStatus | Summary } {
    const v = checked(summarySchema, encoded, 'job_status_invalid'), p = this.db.prepare('SELECT result FROM job_payloads WHERE id=?').get(id);
    if (v.state === 'succeeded' && p && typeof p.result === 'string') return { details: 'retained', status: { state: 'succeeded', result: checked(resultSchema, p.result, 'job_result_invalid') } };
    return { details: p ? 'retained' : 'archived', status: v };
  }
  archive(before: number): number { const r = this.db.prepare('DELETE FROM job_payloads WHERE id IN (SELECT id FROM jobs WHERE finished IS NOT NULL AND finished<=?)').run(before); this.db.exec('PRAGMA wal_checkpoint(PASSIVE)'); return Number(r.changes); }
}

type Phase = 'queued' | 'dispatching' | 'active' | 'cancelling' | 'terminal';
interface JobRow { id: string; principal: string; scope: string; target: string; request_id: string; fingerprint: string; execution: string; phase: Phase; status: string; created: number }
interface SessionRow { id: string; principal: string; scope: string; target: string; state: 'open' | 'closing' | 'closed'; expires: number; idle_until: number; idle_ms: number }
export interface Receipt { requestId: string; jobId: string; sessionId: string; deadline: number; state: 'queued' | 'running' | 'cancelling' | ExecutionStatus['state']; details: 'retained' | 'archived'; result?: { exitCode: number; stdout: string; stderr: string; truncated: boolean }; resultSummary?: { exitCode: number; truncated: boolean }; error?: string }
const stable = (v: unknown): string => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : v !== null && typeof v === 'object' ? '{' + Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => JSON.stringify(k) + ':' + stable(x)).join(',') + '}' : JSON.stringify(v);

export class Jobs {
  private db: DatabaseSync; private readonly databasePath: string; private readonly details: JobDetails;
  private nextArchive = 0; private timer?: NodeJS.Timeout; private pending?: Promise<void>; private stopped = false;
  private readonly backend: Backend; private readonly startedAt: number; private now: () => number;
  constructor(stateDir: string, backend: Backend, now: () => number = Date.now) {
    this.backend = backend; this.now = now; this.startedAt = now(); mkdirSync(stateDir, { recursive: true });
    this.databasePath = path.join(stateDir, 'jobs.sqlite'); this.db = new DatabaseSync(this.databasePath);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS targets (id TEXT PRIMARY KEY, identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, principal TEXT NOT NULL, scope TEXT NOT NULL, target TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, execution TEXT NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, finished INTEGER, UNIQUE(principal,scope,target,request_id));
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, principal TEXT NOT NULL, scope TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL, expires INTEGER NOT NULL, idle_until INTEGER NOT NULL, idle_ms INTEGER NOT NULL);`);
    this.details = new JobDetails(this.db);
    this.db.exec("CREATE INDEX IF NOT EXISTS jobs_errors_created ON jobs(principal,scope,target,created DESC) WHERE json_extract(status,'$.state') IN ('unknown','failed'); UPDATE jobs SET phase='active' WHERE phase='dispatching'");
  }
  bindTargets(targets: Target[]) {
    for (const t of targets) {
      const id = stable({ kind: t.kind }), old = this.db.prepare('SELECT identity FROM targets WHERE id=?').get(t.id);
      if (old && old.identity !== id) throw new Error('target_id_reused_for_different_environment');
      this.db.prepare('INSERT OR IGNORE INTO targets(id,identity) VALUES(?,?)').run(t.id, id);
    }
    for (const row of this.rows()) if (row.phase === 'queued' && !targets.some(t => t.id === row.target)) this.finish(row, { state: 'cancelled' });
  }
  start(intervalMs = 250) { this.timer ??= setInterval(() => { void this.tick(); }, intervalMs); this.timer.unref(); void this.tick(); }
  async shutdown() { if (this.stopped) return; this.stopped = true; if (this.timer) clearInterval(this.timer); await this.pending; this.db.close(); }
  private transaction<T>(fn: () => T): T { this.db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  private find(s: Subject, t: Target, reqId: string) { return this.db.prepare('SELECT * FROM jobs WHERE principal=? AND scope=? AND target=? AND request_id=?').get(s.principal, s.scope, t.id, reqId) as JobRow | undefined; }
  private rows() { return this.db.prepare("SELECT * FROM jobs WHERE phase != 'terminal' ORDER BY created,rowid").all() as unknown as JobRow[]; }
  private execution(row: JobRow) { return this.details.execution(row.id); }
  private receipt(row: JobRow): Receipt {
    const meta = this.details.metadata(row.execution), { details, status } = this.details.read(row.id, row.status);
    return { requestId: row.request_id, jobId: row.id, ...meta, details, ...(row.phase === 'queued' ? { state: 'queued' as const } : row.phase === 'cancelling' ? { state: 'cancelling' as const } : status) };
  }
  submit(subject: Subject, target: Target, requestId: string, command: Command, sessionId?: string): Receipt {
    if (this.stopped) throw new Error('service_stopping');
    const fp = sha256(stable({ command, sessionId: sessionId ?? null }));
    return this.transaction(() => {
      const prior = this.find(subject, target, requestId);
      if (prior) { if (prior.fingerprint !== fp) throw new Error('request_id_conflict'); return this.receipt(prior); }
      let deadline = this.now() + command.timeoutMs;
      if (sessionId) {
        const s = this.session(subject, target, sessionId);
        if (!s || s.state !== 'open' || s.expires <= this.now() || (s.idle_until <= this.now() && !this.rows().some(r => this.execution(r).sessionId === sessionId))) throw new Error('session_unavailable');
        deadline = Math.min(deadline, s.expires); this.db.prepare('UPDATE sessions SET idle_until=? WHERE id=?').run(Math.min(s.expires, this.now() + target.idleTimeoutMs), sessionId);
      } else {
        if (this.db.prepare("SELECT id FROM sessions WHERE state != 'closed'").get()) throw new Error('wsb_busy');
        sessionId = randomUUID(); deadline = Math.min(deadline, this.now() + target.maxLifetimeMs);
        this.db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?)').run(sessionId, subject.principal, subject.scope, target.id, 'open', this.now() + target.maxLifetimeMs, this.now() + target.idleTimeoutMs, target.idleTimeoutMs);
      }
      const ex: Execution = { id: randomUUID(), requestId, subject, target, command, sessionId, deadline }, { command: _c, ...meta } = ex;
      this.db.prepare('INSERT INTO jobs(id,principal,scope,target,request_id,fingerprint,execution,phase,status,created) VALUES(?,?,?,?,?,?,?,?,?,?)').run(ex.id, subject.principal, subject.scope, target.id, requestId, fp, JSON.stringify(meta), 'queued', JSON.stringify({ state: 'running' }), this.now());
      this.details.insert(ex); return this.receipt(this.find(subject, target, requestId)!);
    });
  }
  get(subject: Subject, target: Target, requestId: string): Receipt { const r = this.find(subject, target, requestId); if (!r) throw new Error('job_not_found'); return this.receipt(r); }
  private ledger(subject: Subject, target: Target): EnvironmentStatus['ledger'] {
    const counts = this.db.prepare('SELECT COUNT(*) AS jobs,COUNT(p.id) AS retainedPayloads FROM jobs j LEFT JOIN job_payloads p ON p.id=j.id WHERE j.principal=? AND j.scope=? AND j.target=?').get(subject.principal, subject.scope, target.id);
    const storage = this.db.prepare('SELECT page_count*page_size AS allocatedBytes,freelist_count*page_size AS reusableBytes FROM pragma_page_count(),pragma_page_size(),pragma_freelist_count()').get();
    if (!Check(LedgerCountsSchema, counts) || !Check(LedgerStorageSchema, storage)) throw new Error('ledger_metrics_invalid');
    return { ...counts, ...storage, databaseBytes: statSync(this.databasePath).size, walBytes: statSync(this.databasePath + '-wal', { throwIfNoEntry: false })?.size ?? 0 };
  }
  async status(subject: Subject, target: Target): Promise<EnvironmentStatus> {
    let readiness: Readiness;
    try { readiness = await this.backend.probe?.(target) ?? { state: 'unknown', error: 'probe_not_supported' }; } catch { readiness = { state: 'unavailable', error: 'probe_unavailable' }; }
    const rows = this.rows().filter(r => r.target === target.id), own = rows.filter(r => r.principal === subject.principal && r.scope === subject.scope);
    const queued = own.filter(r => r.phase === 'queued'), current = own.find(r => r.phase !== 'queued'), receipt = current && this.receipt(current);
    const lastError = this.db.prepare("SELECT id AS jobId,request_id AS requestId,json_extract(status,'$.error') AS error,created AS queuedAt FROM jobs WHERE principal=? AND scope=? AND target=? AND json_extract(status,'$.state') IN ('unknown','failed') ORDER BY created DESC,rowid DESC LIMIT 1").get(subject.principal, subject.scope, target.id);
    const activeSession = this.db.prepare("SELECT id, state FROM sessions WHERE target=? AND state!='closed' ORDER BY expires DESC LIMIT 1").get(target.id) as { id: string; state: 'open' | 'closing' | 'closed' } | undefined;
    const ev = activeSession ? await this.backend.inspectSession?.(activeSession.id).catch(() => undefined) : undefined;
    return {
      targetId: target.id, kind: target.kind, checkedAt: this.now(), readiness, ledger: this.ledger(subject, target),
      queue: { busy: rows.some(r => r.phase !== 'queued') || Boolean(activeSession), queued: queued.length, oldestQueuedAt: queued[0]?.created ?? null,
        current: current && receipt ? { requestId: receipt.requestId, jobId: receipt.jobId, ...(receipt.sessionId ? { sessionId: receipt.sessionId } : {}), deadline: receipt.deadline, queuedAt: current.created, state: receipt.state === 'cancelling' ? 'cancelling' : receipt.state === 'unknown' ? 'unknown' : 'running', ...(receipt.error ? { error: receipt.error } : {}) } : null },
      session: activeSession ? { state: activeSession.state, closingSinceMs: ev?.closingSinceMs ?? null, claim: ev?.claim ?? null, receipt: ev?.receipt ?? null } : null,
      lastError: Check(LastErrorSchema, lastError) ? lastError : null,
    };
  }
  async healthSummary() {
    const activeRows = this.rows(), sessions = this.db.prepare("SELECT id, state FROM sessions WHERE state!='closed'").all() as unknown as Array<{ id: string; state: 'open' | 'closing' }>, cur = sessions.find(s => s.state === 'closing') ?? sessions[0];
    return {
      ok: !this.stopped, pid: process.pid, uptimeMs: Math.max(0, this.now() - this.startedAt), checkedAt: this.now(),
      sessions: { open: sessions.filter(s => s.state === 'open').length, closing: sessions.filter(s => s.state === 'closing').length, currentState: cur?.state ?? null, closingSinceMs: cur ? (await this.backend.inspectSession?.(cur.id).catch(() => undefined))?.closingSinceMs ?? null : null },
      queue: { queued: activeRows.filter(r => r.phase === 'queued').length, active: activeRows.filter(r => r.phase === 'active' || r.phase === 'dispatching').length, cancelling: activeRows.filter(r => r.phase === 'cancelling').length },
    };
  }
  cancel(subject: Subject, target: Target, requestId: string): Receipt {
    const row = this.find(subject, target, requestId); if (!row) throw new Error('job_not_found');
    if (row.phase === 'queued') this.finish(row, { state: 'cancelled' }); else if (row.phase !== 'terminal') this.beginClose(this.execution(row).sessionId);
    return this.get(subject, target, requestId);
  }
  close(subject: Subject, target: Target, sessionId: string): { sessionId: string; state: 'closing' | 'closed' } {
    const s = this.session(subject, target, sessionId); if (!s) throw new Error('session_not_found');
    if (s.state !== 'closed') this.beginClose(sessionId);
    return { sessionId, state: s.state === 'closed' ? 'closed' : 'closing' };
  }
  private session(s: Subject, t: Target, id: string) { return this.db.prepare('SELECT * FROM sessions WHERE id=? AND principal=? AND scope=? AND target=?').get(id, s.principal, s.scope, t.id) as SessionRow | undefined; }
  private beginClose(id: string) {
    this.db.prepare("UPDATE sessions SET state='closing' WHERE id=? AND state!='closed'").run(id);
    for (const row of this.rows()) if (this.execution(row).sessionId === id) { if (row.phase === 'queued') this.finish(row, { state: 'cancelled' }); else this.db.prepare("UPDATE jobs SET phase='cancelling' WHERE id=?").run(row.id); }
  }
  private finish(row: JobRow, status: ExecutionStatus) {
    if (status.state === 'succeeded') {
      const b = (v: string) => Buffer.byteLength(v, 'utf8') <= 48000 ? v : Buffer.from(v, 'utf8').subarray(0, 47996).toString('utf8');
      const stdout = b(status.result.stdout), stderr = b(status.result.stderr);
      status = { state: 'succeeded', result: { ...status.result, stdout, stderr, truncated: status.result.truncated || stdout !== status.result.stdout || stderr !== status.result.stderr } };
    }
    const phase: Phase = status.state === 'running' || status.state === 'unknown' ? 'active' : 'terminal';
    this.transaction(() => this.db.prepare("UPDATE jobs SET phase=CASE WHEN phase='cancelling' AND ?='active' THEN 'cancelling' ELSE ? END,status=?,finished=CASE WHEN ?='terminal' THEN ? ELSE NULL END WHERE id=?").run(phase, phase, JSON.stringify(this.details.summarize(row.id, status)), phase, this.now(), row.id));
    if (phase === 'terminal') { const ex = this.execution(row); this.db.prepare('UPDATE sessions SET idle_until=MIN(expires,?) WHERE id=?').run(this.now() + ex.target.idleTimeoutMs, ex.sessionId); }
  }
  tick(): Promise<void> { return this.stopped ? Promise.resolve() : (this.pending ??= this.advance().catch(() => undefined).finally(() => { this.pending = undefined; })); }
  archiveCompleted(): number { const c = this.now() - COMPLETED_DETAILS_RETENTION_MS; void this.backend.pruneExpired?.(c).catch(() => undefined); return this.details.archive(c); }
  private async advance() {
    if (this.now() >= this.nextArchive) { this.archiveCompleted(); this.nextArchive = this.now() + 3600_000; }
    for (const r of this.rows()) if (r.phase === 'queued' && this.details.metadata(r.execution).deadline <= this.now()) this.finish(r, { state: 'cancelled' });
    for (const s of this.db.prepare("SELECT * FROM sessions WHERE state!='closed'").all() as unknown as SessionRow[]) if (s.expires <= this.now() || (!this.rows().some(r => this.execution(r).sessionId === s.id) && s.idle_until <= this.now())) this.beginClose(s.id);
    const lanes = new Set<string>(), steps: Promise<void>[] = [];
    for (const row of this.rows()) { const ex = this.execution(row); if (!lanes.has(ex.sessionId)) { lanes.add(ex.sessionId); steps.push(this.advanceJob(row, ex)); } }
    await Promise.allSettled(steps);
    for (const s of this.db.prepare("SELECT * FROM sessions WHERE state='closing'").all() as unknown as SessionRow[]) {
      try { if (await this.backend.closeSession(s.id)) { for (const r of this.rows()) if (this.execution(r).sessionId === s.id) this.finish(r, await this.backend.stop(this.execution(r))); this.db.prepare("UPDATE sessions SET state='closed' WHERE id=?").run(s.id); } }
      catch (e) { logRunner({ level: 'warn', event: 'wsb_session_close_failed', sessionId: s.id, code: e instanceof Error ? e.message : 'wsb_close_failed' }); }
    }
  }
  private async advanceJob(row: JobRow, ex: Execution) {
    if (ex.deadline <= this.now()) { if (row.phase === 'queued') return void this.finish(row, { state: 'cancelled' }); this.beginClose(ex.sessionId); this.db.prepare("UPDATE jobs SET phase='cancelling' WHERE id=?").run(row.id); row.phase = 'cancelling'; }
    if (row.phase === 'cancelling') {
      try { this.finish(row, await this.backend.stop(ex)); } catch (e) { logRunner({ level: 'warn', event: 'job_stop_unconfirmed', jobId: row.id, sessionId: ex.sessionId, code: e instanceof Error ? e.message : 'stop_not_confirmed' }); this.finish(row, { state: 'unknown', error: 'stop_not_confirmed' }); }
      return;
    }
    if (row.phase === 'queued') {
      this.db.prepare("UPDATE jobs SET phase='dispatching' WHERE id=?").run(row.id);
      try { await this.backend.dispatch(ex); } catch (e) { logRunner({ level: 'error', event: 'job_dispatch_failed', jobId: row.id, sessionId: ex.sessionId, code: e instanceof Error ? e.message : 'dispatch_outcome_unknown' }); this.finish(row, { state: 'unknown', error: 'dispatch_outcome_unknown' }); return; }
      this.db.prepare("UPDATE jobs SET phase='active' WHERE id=? AND phase='dispatching'").run(row.id);
    }
    try { this.finish(row, await this.backend.inspect(ex)); } catch (e) { logRunner({ level: 'warn', event: 'job_inspect_unavailable', jobId: row.id, sessionId: ex.sessionId, code: e instanceof Error ? e.message : 'inspect_unavailable' }); this.finish(row, { state: 'unknown', error: 'inspect_unavailable' }); }
  }
}
