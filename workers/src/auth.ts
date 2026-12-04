import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sha256Bytes } from "./shared/hash";

export const ADMIN_CSRF_HEADER = "X-Joule-Admin";
export const ADMIN_SESSION_MAX_AGE_S = 30 * 86400;
const ADMIN_SESSION_RENEW_BELOW_S = 15 * 86400;
const SECURE_COOKIE = "__Host-joule_admin";
const LOCAL_COOKIE = "joule_admin";

function sessionKey(secret: string): Buffer {
  return createHmac("sha256", "joule-admin-cookie-key:v1").update(secret, "utf8").digest();
}

function signSessionPayload(secret: string, payload: string): Buffer {
  return createHmac("sha256", sessionKey(secret)).update("joule-admin-session:" + payload, "utf8").digest();
}

export function sameOriginAdminRequest(request: Request, url = new URL(request.url)): boolean {
  if (request.headers.get(ADMIN_CSRF_HEADER) !== "1") return false;
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== url.origin) return false;
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  return true;
}

export function issueAdminSession(secret: string, nowMs = Date.now()): { ticket: string; sessionId: string; maxAge: number } {
  const issuedAt = Math.floor(nowMs / 1000);
  const expiresAt = issuedAt + ADMIN_SESSION_MAX_AGE_S;
  const sessionId = randomBytes(16).toString("hex");
  const payload = `v1.${issuedAt}.${expiresAt}.${sessionId}`;
  const signature = signSessionPayload(secret, payload).toString("hex");
  return { ticket: `${payload}.${signature}`, sessionId, maxAge: ADMIN_SESSION_MAX_AGE_S };
}

export function formatAdminSessionCookie(url: URL, ticket: string | null, maxAge = ADMIN_SESSION_MAX_AGE_S): string {
  const secure = url.protocol === "https:";
  const name = secure ? SECURE_COOKIE : LOCAL_COOKIE;
  return [
    `${name}=${ticket ?? ""}`,
    "Path=/",
    `Max-Age=${ticket === null ? 0 : maxAge}`,
    "HttpOnly",
    ...(secure ? ["Secure"] : []),
    "SameSite=Strict",
  ].join("; ");
}

function verifyAdminSessionTicket(
  request: Request,
  secret: string | undefined,
  nowMs: number,
  url: URL,
): { sessionId: string; issuedAt: number; expiresAt: number; shouldRenew: boolean } | null {
  if (!secret) return null;
  const expectedName = url.protocol === "https:" ? SECURE_COOKIE : LOCAL_COOKIE;
  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader || cookieHeader.length > 8192) return null;
  let rawTicket: string | null = null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== expectedName) continue;
    if (rawTicket !== null) return null;
    rawTicket = part.slice(eq + 1).trim();
  }
  if (!rawTicket) return null;
  const match = /^(v1\.(\d{1,12})\.(\d{1,12})\.([a-f0-9]{32}))\.([a-f0-9]{64})$/.exec(rawTicket);
  if (!match) return null;
  const [, payload, iatRaw, expRaw, sessionId, sigHex] = match;
  const issuedAt = Number(iatRaw), expiresAt = Number(expRaw), nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt)) return null;
  if (issuedAt > nowSec + 60 || expiresAt <= nowSec || expiresAt <= issuedAt || expiresAt - issuedAt > ADMIN_SESSION_MAX_AGE_S) return null;
  const expectedSig = signSessionPayload(secret, payload!);
  const providedSig = Buffer.from(sigHex!, "hex");
  if (providedSig.byteLength !== expectedSig.byteLength || !timingSafeEqual(providedSig, expectedSig)) return null;
  return { sessionId: sessionId!, issuedAt, expiresAt, shouldRenew: expiresAt - nowSec < ADMIN_SESSION_RENEW_BELOW_S };
}

export function verifyAdminSessionCookie(
  request: Request,
  secret: string | undefined,
  nowMs = Date.now(),
): { sessionId: string; issuedAt: number; expiresAt: number; shouldRenew: boolean } | null {
  if (!secret) return null;
  const url = new URL(request.url);
  if (!sameOriginAdminRequest(request, url)) return null;
  return verifyAdminSessionTicket(request, secret, nowMs, url);
}

/** 文档导航请求无法附带自定义头，仅用于安全 SSR 决定默认展示工作台壳或登录框；所有 API 仍强制 verifyAdminSessionCookie。 */
export function verifyAdminSessionPageHint(
  request: Request,
  secret: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!secret) return false;
  const url = new URL(request.url);
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  return verifyAdminSessionTicket(request, secret, nowMs, url) !== null;
}

export async function authenticated(request: Request, secret: string | undefined, queryToken = false): Promise<boolean> {
  if (!secret) return false;
  const header = request.headers.get("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : queryToken ? new URL(request.url).searchParams.get("access_token") : null;
  if (token === null) return false;
  // 固定长度摘要交给原生常量时间比较，避免逐字符比较泄露匹配前缀。
  return secretsEqual(token, secret);
}

export async function authenticatedAdmin(request: Request, secret: string | undefined): Promise<boolean> {
  if (!secret) return false;
  const header = request.headers.get("Authorization");
  if (header !== null) {
    if (!header.startsWith("Bearer ")) return false;
    return secretsEqual(header.slice(7), secret);
  }
  return verifyAdminSessionCookie(request, secret) !== null;
}

export function secretsEqual(provided: string, expected: string) {
  return timingSafeEqual(sha256Bytes(provided), sha256Bytes(expected));
}
