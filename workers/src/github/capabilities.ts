import { Type } from "typebox";
import { GitHubAppClient, GitHubAppError, type GitHubAppSecrets } from "./app";
import { CapabilityDataSchema, capabilityData, type CapabilityData } from "./model";

export { capabilityData, type CapabilityData };
const CapabilityReadSchema = Type.Object({ status: Type.Union([Type.Literal("fresh"), Type.Literal("stale"), Type.Literal("error"), Type.Literal("never")]), fetchedAt: Type.Number(), lastAttemptAt: Type.Number(), expiresAt: Type.Number(), retryAt: Type.Number(), error: Type.Union([Type.String(), Type.Null()]), data: Type.Union([CapabilityDataSchema, Type.Null()]) });
export const CapabilitiesSchema = Type.Object({ app: CapabilityReadSchema, installations: Type.Array(Type.Object({ installationId: Type.Number(), read: CapabilityReadSchema })) });

const CAPABILITY_TTL = 300_000;
type Target = { id: number; stamp: string };
type Cache = { data: CapabilityData | null; fetchedAt: number; lastAttemptAt: number; expiresAt: number; retryAt: number; error: string | null; failures: number; stamp: string };

export class GitHubCapabilities {
  private readonly client: GitHubAppClient;
  private readonly tasks = new Map<string, Promise<void>>();
  constructor(private readonly storage: DurableObjectStorage, private readonly secrets: GitHubAppSecrets, private readonly targets: () => Target[]) {
    this.client = new GitHubAppClient(secrets); storage.sql.exec("CREATE TABLE IF NOT EXISTS github_capabilities (key TEXT PRIMARY KEY,value TEXT NOT NULL)");
  }
  private identity() { return [this.secrets.GITHUB_APP_ID, this.secrets.GITHUB_APP_CLIENT_ID, this.secrets.GITHUB_APP_SLUG].join(":"); }
  private read(key: string, stamp: string): Cache {
    const row = this.storage.sql.exec<{ value: string }>("SELECT value FROM github_capabilities WHERE key=?", key).toArray()[0];
    if (row) { const v = JSON.parse(row.value) as Cache; if (v.stamp === stamp) return v; }
    return { data: null, fetchedAt: 0, lastAttemptAt: 0, expiresAt: 0, retryAt: 0, error: null, failures: 0, stamp };
  }
  private view(c: Cache) { const { stamp: _, failures: __, ...rest } = c; return { ...rest, status: c.error ? "error" as const : !c.data ? "never" as const : c.expiresAt > Date.now() ? "fresh" as const : "stale" as const }; }
  snapshot() { const id = this.identity(); return { app: this.view(this.read("app", id)), installations: this.targets().map(t => ({ installationId: t.id, read: this.view(this.read(String(t.id), id + ":" + t.stamp)) })) }; }
  async refresh(force = false) {
    const identity = this.identity(), targets = this.targets();
    for (const row of this.storage.sql.exec<{ key: string }>("SELECT key FROM github_capabilities").toArray()) if (row.key !== "app" && !targets.some(t => String(t.id) === row.key)) this.storage.sql.exec("DELETE FROM github_capabilities WHERE key=?", row.key);
    const errMsg = (e: GitHubAppError) => e.code + (e.reason ? ":" + e.reason : ""), work = (key: string, stamp: string, id?: number) => {
      const existing = this.tasks.get(key); if (existing) return existing;
      const before = this.read(key, stamp), now = Date.now();
      if (now < before.retryAt || now - before.lastAttemptAt < 30_000 || (!force && before.expiresAt > now)) return Promise.resolve();
      const task = (async () => {
        let next: Cache;
        try { next = { data: await this.client.capabilities(id), fetchedAt: Date.now(), lastAttemptAt: now, expiresAt: Date.now() + CAPABILITY_TTL, retryAt: 0, error: null, failures: 0, stamp }; }
        catch (e) { const f = Math.min(before.failures + 1, 6); next = { ...before, lastAttemptAt: now, error: e instanceof GitHubAppError ? errMsg(e) : "invalid_capabilities", failures: f, retryAt: Date.now() + Math.max(Math.min(60_000 * 2 ** (f - 1), 900_000), e instanceof GitHubAppError ? e.retryAfterMs ?? 0 : 0) }; }
        if (this.identity() === identity && (id === undefined || this.targets().some(t => t.id === id && identity + ":" + t.stamp === stamp))) this.storage.sql.exec("INSERT OR REPLACE INTO github_capabilities VALUES(?,?)", key, JSON.stringify(next));
      })().finally(() => this.tasks.delete(key));
      this.tasks.set(key, task); return task;
    };
    await Promise.all([work("app", identity), ...targets.map(t => work(String(t.id), identity + ":" + t.stamp, t.id))]);
    return this.snapshot();
  }
}
