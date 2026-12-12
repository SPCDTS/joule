import { runtimeHooks } from "./state";
import { isRec, isStr, type Guard, type RefreshDiagnostic } from "./types";

const TOKEN_KEY = "joule-admin-token";
export const ADMIN_CSRF_HEADER = "X-Joule-Admin";

type ErrorPayload = {
  error?: string; reason?: string; current?: unknown; diagnostic?: RefreshDiagnostic;
  rejectedTools?: { name: string; reason: string }[];
};

export class ApiError extends Error {
  readonly body: ErrorPayload | null;
  constructor(readonly status: number, value: unknown) {
    super("api " + status);
    this.body = isRec(value) ? (value as ErrorPayload) : null;
  }
}

let cookieSession: string | null = null;
let memoryBearer: string | null = null;
const readBearer = () => {
  try { return sessionStorage.getItem(TOKEN_KEY) ?? memoryBearer; }
  catch { return memoryBearer; }
};
export const readToken = () => cookieSession ?? readBearer();
export const seedCookieSessionHint = () => {
  if (!cookieSession && !readBearer() && typeof document !== "undefined" && document.body?.dataset?.sessionHint === "1") {
    cookieSession = "session:hint";
  }
};
export const writeToken = (value: string | null) => {
  memoryBearer = value;
  if (!value) {
    cookieSession = null;
    if (typeof document !== "undefined" && document.body) delete document.body.dataset.sessionHint;
  }
  try {
    if (value) sessionStorage.setItem(TOKEN_KEY, value);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {}
};

const isSessionResult = (v: unknown): v is { ok: true; session: string } =>
  isRec(v) && v.ok === true && isStr(v.session) && v.session.length >= 1 && v.session.length <= 128;

export async function adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const bearer = cookieSession ? null : readBearer();
  const timeoutSignal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(15_000) : undefined;
  return fetch(path, {
    ...init,
    signal: init.signal ?? timeoutSignal,
    headers: { [ADMIN_CSRF_HEADER]: "1", ...(bearer ? { Authorization: "Bearer " + bearer } : {}), ...(init.headers as Record<string, string> | undefined) },
    cache: "no-store",
    credentials: bearer ? "omit" : "same-origin",
    referrerPolicy: "no-referrer",
  });
}

export async function loginSession(token: string): Promise<boolean> {
  const res = await fetch("/admin/session", {
    method: "POST", headers: { [ADMIN_CSRF_HEADER]: "1", "Content-Type": "application/json" },
    body: JSON.stringify({ token }), cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer",
  });
  if (res.status === 401) { writeToken(null); return false; }
  const raw = await res.text();
  let data: unknown;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { error: raw.slice(0, 60) }; }
  if (!res.ok || !isSessionResult(data)) throw new ApiError(res.status, data);
  const probe = await fetch("/admin/session", {
    method: "GET", headers: { [ADMIN_CSRF_HEADER]: "1" },
    cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer",
  }).catch(() => null);
  const probeData: unknown = probe && probe.ok ? await probe.json().catch(() => null) : null;
  if (probe && probe.ok && isSessionResult(probeData)) {
    writeToken(null);
    cookieSession = "session:" + data.session;
    if (typeof document !== "undefined" && document.body) document.body.dataset.sessionHint = "1";
    return true;
  }
  cookieSession = null;
  writeToken(token);
  return true;
}

export async function restoreSession(forceCookieCheck = false): Promise<boolean> {
  const hasHint = typeof document !== "undefined" && document.body?.dataset?.sessionHint === "1";
  const hasCookie = hasHint || Boolean(cookieSession);
  const bearer = readBearer();
  if (!hasCookie && !bearer) return false;
  if (!forceCookieCheck && readToken()) return true;
  if (hasCookie) {
    try {
      const res = await fetch("/admin/session", { method: "GET", headers: { [ADMIN_CSRF_HEADER]: "1" }, cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer" });
      if (res.ok) {
        const data: unknown = await res.json();
        if (isSessionResult(data)) {
          cookieSession = "session:" + data.session;
          if (typeof document !== "undefined" && document.body) document.body.dataset.sessionHint = "1";
          return true;
        }
      }
      cookieSession = null;
      if (typeof document !== "undefined" && document.body) delete document.body.dataset.sessionHint;
    } catch {
      cookieSession = null;
    }
  }
  if (!bearer) return false;
  try {
    const bRes = await fetch("/admin/session", {
      method: "GET",
      headers: { [ADMIN_CSRF_HEADER]: "1", Authorization: "Bearer " + bearer },
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (bRes.status === 401) { writeToken(null); return false; }
    if (!bRes.ok) return false;
    const bData: unknown = await bRes.json();
    return isSessionResult(bData);
  } catch {
    return false;
  }
}

export async function logoutSession(): Promise<void> {
  writeToken(null);
  try { await fetch("/admin/session", { method: "DELETE", headers: { [ADMIN_CSRF_HEADER]: "1" }, cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer" }); } catch {}
}

const inFlightGet = new Map<string, Promise<unknown>>();

async function executeApi(method: string, path: string, body: unknown, token: string): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await adminFetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) {
    if (readToken() === token) { writeToken(null); runtimeHooks.showLogin?.("口令无效或已失效，请重新输入"); }
    throw new ApiError(401, null);
  }
  const raw = await res.text();
  let data: unknown;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { error: raw.slice(0, 60) }; }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

export async function adminDownload(path: string, filename: string, isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent()) return;
  const token = readToken();
  if (!token) { runtimeHooks.showLogin?.(""); throw new ApiError(401, null); }
  const res = await adminFetch(path);
  if (res.status === 401) {
    if (readToken() === token) { writeToken(null); runtimeHooks.showLogin?.("口令无效或已失效，请重新输入"); }
    throw new ApiError(401, null);
  }
  if (!res.ok) throw new ApiError(res.status, {});
  const url = URL.createObjectURL(await res.blob());
  try {
    if (isCurrent()) { const link = document.createElement("a"); link.href = url; link.download = filename; link.click(); }
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

export async function api(method: string, path: string, body?: unknown, isCurrent: () => boolean = () => true): Promise<unknown> {
  if (!isCurrent()) throw new Error("stale_admin_request");
  const token = readToken();
  if (!token) { runtimeHooks.showLogin?.(""); throw new ApiError(401, null); }
  const key = method === "GET" && body === undefined ? `${path}\0${token}` : "";
  let req = key ? inFlightGet.get(key) : undefined;
  if (!req) {
    req = executeApi(method, path, body, token);
    if (key) {
      inFlightGet.set(key, req);
      const cleanup = () => { if (inFlightGet.get(key) === req) inFlightGet.delete(key); };
      void req.then(cleanup, cleanup);
    }
  }
  const data = await req;
  if (!isCurrent()) throw new Error("stale_admin_request");
  return data;
}

export async function readApi<T>(guard: Guard<T>, method: string, path: string, body?: unknown, isCurrent: () => boolean = () => true): Promise<T> {
  const value = await api(method, path, body, isCurrent);
  if (!isCurrent()) throw new Error("stale_admin_request");
  if (!guard(value)) throw new Error("invalid_admin_response: " + path.split("?")[0]);
  return value;
}
