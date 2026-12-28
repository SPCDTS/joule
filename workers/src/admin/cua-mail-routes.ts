import { Type } from "typebox";
import { Check } from "typebox/value";
import { cuaDirectory } from "../cua/discovery";
import { CloudflareCallback } from "../cloudflare/cloudflare";
import { androidCapability, AndroidDeviceDeleteInput, AndroidDevicePutInput } from "../cua/android";
import { CuaNameInput, CuaSetupInput, deviceAlias } from "../cua/contracts";
import { issuePairing } from "../cua/pairing";
import { readMail, readRawMail } from "../mail/messages";
import { LocalPart, SendDraft } from "../mail/model";
import { connectionDigest, MCP_CONFIG, publicOrigin } from "../mcp/config";
import { manageMcp, mcpChange, McpManageInput, setupFailure } from "../mcp/index";
import { AGENT_PEER_ID_PATTERN, AgentPeerCreateSchema, AgentPeerError, AgentPeerUpdateSchema } from "../mcp/peers";
import { McpConnection, safeError } from "../mcp/transport";
import { adminJson as json, API_HEADERS, HttpError, readAdminBody, readAdminJson } from "../shared/http";
import { SkillNameSchema } from "../skills";
import type { AdminRoute } from "./read-views";

const ANDROID_SPACE = "android:[a-z0-9][a-z0-9-]{0,47}";
const MAIL_STATUSES: Record<string, number> = {
  mail_invalid: 400, mail_invalid_reply: 400, mail_address_taken: 409, mail_key_conflict: 409,
  mail_route_unavailable: 502, mail_unconfigured: 503, mail_route_permission: 403, mail_archive_unavailable: 503, mail_address_too_long: 400,
};
async function mailResponse(work: () => Promise<Response>) {
  try { return await work(); }
  catch (e) { if (e instanceof Error && Object.hasOwn(MAIL_STATUSES, e.message)) throw new HttpError(MAIL_STATUSES[e.message]!, e.message); throw e; }
}
async function mcpSetup(work: () => Promise<Response>) {
  try { return await work(); }
  catch (e) { if (e instanceof HttpError) return json({ error: "invalid" }, 400); const code = setupFailure(e); return json({ error: code }, code === "conflict" ? 409 : 400); }
}
async function peerOp(work: () => Promise<Response>) {
  try { return await work(); }
  catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    if (e instanceof AgentPeerError || (e instanceof Error && e.message.startsWith("agent_peer:"))) {
      const code = e instanceof AgentPeerError ? e.code : e.message.slice("agent_peer:".length);
      return json({ error: code }, code === "not_found" ? 404 : code === "conflict" ? 409 : 400);
    }
    throw e;
  }
}
async function cfOp(work: () => Promise<unknown>) {
  try { return json(await work()); }
  catch (e) { const c = e instanceof Error && /^device_[a-z_]+$/.test(e.message) ? e.message : "device_operation_failed"; return json({ error: c }, e instanceof HttpError ? e.status : c.endsWith("_denied") ? 403 : 400); }
}

export const CUA_MAIL_ROUTES: AdminRoute[] = [
  { method: "GET", path: "/admin/mcp/servers", handle: async ({ env }) => {
    const records = await env.REGISTRY.getByName("main").mcpServersList();
    return json({ servers: await Promise.all(records.map(async r => {
      const slimmed = { ...r, discovered: r.discovered ? r.discovered.map(t => ({ name: t.name })) : null };
      return r.server.transport.kind !== "reverse-websocket" || !r.credentialSet ? slimmed
        : { ...slimmed, online: await env.BRIDGE.getByName("mcp-reverse:" + connectionDigest(r.server)).reverseOnline().catch(() => undefined) };
    })) });
  } },
  { method: "POST", path: "/admin/mcp/manage", handle: ({ env, request }) => mcpSetup(async () => {
    const input = await readAdminBody(request, McpManageInput), result = await manageMcp(env, input);
    if ("error" in result) return json(result, 400);
    const change = mcpChange(input);
    if (change) await env.THREAD.getByName("owner").recordMcpChange(change);
    if (input.action === "activate") await env.THREAD.getByName("owner").refreshMcp();
    return json(result);
  }) },
  { method: "PUT", path: /^\/admin\/mcp\/servers\/(?<id>[A-Za-z][A-Za-z0-9_-]{0,63})\/credentials$/, handle: ({ env, request, params }) => mcpSetup(async () => {
    const input = await readAdminBody(request, Type.Object({ expectedRevision: Type.String({ minLength: 1, maxLength: 64 }), headers: Type.Record(Type.String(), Type.String()) }, { additionalProperties: false }));
    const result = await env.REGISTRY.getByName("main").mcpCredentialPut(params.id!, input.expectedRevision, input.headers);
    await env.THREAD.getByName("owner").recordMcpChange({ action: "credentials", server: params.id! });
    return json(result);
  }) },
  { method: "GET", path: "/admin/agent-peers", handle: async ({ env }) => json(await env.REGISTRY.getByName("main").agentPeersList()) },
  { method: "POST", path: "/admin/agent-peers", handle: ({ env, request }) => peerOp(async () => {
    const input = await readAdminBody(request, AgentPeerCreateSchema, { maxBytes: 4096 });
    return json(await env.REGISTRY.getByName("main").agentPeerCreate(input), 201);
  }) },
  { method: "PATCH", path: new RegExp(`^/admin/agent-peers/(?<id>${AGENT_PEER_ID_PATTERN.slice(1, -1)})$`), handle: ({ env, request, params }) => peerOp(async () => {
    const input = await readAdminBody(request, AgentPeerUpdateSchema, { maxBytes: 4096 });
    return json(await env.REGISTRY.getByName("main").agentPeerUpdate(params.id!, input));
  }) },
  { method: "DELETE", path: new RegExp(`^/admin/agent-peers/(?<id>${AGENT_PEER_ID_PATTERN.slice(1, -1)})$`), handle: ({ env, params }) => peerOp(async () => {
    return json(await env.REGISTRY.getByName("main").agentPeerDelete(params.id!));
  }) },

  { method: "POST", path: "/admin/cua/pair", handle: ({ env }) => issuePairing(env) },
  { method: "PUT", path: "/admin/cua/setup", handle: async ({ env, request }) => {
    const { token } = await readAdminBody(request, CuaSetupInput, { maxBytes: 1024 });
    try {
      if ((await env.REGISTRY.getByName("main").cuaSetup(token)).created) await env.THREAD.getByName("owner").recordMcpChange({ action: "credentials", server: "cua" });
      return json({ saved: true });
    } catch (e) { if (setupFailure(e) === "conflict") throw new HttpError(409, "conflict"); throw e; }
  } },
  { method: "PUT", path: "/admin/cua/android/devices", handle: async ({ env, request }) => {
    const res = await env.REGISTRY.getByName("main").cuaAndroidPut(await readAdminBody(request, AndroidDevicePutInput, { maxBytes: 16384 }));
    if (res.status !== "ok") throw new HttpError(res.status === "conflict" ? 409 : res.status === "unconfigured" ? 503 : 400, res.status);
    return json({ device: res.device });
  } },
  { method: "DELETE", path: new RegExp(`^/admin/cua/android/devices/(?<space>${ANDROID_SPACE})$`), handle: async ({ env, params, request }) => {
    const { expectedRevision } = await readAdminBody(request, AndroidDeviceDeleteInput, { maxBytes: 1024 });
    const { status } = await env.REGISTRY.getByName("main").cuaAndroidRemove(params.space!, expectedRevision);
    if (status === "not_found" || status === "conflict") throw new HttpError(status === "not_found" ? 404 : 409, status);
    return json({ removed: true });
  } },
  { method: "POST", path: new RegExp(`^/admin/cua/android/devices/(?<space>${ANDROID_SPACE})/test$`), handle: async ({ env, params }) => {
    const server = await env.REGISTRY.getByName("main").cuaAndroidServer(params.space!);
    if (!server) throw new HttpError(404, "not_found");
    const signal = AbortSignal.timeout(MCP_CONFIG.limits.connectMs);
    let conn: McpConnection | undefined;
    try {
      conn = await McpConnection.open(server, env, MCP_CONFIG.limits, signal, () => {});
      const tools = await conn.listTools(signal), byCap = { screen: 0, interaction: 0, sensitive: 0 };
      let supportedTools = 0;
      for (const t of tools) { const cap = androidCapability(t.name); if (cap) { byCap[cap]++; supportedTools++; } }
      await env.REGISTRY.getByName("main").cuaDriverCatalogSave("android", params.space!, tools).catch(() => {});
      return json({ ok: true, totalTools: tools.length, supportedTools, byCap });
    } catch (e) { return json({ ok: false, code: safeError(e).code }); }
    finally { await conn?.close(); }
  } },
  { method: "POST", path: new RegExp(`^/admin/cua/android/devices/(?<space>${ANDROID_SPACE})/oauth/start$`), handle: async ({ env, params }) => {
    const res = await env.REGISTRY.getByName("main").cuaAndroidOAuthStart(params.space!);
    return res.ok ? json({ url: res.url }) : json({ error: res.error }, res.error === "not_found" ? 404 : res.error === "unconfigured" || res.error === "unavailable" ? 503 : 400);
  } },
  { method: "GET", path: "/admin/cua/devices", handle: async ({ env }) => {
    const registry = env.REGISTRY.getByName("main");
    const [revision, setup, androidDevices] = await Promise.all([
      registry.cuaRevision(), registry.cuaSetupState(), registry.cuaAndroidList(),
    ]);
    const view = await cuaDirectory(env);
    const names: Record<string, string> = await registry.cuaNames([...view.devices.map(r => r.id), ...androidDevices.map(d => d.space)], view.revision);
    const bridgeUrl = new URL("/mcp/reverse/cua", publicOrigin(env.PUBLIC_ORIGIN));
    bridgeUrl.protocol = "wss:";
    const desktopCards = view.devices.map(r => { const alias = deviceAlias(names, r.id); return { ...r, defaultName: r.name, alias, name: alias ?? r.name }; });
    const androidCards = androidDevices.map(d => {
      const alias = deviceAlias(names, d.space);
      return { id: d.space, name: alias ?? d.name, defaultName: d.name, alias, os: "android", status: d.ready ? "ready" : !d.enabled ? "disabled" : "auth_required",
        arc: { url: d.url, auth: d.auth, ...(d.scope ? { scope: d.scope } : {}), enabled: d.enabled, revision: d.revision, credentialSet: d.credentialSet, ready: d.ready, ...(d.oauthStatus ? { oauthStatus: d.oauthStatus } : {}) } };
    });
    return json({ setup, bridgeUrl: bridgeUrl.href, configured: view.configured, enabled: view.enabled, online: view.online, available: view.available || androidDevices.some(d => d.enabled),
      error: view.error, tools: view.tools, revision, devices: [...desktopCards, ...androidCards] });
  } },
  { method: "PUT", path: "/admin/cua/name", handle: async ({ env, request }) => {
    const input = await readAdminBody(request, CuaNameInput, { maxBytes: 2048 }), registry = env.REGISTRY.getByName("main");
    let rev: string;
    if (input.space.startsWith("android:")) {
      const dev = await registry.cuaAndroidGet(input.space);
      if (!dev || !dev.enabled) throw new HttpError(400, "unknown_space");
      rev = dev.revision;
    } else {
      const view = await cuaDirectory(env);
      if (!view.available || !view.revision) throw new HttpError(503, "cua_directory_unavailable");
      if (!view.devices.some(d => d.id === input.space)) throw new HttpError(400, "unknown_space");
      rev = view.revision;
    }
    const res = await registry.cuaRename(input, rev);
    if (res.status !== "ok") throw new HttpError(res.status === "conflict" ? 409 : 400, res.status);
    return json({ name: res.name });
  } },

  { method: "GET", path: "/admin/skill-runtime", handle: async ({ env }) => {
    const overview = await env.REGISTRY.getByName("main").skillRuntimeAdminOverview();
    const skills = await Promise.all(overview.map(async item => {
      try { return { ...item, state: await env.SANDBOX.getByName("skill-state:" + item.skill).skillStateList(item.skill) }; }
      catch { return { ...item, state: { error: "unavailable" as const } }; }
    }));
    return json({ skills });
  } },
  { method: "POST", path: /^\/admin\/skill-runtime\/(?<name>[^/]{1,128})\/state\/clear$/, handle: async ({ env, params }) => {
    if (!Check(SkillNameSchema, params.name)) throw new HttpError(400, "invalid_skill");
    await env.SANDBOX.getByName("skill-state:" + params.name).skillStateClear(params.name!);
    return json({ skill: params.name, cleared: true });
  } },

  { method: "GET", path: "/admin/cloudflare", handle: async ({ env }) => json(await env.REGISTRY.getByName("main").cloudflareStatus()) },
  { method: "GET", path: "/admin/cloudflare/changes", handle: ({ env }) => cfOp(() => env.REGISTRY.getByName("main").cloudflareChanges()) },
  { method: "POST", path: /^\/admin\/cloudflare\/changes\/(?<id>[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/(?<decision>approve|reject)$/, handle: ({ env, params }) =>
    cfOp(() => env.REGISTRY.getByName("main").cloudflareReview(params.id!, params.decision === "approve")) },
  { method: "POST", path: "/admin/cloudflare/start", handle: ({ env }) => cfOp(() => env.REGISTRY.getByName("main").cloudflareStart()) },
  { method: "GET", path: "/admin/devices/cloudflare/callback", public: true, handle: async ({ url }) => {
    const state = url.searchParams.get("state"), code = url.searchParams.get("code");
    const result = Check(CloudflareCallback, { state, code }) && !url.searchParams.has("error") ? new URLSearchParams({ state: state!, code: code! }) : new URLSearchParams({ error: "denied" });
    return new Response(null, { status: 303, headers: { ...API_HEADERS, Location: "/admin/#cloudflare?" + result } });
  } },
  { method: "POST", path: "/admin/cloudflare/complete", handle: ({ env, request }) => cfOp(async () => {
    const value = await readAdminJson(request, { maxBytes: 12000 });
    if (!Check(CloudflareCallback, value)) throw new Error("device_oauth_state");
    return env.REGISTRY.getByName("main").cloudflareComplete(value.state, value.code);
  }) },

  { method: "GET", path: "/admin/mailboxes", handle: async ({ env }) => json(await env.EVENTS.getByName("main").mailSettings()) },
  { method: "POST", path: "/admin/mailboxes", handle: async ({ env, request }) => {
    const { local } = await readAdminBody(request, Type.Object({ local: LocalPart }, { additionalProperties: false }), { maxBytes: 512 });
    return mailResponse(async () => json({ address: await env.EVENTS.getByName("main").createMailbox(local) }));
  } },
  { method: "GET", path: "/admin/mail/messages", handle: async ({ env, url }) => {
    const box = url.searchParams.get("mailbox"), cursor = url.searchParams.get("before"), before = cursor === null ? undefined : Number(cursor);
    if (!box || box.length > 254 || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) throw new HttpError(400, "mail_invalid");
    return json(await env.EVENTS.getByName("main").mailList(box, before));
  } },
  { method: "GET", path: /^\/admin\/mail\/messages\/(?<id>[a-f0-9]{64})$/, handle: ({ env, params }) => mailResponse(async () => {
    const detail = await readMail(env, params.id!);
    if (!detail) throw new HttpError(404, "mail_missing");
    return json(detail);
  }) },
  { method: "GET", path: /^\/admin\/mail\/messages\/(?<id>[a-f0-9]{64})\/raw$/, handle: ({ env, params }) => mailResponse(async () => {
    if (!await env.EVENTS.getByName("main").mailMessage(params.id!)) throw new HttpError(404, "mail_missing");
    const file = await readRawMail(env, params.id!);
    return new Response(file.body, { headers: { ...API_HEADERS, "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${params.id}.eml"`, "Content-Security-Policy": "sandbox" } });
  }) },
  { method: "POST", path: "/admin/mail/send", handle: async ({ env, request }) => {
    const draft = await readAdminBody(request, SendDraft, { maxBytes: 420_000 });
    return mailResponse(async () => json(await env.EVENTS.getByName("main").sendMail(draft)));
  } },
];
