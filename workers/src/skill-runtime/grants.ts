import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { QqConversationScope as SkillGroupSchema } from "../shared/qq-scope";

export const SKILL_MAX_OUTPUT_FILES = 5;
export const SKILL_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const SKILL_STATE_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const SKILL_STATE_MAX_BYTES = 50 * 1024 * 1024;
export const SkillNameSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
export { SkillGroupSchema };
export const hasNpmLockFiles = (files: Record<string, string>): boolean =>
  Object.hasOwn(files, "package.json") && Object.hasOwn(files, "package-lock.json");

export const SKILL_RUNTIME_GRANT_SCHEMA = `
CREATE TABLE IF NOT EXISTS skill_runtime_grants (
  skill TEXT NOT NULL, scope TEXT NOT NULL, actions_json TEXT NOT NULL, revision TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(skill, scope)
);
CREATE INDEX IF NOT EXISTS skill_runtime_grants_by_scope ON skill_runtime_grants(scope, skill);`;

export const SkillRuntimeSnapshotSchema = Type.Object({
  scope: Type.String({ minLength: 1, maxLength: 64 }),
  grants: Type.Array(Type.Object({ skill: SkillNameSchema, revision: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false })),
}, { additionalProperties: false });
export type SkillRuntimeSnapshot = Static<typeof SkillRuntimeSnapshotSchema>;

type Row = { skill: string; scope: string; revision: string; updated_at: number };
const toRecord = (r: Row) => ({ skill: r.skill, scope: r.scope, revision: r.revision, updatedAt: r.updated_at });

export class SkillGrantStore {
  constructor(private readonly sql: SqlStorage) {}
  list(skill?: string) {
    if (skill !== undefined) {
      if (!Check(SkillNameSchema, skill)) throw new Error("invalid_skill");
      return this.sql.exec<Row>("SELECT skill, scope, revision, updated_at FROM skill_runtime_grants WHERE skill=? ORDER BY scope", skill).toArray().map(toRecord);
    }
    return this.sql.exec<Row>("SELECT skill, scope, revision, updated_at FROM skill_runtime_grants ORDER BY skill, scope").toArray().map(toRecord);
  }
  forScope(scope: string) {
    return Check(SkillGroupSchema, scope)
      ? this.sql.exec<Row>("SELECT skill, scope, revision, updated_at FROM skill_runtime_grants WHERE scope=? ORDER BY skill", scope).toArray().map(toRecord)
      : [];
  }
  set(skill: string, group: string, enabled: boolean, now = Date.now()) {
    if (!Check(SkillNameSchema, skill) || !Check(SkillGroupSchema, group)) throw new Error("skill_invalid_grant");
    if (!enabled) { this.sql.exec("DELETE FROM skill_runtime_grants WHERE skill=? AND scope=?", skill, group); return { skill, group, enabled: false, revision: "" }; }
    if (this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM skill_runtime_grants WHERE skill=? AND scope<>?", skill, group).one().count >= 64) throw new Error("skill_grant_limit");
    const revision = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO skill_runtime_grants(skill, scope, actions_json, revision, updated_at) VALUES(?,?,?,?,?)
       ON CONFLICT(skill, scope) DO UPDATE SET actions_json=excluded.actions_json, revision=excluded.revision, updated_at=excluded.updated_at`,
      skill, group, '["*"]', revision, now,
    );
    return { skill, group, enabled: true, revision };
  }
  deleteSkill(skill: string): void { this.sql.exec("DELETE FROM skill_runtime_grants WHERE skill=?", skill); }
}
