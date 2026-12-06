import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { connectionDigest, publicOrigin, setupUrl, type McpServerConfig, type OAuthServer } from "../mcp/config";
import { TokenVault } from "../shared/crypto";
import { sha256Hex } from "../shared/hash";

export const ANDROID_CAPABILITIES = Object.freeze(["screen", "interaction", "sensitive"] as const);
export type AndroidCapability = (typeof ANDROID_CAPABILITIES)[number];
const CAPABILITY_METHODS = new Map<string, AndroidCapability>();
for (const [cap, names] of [
  ["screen", "get_screen_state find_nodes wait_for_node get_node_details wait_for_idle"],
  ["interaction", "press_back press_home press_recents dismiss_keyboard tap long_press double_tap swipe scroll pinch click_node long_click_node tap_node scroll_to_node scroll_node"],
  ["sensitive", "get_clipboard set_clipboard open_notifications open_quick_settings perform_node_action custom_gesture type_append_text type_insert_text type_replace_text type_clear_text press_key list_storage_locations list_files read_file write_file append_file file_replace delete_file open_app list_apps close_app"],
] as const) for (const name of names.split(" ")) CAPABILITY_METHODS.set("android_" + name, cap);
export const androidCapability = (name: string): AndroidCapability | undefined => CAPABILITY_METHODS.get(name);

const AndroidSpaceId = Type.String({ pattern: "^android:[a-z0-9][a-z0-9-]{0,47}$" });
export function normalizeAndroidSpace(raw: string): string | undefined {
  const n = raw.trim().toLowerCase(), space = n.startsWith("android:") ? n : "android:" + n;
  return Check(AndroidSpaceId, space) ? space : undefined;
}
export const AndroidDevicePutInput = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 56, pattern: "^(?:android:)?[a-z0-9][a-z0-9-]{0,47}$" }),
  name: Type.Optional(Type.String({ maxLength: 64, pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028-\\u202e\\u2066-\\u2069]*$" })),
  url: Type.String({ minLength: 1, maxLength: 4096 }), auth: Type.Union([Type.Literal("token"), Type.Literal("oauth")]),
  token: Type.Optional(Type.String({ maxLength: 4096, pattern: "^[^\\r\\n]*$" })),
  scope: Type.Optional(Type.String({ maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f]*$" })),
  enabled: Type.Optional(Type.Boolean()), expectedRevision: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });
export type AndroidDevicePutInput = Static<typeof AndroidDevicePutInput>;
export const AndroidDeviceDeleteInput = Type.Object({ expectedRevision: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false });
export type AndroidDeviceDeleteInput = Static<typeof AndroidDeviceDeleteInput>;
export type AndroidDeviceConfig = { space: string; name: string; url: string; auth: "token" | "oauth"; scope?: string; enabled: boolean; revision: string; ready: boolean };
export type AndroidDeviceView = AndroidDeviceConfig & { credentialSet: boolean; oauthStatus?: "ok" | "needed" | "error" | "unconfigured" };

const ARC_SERVER_PREFIX = "cua-android:";
export const arcServerId = (space: string) => ARC_SERVER_PREFIX + space;
export const arcSpaceFromServerId = (id: string) => id.startsWith(ARC_SERVER_PREFIX) ? id.slice(ARC_SERVER_PREFIX.length) : undefined;
export function arcServerConfig(device: Pick<AndroidDeviceConfig, "space" | "url" | "auth" | "scope" | "enabled" | "revision">, origin: string): McpServerConfig {
  const space = normalizeAndroidSpace(device.space);
  if (!space) throw new Error("android_device_invalid");
  const accountId = "android-" + space.slice("android:".length);
  return {
    id: arcServerId(space), enabled: device.enabled, transport: { kind: "streamable-http", url: setupUrl(device.url), headers: {} },
    credential: device.auth === "oauth" ? { kind: "oauth", accountId, revision: device.revision, registration: "cimd", clientMetadataUrl: publicOrigin(origin) + "/oauth/client-metadata.json", ...(device.scope ? { scope: device.scope } : {}) } : { kind: "managed", accountId, revision: device.revision },
    access: { kind: "owner-private", revision: device.revision }, resourceAllow: [], tools: { allow: [], readOnly: [] }, replay: "unsafe",
  };
}
export const arcOAuthServer = (d: Pick<AndroidDeviceConfig, "space" | "url" | "auth" | "scope" | "enabled" | "revision">, origin: string): OAuthServer | undefined => d.auth === "oauth" ? arcServerConfig(d, origin) as OAuthServer : undefined;
export const CUA_ANDROID_BASE_TOOLS: Tool[] = [
  { name: "list_spaces", description: "列出已连接的桌面与 Android 设备。", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: "list_tools", description: "列出指定设备上的 Driver 工具。", inputSchema: { type: "object", properties: { space: { type: "string", minLength: 1, maxLength: 256 }, service: { type: "string", enum: ["driver"] }, name: { type: "string", maxLength: 128 } }, required: ["space", "service"], additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: "call_tool", description: "在指定设备上调用 Driver 工具。", inputSchema: { type: "object", properties: { space: { type: "string", minLength: 1, maxLength: 256 }, service: { type: "string", enum: ["driver"] }, tool: { type: "string", minLength: 1, maxLength: 128 }, arguments: { type: "object", additionalProperties: true } }, required: ["space", "service", "tool"], additionalProperties: false } },
];
export const virtualCuaServer = (revision: string, origin: string): McpServerConfig => ({
  id: "cua", enabled: true, transport: { kind: "streamable-http", url: publicOrigin(origin) + "/cua/virtual", headers: {} },
  credential: { kind: "none" }, access: { kind: "owner-private", revision }, resourceAllow: [],
  tools: { allow: ["list_spaces", "list_tools", "call_tool"], readOnly: ["list_spaces", "list_tools"] }, replay: "unsafe",
});

type DeviceRow = { space_id: string; name: string; url: string; auth: string; scope: string | null; enabled: number; revision: string; secret: string | null; updated_at: number };
type OAuthStateCheck = (server: OAuthServer) => Promise<"ok" | "needed" | "error" | "unconfigured">;
export class AndroidDeviceStore {
  constructor(private readonly storage: DurableObjectStorage, private readonly vault: TokenVault, private readonly origin: string) {}
  private get sql() { return this.storage.sql; }
  initialize() { this.sql.exec("CREATE TABLE IF NOT EXISTS cua_android_devices (space_id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, auth TEXT NOT NULL, scope TEXT, enabled INTEGER NOT NULL DEFAULT 1, revision TEXT NOT NULL, secret TEXT, updated_at INTEGER NOT NULL)"); }
  private row(space: string): DeviceRow | undefined { const n = normalizeAndroidSpace(space); return n ? this.sql.exec<DeviceRow>("SELECT * FROM cua_android_devices WHERE space_id=?", n).toArray()[0] : undefined; }
  private toConfig(row: DeviceRow): AndroidDeviceConfig {
    let ready = row.enabled === 1 && row.secret !== null;
    if (row.enabled === 1 && row.auth === "oauth") {
      const tok = this.sql.exec<{ refresh_token: string | null; expires_at: number | null }>("SELECT refresh_token, expires_at FROM mcp_oauth_tokens WHERE server_id=? AND account_id=? AND revision=?", arcServerId(row.space_id), "android-" + row.space_id.slice("android:".length), row.revision).toArray()[0];
      ready = !!tok && (tok.refresh_token !== null || tok.expires_at === null || tok.expires_at > Date.now());
    }
    return { space: row.space_id, name: row.name, url: row.url, auth: row.auth === "oauth" ? "oauth" : "token", ...(row.scope ? { scope: row.scope } : {}), enabled: row.enabled === 1, revision: row.revision, ready };
  }
  private bumpGrantsRevision() { this.sql.exec("UPDATE mcp_server_meta SET value=? WHERE key='cua_grants_revision'", crypto.randomUUID()); }
  listEnabledSync() {
    const devices = this.sql.exec<DeviceRow>("SELECT * FROM cua_android_devices WHERE enabled=1 ORDER BY space_id").toArray().map(r => this.toConfig(r));
    return { revision: devices.length ? sha256Hex(JSON.stringify(devices.map(d => [d.space, d.revision, d.url, d.auth, d.ready]))) : "empty", devices };
  }
  enabledRevisionSync(space: string) { const r = this.row(space); return r?.enabled === 1 ? r.revision : undefined; }
  list(oauthStatus: OAuthStateCheck) { return Promise.all(this.sql.exec<DeviceRow>("SELECT * FROM cua_android_devices ORDER BY space_id").toArray().map(r => this.toView(r, oauthStatus))); }
  async get(space: string, oauthStatus: OAuthStateCheck) { const r = this.row(space); return r ? this.toView(r, oauthStatus) : undefined; }
  oauthServer(space: string) { const r = this.row(space); return r ? arcOAuthServer(this.toConfig(r), this.origin) : undefined; }
  private async toView(row: DeviceRow, oauthStatus: OAuthStateCheck): Promise<AndroidDeviceView> {
    const config = this.toConfig(row), server = arcOAuthServer(config, this.origin), state = server ? await oauthStatus(server) : undefined;
    return { ...config, credentialSet: config.auth === "oauth" ? state === "ok" : row.secret !== null, ready: config.enabled && (config.auth === "oauth" ? state === "ok" : row.secret !== null), ...(state ? { oauthStatus: state } : {}) };
  }
  async put(input: unknown, oauthStatus: OAuthStateCheck): Promise<{ status: "ok"; device: AndroidDeviceView } | { status: "invalid" | "invalid_url" | "conflict" | "token_required" | "device_limit" | "unconfigured" }> {
    if (!Check(AndroidDevicePutInput, input)) return { status: "invalid" };
    const space = normalizeAndroidSpace(input.id);
    if (!space) return { status: "invalid" };
    let url: string;
    try { url = setupUrl(input.url); publicOrigin(this.origin); } catch { return { status: "invalid_url" }; }
    const existing = this.row(space), expected = input.expectedRevision ?? "absent";
    if ((existing?.revision ?? "absent") !== expected) return { status: "conflict" };
    if (!existing && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cua_android_devices").one().n >= 32) return { status: "device_limit" };
    const name = (input.name ?? "").trim() || space.slice("android:".length), enabled = input.enabled ?? true, scope = input.scope?.trim() || undefined, rawToken = input.token?.trim() || "";
    if (input.auth === "token" && !rawToken && (!existing || existing.auth !== "token" || existing.url !== url || existing.secret === null)) return { status: "token_required" };
    const rotate = !existing || existing.url !== url || existing.auth !== input.auth || (input.auth === "oauth" && (existing.scope ?? undefined) !== scope) || (input.auth === "token" && rawToken.length > 0);
    const revision = rotate ? crypto.randomUUID().replaceAll("-", "") : existing.revision, serverId = arcServerId(space);
    let secret: string | null = existing?.secret ?? null;
    if (input.auth === "oauth") secret = null;
    else if (rawToken.length > 0) {
      if (!this.vault.configured) return { status: "unconfigured" };
      secret = await this.vault.encrypt(JSON.stringify({ Authorization: "Bearer " + rawToken }), JSON.stringify([serverId, revision]));
    }
    const write = this.storage.transactionSync(() => {
      const latest = this.row(space);
      if ((latest?.revision ?? "absent") !== expected) return { status: "conflict" as const };
      if (!latest && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cua_android_devices").one().n >= 32) return { status: "device_limit" as const };
      this.sql.exec("INSERT INTO cua_android_devices(space_id, name, url, auth, scope, enabled, revision, secret, updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(space_id) DO UPDATE SET name=excluded.name, url=excluded.url, auth=excluded.auth, scope=excluded.scope, enabled=excluded.enabled, revision=excluded.revision, secret=excluded.secret, updated_at=excluded.updated_at", space, name, url, input.auth, scope ?? null, enabled ? 1 : 0, revision, secret, Date.now());
      if (rotate) { this.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=?", serverId); this.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", serverId); this.sql.exec("DELETE FROM cua_device_grants WHERE space_id=?", space); this.bumpGrantsRevision(); }
      else if (latest && (latest.enabled === 1) !== enabled) this.bumpGrantsRevision();
      return { status: "ok" as const };
    });
    if (write.status !== "ok") return write;
    const saved = await this.get(space, oauthStatus);
    return saved ? { status: "ok", device: saved } : { status: "conflict" };
  }
  remove(space: string, expectedRevision: string): { status: "ok" | "not_found" | "conflict" } {
    const normalized = normalizeAndroidSpace(space);
    if (!normalized) return { status: "not_found" };
    return this.storage.transactionSync(() => {
      const existing = this.row(normalized);
      if (!existing) return { status: "not_found" as const };
      if (existing.revision !== expectedRevision) return { status: "conflict" as const };
      const serverId = arcServerId(normalized);
      for (const t of ["cua_android_devices", "cua_device_grants", "cua_device_names"]) this.sql.exec(`DELETE FROM ${t} WHERE space_id=?`, normalized);
      this.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=?", serverId); this.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", serverId);
      this.bumpGrantsRevision();
      return { status: "ok" as const };
    });
  }
  async credentialHeaders(space: string, expectedDigest: string): Promise<Record<string, string>> {
    const row = this.row(space);
    if (!row || row.enabled !== 1 || row.auth !== "token" || !row.secret) throw new Error("mcp_setup:credentials_required");
    const server = arcServerConfig(this.toConfig(row), this.origin);
    if (connectionDigest(server) !== expectedDigest) throw new Error("mcp_setup:conflict");
    return JSON.parse(await this.vault.decrypt(row.secret, JSON.stringify([server.id, row.revision]))) as Record<string, string>;
  }
}
