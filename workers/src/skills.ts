import { Type, type Static } from "typebox";
import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";

export const SKILL_MAX_OUTPUT_FILES = 5;
export const SKILL_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const SKILL_STATE_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const SKILL_STATE_MAX_BYTES = 50 * 1024 * 1024;
export const SkillNameSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
export const hasNpmLockFiles = (files: Record<string, string>): boolean =>
  Object.hasOwn(files, "package.json") && Object.hasOwn(files, "package-lock.json");
export const SkillRuntimeSnapshotSchema = Type.Object({
  scope: Type.String({ minLength: 1, maxLength: 64 }),
  grants: Type.Array(Type.Object({ skill: SkillNameSchema, revision: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false })),
}, { additionalProperties: false });
export type SkillRuntimeSnapshot = Static<typeof SkillRuntimeSnapshotSchema>;

export const SKILLS_SCHEMA = `CREATE TABLE IF NOT EXISTS skills (name TEXT PRIMARY KEY, description TEXT NOT NULL, body TEXT NOT NULL, files_json TEXT NOT NULL, updated_at INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1)`;
export type SkillInput = { name: string; description: string; body: string; files?: Record<string, string> };
export type Skill = Required<SkillInput> & { enabled: boolean; updatedAt: number };
export type SkillSummary = { name: string; description: string; enabled: boolean; updatedAt: number; files: string[] };
const SKILL_LIMITS = { markdownBytes: 256 * 1024, fileBytes: 64 * 1024, filesBytes: 512 * 1024, description: 500, readChars: 20_000 };
type SkillErrorCode = "invalid_name" | "missing_frontmatter" | "name_mismatch" | "missing_description" | "description_too_long" | "skill_too_large" | "invalid_path" | "invalid_file" | "file_too_large" | "files_too_large";
export class SkillError extends Error { constructor(readonly code: SkillErrorCode) { super(code); } }
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/, bytes = (t: string) => new TextEncoder().encode(t).byteLength;
const validPath = (p: string) => p.length <= 200 && p !== "SKILL.md" && !p.startsWith("/") && !p.includes("..") && !/[\\\x00-\x1f\x7f]/.test(p) && p.split("/").every(s => s !== "" && s !== ".");

export function parseSkillFrontmatter(text: string): Record<string, string> | undefined {
  const match = /^---\r?\n([\s\S]*?)^---(?:\r?\n|$)/m.exec(text); if (!match || match.index !== 0) return undefined;
  const fields: Record<string, string> = Object.create(null);
  for (const line of match[1]!.split(/\r?\n/)) {
    const entry = /^([\w-]+):\s*(.*?)\s*$/.exec(line); if (!entry) continue;
    let v = entry[2]!; if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) v = v.slice(1, -1);
    fields[entry[1]!] = v;
  }
  return fields;
}
export function parseSkill(name: string, markdown: string, files?: Record<string, string>): SkillInput {
  if (!NAME.test(name)) throw new SkillError("invalid_name");
  if (bytes(markdown) > SKILL_LIMITS.markdownBytes) throw new SkillError("skill_too_large");
  const fields = parseSkillFrontmatter(markdown); if (!fields) throw new SkillError("missing_frontmatter");
  if ((fields.name ?? name) !== name) throw new SkillError("name_mismatch");
  const description = fields.description?.trim(); if (!description) throw new SkillError("missing_description");
  if ([...description].length > SKILL_LIMITS.description) throw new SkillError("description_too_long");
  if (files) {
    let total = 0;
    for (const [path, text] of Object.entries(files)) {
      if (!validPath(path)) throw new SkillError("invalid_path"); if (text.includes("\0")) throw new SkillError("invalid_file");
      const size = bytes(text); if (size > SKILL_LIMITS.fileBytes) throw new SkillError("file_too_large");
      if ((total += size) > SKILL_LIMITS.filesBytes) throw new SkillError("files_too_large");
    }
  }
  return { name, description, body: markdown, ...(files ? { files } : {}) };
}
const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const renderAvailableSkills = (skills: readonly Pick<SkillSummary, "name" | "description">[]) => skills.length ? "<available_skills>\n"
  + "任务匹配下列技能时，用 read_skill 读取 SKILL.md（已知附件路径可在同轮并行调用 read_skill({name, path}) 及其他独立只读查询）；工作区编写的技能可用 skill_inspect 检查、skill_publish 发布。\n"
  + skills.map(s => `<skill>\n<name>${esc(s.name)}</name>\n<description>${esc(s.description)}</description>\n</skill>`).join("\n") + "\n</available_skills>" : undefined;
function readSkill(skill: Skill | undefined, name: string, path: string | undefined): ToolExecutionResult {
  const fail = (text: string): ToolExecutionResult => ({ isError: true, output: [{ type: "text", text }] });
  if (!skill?.enabled) return fail(`技能 ${name} 不存在或已停用。`);
  const available = () => {
    const names = Object.keys(skill.files);
    return names.length ? "可用文件：" + names.join("、") : "这个技能没有附件。";
  };
  if (path !== undefined && path !== "SKILL.md") {
    if (!validPath(path)) return fail(`技能 ${name} 的附件路径 ${path} 非法（须为技能内的相对路径，不能以 / 开头或包含 ..、\\）。${available()}`);
    if (!Object.hasOwn(skill.files, path)) return fail(`技能 ${name} 没有文件 ${path}。${available()}`);
  }
  const text = path === undefined || path === "SKILL.md" ? skill.body : skill.files[path]!;
  const chars = [...text];
  const content = chars.length <= SKILL_LIMITS.readChars ? text : chars.slice(0, SKILL_LIMITS.readChars).join("") + `\n…（已截断，全文 ${chars.length} 字）`;
  return { output: [{ type: "text", text: content }] };
}
type SkillSource = { skillsDigest(): Promise<string>; skillsList(): Promise<SkillSummary[]>; skillGet(name: string): Promise<Skill | undefined> };
export class SkillCatalog {
  private cache?: { at: number; digest: string; text: string | undefined };
  constructor(private readonly registry: () => SkillSource) {}
  async section(): Promise<string | undefined> {
    const cache = this.cache; if (cache && Date.now() - cache.at < 60_000) return cache.text;
    try {
      const reg = this.registry(), digest = await reg.skillsDigest();
      const text = cache?.digest === digest ? cache.text : renderAvailableSkills((await reg.skillsList()).filter(s => s.enabled));
      this.cache = { at: Date.now(), digest, text }; return text;
    } catch { return cache?.text; }
  }
  read(name: string, path?: string): Promise<ToolExecutionResult> {
    return this.registry().skillGet(name).then(skill => readSkill(skill, name, path));
  }
  tool() {
    return defineTool({
      name: "read_skill",
      replay: "safe",
      description: "读取已启用技能的 SKILL.md（不传 path）或它的附件（path 为技能内的相对路径），返回文本，超过 20000 字截断。已知路径或后续复核时可与 SKILL.md 及其他只读工具同轮并行多次调用。",
      parameters: Type.Object({ name: Type.String({ minLength: 1, maxLength: 64 }), path: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) }, { additionalProperties: false }),
      execute: ({ name, path }) => this.read(name, path),
    });
  }
}
