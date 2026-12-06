import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sha256Bytes } from "./shared/hash";

export const ADMIN_CSRF_HEADER = "X-Joule-Admin", ADMIN_SESSION_MAX_AGE_S = 30 * 86400;
const ADMIN_SESSION_RENEW_BELOW_S = 15 * 86400, SECURE_COOKIE = "__Host-joule_admin", LOCAL_COOKIE = "joule_admin";
const sessionKey = (secret: string) => createHmac("sha256", "joule-admin-cookie-key:v1").update(secret, "utf8").digest();
const signSessionPayload = (secret: string, payload: string) => createHmac("sha256", sessionKey(secret)).update("joule-admin-session:" + payload, "utf8").digest();

export function sameOriginAdminRequest(request: Request, url = new URL(request.url)): boolean {
  if (request.headers.get(ADMIN_CSRF_HEADER) !== "1") return false;
  const origin = request.headers.get("Origin"), fetchSite = request.headers.get("Sec-Fetch-Site");
  return (origin === null || origin === url.origin) && (fetchSite === null || fetchSite === "same-origin" || fetchSite === "none");
}
export function issueAdminSession(secret: string, nowMs = Date.now()): { ticket: string; sessionId: string; maxAge: number } {
  const issuedAt = Math.floor(nowMs / 1000), expiresAt = issuedAt + ADMIN_SESSION_MAX_AGE_S, sessionId = randomBytes(16).toString("hex");
  const payload = `v1.${issuedAt}.${expiresAt}.${sessionId}`;
  return { ticket: `${payload}.${signSessionPayload(secret, payload).toString("hex")}`, sessionId, maxAge: ADMIN_SESSION_MAX_AGE_S };
}
export function formatAdminSessionCookie(url: URL, ticket: string | null, maxAge = ADMIN_SESSION_MAX_AGE_S): string {
  const secure = url.protocol === "https:", name = secure ? SECURE_COOKIE : LOCAL_COOKIE;
  return [`${name}=${ticket ?? ""}`, "Path=/", `Max-Age=${ticket === null ? 0 : maxAge}`, "HttpOnly", ...(secure ? ["Secure"] : []), "SameSite=Strict"].join("; ");
}
function verifyAdminSessionTicket(request: Request, secret: string | undefined, nowMs: number, url: URL): { sessionId: string; issuedAt: number; expiresAt: number; shouldRenew: boolean } | null {
  if (!secret) return null;
  const expectedName = url.protocol === "https:" ? SECURE_COOKIE : LOCAL_COOKIE, cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader || cookieHeader.length > 8192) return null;
  let rawTicket: string | null = null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0 || part.slice(0, eq).trim() !== expectedName) continue;
    if (rawTicket !== null) return null;
    rawTicket = part.slice(eq + 1).trim();
  }
  const m = rawTicket ? /^(v1\.(\d{1,12})\.(\d{1,12})\.([a-f0-9]{32}))\.([a-f0-9]{64})$/.exec(rawTicket) : null;
  if (!m) return null;
  const [, payload, iatRaw, expRaw, sessionId, sigHex] = m, issuedAt = Number(iatRaw), expiresAt = Number(expRaw), nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || issuedAt > nowSec + 60 || expiresAt <= nowSec || expiresAt <= issuedAt || expiresAt - issuedAt > ADMIN_SESSION_MAX_AGE_S) return null;
  const expectedSig = signSessionPayload(secret, payload!), providedSig = Buffer.from(sigHex!, "hex");
  if (providedSig.byteLength !== expectedSig.byteLength || !timingSafeEqual(providedSig, expectedSig)) return null;
  return { sessionId: sessionId!, issuedAt, expiresAt, shouldRenew: expiresAt - nowSec < ADMIN_SESSION_RENEW_BELOW_S };
}
export function verifyAdminSessionCookie(request: Request, secret: string | undefined, nowMs = Date.now()) {
  if (!secret) return null;
  const url = new URL(request.url);
  return sameOriginAdminRequest(request, url) ? verifyAdminSessionTicket(request, secret, nowMs, url) : null;
}
export function verifyAdminSessionPageHint(request: Request, secret: string | undefined, nowMs = Date.now()): boolean {
  if (!secret) return false;
  const url = new URL(request.url), fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  return verifyAdminSessionTicket(request, secret, nowMs, url) !== null;
}
export async function authenticated(request: Request, secret: string | undefined, queryToken = false): Promise<boolean> {
  if (!secret) return false;
  const header = request.headers.get("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : queryToken ? new URL(request.url).searchParams.get("access_token") : null;
  return token !== null && secretsEqual(token, secret);
}
export async function authenticatedAdmin(request: Request, secret: string | undefined): Promise<boolean> {
  if (!secret) return false;
  const header = request.headers.get("Authorization");
  if (header !== null) return header.startsWith("Bearer ") && secretsEqual(header.slice(7), secret);
  return verifyAdminSessionCookie(request, secret) !== null;
}
export const secretsEqual = (provided: string, expected: string) => timingSafeEqual(sha256Bytes(provided), sha256Bytes(expected));
