import { defineExtension, defineTool, section, type Registry, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { installCodemode } from "../codemode";
import type { GuardedCodemodeOptions } from "../codemode-guard";
import { cuaOutput, CuaSnapshot } from "../cua/discovery";
import { CUA_ANDROID_CATALOG_SERVER_ID, CUA_DESKTOP_CATALOG_SERVER_ID, SUBAGENT_CUA_ANDROID_EXT_NAME, SUBAGENT_CUA_DESKTOP_EXT_NAME } from "../cua/driver-catalog";
import { CLOUDFLARE_DELEGATED_INSTRUCTIONS, EXEC_MAX_TIMEOUT_MS } from "../sandbox/client";
import { SandboxResourceSchema, type SandboxResource } from "../sandbox/resources";
import { classifyError } from "../shared/diagnostics";
import { SkillNameSchema, SkillRuntimeSnapshotSchema } from "../skills";
import type { SubagentCapabilities } from "../subagent/model";
import { SandboxReadOutput } from "../tools/coding";
import { createSleepExtension } from "../tools/sleep";
import { EnvironmentSnapshotsSchema, MCP_CONFIG, toolNames } from "./config";
import { McpAuthoritySchema, snapshotCatalogs, type McpAuthority } from "./policy";
import { boundedJson, compileMcpSchema, cuaMcpInstructions, MCP_RESULT_INSTRUCTIONS, mcpCodemodeResult, mcpCodemodeSchema, mcpFailure } from "./schema";

export type SubagentCodingOperation =
  | { kind: "exec"; operationId: string; command: string; cwd?: string; timeoutMs: number }
  | { kind: "read"; operationId: string; path: string; offset?: number; limit?: number }
  | { kind: "write"; operationId: string; path: string; content: string }
  | { kind: "edit"; operationId: string; path: string; edits: { oldText: string; newText: string }[] };
export interface SubagentCapabilityHost {
  validateSubagentAccess(id: string): Promise<{ authority?: McpAuthority; capabilities: SubagentCapabilities; sandbox?: SandboxResource; sandboxName?: string } | undefined>;
  subagentMcp(id: string, call: { name: string; args: unknown; operationId: string }): Promise<ToolExecutionResult>;
  subagentSkill(id: string, input: { name: string; path?: string }): Promise<ToolExecutionResult>;
  subagentSkillList(id: string): Promise<ToolExecutionResult>;
  subagentSkillBash(id: string, call: { skill: string; command: string; timeoutSec?: number; operationId: string }): Promise<ToolExecutionResult>;
  subagentCoding(id: string, operation: SubagentCodingOperation): Promise<ToolExecutionResult>;
}
const strict = { additionalProperties: false } as const, str = (minLength: number, maxLength: number) => Type.String({ minLength, maxLength });

export function installDelegatedCapabilities(
  registry: Registry,
  host: SubagentCapabilityHost,
  id: string,
  capabilities: SubagentCapabilities,
  codemodeOptions?: Pick<GuardedCodemodeOptions, "inlineBudget" | "getWeights" | "onToolExecuted">,
) {
  const snapshot = capabilities.mcp, catalogs = snapshot ? snapshotCatalogs(snapshot) : [];
  registry.install(defineExtension({ name: "cs.subagent.skills", tools: [defineTool({ name: "read_skill", description: "读取父线程当前已启用技能的 SKILL.md 或附件（已知路径时可在同轮并行读取）；不授予发布技能权限。", parameters: Type.Object({ name: str(1, 64), path: Type.Optional(str(1, 200)) }, strict), replay: "safe", execute: args => host.subagentSkill(id, args) })] }));
  const defaultRoot = capabilities.mountPath ?? "/workspace";
  registry.install(defineExtension({ name: "cs.subagent.coding",
    sections: [section("sandbox", async ({ agent }) => {
      const access = await host.validateSubagentAccess(id);
      if (!agent.callable.some(t => t.name === "bash") || !access?.capabilities.coding) return;
      const caps = access.capabilities;
      const mountRoot = caps.mountPath ?? "/workspace";
      const extra = caps.readOnly
        ? `当前工作区为只读快照固定挂载（路径：${mountRoot}${caps.branch ? `，分支：${caps.branch}` : ""}${caps.baselineCommit ? `，基线提交：${caps.baselineCommit}` : ""}）；禁止修改工作区文件或执行提交。`
        : caps.sandboxMode === "branch"
          ? `当前工作区挂载在独立 LayerFS 分支「${caps.branch ?? "unknown"}」（路径：${mountRoot}${caps.baselineCommit ? `，基线提交：${caps.baselineCommit}` : ""}${caps.placement ? `，布局：${caps.placement}` : ""}）；你的修改会隔离在此分支上，由父 agent 统一合并与回收。`
          : access.sandbox
            ? `分配给你的资源 ID：${access.sandbox.id}（挂载路径：${mountRoot}）。同 ID 的 agent 共享文件；只有父 agent 分配的新资源或分支才独立。`
            : "这是升级前已派出的独立工作区。";
      return CLOUDFLARE_DELEGATED_INSTRUCTIONS + extra;
    })],
    tools: [
      defineTool({ name: "bash", callers: ["tools"], description: `Run a bash command in the assigned Cloudflare sandbox workspace (default cwd=${defaultRoot}), default 60s, max ${EXEC_MAX_TIMEOUT_MS / 1000}s. Files written to /out export to r2:// on normal exit.${capabilities.readOnly ? " This workspace is mounted read-only; writes inside the mount fail." : " Agents sharing the same non-branch sandboxId share this workspace."}`, parameters: Type.Object({ command: Type.String({ minLength: 1 }), cwd: Type.Optional(Type.String({ minLength: 1 })), timeout: Type.Optional(Type.Number({ minimum: 1, maximum: EXEC_MAX_TIMEOUT_MS / 1000 })) }, strict), replay: "unsafe", execute: (args, api) => host.subagentCoding(id, { kind: "exec", operationId: String(api.taskId), command: args.command, ...(args.cwd ? { cwd: args.cwd } : {}), timeoutMs: (args.timeout ?? 60) * 1000 }) }),
      defineTool({ name: "read", callers: ["tools"], structuredOutputSchema: SandboxReadOutput, description: `Read a text file or image from the assigned sandbox workspace (requires an exact file path; relative paths resolve against ${defaultRoot}; also supports r2://...; use r2_list for r2:// directories or bash ls for workspace directories, never guess filenames).`, parameters: Type.Object({ path: Type.String({ minLength: 1 }), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1 })) }, strict), replay: "safe", execute: (args, api) => host.subagentCoding(id, { kind: "read", operationId: String(api.taskId), ...args }) }),
      defineTool({ name: "write", callers: ["tools"], description: `Write text content to a file in the assigned sandbox workspace (relative paths resolve against ${defaultRoot}) or durable R2 object (r2://...; rejects reserved r2://.tmp/). R2 writes do not boot a container.`, parameters: Type.Object({ path: Type.String({ minLength: 1 }), content: Type.String() }, strict), replay: "unsafe", execute: (args, api) => host.subagentCoding(id, { kind: "write", operationId: String(api.taskId), ...args }) }),
      defineTool({ name: "edit", callers: ["tools"], description: "Edit a file in the assigned sandbox workspace or durable R2 object (r2://...; rejects reserved r2://.tmp/) using exact text replacement.", parameters: Type.Object({ path: Type.String({ minLength: 1 }), edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }, strict), { minItems: 1 }) }, strict), replay: "unsafe", execute: (args, api) => host.subagentCoding(id, { kind: "edit", operationId: String(api.taskId), ...args }) }),
    ].filter(t => (capabilities.coding && !(capabilities.readOnly && (t.name === "write" || t.name === "edit"))) || t.name === "read"),
  }));
  if (catalogs.length) {
    registry.install(defineExtension({ name: "cs.subagent.mcp", sections: [section("mcp-delegation", () => "MCP 只能使用派出目录、环境范围与父线程当前授权的交集。网页来源保持网页，不得另行通知 QQ。" + MCP_RESULT_INSTRUCTIONS + (snapshot?.cua ? " " + cuaMcpInstructions(true) : ""))] }));
    for (const catalog of catalogs) {
      if (catalog.serverId === CUA_ANDROID_CATALOG_SERVER_ID) {
        registry.install(defineExtension({
          name: SUBAGENT_CUA_ANDROID_EXT_NAME,
          ...(catalog.tools.length ? { namespace: { name: "android", description: "Android device control via ARC (pass space='android:<id>' from list_spaces)" } } : {}),
          tools: catalog.tools.map(tool => {
            const input = compileMcpSchema(tool.inputSchema, MCP_CONFIG.limits), output = tool.outputSchema ? compileMcpSchema(tool.outputSchema, MCP_CONFIG.limits) : undefined;
            return defineTool({ name: tool.name, description: tool.description, parameters: input.schema, structuredOutputSchema: mcpCodemodeSchema(output?.schema), replay: "unsafe", callers: ["tools"], execute: async (args, api) => mcpCodemodeResult(await host.subagentMcp(id, { name: tool.name, args, operationId: String(api.taskId) })) });
          }),
        }));
      } else if (catalog.serverId === CUA_DESKTOP_CATALOG_SERVER_ID) {
        registry.install(defineExtension({
          name: SUBAGENT_CUA_DESKTOP_EXT_NAME,
          ...(catalog.tools.length ? { namespace: { name: "desktop", description: "Desktop GUI driver tools via Cua (pass space from list_spaces)" } } : {}),
          tools: catalog.tools.map(tool => {
            const input = compileMcpSchema(tool.inputSchema, MCP_CONFIG.limits), output = tool.outputSchema ? compileMcpSchema(tool.outputSchema, MCP_CONFIG.limits) : undefined;
            return defineTool({ name: tool.name, description: tool.description, parameters: input.schema, structuredOutputSchema: mcpCodemodeSchema(output?.schema), replay: "unsafe", callers: ["tools"], execute: async (args, api) => mcpCodemodeResult(await host.subagentMcp(id, { name: tool.name, args, operationId: String(api.taskId) })) });
          }),
        }));
      } else {
        registry.install(defineExtension({ name: `cs.subagent.mcp.${catalog.serverId}`, ...(catalog.tools.length ? { namespace: { name: catalog.serverId, description: "" } } : {}),
          tools: catalog.tools.map(tool => { const name = toolNames(catalog, tool).nativeName, input = compileMcpSchema(tool.inputSchema, MCP_CONFIG.limits), output = tool.outputSchema ? compileMcpSchema(tool.outputSchema, MCP_CONFIG.limits) : undefined; return defineTool({ name, description: tool.description, parameters: input.schema, structuredOutputSchema: mcpCodemodeSchema(cuaOutput(catalog.serverId, tool.name) ?? output?.schema), replay: "unsafe", callers: ["tools"], execute: async (args, api) => mcpCodemodeResult(await host.subagentMcp(id, { name, args, operationId: String(api.taskId) })) }); }) }));
      }
    }
    if (snapshot?.resourceAllow?.some(r => r.prefixes.length)) registry.install(defineExtension({ name: "cs.subagent.mcp.resources", tools: (["list", "templates", "read"] as const).map(action => defineTool({
      name: `mcp_resources_${action}`, description: "List or read resources from an authorized MCP server.", parameters: Type.Object({ server: str(1, 64), uri: Type.Optional(Type.String({ maxLength: 4096 })) }, strict),
      structuredOutputSchema: mcpCodemodeSchema(), replay: "safe", callers: ["tools"], execute: async (args, api) => mcpCodemodeResult(await host.subagentMcp(id, { name: `mcp_resources_${action}`, args, operationId: String(api.taskId) })) })) }));
  }
  if (capabilities.skillRuntime?.grants.length) registry.install(defineExtension({ name: "cs.subagent.skill-runtime", namespace: { name: "skills", description: "Encrypted skill state sandbox execution" }, tools: [
    defineTool({ name: "skill_list", description: "List skills authorized for skill_bash in this subagent.", parameters: Type.Object({}, strict), structuredOutputSchema: Type.Record(Type.String(), Type.Unknown()), replay: "safe", execute: () => host.subagentSkillList(id), callers: ["tools"] }),
    defineTool({ name: "skill_bash", description: "Run a bash command in an authorized skill's encrypted state sandbox; report outputs[].path (r2://.tmp/...) back to the parent thread for reading or sendIM.", parameters: Type.Object({ skill: SkillNameSchema, command: str(1, 16384), timeoutSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })) }, strict), structuredOutputSchema: Type.Record(Type.String(), Type.Unknown()), replay: "unsafe", callers: ["tools"], execute: (args, api) => host.subagentSkillBash(id, { ...args, operationId: String(api.taskId) }) }),
  ] }));
  const allowed = async () => !!(await host.validateSubagentAccess(id));
  registry.install(createSleepExtension({ allowed }));
  return installCodemode(registry, {
    allowed,
    ...codemodeOptions,
  });
}
const disposeRpc = (v: unknown) => { if ((typeof v === "object" && v !== null) || typeof v === "function") { const d = (v as { [Symbol.dispose]?: unknown })[Symbol.dispose]; if (typeof d === "function") try { d.call(v); } catch {} } };
export function createSubagentCapabilityHost(stub: object | (() => object)): SubagentCapabilityHost {
  const invoke = async (name: string, args: unknown[]) => {
    const target = typeof stub === "function" ? stub() : stub, method: unknown = Reflect.get(target, name);
    if (typeof method !== "function") { disposeRpc(method); if (typeof stub === "function") disposeRpc(target); throw new Error("delegation_unavailable"); }
    let value: unknown;
    try { value = await Reflect.apply(method, target, args); return value === undefined ? undefined : boundedJson(JSON.parse(JSON.stringify(value)), MCP_CONFIG.limits.messageBytes, 32); }
    finally { disposeRpc(value); disposeRpc(method); if (typeof stub === "function") disposeRpc(target); }
  };
  const output = Type.Object({ isError: Type.Optional(Type.Boolean()), structuredOutput: Type.Optional(Type.Unknown()), output: Type.Optional(Type.Array(Type.Union([Type.Object({ type: Type.Literal("text"), text: Type.String() }), Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() })]))) });
  const result = async (method: string, args: unknown[]): Promise<ToolExecutionResult> => {
    try {
      const value = await invoke(method, args);
      return Check(output, value) ? { ...(value.isError ? { isError: true } : {}), output: value.output, ...(value.structuredOutput === undefined ? {} : { structuredOutput: boundedJson(value.structuredOutput, MCP_CONFIG.limits.messageBytes, 32) }) } : mcpFailure("result_rejected");
    } catch (error) {
      const { code } = classifyError(error);
      return mcpFailure(code === "denied" || code === "delegation_denied" || code === "permission_denied" ? "denied" : code === "timeout" ? "timeout" : "rpc_failed", code === "denied" || code === "delegation_denied" || code === "permission_denied" ? undefined : code);
    }
  };
  const placementSchema = Type.Union([Type.Literal("shared"), Type.Literal("isolated")]);
  const modeSchema = Type.Union([placementSchema, Type.Literal("branch"), Type.Literal("snapshot")]);
  const accessSchema = Type.Object({
    authority: Type.Optional(McpAuthoritySchema), sandbox: Type.Optional(SandboxResourceSchema), sandboxName: Type.Optional(Type.String()),
    capabilities: Type.Object({
      sandboxId: Type.Optional(Type.String()),
      sandboxExplicit: Type.Optional(Type.Boolean()),
      sandboxMode: Type.Optional(modeSchema),
      placement: Type.Optional(placementSchema),
      storeKey: Type.Optional(Type.String()),
      project: Type.Optional(Type.String()),
      branch: Type.Optional(Type.String()),
      branchId: Type.Optional(Type.String()),
      mountKey: Type.Optional(Type.String()),
      mountPath: Type.Optional(Type.String()),
      baselineCommit: Type.Optional(Type.String()),
      readOnly: Type.Optional(Type.Boolean()),
      coding: Type.Optional(Type.Boolean()),
      skillRuntime: Type.Optional(SkillRuntimeSnapshotSchema),
      mcp: Type.Optional(Type.Object({ scope: Type.String(), actor: Type.String(), generation: Type.Integer({ minimum: 0 }), replyChannel: Type.Union([Type.Literal("web"), Type.Literal("qq")]), catalogJson: Type.String(), tools: Type.Array(Type.String()), environments: Type.Optional(EnvironmentSnapshotsSchema), cua: Type.Optional(CuaSnapshot), resourceAllow: Type.Optional(Type.Array(Type.Object({ server: Type.String(), prefixes: Type.Array(Type.String()) }))) })),
    }),
  });
  return {
    async validateSubagentAccess(id) {
      const value = await invoke("validateSubagentAccess", [id]);
      if (value == null) return;
      if (!Check(accessSchema, value)) throw new Error("delegation_denied");
      return value;
    },
    subagentMcp: (id, call) => result("subagentMcp", [id, call]),
    subagentSkill: (id, input) => result("subagentSkill", [id, input]),
    subagentSkillList: id => result("subagentSkillList", [id]),
    subagentSkillBash: (id, call) => result("subagentSkillBash", [id, call]),
    subagentCoding: (id, op) => result("subagentCoding", [id, op]),
  };
}
