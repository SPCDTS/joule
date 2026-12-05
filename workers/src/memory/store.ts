import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { PROFILE_MAX_BYTES, type MemoryInput, type MemoryKind, type MemoryPatch, type MemoryRow, type MemoryStatus, type Profile } from "./types";
import { rankMemoryCandidates, segmentQueryTokens } from "./search";
import { containsSecret } from "../shared/redact";
import { sha256Hex } from "../shared/hash";

export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ns TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fact','preference','rule','commitment','episode')),
  subject TEXT, text TEXT NOT NULL, since INTEGER, until INTEGER, due_at INTEGER, done_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','retired','orphaned','forgotten')),
  author TEXT NOT NULL, source_scope TEXT, source_message_id TEXT, source_turn_id TEXT,
  confidence REAL NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_recalled_at INTEGER, recall_count INTEGER NOT NULL DEFAULT 0, hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memories_ns_status_updated ON memories(ns, status, updated_at);
CREATE INDEX IF NOT EXISTS memories_hash ON memories(hash);
CREATE INDEX IF NOT EXISTS memories_due ON memories(ns, kind, status, due_at);
CREATE TABLE IF NOT EXISTS profile (ns TEXT PRIMARY KEY, text TEXT NOT NULL, revision TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS extract_queue (turn_id TEXT PRIMARY KEY, enqueued_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS extract_receipts (turn_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS extract_daily (day TEXT PRIMARY KEY, calls INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memory_tool_writes (turn_id TEXT PRIMARY KEY, writes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS thread_namespace (ns TEXT PRIMARY KEY);
DROP TRIGGER IF EXISTS memories_ai; DROP TRIGGER IF EXISTS memories_ad; DROP TRIGGER IF EXISTS memories_au; DROP TABLE IF EXISTS memories_fts;
DROP TRIGGER IF EXISTS memory_profile_invalidate; DROP TRIGGER IF EXISTS memory_profile_forget_invalidate;
DROP TRIGGER IF EXISTS memory_rule_protect_update; DROP TRIGGER IF EXISTS memory_rule_protect_aux_update;
DROP TRIGGER IF EXISTS memory_rule_protect_version_insert; DROP TRIGGER IF EXISTS memory_rule_protect_delete;
DROP TRIGGER IF EXISTS memory_rule_profile_insert; DROP TRIGGER IF EXISTS memory_rule_profile_update;
DROP TRIGGER IF EXISTS memory_history_label_insert; DROP TRIGGER IF EXISTS memory_history_label_update; DROP TRIGGER IF EXISTS memory_history_label_delete;
DROP TRIGGER IF EXISTS memory_history_version_insert; DROP TRIGGER IF EXISTS memory_history_version_update; DROP TRIGGER IF EXISTS memory_history_version_delete;
DROP TRIGGER IF EXISTS memory_history_append_insert; DROP VIEW IF EXISTS memory_history_append;
`;

export const nowSec = () => Math.floor(Date.now() / 1000);
export const sha256 = (text: string) => sha256Hex(text);
export const normalizeMemoryText = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim()
  .replace(/[A-Z]/g, c => c.toLowerCase()).replace(/[。．.!！?？;；,，\s]+$/u, "");
export const memoryHash = (ns: string, kind: MemoryKind, text: string) => sha256(`${ns}\n${kind}\n${normalizeMemoryText(text)}`);
export const effectiveMemory = (alias = "") => { const p = alias ? alias + "." : ""; return `(${p}since IS NULL OR ${p}since <= ?) AND (${p}kind = 'episode' OR ${p}until IS NULL OR ${p}until > ?)`; };
export const memoryIdentity = (row: Pick<MemoryRow, "hash" | "subject" | "kind" | "since" | "until" | "due_at">) =>
  JSON.stringify([row.hash, row.subject?.trim() || "", row.kind === "episode" ? [row.since, row.until] : null, row.kind === "commitment" ? row.due_at : null]);

export type MemoryQuery = { query?: string; kind?: MemoryKind; subject?: string; status?: MemoryStatus; history?: boolean; limit?: number };
export type MemoryListQuery = { status?: MemoryStatus | "all"; kind?: MemoryKind; query?: string; page?: number; limit?: number };
export class MemoryStoreError extends Error {}

export class MemoryStore {
  constructor(readonly db: SqliteDatabase, readonly ns: string, private readonly now = nowSec, private readonly ownerIds: readonly string[] = []) {}

  get(id: number, tx: SqliteExecutor = this.db): Promise<MemoryRow | undefined> {
    return tx.get<MemoryRow>("SELECT * FROM memories WHERE id = ? AND ns = ?", id, this.ns);
  }
  findActiveDuplicate(kind: MemoryKind, text: string, tx: SqliteExecutor = this.db, id: Pick<MemoryInput, "subject" | "since" | "until" | "due_at"> = {}) {
    return tx.get<MemoryRow>(`SELECT * FROM memories WHERE ns=? AND hash=? AND status='active' AND COALESCE(subject,'')=?
      AND (?<>'episode' OR (since IS ? AND until IS ?)) AND (?<>'commitment' OR due_at IS ?)
      AND (kind='episode' OR until IS NULL OR until>?) AND (since IS NULL OR since<=? OR since IS ?) ORDER BY id LIMIT 1`,
      this.ns, memoryHash(this.ns, kind, text), id.subject?.trim() || "", kind, id.since ?? null, id.until ?? null, kind, id.due_at ?? null, this.now(), this.now(), id.since ?? null);
  }
  async remember(input: Omit<MemoryInput, "ns">, options: { supersedes?: number; expectedUpdatedAt?: number } = {}, executor?: SqliteExecutor) {
    const text = input.text.trim(), subject = input.subject?.trim() || null;
    if (input.until != null && input.since != null && input.until <= input.since) throw new MemoryStoreError("invalid_time_range");
    if (!text || text.length > 500 || (subject?.length ?? 0) > 40) throw new MemoryStoreError("正文或 subject 长度无效");
    const write = async (tx: SqliteExecutor) => {
      const now = this.now(), duplicate = await this.findActiveDuplicate(input.kind, text, tx, input);
      if (input.author === "extractor" && !duplicate && await tx.get("SELECT id FROM memories WHERE ns=? AND hash=? AND COALESCE(subject,'')=? AND status='forgotten' LIMIT 1",
        this.ns, memoryHash(this.ns, input.kind, text), subject ?? "")) throw new MemoryStoreError("forgotten_suppressed");
      let superseded: MemoryRow | undefined;
      if (options.supersedes !== undefined && options.supersedes !== duplicate?.id) {
        const old = await this.get(options.supersedes, tx);
        if (!old || old.status !== "active") throw new MemoryStoreError("只能取代本会话的 active 条目，请先用 mem_search 查找");
        if (options.expectedUpdatedAt !== undefined && old.updated_at !== options.expectedUpdatedAt) throw new MemoryStoreError("changed_target");
        if (input.author === "extractor" && old.author !== "extractor") throw new MemoryStoreError("explicit_memory_protected");
        superseded = { ...old, status: "superseded", until: now, updated_at: now };
        await tx.run("UPDATE memories SET status='superseded', until=?, updated_at=? WHERE id=?", now, now, old.id);
      }
      let row = duplicate;
      if (row?.author === "extractor" && input.author !== "extractor") {
        row = await tx.get<MemoryRow>("UPDATE memories SET author=?, updated_at=? WHERE id=? RETURNING *", input.author, now, row.id) ?? row;
      }
      if (!row) {
        row = await tx.get<MemoryRow>(`INSERT INTO memories (ns, kind, subject, text, since, until, due_at, done_at, author,
          source_scope, source_message_id, source_turn_id, confidence, created_at, updated_at, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        this.ns, input.kind, subject, text, input.since ?? null, input.until ?? null, input.kind === "commitment" ? input.due_at ?? null : null,
        input.kind === "commitment" ? input.done_at ?? null : null, input.author, input.source_scope ?? null, input.source_message_id ?? null,
        input.source_turn_id ?? null, input.confidence ?? 1, now, now, memoryHash(this.ns, input.kind, text));
        if (!row) throw new MemoryStoreError("记忆写入失败");
      }
      return { row, duplicate: !!duplicate, superseded };
    };
    return executor ? write(executor) : this.db.transaction(write);
  }
  async update(id: number, patch: MemoryPatch, by: string): Promise<MemoryRow> {
    return this.db.transaction(async tx => {
      const before = await this.get(id, tx);
      if (!before) throw new MemoryStoreError("not_found");
      if (before.status !== "active") throw new MemoryStoreError("只能修改本会话的 active 条目");
      const kind = patch.kind ?? before.kind, since = patch.since === undefined ? before.since : patch.since, until = patch.until === undefined ? before.until : patch.until;
      if (since != null && until != null && until <= since) throw new MemoryStoreError("invalid_time_range");
      const sets: string[] = [], args: SqliteValue[] = [], set = (k: string, v: SqliteValue) => { sets.push(`${k} = ?`); args.push(v); };
      if (patch.kind !== undefined) { set("kind", kind); set("hash", memoryHash(this.ns, kind, patch.text?.trim() || before.text)); }
      if (patch.text !== undefined) {
        const text = patch.text.trim();
        if (!text || text.length > 500) throw new MemoryStoreError("正文须为 1～500 字");
        set("text", text); set("hash", memoryHash(this.ns, kind, text));
      }
      if (patch.subject !== undefined) {
        if ((patch.subject?.trim().length ?? 0) > 40) throw new MemoryStoreError("subject 不超过 40 字");
        set("subject", patch.subject?.trim() || null);
      }
      if (kind !== "commitment" && (patch.due_at != null || patch.done_at != null)) throw new MemoryStoreError("due_at / done_at 只适用于 commitment");
      for (const k of ["since", "until", "due_at", "done_at"] as const) if (patch[k] !== undefined) set(k, patch[k]);
      if (kind !== "commitment" && before.kind === "commitment") { set("due_at", null); set("done_at", null); }
      if (!sets.length) throw new MemoryStoreError("没有要修改的字段");
      if (before.author === "extractor" && by !== "extractor") set("author", by);
      set("updated_at", this.now());
      return (await tx.get<MemoryRow>(`UPDATE memories SET ${sets.join(", ")} WHERE id = ? AND ns = ? RETURNING *`, ...args, id, this.ns))!;
    });
  }
  async forget(id: number): Promise<boolean> {
    return !!(await this.db.get("UPDATE memories SET status='forgotten', updated_at=? WHERE id=? AND ns=? AND status='active' RETURNING id", this.now(), id, this.ns));
  }
  async restore(id: number, by = "dashboard"): Promise<MemoryRow | undefined> {
    const row = await this.get(id);
    return !row ? undefined : row.status === "active" ? row : this.db.get<MemoryRow>("UPDATE memories SET status='active', author=?, updated_at=? WHERE id=? AND ns=? RETURNING *", by, this.now(), id, this.ns);
  }
  async search(q: MemoryQuery): Promise<{ rows: MemoryRow[]; fallback: boolean }> {
    const args: SqliteValue[] = [this.ns, q.status ?? "active"], parts = ["ns = ?", "status = ?"];
    if ((q.status ?? "active") === "active" && !q.history) { parts.push(effectiveMemory()); args.push(this.now(), this.now()); }
    if (q.kind) { parts.push("kind = ?"); args.push(q.kind); }
    if (q.subject) { parts.push("subject = ?"); args.push(q.subject.trim()); }
    const raw = q.query?.trim();
    if (!raw) {
      const order = q.kind === "commitment" ? "due_at IS NULL, due_at, id" : "updated_at DESC, id DESC";
      return { rows: await this.db.all<MemoryRow>(`SELECT * FROM memories WHERE ${parts.join(" AND ")} ORDER BY ${order} LIMIT ?`, ...args, Math.min(20, Math.max(1, q.limit ?? 20))), fallback: false };
    }
    const terms = [...new Set([raw, ...raw.split(/\s+/).filter(Boolean).slice(0, 8), ...segmentQueryTokens(raw, 10).map(t => t.term)])].slice(0, 12);
    parts.push(`(${terms.map(() => "instr(lower(text), lower(?)) > 0 OR instr(lower(COALESCE(subject, '')), lower(?)) > 0").join(" OR ")})`);
    for (const t of terms) args.push(t, t);
    return rankMemoryCandidates(raw, await this.db.all<MemoryRow>(`SELECT * FROM memories WHERE ${parts.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT 120`, ...args), q.limit ?? 10);
  }
  async list(q: MemoryListQuery = {}) {
    const limit = Math.min(100, Math.max(1, q.limit ?? 40)), page = Math.max(1, q.page ?? 1);
    const parts = ["ns = ?"], args: SqliteValue[] = [this.ns];
    if (q.status !== "all") { parts.push("status = ?"); args.push(q.status ?? "active"); }
    if (q.kind) { parts.push("kind = ?"); args.push(q.kind); }
    const id = /^#([1-9]\d{0,14})$/.exec(q.query?.trim() ?? "");
    if (id) { parts.push("id = ?"); args.push(Number(id[1])); }
    for (const t of (id ? undefined : q.query)?.trim().split(/\s+/).filter(Boolean).slice(0, 5) ?? []) {
      parts.push("(instr(lower(text), lower(?)) > 0 OR instr(lower(COALESCE(subject, '')), lower(?)) > 0)"); args.push(t, t);
    }
    const total = (await this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM memories WHERE ${parts.join(" AND ")}`, ...args))?.n ?? 0;
    const items = await this.db.all<MemoryRow>(`SELECT * FROM memories WHERE ${parts.join(" AND ")} ORDER BY id DESC LIMIT ? OFFSET ?`, ...args, limit, (page - 1) * limit);
    return { items, total, page, limit, profile: await this.profile() };
  }
  openCommitments() {
    return this.db.all<MemoryRow>(
      `SELECT * FROM memories WHERE ns=? AND kind='commitment' AND status='active' AND done_at IS NULL AND ${effectiveMemory()}
       ORDER BY due_at IS NULL, due_at, CASE WHEN author = 'extractor' THEN 1 ELSE 0 END, updated_at DESC, id DESC LIMIT 10`,
      this.ns, this.now(), this.now(),
    );
  }
  async touchRecall(ids: readonly number[]) {
    await this.db.transaction(async tx => { for (const id of ids) await tx.run("UPDATE memories SET last_recalled_at=?, recall_count=recall_count+1 WHERE ns=? AND id=?", this.now(), this.ns, id); });
  }
  profileEntries(tx: SqliteExecutor = this.db) {
    const trusted = ["dashboard", "admin", "admin:web", ...this.ownerIds.map(id => `qq:${id}`)];
    return tx.all<MemoryRow>(`SELECT * FROM memories WHERE ns=? AND status='active'
      AND (kind IN ('fact','preference') OR (kind='rule' AND ((?='owner' AND author<>'extractor') OR (?<>'owner' AND author IN (${trusted.map(() => "?").join(",")})))))
      AND (?<>'owner' OR subject IS NULL OR subject='self') AND ${effectiveMemory()} ORDER BY id`, this.ns, this.ns, this.ns, ...trusted, this.ns, this.now(), this.now());
  }
  async profile(tx: SqliteExecutor = this.db): Promise<Profile & { updated_at: number }> {
    return (await tx.get<Profile & { updated_at: number }>("SELECT text, revision, updated_at FROM profile WHERE ns = ?", this.ns)) ?? { text: "", revision: "none", updated_at: 0 };
  }
  async profileDeltas(tx: SqliteExecutor = this.db): Promise<{ profile: Profile; deltas: MemoryRow[] }> {
    const p = await this.profile(tx), entries = await this.profileEntries(tx);
    return { profile: { text: p.text, revision: p.revision }, deltas: (!p.text.trim() ? entries : entries.filter(r => r.updated_at > p.updated_at)).slice(-10) };
  }
  async writeProfile(text: string, expected: string, updatedAt?: number): Promise<{ ok: boolean; current: Profile }> {
    text = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (new TextEncoder().encode(text).byteLength > PROFILE_MAX_BYTES) throw new MemoryStoreError("画像超过 4 KiB 上限");
    if (containsSecret(text)) throw new MemoryStoreError("画像包含凭据样式的内容，禁止保存");
    return this.db.transaction(async tx => {
      const current = await this.profile(tx);
      if (current.revision !== expected) return { ok: false, current: { text: current.text, revision: current.revision } };
      const clean = text.trim() ? text : "", revision = clean ? sha256(clean).slice(0, 16) : "none";
      if (!clean) await tx.run("DELETE FROM profile WHERE ns = ?", this.ns);
      else await tx.run("INSERT INTO profile(ns,text,revision,updated_at) VALUES (?,?,?,?) ON CONFLICT(ns) DO UPDATE SET text=excluded.text,revision=excluded.revision,updated_at=excluded.updated_at",
        this.ns, clean, revision, updatedAt ?? this.now());
      return { ok: true, current: { text: clean, revision } };
    });
  }
  async takeToolWrite(turnId: string) {
    if (!await this.db.get("INSERT INTO memory_tool_writes(turn_id, writes) VALUES (?, 1) ON CONFLICT(turn_id) DO UPDATE SET writes=writes+1 WHERE writes < 20 RETURNING turn_id", turnId)) {
      throw new MemoryStoreError("本轮写入记忆已达上限（20 次）；本轮请勿重试，下一轮再写入。");
    }
  }
}
