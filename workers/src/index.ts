import { receiveMail } from "./mail/messages";
import { devicePairing, finishCuaSetup } from "./cua/pairing";
import { registerReverse } from "./mcp/index";
import { handlePeerInboxRequest, handlePeerMcpRequest } from "./mcp/peer-server";
import { handleMediaRequest } from "./media/routes";
import { authenticated, authenticatedAdmin } from "./auth";
import { handleAdmin } from "./admin/routes";
import { publicOrigin } from "./mcp/config";
import { oauthErrorCode } from "./mcp/oauth";
import type { Env } from "./env";
import { cleanupTemporaryObjects } from "./sandbox/object-files";
import { handleLayerfsGateway } from "./sandbox/layerfs-gateway";
import { handleR2TransferRequest } from "./sandbox/r2-transfer";
import { MAINTENANCE_CRON, runMaintenance } from "./maintenance";
import { githubAppConfigured } from "./github/app";
import { readWebhook, WebhookError } from "./github/model";
import { readPush, verifyPushToken } from "./gmail/pubsub";

export { RequestsDO } from "./requests/do";
export { RegistryDO } from "./registry";
export { BridgeDO } from "./bridge";
export { ThreadDO } from "./thread";
export { ScheduleDO } from "./schedule/do";
export { EventsDO } from "./events/do";
export { SubagentDO } from "./subagent/do";
export { DirectoryBackupGateway } from "@cloudflare/sandbox";
export { SandboxDO } from "./sandbox/do";
export { LayerfsQuotaDO } from "./sandbox/layerfs-quota";
export { CloudflareWorkspaceResourcesDO } from "./sandbox/resources";
export { MindDO } from "./mind/do";

const CRONS: Record<string, (env: Env, scheduledTime: number, ctx?: ExecutionContext) => Promise<void>> = {
  "*/5 * * * *": async (env, now) => {
    await Promise.all([env.EVENTS.getByName("main").tick(), env.BRIDGE.getByName("napcat").tick(), env.REGISTRY.getByName("main").opsTick(), finishCuaSetup(env),
      new Date(now).getUTCMinutes() === 0 ? cleanupTemporaryObjects(env.ASSETS, now) : undefined]);
  },
  [MAINTENANCE_CRON]: runMaintenance,
};
export default {
  email: receiveMail,
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url), path = url.pathname;
    if (request.method === "GET" && ["/admin/github/oauth/callback", "/admin/github/callback"].includes(path)) {
      const nonce = crypto.randomUUID();
      const payload = JSON.stringify({ state: url.searchParams.get("state")?.slice(0, 100) ?? "", code: url.searchParams.get("error") ? "" : url.searchParams.get("code")?.slice(0, 512) ?? "" }).replace(/</g, "\\u003c");
      const script = path.endsWith("/oauth/callback") ? `sessionStorage.setItem('github-oauth-result',${JSON.stringify(payload)});` : "";
      return new Response(`<!doctype html><meta charset=utf-8><title>GitHub</title><script nonce='${nonce}'>history.replaceState(null,'','/admin');${script}location.replace('/admin');</script>`,
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'` } });
    }
    if (request.method === "GET" && path === "/healthz") return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    if (path.startsWith("/_internal/layerfs/")) return (await handleLayerfsGateway(request, env, ctx)) ?? new Response("not found", { status: 404 });
    if (path.startsWith("/cua/join/")) return devicePairing(request, env);
    const media = await handleMediaRequest(request, { bucket: env.ASSETS, authenticateAdmin: req => authenticatedAdmin(req, env.ADMIN_TOKEN) });
    if (media) return media;
    const transfer = await handleR2TransferRequest(request, env, ctx);
    if (transfer) return transfer;
    if (request.method === "POST" && path === "/github/webhook") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const res = await Promise.race([
          (async () => { if (!githubAppConfigured(env)) throw new WebhookError(503, "unconfigured"); return env.EVENTS.getByName("main").receiveGitHub(await readWebhook(request, env.GITHUB_APP_WEBHOOK_SECRET)); })(),
          new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new WebhookError(503, "receipt_timeout")), 9000); }),
        ]);
        return Response.json({ status: res.code }, { status: res.status, headers: { "Cache-Control": "no-store" } });
      } catch (e) { return Response.json({ error: e instanceof WebhookError ? e.code : "receipt_unavailable" }, { status: e instanceof WebhookError ? e.status : 503, headers: { "Cache-Control": "no-store" } }); }
      finally { clearTimeout(timer); }
    }
    if (request.method === "POST" && path === "/gmail/pubsub") {
      const account = env.GMAIL_PUBSUB_SERVICE_ACCOUNT?.trim();
      if (!account || !await verifyPushToken(request.headers.get("Authorization"), publicOrigin(env.PUBLIC_ORIGIN) + "/gmail/pubsub", account)) return new Response("forbidden", { status: 403 });
      if (!await readPush(request)) return new Response("invalid push", { status: 400 });
      ctx?.waitUntil(env.EVENTS.getByName("main").notify("gmail"));
      return new Response(null, { status: 204 });
    }
    if (request.method === "GET" && path === "/oauth/client-metadata.json") {
      const origin = publicOrigin(env.PUBLIC_ORIGIN);
      return Response.json({ client_id: origin + "/oauth/client-metadata.json", client_name: "joule", client_uri: origin, redirect_uris: [origin + "/mcp/oauth/callback"],
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }, { headers: { "Cache-Control": "public, max-age=300" } });
    }
    if (request.method === "GET" && ["/mcp/oauth/start", "/mcp/oauth/callback"].includes(path)) {
      const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Type": "text/plain; charset=utf-8" };
      try {
        const reg = env.REGISTRY.getByName("main");
        if (path === "/mcp/oauth/start") return new Response(null, { status: 302, headers: { ...headers, Location: await reg.startLogin(url.searchParams.get("nonce") ?? "") } });
        return new Response("已登录 " + await reg.completeLogin(url.searchParams.get("state") ?? "", url.searchParams.has("error") ? "" : url.searchParams.get("code") ?? ""), { headers });
      } catch (e) { return new Response(oauthErrorCode(e), { status: 400, headers }); }
    }
    if (path === "/mcp/peer") return handlePeerMcpRequest(request, env);
    if (path === "/peer/watch" || path === "/peer/inbox" || path.startsWith("/peer/inbox/")) return handlePeerInboxRequest(request, env);
    const rev = /^\/mcp\/reverse\/([A-Za-z][A-Za-z0-9_-]{0,63})$/.exec(path);
    if (rev && request.method === "GET") return registerReverse(request, env, rev[1]!, ctx);
    if (request.method === "GET" && path === "/onebot") return await authenticated(request, env.NAPCAT_TOKEN, true) ? env.BRIDGE.getByName("napcat").fetch(request) : new Response("unauthorized", { status: 401 });
    if (path === "/admin" || path.startsWith("/admin/")) return handleAdmin(request, env, ctx);
    return new Response("not found", { status: 404 });
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const job = CRONS[controller.cron];
    if (job) ctx.waitUntil(job(env, controller.scheduledTime, ctx));
  },
} satisfies ExportedHandler<Env>;
