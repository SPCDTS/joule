import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';

export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export async function atomicJson(target: string, value: unknown) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = target + '.' + randomUUID() + '.tmp';
  await fs.writeFile(temp, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
  try { await fs.rename(temp, target); } finally { await fs.rm(temp, { force: true }); }
}
export async function readJson(target: string, limit = 8 * 1024 * 1024): Promise<unknown> { const s = await fs.lstat(target); if (!s.isFile() || s.isSymbolicLink() || s.size > limit) throw new Error('invalid_file'); return JSON.parse(await fs.readFile(target, 'utf8')); }
export async function exists(target: string) { try { await fs.lstat(target); return true; } catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return false; throw e; } }

const SECRET_KEY = String.raw`(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|cookie|credentials?)`;
const BENIGN_KV = /^(?:true|false|null|undefined|none|string|number|integer|boolean|object|array|\{|\}|\[|\]|\[(?:已隐藏|私钥已隐藏|令牌已隐藏|认证已隐藏)\])$/i;
type RunnerLogEntry = { level: 'info' | 'warn' | 'error'; event: string; jobId?: string; sessionId?: string; code?: string; detail?: Record<string, string | number | boolean | null> };
const benign = (q: string) => { const i = q.slice(1, -1).trim(); return i.length === 0 || BENIGN_KV.test(i); };
export function redactRunnerText(text: string): string {
  if (!text) return text;
  const p = String.raw`${SECRET_KEY}["']?\s*[=:]\s*`, dq = /"(?:\\[\s\S]|[^"\\])*"/, sq = /'(?:\\[\s\S]|''|[^'\\])*'/;
  return text.replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gi, '[私钥已隐藏]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AIza|ya29\.)[0-9A-Za-z._-]{20,}|AKIA[0-9A-Z]{16}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[令牌已隐藏]')
    .replace(/([a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s:@]{1,64}):([^/\s@]{1,128})@/gi, '$1[认证已隐藏]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [令牌已隐藏]')
    .replace(new RegExp(`(${p})(${dq.source})`, 'gi'), (f, k: string, v: string) => benign(v) ? f : `${k}"[已隐藏]"`)
    .replace(new RegExp(`(${p})(${sq.source})`, 'gi'), (f, k: string, v: string) => benign(v) ? f : `${k}'[已隐藏]'`)
    .replace(new RegExp(`(${p})([^\\s"'\\\`#,;}{\\]\\)]{4,})`, 'gi'), (f, k: string, v: string) => BENIGN_KV.test(v) ? f : `${k}[已隐藏]`);
}
const boundText = (t: string) => { const c = redactRunnerText(t); return c.length <= 4096 ? c : c.slice(0, 4096) + '…'; };
export function formatRunnerLog(entry: RunnerLogEntry, at = Date.now()): string {
  const detail = entry.detail ? Object.fromEntries(Object.entries(entry.detail).map(([k, v]) => [k, typeof v === 'string' ? boundText(v) : v])) : undefined;
  return JSON.stringify({ ts: at, level: entry.level, event: entry.event, ...(entry.jobId ? { jobId: entry.jobId } : {}), ...(entry.sessionId ? { sessionId: entry.sessionId } : {}), ...(entry.code ? { code: boundText(entry.code) } : {}), ...(detail && Object.keys(detail).length ? { detail } : {}) });
}
export function logRunner(entry: RunnerLogEntry): void { try { process.stderr.write(formatRunnerLog(entry) + '\n'); } catch {} }

const obj = <T extends Parameters<typeof Type.Object>[0]>(p: T) => Type.Object(p, { additionalProperties: false });
const ReadinessSchema = Type.Union([obj({ state: Type.Literal('ready'), protocolVersion: Type.Integer(), helperVersion: Type.String() }), obj({ state: Type.Literal('unavailable'), error: Type.String() }), obj({ state: Type.Literal('unknown'), error: Type.String() })]);
export type Readiness = Static<typeof ReadinessSchema>;
export const LastErrorSchema = obj({ requestId: Type.String(), jobId: Type.String(), error: Type.String(), queuedAt: Type.Number() });
export const LedgerCountsSchema = obj({ jobs: Type.Integer({ minimum: 0 }), retainedPayloads: Type.Integer({ minimum: 0 }) });
export const LedgerStorageSchema = obj({ allocatedBytes: Type.Integer({ minimum: 0 }), reusableBytes: Type.Integer({ minimum: 0 }) });
const SessionStatusSchema = obj({ state: Type.Union([Type.Literal('open'), Type.Literal('closing'), Type.Literal('closed')]), closingSinceMs: Type.Union([Type.Number(), Type.Null()]), claim: Type.Union([Type.Literal('helper'), Type.Literal('abandoned'), Type.Null()]), receipt: Type.Union([Type.Literal('started'), Type.Literal('not-started'), Type.Null()]) });
export const EnvironmentStatusSchema = obj({
  targetId: Type.String(), kind: Type.Literal('wsb'), checkedAt: Type.Number(), readiness: ReadinessSchema,
  ledger: obj({ ...LedgerCountsSchema.properties, ...LedgerStorageSchema.properties, databaseBytes: Type.Integer({ minimum: 0 }), walBytes: Type.Integer({ minimum: 0 }) }),
  queue: obj({ busy: Type.Boolean(), queued: Type.Integer(), oldestQueuedAt: Type.Union([Type.Number(), Type.Null()]), current: Type.Union([Type.Null(), obj({ requestId: Type.String(), jobId: Type.String(), sessionId: Type.Optional(Type.String()), deadline: Type.Number(), queuedAt: Type.Number(), state: Type.Union([Type.Literal('running'), Type.Literal('cancelling'), Type.Literal('unknown')]), error: Type.Optional(Type.String()) })]) }),
  session: Type.Optional(Type.Union([Type.Null(), SessionStatusSchema])), lastError: Type.Union([Type.Null(), LastErrorSchema]),
});
export type EnvironmentStatus = Static<typeof EnvironmentStatusSchema>;

export interface Subject { principal: string; scope: string }
export interface Target { kind: 'wsb'; id: string; memoryMb: number; idleTimeoutMs: number; maxLifetimeMs: number; instructions?: string }
export type Command = { kind: 'powershell'; script: string; cwd?: string; timeoutMs: number };
export interface Execution { id: string; requestId: string; subject: Subject; target: Target; command: Command; sessionId: string; deadline: number }
export type ExecutionStatus = { state: 'running' } | { state: 'succeeded'; result: { exitCode: number; stdout: string; stderr: string; truncated: boolean } } | { state: 'failed'; error: string } | { state: 'cancelled' } | { state: 'unknown'; error: string };
export interface SessionEvidence { claim: 'helper' | 'abandoned' | null; receipt: 'started' | 'not-started' | null; closingSinceMs: number | null }
export interface Backend { probe?(target: Target): Promise<Readiness>; dispatch(e: Execution): Promise<void>; inspect(e: Execution): Promise<ExecutionStatus>; stop(e: Execution): Promise<ExecutionStatus>; closeSession(id: string): Promise<boolean>; inspectSession?(id: string): Promise<SessionEvidence>; pruneExpired?(beforeMs: number): Promise<number> }
export interface ServerConfig { stateDir: string; host: '127.0.0.1'; port: number; principals: Array<{ id: string; tokenEnv: string }>; targets: Target[] }
export const CALLER_META_KEY = 'joule/caller';

export const EnvIdSchema = Type.String({ pattern: '^[a-z][a-z0-9_]{0,23}$' });
const accessSchema = Type.Union([obj({ kind: Type.Literal('all') }), obj({ kind: Type.Literal('selected'), envIds: Type.Array(EnvIdSchema, { uniqueItems: true, maxItems: 16 }) })]);
export type EnvironmentAccess = Static<typeof accessSchema>;
export interface EnvironmentCaller { subject: Subject; environments: EnvironmentAccess }
const callerSchema = obj({ scope: Type.String({ pattern: '^[a-f0-9]{64}$' }), environments: accessSchema });
export function environmentCaller(principal: string, meta: unknown): EnvironmentCaller {
  const direct: EnvironmentCaller = { subject: { principal, scope: 'default' }, environments: { kind: 'all' } };
  if (meta === undefined) return direct;
  if (!Check(Type.Record(Type.String(), Type.Unknown()), meta)) throw new Error('invalid_caller_metadata');
  const caller = meta[CALLER_META_KEY];
  if (caller === undefined) return direct;
  if (!Check(callerSchema, caller)) throw new Error('invalid_caller_metadata');
  return { subject: { principal, scope: caller.scope }, environments: caller.environments };
}
export const allowsEnvironment = (access: EnvironmentAccess, envId: string) => access.kind === 'all' || access.envIds.includes(envId);

const ConfigSchema = obj({
  stateDir: Type.String({ minLength: 1 }), host: Type.Literal('127.0.0.1'), port: Type.Integer({ minimum: 1, maximum: 65535 }),
  principals: Type.Array(obj({ id: EnvIdSchema, tokenEnv: Type.String({ pattern: '^[A-Z][A-Z0-9_]{0,99}$' }) }), { minItems: 1, maxItems: 16 }),
  targets: Type.Array(obj({ kind: Type.Literal('wsb'), id: EnvIdSchema, memoryMb: Type.Integer({ minimum: 2048, maximum: 65536 }), idleTimeoutMs: Type.Integer({ minimum: 60000, maximum: 3600000 }), maxLifetimeMs: Type.Integer({ minimum: 60000, maximum: 86400000 }), instructions: Type.Optional(Type.String({ maxLength: 8000 })) }), { minItems: 1, maxItems: 16 }),
});
export function parseConfig(value: unknown): ServerConfig {
  if (!Check(ConfigSchema, value)) throw new Error('invalid_windows_mcp_config');
  if (!path.isAbsolute(value.stateDir) || path.resolve(value.stateDir) === path.parse(value.stateDir).root) throw new Error('dedicated_absolute_state_directory_required');
  if (new Set(value.targets.map(t => t.id)).size !== value.targets.length || new Set(value.principals.map(p => p.id)).size !== value.principals.length) throw new Error('duplicate_id');
  if (value.targets.length > 1) throw new Error('only_one_wsb_provider_supported');
  if (value.targets[0]!.idleTimeoutMs > value.targets[0]!.maxLifetimeMs) throw new Error('invalid_session_timeout');
  return value;
}
export const loadConfig = async (file: string) => parseConfig(await readJson(file, 65536));
