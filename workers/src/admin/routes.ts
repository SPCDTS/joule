import { Type } from "typebox";
import { Check } from "typebox/value";
import { authenticated, authenticatedAdmin, formatAdminSessionCookie, issueAdminSession, sameOriginAdminRequest, secretsEqual, verifyAdminSessionCookie, verifyAdminSessionPageHint } from "../auth";
import type { Env } from "../env";
import type { ConnectResult } from "../github/app";
import { MAX_CONFIG_BYTES, readBounded, WebhookError } from "../github/model";
import { oauthErrorCode } from "../mcp/oauth";
import { FILE_MAX_BYTES, imageMime } from "../media/model";
import { PROVIDER_SECRET_NAMES } from "../models";
import { catalogFailure, modelLoginErrorCode, refreshFailure, TokenResponseSchema } from "../models/providers/codex";
import { LoginCallback } from "../outlook/auth";
import type { EventQuery, RequestFilters } from "../requests/types";
import { sandboxFailure } from "../sandbox/client";
import { layerfsConfigured } from "../sandbox/layerfs-gateway";
import { layerfsMountProbeEnabled } from "../sandbox/startup";
import { sandboxIssueDiagDetail } from "../sandbox/workspace";
import { CreateResourceSchema, defaultSandboxId, ResourceIdSchema, SANDBOX_RESOURCE_LIMIT, WorkspaceStorageSchema } from "../sandbox/resources";
import { CreateSchema as ScheduleCreateSchema, UpdateSchema as ScheduleUpdateSchema } from "../schedule/model";
import { ToolPolicyConfigSchema } from "../auth/tool-policy";
import { effectiveSandboxLifecyclePolicy, ModelSelectionSchema, OpsSettingsSchema, QQ_ID, SettingsSchema, type Settings } from "../settings";
import { classifyError, createDiagRecord, logDiag, type DiagQuery, type DiagSubsystem } from "../shared/diagnostics";
import { adminJson as json, adminPlain as plain, API_HEADERS, etagMatches, HttpError, readAdminBody } from "../shared/http";
import { BodyLimitError, readBoundedBytes } from "../shared/http-body";
import { ADMIN_PAGE_SIZE, nextAdminCursor, readAdminCursor } from "../shared/pagination";
import { parseSkill, SkillError } from "../skills";
import { SUBAGENT_ID } from "../subagent/model";
import { ADMIN_HTML_ETAG, ADMIN_PAGE_HTML, ADMIN_PRELOAD_PATHS, JOULE_PNG_PATH } from "./app.generated";
import { CUA_MAIL_ROUTES } from "./cua-mail-routes";
import { healthReport, withTimeout as overviewCall } from "./health";
import { threadView, workspaceView, type AdminContext, type AdminRoute } from "./read-views";

export type { AdminContext, AdminRoute } from "./read-views";

const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const THREAD_KEY = "owner";
const SERVER = "[A-Za-z][A-Za-z0-9_-]{0,63}", SOURCE = "[A-Za-z][A-Za-z0-9_:-]{0,63}", SKILL = "[^/]{1,128}", strict = { additionalProperties: false } as const;
const SECRET_NAMES = ["ADMIN_TOKEN", "NAPCAT_TOKEN", "QQ_OWNER", "QQ_ALLOW_USERS", "QQ_ALLOW_GROUPS", "OAUTH_STORE_KEY", ...PROVIDER_SECRET_NAMES] as const;
const MIND_DOMAINS = ["self", "owner", "person", "world", "project", "commitment"] as const;
const MIND_VISIBILITIES = ["owner_private", "shared_with_person", "public_self"] as const;

export const CHATGPT_HELPER = String.raw`import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
const TOKEN_URL = "https://auth.openai.com/oauth/token", CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const openBrowser = url => new Promise((resolve, reject) => {
  const c = spawn(process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open", process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url], { detached: true, stdio: "ignore", windowsHide: true });
  c.once("error", () => reject(new Error("无法打开浏览器"))); c.once("spawn", () => { c.unref(); resolve(); });
});
export async function runLogin({ origin, ticket, fetchImpl = fetch, launch = openBrowser, timeoutMs = 600000 }) {
  const t = new URL(origin);
  if ((t.protocol !== "https:" && t.hostname !== "127.0.0.1") || t.username || t.password || t.pathname !== "/" || t.search || t.hash || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new Error("云端地址或配对码无效");
  origin = t.origin;
  const post = async (path, value) => {
    const res = await fetchImpl(origin + path, { method: "POST", redirect: "error", headers: { "Content-Type": "application/json", Authorization: "Bearer " + ticket }, body: JSON.stringify(value), signal: AbortSignal.timeout(30000) });
    if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error("云端授权失败：" + (typeof b.error === "string" && /^[a-z_]+$/.test(b.error) ? b.error : "request_failed")); }
    return res.json();
  };
  let pending, busy = false, finish, fail, timer;
  const completed = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  completed.catch(() => {});
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("Content-Type", "text/plain; charset=utf-8");
    let cb; try { cb = new URL(req.url, pending?.redirectUri); } catch { res.writeHead(404).end(); return; }
    if (!pending || req.method !== "GET" || req.headers.host !== new URL(pending.redirectUri).host || cb.pathname !== "/auth/callback" || cb.searchParams.get("state") !== pending.state || busy) { res.writeHead(400).end("无效回调"); return; }
    busy = true;
    try {
      if (cb.searchParams.has("error")) throw new Error("已取消 ChatGPT 授权");
      const cid = cb.searchParams.get("client_id") || pending.clientId, code = cb.searchParams.get("code");
      if (!code || cid !== CLIENT_ID || (pending.clientId && cid !== pending.clientId)) throw new Error("授权回调不完整，请重新开始");
      const tr = await fetchImpl(TOKEN_URL, { method: "POST", redirect: "error", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: cid, code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri }), signal: AbortSignal.timeout(15000) });
      if (!tr.ok) { await tr.body?.cancel(); throw new Error("令牌交换失败，请重新授权"); }
      const r = await post("/admin/model/oauth/codex/bridge/complete", { callbackUrl: cb.href, tokens: await tr.json() });
      res.end(r.status === "catalog_pending" ? "ChatGPT 授权已保存，但云端模型目录暂不可用。无需重新登录；回到管理页刷新状态，选择该 Codex 账号并点击「使用所选账号」重试。" : "ChatGPT 授权完成。可以关闭此页，回到管理页刷新状态。"); finish(r);
    } catch (e) { res.writeHead(400).end("授权未完成，请回到管理页重新开始。"); fail(e); }
  });
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(1455, "127.0.0.1", resolve); });
    timer = setTimeout(() => fail(new Error("授权已超时，请重新开始")), timeoutMs); pending = await post("/admin/model/oauth/codex/bridge/begin", { port: server.address().port });
    const a = new URL(pending.url);
    if (a.origin !== "https://auth.openai.com" || a.pathname !== "/oauth/authorize" || pending.clientId !== CLIENT_ID || pending.redirectUri !== "http://localhost:1455/auth/callback") throw new Error("云端返回的授权地址无效");
    await launch(pending.url); return await completed;
  } finally { clearTimeout(timer); server.closeAllConnections(); await new Promise(r => server.close(r)); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ticket = (await rl.question("粘贴管理页的配对码：")).trim(); rl.close(); console.log("正在打开 ChatGPT 授权页面，完成后本助手会自动退出。");
    const r = await runLogin({ origin: process.argv[2], ticket });
    console.log(r.status === "catalog_pending" ? "授权已保存，模型目录暂不可用。请回管理页选择该账号重试，无需重新登录。" : "授权完成。请回到管理页刷新状态。");
  } catch { console.error("授权未完成。请确认配对码在 10 分钟内有效、本机端口 1455 空闲，并在管理页重新开始。"); process.exitCode = 1; } finally { rl.close(); }
}`;

const body = <T extends Parameters<typeof readAdminBody>[1]>(req: Request, schema: T, maxBytes?: number) =>
  readAdminBody(req, schema, maxBytes === undefined ? undefined : { maxBytes });
const threadParam = (url: URL) => {
  const t = url.searchParams.get("thread") ?? "";
  if (!new RegExp(`^(${THREAD_KEY})$`).test(t)) throw new HttpError(400, "invalid_thread");
  return t;
};
const cursorParam = (url: URL) => { try { return readAdminCursor(url); } catch { throw new HttpError(400, "invalid_cursor"); } };
const oauth = async <T>(work: () => Promise<T>) => { try { return json(await work()); } catch (e) { throw new HttpError(400, oauthErrorCode(e)); } };
const outlookLogin = async (work: () => Promise<unknown>) => {
  try { return json(await work()); }
  catch (e) { throw new HttpError(400, e instanceof Error && /^outlook_[a-z_]+$/.test(e.message) ? e.message : "outlook_exchange"); }
};
const modelLogin = async <T>(work: () => Promise<T>) => {
  try { return json(await work()); }
  catch (e) { throw new HttpError(400, modelLoginErrorCode(e), { diagnostic: catalogFailure(e) ?? refreshFailure(e) }); }
};
async function putSettings(env: Env, value: Settings, expectedRevision: string) {
  const res = await env.REGISTRY.getByName("main").putSettings(value, expectedRevision);
  if (!res.ok && res.error === "conflict") throw new HttpError(409, "conflict", { current: res.current });
  if (!res.ok) throw new HttpError(400, "invalid_model", { reason: res.reason });
  return res.current;
}
function pairingTicket(request: Request): string {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "");
  if (!m) throw new HttpError(401, "invalid_state");
  return m[1]!;
}
async function githubConnectResponse<T>(env: Env, ctx: ExecutionContext | undefined, operation: "start" | "complete", work: (id: string) => Promise<ConnectResult<T>>): Promise<Response> {
  const requestId = crypto.randomUUID();
  let response: Response;
  try {
    const res = await work(requestId);
    response = res.ok ? json(res.value) : json({ error: res.code, requestId: res.requestId }, res.status);
  } catch {
    console.error({ event: "github_connect_failed", requestId, operation, stage: "rpc", code: "internal", status: 500 });
    const { record, dropped } = createDiagRecord({ event: "github_connect_failed", subsystem: "events", requestId, stage: "rpc", code: "internal", status: 500, detail: { operation } });
    if (!dropped && env?.REQUESTS) ctx?.waitUntil(env.REQUESTS.getByName("main").recordDiag(record).catch(() => {}));
    response = json({ error: "internal", requestId }, 500);
  }
  response.headers.set("X-Request-ID", requestId);
  return response;
}
const intParam = (p: URLSearchParams, k: string) => {
  const raw = p.get(k);
  if (raw === null) return undefined;
  if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new HttpError(400, "invalid_query");
  return Number(raw);
};
function requestFilters(url: URL): RequestFilters {
  const p = url.searchParams, now = Date.now(), since = intParam(p, "since") ?? now - 86400_000, until = intParam(p, "until") ?? now;
  const thread = p.get("thread") || undefined, actor = p.get("actor") || undefined, model = p.get("model") || undefined, status = p.get("status") || undefined, purpose = p.get("purpose") || undefined, turnId = p.get("turn") || undefined;
  if (until < since || until - since > 31 * 86400_000 || (thread && !new RegExp(`^(${THREAD_KEY})$`).test(thread))
    || (actor && actor !== "thread" && !new RegExp(`^(${SUBAGENT_ID})$`).test(actor)) || (model && model.length > 200)
    || (status && !["running", "done", "error", "aborted", "interrupted"].includes(status)) || (purpose && !["conversation", "background", "subagent", "compaction"].includes(purpose))
    || (turnId && (!thread || !/^turn:[A-Za-z0-9:_-]{1,180}$/.test(turnId)))) throw new HttpError(400, "invalid_query");
  return { since, until, thread, actor, model, status: status as RequestFilters["status"], purpose, turnId };
}
function diagQuery(url: URL): DiagQuery {
  const p = url.searchParams, level = p.get("level") || undefined, subsystem = p.get("subsystem") || undefined, event = p.get("event") || undefined,
    code = p.get("code") || undefined, fingerprint = p.get("fingerprint") || undefined, thread = p.get("thread") || undefined, turnId = p.get("turn") || undefined;
  const limit = intParam(p, "limit") ?? ADMIN_PAGE_SIZE, since = intParam(p, "since"), until = intParam(p, "until"), before = intParam(p, "before");
  if (limit < 1 || limit > 200 || (level && level !== "warn" && level !== "error") || (subsystem && !/^[a-z]{1,24}$/.test(subsystem))
    || (event && !/^[A-Za-z0-9_.:-]{1,80}$/.test(event)) || (code && !/^[A-Za-z0-9_.:-]{1,80}$/.test(code)) || (fingerprint && !/^[0-9a-f]{8}$/.test(fingerprint))
    || (thread && !new RegExp(`^(${THREAD_KEY})$`).test(thread)) || (turnId && !/^turn:[A-Za-z0-9:_-]{1,180}$/.test(turnId))) throw new HttpError(400, "invalid_query");
  return { since, until, level: level as DiagQuery["level"], ...(subsystem ? { subsystem: subsystem as DiagSubsystem } : {}), event, code, fingerprint, thread, turnId, before, limit };
}
function eventQuery(url: URL): { thread: string; query: EventQuery } {
  const get = (n: string) => url.searchParams.get(n) ?? undefined;
  const thread = get("thread") ?? "owner", kind = get("kind"), result = get("result"), before = get("before"), limit = get("limit") ?? String(ADMIN_PAGE_SIZE);
  if (!new RegExp(`^(${THREAD_KEY})$`).test(thread) || [kind, result].some(v => v !== undefined && !/^[a-z_]{1,32}$/.test(v))
    || (before !== undefined && !/^\d{1,15}$/.test(before)) || !/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 200) throw new HttpError(400, "invalid_query");
  return { thread, query: { kind, result, before: before === undefined ? undefined : Number(before), limit: Number(limit) } };
}
async function knownThread(env: Env, key: string) {
  if (key !== "owner") throw new HttpError(404, "not_found");
  return env.THREAD.getByName("owner");
}
const mindGuarded = (handle: AdminRoute["handle"]): AdminRoute["handle"] => async ctx => {
  try { return await handle(ctx); } catch (e) {
    if (e instanceof HttpError) return json({ error: e.status === 413 ? "too_large" : e.code }, e.status);
    if (e instanceof Error && (e.message.includes("mind_empty_memory") || e.message.includes("mind_secret_forbidden") || e.message.includes("mind_invalid_validity_window"))) {
      return json({ error: "invalid" }, 400);
    }
    if (e instanceof Error && e.message.includes("mind_memory_conflict")) {
      return json({ error: "mind_memory_conflict" }, 409);
    }
    throw e;
  }
};
const NullableValidMsSchema = Type.Union([Type.Integer({ minimum: 0, maximum: 4_102_444_800_000 }), Type.Null()]);
const MindMemoryCreateSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 2000 }),
  domain: Type.Union(MIND_DOMAINS.map(d => Type.Literal(d))),
  visibility: Type.Union(MIND_VISIBILITIES.map(v => Type.Literal(v))),
  subject: Type.Optional(Type.Union([Type.String({ maxLength: 60 }), Type.Null()])),
  subjectPersonId: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
  validFrom: Type.Optional(NullableValidMsSchema),
  validUntil: Type.Optional(NullableValidMsSchema),
}, strict);
const MindMemoryUpdateSchema = Type.Object({
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
  domain: Type.Optional(Type.Union(MIND_DOMAINS.map(d => Type.Literal(d)))),
  visibility: Type.Optional(Type.Union(MIND_VISIBILITIES.map(v => Type.Literal(v)))),
  subject: Type.Optional(Type.Union([Type.String({ maxLength: 60 }), Type.Null()])),
  subjectPersonId: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
  validFrom: Type.Optional(NullableValidMsSchema),
  validUntil: Type.Optional(NullableValidMsSchema),
}, strict);
const adminWorkspaceErrorCode = (error: unknown): string => {
  const parsed = sandboxFailure(error);
  if (parsed !== "sandbox_error") return parsed;
  return error instanceof Error && /^[a-z_]{1,80}$/.test(error.message) ? error.message : "workspace_error";
};
const wsRoute = (method: AdminRoute["method"], suffix: string, fn: (api: ReturnType<typeof workspaceView>, ctx: AdminContext) => Promise<Response>): AdminRoute => ({
  method, path: new RegExp(`^/admin/threads/(?<thread>${THREAD_KEY})/workspace${suffix}$`),
  handle: async c => {
    try {
      const sandboxId = c.url.searchParams.get("sandboxId") ?? undefined;
      let target = c.params.thread!;
      if (sandboxId !== undefined) {
        if (!Check(ResourceIdSchema, sandboxId)) throw new Error("invalid_request");
        const resource = await c.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(target, sandboxId);
        if (!resource) throw new Error("not_found");
        target = resource.name;
      }
      return await fn(workspaceView(c.env, target), c);
    }
    catch (error) {
      const code = adminWorkspaceErrorCode(error);
      if (code === "not_found" || code === "sandbox_unavailable" || code === "invalid_request" || code === "too_large" || code === "sandbox_in_use" || code === "cannot_delete_default_sandbox" || code === "cannot_reset_borrowed_store" || code === "sandbox_limit" || code === "layerfs_unconfigured") {
        const status = code === "not_found" ? 404 : code === "sandbox_unavailable" ? 503 : code === "too_large" ? 413 : code === "sandbox_in_use" ? 409 : 400;
        return json({ error: code }, status);
      }
      logDiag(c.env, c.ctx, { subsystem: "admin", thread: c.params.thread, event: "workspace_admin_error", code, error, detail: sandboxIssueDiagDetail(error) });
      return json({ error: "workspace_error" }, 500);
    }
  },
});

const ADMIN_ROUTES: AdminRoute[] = [
  { method: "GET", path: "/admin/health", handle: async ({ env }) => json(await healthReport(env)) },
  ...CUA_MAIL_ROUTES,
  { method: "POST", path: "/admin/outlook/start", handle: ({ env }) => outlookLogin(() => env.EVENTS.getByName("main").startOutlook()) },
  { method: "POST", path: "/admin/outlook/complete", handle: async ({ env, request }) => { const { state, code } = await body(request, LoginCallback, 12000); return outlookLogin(() => env.EVENTS.getByName("main").completeOutlook(state, code)); } },
  { method: "GET", path: "/admin/persona", handle: async ({ env }) => json(await env.REGISTRY.getByName("main").persona()) },
  { method: "PUT", path: "/admin/persona", handle: async ({ env, request }) => {
    const input = await body(request, Type.Object({ text: Type.String({ maxLength: 65536 }), expected: Type.String({ minLength: 1, maxLength: 100 }) }, strict), 1048576);
    try { const res = await env.REGISTRY.getByName("main").setPersona(input.text, input.expected); return json(res, res.ok ? 200 : 409); }
    catch (e) { if (e instanceof Error && e.message.includes("invalid_persona")) throw new HttpError(400, "invalid_persona"); throw e; }
  } },
  { method: "GET", path: "/admin/ops-settings", handle: async ({ env }) => json(await env.REGISTRY.getByName("main").opsSettings()) },
  { method: "PUT", path: "/admin/ops-settings", handle: async ({ env, ctx, request }) => {
    const input = await body(request, Type.Object({ value: OpsSettingsSchema, expected: Type.String({ minLength: 1, maxLength: 100 }) }, strict), 1048576);
    const res = await env.REGISTRY.getByName("main").putOpsSettings(input.value, input.expected);
    if (res.ok) {
      const prewarmOn = effectiveSandboxLifecyclePolicy(res.current.value, env).prewarm.enabled;
      const bg = (async () => {
        const listed = await env.CLOUDFLARE_WORKSPACE_RESOURCES?.getByName("owner").list("owner").catch(() => null);
        const names = new Set<string>(["owner"]);
        for (const r of listed?.resources ?? []) {
          if (r.name) names.add(r.name);
        }
        await Promise.allSettled([...names].map(name =>
          env.SANDBOX.getByName(name).invalidateLifecyclePolicy({ cancelPrewarm: !prewarmOn }).catch(() => {}),
        ));
      })();
      if (ctx) ctx.waitUntil(bg);
      else await bg;
    }
    return json(res, res.ok ? 200 : 409);
  } },
  { method: "GET", path: "/admin/tool-policy", handle: async ({ env }) => json(await env.REGISTRY.getByName("main").toolPolicy()) },
  { method: "PUT", path: "/admin/tool-policy", handle: async ({ env, ctx, request }) => {
    const input = await body(request, Type.Object({ value: ToolPolicyConfigSchema, expected: Type.String({ minLength: 1, maxLength: 100 }) }, strict), 65536);
    const res = await env.REGISTRY.getByName("main").putToolPolicy(input.value, input.expected);
    if (res.ok && !res.current.value.autonomous.includes("coding")) {
      const bg = env.SANDBOX.getByName("owner").cancelPrewarm().catch(() => {});
      if (ctx) ctx.waitUntil(bg);
      else await bg;
    }
    return json(res, res.ok ? 200 : 409);
  } },
  { method: "GET", path: "/admin/alerts", handle: async ({ env, url }) => { const rows = await env.REGISTRY.getByName("main").alerts(ADMIN_PAGE_SIZE + 1, cursorParam(url)); return json({ alerts: rows.slice(0, ADMIN_PAGE_SIZE), next: nextAdminCursor(rows, r => ({ at: r.updatedAt, id: r.id })) }); } },
  { method: "POST", path: /^\/admin\/alerts\/(?<id>.+)\/(?<action>ack|resolve)$/, handle: async ({ env, params }) => {
    const reg = env.REGISTRY.getByName("main"), alert = params.action === "ack" ? await reg.ackAlert(params.id!) : await reg.resolveAlertById(params.id!);
    if (!alert) throw new HttpError(404, "not_found"); return json({ alert });
  } },
  { method: "GET", path: "/admin/deliveries", handle: async ({ env, url }) => { const rows = await env.BRIDGE.getByName("napcat").deliveryList({ limit: ADMIN_PAGE_SIZE + 1, before: cursorParam(url) }); return json({ deliveries: rows.slice(0, ADMIN_PAGE_SIZE), next: nextAdminCursor(rows, r => ({ at: r.createdAt, id: r.id })) }); } },
  { method: "POST", path: /^\/admin\/deliveries\/(?<id>.+)\/reconcile$/, handle: async ({ env, params }) => {
    try { return json(await env.BRIDGE.getByName("napcat").reconcile(params.id!)); } catch (e) { if (e instanceof Error && e.message.includes("delivery_not_found")) throw new HttpError(404, "not_found"); throw e; }
  } },
  { method: "GET", path: new RegExp(`^/admin/threads/(?<thread>${THREAD_KEY})/workspace/resources$`), handle: async ({ env, params }) => {
    const t = params.thread!;
    const [list, subs] = await Promise.all([
      env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").list(t),
      threadView(env, t).subagentList(),
    ]);
    const runningBySandbox = new Map<string, number>();
    const activeBranchesBySandbox = new Map<string, number>();
    for (const s of subs) {
      if (s.status === "running" && s.sandboxId) runningBySandbox.set(s.sandboxId, (runningBySandbox.get(s.sandboxId) ?? 0) + 1);
      if (s.workspace && (s.workspace.mode === "branch" || s.workspace.mode === "snapshot") && s.workspace.reclaimStatus !== "reclaimed") {
        const targets = new Set([s.workspace.parentSandboxId, ...(s.workspace.sandboxId ? [s.workspace.sandboxId] : [])]);
        for (const tid of targets) activeBranchesBySandbox.set(tid, (activeBranchesBySandbox.get(tid) ?? 0) + 1);
      }
    }
    const resources = list.resources
      .map(r => ({
        ...r,
        isDefault: r.id === list.assignedSandboxId,
        runningSubagents: runningBySandbox.get(r.id) ?? 0,
        activeBranches: activeBranchesBySandbox.get(r.id) ?? 0,
      }))
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || b.createdAt - a.createdAt);
    return json({ assignedSandboxId: list.assignedSandboxId, capacity: SANDBOX_RESOURCE_LIMIT, resources });
  } },
  { method: "POST", path: new RegExp(`^/admin/threads/(?<thread>${THREAD_KEY})/workspace/resources$`), handle: async ({ env, params, request, url }) => {
    const input = await body(request, CreateResourceSchema, 4096);
    const probe = url.searchParams.get("layerfsProbe");
    if (probe !== null && (probe !== "invalid-branch" || !layerfsMountProbeEnabled(env) || params.thread !== "owner" || input.storage !== "layerfs")) {
      return json({ error: "invalid_request" }, 400);
    }
    try {
      if (input.storage === "layerfs" && !layerfsConfigured(env)) return json({ error: "layerfs_unconfigured" }, 400);
      const r = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create(params.thread!, "admin-" + crypto.randomUUID(), input);
      if (r.storage === "layerfs") await env.SANDBOX.getByName(r.name).setStorageMode("layerfs", probe === "invalid-branch");
      return json({ ...r, isDefault: false, runningSubagents: 0 }, 201);
    } catch (error) {
      const code = adminWorkspaceErrorCode(error);
      if (code === "invalid_request" || code === "sandbox_limit" || code === "operation_conflict" || code === "layerfs_unconfigured") {
        return json({ error: code }, code === "operation_conflict" ? 409 : 400);
      }
      throw error;
    }
  } },
  { method: "DELETE", path: new RegExp(`^/admin/threads/(?<thread>${THREAD_KEY})/workspace/resources/(?<id>sbx:[a-f0-9-]{36,64})$`), handle: async ({ env, params }) => {
    const t = params.thread!, id = params.id!;
    if (id === defaultSandboxId(t)) return json({ error: "cannot_delete_default_sandbox" }, 400);
    const resources = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const resource = await resources.get(t, id);
    if (!resource) return json({ error: "not_found" }, 404);
    if (await threadView(env, t).hasActiveSandboxRef(id)) return json({ error: "sandbox_in_use" }, 409);
    await env.SANDBOX.getByName(resource.name).purge();
    await resources.delete(t, id);
    await threadView(env, t).markSandboxReclaimed(id).catch(() => {});
    return json({ deleted: true, id });
  } },
  wsRoute("GET", "", async (api, c) => json(await api.summary({ includeStats: c.url.searchParams.get("stats") === "1" }))),
  wsRoute("GET", "/file", async (api, c) => {
    const f = await api.download({ key: c.url.searchParams.get("key") ?? "" });
    const inline = c.url.searchParams.get("inline") === "1";
    const img = inline ? imageMime(f.bytes) : undefined;
    const isText = inline && !img && !f.bytes.includes(0);
    const contentType = img ?? (isText ? "text/plain; charset=utf-8" : "application/octet-stream");
    const disposition = img || isText ? "inline" : `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`;
    return new Response(f.bytes, { headers: { ...API_HEADERS, "Content-Type": contentType, "Content-Disposition": disposition } });
  }),
  wsRoute("PUT", "/file", async (api, c) => {
    let bytes: Uint8Array;
    try { bytes = await readBoundedBytes(c.request, { maxBytes: FILE_MAX_BYTES }); }
    catch (error) {
      if (error instanceof BodyLimitError && error.kind === "too_large") throw new Error("too_large");
      throw new Error("invalid_request");
    }
    return json(await api.write({ key: c.url.searchParams.get("key") ?? "", bytes }));
  }),
  wsRoute("DELETE", "/file", async (api, c) => json(await api.remove({ key: c.url.searchParams.get("key") ?? "" }))),
  wsRoute("POST", "/reset-runtime", async api => json(await api.resetRuntime())),
  wsRoute("POST", "/clear-scratch", async api => json(await api.clearScratch())),
  wsRoute("POST", "/gc", async api => json(await api.gc({ dryRun: false }))),
  wsRoute("POST", "/reset-layerfs", async (api, c) => {
    const t = c.params.thread!;
    const resourceId = c.url.searchParams.get("sandboxId") ?? defaultSandboxId(t);
    if (await threadView(c.env, t).hasActiveSandboxRef(resourceId)) throw new Error("sandbox_in_use");
    return json(await api.resetLayerfs());
  }),
  wsRoute("PUT", "/storage", async (api, c) => {
    const { storage } = await body(c.request, Type.Object({ storage: WorkspaceStorageSchema }, strict), 1024);
    if (storage === "layerfs" && !layerfsConfigured(c.env)) throw new Error("layerfs_unconfigured");
    const t = c.params.thread!;
    const resourceId = c.url.searchParams.get("sandboxId") ?? defaultSandboxId(t);
    if (await threadView(c.env, t).hasActiveSandboxRef(resourceId)) throw new Error("sandbox_in_use");
    const res = await api.setStorage(storage);
    await c.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").setStorage(t, resourceId, storage);
    return json(res);
  }),

  { method: "GET", path: "/admin", public: true, handle: async () => new Response(null, { status: 308, headers: { ...API_HEADERS, Location: "/admin/" } }) },
  { method: "GET", path: "/admin/", public: true, handle: async ({ env, request }) => {
    const authed = verifyAdminSessionPageHint(request, env.ADMIN_TOKEN), etag = `W/"${ADMIN_HTML_ETAG}-${authed ? "a" : "u"}"`;
    const headers = { "Cache-Control": "private, no-cache", Vary: "Cookie", ETag: etag, "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": CSP,
      Link: [...ADMIN_PRELOAD_PATHS.map(p => `<${p}>; rel=modulepreload; as=script`), `<${JOULE_PNG_PATH}>; rel=preload; as=image`].join(", ") };
    if (etagMatches(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });
    const html = authed ? ADMIN_PAGE_HTML.replace('<body class="dark">', '<body class="dark" data-session-hint="1">').replace('<div id="app" hidden>', '<div id="app">')
      : ADMIN_PAGE_HTML.replace('<div id="login" class="login" hidden>', '<div id="login" class="login">');
    return new Response(html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
  } },
  { method: "GET", path: "/admin/session", public: true, handle: async ({ env, request, url }) => {
    if (!env.ADMIN_TOKEN) return plain("unauthorized", 401);
    if (request.headers.get("Authorization") !== null) return await authenticated(request, env.ADMIN_TOKEN) ? json({ ok: true, session: "bearer", commit: env.JOULE_COMMIT }) : plain("unauthorized", 401);
    const v = verifyAdminSessionCookie(request, env.ADMIN_TOKEN);
    if (!v) return plain("unauthorized", 401);
    if (!v.shouldRenew) return json({ ok: true, session: v.sessionId, commit: env.JOULE_COMMIT });
    const r = issueAdminSession(env.ADMIN_TOKEN);
    return Response.json({ ok: true, session: r.sessionId, commit: env.JOULE_COMMIT }, { status: 200, headers: { ...API_HEADERS, "Set-Cookie": formatAdminSessionCookie(url, r.ticket, r.maxAge) } });
  } },
  { method: "POST", path: "/admin/session", public: true, handle: async ({ env, request, url }) => {
    if (!env.ADMIN_TOKEN) return plain("unauthorized", 401);
    if (!sameOriginAdminRequest(request, url)) return plain("forbidden", 403);
    const { token } = await body(request, Type.Object({ token: Type.String({ minLength: 1, maxLength: 512 }) }, strict), 4096);
    if (!secretsEqual(token, env.ADMIN_TOKEN)) return new Response("unauthorized", { status: 401, headers: { ...API_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Set-Cookie": formatAdminSessionCookie(url, null) } });
    const issued = issueAdminSession(env.ADMIN_TOKEN);
    return Response.json({ ok: true, session: issued.sessionId, commit: env.JOULE_COMMIT }, { status: 200, headers: { ...API_HEADERS, "Set-Cookie": formatAdminSessionCookie(url, issued.ticket, issued.maxAge) } });
  } },
  { method: "DELETE", path: "/admin/session", public: true, handle: async ({ request, url }) =>
    sameOriginAdminRequest(request, url) ? Response.json({ ok: true }, { status: 200, headers: { ...API_HEADERS, "Set-Cookie": formatAdminSessionCookie(url, null) } }) : plain("forbidden", 403) },

  { method: "GET", path: "/admin/logs", handle: async ({ env, url }) => json(await env.REQUESTS.getByName("main").queryLogs(diagQuery(url))) },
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
  { method: "GET", path: "/admin/requests", handle: async ({ env, url }) => {
    const before = intParam(url.searchParams, "before"), limit = intParam(url.searchParams, "limit") ?? ADMIN_PAGE_SIZE;
    if ((before !== undefined && before < 1) || limit < 1 || limit > 200) throw new HttpError(400, "invalid_query");
    return json(await env.REQUESTS.getByName("main").list({ ...requestFilters(url), before, limit }));
  } },
  { method: "GET", path: /^\/admin\/requests\/(?<id>[0-9a-f-]{36})$/, handle: async ({ env, params, url }) => { const d = await env.REQUESTS.getByName("main").detail(params.id!, url.searchParams.get("summary") === "1"); if (!d) throw new HttpError(404, "not_found"); return json(d); } },
  { method: "GET", path: /^\/admin\/tools\/(?<id>[0-9a-f-]{36})$/, handle: async ({ env, params }) => { const d = await env.REQUESTS.getByName("main").toolDetail(params.id!); if (!d) throw new HttpError(404, "not_found"); return json(d); } },
  { method: "GET", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/history$`), handle: async ({ env, params, url }) => {
    try { return json(await (await knownThread(env, params.key!)).sessionHistory(params.key!, url.searchParams.get("cursor") ?? undefined)); }
    catch (e) { if (e instanceof Error && e.message.includes("invalid_cursor")) throw new HttpError(400, "invalid_cursor"); throw e; }
  } },
  { method: "POST", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/reset$`), handle: async ({ env, params, request }) => {
    const v = await body(request, Type.Object({ requestId: Type.String({ format: "uuid" }), label: Type.String({ maxLength: 200 }) }, strict));
    const res = await (await knownThread(env, params.key!)).resetSession(params.key!, v.requestId, v.label);
    return json(res, "error" in res ? 409 : 200);
  } },
  { method: "POST", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/compact$`), handle: async ({ env, params, request }) => {
    const v = await body(request, Type.Object({ instructions: Type.Optional(Type.String({ maxLength: 2000 })) }, strict));
    const res = await (await knownThread(env, params.key!)).compactSession(params.key!, v.instructions);
    return json(res, "error" in res ? 409 : 202);
  } },
  { method: "GET", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/chat$`), handle: async ({ env, params, url }) => {
    const after = url.searchParams.get("after"), pending = url.searchParams.getAll("pending"), revision = url.searchParams.get("revision");
    if (revision !== null && (!/^\d{1,16}$/.test(revision) || !Number.isSafeInteger(Number(revision)))) throw new HttpError(400, "invalid_query");
    if ((after !== null && (!/^\d{1,16}(?:\.\d+)?$/.test(after) || !Number.isFinite(Number(after)))) || pending.length > 100 || pending.some(id => !/^(?:qq:\d+|internal:[a-f0-9]{64}|web:[A-Za-z0-9-]+)$/.test(id))) throw new HttpError(400, "invalid_query");
    return json(await (await knownThread(env, params.key!)).chatView(params.key!, after === null ? undefined : { after: Number(after), pending, ...(revision !== null ? { revision: Number(revision) } : {}) }));
  } },
  { method: "GET", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/progress$`), handle: async ({ env, params, url }) => {
    const turns = url.searchParams.getAll("turn");
    if (turns.length > 100 || turns.some(t => !/^turn:[A-Za-z0-9:_-]{1,180}$/.test(t))) throw new HttpError(400, "invalid_query");
    return json(await env.REQUESTS.getByName("main").turnProgress(params.key!, [...new Set(turns)]));
  } },
  { method: "GET", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/trace$`), handle: async ({ env, params, url }) => {
    const turn = url.searchParams.get("turn") || "";
    if (!/^(?:turn:[A-Za-z0-9:_-]{1,180}|request:[0-9a-f-]{36})$/.test(turn)) throw new HttpError(400, "invalid_query");
    return json(await env.REQUESTS.getByName("main").turnTrace(params.key!, turn));
  } },
  { method: "POST", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/chat$`), handle: async ({ env, request, params }) => {
    const v = await readAdminBody(request, Type.Object({ requestId: Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" }), text: Type.String({ minLength: 1, maxLength: 16000 }) }, strict), { maxBytes: 68000, tooLargeCode: "too_large" });
    if (!v.text.trim()) throw new HttpError(400, "invalid_request");
    const res = await (await knownThread(env, params.key!)).submitWeb(params.key!, v.requestId, v.text.trim());
    if ("error" in res) throw new HttpError(409, res.error!);
    return json(res, 202);
  } },
  { method: "POST", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/stop$`), handle: async ({ env, params }) => json(await env.THREAD.getByName(params.key!).stop()) },
  { method: "GET", path: new RegExp(`^/admin/threads/(?<key>${THREAD_KEY})/subagents$`), handle: async ({ env, params }) => json(await threadView(env, params.key!).subagentList()) },
  { method: "POST", path: new RegExp(`^/admin/subagents/(?<id>${SUBAGENT_ID})/cancel$`), handle: async ({ env, url, params }) => { const res = await env.THREAD.getByName(threadParam(url)).cancelSubagentDetailed(params.id!); if (!res) throw new HttpError(404, "not_found"); return json(res); } },
  { method: "GET", path: new RegExp(`^/admin/subagents/(?<id>${SUBAGENT_ID})/history$`), handle: async ({ env, url, params }) => {
    try { const r = await threadView(env, threadParam(url)).subagentHistory(params.id!, url.searchParams.get("cursor") ?? undefined); if (!r) throw new HttpError(404, "not_found"); return json(r); }
    catch (e) { if (e instanceof Error && e.message.includes("invalid_cursor")) throw new HttpError(400, "invalid_cursor"); throw e; }
  } },

  { method: "GET", path: "/admin/overview", handle: async ({ env }) => {
    const bridge = env.BRIDGE.getByName("napcat"), owner = threadView(env, "owner"), registry = env.REGISTRY.getByName("main");
    const unavailable = () => ({ error: "unavailable" as const });
    const bridgeFallback = { connected: false, selfId: null as string | null, ignored: 0, threads: [] as string[], sendRules: [] as { scope: string; until: number }[] };
    const [status, model, accounts, counts, schedule, events, ownerStats, ownerSandbox, mind] = await Promise.all([
      overviewCall(bridge.status(), bridgeFallback),
      overviewCall(registry.modelStatus().catch(() => ({ unavailable: "status_unavailable" })), { unavailable: "status_unavailable" }),
      overviewCall(registry.status().catch(() => []), []), overviewCall(owner.mcpToolCounts(), null),
      overviewCall(env.SCHEDULE.getByName("main").status(), unavailable()), overviewCall(env.EVENTS.getByName("main").health(), unavailable()),
      overviewCall(owner.stats().catch(unavailable), unavailable()),
      overviewCall(env.SANDBOX.getByName("owner").status(), "unavailable" as const),
      overviewCall(env.MIND.getByName("main").overview(), null),
    ]);
    const { threads: _keys, sendRules, ...connection } = status;
    return json({ commit: env.JOULE_COMMIT, bridge: connection, model, sendRules,
      threads: [{ key: "owner", name: "主人会话", kind: "owner", seenAt: 0, stats: ownerStats, sandbox: ownerSandbox }],
      schedule, events, mind,
      mcp: accounts.map(a => ({ ...a, tools: counts === null ? null : counts[a.server] ?? 0 })),
      configured: Object.fromEntries(SECRET_NAMES.map(n => [n, !!env[n]])) });
  } },

  { method: "GET", path: "/admin/schedules", handle: async ({ env }) => json(await env.SCHEDULE.getByName("main").list()) },
  { method: "POST", path: "/admin/schedules", handle: async ({ env, request }) => {
    const v = await readAdminBody(request, ScheduleCreateSchema, { maxBytes: 32768, tooLargeCode: "too_large" });
    try { return json(await env.SCHEDULE.getByName("main").create(v, "admin"), 201); }
    catch (e) { throw new HttpError(400, e instanceof Error ? e.message.slice(0, 200) : "invalid_schedule"); }
  } },
  { method: "PUT", path: /^\/admin\/schedules\/(?<id>[0-9a-f-]{36})$/, handle: async ({ env, request, params }) => {
    const schedules = env.SCHEDULE.getByName("main"), v = await readAdminBody(request, ScheduleUpdateSchema, { maxBytes: 32768, tooLargeCode: "too_large" });
    const existing = (await schedules.list()).find(s => s.id === params.id);
    if (!existing) throw new HttpError(404, "not_found");
    if (existing.status === "completed") throw new HttpError(400, "已结束的定时任务不可编辑，请复用新建");
    try { return json(await schedules.update(params.id!, v, "admin")); }
    catch (e) { throw new HttpError(400, e instanceof Error ? e.message.slice(0, 200) : "invalid_schedule"); }
  } },
  { method: "POST", path: /^\/admin\/schedules\/(?<id>[0-9a-f-]{36})\/(?<action>pause|resume|delete|run-now)$/, handle: async ({ env, params }) => {
    const schedules = env.SCHEDULE.getByName("main"), id = params.id!, action = params.action!;
    if (!(await schedules.list()).some(s => s.id === id)) throw new HttpError(404, "not_found");
    try {
      if (action === "delete") { await schedules.remove(id, "admin"); return json({ deleted: id }); }
      if (action === "run-now") return json(await schedules.runNow(id, "admin"));
      return json(await schedules.setStatus(id, action === "pause" ? "paused" : "active", undefined, "admin"));
    } catch (e) { throw new HttpError(400, e instanceof Error ? e.message.slice(0, 200) : "failed"); }
  } },

  { method: "POST", path: "/admin/github/capabilities/refresh", handle: async ({ env }) => json(await env.EVENTS.getByName("main").refreshGitHubCapabilities(true)) },
  { method: "POST", path: "/admin/github/connect/start", handle: async ({ env, ctx, request }) => { const v = await body(request, Type.Object({ browser: Type.String({ pattern: "^[a-f0-9]{64}$" }) }, strict)); return githubConnectResponse(env, ctx, "start", id => env.EVENTS.getByName("main").startGitHubConnect(env.ADMIN_TOKEN ?? "", v.browser, id)); } },
  { method: "POST", path: "/admin/github/connect/complete", handle: async ({ env, ctx, request }) => { const v = await body(request, Type.Object({ browser: Type.String({ pattern: "^[a-f0-9]{64}$" }), state: Type.String({ maxLength: 100 }), code: Type.String({ maxLength: 512 }) }, strict)); return githubConnectResponse(env, ctx, "complete", id => env.EVENTS.getByName("main").completeGitHubConnect(v.state, v.code, env.ADMIN_TOKEN ?? "", v.browser, id)); } },
  { method: "POST", path: "/admin/github/connect/sync", handle: async ({ env, request }) => { const v = await body(request, Type.Object({ userId: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })) }, strict)); return json(await env.EVENTS.getByName("main").syncGitHubConnect(v.userId)); } },
  { method: "POST", path: "/admin/github/connect/disconnect", handle: async ({ env, request }) => { const v = await body(request, Type.Object({ kind: Type.Union([Type.Literal("user"), Type.Literal("installation")]), id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) }, strict)); return json(await env.EVENTS.getByName("main").disconnectGitHubConnect(v.kind, v.id)); } },
  { method: "GET", path: /^\/admin\/github\/receipts\/(?<id>[A-Za-z0-9-]{1,80})$/, handle: async ({ env, params }) => { const r = await env.EVENTS.getByName("main").githubReceipt(params.id!); if (!r) throw new HttpError(404, "not_found"); return json(r); } },
  { method: "PUT", path: "/admin/github/config", handle: async ({ env, request }) => {
    let value: unknown;
    try { value = JSON.parse(new TextDecoder().decode(await readBounded(request, MAX_CONFIG_BYTES + 1024))); } catch (e) { throw new HttpError(e instanceof WebhookError ? e.status : 400, "invalid_request"); }
    if (!value || typeof value !== "object" || !("value" in value) || !("expectedRevision" in value) || typeof value.expectedRevision !== "string" || !/^[0-9]{1,16}$/.test(value.expectedRevision)) throw new HttpError(400, "invalid_request");
    const res = await env.EVENTS.getByName("main").putGitHubConfig(value.value, value.expectedRevision);
    if (!res.ok) throw new HttpError(res.error === "conflict" ? 409 : 400, res.error, "current" in res ? { current: res.current } : {});
    return json(res.current);
  } },
  { method: "GET", path: "/admin/event-sources", handle: async ({ env }) => json(await env.EVENTS.getByName("main").adminStatus()) },
  { method: "POST", path: new RegExp(`^/admin/event-sources/(?<source>${SOURCE})/(?<action>pause|resume)$`), handle: async ({ env, params }) => { if (!await env.EVENTS.getByName("main").setPaused(params.source!, params.action === "pause")) throw new HttpError(404, "not_found"); return json({ ok: true }); } },
  { method: "PUT", path: new RegExp(`^/admin/event-sources/(?<source>${SOURCE})/settings$`), handle: async ({ env, request, params }) => {
    let value: unknown; try { value = await request.json(); } catch { throw new HttpError(400, "invalid_json"); }
    const res = await env.EVENTS.getByName("main").putSettings(params.source!, value);
    if (res === "unknown_source") throw new HttpError(404, "not_found");
    if (res === "invalid") throw new HttpError(400, "invalid_settings");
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
  { method: "GET", path: "/admin/model", handle: async ({ env }) => json(await env.REGISTRY.getByName("main").modelView()) },
  { method: "PUT", path: "/admin/model", handle: async ({ env, request }) => {
    const { model, subagentModel, backgroundModel, expectedRevision } = await body(request, Type.Object({
      model: ModelSelectionSchema, subagentModel: Type.Optional(Type.Union([ModelSelectionSchema, Type.Null()])),
      backgroundModel: Type.Optional(Type.Union([ModelSelectionSchema, Type.Null()])), expectedRevision: Type.String({ pattern: "^[0-9a-f]{16}$" }),
    }, strict));
    const registry = env.REGISTRY.getByName("main"), { subagentModel: curSub, backgroundModel: curBg, ...rest } = (await registry.settings()).value;
    const nextSub = subagentModel === undefined ? curSub : subagentModel ?? undefined, nextBg = backgroundModel === undefined ? curBg : backgroundModel ?? undefined;
    await putSettings(env, { ...rest, model, ...(nextSub ? { subagentModel: nextSub } : {}), ...(nextBg ? { backgroundModel: nextBg } : {}) }, expectedRevision);
    return json(await registry.modelView());
  } },
  { method: "GET", path: "/admin/model/oauth/codex/helper.mjs", public: true, handle: async () => new Response(CHATGPT_HELPER, { headers: { ...API_HEADERS, "Content-Type": "text/javascript; charset=utf-8", "Content-Disposition": 'attachment; filename="chatgpt-login.mjs"' } }) },
  { method: "POST", path: "/admin/model/oauth/codex/start", handle: async ({ env, request }) => { const { accountId } = await body(request, Type.Object({ accountId: Type.Optional(Type.String({ format: "uuid" })) }, strict)); return modelLogin(() => env.REGISTRY.getByName("main").codexLoginStart(accountId)); } },
  { method: "POST", path: "/admin/model/oauth/codex/bridge/begin", public: true, handle: async ({ env, request }) => { const ticket = pairingTicket(request), { port } = await body(request, Type.Object({ port: Type.Integer({ minimum: 1, maximum: 65535 }) }, strict), 64 * 1024); return modelLogin(() => env.REGISTRY.getByName("main").codexLoginBegin(ticket, port)); } },
  { method: "POST", path: "/admin/model/oauth/codex/bridge/complete", public: true, handle: async ({ env, request }) => { const ticket = pairingTicket(request), { callbackUrl, tokens } = await body(request, Type.Object({ callbackUrl: Type.String({ minLength: 1, maxLength: 16384 }), tokens: TokenResponseSchema }, strict), 64 * 1024); return modelLogin(async () => await env.REGISTRY.getByName("main").codexLoginComplete(ticket, callbackUrl, tokens)); } },
  { method: "POST", path: "/admin/model/oauth/codex/select", handle: async ({ env, request }) => { const { accountId } = await body(request, Type.Object({ accountId: Type.String({ format: "uuid" }) }, strict)); return modelLogin(async () => { const r = env.REGISTRY.getByName("main"); await r.codexSelect(accountId); return r.modelView(); }); } },
  { method: "POST", path: "/admin/model/oauth/codex/catalog", handle: ({ env }) => modelLogin(async () => { const r = env.REGISTRY.getByName("main"); await r.codexRefreshCatalog(); return r.modelView(); }) },
  { method: "POST", path: "/admin/model/oauth/codex/logout", handle: ({ env }) => modelLogin(() => env.REGISTRY.getByName("main").codexLogout()) },

  { method: "GET", path: "/admin/events", handle: async ({ env, url }) => { const { thread, query } = eventQuery(url); return json(await threadView(env, thread).events(query)); } },

  { method: "GET", path: "/admin/skills", handle: async ({ env }) => json({ skills: await env.REGISTRY.getByName("main").skillsList() }) },
  { method: "GET", path: new RegExp(`^/admin/skills/(?<name>${SKILL})$`), handle: async ({ env, params }) => { const s = await env.REGISTRY.getByName("main").skillGet(params.name!); if (!s) throw new HttpError(404, "not_found"); return json(s); } },
  { method: "PUT", path: new RegExp(`^/admin/skills/(?<name>${SKILL})$`), handle: async ({ env, request, params }) => {
    const { markdown, files } = await body(request, Type.Object({ markdown: Type.String(), files: Type.Optional(Type.Record(Type.String(), Type.String())) }, strict));
    try { return json(await env.REGISTRY.getByName("main").skillPut(parseSkill(params.name!, markdown, files))); } catch (e) { throw e instanceof SkillError ? new HttpError(400, e.code) : e; }
  } },
  { method: "DELETE", path: new RegExp(`^/admin/skills/(?<name>${SKILL})$`), handle: async ({ env, params }) => { if (!await env.REGISTRY.getByName("main").skillDelete(params.name!)) throw new HttpError(404, "not_found"); return json({ deleted: params.name }); } },
  { method: "POST", path: new RegExp(`^/admin/skills/(?<name>${SKILL})/(?<action>enable|disable)$`), handle: async ({ env, params }) => { if (!await env.REGISTRY.getByName("main").skillSetEnabled(params.name!, params.action === "enable")) throw new HttpError(404, "not_found"); return json({ name: params.name, enabled: params.action === "enable" }); } },
  { method: "POST", path: new RegExp(`^/admin/mcp/(?<server>${SERVER})/login-link$`), handle: ({ env, params }) => oauth(() => env.REGISTRY.getByName("main").loginLink(params.server!)) },
  { method: "POST", path: new RegExp(`^/admin/mcp/(?<server>${SERVER})/logout$`), handle: ({ env, params }) => oauth(async () => { await env.REGISTRY.getByName("main").logout(params.server!); return { ok: true }; }) },
  { method: "POST", path: new RegExp(`^/admin/mcp/(?<server>${SERVER})/refresh$`), handle: async ({ env, ctx, params }) => {
    try { return json({ results: await env.THREAD.getByName("owner").refreshMcp() }); }
    catch (error) { const info = classifyError(error); logDiag(env, ctx, { event: "mcp_refresh_failed", thread: "owner", error, detail: { server: params.server! } }); throw new HttpError(503, "unavailable", info.code ? { reason: info.code } : undefined); }
  } },
  { method: "GET", path: "/admin/mind/overview", handle: async ({ env }) => json(await env.MIND.getByName("main").overview()) },
  { method: "PUT", path: "/admin/mind/self", handle: async ({ env, request }) => {
    const v = await body(request, Type.Object({ name: Type.Optional(Type.String({ maxLength: 80 })), persona: Type.Optional(Type.String({ maxLength: 8192 })) }, strict));
    try { return json(await env.MIND.getByName("main").updateSelf(v)); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : "mind_invalid"); }
  } },
  { method: "PUT", path: "/admin/mind/owner", handle: async ({ env, request }) => {
    const v = await body(request, Type.Object({ summary: Type.Optional(Type.String({ maxLength: 8192 })) }, strict));
    try { return json(await env.MIND.getByName("main").updateOwnerProfile(v)); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : "mind_invalid"); }
  } },
  { method: "GET", path: "/admin/mind/people", handle: async ({ env }) => json({ people: await env.MIND.getByName("main").listPeople() }) },
  { method: "POST", path: "/admin/mind/people", handle: async ({ env, request }) => {
    const v = await body(request, Type.Object({ id: Type.Optional(Type.String({ maxLength: 64 })), displayName: Type.String({ minLength: 1, maxLength: 120 }), relationship: Type.Optional(Type.String({ maxLength: 120 })), notes: Type.Optional(Type.String({ maxLength: 2000 })), channel: Type.Optional(Type.Union([Type.Literal("qq"), Type.Literal("email"), Type.Literal("github"), Type.Literal("web")])), externalId: Type.Optional(Type.String({ maxLength: 256 })) }, strict));
    try { return json(await env.MIND.getByName("main").upsertPerson(v)); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : "mind_invalid"); }
  } },
  { method: "DELETE", path: /^\/admin\/mind\/people\/(?<id>[0-9a-f-]{36})$/, handle: async ({ env, params }) => {
    if (!await env.MIND.getByName("main").deletePerson(params.id!)) throw new HttpError(404, "not_found");
    return json({ deleted: true });
  } },
  { method: "DELETE", path: /^\/admin\/mind\/people\/(?<id>[0-9a-f-]{36})\/identities$/, handle: async ({ env, params, request }) => {
    const v = await body(request, Type.Object({ channel: Type.Union([Type.Literal("qq"), Type.Literal("email"), Type.Literal("github"), Type.Literal("web")]), externalId: Type.String({ minLength: 1, maxLength: 256 }) }, strict));
    if (!await env.MIND.getByName("main").unlinkIdentity(params.id!, v.channel, v.externalId)) throw new HttpError(404, "not_found");
    return json({ unlinked: true });
  } },
  { method: "POST", path: "/admin/mind/people/merge", handle: async ({ env, request }) => {
    const v = await body(request, Type.Object({ sourceId: Type.String({ minLength: 1, maxLength: 64 }), targetId: Type.String({ minLength: 1, maxLength: 64 }) }, strict));
    try { return json(await env.MIND.getByName("main").mergePeople(v.sourceId, v.targetId)); }
    catch (e) { const msg = e instanceof Error ? e.message : "mind_invalid"; throw new HttpError(msg === "mind_person_not_found" ? 404 : 400, msg); }
  } },
  { method: "GET", path: "/admin/mind/commitments", handle: async ({ env }) => json({ commitments: await env.MIND.getByName("main").listCommitments() }) },
  { method: "POST", path: "/admin/mind/commitments", handle: async ({ env, request }) => {
    const v = await body(request, Type.Object({ title: Type.String({ minLength: 1, maxLength: 240 }), detail: Type.Optional(Type.String({ maxLength: 2000 })), dueAt: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 4_102_444_800_000 }), Type.Null()])), personId: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])) }, strict));
    try { return json(await env.MIND.getByName("main").createCommitment(v), 201); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : "mind_invalid"); }
  } },
  { method: "PUT", path: /^\/admin\/mind\/commitments\/(?<id>[0-9a-f-]{36})$/, handle: async ({ env, params, request }) => {
    const v = await body(request, Type.Object({
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
      detail: Type.Optional(Type.String({ maxLength: 2000 })),
      dueAt: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 4_102_444_800_000 }), Type.Null()])),
      status: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("done"), Type.Literal("cancelled")])),
    }, strict));
    try {
      const row = await env.MIND.getByName("main").updateCommitment(params.id!, v);
      if (!row) throw new HttpError(404, "not_found");
      return json(row);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, e instanceof Error ? e.message : "mind_invalid");
    }
  } },
  { method: "POST", path: /^\/admin\/mind\/commitments\/(?<id>[0-9a-f-]{36})\/(?<decision>complete|cancel|reopen)$/, handle: async ({ env, params }) => {
    const nextStatus = params.decision === "complete" ? "done" : params.decision === "reopen" ? "active" : "cancelled";
    const row = await env.MIND.getByName("main").updateCommitmentStatus(params.id!, nextStatus);
    if (!row) throw new HttpError(404, "not_found");
    return json(row);
  } },
  { method: "GET", path: "/admin/mind/inbox", handle: async ({ env }) => json({ items: await env.MIND.getByName("main").listInbox() }) },
  { method: "POST", path: /^\/admin\/mind\/inbox\/(?<id>[0-9a-f-]{36})\/(?<decision>ack|dismiss)$/, handle: async ({ env, params }) => {
    const item = await env.MIND.getByName("main").decideInbox(params.id!, params.decision === "ack" ? "acked" : "dismissed");
    if (!item) throw new HttpError(404, "not_found");
    return json(item);
  } },
  { method: "GET", path: "/admin/proposals", handle: async ({ env, url }) => {
    const status = url.searchParams.get("status") ?? undefined;
    if (status && !["pending", "approved", "rejected", "executed", "expired"].includes(status)) throw new HttpError(400, "invalid_query");
    return json({ proposals: await env.MIND.getByName("main").listProposals(status as never) });
  } },
  { method: "POST", path: /^\/admin\/proposals\/(?<id>[0-9a-f-]{36})\/(?<decision>approve|reject)$/, handle: async ({ env, params }) => {
    const row = await env.MIND.getByName("main").decideProposal(params.id!, params.decision === "approve" ? "approved" : "rejected");
    if (!row) throw new HttpError(404, "not_found");
    return json(row);
  } },
  { method: "GET", path: "/admin/mind/memories", handle: mindGuarded(async ({ env, url }) => {
    const p = url.searchParams, int = (k: string, min: number, max: number) => { const r = p.get(k); if (r === null) return undefined; const n = Number(r); if (!/^\d{1,16}$/.test(r) || !Number.isSafeInteger(n) || n < min || n > max) throw new HttpError(400, "invalid"); return n; };
    const domain = p.get("domain") ?? undefined, visibility = p.get("visibility") ?? undefined, status = p.get("status") ?? undefined, subject = p.get("subject") ?? undefined;
    if ((domain && !MIND_DOMAINS.includes(domain as never)) || (visibility && !MIND_VISIBILITIES.includes(visibility as never)) || (status && !["active", "forgotten", "done", "all"].includes(status)) || (subject && subject.length > 60)) throw new HttpError(400, "invalid");
    return json(await env.MIND.getByName("main").listMemories({ query: p.get("q") ?? undefined, domain: domain as never, subject, visibility: visibility as never, status: status as never, page: int("page", 1, 1_000_000), limit: int("limit", 1, 100) ?? ADMIN_PAGE_SIZE }));
  }) },
  { method: "POST", path: "/admin/mind/memories", handle: mindGuarded(async ({ env, request }) => {
    const v = await readAdminBody(request, MindMemoryCreateSchema);
    return json(await env.MIND.getByName("main").remember({ ...v, trust: "owner_direct", sourceThread: "owner", author: "dashboard" }), 201);
  }) },
  { method: "PUT", path: /^\/admin\/mind\/memories\/(?<id>[0-9a-f-]{36})$/, handle: mindGuarded(async ({ env, params, request }) => {
    const v = await readAdminBody(request, MindMemoryUpdateSchema);
    const row = await env.MIND.getByName("main").updateMemory(params.id!, v);
    if (!row) throw new HttpError(404, "not_found");
    return json(row);
  }) },
  { method: "DELETE", path: /^\/admin\/mind\/memories\/(?<id>[0-9a-f-]{36})$/, handle: mindGuarded(async ({ env, params }) => {
    if (!await env.MIND.getByName("main").forgetMemory(params.id!)) throw new HttpError(404, "not_found");
    return json({ status: "forgotten" });
  }) },
  { method: "POST", path: /^\/admin\/mind\/memories\/(?<id>[0-9a-f-]{36})\/restore$/, handle: mindGuarded(async ({ env, params }) => {
    const row = await env.MIND.getByName("main").restoreMemory(params.id!);
    if (!row) throw new HttpError(404, "not_found");
    return json(row);
  }) },
  { method: "POST", path: "/admin/mind/consolidate", handle: mindGuarded(async ({ env }) => json(await env.THREAD.getByName("owner").consolidateMind())) },
  { method: "POST", path: "/admin/send-rules/release", handle: async ({ env, request }) => json(await env.BRIDGE.getByName("napcat").releaseSendRule((await body(request, Type.Object({ scope: Type.String({ pattern: `^(global|group:${QQ_ID}|private:${QQ_ID})$` }) }, strict))).scope)) },
];

export async function handleAdmin(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return plain("not found", 404); }
  for (const route of ADMIN_ROUTES) {
    const params = route.method === request.method
      ? typeof route.path === "string" ? (route.path === path ? {} : undefined) : (() => { const m = route.path.exec(path); return m ? { ...m.groups } : undefined; })()
      : undefined;
    if (!params) continue;
    if (!route.public && !await authenticatedAdmin(request, env.ADMIN_TOKEN)) return plain("unauthorized", 401);
    try { return await route.handle({ env, ctx, request, url, params }); }
    catch (error) {
      if (error instanceof HttpError) return json({ error: error.code, ...error.extra }, error.status);
      logDiag(env, ctx, { event: "admin_failed", error, detail: { method: route.method, path: String(route.path), ...sandboxIssueDiagDetail(error) } });
      return json({ error: "internal" }, 500);
    }
  }
  return plain("not found", 404);
}
