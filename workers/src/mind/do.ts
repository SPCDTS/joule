import { canonicalProposalPayload } from "../agency/policy";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { normalizeMemorySearchText, rankMindCandidates, segmentQueryTokens } from "../memory/search";
import { notifyAdmin } from "../requests/live-hub";
import { containsSecret, redactInPlace } from "../shared/redact";
import { buildProjection } from "./projection";
import { normalizeMemoryKey } from "./canonical";
import { MIND_SCHEMA } from "./schema";
import type { SemanticConsolidationMutation } from "./semantic";
import type {
  ActionProposalRecord,
  ActionProposalStatus,
  CommitmentRecord,
  ConversationRecord,
  ExternalInboxItem,
  MindDomain,
  MindMemoryRecord,
  MindProjection,
  MindTrust,
  MindVisibility,
  OwnerProfile,
  PersonIdentityRecord,
  PersonRecord,
  ProjectionAudience,
  SelfIdentity,
} from "./types";

export type LegacyMemorySnapshot = {
  profileText: string;
  entries: Array<{
    id: number;
    kind: string;
    text: string;
    subject: string | null;
    due_at: number | null;
    done_at: number | null;
    since?: number | null;
    until?: number | null;
    author: string;
    source_scope: string;
    created_at: number;
    updated_at: number;
  }>;
};

type SelfRow = { id: string; name: string; persona: string; boundaries: string; style: string; updated_at: number };
type OwnerRow = { id: string; summary: string; preferences: string; updated_at: number };
type PersonRow = { id: string; display_name: string; relationship: string; notes: string; created_at: number; updated_at: number };
type IdentityRow = { id: string; person_id: string; channel: "qq" | "email" | "github" | "web"; external_id: string; created_at: number };
type MemoryRow = { id: string; domain: MindDomain; visibility: MindVisibility; trust: MindTrust; kind: string; text: string; text_norm?: string | null; subject_person_id: string | null; source_thread: string; author: string; due_at: number | null; done_at: number | null; status: "active" | "forgotten" | "done"; created_at: number; updated_at: number };
type CommitmentRow = { id: string; title: string; detail: string; status: "active" | "done" | "cancelled"; due_at: number | null; thread: string; person_id: string | null; fired_at: number | null; created_at: number; updated_at: number };
type InboxRow = { id: string; channel: "qq" | "email"; source_thread: string; sender_id: string; sender_label: string; summary: string; raw_excerpt: string; status: "unread" | "acked" | "dismissed"; created_at: number; updated_at: number };
type ProposalRow = { id: string; tier: 0 | 1 | 2; action: string; summary: string; payload_json: string; source_thread: string; status: ActionProposalStatus; result_json: string | null; created_at: number; decided_at: number | null };

const toProposal = (r: ProposalRow): ActionProposalRecord => ({
  id: r.id, tier: r.tier, action: r.action, summary: r.summary, payloadJson: r.payload_json,
  sourceThread: r.source_thread, status: r.status, resultJson: r.result_json, createdAt: r.created_at, decidedAt: r.decided_at,
});

const toSelf = (r: SelfRow | undefined): SelfIdentity => r
  ? { id: "self", name: r.name, persona: r.persona, boundaries: r.boundaries, style: r.style, updatedAt: r.updated_at }
  : { id: "self", name: "Joule", persona: "", boundaries: "", style: "", updatedAt: 0 };

const toOwner = (r: OwnerRow | undefined): OwnerProfile => r
  ? { id: "owner", summary: r.summary, preferences: r.preferences, updatedAt: r.updated_at }
  : { id: "owner", summary: "", preferences: "", updatedAt: 0 };

const toPerson = (r: PersonRow): PersonRecord => ({ id: r.id, displayName: r.display_name, relationship: r.relationship, notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at });
const toIdentity = (r: IdentityRow): PersonIdentityRecord => ({ id: r.id, personId: r.person_id, channel: r.channel, externalId: r.external_id, createdAt: r.created_at });
const toMemory = (r: MemoryRow): MindMemoryRecord => ({
  id: r.id, domain: r.domain, visibility: r.visibility, trust: r.trust, kind: r.kind, text: r.text,
  subjectPersonId: r.subject_person_id, sourceThread: r.source_thread, author: r.author,
  dueAt: r.due_at, doneAt: r.done_at, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
});
const toCommitment = (r: CommitmentRow): CommitmentRecord => ({
  id: r.id, title: r.title, detail: r.detail, status: r.status, dueAt: r.due_at,
  thread: r.thread, personId: r.person_id, firedAt: r.fired_at, createdAt: r.created_at, updatedAt: r.updated_at,
});
const toInbox = (r: InboxRow): ExternalInboxItem => ({
  id: r.id, channel: r.channel, sourceThread: r.source_thread, senderId: r.sender_id, senderLabel: r.sender_label,
  summary: r.summary, rawExcerpt: r.raw_excerpt, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
});

function guardSecret(...values: Array<string | undefined | null>) {
  for (const v of values) if (v && containsSecret(v)) throw new Error("mind_secret_forbidden");
}

const normalizeSubject = (subject: string | null | undefined) => subject?.trim() || null;

export class MindDO extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private initialized?: Promise<void>;

  private initialize(): Promise<void> {
    return this.initialized ??= (async () => {
      this.sql.exec(MIND_SCHEMA);
      this.sql.exec("DROP TABLE IF EXISTS backfill_state;");
      const cols = this.sql.exec<{ name: string }>("PRAGMA table_info(memories)").toArray();
      if (!cols.some(c => c.name === "text_norm")) {
        this.sql.exec("ALTER TABLE memories ADD COLUMN text_norm TEXT");
      }
      const unindexed = this.sql.exec<{ id: string; text: string }>("SELECT id, text FROM memories WHERE text_norm IS NULL").toArray();
      if (unindexed.length) {
        this.ctx.storage.transactionSync(() => {
          for (const r of unindexed) {
            this.sql.exec("UPDATE memories SET text_norm=? WHERE id=?", normalizeMemorySearchText(r.text), r.id);
          }
        });
      }
    })().catch(e => { this.initialized = undefined; throw e; });
  }

  async getSelf(): Promise<SelfIdentity> {
    await this.initialize();
    return toSelf(this.sql.exec<SelfRow>("SELECT * FROM self_identity WHERE id='self'").toArray()[0]);
  }

  async updateSelf(patch: { name?: string; persona?: string; boundaries?: string; style?: string }): Promise<SelfIdentity> {
    await this.initialize();
    guardSecret(patch.name, patch.persona, patch.boundaries, patch.style);
    const cur = await this.getSelf(), now = Date.now();
    const next: SelfIdentity = {
      id: "self",
      name: (patch.name ?? cur.name).trim() || "Joule",
      persona: patch.persona ?? cur.persona,
      boundaries: patch.boundaries ?? cur.boundaries,
      style: patch.style ?? cur.style,
      updatedAt: now,
    };
    this.sql.exec(
      "INSERT INTO self_identity(id,name,persona,boundaries,style,updated_at) VALUES('self',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,persona=excluded.persona,boundaries=excluded.boundaries,style=excluded.style,updated_at=excluded.updated_at",
      next.name, next.persona, next.boundaries, next.style, now,
    );
    return next;
  }

  async getOwnerProfile(): Promise<OwnerProfile> {
    await this.initialize();
    return toOwner(this.sql.exec<OwnerRow>("SELECT * FROM owner_profile WHERE id='owner'").toArray()[0]);
  }

  async updateOwnerProfile(patch: { summary?: string; preferences?: string }): Promise<OwnerProfile> {
    await this.initialize();
    guardSecret(patch.summary, patch.preferences);
    const cur = await this.getOwnerProfile(), now = Date.now();
    const next: OwnerProfile = { id: "owner", summary: patch.summary ?? cur.summary, preferences: patch.preferences ?? cur.preferences, updatedAt: now };
    this.sql.exec(
      "INSERT INTO owner_profile(id,summary,preferences,updated_at) VALUES('owner',?,?,?) ON CONFLICT(id) DO UPDATE SET summary=excluded.summary,preferences=excluded.preferences,updated_at=excluded.updated_at",
      next.summary, next.preferences, now,
    );
    return next;
  }

  async upsertPerson(input: { id?: string; displayName: string; relationship?: string; notes?: string; channel?: "qq" | "email" | "github" | "web"; externalId?: string }): Promise<PersonRecord> {
    await this.initialize();
    guardSecret(input.displayName, input.relationship, input.notes, input.externalId);
    const now = Date.now();
    let existing = input.id ? this.sql.exec<PersonRow>("SELECT * FROM people WHERE id=?", input.id).toArray()[0] : undefined;
    if (!existing && input.channel && input.externalId) {
      const link = this.sql.exec<IdentityRow>("SELECT * FROM person_identities WHERE channel=? AND external_id=?", input.channel, input.externalId).toArray()[0];
      if (link) existing = this.sql.exec<PersonRow>("SELECT * FROM people WHERE id=?", link.person_id).toArray()[0];
    }
    const id = existing?.id ?? input.id ?? crypto.randomUUID();
    const name = input.displayName.trim() || existing?.display_name || "未命名联系人";
    const rel = input.relationship ?? existing?.relationship ?? "";
    const notes = input.notes ?? existing?.notes ?? "";
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO people(id,display_name,relationship,notes,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,relationship=excluded.relationship,notes=excluded.notes,updated_at=excluded.updated_at",
        id, name, rel, notes, existing?.created_at ?? now, now,
      );
      if (input.channel && input.externalId) {
        this.sql.exec(
          "INSERT OR REPLACE INTO person_identities(id,person_id,channel,external_id,created_at) VALUES(?,?,?,?,?)",
          crypto.randomUUID(), id, input.channel, input.externalId.trim(), now,
        );
      }
    });
    return toPerson(this.sql.exec<PersonRow>("SELECT * FROM people WHERE id=?", id).one());
  }

  async linkIdentity(personId: string, channel: "qq" | "email" | "github" | "web", externalId: string): Promise<PersonIdentityRecord> {
    await this.initialize();
    guardSecret(externalId);
    const person = this.sql.exec<PersonRow>("SELECT * FROM people WHERE id=?", personId).toArray()[0];
    if (!person) throw new Error("mind_person_not_found");
    const id = crypto.randomUUID(), now = Date.now();
    this.sql.exec("INSERT OR REPLACE INTO person_identities(id,person_id,channel,external_id,created_at) VALUES(?,?,?,?,?)", id, personId, channel, externalId.trim(), now);
    return toIdentity(this.sql.exec<IdentityRow>("SELECT * FROM person_identities WHERE id=?", id).one());
  }

  async findPersonByIdentity(channel: "qq" | "email" | "github" | "web", externalId: string): Promise<PersonRecord | undefined> {
    await this.initialize();
    const link = this.sql.exec<IdentityRow>("SELECT * FROM person_identities WHERE channel=? AND external_id=?", channel, externalId).toArray()[0];
    if (!link) return undefined;
    const row = this.sql.exec<PersonRow>("SELECT * FROM people WHERE id=?", link.person_id).toArray()[0];
    return row ? toPerson(row) : undefined;
  }

  async ensureExternalPerson(channel: "qq" | "email", externalId: string, displayName?: string): Promise<PersonRecord> {
    const existing = await this.findPersonByIdentity(channel, externalId);
    if (existing) return existing;
    return this.upsertPerson({ displayName: displayName?.trim() || `${channel}:${externalId}`, channel, externalId });
  }

  async listPeople(): Promise<Array<PersonRecord & { identities: PersonIdentityRecord[] }>> {
    await this.initialize();
    const people = this.sql.exec<PersonRow>("SELECT * FROM people ORDER BY updated_at DESC").toArray().map(toPerson);
    const links = this.sql.exec<IdentityRow>("SELECT * FROM person_identities ORDER BY created_at").toArray().map(toIdentity);
    return people.map(p => ({ ...p, identities: links.filter(l => l.personId === p.id) }));
  }

  private findActiveMemoryDuplicate(
    scope: { domain: MindDomain; visibility: MindVisibility; subjectPersonId: string | null; text: string },
    excludeId?: string,
  ): MemoryRow | undefined {
    const normKey = normalizeMemoryKey(scope.text);
    const subjKey = scope.subjectPersonId ?? "";
    const rows = (
      excludeId
        ? this.sql.exec<MemoryRow>(
            "SELECT * FROM memories WHERE domain=? AND visibility=? AND COALESCE(subject_person_id,'')=? AND status='active' AND id!=?",
            scope.domain, scope.visibility, subjKey, excludeId,
          )
        : this.sql.exec<MemoryRow>(
            "SELECT * FROM memories WHERE domain=? AND visibility=? AND COALESCE(subject_person_id,'')=? AND status='active'",
            scope.domain, scope.visibility, subjKey,
          )
    ).toArray();
    return rows.find(r => normalizeMemoryKey(r.text) === normKey);
  }

  async remember(input: {
    domain: MindDomain;
    visibility: MindVisibility;
    trust: MindTrust;
    kind?: string;
    text: string;
    subjectPersonId?: string | null;
    sourceThread: string;
    author: string;
    dueAt?: number | null;
    supersedesId?: string;
  }): Promise<MindMemoryRecord> {
    await this.initialize();
    const text = input.text.trim();
    if (!text) throw new Error("mind_empty_memory");
    guardSecret(text);
    const normKey = normalizeMemoryKey(text);
    const subj = normalizeSubject(input.subjectPersonId);
    const now = Date.now();
    const row = this.ctx.storage.transactionSync(() => {
      const dup = this.findActiveMemoryDuplicate({
        domain: input.domain,
        visibility: input.visibility,
        subjectPersonId: subj,
        text,
      });
      if (dup) {
        if (input.supersedesId && input.supersedesId !== dup.id) {
          const prev = this.sql.exec<MemoryRow>("SELECT * FROM memories WHERE id=? AND status='active'", input.supersedesId).toArray()[0];
          if (prev && (input.author !== "extractor" || prev.author === "extractor")) {
            this.sql.exec("UPDATE memories SET status='forgotten',updated_at=? WHERE id=?", now, prev.id);
          }
        }
        if (dup.author === "extractor" && input.author !== "extractor") {
          this.sql.exec("UPDATE memories SET author=?,updated_at=? WHERE id=?", input.author, now, dup.id);
        }
        return this.sql.exec<MemoryRow>("SELECT * FROM memories WHERE id=?", dup.id).one();
      }
      if (input.author === "extractor") {
        const forgotten = this.sql.exec<{ text: string }>(
          "SELECT text FROM memories WHERE domain=? AND visibility=? AND COALESCE(subject_person_id,'')=? AND status='forgotten'",
          input.domain, input.visibility, subj ?? "",
        ).toArray();
        if (forgotten.some(r => normalizeMemoryKey(r.text) === normKey)) {
          throw new Error("mind_forgotten_suppressed");
        }
      }
      const id = crypto.randomUUID();
      if (input.supersedesId) {
        const prev = this.sql.exec<MemoryRow>("SELECT * FROM memories WHERE id=? AND status='active'", input.supersedesId).toArray()[0];
        if (prev && (input.author !== "extractor" || prev.author === "extractor")) {
          this.sql.exec("UPDATE memories SET status='forgotten',updated_at=? WHERE id=?", now, prev.id);
        }
      }
      this.sql.exec(
        "INSERT INTO memories(id,domain,visibility,trust,kind,text,text_norm,subject_person_id,source_thread,author,due_at,done_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,'active',?,?)",
        id, input.domain, input.visibility, input.trust, input.kind ?? input.domain, text, normalizeMemorySearchText(text), subj, input.sourceThread, input.author, input.dueAt ?? null, now, now,
      );
      return this.sql.exec<MemoryRow>("SELECT * FROM memories WHERE id=?", id).one();
    });
    return toMemory(row);
  }

  private collectOverflowCandidates(
    whereSql: string,
    args: Array<string | number>,
    qNorm: string,
    tokens: ReadonlyArray<{ term: string; weight: number }>,
    terms: readonly string[],
    limit: number,
    initialRows: readonly MemoryRow[],
  ): { pool: MemoryRow[]; totalDocs: number; termDf: Map<string, number> } {
    const col = "COALESCE(text_norm, lower(text))";
    const byId = new Map<string, MemoryRow>(initialRows.map(r => [r.id, r]));
    const dfSelect = ["COUNT(*) AS n", ...terms.map((_, i) => `SUM(CASE WHEN instr(${col}, ?)>0 THEN 1 ELSE 0 END) AS df_${i}`)].join(", ");
    const statsRow = this.sql.exec<Record<string, number | null>>(`SELECT ${dfSelect} FROM memories WHERE ${whereSql}`, ...terms, ...args).one();
    const totalDocs = Math.max(initialRows.length, Number(statsRow.n ?? initialRows.length));
    const termDf = new Map(terms.map((term, i) => [term, Number(statsRow[`df_${i}`] ?? 0)]));
    const collect = (extraSql: string, extraArgs: Array<string | number>, cap: number) => {
      for (const r of this.sql.exec<MemoryRow>(`SELECT * FROM memories WHERE ${whereSql} AND ${extraSql} ORDER BY updated_at DESC LIMIT ?`, ...args, ...extraArgs, cap).toArray()) {
        byId.set(r.id, r);
      }
    };

    if ((termDf.get(qNorm) ?? 0) > 0) collect(`instr(${col}, ?)>0`, [qNorm], Math.max(limit, 100));
    if (tokens.length >= 2) collect(tokens.map(() => `instr(${col}, ?)>0`).join(" AND "), tokens.map(t => t.term), Math.max(limit, 100));
    const perTermLimit = Math.max(limit, 60);
    const sortedTokens = [...tokens].sort((a, b) => (termDf.get(a.term) ?? 0) - (termDf.get(b.term) ?? 0) || b.weight - a.weight);
    for (const tok of sortedTokens) {
      if (tok.term === qNorm || (termDf.get(tok.term) ?? 0) === 0) continue;
      collect(`instr(${col}, ?)>0`, [tok.term], perTermLimit);
    }
    return { pool: [...byId.values()], totalDocs, termDf };
  }

  private queryScoredMemories(where: string[], args: Array<string | number>, query?: string, rawLimit = 30): MindMemoryRecord[] {
    const limit = Math.min(100, Math.max(1, rawLimit));
    const q = (query ?? "").trim();
    if (!q) {
      return this.sql.exec<MemoryRow>(`SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`, ...args, limit).toArray().map(toMemory);
    }
    const qNorm = normalizeMemorySearchText(q);
    if (!qNorm) return [];
    const tokens = segmentQueryTokens(q, 12);
    const terms = [...new Set([qNorm, ...tokens.map(t => t.term)])];
    const col = "COALESCE(text_norm, lower(text))";
    const whereSql = where.join(" AND ");
    const matchOr = terms.map(() => `instr(${col}, ?) > 0`).join(" OR ");
    const sqlScoreParts = [
      `CASE WHEN ${col}=? THEN 1000 WHEN instr(${col}, ?)>0 THEN 500 ELSE 0 END`,
      ...tokens.map(t => `CASE WHEN instr(${col}, ?)>0 THEN ${Number((t.weight * 10).toFixed(4))} ELSE 0 END`),
      "CASE WHEN author!='extractor' THEN 0.5 ELSE 0 END",
    ];
    const scoreArgs: Array<string | number> = [qNorm, qNorm, ...tokens.map(t => t.term)];
    const CANDIDATE_CAP = 300;
    const rows = this.sql.exec<MemoryRow>(
      `SELECT * FROM memories WHERE ${whereSql} AND (${matchOr}) ORDER BY (${sqlScoreParts.join(" + ")}) DESC, updated_at DESC LIMIT ?`,
      ...args, ...terms, ...scoreArgs, CANDIDATE_CAP + 1,
    ).toArray();
    if (!rows.length) return [];

    const overflow = rows.length > CANDIDATE_CAP
      ? this.collectOverflowCandidates(whereSql, args, qNorm, tokens, terms, limit, rows.slice(0, CANDIDATE_CAP))
      : undefined;
    const pool = overflow ? overflow.pool : rows;
    return rankMindCandidates(
      q,
      pool.map(r => ({ ...r, textNorm: r.text_norm ?? undefined, updatedAt: r.updated_at })),
      limit,
      overflow ? { totalDocs: overflow.totalDocs, termDf: overflow.termDf } : undefined,
    ).map(toMemory);
  }

  async searchMemories(opts: { query?: string; domain?: MindDomain; visibility?: MindVisibility; personId?: string; includeExternalUnverified?: boolean; limit?: number } = {}): Promise<MindMemoryRecord[]> {
    await this.initialize();
    const where = ["status='active'"], args: Array<string | number> = [];
    if (opts.domain) { where.push("domain=?"); args.push(opts.domain); }
    if (opts.visibility) { where.push("visibility=?"); args.push(opts.visibility); }
    if (opts.personId) { where.push("subject_person_id=?"); args.push(opts.personId); }
    if (!opts.includeExternalUnverified) where.push("trust!='external_unverified'");
    return this.queryScoredMemories(where, args, opts.query, opts.limit);
  }

  async searchExternalMemories(opts: { channel: "qq" | "email"; senderId: string; query?: string; domain?: MindDomain; limit?: number }): Promise<MindMemoryRecord[]> {
    await this.initialize();
    const person = opts.senderId ? await this.findPersonByIdentity(opts.channel, opts.senderId) : undefined;
    const where = [
      "status='active'",
      "(visibility='public_self' OR (visibility='shared_with_person' AND subject_person_id=?))",
    ];
    const args: Array<string | number> = [person?.id ?? ""];
    if (opts.domain) { where.push("domain=?"); args.push(opts.domain); }
    return this.queryScoredMemories(where, args, opts.query, opts.limit);
  }

  async listMemories(opts: { query?: string; domain?: MindDomain; visibility?: MindVisibility; status?: "active" | "forgotten" | "done" | "all"; page?: number; limit?: number } = {}): Promise<{ items: MindMemoryRecord[]; total: number; page: number; limit: number }> {
    await this.initialize();
    const where: string[] = [], args: Array<string | number> = [];
    if (opts.status && opts.status !== "all") { where.push("status=?"); args.push(opts.status); }
    else if (!opts.status) where.push("status='active'");
    if (opts.domain) { where.push("domain=?"); args.push(opts.domain); }
    if (opts.visibility) { where.push("visibility=?"); args.push(opts.visibility); }
    const q = (opts.query ?? "").trim();
    for (const kw of q ? segmentQueryTokens(q, 6).map(t => t.term) : []) {
      where.push("instr(COALESCE(text_norm, lower(text)), ?) > 0");
      args.push(kw);
    }
    const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(100, Math.max(1, opts.limit ?? 30));
    const page = Math.max(1, opts.page ?? 1);
    const offset = (page - 1) * limit;
    const total = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM memories${clause}`, ...args).one().n;
    const items = this.sql.exec<MemoryRow>(`SELECT * FROM memories${clause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`, ...args, limit, offset).toArray().map(toMemory);
    return { items, total, page, limit };
  }

  async updateMemory(id: string, patch: { text?: string; domain?: MindDomain; visibility?: MindVisibility; kind?: string; subjectPersonId?: string | null }): Promise<MindMemoryRecord | undefined> {
    await this.initialize();
    if (patch.text !== undefined) {
      const trimmed = patch.text.trim();
      if (!trimmed) throw new Error("mind_empty_memory");
      guardSecret(trimmed);
    }
    if (patch.kind !== undefined) guardSecret(patch.kind);
    if (patch.subjectPersonId) guardSecret(patch.subjectPersonId);
    const now = Date.now();
    const row = this.ctx.storage.transactionSync(() => {
      const cur = this.sql.exec<MemoryRow>("SELECT * FROM memories WHERE id=?", id).toArray()[0];
      if (!cur) return undefined;
      const nextText = (patch.text ?? cur.text).trim();
      if (!nextText) throw new Error("mind_empty_memory");
      guardSecret(nextText);
      const nextDomain = patch.domain ?? cur.domain;
      const nextVisibility = patch.visibility ?? cur.visibility;
      const nextSubject = patch.subjectPersonId !== undefined ? normalizeSubject(patch.subjectPersonId) : normalizeSubject(cur.subject_person_id);
      if (cur.status === "active" && this.findActiveMemoryDuplicate({
        domain: nextDomain,
        visibility: nextVisibility,
        subjectPersonId: nextSubject,
        text: nextText,
      }, cur.id)) {
        throw new Error("mind_memory_conflict");
      }
      const sets: string[] = ["text=?", "text_norm=?", "updated_at=?", "author=CASE WHEN author='extractor' THEN 'dashboard' ELSE author END"];
      const args: Array<string | number | null> = [nextText, normalizeMemorySearchText(nextText), now];
      if (patch.domain !== undefined) { sets.push("domain=?"); args.push(nextDomain); }
      if (patch.visibility !== undefined) { sets.push("visibility=?"); args.push(nextVisibility); }
      if (patch.kind !== undefined) { sets.push("kind=?"); args.push(patch.kind); }
      if (patch.subjectPersonId !== undefined) { sets.push("subject_person_id=?"); args.push(nextSubject); }
      return this.sql.exec<MemoryRow>(`UPDATE memories SET ${sets.join(", ")} WHERE id=? RETURNING *`, ...args, id).toArray()[0];
    });
    return row ? toMemory(row) : undefined;
  }

  async restoreMemory(id: string): Promise<MindMemoryRecord | undefined> {
    await this.initialize();
    const now = Date.now();
    const row = this.ctx.storage.transactionSync(() => {
      const cur = this.sql.exec<MemoryRow>("SELECT * FROM memories WHERE id=? AND status='forgotten'", id).toArray()[0];
      if (!cur) return undefined;
      if (this.findActiveMemoryDuplicate({
        domain: cur.domain,
        visibility: cur.visibility,
        subjectPersonId: normalizeSubject(cur.subject_person_id),
        text: cur.text,
      }, cur.id)) {
        throw new Error("mind_memory_conflict");
      }
      return this.sql.exec<MemoryRow>(
        "UPDATE memories SET status='active',updated_at=?,author=CASE WHEN author='extractor' THEN 'dashboard' ELSE author END WHERE id=? AND status='forgotten' RETURNING *",
        now, id,
      ).toArray()[0];
    });
    return row ? toMemory(row) : undefined;
  }

  async dedupMemories(): Promise<{ dedup: number }> {
    await this.initialize();
    const rows = this.sql.exec<MemoryRow>(
      "SELECT * FROM memories WHERE status='active' ORDER BY CASE WHEN author='extractor' THEN 1 ELSE 0 END, created_at ASC, id ASC",
    ).toArray();
    const seen = new Set<string>();
    const now = Date.now();
    let dedup = 0;
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        const key = `${r.domain}\n${r.visibility}\n${r.subject_person_id ?? ""}\n${normalizeMemoryKey(r.text)}`;
        if (!seen.has(key)) { seen.add(key); continue; }
        this.sql.exec("UPDATE memories SET status='forgotten',updated_at=? WHERE id=?", now, r.id);
        dedup++;
      }
    });
    return { dedup };
  }

  async activeMemoriesForConsolidation(limit = 2000): Promise<MindMemoryRecord[]> {
    await this.initialize();
    const cap = Math.min(5000, Math.max(1, Math.trunc(limit)));
    return this.sql.exec<MemoryRow>(
      "SELECT * FROM memories WHERE status='active' AND trust!='external_unverified' ORDER BY updated_at DESC, created_at DESC, id ASC LIMIT ?",
      cap,
    ).toArray().map(toMemory);
  }

  async applySemanticConsolidations(
    actions: readonly SemanticConsolidationMutation[],
  ): Promise<{ merged: number; superseded: number; forgotten: number; skipped: number; forgottenIds: string[] }> {
    await this.initialize();
    const now = Date.now();
    let merged = 0;
    let superseded = 0;
    let skipped = 0;
    const forgottenIds: string[] = [];

    this.ctx.storage.transactionSync(() => {
      const droppedInTx = new Set<string>();
      const keptInTx = new Set<string>();
      for (const action of actions) {
        if (action.op !== "duplicate" && action.op !== "supersede") {
          skipped++;
          continue;
        }
        const uniqueDropIds = [...new Set(action.dropIds)];
        if (!action.keepId || !uniqueDropIds.length || uniqueDropIds.includes(action.keepId) || droppedInTx.has(action.keepId)) {
          skipped += Math.max(1, uniqueDropIds.length);
          continue;
        }
        const keep = this.sql.exec<MemoryRow>(
          "SELECT * FROM memories WHERE id=? AND status='active' AND trust!='external_unverified'",
          action.keepId,
        ).toArray()[0];
        if (!keep) {
          skipped += uniqueDropIds.length;
          continue;
        }
        const keepSubject = normalizeSubject(keep.subject_person_id);
        const validDrops: MemoryRow[] = [];
        let allValid = true;
        for (const dropId of uniqueDropIds) {
          if (droppedInTx.has(dropId) || keptInTx.has(dropId)) {
            allValid = false;
            break;
          }
          const drop = this.sql.exec<MemoryRow>(
            "SELECT * FROM memories WHERE id=? AND status='active'",
            dropId,
          ).toArray()[0];
          if (
            !drop ||
            drop.trust === "external_unverified" ||
            drop.domain !== keep.domain ||
            drop.visibility !== keep.visibility ||
            normalizeSubject(drop.subject_person_id) !== keepSubject ||
            drop.author !== "extractor" ||
            (action.op === "supersede" && keep.updated_at < drop.updated_at)
          ) {
            allValid = false;
            break;
          }
          validDrops.push(drop);
        }
        if (!allValid || !validDrops.length) {
          skipped += uniqueDropIds.length;
          continue;
        }
        keptInTx.add(keep.id);
        for (const drop of validDrops) {
          const res = this.sql.exec(
            "UPDATE memories SET status='forgotten',updated_at=? WHERE id=? AND status='active'",
            now,
            drop.id,
          );
          if (res.rowsWritten > 0) {
            droppedInTx.add(drop.id);
            forgottenIds.push(drop.id);
            if (action.op === "duplicate") merged++;
            else superseded++;
          } else {
            skipped++;
          }
        }
      }
    });

    return { merged, superseded, forgotten: forgottenIds.length, skipped, forgottenIds };
  }

  async recentMemoriesForProfile(limit = 200): Promise<MindMemoryRecord[]> {
    await this.initialize();
    return this.sql.exec<MemoryRow>(
      "SELECT * FROM memories WHERE status='active' AND visibility='owner_private' AND trust!='external_unverified' ORDER BY updated_at DESC LIMIT ?",
      Math.min(200, Math.max(1, limit)),
    ).toArray().map(toMemory);
  }

  async forgetMemory(id: string): Promise<boolean> {
    await this.initialize();
    return this.sql.exec("UPDATE memories SET status='forgotten',updated_at=? WHERE id=? AND status='active'", Date.now(), id).rowsWritten > 0;
  }

  async createCommitment(input: { title: string; detail?: string; dueAt?: number | null; thread?: string; personId?: string | null }): Promise<CommitmentRecord> {
    await this.initialize();
    const title = input.title.trim(), detail = (input.detail ?? "").trim();
    if (!title) throw new Error("mind_empty_commitment");
    if (input.dueAt !== undefined && input.dueAt !== null && (!Number.isSafeInteger(input.dueAt) || input.dueAt < 0 || input.dueAt > 4_102_444_800_000)) {
      throw new Error("mind_invalid_due_at");
    }
    guardSecret(title, detail);
    const id = crypto.randomUUID(), now = Date.now();
    this.sql.exec(
      "INSERT INTO commitments(id,title,detail,status,due_at,thread,person_id,fired_at,created_at,updated_at) VALUES(?,?,?,'active',?,?,?,NULL,?,?)",
      id, title, detail, input.dueAt ?? null, input.thread ?? "owner", input.personId ?? null, now, now,
    );
    await this.armCommitmentAlarm();
    return toCommitment(this.sql.exec<CommitmentRow>("SELECT * FROM commitments WHERE id=?", id).one());
  }

  async updateCommitmentStatus(id: string, status: "done" | "cancelled"): Promise<CommitmentRecord | undefined> {
    await this.initialize();
    const row = this.sql.exec<CommitmentRow>("UPDATE commitments SET status=?,updated_at=? WHERE id=? RETURNING *", status, Date.now(), id).toArray()[0];
    if (row) await this.armCommitmentAlarm();
    return row ? toCommitment(row) : undefined;
  }

  private async armCommitmentAlarm(): Promise<void> {
    const next = this.sql.exec<{ at: number | null }>(
      "SELECT MIN(due_at) AS at FROM commitments WHERE status='active' AND fired_at IS NULL AND due_at IS NOT NULL",
    ).one().at;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, next));
  }

  override async alarm(): Promise<void> {
    await this.initialize();
    const now = Date.now();
    const claimed = this.ctx.storage.transactionSync(() => {
      const due = this.sql.exec<CommitmentRow>(
        "SELECT * FROM commitments WHERE status='active' AND fired_at IS NULL AND due_at IS NOT NULL AND due_at<=? ORDER BY due_at LIMIT 10",
        now,
      ).toArray();
      for (const c of due) {
        this.sql.exec("UPDATE commitments SET fired_at=?,updated_at=? WHERE id=? AND fired_at IS NULL", now, now, c.id);
      }
      return due.map(toCommitment);
    });
    for (const c of claimed) {
      try {
        await this.env.THREAD.getByName("owner").deliverAutonomous({
          messageId: `commitment:${c.id}:${c.dueAt ?? now}`,
          nickname: "承诺到期",
          text: `[到期承诺提醒] 承诺「${c.title}」已到期，请评估执行或主动提醒主人。${c.detail ? `\n详情：${c.detail}` : ""}`,
        });
      } catch (e) {
        await this.enqueueInbox({
          channel: "qq",
          sourceThread: "owner",
          senderId: "mind",
          senderLabel: "承诺到期",
          summary: `承诺「${c.title}」已到期（唤醒主人会话失败：${e instanceof Error ? e.message : "unknown"}）`,
        }).catch(() => {});
      }
    }
    await this.armCommitmentAlarm();
  }

  async listCommitments(status?: "active" | "done" | "cancelled"): Promise<CommitmentRecord[]> {
    await this.initialize();
    const rows = status
      ? this.sql.exec<CommitmentRow>("SELECT * FROM commitments WHERE status=? ORDER BY due_at IS NULL, due_at ASC, updated_at DESC", status).toArray()
      : this.sql.exec<CommitmentRow>("SELECT * FROM commitments ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, due_at IS NULL, due_at ASC, updated_at DESC").toArray();
    return rows.map(toCommitment);
  }

  async touchConversation(thread: string, channel: ConversationRecord["channel"], title = "", personId?: string): Promise<void> {
    await this.initialize();
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO conversations(thread,channel,person_id,title,last_active_at,message_count) VALUES(?,?,?,?,?,1) ON CONFLICT(thread) DO UPDATE SET channel=excluded.channel,person_id=COALESCE(excluded.person_id,conversations.person_id),title=CASE WHEN excluded.title!='' THEN excluded.title ELSE conversations.title END,last_active_at=excluded.last_active_at,message_count=conversations.message_count+1",
      thread, channel, personId ?? null, title, now,
    );
  }

  async listConversations(): Promise<ConversationRecord[]> {
    await this.initialize();
    return this.sql.exec<{ thread: string; channel: ConversationRecord["channel"]; person_id: string | null; title: string; last_active_at: number; message_count: number }>("SELECT * FROM conversations ORDER BY last_active_at DESC LIMIT 100")
      .toArray().map(r => ({ thread: r.thread, channel: r.channel, personId: r.person_id, title: r.title, lastActiveAt: r.last_active_at, messageCount: r.message_count }));
  }

  async enqueueInbox(input: { channel: "qq" | "email"; sourceThread: string; senderId: string; senderLabel?: string; summary: string; rawExcerpt?: string }): Promise<ExternalInboxItem> {
    await this.initialize();
    const summary = input.summary.trim(), raw = (input.rawExcerpt ?? "").trim();
    if (!summary) throw new Error("mind_empty_inbox");
    guardSecret(summary, raw);
    const id = crypto.randomUUID(), now = Date.now();
    this.sql.exec(
      "INSERT INTO external_inbox(id,channel,source_thread,sender_id,sender_label,summary,raw_excerpt,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'unread',?,?)",
      id, input.channel, input.sourceThread, input.senderId, (input.senderLabel ?? "").trim(), summary.slice(0, 1000), raw.slice(0, 2000), now, now,
    );
    notifyAdmin(this.env, this.ctx, { topics: ["alert", "health"] });
    return toInbox(this.sql.exec<InboxRow>("SELECT * FROM external_inbox WHERE id=?", id).one());
  }

  async listInbox(status?: "unread" | "acked" | "dismissed"): Promise<ExternalInboxItem[]> {
    await this.initialize();
    const rows = status
      ? this.sql.exec<InboxRow>("SELECT * FROM external_inbox WHERE status=? ORDER BY created_at DESC LIMIT 100", status).toArray()
      : this.sql.exec<InboxRow>("SELECT * FROM external_inbox ORDER BY CASE status WHEN 'unread' THEN 0 ELSE 1 END, created_at DESC LIMIT 100").toArray();
    return rows.map(toInbox);
  }

  async decideInbox(id: string, status: "acked" | "dismissed"): Promise<ExternalInboxItem | undefined> {
    await this.initialize();
    const row = this.sql.exec<InboxRow>("UPDATE external_inbox SET status=?,updated_at=? WHERE id=? RETURNING *", status, Date.now(), id).toArray()[0];
    if (row) notifyAdmin(this.env, this.ctx, { topics: ["alert", "health"] });
    return row ? toInbox(row) : undefined;
  }

  async projectContext(audience: ProjectionAudience): Promise<MindProjection> {
    await this.initialize();
    const self = await this.getSelf();
    if (audience.kind === "external") {
      let personId = audience.personId;
      let person: PersonRecord | undefined;
      if (!personId && audience.senderId) {
        person = await this.findPersonByIdentity(audience.channel, audience.senderId);
        personId = person?.id;
      } else if (personId) {
        const row = this.sql.exec<PersonRow>("SELECT * FROM people WHERE id=?", personId).toArray()[0];
        person = row ? toPerson(row) : undefined;
      }
      const memories = this.sql.exec<MemoryRow>(
        "SELECT * FROM memories WHERE status='active' AND (visibility='public_self' OR (visibility='shared_with_person' AND subject_person_id=?)) ORDER BY updated_at DESC LIMIT 40",
        personId ?? "",
      ).toArray().map(toMemory);
      // 信息墙硬隔离：external 投影绝不查询/传入 ownerProfile、commitments 与 external_inbox
      return buildProjection({ self, memories, commitments: [], inbox: [], person }, { ...audience, personId });
    }
    const owner = await this.getOwnerProfile();
    const memories = this.sql.exec<MemoryRow>("SELECT * FROM memories WHERE status='active' AND trust!='external_unverified' ORDER BY updated_at DESC LIMIT 40").toArray().map(toMemory);
    const commitments = await this.listCommitments("active");
    const inbox = await this.listInbox("unread");
    return buildProjection({ self, owner, memories, commitments, inbox }, audience);
  }

  async createProposal(input: { tier: 0 | 1 | 2; action: string; summary: string; payload: unknown; sourceThread: string }): Promise<ActionProposalRecord> {
    await this.initialize();
    const action = input.action.trim(), summary = input.summary.trim(), payloadJson = canonicalProposalPayload(input.payload ?? {});
    if (!action || !summary) throw new Error("mind_empty_proposal");
    guardSecret(action, summary);
    const existing = this.sql.exec<ProposalRow>(
      "SELECT * FROM action_proposals WHERE source_thread=? AND action=? AND payload_json=? AND status='pending' ORDER BY created_at DESC LIMIT 1",
      input.sourceThread, action, payloadJson,
    ).toArray()[0];
    if (existing) return toProposal(existing);
    const id = crypto.randomUUID(), now = Date.now();
    this.sql.exec(
      "INSERT INTO action_proposals(id,tier,action,summary,payload_json,source_thread,status,result_json,created_at,decided_at) VALUES(?,?,?,?,?,?,'pending',NULL,?,NULL)",
      id, input.tier, action, summary.slice(0, 600), payloadJson, input.sourceThread, now,
    );
    notifyAdmin(this.env, this.ctx, { topics: ["alert", "health"] });
    return toProposal(this.sql.exec<ProposalRow>("SELECT * FROM action_proposals WHERE id=?", id).one());
  }

  async findApprovedProposal(sourceThread: string, action: string, payload: unknown): Promise<ActionProposalRecord | undefined> {
    await this.initialize();
    const payloadJson = canonicalProposalPayload(payload);
    const row = this.sql.exec<ProposalRow>(
      "SELECT * FROM action_proposals WHERE source_thread=? AND action=? AND payload_json=? AND status='approved' ORDER BY decided_at DESC, rowid DESC LIMIT 1",
      sourceThread, action.trim(), payloadJson,
    ).toArray()[0];
    return row ? toProposal(row) : undefined;
  }

  async getProposal(id: string): Promise<ActionProposalRecord | undefined> {
    await this.initialize();
    const row = this.sql.exec<ProposalRow>("SELECT * FROM action_proposals WHERE id=?", id).toArray()[0];
    return row ? toProposal(row) : undefined;
  }

  async listProposals(status?: ActionProposalStatus): Promise<ActionProposalRecord[]> {
    await this.initialize();
    const rows = status
      ? this.sql.exec<ProposalRow>("SELECT * FROM action_proposals WHERE status=? ORDER BY created_at DESC LIMIT 100", status).toArray()
      : this.sql.exec<ProposalRow>("SELECT * FROM action_proposals ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 100").toArray();
    return rows.map(toProposal);
  }

  async decideProposal(id: string, decision: "approved" | "rejected", result?: unknown, opts?: { notifyThread?: boolean }): Promise<ActionProposalRecord | undefined> {
    await this.initialize();
    const now = Date.now(), resultJson = result === undefined ? null : redactInPlace(JSON.stringify(result)).text;
    const row = this.sql.exec<ProposalRow>(
      "UPDATE action_proposals SET status=?,result_json=COALESCE(?,result_json),decided_at=? WHERE id=? AND status='pending' RETURNING *",
      decision, resultJson, now, id,
    ).toArray()[0];
    if (row) {
      notifyAdmin(this.env, this.ctx, { topics: ["alert", "health"] });
      if (decision === "approved" && opts?.notifyThread !== false) {
        this.ctx.waitUntil(this.env.THREAD.getByName("owner").deliverAutonomous({
          messageId: `proposal-approved:${row.id}`,
          nickname: "提案已批准",
          text: `[提案已批准] 主人已批准提案 ID=${row.id}（动作：${row.action}，摘要：${row.summary}，已审参数：${row.payload_json.slice(0, 1000)}）。如仍需执行该动作，请按原参数重新调用 ${row.action}。`,
        }).catch(() => {}));
      }
    }
    return row ? toProposal(row) : undefined;
  }

  async markProposalExecuted(id: string, result: unknown): Promise<ActionProposalRecord | undefined> {
    await this.initialize();
    const safeResult = redactInPlace(JSON.stringify(result ?? { ok: true })).text;
    const row = this.sql.exec<ProposalRow>(
      "UPDATE action_proposals SET status='executed',result_json=? WHERE id=? AND status='approved' RETURNING *",
      safeResult, id,
    ).toArray()[0];
    if (row) notifyAdmin(this.env, this.ctx, { topics: ["alert", "health"] });
    return row ? toProposal(row) : undefined;
  }

  async overview() {
    await this.initialize();
    const scalar = (sql: string) => this.sql.exec<{ n: number }>(sql).one().n;
    return {
      self: await this.getSelf(),
      owner: await this.getOwnerProfile(),
      counts: {
        people: scalar("SELECT COUNT(*) n FROM people"),
        memories: scalar("SELECT COUNT(*) n FROM memories WHERE status='active'"),
        commitmentsActive: scalar("SELECT COUNT(*) n FROM commitments WHERE status='active'"),
        inboxUnread: scalar("SELECT COUNT(*) n FROM external_inbox WHERE status='unread'"),
        proposalsPending: scalar("SELECT COUNT(*) n FROM action_proposals WHERE status='pending'"),
        conversations: scalar("SELECT COUNT(*) n FROM conversations"),
      },
    };
  }
}
