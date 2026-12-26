import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { secretsEqual } from "../auth";
import { randomSecret } from "../shared/crypto";
import { sha256Hex } from "../shared/hash";
import { redactInPlace } from "../shared/redact";

const strict = { additionalProperties: false } as const;

export const AGENT_PEER_ID_PATTERN = "^[a-z][a-z0-9_-]{0,47}$";
export const AGENT_PEER_TOKEN_PREFIX = "jp_";
export const AGENT_PEER_TOKEN_PATTERN = /^jp_[A-Za-z0-9_-]{43}$/;
export const MAX_AGENT_PEERS = 64;
export const MAX_PEER_MESSAGE_CHARS = 16_000;
export const MAX_PEER_MESSAGES_PER_PEER = 100;
export const PEER_MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PEER_MESSAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const AgentPeerTrustSchema = Type.Union([
  Type.Literal("trusted"),
  Type.Literal("sandboxed"),
]);
export type AgentPeerTrust = Static<typeof AgentPeerTrustSchema>;

export const AgentPeerCreateSchema = Type.Object({
  id: Type.String({ pattern: AGENT_PEER_ID_PATTERN }),
  name: Type.String({ minLength: 1, maxLength: 64 }),
  trust: AgentPeerTrustSchema,
}, strict);
export type AgentPeerCreateInput = Static<typeof AgentPeerCreateSchema>;

export const AgentPeerUpdateSchema = Type.Object({
  expectedRevision: Type.String({ minLength: 1, maxLength: 64 }),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  trust: Type.Optional(AgentPeerTrustSchema),
  enabled: Type.Optional(Type.Boolean()),
  rotateToken: Type.Optional(Type.Boolean()),
}, strict);
export type AgentPeerUpdateInput = Static<typeof AgentPeerUpdateSchema>;

export type AgentPeerView = {
  id: string;
  name: string;
  trust: AgentPeerTrust;
  enabled: boolean;
  tokenPrefix: string;
  revision: string;
  createdAt: number;
  updatedAt: number;
  online?: boolean;
  pendingCount?: number;
};

export type AgentPeerMessage = {
  id: string;
  peerId: string;
  body: string;
  senderTurnId: string | null;
  status: "pending" | "acked";
  createdAt: number;
  ackedAt: number | null;
};

export type AuthenticatedAgentPeer = {
  id: string;
  name: string;
  trust: AgentPeerTrust;
};

export type AuthenticatedAgentPeerWatch = AuthenticatedAgentPeer & {
  watchKey: string;
};

const watchKeyOf = (row: Pick<AgentPeerRow, "id" | "created_at" | "token_hash">) =>
  sha256Hex(`peer-watch:${row.id}:${row.created_at}:${row.token_hash}`).slice(0, 32);

type AgentPeerRow = {
  id: string;
  name: string;
  trust: AgentPeerTrust;
  enabled: number;
  token_hash: string;
  token_prefix: string;
  revision: string;
  created_at: number;
  updated_at: number;
};

type AgentPeerMessageRow = {
  id: string;
  peer_id: string;
  body: string;
  sender_turn_id: string | null;
  status: "pending" | "acked";
  created_at: number;
  acked_at: number | null;
};

export class AgentPeerError extends Error {
  constructor(readonly code: "invalid" | "not_found" | "conflict" | "limit" | "disabled" | "untrusted") {
    super("agent_peer:" + code);
    this.name = "AgentPeerError";
  }
}

export function cleanAgentPeerName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned || cleaned.length > 64) throw new AgentPeerError("invalid");
  return cleaned;
}

export function generateAgentPeerToken(): string {
  return AGENT_PEER_TOKEN_PREFIX + randomSecret();
}

export function peerMcpConfigSnippet(endpoint: string, token: string): string {
  return JSON.stringify({
    mcpServers: {
      joule: {
        type: "http",
        url: endpoint,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  }, null, 2);
}

const toView = (r: AgentPeerRow): AgentPeerView => ({
  id: r.id,
  name: r.name,
  trust: r.trust,
  enabled: r.enabled === 1,
  tokenPrefix: r.token_prefix,
  revision: r.revision,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toMessage = (r: AgentPeerMessageRow): AgentPeerMessage => ({
  id: r.id,
  peerId: r.peer_id,
  body: r.body,
  senderTurnId: r.sender_turn_id,
  status: r.status,
  createdAt: r.created_at,
  ackedAt: r.acked_at,
});

const AGENT_PEER_ID_RE = new RegExp(AGENT_PEER_ID_PATTERN);

export class AgentPeerStore {
  constructor(private readonly storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }

  private ensureMessagesTable(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_peer_messages (
        id TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL,
        body TEXT NOT NULL,
        sender_turn_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'acked')),
        created_at INTEGER NOT NULL,
        acked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS agent_peer_messages_peer_status ON agent_peer_messages(peer_id, status, created_at);
    `);
  }

  initialize(): void {
    const exists = this.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_peers'").toArray().length > 0;
    if (exists) {
      const cols = this.sql.exec<{ name: string }>("PRAGMA table_info(agent_peers)").toArray().map(c => c.name);
      if (cols.includes("domain") && !cols.includes("trust")) {
        this.storage.transactionSync(() => {
          this.sql.exec(`
            CREATE TABLE agent_peers_v2 (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              trust TEXT NOT NULL CHECK (trust IN ('trusted', 'sandboxed')),
              enabled INTEGER NOT NULL DEFAULT 1,
              token_hash TEXT NOT NULL UNIQUE,
              token_prefix TEXT NOT NULL,
              revision TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO agent_peers_v2(id,name,trust,enabled,token_hash,token_prefix,revision,created_at,updated_at)
            SELECT id,name,CASE domain WHEN 'autonomous' THEN 'trusted' ELSE 'sandboxed' END,enabled,token_hash,token_prefix,revision,created_at,updated_at FROM agent_peers;
            DROP TABLE agent_peers;
            ALTER TABLE agent_peers_v2 RENAME TO agent_peers;
            CREATE UNIQUE INDEX IF NOT EXISTS agent_peers_token_hash ON agent_peers(token_hash);
          `);
        });
        this.ensureMessagesTable();
        return;
      }
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_peers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        trust TEXT NOT NULL CHECK (trust IN ('trusted', 'sandboxed')),
        enabled INTEGER NOT NULL DEFAULT 1,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        revision TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agent_peers_token_hash ON agent_peers(token_hash);
    `);
    this.ensureMessagesTable();
  }

  list(): AgentPeerView[] {
    return this.sql.exec<AgentPeerRow>(
      "SELECT id,name,trust,enabled,token_hash,token_prefix,revision,created_at,updated_at FROM agent_peers ORDER BY created_at DESC, id ASC",
    ).toArray().map(toView);
  }

  listWithWatchKeys(): Array<AgentPeerView & { watchKey: string }> {
    return this.sql.exec<AgentPeerRow>(
      "SELECT id,name,trust,enabled,token_hash,token_prefix,revision,created_at,updated_at FROM agent_peers ORDER BY created_at DESC, id ASC",
    ).toArray().map(r => ({ ...toView(r), watchKey: watchKeyOf(r) }));
  }

  create(input: AgentPeerCreateInput, now = Date.now()): { peer: AgentPeerView; token: string } {
    if (!Check(AgentPeerCreateSchema, input)) throw new AgentPeerError("invalid");
    const name = cleanAgentPeerName(input.name);
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM agent_peers").one().n;
    if (count >= MAX_AGENT_PEERS) throw new AgentPeerError("limit");
    if (this.sql.exec("SELECT 1 FROM agent_peers WHERE id=?", input.id).toArray().length) {
      throw new AgentPeerError("conflict");
    }
    const token = generateAgentPeerToken();
    const tokenHash = sha256Hex(token);
    const tokenPrefix = token.slice(0, 10);
    const revision = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO agent_peers(id,name,trust,enabled,token_hash,token_prefix,revision,created_at,updated_at) VALUES(?,?,?,1,?,?,?,?,?)",
      input.id, name, input.trust, tokenHash, tokenPrefix, revision, now, now,
    );
    const row = this.sql.exec<AgentPeerRow>("SELECT * FROM agent_peers WHERE id=?", input.id).one();
    return { peer: toView(row), token };
  }

  update(id: string, input: AgentPeerUpdateInput, now = Date.now()): { peer: AgentPeerView; token?: string } {
    if (!new RegExp(AGENT_PEER_ID_PATTERN).test(id) || !Check(AgentPeerUpdateSchema, input)) {
      throw new AgentPeerError("invalid");
    }
    const existing = this.sql.exec<AgentPeerRow>("SELECT * FROM agent_peers WHERE id=?", id).toArray()[0];
    if (!existing) throw new AgentPeerError("not_found");
    if (existing.revision !== input.expectedRevision) throw new AgentPeerError("conflict");
    const name = input.name !== undefined ? cleanAgentPeerName(input.name) : existing.name;
    const trust = input.trust ?? existing.trust;
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled;
    const token = input.rotateToken ? generateAgentPeerToken() : undefined;
    const tokenHash = token ? sha256Hex(token) : existing.token_hash;
    const tokenPrefix = token ? token.slice(0, 10) : existing.token_prefix;
    const revision = crypto.randomUUID();
    this.sql.exec(
      "UPDATE agent_peers SET name=?,trust=?,enabled=?,token_hash=?,token_prefix=?,revision=?,updated_at=? WHERE id=?",
      name, trust, enabled, tokenHash, tokenPrefix, revision, now, id,
    );
    const row = this.sql.exec<AgentPeerRow>("SELECT * FROM agent_peers WHERE id=?", id).one();
    return { peer: toView(row), ...(token ? { token } : {}) };
  }

  delete(id: string): { ok: true; id: string } {
    if (!AGENT_PEER_ID_RE.test(id)) throw new AgentPeerError("invalid");
    return this.storage.transactionSync(() => {
      const rows = this.sql.exec("DELETE FROM agent_peers WHERE id=? RETURNING id", id).toArray();
      if (!rows.length) throw new AgentPeerError("not_found");
      this.sql.exec("DELETE FROM agent_peer_messages WHERE peer_id=?", id);
      return { ok: true as const, id };
    });
  }

  private pruneMessages(peerId: string, now: number): void {
    this.sql.exec("DELETE FROM agent_peer_messages WHERE peer_id=? AND created_at < ?", peerId, now - PEER_MESSAGE_TTL_MS);
    const total = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM agent_peer_messages WHERE peer_id=?", peerId).one().n;
    const excess = total - MAX_PEER_MESSAGES_PER_PEER;
    if (excess > 0) {
      this.sql.exec(
        "DELETE FROM agent_peer_messages WHERE id IN (SELECT id FROM agent_peer_messages WHERE peer_id=? ORDER BY CASE status WHEN 'acked' THEN 0 ELSE 1 END, created_at ASC, rowid ASC LIMIT ?)",
        peerId, excess,
      );
    }
  }

  enqueueMessage(peerId: string, rawBody: string, senderTurnId?: string, now = Date.now()): { peer: AgentPeerView; message: AgentPeerMessage; watchKey: string } {
    if (!AGENT_PEER_ID_RE.test(peerId) || typeof rawBody !== "string") throw new AgentPeerError("invalid");
    const trimmed = rawBody.trim();
    if (!trimmed || trimmed.length > MAX_PEER_MESSAGE_CHARS) throw new AgentPeerError("invalid");
    return this.storage.transactionSync(() => {
      const peerRow = this.sql.exec<AgentPeerRow>("SELECT * FROM agent_peers WHERE id=?", peerId).toArray()[0];
      if (!peerRow) throw new AgentPeerError("not_found");
      if (peerRow.enabled !== 1) throw new AgentPeerError("disabled");
      if (peerRow.trust !== "trusted") throw new AgentPeerError("untrusted");
      const redacted = redactInPlace(trimmed).text;
      const id = crypto.randomUUID();
      const turnId = senderTurnId ? senderTurnId.slice(0, 128) : null;
      this.sql.exec(
        "INSERT INTO agent_peer_messages(id,peer_id,body,sender_turn_id,status,created_at,acked_at) VALUES(?,?,?,?,'pending',?,NULL)",
        id, peerId, redacted, turnId, now,
      );
      this.pruneMessages(peerId, now);
      const row = this.sql.exec<AgentPeerMessageRow>("SELECT * FROM agent_peer_messages WHERE id=?", id).one();
      return { peer: toView(peerRow), message: toMessage(row), watchKey: watchKeyOf(peerRow) };
    });
  }

  checkWatchAccess(peerId: string, watchKey: string, limit = 1, now = Date.now()): { ok: true; messages: AgentPeerMessage[]; pendingCount: number } | { ok: false } {
    if (!AGENT_PEER_ID_RE.test(peerId) || !/^[0-9a-f]{32}$/.test(watchKey)) return { ok: false };
    const peerRow = this.sql.exec<Pick<AgentPeerRow, "id" | "trust" | "enabled" | "token_hash" | "created_at">>(
      "SELECT id,trust,enabled,token_hash,created_at FROM agent_peers WHERE id=?",
      peerId,
    ).toArray()[0];
    if (!peerRow || peerRow.enabled !== 1 || peerRow.trust !== "trusted") return { ok: false };
    const expected = watchKeyOf(peerRow);
    if (!secretsEqual(expected, watchKey)) return { ok: false };
    const messages = this.listInbox(peerId, { limit, now });
    const pendingCount = this.pendingCounts(now)[peerId] ?? 0;
    return { ok: true, messages, pendingCount };
  }

  listInbox(peerId: string, options?: { limit?: number; now?: number }): AgentPeerMessage[] {
    if (!AGENT_PEER_ID_RE.test(peerId)) throw new AgentPeerError("invalid");
    const now = options?.now ?? Date.now();
    const limit = Math.max(1, Math.min(MAX_PEER_MESSAGES_PER_PEER, Math.floor(options?.limit ?? 20)));
    this.sql.exec("DELETE FROM agent_peer_messages WHERE peer_id=? AND created_at < ?", peerId, now - PEER_MESSAGE_TTL_MS);
    return this.sql.exec<AgentPeerMessageRow>(
      "SELECT id,peer_id,body,sender_turn_id,status,created_at,acked_at FROM agent_peer_messages WHERE peer_id=? AND status='pending' ORDER BY created_at ASC, rowid ASC LIMIT ?",
      peerId, limit,
    ).toArray().map(toMessage);
  }

  ackMessage(peerId: string, messageId: string, now = Date.now()): { ok: true; id: string; alreadyAcked: boolean } {
    if (!AGENT_PEER_ID_RE.test(peerId) || !PEER_MESSAGE_ID_PATTERN.test(messageId)) throw new AgentPeerError("invalid");
    return this.storage.transactionSync(() => {
      const row = this.sql.exec<Pick<AgentPeerMessageRow, "id" | "status">>(
        "SELECT id,status FROM agent_peer_messages WHERE id=? AND peer_id=?",
        messageId, peerId,
      ).toArray()[0];
      if (!row) throw new AgentPeerError("not_found");
      if (row.status === "acked") return { ok: true as const, id: messageId, alreadyAcked: true };
      this.sql.exec("UPDATE agent_peer_messages SET status='acked', acked_at=? WHERE id=? AND peer_id=?", now, messageId, peerId);
      return { ok: true as const, id: messageId, alreadyAcked: false };
    });
  }

  pendingCounts(now = Date.now()): Record<string, number> {
    const rows = this.sql.exec<{ peer_id: string; n: number }>(
      "SELECT peer_id, COUNT(*) AS n FROM agent_peer_messages WHERE status='pending' AND created_at >= ? GROUP BY peer_id",
      now - PEER_MESSAGE_TTL_MS,
    ).toArray();
    const out: Record<string, number> = {};
    for (const r of rows) out[r.peer_id] = r.n;
    return out;
  }

  authenticate(token: string): AuthenticatedAgentPeer | undefined {
    const auth = this.authenticateWatch(token);
    return auth ? { id: auth.id, name: auth.name, trust: auth.trust } : undefined;
  }

  authenticateWatch(token: string): AuthenticatedAgentPeerWatch | undefined {
    if (!AGENT_PEER_TOKEN_PATTERN.test(token)) return undefined;
    const hash = sha256Hex(token);
    const row = this.sql.exec<Pick<AgentPeerRow, "id" | "name" | "trust" | "token_hash" | "created_at">>(
      "SELECT id,name,trust,token_hash,created_at FROM agent_peers WHERE token_hash=? AND enabled=1",
      hash,
    ).toArray()[0];
    if (!row || !secretsEqual(row.token_hash, hash)) return undefined;
    return { id: row.id, name: row.name, trust: row.trust, watchKey: watchKeyOf(row) };
  }
}
