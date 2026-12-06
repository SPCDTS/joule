import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { Static } from "typebox";
import { canOrchestrateSubagents, canUseCoding, canUseSkillRuntime, type MissionStore, type PolicyPrincipal } from "../auth/policy";
import { recall, type RecallOptions } from "../context";
import type { Env } from "../env";
import type { McpAuthority, McpToolSelection } from "../mcp/access";
import type { ThreadMcp } from "../mcp";
import type { SubagentCapabilityHost, SubagentCodingOperation } from "../mcp/delegated";
import type { memoryParameters } from "../memory/contracts";
import { MemoryStore } from "../memory/store";
import { searchMemory } from "../memory/tools";
import { ownerIds } from "../policy";
import { sandboxFailure, sandboxPath, SCRATCH_ROOT, type ReadResult } from "../sandbox/client";
import { fileKey } from "../sandbox/object-files";
import { decodeFileRead } from "../sandbox/read";
import type { WorkspaceOperation } from "../sandbox/workspace";
import { executeResolvedSkillBash, jsonToolResult, skillRuntimeErrorCode } from "../skill-runtime/tools";
import type { SkillCatalog } from "../skills";
import { subagentName, type ParentSubagentStatus } from "../subagent/model";
import type { ParentSubagents, SubagentCaller } from "../subagent/parent";
import { isWebAdmin, targetOf, type InboundRow } from "./model";

export interface ThreadSubagentDeps {
  env: Env;
  ctx: DurableObjectState;
  database: DurableObjectSqliteDatabase;
  missions: MissionStore;
  subagents: ParentSubagents;
  skills: SkillCatalog;
  initialize(): Promise<void>;
  namespace(): Promise<string>;
  sessionGeneration(): Promise<number>;
  openMcp(): Promise<ThreadMcp>;
  audit(kind: string, detail: object): Promise<unknown>;
  resolvePolicyPrincipal(input: InboundRow | undefined, opts?: { readOnly?: boolean }): Promise<PolicyPrincipal | undefined>;
  codingAccess(principal: Parameters<typeof canUseCoding>[0]): Promise<true | string | undefined>;
  codingPrincipalForInput(input: InboundRow | undefined): Promise<PolicyPrincipal | undefined>;
  mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined>;
}

/** 子 agent 能力代办与沙箱访问宿主：校验委派租约并转发 MCP、Skill、编码工作区与记忆只读访问。 */
export class ThreadSubagentHost {
  constructor(private readonly deps: ThreadSubagentDeps) {}

  /** 子 agent 的 qq_context：只读派出它的会话。 */
  async subagentContext(id: string, options: RecallOptions): Promise<string> {
    await this.deps.initialize();
    const access = await this.deps.subagents.access(id);
    if (!access) throw new Error("subagent_unknown");
    return recall(this.deps.database, access.scope, options);
  }

  /** 子 agent 的 mem_search：与 memoryBinding 同一条线，owner 命名空间只对确证的 owner 派出者开放，其他会话读本会话。 */
  async subagentMemory(id: string, args: Static<typeof memoryParameters.mem_search>): Promise<{ text: string; error?: true }> {
    await this.deps.initialize();
    const access = await this.deps.subagents.access(id), ns = await this.deps.namespace();
    if (!access || !ns || ns === "owner" && !access.identity.as?.owner) return { text: "本轮身份未确证，不能访问记忆；本轮请勿重试。", error: true };
    try { return { text: await searchMemory(new MemoryStore(this.deps.database, ns), args) }; }
    catch (error) { return { text: error instanceof Error ? error.message : "记忆操作失败", error: true }; }
  }

  async cancelSubagent(id: string): Promise<ParentSubagentStatus | undefined> {
    await this.deps.initialize();
    return this.deps.subagents.cancel(id);
  }

  async validateSubagentAccess(id: string): ReturnType<SubagentCapabilityHost["validateSubagentAccess"]> {
    return this.subagentAccess(id);
  }

  async subagentAccess(id: string, completed = false) {
    await this.deps.initialize();
    const access = await this.deps.subagents.access(id, completed), as = access?.identity.as;
    const generation = await this.deps.sessionGeneration();
    if (!access || !as || access.origin.generation === undefined || access.origin.generation !== generation) return;
    const scope = await this.deps.namespace();
    const replyChannel: "qq" | "web" = access.origin.replyChannel === "web" ? "web" : "qq";
    const liveOwner = as.admin ? scope === "owner" : ownerIds(this.deps.env).includes(as.userId);
    if (as.owner !== liveOwner) return;
    const missionId = access.origin.missionId;
    if (!missionId) return;
    const lease = await this.deps.missions.resolve(missionId, { scope, generation, actor: as.userId, replyChannel, liveOwner });
    if (!lease) return;
    const { sandboxId, coding, mcp, skillRuntime } = access.origin.capabilities ?? {};
    const capabilities = {
      ...(sandboxId === undefined ? {} : { sandboxId }),
      ...(mcp ? { mcp } : {}),
      ...(skillRuntime ? { skillRuntime } : {}),
      coding: !!coding,
    };
    const sandbox = sandboxId === undefined ? null : await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, sandboxId);
    const accessGrant = coding && await this.deps.codingAccess({
      scope, actor: as.userId, owner: as.owner, replyChannel, domain: "mission_subagent",
    });
    const scopeCoding = accessGrant === true || typeof accessGrant === "string" && lease.workspaceEpoch === accessGrant;
    // 显式分配的旧远程资源或缺失资源一律拒绝，只有从未绑定 ID 的旧子任务沿用原工作区。
    capabilities.coding = !!coding && scopeCoding && (sandboxId === undefined || !!sandbox);
    return {
      missionId: lease.id,
      sourceInputId: lease.sourceInputId,
      ...(lease.workspaceEpoch ? { workspaceEpoch: lease.workspaceEpoch } : {}),
      ...(sandbox ? { sandbox } : {}),
      origin: { ...access.origin, missionId: lease.id },
      identity: access.identity,
      authority: {
        kind: "subagent" as const, scope, actor: as.userId, owner: as.owner,
        generation: access.origin.generation, replyChannel, subagentId: id,
      },
      capabilities,
    };
  }

  async subagentMcp(id: string, call: { name: string; args: unknown; operationId: string }): ReturnType<SubagentCapabilityHost["subagentMcp"]> {
    const access = await this.validateSubagentAccess(id), mcp = await this.deps.openMcp();
    if (!access?.capabilities.mcp) return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    return mcp.invoke(
      { ...call, operationId: "sub:" + id + ":" + call.operationId, snapshot: access.capabilities.mcp },
      async () => (await this.validateSubagentAccess(id))?.authority,
    );
  }

  async subagentSkill(id: string, input: { name: string; path?: string }): ReturnType<SubagentCapabilityHost["subagentSkill"]> {
    if (!await this.validateSubagentAccess(id)) return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    return { output: [{ type: "text", text: await this.deps.skills.read(input.name, input.path) }] };
  }

  async subagentSkillList(id: string): ReturnType<SubagentCapabilityHost["subagentSkillList"]> {
    const access = await this.validateSubagentAccess(id);
    const snapshot = access?.capabilities.skillRuntime;
    if (!access || !snapshot || snapshot.scope !== access.authority.scope) {
      return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    }
    const skills = await this.deps.env.REGISTRY.getByName("main").skillRuntimeListForSnapshot(access.authority.scope, snapshot);
    return jsonToolResult({ skills });
  }

  async subagentSkillBash(id: string, call: { skill: string; command: string; timeoutSec?: number; operationId: string }): ReturnType<SubagentCapabilityHost["subagentSkillBash"]> {
    const started = Date.now();
    const access = await this.validateSubagentAccess(id);
    const snapshot = access?.capabilities.skillRuntime;
    if (!access || !snapshot || snapshot.scope !== access.authority.scope) {
      return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    }
    let outcome = "error";
    let code: number | null | undefined;
    try {
      const result = await executeResolvedSkillBash({
        scope: access.authority.scope,
        skill: call.skill,
        command: call.command,
        timeoutSec: call.timeoutSec,
        snapshot,
        registry: this.deps.env.REGISTRY.getByName("main"),
        stateSandbox: this.deps.env.SANDBOX.getByName("skill-state:" + call.skill),
        outputSandbox: this.deps.env.SANDBOX.getByName(access.sandbox?.name ?? access.authority.scope),
        recheckAccess: async () => {
          const after = await this.validateSubagentAccess(id);
          if (!after?.capabilities.skillRuntime || after.capabilities.skillRuntime.scope !== after.authority.scope) {
            throw new Error("delegation_denied");
          }
        },
      });
      code = result.code;
      outcome = "ok";
      return jsonToolResult(result);
    } catch (error) {
      outcome = skillRuntimeErrorCode(error);
      return { isError: true, output: [{ type: "text", text: outcome }] };
    } finally {
      await this.deps.audit("skill_runtime", {
        op: "subagent_bash",
        subagentId: id,
        skill: call.skill,
        scope: access.authority.scope,
        result: outcome,
        ...(code !== undefined ? { code } : {}),
        ms: Date.now() - started,
      }).catch(() => {});
    }
  }

  private committedReadResult(file: ReadResult): Awaited<ReturnType<SubagentCapabilityHost["subagentCoding"]>> {
    if ("kind" in file) {
      const image = { type: "image" as const, data: file.data, mimeType: file.mimeType };
      return { output: [image], structuredOutput: { kind: "image", image } };
    }
    const text = JSON.stringify({ status: "committed", result: file });
    return { output: [{ type: "text", text }], structuredOutput: { kind: "text", text } };
  }

  async subagentCoding(id: string, operation: SubagentCodingOperation): ReturnType<SubagentCapabilityHost["subagentCoding"]> {
    const access = await this.validateSubagentAccess(id);
    if (operation.kind === "read" && access && !access.capabilities.coding) {
      try {
        return this.committedReadResult(decodeFileRead((await this.subagentReadBlob(id, operation.path)).bytes, operation));
      } catch { return { isError: true, output: [{ type: "text", text: "delegation_denied" }] }; }
    }
    if (!access?.capabilities.coding) return { isError: true, output: [{ type: "text", text: "delegation_denied" }] };
    const name = access.sandbox?.name ?? subagentName(await this.deps.namespace(), id), sandbox = this.deps.env.SANDBOX.getByName(name);
    if (operation.kind === "read" && operation.path.startsWith("r2://")) {
      try {
        return this.committedReadResult(decodeFileRead(await sandbox.readObject("r2://" + fileKey(operation.path)), operation));
      } catch (error) {
        return { isError: true, output: [{ type: "text", text: sandboxFailure(error) }] };
      }
    }
    // 旧子任务沿用原资源目录；创建 subagent 不触发初始化或克隆。
    let op: WorkspaceOperation;
    try {
      op = operation.kind === "write"
        ? { kind: "write", path: sandboxPath(operation.path), text: operation.content }
        : operation.kind === "exec"
          ? { kind: "exec", command: operation.command, cwd: sandboxPath(operation.cwd ?? SCRATCH_ROOT), timeoutMs: operation.timeoutMs }
          : { ...operation, path: sandboxPath(operation.path) };
    } catch (error) {
      return { isError: true, output: [{ type: "text", text: sandboxFailure(error) }] };
    }
    const result = await sandbox.run({ operationId: "sub:" + id + ":" + operation.operationId, operation: op });
    if (result.status === "committed" && "kind" in result.result && result.result.kind === "image") {
      return {
        output: [{ type: "image", data: result.result.data, mimeType: result.result.mimeType }],
        structuredOutput: { kind: "image", image: { type: "image", data: result.result.data, mimeType: result.result.mimeType } },
      };
    }
    const value = JSON.stringify(result);
    return {
      ...(result.status === "committed" ? {} : { isError: true }),
      output: [{ type: "text", text: value }],
      ...(operation.kind === "read" && result.status === "committed" ? { structuredOutput: { kind: "text", text: value } } : {}),
    };
  }

  private async subagentWorkspaceFiles(id: string, completed = false) {
    const access = await this.subagentAccess(id, completed);
    if (!access?.capabilities.coding) throw new Error("delegation_denied");
    return this.deps.env.SANDBOX.getByName(access.sandbox?.name ?? subagentName(await this.deps.namespace(), id));
  }

  private async subagentAttachmentWorkspace(id: string) {
    await this.deps.initialize();
    const access = await this.deps.subagents.access(id, true), scope = await this.deps.namespace();
    if (!access?.identity.as || access.origin.generation !== await this.deps.sessionGeneration()) throw new Error("delegation_denied");
    const resourceId = access.origin.capabilities?.sandboxId;
    const resource = resourceId ? await this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get(scope, resourceId) : undefined;
    if (resourceId && !resource) throw new Error("delegation_denied");
    return this.deps.env.SANDBOX.getByName(resource?.name ?? subagentName(scope, id));
  }

  async subagentImportFile(id: string, path: string, bytes: Uint8Array): Promise<void> {
    const normalized = "r2://" + fileKey(path);
    if (!/^r2:\/\/agent-files\/[0-9a-f]{64}\/[0-9]+-/.test(normalized)) throw new Error("agent_file_access_denied");
    await (await this.subagentAttachmentWorkspace(id)).writeObject(normalized, bytes);
  }

  async subagentReadBlob(id: string, path: string) {
    const access = await this.subagentAccess(id);
    if (access?.capabilities.coding) {
      const sandbox = await this.subagentWorkspaceFiles(id);
      if (path.startsWith("r2://")) {
        const normalized = "r2://" + fileKey(path);
        return { bytes: await sandbox.readObject(normalized), mime: "application/octet-stream", name: normalized.split("/").at(-1) ?? "file" };
      }
      return sandbox.readBlob(sandboxPath(path));
    }
    const normalized = "r2://" + fileKey(path);
    if (!await this.deps.env.SUBAGENT.getByName(subagentName(await this.deps.namespace(), id)).agentFileAllowed(normalized)) throw new Error("delegation_denied");
    return { bytes: await (await this.subagentAttachmentWorkspace(id)).readObject(normalized), mime: "application/octet-stream", name: normalized.split("/").at(-1) ?? "file" };
  }

  async subagentWriteFile(id: string, path: string, content: string | Uint8Array, operationId?: string) {
    const { bytes } = await (await this.subagentWorkspaceFiles(id)).writeFile(sandboxPath(path), content, operationId);
    return { bytes };
  }

  async subagentCreateOutputPrefix(id: string, prefix?: string) {
    return (await this.subagentWorkspaceFiles(id)).createOutputPrefix(prefix);
  }

  async subagentReadObject(id: string, key: string) {
    return (await this.subagentWorkspaceFiles(id)).readObject(key);
  }

  async subagentWriteObject(id: string, key: string, content: string | Uint8Array) {
    const { bytes } = await (await this.subagentWorkspaceFiles(id)).writeObject(key, content);
    return { bytes };
  }

  async subagentReportSource(input: InboundRow | undefined) {
    if (input?.kind !== "subagent" || !input.turn_id || input.user_id === input.self_id || input.session_generation !== await this.deps.sessionGeneration()) return;
    const sourceId = /^subagent-report:([0-9a-f-]{36}):/.exec(input.message_id)?.[1];
    if (!sourceId) return;
    const sourceAccess = await this.subagentAccess(sourceId, true);
    if (!sourceAccess) return;
    const owner = isWebAdmin(input) ? this.deps.ctx.id.equals(this.deps.env.THREAD.idFromName("owner")) : ownerIds(this.deps.env).includes(input.user_id);
    if (sourceAccess.authority.actor !== input.user_id
      || sourceAccess.authority.generation !== input.session_generation
      || sourceAccess.authority.replyChannel !== input.reply_channel
      || sourceAccess.authority.owner !== owner) return;
    return { sourceId, sourceAccess, owner };
  }

  async subagentCaller(
    input: InboundRow | undefined,
    { spawn = false, sandboxId, mcpTools }: { spawn?: boolean; sandboxId?: string; mcpTools?: McpToolSelection },
  ): Promise<SubagentCaller | undefined> {
    const principal = await this.deps.resolvePolicyPrincipal(input);
    if (!principal || !canOrchestrateSubagents(principal)) return;
    const sourceAccess = principal.sourceChildId ? await this.subagentAccess(principal.sourceChildId, true) : undefined;
    let capabilities: SubagentCaller["origin"]["capabilities"] = { coding: false };
    if (spawn) {
      const authority = await this.deps.mcpAuthority(input);
      const mcp = await this.deps.openMcp();
      const coding = !!(await this.deps.codingPrincipalForInput(input));
      const scope = principal.scope;
      let resource;
      if (coding) {
        const resources = this.deps.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
        // 同域有效任务（owner 或群聊）默认沿用来源子任务的工作区或本域默认工作区；禁止跨 scope 绑定。
        const id = sandboxId ?? sourceAccess?.capabilities.sandboxId ?? (await resources.list(scope)).assignedSandboxId;
        resource = await resources.get(scope, id);
        if (!resource) throw new Error("sandbox_not_assigned");
      } else if (sandboxId) throw new Error("permission_denied");
      const freshMcp = authority && mcp
        ? await mcp.captureCapabilities(authority, mcpTools)
        : undefined;
      const skillRuntime = canUseSkillRuntime(principal)
        ? await this.deps.env.REGISTRY.getByName("main").skillRuntimeSnapshot(scope)
        : undefined;
      capabilities = {
        coding,
        ...(resource ? { sandboxId: resource.id } : {}),
        ...(freshMcp && (freshMcp.tools.length || freshMcp.resourceAllow?.length) ? { mcp: freshMcp } : {}),
        ...(skillRuntime?.grants.length ? { skillRuntime } : {}),
      };
    }
    return {
      identity: {
        turn: principal.domain === "direct_human" ? "message" : "subagent",
        as: {
          userId: principal.actor,
          nickname: input?.nickname ?? "",
          owner: principal.owner,
          ...(principal.admin ? { admin: true as const } : {}),
        },
      },
      origin: {
        ...(principal.missionId ? { missionId: principal.missionId } : {}),
        capabilities,
        generation: principal.generation,
        target: targetOf(input!),
        selfId: input!.self_id,
        scopeName: input!.scope_name,
        ...(principal.replyChannel === "web" ? { replyChannel: "web" as const } : {}),
      },
    };
  }
}
