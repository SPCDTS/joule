import { EnvironmentSnapshotsSchema } from "./environments";
import { CuaSnapshot, cuaOutput } from "../cua/discovery";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { classifyError } from "../shared/diagnostics";
import { mcpFailure } from "./result";
import { mcpCodemodeResult, mcpCodemodeSchema, MCP_RESULT_INSTRUCTIONS } from "./codemode-result";
import { defineExtension, defineTool, section, type Registry, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { installCodemode } from "../codemode";
import { SandboxReadOutput } from "../tools/coding";
import { boundedJson, compileMcpSchema } from "./schema";
import { MCP_CONFIG } from "./config";
import { toolNames } from "./names";
import { McpAuthoritySchema, snapshotCatalogs, type McpAuthority } from "./access";
import { SkillRuntimeSnapshotSchema } from "../skill-runtime/grants";
import { SkillNameSchema } from "../skill-runtime/manifest";
import { SandboxResourceSchema, type SandboxResource } from "../sandbox/resources";
import type { SandboxTask } from "../sandbox/task-access";
import type { SubagentCapabilities } from "../subagent/model";
import { CLOUDFLARE_DELEGATED_INSTRUCTIONS } from "../sandbox/registration";

export type SubagentCodingOperation =
  | { kind: "exec"; operationId: string; command: string; cwd?: string; timeoutMs: number }
  | { kind: "read"; operationId: string; path: string; offset?: number; limit?: number }
  | { kind: "write"; operationId: string; path: string; content: string }
  | { kind: "edit"; operationId: string; path: string; edits: { oldText: string; newText: string }[] };
export interface SubagentCapabilityHost {
  /** 每个实际操作的父端入口必须重核 scope/generation/当前授权；下面的检查供状态与读网页使用。 */
  validateSubagentAccess(id: string): Promise<{ authority: McpAuthority; capabilities: SubagentCapabilities; sandboxTask?: SandboxTask; sandbox?: SandboxResource } | undefined>;
  subagentMcp(id: string, call: { name: string; args: unknown; operationId: string }): Promise<ToolExecutionResult>;
  subagentSkill(id: string, input: { name: string; path?: string }): Promise<ToolExecutionResult>;
  subagentSkillList(id: string): Promise<ToolExecutionResult>;
  subagentSkillBash(id: string, call: { skill: string; command: string; timeoutSec?: number; operationId: string }): Promise<ToolExecutionResult>;
  subagentCoding(id: string, operation: SubagentCodingOperation): Promise<ToolExecutionResult>;
}

/** 主子 agent 共用 MCP 目录 schema、名字和父端运行时；子 DO 不持凭据或另建远端连接。 */
export function installDelegatedCapabilities(registry: Registry, host: SubagentCapabilityHost, id: string, capabilities: SubagentCapabilities) {
  const snapshot = capabilities.mcp, catalogs = snapshot ? snapshotCatalogs(snapshot) : [];
  registry.install(defineExtension({ name: "cs.subagent.skills", tools: [
    defineTool({ name: "read_skill", description: "读取父线程当前已启用技能或附件；不授予发布技能权限。",
      parameters: Type.Object({ name: Type.String({ minLength: 1, maxLength: 64 }), path: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) }, { additionalProperties: false }),
      replay: "safe", execute: args => host.subagentSkill(id, args) }),
  ] }));
  registry.install(defineExtension({ name: "cs.subagent.coding",
    sections: [section("sandbox", async ({ agent }) => {
      const access = await host.validateSubagentAccess(id);
      if (!agent.callable.some(tool => tool.name === "bash") || !access?.capabilities.coding) return;
      return CLOUDFLARE_DELEGATED_INSTRUCTIONS + (access.sandbox ? "分配给你的资源 ID：" + access.sandbox.id + "。同 ID 的 agent 共享文件；只有父 agent 分配的新资源才独立。" : "这是升级前已派出的独立工作区。");
    })],
    tools: [
    defineTool({ name: "bash", callers: ["tools"], description: "在分配的 Cloudflare 资源执行命令（默认 cwd=/scratch，可传 cwd=/work），最长60秒；写入 /out 的产物退出后自动转存 r2://；同 ID 的 agent 共享此工作区。",
      parameters: Type.Object({ command: Type.String({ minLength: 1 }), cwd: Type.Optional(Type.String({ minLength: 1 })), timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 60 })) }, { additionalProperties: false }),
      replay: "unsafe", execute: (args, api) => host.subagentCoding(id, { kind: "exec", operationId: String(api.taskId), command: args.command, ...(args.cwd ? { cwd: args.cwd } : {}), timeoutMs: (args.timeout ?? 60) * 1000 }) }),
    defineTool({ name: "read", callers: ["tools"], structuredOutputSchema: SandboxReadOutput, description: "读取分配的沙箱工作区文本（相对路径默认基于 /scratch）。",
      parameters: Type.Object({ path: Type.String({ minLength: 1 }), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }),
      replay: "safe", execute: (args, api) => host.subagentCoding(id, { kind: "read", operationId: String(api.taskId), ...args }) }),
    defineTool({ name: "write", callers: ["tools"], description: "写入分配的沙箱工作区文本（相对路径默认基于 /scratch，长期文件写 /work/...）。",
      parameters: Type.Object({ path: Type.String({ minLength: 1 }), content: Type.String() }, { additionalProperties: false }),
      replay: "unsafe", execute: (args, api) => host.subagentCoding(id, { kind: "write", operationId: String(api.taskId), ...args }) }),
    defineTool({ name: "edit", callers: ["tools"], description: "在分配的沙箱工作区执行精确文本替换。",
      parameters: Type.Object({ path: Type.String({ minLength: 1 }), edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }, { additionalProperties: false }), { minItems: 1 }) }, { additionalProperties: false }),
      replay: "unsafe", execute: (args, api) => host.subagentCoding(id, { kind: "edit", operationId: String(api.taskId), ...args }) }),
  ].filter(tool => capabilities.coding || tool.name === "read") }));
  if (catalogs.length) {
    registry.install(defineExtension({ name: "cs.subagent.mcp",
      sections: [section("mcp-delegation", () => "MCP 只能使用派出目录、环境范围与父线程当前授权的交集；写调用可能等待逐次审批。网页来源保持网页，不得另行通知 QQ。" + MCP_RESULT_INSTRUCTIONS)] }));
    for (const catalog of catalogs) registry.install(defineExtension({ name: `cs.subagent.mcp.${catalog.serverId}`,
      ...(catalog.tools.length ? { namespace: { name: catalog.serverId, description: "" } } : {}),
      tools: catalog.tools.map(tool => {
        const name = toolNames(catalog, tool).nativeName, input = compileMcpSchema(tool.inputSchema, MCP_CONFIG.limits);
        const output = tool.outputSchema ? compileMcpSchema(tool.outputSchema, MCP_CONFIG.limits) : undefined;
        return defineTool({ name, description: tool.description, parameters: input.schema,
          structuredOutputSchema: mcpCodemodeSchema(cuaOutput(catalog.serverId,tool.name) ?? output?.schema), replay: "unsafe", callers: ["tools"],
          execute: async (args, api) => mcpCodemodeResult(await host.subagentMcp(id, { name, args, operationId: String(api.taskId) })) });
      }) }));
    if (snapshot?.resourceAllow?.some(row => row.prefixes.length)) registry.install(defineExtension({ name: "cs.subagent.mcp.resources", tools: (["list", "templates", "read"] as const).map(action => defineTool({
      name: `mcp_resources_${action}`, description: "读取已授权 MCP 服务的资源或目录。",
      parameters: Type.Object({ server: Type.String({ minLength: 1, maxLength: 64 }), uri: Type.Optional(Type.String({ maxLength: 4096 })) }, { additionalProperties: false }),
      structuredOutputSchema: mcpCodemodeSchema(), replay: "safe", callers: ["tools"], execute: async (args, api) => mcpCodemodeResult(await host.subagentMcp(id, { name: `mcp_resources_${action}`, args, operationId: String(api.taskId) })),
    })) }));
  }
  if (capabilities.skillRuntime?.grants.length) {
    registry.install(defineExtension({
      name: "cs.subagent.skill-runtime",
      namespace: { name: "skills", description: "技能专属加密状态沙箱执行" },
      tools: [
        defineTool({
          name: "skill_list",
          description: "列出当前子任务可使用 skill_bash 共享状态沙箱的已授权技能。",
          parameters: Type.Object({}, { additionalProperties: false }),
          structuredOutputSchema: Type.Record(Type.String(), Type.Unknown()),
          replay: "safe",
          callers: ["tools"],
          execute: () => host.subagentSkillList(id),
        }),
        defineTool({
          name: "skill_bash",
          description: "在已授权技能的专属加密状态沙箱中执行命令；输出产物 outputs[].path（r2://.tmp/...）可向父会话汇报以供读取或经 send_file 发送。",
          parameters: Type.Object({
            skill: SkillNameSchema,
            command: Type.String({ minLength: 1, maxLength: 16384 }),
            timeoutSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })),
          }, { additionalProperties: false }),
          structuredOutputSchema: Type.Record(Type.String(), Type.Unknown()),
          replay: "unsafe",
          callers: ["tools"],
          execute: (args, api) => host.subagentSkillBash(id, { ...args, operationId: String(api.taskId) }),
        }),
      ],
    }));
  }
  return installCodemode(registry, {
    allowed: async () => {
      const access = await host.validateSubagentAccess(id);
      return !!access; // 至少可调用附件 read；exec/写入/MCP 仍由父宿主逐次独立检查。
    },
  });
}

function disposeRpc(value: unknown): void {
  if ((typeof value === "object" && value !== null) || typeof value === "function") {
    const dispose = (value as { [Symbol.dispose]?: unknown })[Symbol.dispose];
    if (typeof dispose === "function") {
      try { dispose.call(value); } catch { /* ignore disposal errors */ }
    }
  }
}

/** 固定方法名的 RPC 适配器；返回值在边界解析，不把原始 RPC stub 或凭据交给模型。 */
export function createSubagentCapabilityHost(stub: object | (() => object)): SubagentCapabilityHost {
  const invoke = async (name: string, args: unknown[]) => {
    const target = typeof stub === "function" ? stub() : stub;
    const method: unknown = Reflect.get(target, name);
    if (typeof method !== "function") {
      disposeRpc(method);
      if (typeof stub === "function") disposeRpc(target);
      throw new Error("delegation_unavailable");
    }
    let value: unknown;
    try {
      value = await Reflect.apply(method, target, args);
      // DO RPC 返回值携带生命周期 symbol；只把其 JSON 数据交给严格边界检查。
      return value === undefined ? undefined : boundedJson(JSON.parse(JSON.stringify(value)), MCP_CONFIG.limits.messageBytes, 32);
    } finally {
      disposeRpc(value);
      disposeRpc(method);
      if (typeof stub === "function") disposeRpc(target);
    }
  };
  const output = Type.Object({ isError: Type.Optional(Type.Boolean()), structuredOutput: Type.Optional(Type.Unknown()), output: Type.Optional(Type.Array(Type.Union([
    Type.Object({ type: Type.Literal("text"), text: Type.String() }),
    Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }),
  ]))) });
  const result = async (method: string, args: unknown[]): Promise<ToolExecutionResult> => {
    try {
      const value = await invoke(method, args);
      return Check(output, value) ? { ...(value.isError ? { isError: true } : {}), output: value.output,
        ...(value.structuredOutput === undefined ? {} : { structuredOutput: boundedJson(value.structuredOutput, MCP_CONFIG.limits.messageBytes, 32) }) } : mcpFailure("result_rejected");
    } catch (error) {
      const { code } = classifyError(error);
      if (code === "denied" || code === "delegation_denied" || code === "permission_denied") return mcpFailure("denied");
      return mcpFailure(code === "timeout" ? "timeout" : "rpc_failed", code);
    }
  };
  return {
    async validateSubagentAccess(id) {
      const value = await invoke("validateSubagentAccess", [id]);
      if (value === null || value === undefined) return;
      const snapshot = Type.Object({ scope: Type.String(), actor: Type.String(), generation: Type.Integer({ minimum: 0 }),
        replyChannel: Type.Union([Type.Literal("web"), Type.Literal("qq")]), catalogJson: Type.String(), tools: Type.Array(Type.String()), environments: Type.Optional(EnvironmentSnapshotsSchema),
        grantRevisions: Type.Optional(Type.Record(Type.String(), Type.String())),
        cua: Type.Optional(CuaSnapshot), resourceAllow: Type.Optional(Type.Array(Type.Object({ server: Type.String(), prefixes: Type.Array(Type.String()) }))) });
      const schema = Type.Object({
        authority: McpAuthoritySchema,
        sandbox: Type.Optional(SandboxResourceSchema),
        capabilities: Type.Object({
          sandboxId: Type.Optional(Type.String()),
          coding: Type.Optional(Type.Boolean()),
          mcp: Type.Optional(snapshot),
          skillRuntime: Type.Optional(SkillRuntimeSnapshotSchema),
        }),
      });
      if (!Check(schema, value)) throw new Error("delegation_denied");
      return value;
    },
    subagentMcp: (id, call) => result("subagentMcp", [id, call]),
    subagentSkill: (id, input) => result("subagentSkill", [id, input]),
    subagentSkillList: id => result("subagentSkillList", [id]),
    subagentSkillBash: (id, call) => result("subagentSkillBash", [id, call]),
    subagentCoding: (id, operation) => result("subagentCoding", [id, operation]),
  };
}
