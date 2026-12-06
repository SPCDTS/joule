import { Type } from "typebox";
import { Check } from "typebox/value";
import { TokenVault } from "../shared/crypto";
import { GmailError, requestJson, statusError } from "./client";

type GmailSecrets = { GMAIL_CLIENT_ID?: string; GMAIL_CLIENT_SECRET?: string; GMAIL_REFRESH_TOKEN?: string; OAUTH_STORE_KEY?: string };
const TokenResponse = Type.Object({ access_token: Type.String({ minLength: 1 }), expires_in: Type.Number({ exclusiveMinimum: 0 }) });
const IDENTITY = JSON.stringify(["gmail", "owner", "access"]);

export class GmailAuth {
  private readonly vault: TokenVault;
  private refreshing?: Promise<string>;
  constructor(private readonly sql: SqlStorage, private readonly secrets: GmailSecrets) { this.vault = new TokenVault(secrets.OAUTH_STORE_KEY); }
  configured() { return !!(this.secrets.GMAIL_CLIENT_ID && this.secrets.GMAIL_CLIENT_SECRET && this.secrets.GMAIL_REFRESH_TOKEN) && this.vault.configured; }
  async accessToken(): Promise<string> {
    if (!this.configured()) throw new GmailError("auth");
    const row = this.sql.exec<{ access_token_enc: string; expires_at: number }>("SELECT access_token_enc, expires_at FROM gmail_auth WHERE id = 'owner'").toArray()[0];
    if (row && row.expires_at - Date.now() >= 60_000) { try { return await this.vault.decrypt(row.access_token_enc, IDENTITY); } catch { this.invalidate(); } }
    return this.refreshing ??= this.refresh().finally(() => { this.refreshing = undefined; });
  }
  invalidate() { this.sql.exec("DELETE FROM gmail_auth WHERE id = 'owner'"); }
  private async refresh(): Promise<string> {
    const response = await requestJson(new URL("https://oauth2.googleapis.com/token"), {
      method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: this.secrets.GMAIL_REFRESH_TOKEN ?? "", client_id: this.secrets.GMAIL_CLIENT_ID ?? "", client_secret: this.secrets.GMAIL_CLIENT_SECRET ?? "" }),
    });
    if (response.status >= 400 && response.status < 500) throw new GmailError("auth");
    if (response.status !== 200) throw statusError(response.status);
    if (!Check(TokenResponse, response.body)) throw new GmailError("response");
    const { access_token, expires_in } = response.body;
    this.sql.exec("INSERT OR REPLACE INTO gmail_auth (id, access_token_enc, expires_at) VALUES ('owner', ?, ?)", await this.vault.encrypt(access_token, IDENTITY), Date.now() + expires_in * 1000);
    return access_token;
  }
}
