import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { randomSecret, type TokenVault } from "../shared/crypto";
import { refreshFailure, type RefreshFailure } from "./providers/codex";

type CredentialRegistryRpc = {
  credentialRead(providerId: string): Promise<unknown>;
  credentialList(): Promise<readonly CredentialInfo[]>;
  credentialDelete(providerId: string): Promise<unknown>;
  credentialAcquire(providerId: string): Promise<CredentialLease>;
  credentialSettle(providerId: string, lease: string, updatedAt: number | null, credential?: Credential, failure?: RefreshFailure): Promise<unknown>;
};
export const MODEL_CREDENTIALS_SCHEMA = `CREATE TABLE IF NOT EXISTS model_credentials (
  provider_id TEXT PRIMARY KEY, credential_enc TEXT NOT NULL, updated_at INTEGER NOT NULL, meta_json TEXT NOT NULL)`;
export type CredentialMeta = { type: Credential["type"]; email?: string; accountId?: string; flow?: string; expiresAt?: number; refreshFailure?: RefreshFailure };
export type CredentialLease = { lease: string; updatedAt: number | null; credential?: Credential };
type Row = { provider_id: string; credential_enc: string; updated_at: number; meta_json: string };
const LEASE_MS = 30_000;
const normalizedProvider = (providerId: string) => providerId.startsWith("chatgpt:") ? "openai-codex" : providerId;

function metaOf(credential: Credential): CredentialMeta {
  if (credential.type === "api_key") return { type: "api_key" };
  const text = (k: string) => typeof credential[k] === "string" ? credential[k] as string : undefined;
  const email = text("email"), accountId = text("accountId"), flow = text("flow");
  return { type: "oauth", ...(email ? { email } : {}), ...(accountId ? { accountId } : {}), ...(flow ? { flow } : {}), expiresAt: credential.expires };
}

export class SqlCredentialStore implements CredentialStore {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly leases = new Map<string, () => void>();
  constructor(
    private readonly sql: SqlStorage,
    private readonly vault: TokenVault,
    private readonly onRefreshFailure?: (provider: string, failure: RefreshFailure, expectedUpdatedAt: number | null) => void,
    private readonly onCredentialSaved?: (provider: string) => void,
  ) {}
  private row(providerId: string) { return this.sql.exec<Row>("SELECT * FROM model_credentials WHERE provider_id = ?", providerId).toArray()[0]; }
  private async decode(row: Row | undefined): Promise<Credential | undefined> {
    return row ? JSON.parse(await this.vault.decrypt(row.credential_enc, row.provider_id)) as Credential : undefined;
  }
  private async write(providerId: string, credential: Credential, previous: Row | undefined) {
    const encrypted = await this.vault.encrypt(JSON.stringify(credential), providerId);
    this.sql.exec("INSERT OR REPLACE INTO model_credentials VALUES (?, ?, ?, ?)", providerId, encrypted,
      Math.max(Date.now(), (previous?.updated_at ?? 0) + 1), JSON.stringify(metaOf(credential)));
    this.onCredentialSaved?.(normalizedProvider(providerId));
  }
  private async lock(providerId: string): Promise<() => void> {
    const previous = this.queues.get(providerId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => held);
    this.queues.set(providerId, tail);
    void tail.then(() => { if (this.queues.get(providerId) === tail) this.queues.delete(providerId); });
    await previous;
    return release;
  }
  meta(providerId: string): CredentialMeta | undefined { const r = this.row(providerId); return r ? JSON.parse(r.meta_json) as CredentialMeta : undefined; }
  read(providerId: string) { return this.decode(this.row(providerId)); }
  async list(): Promise<readonly CredentialInfo[]> {
    return this.sql.exec<Row>("SELECT * FROM model_credentials").toArray().map(r => ({ providerId: r.provider_id, type: (JSON.parse(r.meta_json) as CredentialMeta).type }));
  }
  async modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>): Promise<Credential | undefined> {
    const release = await this.lock(providerId);
    try {
      const row = this.row(providerId), current = await this.decode(row);
      let next: Credential | undefined;
      try { next = await fn(current); }
      catch (error) { this.recordFailure(providerId, row?.updated_at ?? null, refreshFailure(error)); throw error; }
      if (next !== undefined) await this.write(providerId, next, row);
      return next ?? current;
    } finally { release(); }
  }
  async delete(providerId: string) {
    const release = await this.lock(providerId);
    try { this.sql.exec("DELETE FROM model_credentials WHERE provider_id = ?", providerId); } finally { release(); }
  }
  async acquire(providerId: string): Promise<CredentialLease> {
    const release = await this.lock(providerId), lease = randomSecret(), timer = setTimeout(() => this.end(lease), LEASE_MS);
    this.leases.set(lease, () => { clearTimeout(timer); release(); });
    try {
      const row = this.row(providerId);
      return { lease, updatedAt: row?.updated_at ?? null, credential: await this.decode(row) };
    } catch (error) { this.end(lease); throw error; }
  }
  async settle(providerId: string, lease: string, expectedUpdatedAt: number | null, next?: Credential, failure?: RefreshFailure): Promise<Credential | undefined> {
    try {
      const row = this.row(providerId);
      if (next === undefined && this.leases.has(lease)) this.recordFailure(providerId, expectedUpdatedAt, failure);
      if (next !== undefined && (row?.updated_at ?? null) === expectedUpdatedAt) { await this.write(providerId, next, row); return next; }
      return await this.decode(row);
    } finally { this.end(lease); }
  }
  private recordFailure(providerId: string, expectedUpdatedAt: number | null, failure?: RefreshFailure) {
    if (!failure || failure.kind === "aborted") return;
    const row = this.row(providerId);
    if (!row || row.updated_at !== expectedUpdatedAt) return;
    const meta: CredentialMeta = JSON.parse(row.meta_json);
    this.sql.exec("UPDATE model_credentials SET meta_json = ? WHERE provider_id = ? AND updated_at = ?",
      JSON.stringify({ ...meta, refreshFailure: failure }), providerId, expectedUpdatedAt);
    const provider = normalizedProvider(providerId);
    console.error({ event: "model_oauth_refresh_failed", provider, ...failure });
    this.onRefreshFailure?.(provider, failure, expectedUpdatedAt);
  }
  private end(lease: string) { const release = this.leases.get(lease); this.leases.delete(lease); release?.(); }
}

export function remoteCredentials(registry: () => CredentialRegistryRpc): CredentialStore {
  return {
    read: async id => await registry().credentialRead(id) as Credential | undefined,
    list: async () => [...await registry().credentialList()],
    delete: async id => { await registry().credentialDelete(id); },
    async modify(id, fn) {
      const { lease, updatedAt, credential } = await registry().credentialAcquire(id) as CredentialLease;
      let next: Credential | undefined;
      try { next = await fn(credential); }
      catch (error) { await registry().credentialSettle(id, lease, updatedAt, undefined, refreshFailure(error)).catch(() => {}); throw error; }
      return await registry().credentialSettle(id, lease, updatedAt, next) as Credential | undefined;
    },
  };
}
