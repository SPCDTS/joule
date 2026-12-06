import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { Diagnostic, type RefreshDiagnostic } from "./app-contracts";
import { runtimeHooks } from "./console-hooks";
export { Diagnostic, type RefreshDiagnostic };

const TOKEN_KEY = "joule-admin-token";
export const ADMIN_CSRF_HEADER = "X-Joule-Admin";
const SessionResult = Type.Object({ ok: Type.Literal(true), session: Type.String({ minLength: 1, maxLength: 128 }) });
const ErrorBody = Type.Object({
  error: Type.Optional(Type.String()), reason: Type.Optional(Type.String()), current: Type.Optional(Type.Unknown()),
  diagnostic: Type.Optional(Diagnostic),
  rejectedTools: Type.Optional(Type.Array(Type.Object({ name: Type.String(), reason: Type.String() }))),
});
export class ApiError extends Error {
  readonly body: Static<typeof ErrorBody> | null;
  constructor(readonly status: number, value: unknown) {
    super("api " + status);
    this.body = Check(ErrorBody, value) ? value : null;
  }
}

let cookieSession: string | null = null;

const readBearerToken = () => {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch { return null; }
};

export const readToken = () => cookieSession ?? readBearerToken();
export const seedCookieSessionHint = () => {
  if (!cookieSession && !readBearerToken() && typeof document !== "undefined" && document.body?.dataset?.sessionHint === "1") {
    cookieSession = "session:hint";
  }
};
export const writeToken = (value: string | null) => {
  if (!value) cookieSession = null;
  try {
    if (value) sessionStorage.setItem(TOKEN_KEY, value);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {}
};

export async function adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const bearer = cookieSession ? null : readBearerToken();
  const headers: Record<string, string> = {
    [ADMIN_CSRF_HEADER]: "1",
    ...(bearer ? { Authorization: "Bearer " + bearer } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };
  const timeoutSignal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(15_000)
    : undefined;
  return fetch(path, {
    ...init,
    signal: init.signal ?? timeoutSignal,
    headers,
    cache: "no-store",
    credentials: bearer ? "omit" : "same-origin",
    referrerPolicy: "no-referrer",
  });
}

export async function loginSession(token: string): Promise<boolean> {
  const response = await fetch("/admin/session", {
    method: "POST",
    headers: { [ADMIN_CSRF_HEADER]: "1", "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
    cache: "no-store",
    credentials: "same-origin",
    referrerPolicy: "no-referrer",
  });
  if (response.status === 401) { writeToken(null); return false; }
  const raw = await response.text();
  let data: unknown;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { error: raw.slice(0, 60) }; }
  if (!response.ok || !Check(SessionResult, data)) throw new ApiError(response.status, data);
  writeToken(null);
  cookieSession = "session:" + data.session;
  return true;
}

export async function restoreSession(forceCookieCheck = false): Promise<boolean> {
  if (!forceCookieCheck && readToken()) return true;
  try {
    const response = await fetch("/admin/session", {
      method: "GET",
      headers: { [ADMIN_CSRF_HEADER]: "1" },
      cache: "no-store",
      credentials: "same-origin",
      referrerPolicy: "no-referrer",
    });
    if (response.status === 401) {
      cookieSession = null;
      return false;
    }
    if (!response.ok) return false;
    const data: unknown = await response.json();
    if (!Check(SessionResult, data)) return false;
    cookieSession = "session:" + data.session;
    return true;
  } catch {
    return false;
  }
}

export async function logoutSession(): Promise<void> {
  writeToken(null);
  try {
    await fetch("/admin/session", {
      method: "DELETE",
      headers: { [ADMIN_CSRF_HEADER]: "1" },
      cache: "no-store",
      credentials: "same-origin",
      referrerPolicy: "no-referrer",
    });
  } catch {}
}

const inFlightGet = new Map<string, Promise<unknown>>();

async function executeApi(method: string, path: string, body: unknown, token: string): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await adminFetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401) {
    if (readToken() === token) {
      writeToken(null);
      runtimeHooks.showLogin?.("口令无效或已失效，请重新输入");
    }
    throw new ApiError(401, null);
  }
  const raw = await response.text();
  let data: unknown;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { error: raw.slice(0, 60) }; }
  if (!response.ok) throw new ApiError(response.status, data);
  return data;
}
export async function adminDownload(path: string, filename: string, isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent()) return;
  const token = readToken();
  if (!token) { runtimeHooks.showLogin?.(""); throw new ApiError(401, null); }
  const response = await adminFetch(path);
  if (response.status === 401) {
    if (readToken() === token) {
      writeToken(null);
      runtimeHooks.showLogin?.("口令无效或已失效，请重新输入");
    }
    throw new ApiError(401, null);
  }
  if (!response.ok) throw new ApiError(response.status, {});
  const url = URL.createObjectURL(await response.blob());
  try {
    if (isCurrent()) {
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.click();
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** 返回值在调用方按所需视图 schema 校验，写操作可以直接忽略正文。 */
export async function api(method: string, path: string, body?: unknown, isCurrent: () => boolean = () => true): Promise<unknown> {
  if (!isCurrent()) throw new Error("stale_admin_request");
  const token = readToken();
  if (!token) { runtimeHooks.showLogin?.(""); throw new ApiError(401, null); }
  const dedupeKey = method === "GET" && body === undefined ? `${path}\0${token}` : "";
  let requestPromise = dedupeKey ? inFlightGet.get(dedupeKey) : undefined;
  if (!requestPromise) {
    requestPromise = executeApi(method, path, body, token);
    if (dedupeKey) {
      inFlightGet.set(dedupeKey, requestPromise);
      const cleanup = () => {
        if (inFlightGet.get(dedupeKey) === requestPromise) inFlightGet.delete(dedupeKey);
      };
      void requestPromise.then(cleanup, cleanup);
    }
  }
  const data = await requestPromise;
  if (!isCurrent()) throw new Error("stale_admin_request");
  return data;
}
export async function readApi<T extends TSchema>(schema: T, method: string, path: string, body?: unknown, isCurrent: () => boolean = () => true): Promise<Static<T>> {
  const value = await api(method, path, body, isCurrent);
  if (!isCurrent()) throw new Error("stale_admin_request");
  if (!Check(schema, value)) throw new Error("invalid_admin_response: " + path.split("?")[0]);
  return value;
}
