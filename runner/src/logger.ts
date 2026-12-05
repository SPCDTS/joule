const SECRET_KEY = String.raw`(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|cookie|credentials?)`;
const BENIGN_KV_VALUE = /^(?:true|false|null|undefined|none|string|number|integer|boolean|object|array|\{|\}|\[|\]|\[(?:已隐藏|私钥已隐藏|令牌已隐藏|认证已隐藏)\])$/i;
const MAX_STRING_CHARS = 4096;

export type RunnerLogLevel = 'info' | 'warn' | 'error';
export type RunnerLogDetailValue = string | number | boolean | null;

export interface RunnerLogEntry {
  level: RunnerLogLevel;
  event: string;
  jobId?: string;
  sessionId?: string;
  code?: string;
  detail?: Record<string, RunnerLogDetailValue>;
}

function isBenignQuoted(quoted: string): boolean {
  const inner = quoted.slice(1, -1).trim();
  return inner.length === 0 || BENIGN_KV_VALUE.test(inner);
}

/** 复用 Worker 侧同一组高危凭据规则，在 Runner 日志和 Receipt 落盘前做就地脱敏。 */
export function redactRunnerText(text: string): string {
  if (!text) return text;
  const prefix = String.raw`${SECRET_KEY}["']?\s*[=:]\s*`;
  const double = /"(?:\\[\s\S]|[^"\\])*"/;
  const single = /'(?:\\[\s\S]|''|[^'\\])*'/;
  let out = text
    .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gi, '[私钥已隐藏]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[令牌已隐藏]')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{35,}|ya29\.[0-9A-Za-z._-]{20,})\b/g, '[令牌已隐藏]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[令牌已隐藏]')
    .replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, '[令牌已隐藏]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[令牌已隐藏]')
    .replace(/([a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s:@]{1,64}):([^/\s@]{1,128})@/gi, '$1[认证已隐藏]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [令牌已隐藏]')
    .replace(new RegExp(`(${prefix})(${double.source})`, 'gi'), (full, p: string, val: string) =>
      isBenignQuoted(val) ? full : `${p}"[已隐藏]"`,
    )
    .replace(new RegExp(`(${prefix})(${single.source})`, 'gi'), (full, p: string, val: string) =>
      isBenignQuoted(val) ? full : `${p}'[已隐藏]'`,
    )
    .replace(new RegExp(`(${prefix})([^\\s"'\\\`#,;}{\\]\\)]{4,})`, 'gi'), (full, p: string, val: string) =>
      BENIGN_KV_VALUE.test(val) ? full : `${p}[已隐藏]`,
    );
  return out;
}

function boundText(text: string): string {
  const clean = redactRunnerText(text);
  return clean.length <= MAX_STRING_CHARS ? clean : clean.slice(0, MAX_STRING_CHARS) + '…';
}

export function formatRunnerLog(entry: RunnerLogEntry, at = Date.now()): string {
  const detail = entry.detail
    ? Object.fromEntries(
        Object.entries(entry.detail).map(([k, v]) => [k, typeof v === 'string' ? boundText(v) : v]),
      )
    : undefined;
  return JSON.stringify({
    ts: at,
    level: entry.level,
    event: entry.event,
    ...(entry.jobId ? { jobId: entry.jobId } : {}),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.code ? { code: boundText(entry.code) } : {}),
    ...(detail && Object.keys(detail).length ? { detail } : {}),
  });
}

export function logRunner(entry: RunnerLogEntry): void {
  try {
    process.stderr.write(formatRunnerLog(entry) + '\n');
  } catch {
    // 日志写入失败不影响调度主循环。
  }
}
