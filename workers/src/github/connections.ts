import { TokenVault, randomSecret } from "../shared/crypto";
import { sha256Bytes, sha256Hex } from "../shared/hash";
import { GitHubAppClient, GitHubAppError, githubAppConfigured, type AuthorizedRepository, type ConnectMark, type GitHubAppSecrets, type GitHubUser, type UserTokens } from "./app";
import type { GitHubDelivery } from "./model";

type Identity = { id: number; login: string; generation: number; cipher: string };
type Binding = { installationId: number; user: GitHubUser; repositories: AuthorizedRepository[]; status: "active" | "revoked"; until: number; generation: number; retryAt?: number; failures?: number; confirmedRevoked?: boolean };
const aad = (id: number, generation: number) => JSON.stringify(["github-app-owner", id, generation]);

export class GitHubConnections {
  private readonly vault: TokenVault;
  private readonly client: GitHubAppClient;
  private readonly connecting = new Set<{ userId: number; installations: number[]; revoked: boolean; revokedUsers: Set<number> }>();
  private readonly syncing = new Map<number, { restore: boolean; task: Promise<void> }>();
  constructor(private readonly storage: DurableObjectStorage, private readonly secrets: GitHubAppSecrets & { GITHUB_APP_STORE_KEY?: string }, private readonly revoke: (installationId: number) => void) {
    this.vault = new TokenVault(secrets.GITHUB_APP_STORE_KEY); this.client = new GitHubAppClient(secrets);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS github_identities (id INTEGER PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE IF NOT EXISTS github_installations (id INTEGER PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE IF NOT EXISTS github_connect_state (hash TEXT PRIMARY KEY,binding TEXT NOT NULL,verifier TEXT NOT NULL,expires INTEGER NOT NULL,epoch INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS github_connect_epoch (id INTEGER PRIMARY KEY,epoch INTEGER NOT NULL);INSERT OR IGNORE INTO github_connect_epoch VALUES(1,0);`);
  }
  configured() { return githubAppConfigured(this.secrets); }
  private epoch() { return this.storage.sql.exec<{ epoch: number }>("SELECT epoch FROM github_connect_epoch WHERE id=1").one().epoch; }
  private identities(): Identity[] { return this.storage.sql.exec<{ value: string }>("SELECT value FROM github_identities").toArray().map(r => JSON.parse(r.value) as Identity); }
  private bindings(): Binding[] { return this.storage.sql.exec<{ value: string }>("SELECT value FROM github_installations").toArray().map(r => JSON.parse(r.value) as Binding); }
  private save(b: Binding) { this.storage.sql.exec("INSERT OR REPLACE INTO github_installations VALUES(?,?)", b.installationId, JSON.stringify(b)); }
  private defer(b: Binding) { const f = Math.min((b.failures ?? 0) + 1, 6); this.save({ ...b, until: 0, failures: f, retryAt: Date.now() + Math.min(60_000 * 2 ** (f - 1), 900_000) }); }
  snapshot() { return { configured: this.configured(), slug: this.secrets.GITHUB_APP_SLUG ?? "", identities: this.identities().map(({ id, login }) => ({ id, login })), installations: this.bindings().map(({ generation: _g, confirmedRevoked: _c, ...b }) => ({ ...b, repositories: b.until > Date.now() && b.status === "active" ? b.repositories : [] })) }; }
  authorization(installationId: number, repositoryId: number): "allow" | "wait" | "deny" {
    if (!this.configured()) return "deny";
    const b = this.bindings().find(x => x.installationId === installationId);
    return !b || b.status !== "active" || !b.repositories.some(r => r.id === repositoryId) ? "deny" : b.until > Date.now() ? "allow" : "wait";
  }
  connectedUser(installationId: number) { return this.bindings().find(b => b.installationId === installationId && b.status === "active")?.user.id; }
  capabilityTargets() { return this.bindings().filter(b => b.status === "active").map(b => ({ id: b.installationId, stamp: this.epoch() + ":" + b.generation + ":" + b.user.id })); }
  authorized(installationId: number, repositoryId: number) { return this.authorization(installationId, repositoryId) === "allow"; }
  async start(admin: string, browser: string, mark: ConnectMark = () => {}) {
    mark("configuration"); if (!this.configured()) throw new GitHubAppError("unconfigured");
    mark("browser"); if (!/^[a-f0-9]{64}$/.test(browser)) throw new GitHubAppError("unauthorized");
    mark("state_prepare");
    const state = randomSecret(), verifier = randomSecret(), binding = sha256Hex(admin + ":" + browser);
    const url = this.client.authorizationUrl(state, sha256Bytes(verifier).toString("base64url")), hash = sha256Hex(state);
    mark("persist");
    this.storage.transactionSync(() => { this.storage.sql.exec("DELETE FROM github_connect_state WHERE expires<=?", Date.now()); if (this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM github_connect_state").one().n >= 20) { mark("capacity"); throw new GitHubAppError("capacity"); } this.storage.sql.exec("INSERT INTO github_connect_state VALUES(?,?,?,?,?)", hash, binding, verifier, Date.now() + 600_000, this.epoch()); });
    return { url, installationUrl: this.client.installationUrl(state) };
  }
  async complete(state: string, code: string, admin: string, browser: string, mark: ConnectMark = () => {}) {
    mark("browser"); if (state.length > 100 || !/^[a-f0-9]{64}$/.test(browser)) throw new GitHubAppError("unauthorized");
    mark("state_lookup");
    const hash = sha256Hex(state), binding = sha256Hex(admin + ":" + browser);
    const row = this.storage.transactionSync(() => {
      const r = this.storage.sql.exec<{ binding: string; verifier: string; expires: number; epoch: number }>("SELECT * FROM github_connect_state WHERE hash=?", hash).toArray()[0];
      if (!r) { mark("state_missing"); throw new GitHubAppError("unauthorized"); } if (r.binding !== binding) { mark("state_binding"); throw new GitHubAppError("unauthorized"); }
      if (r.expires <= Date.now()) { mark("state_expired"); throw new GitHubAppError("unauthorized"); } if (r.epoch !== this.epoch()) { mark("state_epoch"); throw new GitHubAppError("unauthorized"); }
      if (this.connecting.size >= 20) { mark("capacity"); throw new GitHubAppError("capacity"); } this.storage.sql.exec("DELETE FROM github_connect_state WHERE hash=?", hash); return r;
    });
    const pending = { userId: 0, installations: [] as number[], revoked: false, revokedUsers: new Set<number>() };
    this.connecting.add(pending);
    try {
      mark("configuration"); if (!this.configured()) throw new GitHubAppError("unconfigured");
      mark("token_exchange"); const tokens = await this.client.exchange(code, row.verifier);
      mark("user"); const discovered = await this.client.discover(tokens, mark);
      pending.userId = discovered.user.id; pending.installations = discovered.installations;
      if (pending.revokedUsers.has(discovered.user.id)) pending.revoked = true;
      pending.revokedUsers.clear(); if (pending.revoked) { mark("revoked"); throw new GitHubAppError("unauthorized"); }
      mark("capacity"); if (this.identities().length >= 20 && !this.identities().some(u => u.id === discovered.user.id)) throw new GitHubAppError("capacity");
      mark("state_lookup"); const generation = this.epoch() + 1;
      mark("vault"); const cipher = await this.vault.encrypt(JSON.stringify(tokens), aad(discovered.user.id, generation));
      const prepared: Binding[] = [];
      for (const installationId of discovered.installations) {
        const existing = this.bindings().find(b => b.installationId === installationId);
        if (existing && existing.user.id !== discovered.user.id) continue;
        mark("inspect"); const auth = await this.client.inspect(tokens, installationId); if (auth.user.id !== discovered.user.id) throw new GitHubAppError("unauthorized");
        const allowed = new Set(auth.repositories.map(r => r.id));
        mark("app_jwt"); const repositories = (await this.client.repositories(installationId, mark)).filter(r => allowed.has(r.id));
        prepared.push({ installationId, user: auth.user, repositories, status: "active", until: auth.expiresAt, generation });
      }
      mark("persist");
      this.storage.transactionSync(() => {
        if (pending.revoked) { mark("revoked"); throw new GitHubAppError("unauthorized"); }
        if (row.epoch !== this.epoch()) { mark("state_epoch"); throw new GitHubAppError("unauthorized"); }
        for (const b of this.bindings().filter(b => b.user.id === discovered.user.id)) {
          if (!prepared.some(n => n.installationId === b.installationId)) this.invalidate(b.installationId, true); else if (b.status !== "active") this.revoke(b.installationId);
        }
        this.storage.sql.exec("INSERT OR REPLACE INTO github_identities VALUES(?,?)", discovered.user.id, JSON.stringify({ ...discovered.user, generation, cipher }));
        for (const b of prepared) { this.save(b); this.revoke(b.installationId); }
        this.storage.sql.exec("UPDATE github_connect_epoch SET epoch=epoch+1 WHERE id=1");
      });
      mark("snapshot"); return this.snapshot();
    } finally { this.connecting.delete(pending); }
  }
  invalidate(id: number, confirmed = false) {
    this.storage.transactionSync(() => {
      const b = this.bindings().find(x => x.installationId === id);
      for (const p of this.connecting) if (p.installations.includes(id)) p.revoked = true;
      if (!b) return;
      this.save({ ...b, status: "revoked", repositories: [], until: 0, retryAt: 0, failures: 0, confirmedRevoked: confirmed, generation: b.generation + 1 });
      this.revoke(id); this.storage.sql.exec("UPDATE github_connect_epoch SET epoch=epoch+1 WHERE id=1;DELETE FROM github_connect_state");
    });
  }
  expire(id: number) {
    this.storage.transactionSync(() => { const b = this.bindings().find(x => x.installationId === id); if (!b) return;
      if (b.status === "active") this.save({ ...b, until: 0, retryAt: 0, generation: b.generation + 1 });
      else if (b.confirmedRevoked) this.save({ ...b, confirmedRevoked: false, retryAt: 0, generation: b.generation + 1 }); });
  }
  disconnectUser(id: number) {
    this.storage.transactionSync(() => {
      for (const p of this.connecting) if (p.userId === id) p.revoked = true;
      for (const b of this.bindings().filter(x => x.user.id === id)) this.invalidate(b.installationId, true);
      this.storage.sql.exec("DELETE FROM github_identities WHERE id=?", id); this.storage.sql.exec("UPDATE github_connect_epoch SET epoch=epoch+1 WHERE id=1"); this.storage.sql.exec("DELETE FROM github_connect_state");
    });
  }
  private knownUser(id: number) { return this.identities().some(u => u.id === id) || this.bindings().some(b => b.user.id === id); }
  related(d: GitHubDelivery) {
    return !!(d.installationId && (this.bindings().some(b => b.installationId === d.installationId) || [...this.connecting].some(p => p.installations.includes(d.installationId!))))
      || !!(d.lifecycleUserId && (this.knownUser(d.lifecycleUserId) || [...this.connecting].some(p => p.userId === d.lifecycleUserId)));
  }
  lifecycle(d: GitHubDelivery) {
    if (d.event === "github_app_authorization" && d.lifecycleUserId) {
      const id = d.lifecycleUserId;
      if (this.knownUser(id)) this.disconnectUser(id);
      else for (const p of this.connecting) { if (p.userId === id) p.revoked = true; else if (p.userId === 0 && !p.revoked) { if (!p.revokedUsers.has(id) && p.revokedUsers.size >= 256) p.revoked = true; else p.revokedUsers.add(id); } }
    } else if (d.installationId) { if (d.revalidateOnly) this.expire(d.installationId); else this.invalidate(d.installationId); }
  }
  disconnectInstallation(id: number) { this.storage.transactionSync(() => { this.invalidate(id, true); this.storage.sql.exec("DELETE FROM github_installations WHERE id=?", id); }); }
  private shouldSync(b: Binding, restore = false) { return (restore || b.status === "active" || !b.confirmedRevoked) && (restore || (b.retryAt ?? 0) <= Date.now()); }
  needsSync() { const ids = new Set(this.identities().map(u => u.id)); return this.configured() && this.bindings().some(b => ids.has(b.user.id) && (b.status !== "active" || b.until <= Date.now()) && this.shouldSync(b)); }
  async sync(userId?: number, restore = false) {
    for (const b of this.bindings()) if ((userId === undefined || b.user.id === userId) && b.status === "active" && !this.syncing.has(b.user.id)) this.save({ ...b, until: 0 });
    for (const u of this.identities().filter(x => userId === undefined || x.id === userId)) {
      let cur = this.syncing.get(u.id); if (cur && restore && !cur.restore) await cur.task.catch(() => {}); cur = this.syncing.get(u.id);
      if (!cur) { const entry = { restore, task: Promise.resolve() }; entry.task = this.syncIdentity(u, restore).finally(() => { if (this.syncing.get(u.id) === entry) this.syncing.delete(u.id); }); this.syncing.set(u.id, cur = entry); }
      await cur.task;
    }
  }
  private async syncIdentity(u: Identity, restore: boolean) {
    const identityCurrent = () => this.identities().some(c => c.id === u.id && c.generation === u.generation);
    const bindingCurrent = (b: Binding) => identityCurrent() && this.bindings().some(c => c.installationId === b.installationId && c.user.id === u.id && c.generation === b.generation);
    if (!identityCurrent()) return;
    const targets = this.bindings().filter(b => b.user.id === u.id && this.shouldSync(b, restore)); if (!targets.length) return;
    for (const b of targets) this.save({ ...b, until: 0 });
    try {
      let tokens: UserTokens; try { tokens = JSON.parse(await this.vault.decrypt(u.cipher, aad(u.id, u.generation))) as UserTokens; } catch { throw new GitHubAppError("unauthorized"); }
      if (tokens.expiresAt <= Date.now() + 120_000) {
        tokens = await this.client.refresh(tokens); const cipher = await this.vault.encrypt(JSON.stringify(tokens), aad(u.id, u.generation));
        if (!identityCurrent()) return;
        this.storage.sql.exec("UPDATE github_identities SET value=? WHERE id=?", JSON.stringify({ ...u, cipher }), u.id);
      }
      if ((await this.client.discover(tokens)).user.id !== u.id) throw new GitHubAppError("unauthorized");
      for (const b of targets) {
        if (!bindingCurrent(b)) continue;
        try {
          const auth = await this.client.inspect(tokens, b.installationId); if (auth.user.id !== u.id) throw new GitHubAppError("unauthorized");
          const allowed = new Set(auth.repositories.map(r => r.id)), repositories = (await this.client.repositories(b.installationId)).filter(r => allowed.has(r.id));
          if (bindingCurrent(b)) this.storage.transactionSync(() => { this.save({ ...b, repositories, status: "active", until: auth.expiresAt, retryAt: 0, failures: 0, confirmedRevoked: false }); this.revoke(b.installationId); });
        } catch (e) { if (bindingCurrent(b)) { if (e instanceof GitHubAppError && ["unauthorized", "reauthorization_required"].includes(e.code)) this.invalidate(b.installationId, true); else this.defer(b); } }
      }
    } catch (e) { if (identityCurrent()) { if (e instanceof GitHubAppError && ["unauthorized", "reauthorization_required"].includes(e.code)) this.disconnectUser(u.id); else for (const b of targets) if (bindingCurrent(b)) this.defer(b); } }
  }
}
