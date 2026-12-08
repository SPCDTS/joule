import { sha256Hex } from "../shared/hash";

export const MAIL_RATE_LIMIT = { maxPerWindow: 5, windowMs: 3600_000 } as const;

export function normalizeSubject(subject: string): string {
  return subject
    .replace(/^(?:\s*(?:re|fwd?|fw|回复|答复|转发)\s*[:：]\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function mailThreadKey(mailbox: string, replyTo: string, subject: string): `ext:mail:${string}` {
  const norm = [mailbox.trim().toLowerCase(), replyTo.trim().toLowerCase(), normalizeSubject(subject)];
  return `ext:mail:${sha256Hex(JSON.stringify(norm)).slice(0, 16)}`;
}

function getHeader(headers: Headers | Record<string, string | undefined>, name: string): string {
  if (headers instanceof Headers) return (headers.get(name) ?? "").trim();
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === target && v) return v.trim();
  return "";
}

export function isLoopOrAutoMail(
  headers: Headers | Record<string, string | undefined>,
  sender: string,
  mailbox: string,
): boolean {
  if (sender.trim().toLowerCase() === mailbox.trim().toLowerCase()) return true;
  const jouleLoop = getHeader(headers, "x-joule-loop");
  if (jouleLoop && jouleLoop !== "0" && jouleLoop.toLowerCase() !== "false") return true;
  const autoSubmitted = getHeader(headers, "auto-submitted").toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return true;
  const precedence = getHeader(headers, "precedence").toLowerCase();
  if (/^(bulk|junk|list|auto[_-]?(?:reply|response))$/.test(precedence)) return true;
  return false;
}
