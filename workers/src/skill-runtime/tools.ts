import { copyJson } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { isPrivilegedThread } from "../agency/policy";
import type { Env } from "../env";
import { normalizeToolPath, relativeSandboxPath } from "../sandbox/client";
import { temporaryFileRef } from "../sandbox/object-files";
import { SKILL_STATE_FILE_MAX_BYTES, SkillNameSchema, type SkillRuntimeSnapshot } from "../skills";

type SkillRuntimeCaller = { scope: string; origin: "qq" | "web"; interactiveOwner?: boolean };
type SkillRuntimeRegistry = Pick<ReturnType<Env["REGISTRY"]["getByName"]>, "skillRuntimeList" | "skillRuntimeResolve">;
type SkillRuntimeSandbox = Pick<ReturnType<Env["SANDBOX"]["getByName"]>, "skillBash" | "skillStateList" | "skillStateImport" | "skillStateClear" | "readObject" | "readBlob" | "writeObject">;
type SkillRuntimeHost = {
  namespace: string; caller(api: ToolExecutionApi, context: Context): Promise<SkillRuntimeCaller | undefined>;
  registry: SkillRuntimeRegistry; sandbox(name: string): SkillRuntimeSandbox; audit(op: string, detail: object): Promise<unknown>;
};

const strict = { additionalProperties: false } as const, resultSchema = Type.Record(Type.String(), Type.Unknown());
const SAFE_ERROR = /^(skill_[a-z_]+|not_found|file_too_large|too_large|path_denied|invalid_request|sandbox_unavailable|output_limit|workspace_quota|blob_corrupt|unconfigured|oauth_token|delegation_denied)$/;

export function skillRuntimeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message.split(":")[0] ?? "" : "";
  return SAFE_ERROR.test(code) ? code : "skill_failed";
}
export type SkillBashResult = {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  truncated: boolean;
  rolledBack: boolean;
  stateRevision: string;
  stdout: string;
  stderr: string;
  outputs: Array<{ path: string; originalPath: string; bytes: number }>;
  message?: string;
};

export function jsonToolResult(value: unknown): ToolExecutionResult {
  const json = JSON.stringify(value);
  return { output: [{ type: "text", text: json }], structuredOutput: copyJson(JSON.parse(json)) };
}

export const skillBashAuditOutcome = (result: Pick<SkillBashResult, "timedOut" | "code">): "timeout" | "error" | "ok" =>
  result.timedOut ? "timeout" : result.code === null ? "error" : "ok";

/** Format skill_bash result as a ToolExecutionResult while preserving structured rollback metadata on failure. */
export function skillBashToolResult(result: SkillBashResult): ToolExecutionResult {
  const base = jsonToolResult(result);
  if (result.ok) return base;
  const code = result.timedOut ? "timeout" : result.code === null ? "terminated" : "exit_code";
  return {
    ...base,
    isError: true,
    diagnostics: [{ severity: "error", code, message: result.message ?? `Command failed (code=${String(result.code)})` }],
  };
}

export async function executeResolvedSkillBash(deps: {
  scope: string; skill: string; command: string; timeoutSec?: number; snapshot?: SkillRuntimeSnapshot;
  registry: Pick<SkillRuntimeRegistry, "skillRuntimeResolve">; stateSandbox: Pick<SkillRuntimeSandbox, "skillBash">;
  outputSandbox: Pick<SkillRuntimeSandbox, "writeObject">; recheckAccess(): Promise<void>;
}): Promise<SkillBashResult> {
  const resolved = await deps.registry.skillRuntimeResolve(deps.scope, deps.skill, deps.snapshot);
  const timeoutSec = deps.timeoutSec ?? 60;
  const outcome = await deps.stateSandbox.skillBash({
    skill: deps.skill, revision: resolved.revision, files: resolved.files, installNpmDeps: resolved.installNpmDeps,
    depsHash: resolved.depsHash, command: deps.command, timeoutMs: timeoutSec * 1000,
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
  const ok = outcome.code === 0 && !outcome.timedOut;
  const message = outcome.timedOut
    ? `Command timed out after ${timeoutSec}s; container reset and skill state rolled back to revision ${outcome.stateRevision}`
    : outcome.code === null
      ? `Command terminated without exit code; container reset and skill state rolled back to revision ${outcome.stateRevision}`
      : outcome.code !== 0
        ? `Command exited with code ${outcome.code}`
        : undefined;
  return {
    ok,
    code: outcome.code,
    timedOut: outcome.timedOut,
    truncated: outcome.truncated,
    rolledBack: outcome.rolledBack,
    stateRevision: outcome.stateRevision,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    outputs,
    ...(message !== undefined ? { message } : {}),
  };
}

export function skillRuntimeExtension(host: SkillRuntimeHost) {
  if (!isPrivilegedThread(host.namespace)) {
    return defineExtension({ name: "cs.skill-runtime", tools: [] });
  }
  const ownerOnly = host.namespace === "owner";
  async function run<T>(
    api: ToolExecutionApi,
    context: Context,
    op: string,
    skill: string,
    work: (c: SkillRuntimeCaller) => Promise<T>,
    options: { requireOwner?: boolean; format?: (value: T) => { outcome: string; code?: number | null; result: ToolExecutionResult } } = {},
  ): Promise<ToolExecutionResult> {
    const started = Date.now();
    let outcome = "error", scope = host.namespace, code: number | null | undefined;
    try {
      const caller = await host.caller(api, context);
      if (!caller || !isPrivilegedThread(caller.scope) || (options.requireOwner && (caller.scope !== "owner" || !caller.interactiveOwner))) throw new Error("skill_denied");
      scope = caller.scope;
      const value = await work(caller);
      if (options.format) {
        const formatted = options.format(value);
        code = formatted.code;
        outcome = formatted.outcome;
        return formatted.result;
      }
      outcome = "ok";
      return jsonToolResult(value);
    } catch (error) {
      outcome = skillRuntimeErrorCode(error);
      return { isError: true, output: [{ type: "text", text: outcome }] };
    } finally {
      if (op !== "list" && op !== "state_list") {
        await host.audit(op, { skill, scope, result: outcome, ...(code !== undefined ? { code } : {}), ms: Date.now() - started }).catch(() => console.warn("skill_runtime_audit_failed"));
      }
    }
  }
  const requireCallerScope = async (api: ToolExecutionApi, context: Context, expected: string, requireOwner = false) => {
    const after = await host.caller(api, context);
    if (!after || after.scope !== expected || (requireOwner && !after.interactiveOwner)) throw new Error("skill_denied");
  };
  return defineExtension({
    name: "cs.skill-runtime", namespace: { name: "skills", description: "Encrypted skill state sandbox execution for owner" },
    tools: [
      ...(ownerOnly ? [
        defineTool({ name: "skill_state_import", description: "Owner interactive turns only. Import a login state file from owner sandbox (/scratch/..., /workspace/..., or relative path) or private R2 (r2://...) directly into a skill's encrypted state directory without passing file contents through model context.", replay: "unsafe", structuredOutputSchema: resultSchema,
          parameters: Type.Object({ skill: SkillNameSchema, fromPath: Type.String({ minLength: 1, maxLength: 1024 }), toPath: Type.String({ minLength: 1, maxLength: 1024 }) }, strict),
          execute: ({ skill, fromPath, toPath }, api, context) => run(api, context, "state_import", skill, async caller => {
            await host.registry.skillRuntimeResolve("owner", skill);
            const ownerSb = host.sandbox("owner"), bytes = fromPath.startsWith("r2://") ? await ownerSb.readObject(fromPath) : (await ownerSb.readBlob(normalizeToolPath(fromPath), SKILL_STATE_FILE_MAX_BYTES)).bytes;
            if (bytes.byteLength > SKILL_STATE_FILE_MAX_BYTES) throw new Error("too_large");
            await requireCallerScope(api, context, caller.scope, true);
            const summary = await host.sandbox("skill-state:" + skill).skillStateImport({ skill, files: [{ path: relativeSandboxPath(toPath), bytes }] });
            return { skill: summary.skill, revision: summary.revision, fileCount: summary.fileCount, totalBytes: summary.totalBytes };
          }, { requireOwner: true }) }),
        defineTool({ name: "skill_state_list", description: "Owner interactive turns only. List file paths and byte sizes in a skill's encrypted state directory (without returning file contents).", replay: "safe", structuredOutputSchema: resultSchema,
          parameters: Type.Object({ skill: SkillNameSchema }, strict),
          execute: ({ skill }, api, context) => run(api, context, "state_list", skill, async () => { await host.registry.skillRuntimeResolve("owner", skill); return host.sandbox("skill-state:" + skill).skillStateList(skill); }, { requireOwner: true }) }),
        defineTool({ name: "skill_state_clear", description: "Owner interactive turns only. Delete all encrypted login state files for a skill (including leftover state for deleted skills).", replay: "unsafe", structuredOutputSchema: resultSchema,
          parameters: Type.Object({ skill: SkillNameSchema }, strict),
          execute: ({ skill }, api, context) => run(api, context, "state_clear", skill, async () => ({ skill, ...await host.sandbox("skill-state:" + skill).skillStateClear(skill) }), { requireOwner: true }) }),
      ] : []),
      defineTool({ name: "skill_list", description: "List enabled skills available in the encrypted state sandbox via skill_bash.", replay: "safe", structuredOutputSchema: resultSchema, parameters: Type.Object({}, strict),
        execute: (_a, api, context) => run(api, context, "list", "", async caller => ({ skills: await host.registry.skillRuntimeList(caller.scope) })) }),
      defineTool({ name: "skill_bash", description: "Run a bash command in a skill's isolated encrypted state sandbox. /opt/skill holds read-only SKILL.md and skill files; /opt/skill-state (SKILL_STATE_DIR, HOME, XDG_*) persists encrypted state back to R2 on normal exit (timeouts/signals roll back); files written to /opt/skill-out (SKILL_OUT_DIR) export to r2://.tmp/... and outputs[].path can be passed to send_file.", replay: "unsafe", structuredOutputSchema: resultSchema,
        parameters: Type.Object({ skill: SkillNameSchema, command: Type.String({ minLength: 1, maxLength: 16384 }), timeoutSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })) }, strict),
        execute: ({ skill, command, timeoutSec }, api, context) => run(api, context, "bash", skill, caller => executeResolvedSkillBash({
          scope: caller.scope, skill, command, timeoutSec, registry: host.registry, stateSandbox: host.sandbox("skill-state:" + skill), outputSandbox: host.sandbox(caller.scope),
          recheckAccess: () => requireCallerScope(api, context, caller.scope),
        }), { format: value => ({ outcome: skillBashAuditOutcome(value), code: value.code, result: skillBashToolResult(value) }) }) }),
    ].map(tool => ({ ...tool, callers: ["tools"] as const })),
  });
}
