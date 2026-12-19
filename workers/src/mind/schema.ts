export const MIND_SCHEMA = `
CREATE TABLE IF NOT EXISTS mind_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS self_identity (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  persona TEXT NOT NULL,
  boundaries TEXT NOT NULL DEFAULT '',
  style TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_profile (
  id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  preferences TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  relationship TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS person_identities (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(channel, external_id)
);
CREATE INDEX IF NOT EXISTS mind_person_identities_person ON person_identities(person_id);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  visibility TEXT NOT NULL,
  trust TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  text_norm TEXT,
  subject_person_id TEXT,
  source_thread TEXT NOT NULL,
  author TEXT NOT NULL,
  due_at INTEGER,
  done_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  forgotten_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mind_memories_active ON memories(status, visibility, domain, updated_at DESC);
CREATE INDEX IF NOT EXISTS mind_memories_domain ON memories(status, domain, updated_at DESC);
CREATE INDEX IF NOT EXISTS mind_memories_person ON memories(subject_person_id, visibility, status, updated_at DESC);
CREATE TABLE IF NOT EXISTS commitments (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  due_at INTEGER,
  thread TEXT NOT NULL DEFAULT 'owner',
  person_id TEXT,
  fired_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mind_commitments_due ON commitments(status, due_at);
CREATE TABLE IF NOT EXISTS conversations (
  thread TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  person_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  last_active_at INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS external_inbox (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  source_thread TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_label TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  raw_excerpt TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unread',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mind_inbox_status ON external_inbox(status, created_at DESC);
CREATE TABLE IF NOT EXISTS action_proposals (
  id TEXT PRIMARY KEY,
  tier INTEGER NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  source_thread TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result_json TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS mind_proposals_status ON action_proposals(status, created_at DESC);
`;
