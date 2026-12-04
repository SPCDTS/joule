export type SecretKind =
  | "pem"
  | "github_pat"
  | "google_key"
  | "openai_key"
  | "aws_key"
  | "jwt"
  | "bearer_header"
  | "url_userinfo"
  | "kv_secret";

export type RedactResult = {
  text: string;
  redacted: boolean;
  kinds: SecretKind[];
};

const SECRET_KEY = String.raw`(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|cookie|credentials?)`;
const PLACEHOLDER_VALUE = /^\[(?:已隐藏|私钥已隐藏|令牌已隐藏|认证已隐藏)\]$/;
const BENIGN_KV_VALUE = /^(?:true|false|null|undefined|none|string|number|integer|boolean|object|array|\{|\}|\[|\]|\[(?:已隐藏|私钥已隐藏|令牌已隐藏|认证已隐藏)\])$/i;
const TOKEN_COUNT_KEY = /^(?:(?:max|min|input|output|prompt|completion|cached|cache|reasoning|total|context|budget|recent)[_-]?)?token$/i;
const JSON_SCHEMA_INDENTED_KEY = /^["']?(?:type|properties|description|required|enum|items|default|additionalProperties|format|\$schema)["']?\s*:/i;

function isBenignQuoted(quoted: string): boolean {
  const inner = quoted.slice(1, -1).trim();
  return inner.length === 0 || BENIGN_KV_VALUE.test(inner);
}

/** 先处理结构化多行标量，不能只隐藏 YAML 的 | / > 而留下缩进内容。 */
function redactMultilineSecrets(text: string, kinds: Set<SecretKind>): string {
  const prefix = String.raw`${SECRET_KEY}["']?\s*[=:]\s*`;
  const double = /"(?:\\[\s\S]|[^"\\])*"/;
  const single = /'(?:\\[\s\S]|''|[^'\\])*'/;
  let out = text
    .replace(new RegExp(`(${prefix})(${double.source})`, "gi"), (full, p: string, val: string) => {
      if (isBenignQuoted(val)) return full;
      kinds.add("kv_secret");
      return `${p}"[已隐藏]"`;
    })
    .replace(new RegExp(`(${prefix})(${single.source})`, "gi"), (full, p: string, val: string) => {
      if (isBenignQuoted(val)) return full;
      kinds.add("kv_secret");
      return `${p}'[已隐藏]'`;
    });

  // 未闭合引号没有可靠的值结束边界；保留前文，明确隔离其后内容而不是泄漏延续值。
  for (const match of out.matchAll(new RegExp(`(${prefix})(["'])`, "gi"))) {
    const at = match.index + match[1]!.length;
    if (!new RegExp("^" + (match[2] === '"' ? double.source : single.source)).test(out.slice(at))) {
      kinds.add("kv_secret");
      out = out.slice(0, at) + "[已隐藏]\n[凭据值未闭合，后续内容已隔离]";
      break;
    }
  }

  const lines = out.split("\n");
  const keyLine = new RegExp(String.raw`^([ \t]*(?:-[ \t]+)?)["']?[\w.-]*${SECRET_KEY}["']?[ \t]*[:=][ \t]*(.*)$`, "i");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, "");
    const match = keyLine.exec(line);
    if (!match) continue;
    const indent = match[1]!.replace(/\t/g, "    ").length;
    let end = i + 1;
    let firstIndented: string | undefined;
    for (; end < lines.length; end++) {
      const next = lines[end]!;
      if (!next.trim()) continue;
      if (/^[ \t]*/.exec(next)![0].replace(/\t/g, "    ").length <= indent) break;
      firstIndented ??= next.trim();
    }
    if (firstIndented !== undefined) {
      if (match[2]!.trim() === "{" && JSON_SCHEMA_INDENTED_KEY.test(firstIndented)) continue;
      kinds.add("kv_secret");
      lines[i] = line.slice(0, line.length - match[2]!.length) + "[已隐藏]" + (lines[i]!.endsWith("\r") ? "\r" : "");
      lines.splice(i + 1, end - i - 1);
    }
  }
  return lines.join("\n");
}

/**
 * 唯一脱敏引擎：先完整扫描再原地局部替换，保持幂等且不破坏周边上下文与结构化 JSON Schema。
 */
export function redactInPlace(text: string): RedactResult {
  if (!text) return { text, redacted: false, kinds: [] };
  const kinds = new Set<SecretKind>();
  let out = text
    .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gi, () => {
      kinds.add("pem");
      return "[私钥已隐藏]";
    })
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, () => {
      kinds.add("github_pat");
      return "[令牌已隐藏]";
    })
    .replace(/\b(?:AIza[0-9A-Za-z_-]{35,}|ya29\.[0-9A-Za-z._-]{20,})\b/g, () => {
      kinds.add("google_key");
      return "[令牌已隐藏]";
    })
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, () => {
      kinds.add("aws_key");
      return "[令牌已隐藏]";
    });

  out = redactMultilineSecrets(out, kinds);

  out = out
    .replace(/(^|\r?\n)([ \t]*(?:Cookie|Set-Cookie|Authorization)\s*:\s*)([^\r\n]*)/gi, (full, nl: string, header: string, val: string) => {
      if (PLACEHOLDER_VALUE.test(val.trim())) return full;
      kinds.add("bearer_header");
      return `${nl}${header}[已隐藏]`;
    })
    .replace(/\bauthorization\s*[:=]\s*["']?(?:bearer|basic)\s+([^\s"'<>]+)/gi, (full, token: string) => {
      if (PLACEHOLDER_VALUE.test(token)) return full;
      kinds.add("bearer_header");
      return "[认证已隐藏]";
    })
    .replace(/\bBearer\s+([^\s"'<>]+)/gi, (full, token: string) => {
      if (PLACEHOLDER_VALUE.test(token)) return full;
      kinds.add("bearer_header");
      return "Bearer [已隐藏]";
    })
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, () => {
      kinds.add("openai_key");
      return "[已隐藏]";
    })
    .replace(
      new RegExp(`((?<![\\w.-])([\\w.-]*${SECRET_KEY})["']?\\s*[=:]\\s*)(["']?)([^\\s"'&,};]+)`, "gi"),
      (full, head: string, fullKey: string, quote: string, val: string) => {
        if (BENIGN_KV_VALUE.test(val)) return full;
        if (!quote && TOKEN_COUNT_KEY.test(fullKey) && /^\d+(?:\.\d+)?$/.test(val)) return full;
        kinds.add("kv_secret");
        return `${head}${quote}[已隐藏]`;
      },
    )
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, () => {
      kinds.add("jwt");
      return "[已隐藏]";
    })
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"']+/g, raw => {
      if (raw.includes("//[已隐藏]@")) return raw;
      try {
        const url = new URL(raw);
        if (url.username || url.password) {
          url.username = "";
          url.password = "";
          kinds.add("url_userinfo");
          return url.toString();
        }
      } catch {
        const cleaned = raw.replace(/(\/\/)[^/]*@/, "$1[已隐藏]@");
        if (cleaned !== raw) kinds.add("url_userinfo");
        return cleaned;
      }
      return raw;
    });

  return { text: out, redacted: kinds.size > 0 || out !== text, kinds: [...kinds] };
}

export function containsSecret(text: string): boolean {
  return redactInPlace(text).redacted;
}

/** 先脱敏再截断，绝不把截断后的残片送去漏检。 */
export function safeClip(text: string, limit: number): { text: string; chars: number; truncated: boolean; redacted: boolean } {
  const { text: clean, redacted } = redactInPlace(text);
  return { text: clean.slice(0, limit), chars: text.length, truncated: clean.length > limit, redacted };
}
