import { Type, type Static } from "typebox";

export const MEMORY_KINDS = ["fact", "preference", "rule", "commitment", "episode"] as const;
export type MemoryKind = typeof MEMORY_KINDS[number];
export const MEMORY_STATUSES = ["active", "superseded", "retired", "orphaned", "forgotten"] as const;
export type MemoryStatus = typeof MEMORY_STATUSES[number];
export const MEMORY_TEXT_MAX = 500, MEMORY_SUBJECT_MAX = 40, PROFILE_MAX_BYTES = 4 * 1024;
const NS_RE = /^(?:owner|(?:group|private):[1-9][0-9]{0,19})$/;
export const isMemoryNs = (value: unknown): value is string => typeof value === "string" && NS_RE.test(value);
export type Profile = { text: string; revision: string; updated_at?: number };

export interface MemoryRow {
  id: number; ns: string; kind: MemoryKind; subject: string | null; text: string;
  since: number | null; until: number | null; due_at: number | null; done_at: number | null;
  status: MemoryStatus; author: string; source_scope: string | null; source_message_id: string | null;
  source_turn_id: string | null; confidence: number; created_at: number; updated_at: number;
  last_recalled_at: number | null; recall_count: number; hash: string;
}
export interface MemoryInput {
  ns: string; kind: MemoryKind; text: string; subject?: string | null;
  since?: number | null; until?: number | null; due_at?: number | null; done_at?: number | null;
  author: string; source_scope?: string | null; source_message_id?: string | null; source_turn_id?: string | null; confidence?: number;
}
export interface MemoryPatch {
  kind?: MemoryKind; text?: string; subject?: string | null;
  since?: number | null; until?: number | null; due_at?: number | null; done_at?: number | null;
}
const time = Type.Union([Type.Integer({ minimum: 0, maximum: 253402300799 }), Type.Null()]);
export const MemoryEditorSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: MEMORY_TEXT_MAX }), kind: Type.Enum(MEMORY_KINDS),
  subject: Type.Optional(Type.Union([Type.String({ maxLength: MEMORY_SUBJECT_MAX }), Type.Null()])),
  since: Type.Optional(time), until: Type.Optional(time), due_at: Type.Optional(time), done_at: Type.Optional(time),
}, { additionalProperties: false });
export type MemoryEditor = Static<typeof MemoryEditorSchema>;
