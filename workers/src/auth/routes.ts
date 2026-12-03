import { isQqConversationScope } from "../shared/qq-scope";
import { GrantInput } from "../mcp/policy";
import { Type } from "typebox";
import type { AdminContext, AdminRoute } from "../admin/routes";
import { adminJson as json, HttpError, readAdminBody } from "../admin/http";
import { Check } from "typebox/value";
import { threadView } from "../admin/read-views";
import { ownerIds } from "../policy";
import { GrantInputSchema, GrantRevokeSchema } from "./grants";
import { CuaCapsInput, CuaGrantInput, CuaDeviceGrantInput } from "../cua/contracts";
import { SkillGroupSchema, SkillNameSchema } from "../skill-runtime/manifest";
import { McpServerId, PermissionManagement } from "./management";

function scope(ctx: AdminContext) {
  const value = ctx.url.searchParams.get("scope");
  if (value !== "owner" && !isQqConversationScope(value)) throw new Error("mcp_policy:invalid");
  return value;
}

const mcpRoute = (handler: AdminRoute["handle"]): AdminRoute["handle"] => async ctx => {
  try { return await handler(ctx); }
  catch (error) {
   if (error instanceof HttpError) return json({ error: "invalid" }, 400);
   const code = error instanceof Error ? /^mcp_policy:(invalid|not_found|conflict|denied)$/.exec(error.message)?.[1] : undefined;
   if (code) return json({ error: code }, code === "conflict" ? 409 : code === "not_found" ? 404 : code === "denied" ? 403 : 400);
   throw error;
  }
};

function userGrantRoute(handle: AdminRoute["handle"]): AdminRoute["handle"] {
  return async ctx => {
    try { return await handle(ctx); }
    catch (error) { return json({error: error instanceof Error ? error.message : "invalid_request"}, 400); }
  };
}

const strict = { additionalProperties: false } as const;

function mapSkillRuntimeError(error: unknown): never {
  const code = error instanceof Error ? error.message : "";
  if (code === "skill_not_found") throw new HttpError(404, "skill_not_found");
  if (/^(invalid_skill|skill_invalid_grant|skill_grant_limit)$/.test(code)) {
    throw new HttpError(400, code);
  }
  throw error;
}

export const PERMISSION_ROUTES: AdminRoute[] = [
  { method: "GET", path: "/admin/grants", handle: async ({env}) => json({grants: await new PermissionManagement(env).listUsers()}) },
  { method: "POST", path: "/admin/grants", handle: userGrantRoute(async ({env, request}) => {
    const owner = ownerIds(env)[0];
    if (!owner) return json({error: "owner_required"}, 403);
    const input = await readAdminBody(request, GrantInputSchema, {maxBytes: 1048576});
    return json(await new PermissionManagement(env).apply({action: "set_user", input}, "qq:" + owner));
  }) },
  { method: "POST", path: "/admin/grants/revoke", handle: userGrantRoute(async ({env, request}) => {
    const owner = ownerIds(env)[0];
    if (!owner) return json({error: "owner_required"}, 403);
    const input = await readAdminBody(request, GrantRevokeSchema, {maxBytes: 1048576});
    return json(await new PermissionManagement(env).apply({action: "revoke_user", input}, "qq:" + owner));
  }) },
  { method: "GET", path: "/admin/permissions", handle: async ({env, url}) => {
    const user = url.searchParams.get("user") ?? "";
    try {
      const result = await new PermissionManagement(env).inspect(user, url.searchParams.get("scope") ?? undefined);
      return json(result.permissions);
    } catch (error) {
      if (error instanceof Error && error.message === "invalid_subject") throw new HttpError(400, "invalid_subject");
      throw error;
    }
  } },
  { method: 'GET', path: '/admin/cua/grants', handle: async ({ env }) => json(await env.REGISTRY.getByName('main').cuaGrantsList()) },
  { method: "PUT", path: "/admin/cua/grants", handle: async ({env, request}) =>
    json(await new PermissionManagement(env).apply({ action: "set_devices", input: await readAdminBody(request, CuaGrantInput, { maxBytes: 32768 }) })) },
  { method: "PUT", path: "/admin/cua/capabilities", handle: async ({env, request}) =>
    json(await new PermissionManagement(env).apply({ action: "set_android_caps", input: await readAdminBody(request, CuaCapsInput, { maxBytes: 4096 }) })) },
  { method: "PUT", path: "/admin/cua/device-grants", handle: async ({env, request}) =>
    json(await new PermissionManagement(env).apply({ action: "set_device_scopes", input: await readAdminBody(request, CuaDeviceGrantInput, { maxBytes: 32768 }) })) },
  {
    method: "PUT",
    path: /^\/admin\/skill-runtime\/(?<name>[^/]{1,128})\/grants$/,
    handle: async ({ env, params, request }) => {
      if (!Check(SkillNameSchema, params.name)) throw new HttpError(400, "invalid_skill");
      const body = await readAdminBody(request, Type.Object({
        group: SkillGroupSchema,
        enabled: Type.Boolean(),
      }, strict));
      try {
        return json(await new PermissionManagement(env).apply({ action: "set_skill", input: {skill: params.name, scope: body.group, enabled: body.enabled} }));
      } catch (error) {
        mapSkillRuntimeError(error);
      }
    },
  },
  { method: "GET", path: "/admin/mcp/access", handle: mcpRoute(async ctx => {
   const target = scope(ctx), server = ctx.url.searchParams.get("server") ?? "";
   if (!Check(McpServerId, server)) throw new Error("mcp_policy:invalid");
   return json({ grant: await threadView(ctx.env, target).mcpAccess(target, server) });
  }) },
  { method: "PUT", path: "/admin/mcp/access", handle: mcpRoute(async ctx => {
   const target = scope(ctx);
   const schema = Type.Object({ server: McpServerId, expected: Type.String({ minLength: 1, maxLength: 64 }),
    input: GrantInput }, { additionalProperties: false });
   const value = await readAdminBody(ctx.request, schema);
   return json(await new PermissionManagement(ctx.env).apply({ action: "set_mcp", input: {scope: target, ...value} }));
  }) },
  { method: "GET", path: "/admin/mcp/approvals", handle: mcpRoute(async ctx => {
   const target = scope(ctx); return json({ approvals: await threadView(ctx.env, target).mcpApprovals(target) });
  }) },
  { method: "POST", path: /^\/admin\/mcp\/approvals\/(?<id>[a-f0-9]{64})\/(?<decision>approve|reject)$/, handle: mcpRoute(async ctx => {
   const target = scope(ctx); return json(await ctx.env.THREAD.getByName(target).mcpReviewApproval(target, ctx.params.id!, ctx.params.decision === "approve" ? "approve" : "reject"));
  }) },
];
