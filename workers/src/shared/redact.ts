import { htmlToText } from "./html";

type SecretKind = "pem" | "github_pat" | "google_key" | "openai_key" | "aws_key" | "jwt" | "bearer_header" | "url_userinfo" | "kv_secret" | "peer_token";
type RedactResult = { text: string; redacted: boolean; kinds: SecretKind[] };

const SECRET_KEY = String.raw`(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|cookie|credentials?)`;
const PLACEHOLDER = /^\[(?:已隐藏|私钥已隐藏|令牌已隐藏|认证已隐藏)\]$/;
const BENIGN_KV = /^(?:true|false|null|undefined|none|string|number|integer|boolean|object|array|\{|\}|\[|\]|\[(?:已隐藏|私钥已隐藏|令牌已隐藏|认证已隐藏)\])$/i;
const TOKEN_COUNT_KEY = /^(?:(?:max|min|input|output|prompt|completion|cached|cache|reasoning|total|context|budget|recent)[_-]?)?token$/i;
const JSON_SCHEMA_KEY = /^["']?(?:type|properties|description|required|enum|items|default|additionalProperties|format|\$schema)["']?\s*:/i;
const isBenignQuoted = (q: string) => { const s = q.slice(1, -1).trim(); return !s.length || BENIGN_KV.test(s); };

function redactMultilineSecrets(text: string, kinds: Set<SecretKind>): string {
  const prefix = String.raw`${SECRET_KEY}["']?\s*[=:]\s*`, dbl = /"(?:\\[\s\S]|[^"\\])*"/, sgl = /'(?:\\[\s\S]|''|[^'\\])*'/;
  let out = text
    .replace(new RegExp(`(${prefix})(${dbl.source})`, "gi"), (full, p: string, v: string) => isBenignQuoted(v) ? full : (kinds.add("kv_secret"), `${p}"[已隐藏]"`))
    .replace(new RegExp(`(${prefix})(${sgl.source})`, "gi"), (full, p: string, v: string) => isBenignQuoted(v) ? full : (kinds.add("kv_secret"), `${p}'[已隐藏]'`));
  for (const m of out.matchAll(new RegExp(`(${prefix})(["'])`, "gi"))) {
    const at = m.index + m[1]!.length;
    if (!new RegExp("^" + (m[2] === '"' ? dbl.source : sgl.source)).test(out.slice(at))) {
      kinds.add("kv_secret");
      out = out.slice(0, at) + "[已隐藏]\n[凭据值未闭合，后续内容已隔离]";
      break;
    }
  }
  const lines = out.split("\n"), keyLine = new RegExp(String.raw`^([ \t]*(?:-[ \t]+)?)["']?[\w.-]*${SECRET_KEY}["']?[ \t]*[:=][ \t]*(.*)$`, "i");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, ""), match = keyLine.exec(line);
    if (!match) continue;
    const indent = match[1]!.replace(/\t/g, "    ").length;
    let end = i + 1, firstIndented: string | undefined;
    for (; end < lines.length; end++) {
      const next = lines[end]!;
      if (!next.trim()) continue;
      if (/^[ \t]*/.exec(next)![0].replace(/\t/g, "    ").length <= indent) break;
      firstIndented ??= next.trim();
    }
    if (firstIndented !== undefined) {
      if (match[2]!.trim() === "{" && JSON_SCHEMA_KEY.test(firstIndented)) continue;
      kinds.add("kv_secret");
      lines[i] = line.slice(0, line.length - match[2]!.length) + "[已隐藏]" + (lines[i]!.endsWith("\r") ? "\r" : "");
      lines.splice(i + 1, end - i - 1);
    }
  }
  return lines.join("\n");
}

/** 唯一脱敏引擎：先完整扫描再原地局部替换，保持幂等且不破坏周边上下文与 JSON Schema。 */
export function redactInPlace(text: string): RedactResult {
  if (!text) return { text, redacted: false, kinds: [] };
  const kinds = new Set<SecretKind>();
  let out = text
    .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gi, () => (kinds.add("pem"), "[私钥已隐藏]"))
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, () => (kinds.add("github_pat"), "[令牌已隐藏]"))
    .replace(/(?<![A-Za-z0-9])jp_[A-Za-z0-9_-]{43}(?![A-Za-z0-9-])/g, () => (kinds.add("peer_token"), "[令牌已隐藏]"))
    .replace(/\b(?:AIza[0-9A-Za-z_-]{35,}|ya29\.[0-9A-Za-z._-]{20,})\b/g, () => (kinds.add("google_key"), "[令牌已隐藏]"))
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, () => (kinds.add("aws_key"), "[令牌已隐藏]"));
  out = redactMultilineSecrets(out, kinds)
    .replace(/(^|\r?\n)([ \t]*(?:Cookie|Set-Cookie|Authorization)\s*:\s*)([^\r\n]*)/gi, (full, nl: string, h: string, v: string) =>
      PLACEHOLDER.test(v.trim()) ? full : (kinds.add("bearer_header"), `${nl}${h}[已隐藏]`))
    .replace(/\bauthorization\s*[:=]\s*["']?(?:bearer|basic)\s+([^\s"'<>]+)/gi, (full, t: string) =>
      PLACEHOLDER.test(t) ? full : (kinds.add("bearer_header"), "[认证已隐藏]"))
    .replace(/\bBearer\s+([^\s"'<>]+)/gi, (full, t: string) =>
      PLACEHOLDER.test(t) ? full : (kinds.add("bearer_header"), "Bearer [已隐藏]"))
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, () => (kinds.add("openai_key"), "[已隐藏]"))
    .replace(new RegExp(`((?<![\\w.-])([\\w.-]*${SECRET_KEY})["']?\\s*[=:]\\s*)(["']?)([^\\s"'&,};]+)`, "gi"),
      (full, head: string, fullKey: string, quote: string, val: string) => {
        if (BENIGN_KV.test(val) || (!quote && TOKEN_COUNT_KEY.test(fullKey) && /^\d+(?:\.\d+)?$/.test(val))) return full;
        kinds.add("kv_secret");
        return `${head}${quote}[已隐藏]`;
      })
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, () => (kinds.add("jwt"), "[已隐藏]"))
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"']+/g, raw => {
      if (raw.includes("//[已隐藏]@")) return raw;
      try {
        const u = new URL(raw);
        if (u.username || u.password) { u.username = ""; u.password = ""; kinds.add("url_userinfo"); return u.toString(); }
      } catch {
        const cleaned = raw.replace(/(\/\/)[^/]*@/, "$1[已隐藏]@");
        if (cleaned !== raw) kinds.add("url_userinfo");
        return cleaned;
      }
      return raw;
    });
  return { text: out, redacted: kinds.size > 0 || out !== text, kinds: [...kinds] };
}

export const containsSecret = (text: string): boolean => redactInPlace(text).redacted;
export function safeClip(text: string, limit: number): { text: string; chars: number; truncated: boolean; redacted: boolean } {
  const { text: clean, redacted } = redactInPlace(text);
  return { text: clean.slice(0, limit), chars: text.length, truncated: clean.length > limit, redacted };
}
export const safeText = (text: string): string => (containsSecret(text) ? "[含凭据的内容已隐藏]" : text);
export function boundedText(text: string, limit = 12_000): { text: string; chars: number; truncated: boolean } {
  const clean = redactInPlace(text).text;
  return { text: clean.slice(0, limit), chars: text.length, truncated: clean.length > limit };
}
export function errorSummary(message: string, status?: number): string {
  const clean = safeText(message), text = /<(?:!doctype\s+html|html)\b/i.test(clean) ? htmlToText(clean).text : clean;
  return [status === undefined ? "" : `HTTP ${status}`, text || "上游返回空错误"].filter(Boolean).join(" · ").slice(0, 1000);
}
