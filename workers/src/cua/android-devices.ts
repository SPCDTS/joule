import { Check } from "typebox/value";
import { publicOrigin, setupUrl, type OAuthServer } from "../mcp/config";
import { TokenVault } from "../mcp/crypto";
import { connectionDigest } from "../mcp/names";
import { sha256Hex } from "../shared/hash";
import {
  AndroidDevicePutInput,
  arcOAuthServer,
  arcServerConfig,
  arcServerId,
  normalizeAndroidSpace,
  type AndroidDeviceConfig,
  type AndroidDeviceView,
} from "./android";

type DeviceRow = {
  space_id: string;
  name: string;
  url: string;
  auth: string;
  scope: string | null;
  enabled: number;
  revision: string;
  secret: string | null;
  updated_at: number;
};

type OAuthStateCheck = (server: OAuthServer) => Promise<"ok" | "needed" | "error" | "unconfigured">;

const MAX_DEVICES = 32;

export class AndroidDeviceStore {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly vault: TokenVault,
    private readonly origin: string,
  ) {}

  private get sql() {
    return this.storage.sql;
  }

  initialize() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cua_android_devices (
      space_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      auth TEXT NOT NULL,
      scope TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      revision TEXT NOT NULL,
      secret TEXT,
      updated_at INTEGER NOT NULL
    )`);
  }

  private row(space: string): DeviceRow | undefined {
    const normalized = normalizeAndroidSpace(space);
    if (!normalized) return undefined;
    return this.sql.exec<DeviceRow>("SELECT * FROM cua_android_devices WHERE space_id=?", normalized).toArray()[0];
  }

  private toConfig(row: DeviceRow): AndroidDeviceConfig {
    const auth = row.auth === "oauth" ? "oauth" : "token";
    return {
      space: row.space_id,
      name: row.name,
      url: row.url,
      auth,
      ...(row.scope ? { scope: row.scope } : {}),
      enabled: row.enabled === 1,
      revision: row.revision,
      ready: this.isReadySync(row),
    };
  }

  private isReadySync(row: DeviceRow): boolean {
    if (row.enabled !== 1) return false;
    if (row.auth !== "oauth") return row.secret !== null;
    const serverId = arcServerId(row.space_id);
    const accountId = "android-" + row.space_id.slice("android:".length);
    const tok = this.sql.exec<{ refresh_token: string | null; expires_at: number | null }>(
      "SELECT refresh_token, expires_at FROM mcp_oauth_tokens WHERE server_id=? AND account_id=? AND revision=?",
      serverId,
      accountId,
      row.revision,
    ).toArray()[0];
    if (!tok) return false;
    return tok.refresh_token !== null || tok.expires_at === null || tok.expires_at > Date.now();
  }

  private bumpGrantsRevision() {
    this.sql.exec("UPDATE mcp_server_meta SET value=? WHERE key='cua_grants_revision'", crypto.randomUUID());
  }

  listEnabledSync(): { revision: string; devices: AndroidDeviceConfig[] } {
    const rows = this.sql.exec<DeviceRow>("SELECT * FROM cua_android_devices WHERE enabled=1 ORDER BY space_id").toArray();
    const devices = rows.map(row => this.toConfig(row));
    const revision = devices.length
      ? sha256Hex(JSON.stringify(devices.map(d => [d.space, d.revision, d.url, d.auth, d.ready])))
      : "empty";
    return { revision, devices };
  }

  enabledRevisionSync(space: string): string | undefined {
    const row = this.row(space);
    if (!row || row.enabled !== 1) return undefined;
    return row.revision;
  }

  async list(oauthStatus: OAuthStateCheck): Promise<AndroidDeviceView[]> {
    const rows = this.sql.exec<DeviceRow>("SELECT * FROM cua_android_devices ORDER BY space_id").toArray();
    return Promise.all(rows.map(row => this.toView(row, oauthStatus)));
  }

  async get(space: string, oauthStatus: OAuthStateCheck): Promise<AndroidDeviceView | undefined> {
    const row = this.row(space);
    return row ? this.toView(row, oauthStatus) : undefined;
  }

  private async toView(row: DeviceRow, oauthStatus: OAuthStateCheck): Promise<AndroidDeviceView> {
    const config = this.toConfig(row);
    const server = arcOAuthServer(config, this.origin);
    const state = server ? await oauthStatus(server) : undefined;
    return {
      ...config,
      credentialSet: config.auth === "oauth" ? state === "ok" : row.secret !== null,
      ready: config.enabled && (config.auth === "oauth" ? state === "ok" : row.secret !== null),
      ...(state ? { oauthStatus: state } : {}),
    };
  }

  oauthServer(space: string): OAuthServer | undefined {
    const row = this.row(space);
    if (!row) return undefined;
    return arcOAuthServer(this.toConfig(row), this.origin);
  }

  async put(input: unknown, oauthStatus: OAuthStateCheck): Promise<
    | { status: "ok"; device: AndroidDeviceView }
    | { status: "invalid" | "invalid_url" | "conflict" | "token_required" | "device_limit" | "unconfigured" }
  > {
    if (!Check(AndroidDevicePutInput, input)) return { status: "invalid" };
    const space = normalizeAndroidSpace(input.id);
    if (!space) return { status: "invalid" };
    let url: string;
    try {
      url = setupUrl(input.url);
      publicOrigin(this.origin);
    } catch {
      return { status: "invalid_url" };
    }
    const existing = this.row(space);
    const expected = input.expectedRevision ?? "absent";
    if ((existing?.revision ?? "absent") !== expected) return { status: "conflict" };
    if (!existing && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cua_android_devices").one().n >= MAX_DEVICES) {
      return { status: "device_limit" };
    }
    const name = (input.name ?? "").trim() || space.slice("android:".length);
    const enabled = input.enabled ?? true;
    const scope = input.scope?.trim() || undefined;
    const rawToken = input.token?.trim() || "";
    if (input.auth === "token" && !rawToken && (!existing || existing.auth !== "token" || existing.url !== url || existing.secret === null)) {
      return { status: "token_required" };
    }
    const rotate =
      !existing ||
      existing.url !== url ||
      existing.auth !== input.auth ||
      (input.auth === "oauth" && (existing.scope ?? undefined) !== scope) ||
      (input.auth === "token" && rawToken.length > 0);
    const revision = rotate ? crypto.randomUUID().replaceAll("-", "") : existing.revision;
    const serverId = arcServerId(space);
    let secret: string | null = existing?.secret ?? null;
    if (input.auth === "oauth") {
      secret = null;
    } else if (rawToken.length > 0) {
      if (!this.vault.configured) return { status: "unconfigured" };
      secret = await this.vault.encrypt(JSON.stringify({ Authorization: "Bearer " + rawToken }), JSON.stringify([serverId, revision]));
    }

    const write = this.storage.transactionSync(() => {
      const latest = this.row(space);
      if ((latest?.revision ?? "absent") !== expected) return { status: "conflict" as const };
      if (!latest && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cua_android_devices").one().n >= MAX_DEVICES) {
        return { status: "device_limit" as const };
      }
      const now = Date.now();
      this.sql.exec(
        `INSERT INTO cua_android_devices(space_id, name, url, auth, scope, enabled, revision, secret, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(space_id) DO UPDATE SET
           name=excluded.name,
           url=excluded.url,
           auth=excluded.auth,
           scope=excluded.scope,
           enabled=excluded.enabled,
           revision=excluded.revision,
           secret=excluded.secret,
           updated_at=excluded.updated_at`,
        space,
        name,
        url,
        input.auth,
        scope ?? null,
        enabled ? 1 : 0,
        revision,
        secret,
        now,
      );
      if (rotate) {
        this.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=?", serverId);
        this.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", serverId);
        this.sql.exec("DELETE FROM mcp_oauth_client WHERE server_id=?", serverId);
        this.sql.exec("DELETE FROM cua_device_grants WHERE space_id=?", space);
        this.bumpGrantsRevision();
      } else if (latest && (latest.enabled === 1) !== enabled) {
        this.bumpGrantsRevision();
      }
      return { status: "ok" as const };
    });

    if (write.status !== "ok") return write;
    const saved = await this.get(space, oauthStatus);
    if (!saved) return { status: "conflict" };
    return { status: "ok", device: saved };
  }

  remove(space: string, expectedRevision: string): { status: "ok" | "not_found" | "conflict" } {
    const normalized = normalizeAndroidSpace(space);
    if (!normalized) return { status: "not_found" };
    return this.storage.transactionSync(() => {
      const existing = this.row(normalized);
      if (!existing) return { status: "not_found" as const };
      if (existing.revision !== expectedRevision) return { status: "conflict" as const };
      const serverId = arcServerId(normalized);
      this.sql.exec("DELETE FROM cua_android_devices WHERE space_id=?", normalized);
      this.sql.exec("DELETE FROM cua_device_grants WHERE space_id=?", normalized);
      this.sql.exec("DELETE FROM cua_device_names WHERE space_id=?", normalized);
      this.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=?", serverId);
      this.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", serverId);
      this.sql.exec("DELETE FROM mcp_oauth_client WHERE server_id=?", serverId);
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
