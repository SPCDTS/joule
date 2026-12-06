import { Type } from "typebox";
import { Check } from "typebox/value";
import type { Env } from "../env";
import { publicOrigin } from "../mcp/config";
import { randomSecret, TokenVault } from "../shared/crypto";
import { Tokens, type OAuthTokens } from "../mcp/oauth";
import { createOAuthFetch } from "../mcp/oauth-fetch";
import { sha256Bytes } from "../shared/hash";
import { MailAddress } from "../mail/model";

const identity = "https://login.microsoftonline.com";
export const graph = "https://graph.microsoft.com";
const exchangeFetch = createOAuthFetch(() => [identity]);
const profileFetch = createOAuthFetch(() => [graph]);
const scopes = ["User.Read", "Mail.Read", "Mail.Send"];
const Profile = Type.Object({ id: Type.String({ minLength: 1, maxLength: 100 }), mail: Type.Optional(Type.Union([Type.String(), Type.Null()])), userPrincipalName: Type.Optional(Type.String()) });
type Grant = { account: string; address: string; client: string; secret: string; expires: number; since: number; reauth: number };

export type OutlookAuthFailure = "outlook_reauthorize" | "outlook_permissions";

export class OutlookAuth {
  private vault: TokenVault;
  private refreshing?: { secret: string; token: Promise<string> };
  constructor(private sql: SqlStorage, private env: Env, private onReauth: (code: OutlookAuthFailure) => void) {
    this.vault = new TokenVault(env.OAUTH_STORE_KEY);
    sql.exec(`CREATE TABLE IF NOT EXISTS outlook_login (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL, verifier TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outlook_grant (id INTEGER PRIMARY KEY CHECK(id=1), account TEXT NOT NULL, address TEXT NOT NULL,
        client TEXT NOT NULL, secret TEXT NOT NULL, expires INTEGER NOT NULL, since INTEGER NOT NULL, reauth INTEGER NOT NULL);`);
  }
  available() { return !!(this.env.OUTLOOK_CLIENT_ID && this.env.OUTLOOK_CLIENT_SECRET && this.vault.configured); }
  private row() { return this.sql.exec<Grant>("SELECT * FROM outlook_grant WHERE id=1").toArray()[0]; }
  status() {
    const row = this.row();
    return { address: row?.address ?? null, reauth: !!row && (!!row.reauth || row.client !== this.env.OUTLOOK_CLIENT_ID) };
  }
  get since() { return this.row()?.since ?? Date.now(); }
  private get redirect() { return publicOrigin(this.env.PUBLIC_ORIGIN) + "/admin/"; }
  private get authority() {
    const tenant = this.env.OUTLOOK_TENANT_ID?.trim() || "common";
    if (!/^(?:common|consumers|organizations|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(tenant)) throw new Error("outlook_tenant");
    return identity + "/" + tenant + "/oauth2/v2.0";
  }
  private get client() {
    if (!this.available()) throw new Error("outlook_unconfigured");
    return this.env.OUTLOOK_CLIENT_ID!;
  }
  private field(account: string) { return JSON.stringify(["outlook", this.client, account]); }
  async start() {
    const state = randomSecret(), verifier = randomSecret();
    const url = new URL(this.authority + "/authorize");
    url.search = new URLSearchParams({ client_id: this.client, redirect_uri: this.redirect, state, response_type: "code", response_mode: "fragment",
      prompt: "select_account", scope: [...scopes, "offline_access"].join(" "), code_challenge_method: "S256",
      code_challenge: sha256Bytes(verifier).toString("base64url") }).toString();
    const encrypted = await this.vault.encrypt(verifier, this.field("login:" + state));
    this.sql.exec("INSERT OR REPLACE INTO outlook_login VALUES(1,?,?,?)", state, encrypted, Date.now() + 600_000);
    return { url: url.href };
  }
  private async exchange(fields: Record<string, string>) {
    const r = await exchangeFetch(this.authority + "/token", { method: "POST", body: new URLSearchParams({
      client_id: this.client, client_secret: this.env.OUTLOOK_CLIENT_SECRET!, ...fields,
    }) });
    const value: unknown = await r.json().catch(() => null);
    if (!r.ok && Check(Type.Object({ error: Type.Literal("invalid_grant") }), value)) throw new Error("outlook_reauthorize");
    if (!r.ok || !Check(Tokens, value) || value.token_type.toLowerCase() !== "bearer" || !value.expires_in) throw new Error("outlook_exchange");
    const granted = (value.scope ?? "").toLowerCase().split(/\s+/);
    if (!scopes.every(scope => granted.includes(scope.toLowerCase()) || granted.includes(graph + "/" + scope.toLowerCase()))) throw new Error("outlook_permissions");
    return value;
  }
  private encrypt(tokens: OAuthTokens, refresh: string, account: string) {
    return this.vault.encrypt(JSON.stringify({ access: tokens.access_token, refresh }), this.field(account));
  }
  async complete(state: string, code: string) {
    const login = this.sql.exec<{verifier:string}>("DELETE FROM outlook_login WHERE state=? AND expires>? RETURNING verifier", state, Date.now()).toArray()[0];
    if (!login) throw new Error("outlook_state");
    const verifier = await this.vault.decrypt(login.verifier, this.field("login:" + state));
    const tokens = await this.exchange({ grant_type: "authorization_code", redirect_uri: this.redirect, code, code_verifier: verifier });
    if (!tokens.refresh_token) throw new Error("outlook_permissions");
    const response = await profileFetch(graph + "/v1.0/me?$select=id,mail,userPrincipalName", { headers: { Authorization: "Bearer " + tokens.access_token } });
    const profile: unknown = await response.json().catch(() => null);
    if (!response.ok || !Check(Profile, profile)) throw new Error("outlook_profile");
    const address = profile.mail || profile.userPrincipalName;
    if (!Check(MailAddress, address)) throw new Error("outlook_profile");
    const secret = await this.encrypt(tokens, tokens.refresh_token, profile.id);
    const changes = this.sql.exec(`INSERT INTO outlook_grant VALUES(1,?,?,?,?,?,?,0)
      ON CONFLICT(id) DO UPDATE SET address=excluded.address,client=excluded.client,secret=excluded.secret,expires=excluded.expires,reauth=0
      WHERE outlook_grant.account=excluded.account`, profile.id, address, this.client, secret, Date.now() + tokens.expires_in! * 1000, Date.now());
    if (!changes.rowsWritten) throw new Error("outlook_account");
    return { address };
  }
  async access(rejected?: string): Promise<string> {
    const row = this.row();
    if (!row || row.reauth || row.client !== this.client) throw new Error("outlook_reauthorize");
    const saved: {access:string;refresh:string} = JSON.parse(await this.vault.decrypt(row.secret, this.field(row.account)));
    const current = this.row();
    if (current?.secret !== row.secret) return this.access(rejected);
    if (current.reauth) throw new Error("outlook_reauthorize");
    if (this.refreshing?.secret === row.secret) return this.refreshing.token;
    if (saved.access !== rejected && current.expires > Date.now() + 60_000) return saved.access;
    // 迟到的 401 仅使对应缓存失效。刷新失败后下次请求也不能再用这个 access token。
    if (saved.access === rejected) this.sql.exec("UPDATE outlook_grant SET expires=0 WHERE secret=?", row.secret);
    const token = this.refresh(row, saved.refresh).finally(() => {
      if (this.refreshing?.token === token) this.refreshing = undefined;
    });
    this.refreshing = { secret: row.secret, token };
    return token;
  }
  private async refresh(row: Grant, refresh: string): Promise<string> {
    try {
      const tokens = await this.exchange({ grant_type: "refresh_token", refresh_token: refresh });
      const secret = await this.encrypt(tokens, tokens.refresh_token ?? refresh, row.account);
      const updated = this.sql.exec("UPDATE outlook_grant SET secret=?,expires=? WHERE secret=?", secret, Date.now() + tokens.expires_in! * 1000, row.secret);
      if (!updated.rowsWritten) return this.access();
      return tokens.access_token;
    } catch (error) {
      if (this.row()?.secret !== row.secret) return this.access();
      if (error instanceof Error && (error.message === "outlook_reauthorize" || error.message === "outlook_permissions")) {
        this.sql.exec("UPDATE outlook_grant SET reauth=1 WHERE secret=?", row.secret);
        this.onReauth(error.message);
      }
      throw error;
    }
  }
}
