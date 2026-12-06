import { suppressed } from "../events/model";
import { DEFAULT_GITHUB, parseGitHubConfig, ruleMatches, type GitHubConfig, type GitHubDelivery } from "./model";

export const RECEIPT_LIMIT = 5000, PENDING_LIMIT = 200, RETENTION_MS = 30 * 86400_000, CONTROL_LIMIT = 1024, NOISE_LIMIT = 256, CONTROL_RETENTION_MS = 24 * 3600_000, NOISE_RETENTION_MS = 600_000;
type Receipt = { installation_id: number; delivery_id: string; body_hash: string; repository: string; repository_id: number; event: string; action: string; received_at: number; updated_at: number; state: string; reason: string | null; event_key: string; input_key: string | null; outcome: string | null; comment_subject: string; author_id: number; author_type: string; generic: number };

export class GitHubInbox {
  constructor(private readonly storage: DurableObjectStorage, private readonly app: {
    connectedUser?: (installationId: number) => number | undefined;
    authorization: (installationId: number, repositoryId: number) => "allow" | "wait" | "deny";
    authorized: (installationId: number, repositoryId: number) => boolean;
    related: (delivery: GitHubDelivery) => boolean; lifecycle: (delivery: GitHubDelivery) => void;
  }) {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS github_config (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL, revision INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS github_receipt (delivery_id TEXT PRIMARY KEY, body_hash TEXT NOT NULL UNIQUE, repository TEXT NOT NULL, repository_id INTEGER NOT NULL, event TEXT NOT NULL, action TEXT NOT NULL, received_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, event_key TEXT NOT NULL UNIQUE, input_key TEXT, outcome TEXT, installation_id INTEGER NOT NULL DEFAULT 0, comment_subject TEXT NOT NULL DEFAULT '', author_id INTEGER NOT NULL DEFAULT 0, author_type TEXT NOT NULL DEFAULT '', generic INTEGER NOT NULL DEFAULT 0, quota INTEGER NOT NULL DEFAULT 1);CREATE TABLE IF NOT EXISTS github_aux_receipt (delivery_id TEXT PRIMARY KEY,body_hash TEXT NOT NULL UNIQUE,repository TEXT NOT NULL,repository_id INTEGER NOT NULL,event TEXT NOT NULL,action TEXT NOT NULL,received_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,state TEXT NOT NULL,reason TEXT,event_key TEXT NOT NULL UNIQUE,input_key TEXT,outcome TEXT,installation_id INTEGER NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('control','noise')),expires_at INTEGER NOT NULL);CREATE INDEX IF NOT EXISTS github_aux_expiry ON github_aux_receipt(expires_at); CREATE INDEX IF NOT EXISTS github_aux_kind ON github_aux_receipt(kind); CREATE INDEX IF NOT EXISTS github_receipt_input ON github_receipt(input_key);INSERT OR IGNORE INTO github_config(id,value,revision) VALUES(1,'${JSON.stringify(DEFAULT_GITHUB)}',1);`);
    this.storage.transactionSync(() => {
      const raw = this.sql.exec<{ value: string }>("SELECT value FROM github_config WHERE id=1").one().value;
      let cur: unknown; try { cur = JSON.parse(raw); } catch { cur = null; }
      const parsed = parseGitHubConfig(cur);
      if (parsed && JSON.stringify(parsed) !== JSON.stringify(cur)) this.sql.exec("UPDATE github_config SET value=?,revision=revision+1 WHERE id=1", JSON.stringify(parsed));
      else if (!parsed) { const o = cur && typeof cur === "object" ? cur as Record<string, unknown> : {}; this.sql.exec("UPDATE github_config SET value=?,revision=revision+1 WHERE id=1", JSON.stringify(parseGitHubConfig({ repositoryIds: [], selections: o.selections, paused: o.paused, settings: o.settings }) ?? DEFAULT_GITHUB)); }
      this.reauthorize();
    });
  }
  private get sql() { return this.storage.sql; }
  snapshot(): { value: GitHubConfig; revision: string } {
    const row = this.sql.exec<{ value: string; revision: number }>("SELECT value,revision FROM github_config WHERE id=1").one();
    return { value: parseGitHubConfig(JSON.parse(row.value))!, revision: String(row.revision) };
  }
  put(value: unknown, expectedRevision: string, pauseReason?: "manual" | "turn_failures") {
    return this.storage.transactionSync(() => {
      const current = this.snapshot();
      if (current.revision !== expectedRevision) return { ok: false as const, error: "conflict" as const, current };
      if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false as const, error: "invalid" as const };
      const parsed = parseGitHubConfig({ rules: current.value.rules, commentFilters: current.value.commentFilters, ...value });
      if (!parsed || parsed.repositoryIds.some(r => !this.app.authorized(r.installationId, r.repositoryId))) return { ok: false as const, error: "invalid" as const };
      const prevReason = this.sql.exec<{ pause_reason: string | null }>("SELECT pause_reason FROM event_source WHERE id='github'").toArray()[0]?.pause_reason ?? null;
      const nextReason = !parsed.paused ? null : (pauseReason ?? (current.value.paused && prevReason ? prevReason : "manual"));
      this.sql.exec("UPDATE github_config SET value=?,revision=revision+1 WHERE id=1", JSON.stringify(parsed));
      this.sql.exec("UPDATE event_source SET settings_json=?,paused=?,pause_reason=? WHERE id='github'", JSON.stringify(parsed.settings), parsed.paused ? 1 : 0, nextReason);
      this.reauthorize(); return { ok: true as const, current: this.snapshot() };
    });
  }
  private reason(row: Pick<Receipt, "installation_id" | "repository_id" | "event" | "action" | "comment_subject" | "author_id" | "author_type">): string | null {
    const config = this.snapshot().value;
    if (this.app.authorization(row.installation_id, row.repository_id) === "deny") return "installation_not_authorized";
    if (!config.repositoryIds.some(r => r.installationId === row.installation_id && r.repositoryId === row.repository_id)) return "repository_not_allowed";
    const selected = config.selections.includes(row.event + (row.action ? "." + row.action : "")), rules = config.rules ?? [];
    if (!selected && !rules.some(r => ruleMatches(r, row.event, row.action, row.comment_subject))) return rules.some(r => ruleMatches({ ...r, subject: "any" }, row.event, row.action, row.comment_subject)) ? "comment_subject_not_allowed" : "event_action_not_allowed";
    if (row.comment_subject) {
      if (config.commentFilters?.ignoreBots && row.author_type === "Bot") return "comment_bot_filtered";
      const user = this.app.connectedUser?.(row.installation_id);
      if (config.commentFilters?.excludeConnectedUser && user !== undefined && row.author_id === user) return "comment_connected_user_filtered";
    }
    return null;
  }
  private suppress(key: string, reason: string) { this.sql.exec("UPDATE github_receipt SET state='suppressed',reason=?,updated_at=? WHERE event_key=? AND state IN ('held','enqueued')", reason, Date.now(), key); this.sql.exec("DELETE FROM event_held WHERE key=?", key); }
  reauthorize() { for (const r of this.sql.exec<Receipt>("SELECT * FROM github_receipt WHERE state IN ('held','enqueued')").toArray()) { const reason = this.reason(r); if (reason) this.suppress(r.event_key, reason); } }
  receive(delivery: GitHubDelivery): { status: number; code: string } {
    return this.storage.transactionSync(() => {
      this.prune();
      const existing = this.sql.exec<{ body_hash: string }>("SELECT body_hash FROM github_receipt WHERE delivery_id=? UNION ALL SELECT body_hash FROM github_aux_receipt WHERE delivery_id=?", delivery.deliveryId, delivery.deliveryId).toArray()[0];
      if (existing) return { status: existing.body_hash === delivery.bodyHash ? 200 : 409, code: existing.body_hash === delivery.bodyHash ? "duplicate" : "delivery_conflict" };
      if (this.sql.exec("SELECT 1 FROM github_receipt WHERE body_hash=? UNION ALL SELECT 1 FROM github_aux_receipt WHERE body_hash=?", delivery.bodyHash, delivery.bodyHash).toArray().length) return { status: 200, code: "body_duplicate" };
      const row = { installation_id: delivery.installationId ?? 0, repository_id: delivery.repositoryId, event: delivery.event, action: delivery.action, comment_subject: delivery.commentSubject ?? "", author_id: delivery.authorId ?? 0, author_type: delivery.authorType ?? "" };
      let reason = delivery.lifecycle ? "lifecycle" : delivery.normalized ? this.reason(row) : "ping";
      if (!reason && delivery.normalized && suppressed(this.snapshot().value.settings, delivery.normalized)) reason = "source_filter";
      const key = "evt_github_" + delivery.bodyHash, now = Date.now();
      if (reason) {
        const kind = this.app.related(delivery) ? "control" : "noise", limit = kind === "control" ? CONTROL_LIMIT : NOISE_LIMIT;
        if (this.auxCount(kind) >= limit) this.sql.exec("DELETE FROM github_aux_receipt WHERE rowid IN (SELECT rowid FROM github_aux_receipt WHERE kind=? ORDER BY rowid LIMIT 1)", kind);
        this.sql.exec("INSERT INTO github_aux_receipt(delivery_id,body_hash,repository,repository_id,event,action,received_at,updated_at,state,reason,event_key,installation_id,kind,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", delivery.deliveryId, delivery.bodyHash, delivery.repository, delivery.repositoryId, delivery.event, delivery.action, now, now, "suppressed", reason, key, delivery.installationId ?? 0, kind, now + (kind === "control" ? CONTROL_RETENTION_MS : NOISE_RETENTION_MS));
        if (delivery.lifecycle) this.app.lifecycle(delivery); return { status: 202, code: "suppressed" };
      }
      if (delivery.generic && (this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM github_receipt WHERE generic=1").one().n >= 200 || this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM github_receipt WHERE generic=1 AND state IN ('held','enqueued','started')").one().n >= 20)) return { status: 503, code: "generic_capacity" };
      if (!delivery.generic && this.count() >= RECEIPT_LIMIT) return { status: 503, code: "receipt_capacity" };
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM github_receipt WHERE state IN ('held','enqueued','started')").one().n >= PENDING_LIMIT) return { status: 503, code: "pending_capacity" };
      this.sql.exec("INSERT INTO github_receipt(delivery_id,body_hash,repository,repository_id,event,action,received_at,updated_at,state,reason,event_key,installation_id,quota,comment_subject,author_id,author_type,generic) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", delivery.deliveryId, delivery.bodyHash, delivery.repository, delivery.repositoryId, delivery.event, delivery.action, delivery.receivedAt, delivery.receivedAt, "held", null, key, delivery.installationId ?? 0, delivery.generic ? 0 : 1, row.comment_subject, row.author_id, row.author_type, delivery.generic ? 1 : 0);
      this.sql.exec("INSERT INTO event_held(key,source,event_json,received_at,reason) VALUES(?,'github',?,?,'merge')", key, JSON.stringify(delivery.normalized), delivery.receivedAt);
      return { status: 202, code: "received" };
    });
  }
  ready(key: string) { const r = this.sql.exec<Receipt>("SELECT * FROM github_receipt WHERE event_key=?", key).toArray()[0]; return !!r && !this.reason(r) && r.state !== "suppressed" && this.app.authorization(r.installation_id, r.repository_id) === "allow"; }
  enqueued(keys: string[], inputKey: string) { for (const k of keys) this.sql.exec("UPDATE github_receipt SET state='enqueued',input_key=?,updated_at=? WHERE event_key=? AND state='held'", inputKey, Date.now(), k); }
  claim(inputKey: string): "start" | "wait" | "suppressed" {
    return this.storage.transactionSync(() => {
      const rows = this.sql.exec<Receipt>("SELECT * FROM github_receipt WHERE input_key=?", inputKey).toArray();
      if (rows.some(r => this.app.authorization(r.installation_id, r.repository_id) === "deny")) { for (const r of rows) this.suppress(r.event_key, "installation_not_authorized"); return "suppressed"; }
      if (rows.some(r => r.state === "suppressed")) { for (const r of rows) this.suppress(r.event_key, "batch_revoked"); return "suppressed"; }
      if (rows.some(r => this.app.authorization(r.installation_id, r.repository_id) === "wait")) return "wait";
      if (rows.some(r => r.state === "started" || r.state === "finished")) return "start";
      this.reauthorize();
      if (!rows.length || rows.some(r => r.state === "suppressed" || this.reason(r))) { for (const r of rows) this.suppress(r.event_key, "batch_revoked"); return "suppressed"; }
      if (this.sql.exec<{ paused: number }>("SELECT paused FROM event_source WHERE id='github'").one().paused) return "wait";
      this.sql.exec("UPDATE github_receipt SET state='started',updated_at=? WHERE input_key=? AND state='enqueued'", Date.now(), inputKey);
      return "start";
    });
  }
  finish(inputKey: string, outcome: string) { this.sql.exec("UPDATE github_receipt SET state='finished',outcome=?,updated_at=? WHERE input_key=? AND state IN ('enqueued','started')", outcome, Date.now(), inputKey); }
  prune() { this.sql.exec("DELETE FROM github_aux_receipt WHERE expires_at<=?", Date.now()); this.sql.exec("DELETE FROM github_receipt WHERE state IN ('suppressed','finished') AND updated_at < ?", Date.now() - RETENTION_MS); }
  private count() { return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM github_receipt WHERE quota=1").one().n; }
  private auxCount(kind: string) { return this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM github_aux_receipt WHERE kind=?", kind).one().n; }
  receipt(id: string) { return this.sql.exec<Receipt>("SELECT * FROM github_receipt WHERE delivery_id=?", id).toArray()[0] ?? this.sql.exec<Receipt>("SELECT * FROM github_aux_receipt WHERE delivery_id=?", id).toArray()[0] ?? null; }
  status() {
    return { ...this.snapshot(), count: this.count(), capacity: RECEIPT_LIMIT, pendingCapacity: PENDING_LIMIT, diagnostics: { generic: { count: this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM github_receipt WHERE generic=1").one().n, capacity: 200, pendingCapacity: 20 }, control: { count: this.auxCount("control"), capacity: CONTROL_LIMIT, ttlMs: CONTROL_RETENTION_MS }, noise: { count: this.auxCount("noise"), capacity: NOISE_LIMIT, ttlMs: NOISE_RETENTION_MS } }, receipts: this.sql.exec<Receipt>("SELECT * FROM github_receipt ORDER BY received_at DESC,rowid DESC LIMIT 50").toArray() };
  }
}
