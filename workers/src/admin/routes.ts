import { readBounded, WebhookError, MAX_CONFIG_BYTES } from "../github/model";
import { readAdminCursor } from "./pagination";
import { healthReport } from "./health";
import { threadView, workspaceView } from "./read-views";
import { ADMIN_PAGE_SIZE } from "./pagination";
import { workspaceRoutes } from "./workspace-routes";
import { PERMISSION_ROUTES } from "../auth/routes";
import { LoginCallback } from "../outlook/model";
import { MAIL_ROUTES } from "./mail-routes";
import { CLOUDFLARE_ROUTES } from './cloudflare-routes';
import { MCP_SERVER_ROUTES } from "./mcp-servers-routes";
import { CUA_ROUTES } from './cua-routes';
import { SKILL_RUNTIME_ROUTES } from "./skill-runtime-routes";
import { accessRoutes } from "./access-routes";
import { createMemoryAdminRoutes } from "./memory-routes";
import { Type } from "typebox";
import {
  formatAdminSessionCookie,
  issueAdminSession,
  sameOriginAdminRequest,
  secretsEqual,
  authenticated,
  authenticatedAdmin,
  verifyAdminSessionCookie,
  verifyAdminSessionPageHint,
} from "../auth";
import type { Env } from "../env";
import { oauthErrorCode } from "../mcp/oauth-fetch";
import { ModelSelectionSchema, QQ_ID, SettingsSchema, type Settings } from "../settings";
import { PROVIDER_SECRET_NAMES } from "../models";
import { catalogFailure, modelLoginErrorCode, refreshFailure, TokenResponseSchema } from "../models/providers/codex";
import type { EventQuery } from "../requests/view";
import { CreateSchema as ScheduleCreateSchema, UpdateSchema as ScheduleUpdateSchema } from "../schedule/model";
import { SkillError, parseSkill } from "../skills";
import { SUBAGENT_ID } from "../subagent/model";
import { ADMIN_APP_JS, ADMIN_ASSETS, ADMIN_HTML_ETAG, ADMIN_PAGE_HTML, ADMIN_PRELOAD_PATHS, JOULE_PNG_PATH } from "./app.generated";
import { CHATGPT_HELPER } from "./chatgpt-helper";
import type { RequestFilters } from "../requests/types";
import { classifyError, createDiagRecord, logDiag, type DiagQuery, type DiagSubsystem } from "../shared/diagnostics";
import { API_HEADERS, HttpError, adminJson as json, adminPlain as plain, etagMatches, readAdminBody } from "./http";

export type AdminContext = { env: Env; ctx?: ExecutionContext; request: Request; url: URL; params: Record<string, string> };
export type AdminRoute = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string | RegExp;
  // 静态资源无需口令；bridge 路由在处理函数中校验短期配对票据。
  public?: true;
  handle(ctx: AdminContext): Promise<Response>;
};

const CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const THREAD_KEY = `owner|group:${QQ_ID}|private:${QQ_ID}`;
const MEMORY_NS = new RegExp(`^(owner|(?:group|private):${QQ_ID})$`);
const SERVER = "[A-Za-z][A-Za-z0-9_-]{0,63}";
async function outlookLogin(work: () => Promise<unknown>) {
  try { return json(await work()); }
  catch (error) {
    const code = error instanceof Error && /^outlook_[a-z_]+$/.test(error.message) ? error.message : "outlook_exchange";
    throw new HttpError(400, code);
  }
}

const SOURCE = "[A-Za-z][A-Za-z0-9_:-]{0,63}";
const SKILL = "[^/]{1,128}";
const strict = { additionalProperties: false } as const;

// Plain result envelopes preserve classification across DO RPC serialization.
async function githubConnectResponse<T>(env: Env, ctx: ExecutionContext | undefined, operation: "start" | "complete",
  work: (requestId: string) => Promise<import("../github/connect-diagnostics").ConnectResult<T>>): Promise<Response> {
  const requestId = crypto.randomUUID();
  let response: Response;
  try {
    const result = await work(requestId);
    response = result.ok ? json(result.value) : json({ error: result.code, requestId: result.requestId }, result.status);
  } catch {
    // Constructor/RPC failures happen before the DO boundary. Do not inspect their message.
    console.error({ event: "github_connect_failed", requestId, operation, stage: "rpc", code: "internal", status: 500 });
    const { record, dropped } = createDiagRecord({
      event: "github_connect_failed",
      subsystem: "events",
      requestId,
      stage: "rpc",
      code: "internal",
      status: 500,
      detail: { operation },
    });
    if (!dropped && env?.REQUESTS) {
      const write = env.REQUESTS.getByName("main").recordDiag(record).catch(() => {});
      ctx?.waitUntil(write);
    }
    response = json({ error: "internal", requestId }, 500);
  }
  response.headers.set("X-Request-ID", requestId);
  return response;
}

const OVERVIEW_TIMEOUT_MS = 3_000;
async function overviewCall<T, F = T>(work: Promise<T>, fallback: F, ms = OVERVIEW_TIMEOUT_MS): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => fallback),
      new Promise<F>(resolve => { timer = setTimeout(() => resolve(fallback), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const PAIRING_BODY_MAX_BYTES = 64 * 1024;
const body = <T extends Parameters<typeof readAdminBody>[1]>(request: Request, schema: T, maxBytes?: number) =>
  readAdminBody(request, schema, maxBytes === undefined ? undefined : { maxBytes });
function memoryNs(url: URL): string {
  const ns = url.searchParams.get("ns") ?? "";
  if (!MEMORY_NS.test(ns)) throw new HttpError(400, "invalid_namespace");
  return ns;
}
async function oauth<T>(work: () => Promise<T>): Promise<Response> {
  try { return json(await work()); } catch (error) { throw new HttpError(400, oauthErrorCode(error)); }
}
function eventQuery(url: URL): { thread: string; query: EventQuery } {
  const get = (name: string) => url.searchParams.get(name) ?? undefined;
  const thread = get("thread") ?? "owner", kind = get("kind"), result = get("result"), before = get("before"), limit = get("limit") ?? String(ADMIN_PAGE_SIZE);
  if (!new RegExp(`^(${THREAD_KEY})$`).test(thread) || [kind, result].some(value => value !== undefined && !/^[a-z_]{1,32}$/.test(value))
    || (before !== undefined && !/^\d{1,15}$/.test(before)) || !/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 200) {
    throw new HttpError(400, "invalid_query");
  }
  return { thread, query: { kind, result, before: before === undefined ? undefined : Number(before), limit: Number(limit) } };
}
// 子 agent 的 DO 名字含父线程键，按 id 定位要带上它。
function threadParam(url: URL): string {
  const thread = url.searchParams.get("thread") ?? "";
  if (!new RegExp(`^(${THREAD_KEY})$`).test(thread)) throw new HttpError(400, "invalid_thread");
  return thread;
}
const threadKind = (key: string) => key === "owner" ? "owner" : key.startsWith("group:") ? "group" : "private";
async function putSettings(env: Env, value: Settings, expectedRevision: string) {
  const result = await env.REGISTRY.getByName("main").putSettings(value, expectedRevision);
  if (!result.ok && result.error === "conflict") throw new HttpError(409, "conflict", { current: result.current });
  if (!result.ok) throw new HttpError(400, "invalid_model", { reason: result.reason });
  return result.current;
}
function pairingTicket(request: Request): string {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "");
  if (!match) throw new HttpError(401, "invalid_state");
  return match[1]!;
}
async function modelLogin<T>(work: () => Promise<T>): Promise<Response> {
  try { return json(await work()); } catch (error) { throw new HttpError(400, modelLoginErrorCode(error), { diagnostic: catalogFailure(error) ?? refreshFailure(error) }); }
}

function requestFilters(url: URL): RequestFilters {
  const p = url.searchParams, now = Date.now();
  const num = (key: string, fallback: number) => {
    const raw = p.get(key); if (raw !== null && !/^\d{1,16}$/.test(raw)) throw new HttpError(400, "invalid_query");
    const n = raw === null ? fallback : Number(raw); if (!Number.isSafeInteger(n)) throw new HttpError(400, "invalid_query"); return n;
  };
  const since = num("since", now - 86400_000), until = num("until", now);
  const thread = p.get("thread") || undefined, model = p.get("model") || undefined, status = p.get("status") || undefined, purpose = p.get("purpose") || undefined, turnId = p.get("turn") || undefined;
  if (until < since || until - since > 31 * 86400_000 ||
    thread && !new RegExp("^(" + THREAD_KEY + ")$").test(thread) || model && model.length > 200 ||
    status && !["running", "done", "error", "aborted", "interrupted"].includes(status) ||
    purpose && !["conversation", "background", "subagent", "compaction"].includes(purpose) || turnId && (!thread || !/^turn:[A-Za-z0-9:_-]{1,180}$/.test(turnId))) throw new HttpError(400, "invalid_query");
  return { since, until, thread, model, status: status as RequestFilters["status"], purpose, turnId };
}
function diagQuery(url: URL): DiagQuery {
  const p = url.searchParams;
  const int = (key: string) => {
    const raw = p.get(key);
    if (raw === null) return undefined;
    if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new HttpError(400, "invalid_query");
    return Number(raw);
  };
  const level = p.get("level") || undefined, subsystem = p.get("subsystem") || undefined, event = p.get("event") || undefined,
    code = p.get("code") || undefined, fingerprint = p.get("fingerprint") || undefined, thread = p.get("thread") || undefined, turnId = p.get("turn") || undefined;
  const limit = int("limit") ?? ADMIN_PAGE_SIZE, since = int("since"), until = int("until"), before = int("before");
  if (limit < 1 || limit > 200 || level && level !== "warn" && level !== "error"
    || subsystem && !/^[a-z]{1,24}$/.test(subsystem)
    || event && !/^[A-Za-z0-9_.:-]{1,80}$/.test(event)
    || code && !/^[A-Za-z0-9_.:-]{1,80}$/.test(code)
    || fingerprint && !/^[0-9a-f]{8}$/.test(fingerprint)
    || thread && !new RegExp("^(" + THREAD_KEY + ")$").test(thread)
    || turnId && !/^turn:[A-Za-z0-9:_-]{1,180}$/.test(turnId)) throw new HttpError(400, "invalid_query");
  return {
    since, until, level: level as DiagQuery["level"],
    ...(subsystem ? { subsystem: subsystem as DiagSubsystem } : {}),
    event, code, fingerprint, thread, turnId, before, limit,
  };
}
async function knownThread(env: Env, key: string) {
  if (key !== "owner" && !(await env.BRIDGE.getByName("napcat").threadList()).some(t => t.key === key)) throw new HttpError(404, "not_found");
  return env.THREAD.getByName(key);
}

async function knownView(env: Env, key: string) {
  if (key !== "owner" && !(await env.BRIDGE.getByName("napcat").threadList()).some(t => t.key === key)) throw new HttpError(404, "not_found");
  return threadView(env, key);
}

const SECRET_NAMES = ["ADMIN_TOKEN", "NAPCAT_TOKEN", "QQ_OWNER", "QQ_ALLOW_USERS", "QQ_ALLOW_GROUPS", "OAUTH_STORE_KEY", ...PROVIDER_SECRET_NAMES] as const;

export const ADMIN_ROUTES: AdminRoute[] = [
  { method: "GET", path: "/admin/health", handle: async ({ env }) => json(await healthReport(env)) },
  ...MCP_SERVER_ROUTES,
  ...CUA_ROUTES,
  ...SKILL_RUNTIME_ROUTES,
  ...CLOUDFLARE_ROUTES,
  ...MAIL_ROUTES,
  { method: "POST", path: "/admin/outlook/start", handle: ({env}) => outlookLogin(() => env.EVENTS.getByName("main").startOutlook()) },
  { method: "POST", path: "/admin/outlook/complete", handle: async ({env,request}) => {
    const {state,code} = await body(request, LoginCallback, 12000);
    return outlookLogin(() => env.EVENTS.getByName("main").completeOutlook(state, code));
  } },
  ...accessRoutes(),
  ...workspaceRoutes({forThread:async(thread,ctx)=>{
    const stub=ctx.env.THREAD.getByName(thread), view=workspaceView(ctx.env,thread);
    return {summary:()=>view.summary(),download:input=>view.download(input),
      remove:input=>stub.workspaceDeleteObject(thread,input.key),resetRuntime:()=>stub.workspaceResetRuntime(thread)};
  }}),
  ...PERMISSION_ROUTES,
  ...createMemoryAdminRoutes((ctx, ns) => ctx.env.THREAD.getByName(ns), (ctx, ns) => threadView(ctx.env, ns)),

  { method: "GET", path: new RegExp("^/admin/threads/(?<key>" + THREAD_KEY + ")/history$"), handle: async ({ env, params, url }) => {
    try { return json(await (await knownView(env, params.key!)).sessionHistory(params.key!, url.searchParams.get("cursor") ?? undefined)); }
    catch (error) { if (error instanceof Error && error.message.includes("invalid_cursor")) throw new HttpError(400, "invalid_cursor"); throw error; }
  } },
  { method: "POST", path: new RegExp("^/admin/threads/(?<key>" + THREAD_KEY + ")/reset$"), handle: async ({ env, params, request }) => {
    const value = await body(request, Type.Object({ requestId: Type.String({ format: "uuid" }), label: Type.String({ maxLength: 200 }) }, strict));
    const result = await (await knownThread(env, params.key!)).resetSession(params.key!, value.requestId, value.label);
    return json(result, "error" in result ? 409 : 200);
  } },
  { method: "POST", path: new RegExp("^/admin/threads/(?<key>" + THREAD_KEY + ")/compact$"), handle: async ({ env, params, request }) => {
    const value = await body(request, Type.Object({ instructions: Type.Optional(Type.String({ maxLength: 2000 })) }, strict));
    const result = await (await knownThread(env, params.key!)).compactSession(params.key!, value.instructions);
    return json(result, "error" in result ? 409 : 202);
  } },

  { method: "GET", path: "/admin", public: true, handle: async () => new Response(null, { status: 308, headers: { ...API_HEADERS, Location: "/admin/" } }) },
  { method: "GET", path: "/admin/", public: true,
    handle: async ({ env, request }) => {
      const authed = verifyAdminSessionPageHint(request, env.ADMIN_TOKEN);
      const etag = `W/"${ADMIN_HTML_ETAG}-${authed ? "a" : "u"}"`;
      const baseHeaders = {
        "Cache-Control": "private, no-cache",
        "Vary": "Cookie",
        "ETag": etag,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": CSP,
        "Link": [...ADMIN_PRELOAD_PATHS.map(p => `<${p}>; rel=modulepreload; as=script`), `<${JOULE_PNG_PATH}>; rel=preload; as=image`].join(", "),
      };
      if (etagMatches(request.headers.get("If-None-Match"), etag)) {
        return new Response(null, { status: 304, headers: baseHeaders });
      }
      const html = authed
        ? ADMIN_PAGE_HTML.replace('<body class="dark">', '<body class="dark" data-session-hint="1">').replace('<div id="app" hidden>', '<div id="app">')
        : ADMIN_PAGE_HTML.replace('<div id="login" class="login" hidden>', '<div id="login" class="login">');
      return new Response(html, { headers: { ...baseHeaders, "Content-Type": "text/html; charset=utf-8" } });
    } },
  { method: "GET", path: "/admin/app.js", public: true,
    handle: async ({ request }) => {
      const etag = `W/"${ADMIN_HTML_ETAG}-js"`;
      const headers = {
        "Cache-Control": "public, max-age=60",
        "ETag": etag,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": CSP,
        "Content-Type": "text/javascript; charset=utf-8",
      };
      if (etagMatches(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });
      return new Response(ADMIN_APP_JS, { headers });
    } },
  { method: "GET", path: /^\/admin\/(?:app\.[A-Za-z0-9_-]+\.js|chunks\/[A-Za-z0-9_.-]+\.js)$/, public: true,
    handle: async ({ url }) => {
      const asset = ADMIN_ASSETS[url.pathname];
      if (!asset) return plain("not found", 404);
      return new Response(asset, {
        headers: {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": CSP,
          "Content-Type": "text/javascript; charset=utf-8",
        },
      });
    } },
  { method: "GET", path: "/admin/session", public: true, handle: async ({ env, request, url }) => {
    if (!env.ADMIN_TOKEN) return plain("unauthorized", 401);
    if (request.headers.get("Authorization") !== null) {
      return await authenticated(request, env.ADMIN_TOKEN) ? json({ ok: true, session: "bearer" }) : plain("unauthorized", 401);
    }
    const verified = verifyAdminSessionCookie(request, env.ADMIN_TOKEN);
    if (!verified) return plain("unauthorized", 401);
    if (verified.shouldRenew) {
      const renewed = issueAdminSession(env.ADMIN_TOKEN);
      return Response.json({ ok: true, session: renewed.sessionId }, {
        status: 200,
        headers: { ...API_HEADERS, "Set-Cookie": formatAdminSessionCookie(url, renewed.ticket, renewed.maxAge) },
      });
    }
    return json({ ok: true, session: verified.sessionId });
  } },
  { method: "POST", path: "/admin/session", public: true, handle: async ({ env, request, url }) => {
    if (!env.ADMIN_TOKEN) return plain("unauthorized", 401);
    if (!sameOriginAdminRequest(request, url)) return plain("forbidden", 403);
    const { token } = await body(request, Type.Object({ token: Type.String({ minLength: 1, maxLength: 512 }) }, strict), 4096);
    if (!secretsEqual(token, env.ADMIN_TOKEN)) {
      return new Response("unauthorized", {
        status: 401,
        headers: { ...API_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Set-Cookie": formatAdminSessionCookie(url, null) },
      });
    }
    const issued = issueAdminSession(env.ADMIN_TOKEN);
    return Response.json({ ok: true, session: issued.sessionId }, {
      status: 200,
      headers: { ...API_HEADERS, "Set-Cookie": formatAdminSessionCookie(url, issued.ticket, issued.maxAge) },
    });
  } },
  { method: "DELETE", path: "/admin/session", public: true, handle: async ({ request, url }) => {
    if (!sameOriginAdminRequest(request, url)) return plain("forbidden", 403);
    return Response.json({ ok: true }, {
      status: 200,
      headers: { ...API_HEADERS, "Set-Cookie": formatAdminSessionCookie(url, null) },
    });
  } },

  { method: "POST", path: "/admin/diagnostics/model-egress", handle: async ({ env }) => json(await env.THREAD.getByName("owner").modelEgressDiagnostics()) },
  { method: "GET", path: "/admin/logs", handle: async ({ env, url }) => json(await env.REQUESTS.getByName("main").queryLogs(diagQuery(url))) },
  { method: "GET", path: "/admin/agent-traces", handle: async ({env,url}) => {
    const q=requestFilters(url), search=url.searchParams.get("q") || undefined, outcome=url.searchParams.get("outcome") || undefined;
    if ((search?.length ?? 0)>150 || outcome && !["done","running","error"].includes(outcome)) throw new HttpError(400,"invalid_query");
    let cursor; try { cursor=readAdminCursor(url); } catch { throw new HttpError(400,"invalid_cursor"); }
    const actor=url.searchParams.get("actor") || undefined;
    if (actor && (!q.thread || !/^(?:thread|[a-f0-9-]{36})$/.test(actor))) throw new HttpError(400,"invalid_query");
    return json(await env.REQUESTS.getByName("main").agentTraces({...q,search,outcome,cursor,actor}));
  } },
  { method: "GET", path: /^\/admin\/agent-traces\/(?<mode>detail|analysis)$/, handle: async ({env,url}) => {
    const thread=threadParam(url), root=url.searchParams.get("root")??"";
    if (!/^(turn|request):[a-zA-Z0-9:_-]{1,180}$/.test(root)) throw new HttpError(400,"invalid_query");
    let cursor; try { cursor=readAdminCursor(url); } catch { throw new HttpError(400,"invalid_cursor"); }
    const store=env.REQUESTS.getByName("main");
    if (url.pathname.endsWith("/analysis")) return json(await store.agentTraceAnalysis(thread,root));
    const outcome = url.searchParams.get("outcome");
    if (outcome && outcome !== "error") throw new HttpError(400,"invalid_query");
    return json(await store.agentTraceDetail(thread,root,cursor,outcome === "error"));
  } },
  { method: "GET", path: "/admin/agent-traces/runtime", handle: async ({env,url}) => {
    const thread=threadParam(url), actor=url.searchParams.get("actor")??"", input=url.searchParams.get("input")??"", before=url.searchParams.get("before");
    if (!/^(thread|[a-f0-9-]{36})$/.test(actor) || !input || input.length>512 || before!==null && !/^\d{1,15}$/.test(before)) throw new HttpError(400,"invalid_query");
    const request=url.searchParams.get("request")||undefined;
    if(request && !/^[a-f0-9-]{36}$/.test(request)) throw new HttpError(400,"invalid_query");
    return json(await env.REQUESTS.getByName("pi-trace:"+thread).piSpans(actor,input,before===null?Number.MAX_SAFE_INTEGER:Number(before),request));
  } },
  { method: "GET", path: "/admin/context-timeline", handle: async ({ env, url }) => {
    const thread = threadParam(url), actor = url.searchParams.get("actor") ?? "thread";
    if (actor !== "thread" && !/^[0-9a-f-]{36}$/.test(actor)) throw new HttpError(400, "invalid_actor");
    let cursor; try { cursor = readAdminCursor(url); } catch { throw new HttpError(400, "invalid_cursor"); }
    return json(await env.REQUESTS.getByName("main").contextTimeline(thread, actor, cursor));
  } },
  { method: "GET", path: /^\/admin\/requests\/(?<id>[0-9a-f-]{36})\/context$/, handle: async ({ env, params }) => {
    const inspection = await env.REQUESTS.getByName("main").contextInspection(params.id!);
    if (!inspection) throw new HttpError(404, "not_found");
    return json(inspection);
  } },
  { method: "GET", path: /^\/admin\/requests\/(?<id>[0-9a-f-]{36})\/codemode$/, handle: async ({ env, params }) => {
    const catalog = await env.REQUESTS.getByName("main").codemodeTools(params.id!);
    if (!catalog) throw new HttpError(404, "not_found");
    return json(catalog);
  } },
  { method: "GET", path: /^\/admin\/requests\/(?<id>[0-9a-f-]{36})\/context\/(?<part>system|response|message:\d+|tool:\d+)$/, handle: async ({ env, params }) => {
    const part = await env.REQUESTS.getByName("main").contextPart(params.id!, params.part!);
    if (!part) throw new HttpError(404, "not_found");
    return json(part);
  } },
  { method: "GET", path: "/admin/agent-topology", handle: async ({ env }) => json(await env.REQUESTS.getByName("main").agentTopology()) },
  { method: "POST", path: "/admin/live/ticket", handle: async ({ env }) => json(await env.REQUESTS.getByName("main").issueLiveTicket()) },
  { method: "GET", path: "/admin/live", public: true, handle: async ({ env, request, url }) => {
    if (!env.ADMIN_TOKEN) return plain("unauthorized", 401);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return plain("upgrade required", 426);
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return plain("forbidden", 403);
    const ticket = url.searchParams.get("ticket") ?? "";
    if (!/^[a-f0-9]{64}$/.test(ticket)) return plain("unauthorized", 401);
    return env.REQUESTS.getByName("main").fetch(new Request("https://live/connect?ticket=" + ticket, { headers: request.headers }));
  } },
  { method: "GET", path: "/admin/usage", handle: async ({ env, url }) => json(await env.REQUESTS.getByName("main").usage(requestFilters(url))) },
  { method: "GET", path: /^\/admin\/requests\/(?<id>[0-9a-f-]{36})$/, handle: async ({ env, params, url }) => {
    const detail = await env.REQUESTS.getByName("main").requestSnapshot(params.id!, url.searchParams.get("summary") === "1");
    if (!detail) throw new HttpError(404, "not_found");
    return json(detail);
  } },
  { method: "GET", path: new RegExp("^/admin/threads/(?<key>" + THREAD_KEY + ")/chat$"), handle: async ({ env, params, url }) => {
    const after = url.searchParams.get("after"), pending = url.searchParams.getAll("pending"), revision=url.searchParams.get("revision");
    if(revision!==null && (!/^\d{1,16}$/.test(revision)||!Number.isSafeInteger(Number(revision))))throw new HttpError(400,"invalid_query");
    if (after !== null && (!/^\d{1,16}(?:\.\d+)?$/.test(after) || !Number.isFinite(Number(after))) || pending.length > 100 || pending.some(id => !/^(?:qq:\d+|internal:[a-f0-9]{64}|web:[A-Za-z0-9-]+)$/.test(id))) throw new HttpError(400, "invalid_query");
    return json(await (await knownView(env, params.key!)).chatView(params.key!, after === null ? undefined : { after: Number(after), pending, ...(revision!==null?{revision:Number(revision)}:{}) }));
  } },
  { method: "GET", path: new RegExp("^/admin/threads/(?<key>" + THREAD_KEY + ")/progress$"), handle: async ({ env, params, url }) => {
    const turns = url.searchParams.getAll("turn");
    if (turns.length > 100 || turns.some(turn => !/^turn:[A-Za-z0-9:_-]{1,180}$/.test(turn))) throw new HttpError(400, "invalid_query");
    return json(await env.REQUESTS.getByName("main").turnProgress(params.key!, [...new Set(turns)]));
  } },
  { method: "GET", path: /^\/admin\/tools\/(?<id>[0-9a-f-]{36})$/, handle: async ({ env, params }) => {
    const detail = await env.REQUESTS.getByName("main").toolDetail(params.id!);
    if (!detail) throw new HttpError(404, "not_found");
    return json(detail);
  } },
  { method: "POST", path: new RegExp("^/admin/threads/(?<key>" + THREAD_KEY + ")/chat$"), handle: async ({ env, request, params }) => {
    const schema = Type.Object({ requestId: Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" }), text: Type.String({ minLength: 1, maxLength: 16000 }) }, strict);
    const value = await readAdminBody(request, schema, { maxBytes: 68000, tooLargeCode: "too_large" });
    if (!value.text.trim()) throw new HttpError(400, "invalid_request");
    const result = await (await knownThread(env, params.key!)).submitWeb(params.key!, value.requestId, value.text.trim());
    if ("error" in result) throw new HttpError(409, result.error!);
    return json(result, 202);
  } },

  { method: "GET", path: "/admin/overview", handle: async ({ env }) => {
    const bridge = env.BRIDGE.getByName("napcat"), owner = threadView(env, "owner"), registry = env.REGISTRY.getByName("main");
    const unavailable = () => ({ error: "unavailable" as const });
    const bridgeFallback = { connected: false, selfId: null as string | null, ignored: 0, threads: [] as string[], sendRules: [] as { scope: string; until: number }[] };
    // 定时、事件与基础状态只给总览卡片使用，任一个 DO 超时或出错都不能拖垮整页。
    const [status, list, model, accounts, counts, schedule, events, workspaceScopes] = await Promise.all([
      overviewCall(bridge.status(), bridgeFallback),
      overviewCall(bridge.threadList(), [] as { key: string; seenAt: number; name?: string }[]),
      overviewCall(registry.modelStatus().catch(() => ({ unavailable: "status_unavailable" })), { unavailable: "status_unavailable" }),
      overviewCall(registry.status().catch(() => []), []),
      overviewCall(owner.mcpToolCounts(), null),
      overviewCall(env.SCHEDULE.getByName("main").status(), unavailable()),
      overviewCall(env.EVENTS.getByName("main").health(), unavailable()),
      overviewCall(registry.privateWorkspaceScopes(), [] as string[]),
    ]);
    const privateWorkspaces = new Set(workspaceScopes);
    const { threads: _keys, sendRules, ...connection } = status;
    // owner 线程总是列出，Bridge 还没见过 owner 私聊时也能从面板查看它的事件与记忆。
    const keys = list.some(thread => thread.key === "owner") ? list : [{ key: "owner", seenAt: 0, name: undefined }, ...list];
    // 单个 Thread 失败或超时只标记该行，不能拖垮整页。
    const threads = await Promise.all(keys.map(async ({ key, name, seenAt }) => {
      const stats = await overviewCall(
        threadView(env, key).stats().catch(error => ({ error: error instanceof Error && error.message.includes("view_pending") ? "view_pending" : "unavailable" })),
        { error: "unavailable" },
      );
      // 读取已获工作区权限的会话状态不会启动容器。
      const sandbox = key === "owner" || key.startsWith("group:") || privateWorkspaces.has(key)
        ? await overviewCall(env.SANDBOX.getByName(key).status(), "unavailable" as const)
        : undefined;
      return { key, ...(name ? { name } : {}), kind: threadKind(key), seenAt, stats, ...(sandbox ? { sandbox } : {}) };
    }));
    return json({ commit: env.JOULE_COMMIT, bridge: connection, model, sendRules, threads, schedule, events,
      mcp: accounts.map(account => ({ ...account, tools: counts === null ? null : counts[account.server] ?? 0 })),
      configured: Object.fromEntries(SECRET_NAMES.map(name => [name, !!env[name]])) });
  } },

  { method: "GET", path: "/admin/schedules", handle: async ({ env }) => json(await env.SCHEDULE.getByName("main").list()) },
  { method: "POST", path: "/admin/schedules", handle: async ({ env, request }) => {
    const value = await readAdminBody(request, ScheduleCreateSchema, { maxBytes: 32768, tooLargeCode: "too_large" });
    try { return json(await env.SCHEDULE.getByName("main").create(value, "admin"), 201); }
    catch (error) { throw new HttpError(400, error instanceof Error ? error.message.slice(0, 200) : "invalid_schedule"); }
  } },
  { method: "PUT", path: /^\/admin\/schedules\/(?<id>[0-9a-f-]{36})$/, handle: async ({ env, request, params }) => {
    const schedules = env.SCHEDULE.getByName("main"), id = params.id!;
    const value = await readAdminBody(request, ScheduleUpdateSchema, { maxBytes: 32768, tooLargeCode: "too_large" });
    const existing = (await schedules.list()).find(schedule => schedule.id === id);
    if (!existing) throw new HttpError(404, "not_found");
    if (existing.status === "completed") throw new HttpError(400, "已结束的定时任务不可编辑，请复用新建");
    try { return json(await schedules.update(id, value, "admin")); }
    catch (error) { throw new HttpError(400, error instanceof Error ? error.message.slice(0, 200) : "invalid_schedule"); }
  } },
  { method: "POST", path: /^\/admin\/schedules\/(?<id>[0-9a-f-]{36})\/(?<action>pause|resume|delete|run-now)$/, handle: async ({ env, params }) => {
    const schedules = env.SCHEDULE.getByName("main"), id = params.id!, action = params.action!;
    if (!(await schedules.list()).some(schedule => schedule.id === id)) throw new HttpError(404, "not_found");
    try {
      if (action === "delete") { await schedules.remove(id, "admin"); return json({ deleted: id }); }
      if (action === "run-now") return json(await schedules.runNow(id, "admin"));
      return json(await schedules.setStatus(id, action === "pause" ? "paused" : "active", undefined, "admin"));
    } catch (error) {
      // ScheduleDO 的错误是自己的固定分类文本（如 overlap、paused），不含用户正文。
      throw new HttpError(400, error instanceof Error ? error.message.slice(0, 200) : "failed");
    }
  } },

  { method: "POST", path: "/admin/github/capabilities/refresh", handle: async ({env}) => json(await env.EVENTS.getByName("main").refreshGitHubCapabilities(true)) },
  { method: "GET", path: "/admin/github/capabilities", handle: async ({env}) => json(await env.EVENTS.getByName("main").refreshGitHubCapabilities()) },
  { method: "GET", path: "/admin/github/connections", handle: async ({env}) => json(await env.EVENTS.getByName("main").githubConnectionsView()) },
  { method: "POST", path: "/admin/github/connect/start", handle: async ({env,ctx,request}) => {
    const v=await body(request,Type.Object({browser:Type.String({pattern:"^[a-f0-9]{64}$"})},strict));
    return githubConnectResponse(env,ctx,"start",requestId => env.EVENTS.getByName("main").startGitHubConnect(env.ADMIN_TOKEN ?? "",v.browser,requestId));
  }},
  { method: "POST", path: "/admin/github/connect/complete", handle: async ({env,ctx,request}) => {
    const v=await body(request,Type.Object({browser:Type.String({pattern:"^[a-f0-9]{64}$"}),state:Type.String({maxLength:100}),code:Type.String({maxLength:512})},strict));
    return githubConnectResponse(env,ctx,"complete",requestId => env.EVENTS.getByName("main").completeGitHubConnect(v.state,v.code,env.ADMIN_TOKEN ?? "",v.browser,requestId));
  }},
  { method: "POST", path: "/admin/github/connect/sync", handle: async ({env,request}) => {
    const v=await body(request,Type.Object({userId:Type.Optional(Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER}))},strict));
    return json(await env.EVENTS.getByName("main").syncGitHubConnect(v.userId));
  }},
  { method: "POST", path: "/admin/github/connect/disconnect", handle: async ({env,request}) => {
    const v=await body(request,Type.Object({kind:Type.Union([Type.Literal("user"),Type.Literal("installation")]),id:Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER})},strict));
    return json(await env.EVENTS.getByName("main").disconnectGitHubConnect(v.kind,v.id));
  }},

  { method: "GET", path: /^\/admin\/github\/receipts\/(?<id>[A-Za-z0-9-]{1,80})$/, handle: async ({ env, params }) => {
    const receipt = await env.EVENTS.getByName("main").githubReceipt(params.id!);
    if (!receipt) throw new HttpError(404, "not_found");
    return json(receipt);
  } },
  { method: "PUT", path: "/admin/github/config", handle: async ({ env, request }) => {
    let value: unknown;
    try { value = JSON.parse(new TextDecoder().decode(await readBounded(request, MAX_CONFIG_BYTES + 1024))); }
    catch (error) { throw new HttpError(error instanceof WebhookError ? error.status : 400, "invalid_request"); }
    if (!value || typeof value !== "object" || !("value" in value) || !("expectedRevision" in value)
      || typeof value.expectedRevision !== "string" || !/^[0-9]{1,16}$/.test(value.expectedRevision)) throw new HttpError(400, "invalid_request");
    const result = await env.EVENTS.getByName("main").putGitHubConfig(value.value, value.expectedRevision);
    if (!result.ok) throw new HttpError(result.error === "conflict" ? 409 : 400, result.error, "current" in result ? { current: result.current } : {});
    return json(result.current);
  } },

  // 外部事件来源；/admin/events 已是线程审计事件，这里另起前缀。
  { method: "GET", path: "/admin/event-sources", handle: async ({ env }) => json(await env.EVENTS.getByName("main").adminStatus()) },
  { method: "POST", path: new RegExp(`^/admin/event-sources/(?<source>${SOURCE})/(?<action>pause|resume)$`), handle: async ({ env, params }) => {
    if (!await env.EVENTS.getByName("main").setPaused(params.source!, params.action === "pause")) throw new HttpError(404, "not_found");
    return json({ ok: true });
  } },
  { method: "PUT", path: new RegExp(`^/admin/event-sources/(?<source>${SOURCE})/settings$`), handle: async ({ env, request, params }) => {
    let value: unknown;
    try { value = await request.json(); } catch { throw new HttpError(400, "invalid_json"); }
    const result = await env.EVENTS.getByName("main").putSettings(params.source!, value);
    if (result === "unknown_source") throw new HttpError(404, "not_found");
    if (result === "invalid") throw new HttpError(400, "invalid_settings");
    return json({ ok: true });
  } },

  { method: "GET", path: "/admin/settings", handle: async ({ env }) => json(await env.REGISTRY.getByName("main").settings()) },
  { method: "PUT", path: "/admin/settings", handle: async ({ env, ctx, request }) => {
    const { value, expectedRevision } = await body(request, Type.Object({ value: SettingsSchema, expectedRevision: Type.String({ pattern: "^[0-9a-f]{16}$" }) }, strict));
    const current = await putSettings(env, value, expectedRevision);
    let applied = false;
    try { applied = await env.BRIDGE.getByName("napcat").reloadSettings() === current.revision; }
    catch (error) { logDiag(env, ctx, { event: "settings_reload_failed", error }); }
    return json({ ...current, applied });
  } },

  // 模型选择是设置的一项，共用 revision 做 CAS；Thread 在下一批接纳输入时读新值，Bridge 不用它。
  { method: "GET", path: "/admin/model", handle: async ({ env }) => json(await env.REGISTRY.getByName("main").modelView()) },
  { method: "PUT", path: "/admin/model", handle: async ({ env, request }) => {
    const { model, subagentModel, backgroundModel, expectedRevision } = await body(request, Type.Object({
      model: ModelSelectionSchema,
      subagentModel: Type.Optional(Type.Union([ModelSelectionSchema, Type.Null()])),
      backgroundModel: Type.Optional(Type.Union([ModelSelectionSchema, Type.Null()])),
      expectedRevision: Type.String({ pattern: "^[0-9a-f]{16}$" }),
    }, strict));
    const registry = env.REGISTRY.getByName("main");
    const { subagentModel: currentSub, backgroundModel: currentBg, ...rest } = (await registry.settings()).value;
    const nextSub = subagentModel === undefined ? currentSub : subagentModel ?? undefined;
    const nextBg = backgroundModel === undefined ? currentBg : backgroundModel ?? undefined;
    await putSettings(env, {
      ...rest,
      model,
      ...(nextSub ? { subagentModel: nextSub } : {}),
      ...(nextBg ? { backgroundModel: nextBg } : {}),
    }, expectedRevision);
    return json(await registry.modelView());
  } },
  { method: "GET", path: "/admin/model/oauth/codex/helper.mjs", public: true,
    handle: async () => new Response(CHATGPT_HELPER, { headers: { ...API_HEADERS, "Content-Type": "text/javascript; charset=utf-8",
      "Content-Disposition": 'attachment; filename="chatgpt-login.mjs"' } }) },
  { method: "POST", path: "/admin/model/oauth/codex/start", handle: async ({ env, request }) => {
    const { accountId } = await body(request, Type.Object({ accountId: Type.Optional(Type.String({ format: "uuid" })) }, strict));
    return modelLogin(() => env.REGISTRY.getByName("main").codexLoginStart(accountId));
  } },
  { method: "POST", path: "/admin/model/oauth/codex/bridge/begin", public: true, handle: async ({ env, request }) => {
    const ticket = pairingTicket(request);
    const { port } = await body(request, Type.Object({ port: Type.Integer({ minimum: 1, maximum: 65535 }) }, strict), PAIRING_BODY_MAX_BYTES);
    return modelLogin(() => env.REGISTRY.getByName("main").codexLoginBegin(ticket, port));
  } },
  { method: "POST", path: "/admin/model/oauth/codex/bridge/complete", public: true, handle: async ({ env, request }) => {
    const ticket = pairingTicket(request);
    const { callbackUrl, tokens } = await body(request, Type.Object({ callbackUrl: Type.String({ minLength: 1, maxLength: 16384 }), tokens: TokenResponseSchema }, strict), PAIRING_BODY_MAX_BYTES);
    return modelLogin(async () => await env.REGISTRY.getByName("main").codexLoginComplete(ticket, callbackUrl, tokens));
  } },
  { method: "POST", path: "/admin/model/oauth/codex/select", handle: async ({ env, request }) => {
    const { accountId } = await body(request, Type.Object({ accountId: Type.String({ format: "uuid" }) }, strict));
    return modelLogin(async () => { const registry = env.REGISTRY.getByName("main"); await registry.codexSelect(accountId); return registry.modelView(); });
  } },
  { method: "POST", path: "/admin/model/oauth/codex/catalog", handle: ({ env }) => modelLogin(async () => {
    const registry = env.REGISTRY.getByName("main"); await registry.codexRefreshCatalog(); return registry.modelView();
  }) },
  { method: "POST", path: "/admin/model/oauth/codex/logout",
    handle: ({ env }) => modelLogin(() => env.REGISTRY.getByName("main").codexLogout()) },

  { method: "GET", path: "/admin/events", handle: async ({ env, url }) => {
    const { thread, query } = eventQuery(url);
    return json(await threadView(env, thread).events(query));
  } },
  { method: "POST", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/stop$`),
    handle: async ({ env, params }) => json(await env.THREAD.getByName(params.key).stop()) },
  { method: "GET", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/subagents$`),
    handle: async ({ env, params }) => json(await threadView(env, params.key).subagentList()) },
  { method: "POST", path: new RegExp(`^/admin/subagents/(?<id>${SUBAGENT_ID})/cancel$`), handle: async ({ env, url, params }) => {
    const status = await env.THREAD.getByName(threadParam(url)).cancelSubagent(params.id);
    if (!status) throw new HttpError(404, "not_found");
    return json({ id: params.id, status });
  } },
  { method: "GET", path: new RegExp(`^/admin/subagents/(?<id>${SUBAGENT_ID})/history$`), handle: async ({ env, url, params }) => {
    try {
      const result = await threadView(env, threadParam(url)).subagentHistory(params.id, url.searchParams.get("cursor") ?? undefined);
      if (!result) throw new HttpError(404, "not_found");
      return json(result);
    } catch (error) { if (error instanceof Error && error.message.includes("invalid_cursor")) throw new HttpError(400, "invalid_cursor"); throw error; }
  } },
  { method: "POST", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/sandbox/reset$`), handle: async ({ env, ctx, params }) => {
    try { return json(await env.SANDBOX.getByName(params.key!).resetRuntime()); }
    catch (error) {
      const info = classifyError(error);
      logDiag(env, ctx, { event: "sandbox_reset_failed", thread: params.key!, error });
      throw new HttpError(503, "sandbox_unavailable", info.code && info.code !== "sandbox_unavailable" ? { reason: info.code } : undefined);
    }
  } },

  { method: "GET", path: "/admin/memory", handle: async ({ env, url }) => {
    const ns = memoryNs(url), q = url.searchParams.get("q") ?? "";
    if (q.length > 200) throw new HttpError(400, "invalid_query");
    return json(await threadView(env, ns).memoryView(ns, q));
  } },
  { method: "PUT", path: "/admin/memory/profile", handle: async ({ env, request }) => {
    const { ns, text, expected } = await body(request, Type.Object({ ns: Type.String({ pattern: MEMORY_NS.source }),
      text: Type.String({ maxLength: 8192 }), expected: Type.String({ maxLength: 64 }) }, strict));
    const result = await env.THREAD.getByName(ns).writeProfile(ns, text, expected);
    if (result.status === "invalid") throw new HttpError(400, "invalid_profile", { reason: result.reason });
    if (result.status === "conflict") throw new HttpError(409, "conflict", { current: result.current });
    return json({ profile: result.current });
  } },

  // 技能目录：Registry 是唯一来源，Thread 按 digest 缓存目录；名字不合法也要匹配到路由，才能回 400 而不是 404。
  { method: "GET", path: "/admin/skills", handle: async ({ env }) => json({ skills: await env.REGISTRY.getByName("main").skillsList() }) },
  { method: "GET", path: new RegExp(`^/admin/skills/(?<name>${SKILL})$`), handle: async ({ env, params }) => {
    const skill = await env.REGISTRY.getByName("main").skillGet(params.name!);
    if (!skill) throw new HttpError(404, "not_found");
    return json(skill);
  } },
  { method: "PUT", path: new RegExp(`^/admin/skills/(?<name>${SKILL})$`), handle: async ({ env, request, params }) => {
    const { markdown, files } = await body(request, Type.Object({ markdown: Type.String(), files: Type.Optional(Type.Record(Type.String(), Type.String())) }, strict));
    let skill;
    try { skill = parseSkill(params.name!, markdown, files); }
    catch (error) { throw error instanceof SkillError ? new HttpError(400, error.code) : error; }
    return json(await env.REGISTRY.getByName("main").skillPut(skill));
  } },
  { method: "DELETE", path: new RegExp(`^/admin/skills/(?<name>${SKILL})$`), handle: async ({ env, params }) => {
    if (!await env.REGISTRY.getByName("main").skillDelete(params.name!)) throw new HttpError(404, "not_found");
    return json({ deleted: params.name });
  } },
  { method: "POST", path: new RegExp(`^/admin/skills/(?<name>${SKILL})/(?<action>enable|disable)$`), handle: async ({ env, params }) => {
    if (!await env.REGISTRY.getByName("main").skillSetEnabled(params.name!, params.action === "enable")) throw new HttpError(404, "not_found");
    return json({ name: params.name, enabled: params.action === "enable" });
  } },

  { method: "POST", path: new RegExp(`^/admin/mcp/(?<server>${SERVER})/login-link$`),
    handle: ({ env, params }) => oauth(() => env.REGISTRY.getByName("main").loginLink(params.server)) },
  { method: "POST", path: new RegExp(`^/admin/mcp/(?<server>${SERVER})/logout$`),
    handle: ({ env, params }) => oauth(async () => { await env.REGISTRY.getByName("main").logout(params.server); return { ok: true }; }) },
  { method: "POST", path: new RegExp(`^/admin/mcp/(?<server>${SERVER})/refresh$`), handle: async ({ env, ctx, params }) => {
    try { return json({ results: await env.THREAD.getByName("owner").refreshMcp() }); }
    catch (error) {
      const info = classifyError(error);
      logDiag(env, ctx, { event: "mcp_refresh_failed", thread: "owner", error, detail: { server: params.server! } });
      throw new HttpError(503, "unavailable", info.code ? { reason: info.code } : undefined);
    }
  } },

  { method: "POST", path: "/admin/send-rules/release", handle: async ({ env, request }) => {
    const { scope } = await body(request, Type.Object({ scope: Type.String({ pattern: `^(global|group:${QQ_ID}|private:${QQ_ID})$` }) }, strict));
    return json(await env.BRIDGE.getByName("napcat").releaseSendRule(scope));
  } },
];

function match(path: string | RegExp, actual: string): Record<string, string> | undefined {
  if (typeof path === "string") return path === actual ? {} : undefined;
  const found = path.exec(actual);
  return found ? { ...found.groups } : undefined;
}

export async function handleAdmin(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return plain("not found", 404); }
  for (const route of ADMIN_ROUTES) {
    const params = route.method === request.method ? match(route.path, path) : undefined;
    if (!params) continue;
    if (!route.public && !await authenticatedAdmin(request, env.ADMIN_TOKEN)) return plain("unauthorized", 401);
    try { return await route.handle({ env, ctx, request, url, params }); }
    catch (error) {
      if (error instanceof Error && error.message.includes("view_pending")) return json({error:"view_pending"}, 503);
      if (error instanceof HttpError) return json({ error: error.code, ...error.extra }, error.status);
      // 原始异常可能带存储或远端内容，只记录路由与安全错误分类。
      logDiag(env, ctx, { event: "admin_failed", error, detail: { method: route.method, path: String(route.path) } });
      return json({ error: "internal" }, 500);
    }
  }
  return plain("not found", 404);
}
