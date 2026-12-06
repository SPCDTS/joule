import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { ownerIds } from "../policy";
import { QqConversationScope } from "../shared/qq-scope";
import { sha256Hex } from "../shared/hash";

const strict = { additionalProperties: false }, GrantCapSchema = Type.Union([Type.Literal("send"), Type.Literal("schedule"), Type.Literal("workspace")]);
export const UserSchema = Type.String({ pattern: "^qq:[1-9][0-9]{0,19}$" });
const TargetSchema = Type.String({ pattern: "^qq:(group|private):[1-9][0-9]{0,19}$" });
export const GrantInputSchema = Type.Object({
  user: UserSchema, caps: Type.Array(GrantCapSchema, { minItems: 1, maxItems: 3, uniqueItems: true }),
  targets: Type.Optional(Type.Array(TargetSchema, { maxItems: 200, uniqueItems: true })),
  scopes: Type.Optional(Type.Array(QqConversationScope, { maxItems: 200, uniqueItems: true })),
  expires_in_hours: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 876000 })),
}, strict);
export const GrantRevokeSchema = Type.Object({ user: UserSchema, caps: Type.Optional(Type.Array(GrantCapSchema, { minItems: 1, maxItems: 3, uniqueItems: true })) }, strict);
const GrantSchema = Type.Object({
  user: UserSchema, caps: Type.Array(GrantCapSchema, { minItems: 1, maxItems: 3, uniqueItems: true }),
  targets: Type.Array(TargetSchema, { maxItems: 200, uniqueItems: true }), scopes: Type.Optional(Type.Array(QqConversationScope, { maxItems: 200, uniqueItems: true })),
  expires_at: Type.Optional(Type.Integer({ minimum: 0 })), workspace_epoch: Type.Optional(Type.String()), granted_by: UserSchema,
  created_at: Type.Integer({ minimum: 0 }), updated_at: Type.Integer({ minimum: 0 }),
}, strict);
export type Grant = Static<typeof GrantSchema>;
export type GrantAccess = { user: string; cap: Static<typeof GrantCapSchema>; scope: string; target?: string };
export const digest = (value: unknown) => sha256Hex(JSON.stringify(value));
const hasPrivateWorkspace = (g: Grant, now = Date.now()) => g.caps.includes("workspace") && (g.expires_at === undefined || g.expires_at > now) && (!g.scopes || g.scopes.includes("private:" + g.user.slice(3)));

export class GrantStore {
  constructor(private readonly storage: DurableObjectStorage, private readonly env: { QQ_OWNER?: string }) {
    storage.sql.exec("CREATE TABLE IF NOT EXISTS grants (user TEXT PRIMARY KEY, value TEXT, revision INTEGER NOT NULL);");
  }
  list(user?: string, now = Date.now()): (Grant & { expired: boolean; revision: number })[] {
    const sql = "SELECT value,revision FROM grants WHERE value IS NOT NULL" + (user === undefined ? " ORDER BY user" : " AND user=?");
    const rows = user === undefined ? this.storage.sql.exec<{ value: string; revision: number }>(sql) : this.storage.sql.exec<{ value: string; revision: number }>(sql, user);
    return rows.toArray().map(row => { const v: unknown = JSON.parse(row.value); if (!Check(GrantSchema, v)) throw new Error("invalid_stored_grant"); return { ...v, revision: row.revision, expired: v.expires_at !== undefined && v.expires_at <= now }; });
  }
  privateWorkspaceScopes(now = Date.now()): string[] {
    return this.storage.sql.exec<{ user: string }>("SELECT user FROM grants WHERE json_type(value,'$.workspace_epoch')='text' AND (json_extract(value,'$.expires_at') IS NULL OR json_extract(value,'$.expires_at')>?)", now).toArray().map(r => "private:" + r.user.slice(3));
  }
  private get(user: string): Grant | undefined {
    const row = this.storage.sql.exec<{ value: string }>("SELECT value FROM grants WHERE user=? AND value IS NOT NULL", user).toArray()[0];
    if (!row) return;
    const value: unknown = JSON.parse(row.value); if (!Check(GrantSchema, value)) throw new Error("invalid_stored_grant"); return value;
  }
  workspaceEpoch(user: string, scope: string, now = Date.now()): string | undefined {
    if (!Check(UserSchema, user) || scope !== "private:" + user.slice(3)) return;
    const grant = this.get(user);
    return grant && hasPrivateWorkspace(grant, now) ? grant.workspace_epoch : undefined;
  }
  put(input: unknown, actor: string, now = Date.now()): Grant {
    if (!Check(GrantInputSchema, input)) throw new Error("invalid_grant");
    if (!Check(UserSchema, actor)) throw new Error("invalid_actor");
    const before = this.get(input.user);
    const grant: Grant = {
      user: input.user, caps: input.caps, targets: input.targets ?? [], ...(input.scopes ? { scopes: input.scopes } : {}),
      ...(input.expires_in_hours === undefined ? {} : { expires_at: now + Math.ceil(input.expires_in_hours * 3600000) }),
      granted_by: actor, created_at: before?.created_at ?? now, updated_at: now,
    };
    if (hasPrivateWorkspace(grant, now)) grant.workspace_epoch = (before && hasPrivateWorkspace(before, now) ? before.workspace_epoch : undefined) ?? crypto.randomUUID();
    this.save(grant);
    return grant;
  }
  revoke(input: unknown, now = Date.now()): Grant | null {
    if (!Check(GrantRevokeSchema, input)) throw new Error("invalid_revoke");
    const before = this.get(input.user), caps = input.caps ? before?.caps.filter(c => !input.caps?.includes(c)) ?? [] : [];
    if (before && caps.length) { const after = { ...before, caps, updated_at: now }; if (!caps.includes("workspace")) delete after.workspace_epoch; this.save(after); return after; }
    this.storage.sql.exec("INSERT INTO grants(user,value,revision) VALUES (?,NULL,1) ON CONFLICT(user) DO UPDATE SET value=NULL,revision=revision+1", input.user);
    return null;
  }
  canAccess(input: GrantAccess, now = Date.now()): boolean {
    if (!Check(UserSchema, input.user) || !Check(GrantCapSchema, input.cap) || !Check(QqConversationScope, input.scope)) return false;
    if (input.cap === "workspace") return !!this.workspaceEpoch(input.user, input.scope, now);
    if (ownerIds(this.env).includes(input.user.slice(3))) return true;
    const grant = this.get(input.user);
    if (!grant || grant.expires_at !== undefined && grant.expires_at <= now) return false;
    return grant.caps.includes(input.cap) && (!grant.scopes || grant.scopes.includes(input.scope)) && (input.cap !== "send" || input.target !== undefined && grant.targets.includes(input.target));
  }
  private save(grant: Grant): void { this.storage.sql.exec("INSERT INTO grants(user,value,revision) VALUES (?,?,1) ON CONFLICT(user) DO UPDATE SET value=excluded.value,revision=revision+1", grant.user, JSON.stringify(grant)); }
}
