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
  cookieSession = null;
  if (typeof document !== "undefined" && document.body) delete document.body.dataset.sessionHint;
  try {
    if (value) sessionStorage.setItem(TOKEN_KEY, value);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {}
};

export type AdminSession = { commit?: string; probeCommit?: Promise<string | undefined> };
export const isCommit = (value: unknown): value is string => isStr(value) && /^[0-9a-f]{40}$/i.test(value);

const isSessionResult = (v: unknown): v is { ok: true; session: string; commit?: string } =>
  isRec(v) && v.ok === true && isStr(v.session) && v.session.length >= 1 && v.session.length <= 128;

const inFlightGet = new Map<string, Promise<unknown>>();
let sessionRequests = new AbortController();
let cookieProbe: Promise<string | undefined> | null = null;

export const sessionSignal = () => sessionRequests.signal;

export function resetSessionRequests(): AbortSignal {
  sessionRequests.abort();
  cookieProbe = null;
  inFlightGet.clear();
  sessionRequests = new AbortController();
  return sessionRequests.signal;
}

export async function adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const probe = cookieProbe;
  const bearer = cookieSession ? null : readBearer();
  const signals = [sessionRequests.signal, AbortSignal.timeout(15_000)];
  if (init.signal && init.signal !== sessionRequests.signal) signals.push(init.signal);
  const signal = AbortSignal.any(signals);
  const res = await fetch(path, {
    ...init,
    signal,
    headers: { [ADMIN_CSRF_HEADER]: "1", ...(bearer ? { Authorization: "Bearer " + bearer } : {}), ...(init.headers as Record<string, string> | undefined) },
    cache: "no-store",
    credentials: bearer ? "omit" : "same-origin",
    referrerPolicy: "no-referrer",
  }).catch(err => {
    signal.throwIfAborted();
    throw err;
  });
  signal.throwIfAborted();
  if (res.status === 401 && probe) {
    await probe;
    signal.throwIfAborted();
    if (!bearer && !cookieSession && readBearer()) return adminFetch(path, init);
  }
  if (res.status === 401) {
    writeToken(null);
    runtimeHooks.showLogin?.("口令无效或已失效，请重新输入");
    throw new ApiError(401, null);
  }
  return res;
}

async function checkSession(signal: AbortSignal, bearer?: string) {
  try {
    const res = await fetch("/admin/session", {
      method: "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), headers: { [ADMIN_CSRF_HEADER]: "1", ...(bearer ? { Authorization: "Bearer " + bearer } : {}) },
      cache: "no-store", credentials: bearer ? "omit" : "same-origin", referrerPolicy: "no-referrer",
    });
    const data: unknown = res.ok ? await res.json() : null;
    signal.throwIfAborted();
    if (res.status === 401) {
      if (bearer) writeToken(null);
      return null;
    }
    return isSessionResult(data) ? data : undefined;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

function useCookieSession(session: string) {
  writeToken(null);
  cookieSession = "session:" + session;
  if (typeof document !== "undefined" && document.body) document.body.dataset.sessionHint = "1";
}

export async function loginSession(token: string, signal = resetSessionRequests()): Promise<AdminSession | null> {
  const res = await fetch("/admin/session", {
    method: "POST", signal, headers: { [ADMIN_CSRF_HEADER]: "1", "Content-Type": "application/json" },
    body: JSON.stringify({ token }), cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer",
  });
  signal.throwIfAborted();
  if (res.status === 401) { writeToken(null); return null; }
  const data: unknown = await res.json().catch(() => null);
  signal.throwIfAborted();
  if (!res.ok || !isSessionResult(data)) throw new ApiError(res.status, data);
  useCookieSession(data.session);
  const probe = checkSession(signal).then(result => {
    if (signal.aborted) return;
    if (result === null) writeToken(token);
    return result?.commit;
  }).catch(() => undefined);
  cookieProbe = probe;
  void probe.then(() => { if (cookieProbe === probe) cookieProbe = null; });
  if (isCommit(data.commit)) return { commit: data.commit };
  return { commit: data.commit, probeCommit: probe };
}

export async function restoreSession(forceCookieCheck = false, signal = sessionRequests.signal): Promise<AdminSession | null> {
  const hasHint = typeof document !== "undefined" && document.body?.dataset?.sessionHint === "1";
  const bearer = readBearer();
  if (!forceCookieCheck && readToken()) return {};
  if (hasHint || cookieSession) {
    const data = await checkSession(signal);
    signal.throwIfAborted();
    if (data) {
      useCookieSession(data.session);
      return { commit: data.commit };
    }
    cookieSession = null;
    if (typeof document !== "undefined" && document.body) delete document.body.dataset.sessionHint;
  }
  if (!bearer) return null;
  const data = await checkSession(signal, bearer);
  return data ? { commit: data.commit } : null;
}

export async function logoutSession(signal = resetSessionRequests()): Promise<void> {
  writeToken(null);
  try { await fetch("/admin/session", { method: "DELETE", signal, headers: { [ADMIN_CSRF_HEADER]: "1" }, cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer" }); } catch {}
}

async function executeApi(method: string, path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await adminFetch(path, { method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await res.text();
  signal.throwIfAborted();
  let data: unknown;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { error: raw.slice(0, 60) }; }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

export async function adminDownload(path: string, filename: string, isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent()) return;
  const token = readToken();
  if (!token) { runtimeHooks.showLogin?.(""); throw new ApiError(401, null); }
  const { signal } = sessionRequests;
  const res = await adminFetch(path);
  if (!res.ok) throw new ApiError(res.status, {});
  const blob = await res.blob();
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  try {
    if (isCurrent()) { const link = document.createElement("a"); link.href = url; link.download = filename; link.click(); }
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

export async function api(method: string, path: string, body?: unknown, isCurrent: () => boolean = () => true, signal = sessionRequests.signal): Promise<unknown> {
  signal.throwIfAborted();
  if (!isCurrent()) throw new Error("stale_admin_request");
  const token = readToken();
  if (!token) { runtimeHooks.showLogin?.(""); throw new ApiError(401, null); }
  const key = signal === sessionRequests.signal && method === "GET" && body === undefined ? `${path}\0${token}` : "";
  let req = key ? inFlightGet.get(key) : undefined;
  if (!req) {
    req = executeApi(method, path, body, signal);
    if (key) {
      inFlightGet.set(key, req);
      const cleanup = () => { if (inFlightGet.get(key) === req) inFlightGet.delete(key); };
      void req.then(cleanup, cleanup);
    }
  }
  const data = await req;
  signal.throwIfAborted();
  if (!isCurrent()) throw new Error("stale_admin_request");
  return data;
}

export async function readApi<T>(guard: Guard<T>, method: string, path: string, body?: unknown, isCurrent: () => boolean = () => true, signal = sessionRequests.signal): Promise<T> {
  const value = await api(method, path, body, isCurrent, signal);
  signal.throwIfAborted();
  if (!isCurrent()) throw new Error("stale_admin_request");
  if (!guard(value)) throw new Error("invalid_admin_response: " + path.split("?")[0]);
  return value;
}
