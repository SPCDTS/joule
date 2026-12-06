import { Check } from "typebox/value";
import { Type, type Static } from "typebox";
import type { Env } from "../env";
import { ownerIds } from "../policy";
import { isQqConversationScope, QqConversationScope } from "../shared/qq-scope";
import { UserSchema, GrantInputSchema, GrantRevokeSchema } from "./grants";
import { cuaDirectory, setCuaScopeGrants, setCuaScopeCaps, setDeviceScopes } from "./devices";
import { GrantInput as McpGrantInput } from "../mcp/policy";
import { CuaCapsInput, CuaGrantInput, CuaDeviceGrantInput } from "../cua/contracts";
import { SkillNameSchema } from "../skill-runtime/grants";

const strict = { additionalProperties: false };
export const McpServerId = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" });
export const PermissionChange = Type.Union([
  Type.Object({ action: Type.Literal("set_user"), input: GrantInputSchema }, strict),
  Type.Object({ action: Type.Literal("revoke_user"), input: GrantRevokeSchema }, strict),
  Type.Object({ action: Type.Literal("set_devices"), input: CuaGrantInput }, strict),
  Type.Object({ action: Type.Literal("set_device_scopes"), input: CuaDeviceGrantInput }, strict),
  Type.Object({ action: Type.Literal("set_android_caps"), input: CuaCapsInput }, strict),
  Type.Object({ action: Type.Literal("set_mcp"), input: Type.Object({ scope: QqConversationScope, server: McpServerId, expected: Type.String({ minLength: 1, maxLength: 64 }), input: McpGrantInput }, strict) }, strict),
  Type.Object({ action: Type.Literal("set_skill"), input: Type.Object({ scope: QqConversationScope, skill: SkillNameSchema, enabled: Type.Boolean() }, strict) }, strict),
]);
export class PermissionManagement {
  private readonly registry;
  constructor(private readonly env: Env) { this.registry = env.REGISTRY.getByName("main"); }
  listUsers(user?: string) { return this.registry.grantsList(user); }
  async apply(change: Static<typeof PermissionChange>, actor?: string) {
    if (change.action === "set_user" || change.action === "revoke_user") {
      if (!actor) throw new Error("owner_required");
      return change.action === "set_user" ? this.registry.grantPut(change.input, actor) : this.registry.grantRevoke(change.input, actor);
    }
    if (change.action === "set_devices") return setCuaScopeGrants(this.env, change.input);
    if (change.action === "set_device_scopes") return setDeviceScopes(this.env, change.input);
    if (change.action === "set_android_caps") return setCuaScopeCaps(this.env, change.input);
    if (change.action === "set_mcp") return this.env.THREAD.getByName(change.input.scope).mcpSetAccess(change.input.scope, change.input.server, change.input.input, change.input.expected);
    return this.registry.skillRuntimeGrant(change.input.skill, change.input.scope, change.input.enabled);
  }
  async mcpDirectory(scope: string, server?: string) {
    const services = (await this.registry.mcpPermissionCatalog()).filter(s => s.enabled && (!server || s.server === server));
    return { services, grant: server ? await this.env.THREAD.getByName(scope).mcpGrant(scope, server) : undefined };
  }
  async deviceDirectory(scope: string) {
    const [state, desktop, android] = await Promise.all([this.registry.cuaGrantsList(scope), cuaDirectory(this.env), this.registry.cuaAndroidList()]);
    return { revision: state.revision, grant: state.grants[0] ?? null, desktopAvailable: desktop.available,
      devices: [...desktop.devices.map(d => ({ id: d.id, name: d.name })), ...android.filter(d => d.enabled && d.ready).map(d => ({ id: d.space, name: d.name }))] };
  }
  async inspect(user: string, scope = "private:" + user.slice(3)) {
    if (!Check(UserSchema, user) || !isQqConversationScope(scope) || (scope.startsWith("private:") && scope !== "private:" + user.slice(3))) throw new Error("invalid_subject");
    const [grants, devices, skills, mcp, catalog] = await Promise.all([
      this.listUsers(user), this.registry.cuaGrantsList(scope), this.registry.skillRuntimeSnapshot(scope),
      this.env.THREAD.getByName(scope).mcpGrants(scope), this.registry.mcpPermissionCatalog(),
    ]);
    const actor = user.slice(3), now = Date.now(), isOwner = ownerIds(this.env).includes(actor), g0 = grants[0];
    const caps = g0 && !g0.expired && (!g0.scopes || g0.scopes.includes(scope)) ? g0.caps.filter(c => c !== "workspace" || scope === "private:" + actor) : [];
    const services = new Map(catalog.map(s => [s.server, s]));
    return { total: grants.length, grants, permissions: {
      user, scope, isOwner, caps, targets: caps.includes("send") ? g0!.targets : [], expiresAt: g0?.expires_at ?? null,
      devices: devices.grants.flatMap(g => g.spaces.map(id => ({ id, caps: g.capabilities?.[id] ?? [] }))), skills: skills.grants.map(g => g.skill),
      mcp: mcp.filter(g => g.server !== "cua" && (g.actors.includes(actor) || g.actors.includes("*")) && (g.tools.length || g.resourceAllow.length || g.environments?.length)).map(g => {
        const s = services.get(g.server), status = !s?.enabled ? "disabled" : g.expiresAt !== null && g.expiresAt <= now ? "expired" : g.serverRevision !== s.revision ? "stale" : "current";
        return { server: g.server, status, tools: g.tools, resources: g.resourceAllow, environments: g.environments ?? [],
          expiresAt: g.expiresAt, toolApproval: g.toolApproval ?? "none", environmentApproval: g.environmentApproval ?? "none" };
      }),
    } };
  }
}
