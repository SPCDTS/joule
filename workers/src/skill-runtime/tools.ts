import { copyJson } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { Env } from "../env";
import { relativeSandboxPath, sandboxPath } from "../sandbox/client";
import { temporaryFileRef } from "../sandbox/object-files";
import { SKILL_STATE_FILE_MAX_BYTES, SkillGroupSchema, SkillNameSchema, type SkillRuntimeSnapshot } from "./grants";

type SkillRuntimeCaller = { scope: string; origin: "qq" | "web"; manageGrants?: boolean };
type SkillRuntimeRegistry = Pick<ReturnType<Env["REGISTRY"]["getByName"]>, "skillRuntimeList" | "skillRuntimeResolve">;
type SkillRuntimeSandbox = Pick<ReturnType<Env["SANDBOX"]["getByName"]>, "skillBash" | "skillStateList" | "skillStateImport" | "skillStateClear" | "readObject" | "readBlob" | "writeObject">;
type SkillRuntimeHost = {
  namespace: string; caller(api: ToolExecutionApi, context: Context): Promise<SkillRuntimeCaller | undefined>;
  registry: SkillRuntimeRegistry; setGrant(skill: string, scope: string, enabled: boolean): Promise<unknown>;
  sandbox(name: string): SkillRuntimeSandbox; audit(op: string, detail: object): Promise<unknown>;
};

const strict = { additionalProperties: false } as const, resultSchema = Type.Record(Type.String(), Type.Unknown());
const SAFE_ERROR = /^(skill_[a-z_]+|not_found|file_too_large|too_large|path_denied|invalid_request|sandbox_unavailable|output_limit|workspace_quota|blob_corrupt|unconfigured|oauth_token|delegation_denied)$/;

export function skillRuntimeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message.split(":")[0] ?? "" : "";
  return SAFE_ERROR.test(code) ? code : "skill_failed";
}
export function jsonToolResult(value: unknown): ToolExecutionResult {
  const json = JSON.stringify(value);
  return { output: [{ type: "text", text: json }], structuredOutput: copyJson(JSON.parse(json)) };
}

export async function executeResolvedSkillBash(deps: {
  scope: string; skill: string; command: string; timeoutSec?: number; snapshot?: SkillRuntimeSnapshot;
  registry: Pick<SkillRuntimeRegistry, "skillRuntimeResolve">; stateSandbox: Pick<SkillRuntimeSandbox, "skillBash">;
  outputSandbox: Pick<SkillRuntimeSandbox, "writeObject">; recheckAccess(): Promise<void>;
}) {
  const resolved = await deps.registry.skillRuntimeResolve(deps.scope, deps.skill, deps.snapshot);
  const outcome = await deps.stateSandbox.skillBash({
    skill: deps.skill, revision: resolved.revision, files: resolved.files, installNpmDeps: resolved.installNpmDeps,
    depsHash: resolved.depsHash, command: deps.command, timeoutMs: (deps.timeoutSec ?? 60) * 1000,
  });
  await deps.recheckAccess();
  await deps.registry.skillRuntimeResolve(deps.scope, deps.skill, deps.snapshot);
  const outputs: Array<{ path: string; originalPath: string; bytes: number }> = [];
  if (outcome.outputs.length) {
    const runId = crypto.randomUUID();
    for (const item of outcome.outputs) {
      const rel = relativeSandboxPath(item.path), ref = temporaryFileRef(`skill-outputs/${deps.skill}/${runId}/${rel}`);
      await deps.outputSandbox.writeObject(ref, item.data);
      outputs.push({ path: ref, originalPath: rel, bytes: item.bytes });
    }
  }
  return { ok: outcome.code === 0 && !outcome.timedOut, code: outcome.code, timedOut: outcome.timedOut, truncated: outcome.truncated, stdout: outcome.stdout, stderr: outcome.stderr, outputs };
}

export function skillRuntimeExtension(host: SkillRuntimeHost) {
  async function run(api: ToolExecutionApi, context: Context, op: string, skill: string, work: (c: SkillRuntimeCaller) => Promise<unknown>, extraAudit?: object): Promise<ToolExecutionResult> {
    const started = Date.now();
    let outcome = "error", scope = host.namespace, code: number | null | undefined;
    try {
      const caller = await host.caller(api, context);
      if (!caller || caller.scope !== host.namespace || (op !== "list" && op !== "bash" && caller.scope !== "owner")) throw new Error("skill_denied");
      if (op === "grant" && !caller.manageGrants) throw new Error("skill_denied");
      scope = caller.scope;
      const value = await work(caller);
      if (value && typeof value === "object" && "code" in value && (typeof value.code === "number" || value.code === null)) code = value.code;
      outcome = "ok";
      return jsonToolResult(value);
    } catch (error) {
      outcome = skillRuntimeErrorCode(error);
      return { isError: true, output: [{ type: "text", text: outcome }] };
    } finally {
      if (op !== "list" && op !== "state_list") {
        await host.audit(op, { skill, scope, result: outcome, ...(code !== undefined ? { code } : {}), ...extraAudit, ms: Date.now() - started }).catch(() => console.warn("skill_runtime_audit_failed"));
      }
    }
  }
  const requireCallerScope = async (api: ToolExecutionApi, context: Context, expected: string) => {
    const after = await host.caller(api, context);
    if (!after || after.scope !== expected) throw new Error("skill_denied");
  };
  const ownerTools = host.namespace === "owner" ? [
    defineTool({ name: "skill_state_import", description: "Owner interactive turns only. Import a login state file from owner sandbox (/scratch/...) or private R2 (r2://...) directly into a skill's encrypted state directory without passing file contents through model context.", replay: "unsafe", structuredOutputSchema: resultSchema,
      parameters: Type.Object({ skill: SkillNameSchema, fromPath: Type.String({ minLength: 1, maxLength: 1024 }), toPath: Type.String({ minLength: 1, maxLength: 1024 }) }, strict),
      execute: ({ skill, fromPath, toPath }, api, context) => run(api, context, "state_import", skill, async caller => {
        await host.registry.skillRuntimeResolve("owner", skill);
        const ownerSb = host.sandbox("owner"), bytes = fromPath.startsWith("r2://") ? await ownerSb.readObject(fromPath) : (await ownerSb.readBlob(sandboxPath(fromPath), SKILL_STATE_FILE_MAX_BYTES)).bytes;
        if (bytes.byteLength > SKILL_STATE_FILE_MAX_BYTES) throw new Error("too_large");
        await requireCallerScope(api, context, caller.scope);
        const summary = await host.sandbox("skill-state:" + skill).skillStateImport({ skill, files: [{ path: relativeSandboxPath(toPath), bytes }] });
        return { skill: summary.skill, revision: summary.revision, fileCount: summary.fileCount, totalBytes: summary.totalBytes };
      }) }),
    defineTool({ name: "skill_state_list", description: "Owner interactive turns only. List file paths and byte sizes in a skill's encrypted state directory (without returning file contents).", replay: "safe", structuredOutputSchema: resultSchema,
      parameters: Type.Object({ skill: SkillNameSchema }, strict),
      execute: ({ skill }, api, context) => run(api, context, "state_list", skill, async () => { await host.registry.skillRuntimeResolve("owner", skill); return host.sandbox("skill-state:" + skill).skillStateList(skill); }) }),
    defineTool({ name: "skill_state_clear", description: "Owner interactive turns only. Delete all encrypted login state files for a skill (including leftover state for deleted skills).", replay: "unsafe", structuredOutputSchema: resultSchema,
      parameters: Type.Object({ skill: SkillNameSchema }, strict),
      execute: ({ skill }, api, context) => run(api, context, "state_clear", skill, async () => ({ skill, ...await host.sandbox("skill-state:" + skill).skillStateClear(skill) })) }),
    defineTool({ name: "skill_grant", description: "Owner interactive turns only. Grant or revoke a group or private chat's permission to run a skill's encrypted state sandbox (skill_bash).", replay: "unsafe", structuredOutputSchema: resultSchema,
      parameters: Type.Object({ skill: SkillNameSchema, group: SkillGroupSchema, enabled: Type.Boolean() }, strict),
      execute: ({ skill, group, enabled }, api, context) => run(api, context, "grant", skill, () => host.setGrant(skill, group, enabled), { group, enabled }) }),
  ] : [];
  return defineExtension({
    name: "cs.skill-runtime", namespace: { name: "skills", description: "Encrypted skill state sandbox execution and per-scope skill grants" },
    tools: [
      ...ownerTools,
      defineTool({ name: "skill_list", description: "List skills currently authorized to run in the shared encrypted state sandbox via skill_bash.", replay: "safe", structuredOutputSchema: resultSchema, parameters: Type.Object({}, strict),
        execute: (_a, api, context) => run(api, context, "list", "", async caller => ({ skills: await host.registry.skillRuntimeList(caller.scope) })) }),
      defineTool({ name: "skill_bash", description: "Run a bash command in a skill's isolated encrypted state sandbox (groups and non-owner private chats require owner grant). /opt/skill holds read-only SKILL.md and skill files; /opt/skill-state (SKILL_STATE_DIR, HOME, XDG_*) persists encrypted state back to R2 on normal exit; files written to /opt/skill-out (SKILL_OUT_DIR) export to r2://.tmp/... and outputs[].path can be passed to send_file.", replay: "unsafe", structuredOutputSchema: resultSchema,
        parameters: Type.Object({ skill: SkillNameSchema, command: Type.String({ minLength: 1, maxLength: 16384 }), timeoutSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })) }, strict),
        execute: ({ skill, command, timeoutSec }, api, context) => run(api, context, "bash", skill, caller => executeResolvedSkillBash({
          scope: caller.scope, skill, command, timeoutSec, registry: host.registry, stateSandbox: host.sandbox("skill-state:" + skill), outputSandbox: host.sandbox(caller.scope),
          recheckAccess: () => requireCallerScope(api, context, caller.scope),
        })) }),
    ].map(tool => ({ ...tool, callers: ["tools"] as const })),
  });
}
