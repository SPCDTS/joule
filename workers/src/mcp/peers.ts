import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { secretsEqual } from "../auth";
import { randomSecret } from "../shared/crypto";
import { sha256Hex } from "../shared/hash";

const strict = { additionalProperties: false } as const;

export const AGENT_PEER_ID_PATTERN = "^[a-z][a-z0-9_-]{0,47}$";
export const AGENT_PEER_TOKEN_PREFIX = "jp_";
export const AGENT_PEER_TOKEN_PATTERN = /^jp_[A-Za-z0-9_-]{43}$/;
export const MAX_AGENT_PEERS = 64;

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
};

export type AuthenticatedAgentPeer = {
  id: string;
  name: string;
  trust: AgentPeerTrust;
};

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

export class AgentPeerError extends Error {
  constructor(readonly code: "invalid" | "not_found" | "conflict" | "limit") {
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

export class AgentPeerStore {
  constructor(private readonly storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }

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
  }

  list(): AgentPeerView[] {
    return this.sql.exec<AgentPeerRow>(
      "SELECT id,name,trust,enabled,token_hash,token_prefix,revision,created_at,updated_at FROM agent_peers ORDER BY created_at DESC, id ASC",
    ).toArray().map(toView);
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
    if (!new RegExp(AGENT_PEER_ID_PATTERN).test(id)) throw new AgentPeerError("invalid");
    const rows = this.sql.exec("DELETE FROM agent_peers WHERE id=? RETURNING id", id).toArray();
    if (!rows.length) throw new AgentPeerError("not_found");
    return { ok: true, id };
  }

  authenticate(token: string): AuthenticatedAgentPeer | undefined {
    if (!AGENT_PEER_TOKEN_PATTERN.test(token)) return undefined;
    const hash = sha256Hex(token);
    const row = this.sql.exec<Pick<AgentPeerRow, "id" | "name" | "trust" | "token_hash">>(
      "SELECT id,name,trust,token_hash FROM agent_peers WHERE token_hash=? AND enabled=1",
      hash,
    ).toArray()[0];
    if (!row || !secretsEqual(row.token_hash, hash)) return undefined;
    return { id: row.id, name: row.name, trust: row.trust };
  }
}
