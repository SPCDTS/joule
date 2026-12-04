import { copyJson } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { parseSkill, type SkillInput } from "../skills";
import { sandboxPath, type SkillDirPackage } from "../sandbox/client";

export type SkillSandboxApi = { readSkillDir(path: string): Promise<SkillDirPackage> };
export type SkillPublishRegistry = { skillRevision(name: string): Promise<string | undefined>; skillPublish(input: SkillInput, expected: string): Promise<unknown> };
export type WorkspaceSkillOptions = { path: string; name?: string; packageHash?: string };
type SkillStage = "sandbox_dir" | "validate_package" | "registry_revision" | "registry_publish";

class WorkspaceSkillFailure extends Error {
  constructor(readonly stage: SkillStage, cause: unknown) {
    super(cause instanceof Error ? cause.message : "workspace_skill_error", { cause });
  }
}

async function step<T>(stage: SkillStage, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); } catch (error) { throw new WorkspaceSkillFailure(stage, error); }
}

async function readSkillPackage(sandbox: SkillSandboxApi, options: WorkspaceSkillOptions) {
  const normalized = sandboxPath(options.path);
  const pkg = await step("sandbox_dir", () => sandbox.readSkillDir(normalized));
  const files: Record<string, string> = Object.create(null);
  let markdown = "";
  for (const file of pkg.files) {
    if (file.path === "SKILL.md") markdown = file.text;
    else files[file.path] = file.text;
  }
  const name = options.name ?? normalized.split("/").at(-1) ?? "";
  // RPC 不支持 null-prototype 对象；展开保留特殊文件名为自有属性，避免赋值触发原型 setter。
  return { input: await step("validate_package", () => parseSkill(name, markdown, { ...files })), pkg };
}

export async function inspectWorkspaceSkill(sandbox: SkillSandboxApi, registry: SkillPublishRegistry, options: WorkspaceSkillOptions) {
  const { input, pkg } = await readSkillPackage(sandbox, options);
  return {
    name: input.name,
    description: input.description,
    packageHash: pkg.packageHash,
    expectedRevision: await step("registry_revision", () => registry.skillRevision(input.name)) ?? "absent",
    files: pkg.files.map(file => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
  };
}

export async function publishWorkspaceSkill(
  sandbox: SkillSandboxApi,
  registry: SkillPublishRegistry,
  options: WorkspaceSkillOptions & { packageHash: string; expectedRevision: string },
): Promise<unknown> {
  if (!options.expectedRevision || !options.packageHash) throw new Error("revision_required");
  const { input, pkg } = await readSkillPackage(sandbox, options);
  if (pkg.packageHash !== options.packageHash) throw new Error("skill_package_changed");
  return step("registry_publish", () => registry.skillPublish(input, options.expectedRevision));
}

export type WorkspaceAdminToolDeps = {
  /** 宿主核验 owner 原始任务授权及父会话续轮；子 agent 本身没有发布工具。 */
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  sandbox(api: ToolExecutionApi, context: Context): SkillSandboxApi | Promise<SkillSandboxApi>;
  registry(): SkillPublishRegistry | Promise<SkillPublishRegistry>;
};

const text = (value: unknown, isError = false, structured = false): ToolExecutionResult => ({
  ...(isError ? { isError } : {}),
  ...(!isError && structured && typeof value !== "string" ? { structuredOutput: copyJson(JSON.parse(JSON.stringify(value))) } : {}),
  output: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
});
const pathParams = {
  path: Type.String({ minLength: 1, maxLength: 1024, description: "Skill directory under /scratch (relative paths resolve against /scratch)" }),
  name: Type.Optional(Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" })),
};

export function createWorkspaceAdminExtension(deps: WorkspaceAdminToolDeps) {
  async function boundary(operation: "inspect" | "publish", api: ToolExecutionApi, context: Context, work: (sandbox: SkillSandboxApi, registry: SkillPublishRegistry) => Promise<unknown>) {
    if (!await deps.allowed(api, context)) return text("skill_publish_denied：需要有效的主人任务授权；子任务汇报续轮沿用原授权，取消或重置后失效。", true);
    try { return text(await work(await deps.sandbox(api, context), await deps.registry()), false, operation === "inspect"); } catch (error) {
      const cause = error instanceof WorkspaceSkillFailure ? error.cause : error;
      if (cause instanceof Error && /^[a-z_]{1,80}$/.test(cause.message)) return text(cause.message, true);
      const errorId = crypto.randomUUID(), stage = error instanceof WorkspaceSkillFailure ? error.stage : "tool_setup";
      const errorName = cause instanceof Error && /^[A-Za-z]{1,60}$/.test(cause.name) ? cause.name : "UnknownError";
      // 记录阶段和类型供宿主定位，不写技能正文、附件或异常中的潜在凭据。
      console.error({ event: "workspace_skill_failed", operation, errorId, stage, errorName });
      return text({ error: "workspace_skill_error", errorId, stage, errorName }, true);
    }
  }
  return defineExtension({
    name: "cs.workspace-admin",
    namespace: { name: "workspace-skills", description: "Cloudflare 沙箱技能检查与发布" },
    tools: [
      defineTool({
        name: "skill_inspect",
        replay: "safe",
        description: "Inspect a skill directory under /scratch and return its packageHash and Registry expectedRevision. Inspect before skill_publish.",
        parameters: Type.Object(pathParams, { additionalProperties: false }),
        structuredOutputSchema: Type.Object({
          name: Type.String(),
          description: Type.String(),
          packageHash: Type.String(),
          expectedRevision: Type.String(),
          files: Type.Array(Type.Object({ path: Type.String(), bytes: Type.Number(), sha256: Type.String() })),
        }),
        execute: (args, api, context) => boundary("inspect", api, context, (sandbox, registry) => inspectWorkspaceSkill(sandbox, registry, args)),
      }),
      defineTool({
        name: "skill_publish",
        replay: "unsafe",
        description: "Publish the inspected skill directory under /scratch using packageHash & Registry expectedRevision CAS. Requires values from skill_inspect.",
        parameters: Type.Object({
          ...pathParams,
          packageHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
          expectedRevision: Type.String({ minLength: 1, maxLength: 100 }),
        }, { additionalProperties: false }),
        execute: (args, api, context) => boundary("publish", api, context, (sandbox, registry) => publishWorkspaceSkill(sandbox, registry, args)),
      }),
    ].map(tool => ({ ...tool, callers: ["tools"] as const })),
  });
}
