import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { AgentDoc, AssistantEntry, CompactionTask, createRegistry, defineExtension, defineTask, defineTool, GenerationTask, Harness, hook, hookTask, LiveDoc, section, ToolResultEntry, ToolTask, type AfterToolsDecision, type Conversation, type EntryId, type HookApi, type Registry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openDurableObjectSqliteStorage, type DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Type } from "typebox";
import { classifyToolAction, requiresProposal } from "../agency/policy";
import { canManageControlPlane, canManageSkillState, canReadCrossScope, canUseCapability, canUseMedia, canUseOwnerSandboxPool, canUseSkillRuntime, canUseSteps, isTrustedBackground, isTrustedDirect, shouldRedactOutbound, type TurnPrincipal } from "../auth/policy";
import { isCapabilityEnabled, isToolAllowedInScope, type ToolPolicyConfig } from "../auth/tool-policy";
import { createAccessExtension } from "../auth/tools";
import { installCodemode } from "../codemode";
import { recordCodemodeToolUsage, type CodemodeWeights } from "../codemode-rank";
import { recall, turnInboundMessageIds } from "../context";
import { issuePairingTicket } from "../cua/pairing";
import type { Env } from "../env";
import { createMailExtension } from "../mail/tools";
import { ThreadMcp } from "../mcp";
import { createMcpManagementExtension } from "../mcp/index";
import { createPeerOutboundExtension } from "../mcp/peer-server";
import type { McpAuthority, McpToolSelection } from "../mcp/policy";
import type { ExtractComplete } from "../memory/extractor";
import { MEMORY_RULE } from "../memory/types";
import { checkExternalOutboundPrivacy } from "../mind/privacy-guard";
import { renderSystemOwner, renderSystemSelf } from "../mind/projection";
import { createMindExtension, createMindExternalTools } from "../mind/tools";
import { MediaRepository, mediaErrorDetail, MediaTrace, type AssetRef } from "../media/repository";
import { BYTE_COMPACT_THRESHOLD_BYTES, estimateMessagesBytes, hostedSearchSteps, modelChange, planByteCompaction, selectionFromAgent } from "../models";
import { ownerIds, scopeOf, type Target, type TurnKind } from "../policy";
import { BASE_IDENTITY_RULE, CODEMODE_ROUTING_RULE, DELEGATION_RULE, DIGITAL_HOME_RULE, PI_SAFETY_RULE, SEND_RULE, WEB_RULE } from "../prompt";
import { captureModels, requestTrace } from "../requests/capture";
import type { RequestBinding } from "../requests/types";
import { commitFailureDiagDetail, decodeFileRead, extractCommitFailure, extractWorkspaceSetupFailure, normalizeGroupWorkspace, normalizeToolPath, sandboxFailure, workspaceSetupDiagDetail, type SandboxFailure } from "../sandbox/client";
import { workspaceExecutionEnv } from "../sandbox/execution-env";
import { layerfsConfigured } from "../sandbox/layerfs-gateway";
import { fileKey } from "../sandbox/object-files";
import { issueR2TransferLink } from "../sandbox/r2-transfer";
import { ResourceIdSchema } from "../sandbox/resources";
import { createScheduleExtension, type ScheduleAccess } from "../schedule/tools";
import { appendImStatusLine, cleanOutgoing, resolveImSessionFooterState, stripProviderMarkup } from "../send-clean";
import { replyGuardEnabled, type ModelSelection, type Settings } from "../settings";
import { classifyError, logDiag } from "../shared/diagnostics";
import { redactInPlace } from "../shared/redact";
import { skillRuntimeExtension } from "../skill-runtime/tools";
import type { SkillCatalog } from "../skills";
import type { ParentSubagents, SubagentCaller, SubagentCallerSelection } from "../subagent/parent";
import { createCloudflareExtension } from "../tools/cloudflare";
import { createCodingExtension, sandboxResourceTools } from "../tools/coding";
import { createCuaPairingExtension } from "../tools/cua-pairing";
import { createImageExtension } from "../tools/imagegen";
import { createMediaExtension, lookupHostMedia } from "../tools/media";
import { createModelManagementExtension } from "../tools/model";
import { objectFileTools } from "../tools/object-files";
import { createOpsExtension } from "../tools/ops";
import { createSleepExtension } from "../tools/sleep";
import { clearThreadSteps, createStepsExtension } from "../tools/steps";
import { createWebPageTool } from "../tools/web-page";
import { createWorkspaceAdminExtension } from "../tools/workspace-admin";
import { EXTERNAL_MAIL_TOOLS, externalScopeOf, isInboundMail, isWeb, isWebAdmin, parseMailMeta, targetOf, type InboundRow, type ToolProfile } from "./model";
import type { PreparedTurnContext } from "./turn-context";

const context = BACKGROUND_CONTEXT;
export const MIND_SYSTEM_ACTIVE_AT_KEY = "mind_sys_active_at";
export const MIND_SYSTEM_IDLE_REFRESH_MS = 65 * 60_000;
function unwrapShownSection(key: string, shownValue: string | undefined): string | undefined {
  if (shownValue === undefined) return undefined;
  const prefix = `<${key}>\n`, suffix = `\n</${key}>`;
  return shownValue.startsWith(prefix) && shownValue.endsWith(suffix)
    ? shownValue.slice(prefix.length, shownValue.length - suffix.length)
    : shownValue;
}
const EVENT_MODEL_TOOLS = new Set(["sendIM", "readIM", "mind_recall", "mail_read", "web_page", "read_skill"]);
const TERMINATE_SAFE_TOOLS = new Set(["update_steps"]);
const DELIVERY_TOOLS = new Set(["sendIM"]);
const TERMINATE_SAFE_SUBAGENT_ACTIONS = new Set(["spawn", "message", "cancel", "set_model"]);
const hasTerminateDetail = (details: unknown): boolean =>
  typeof details === "object" && details !== null && "terminate" in details && details.terminate === true;
const hasDeliverySentDetail = (details: unknown): boolean =>
  typeof details === "object" && details !== null && "status" in details && details.status === "sent";
const subagentActionOf = (args: unknown): string =>
  typeof args === "object" && args !== null && "action" in args && typeof args.action === "string" ? args.action : "";
const TerminateRoundTask = defineTask<Record<string, never>, { phase: "run" }, AfterToolsDecision>({
  name: "cs.terminate-round",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: async (_task, runtime, c) => {
      await runtime.commit(async () => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }), c);
    },
  },
  abort: async (_task, runtime, c) => {
    await runtime.commit(async () => ({ status: "terminal", outcome: { status: "aborted", reason: "aborted" } }), c);
  },
});
export const REPLY_GUARD_PROMPT = "系统提示：你刚才直接输出的文字用户看不到，且本轮尚未调用 sendIM 发送任何内容。若需要将上述内容回复给用户，请立即调用 sendIM 发送；若本轮确实无需对外回复，请直接结束且不要输出正文。";
export type SharedHarness = { harness: Harness; root: Conversation; registry: Registry; models: MutableModels; selection: ModelSelection; switchCompacting?: boolean; byteCompactKeepTokens?: number; flushTelemetry(): Promise<void>; clearTraceBinding(expectedTurnId?: string): void };
export type Runtime = SharedHarness & { profile: ToolProfile; mcp: ThreadMcp; recovered: boolean };

export async function openAgentHarness(opts: {
  env: Env; ctx: DurableObjectState; storage: DurableObjectStorage; thread: string; actor: string; purpose: "conversation" | "subagent";
  models: MutableModels; selection: ModelSelection; switchCompacting: () => boolean;
  resolveTrace: (harness: Harness, api: Pick<HookApi, "snapshot" | "conversationId">, callContext: Context) => Promise<RequestBinding | undefined>;
  installBeforeTrace?: (registry: Registry, getHarness: () => Harness) => void;
  installAfterTrace: (registry: Registry, getHarness: () => Harness, models: MutableModels) => void | Promise<void>;
  executionEnv: (target: { conversationId: Conversation["id"]; cwd?: string; read: Pick<Harness, "snapshot"> }, getHarness: () => Harness) => ExecutionEnv | Promise<ExecutionEnv | undefined>;
  searchEnabled?: () => boolean;
  onWake?: (wake: ReturnType<Harness["wake"]>) => void;
  compactionModel?: () => ModelSelection | undefined | Promise<ModelSelection | undefined>;
  onCompactionStart?: () => void;
  getByteCompactKeepTokens?: () => number | undefined;
}): Promise<SharedHarness> {
  let harnessRef!: Harness;
  const trace = requestTrace(opts.env, opts.ctx, opts.thread, (api, c) => opts.resolveTrace(harnessRef, api, c), opts.actor);
  const models = captureModels(
    opts.models,
    opts.env,
    opts.ctx,
    { thread: opts.thread, actor: opts.actor, purpose: opts.purpose },
    trace.binding,
    opts.searchEnabled,
    opts.compactionModel ? { model: opts.compactionModel } : undefined,
  );
  const storage = await openDurableObjectSqliteStorage(opts.storage, { prefix: "pi_" }), registry = createRegistry();
  if (opts.onCompactionStart) {
    const notify = opts.onCompactionStart;
    registry.install(defineExtension({
      name: "cs-compaction-notify",
      hooks: [hook(CompactionTask, { beforeCompact: async () => { notify(); return undefined; } })],
    }));
  }
  opts.installBeforeTrace?.(registry, () => harnessRef); registry.install(trace.extension); await opts.installAfterTrace(registry, () => harnessRef, models);
  const harness = await Harness.open(storage, {
    models, registry, env: target => opts.executionEnv(target, () => harnessRef), ...(opts.onWake ? { onWake: opts.onWake } : {}),
    settings: () => ({ stream: { transport: "sse" }, steeringMode: "all", ...(opts.getByteCompactKeepTokens?.() !== undefined ? { compaction: { keepRecentTokens: opts.getByteCompactKeepTokens() } } : {}), ...(opts.switchCompacting() ? { retry: { enabled: false } } : {}) }),
  }, context);
  harnessRef = harness;
  const root = await harness.root(context, { agent: modelChange(opts.selection) }), persisted = selectionFromAgent(await root.agent(context), opts.selection);
  if (!persisted.persisted) await root.configure(modelChange(opts.selection), context);
  return { harness, root, registry, models, selection: persisted.selection, flushTelemetry: () => trace.sink.flush(), clearTraceBinding: expectedTurnId => trace.clearBinding(expectedTurnId) };
}
export async function readAnswerText(harness: Harness, answer: EntryId): Promise<string> {
  const assistant = (await harness.commit(tx => tx.entry(answer), context))?.model?.find(item => item.role === "assistant");
  return stripProviderMarkup(assistant?.role === "assistant" ? assistant.content.flatMap(b => b.type === "text" ? [b.text] : []).join("") : "").trim();
}
interface ThreadRuntimeHost {
  env: Env; ctx: DurableObjectState; database: DurableObjectSqliteDatabase; skills: SkillCatalog; subagents: ParentSubagents;
  namespace(): Promise<string>; models(): MutableModels; modelFetch: typeof globalThis.fetch; loadSettings(fresh?: boolean): Promise<Settings>;
  loadToolPolicy(fresh?: boolean): Promise<ToolPolicyConfig>; searchAllowed(): boolean;
  codemodeWeights(): CodemodeWeights | Promise<CodemodeWeights>;
  currentInput(harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], context: Context): Promise<InboundRow | undefined>;
  currentRunInputId(harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], context: Context): Promise<string | undefined>;
  prepareTurnContexts(harness: Harness, read: Pick<Harness, "snapshot">, conversationId: Conversation["id"], context: Context, activeMessages?: readonly Message[]): Promise<PreparedTurnContext | undefined>;
  injectTurnContexts(conversationId: Conversation["id"], messages: readonly Message[]): Promise<{ messages: readonly Message[] } | undefined>;
  schedulePrewarm?(turn: PreparedTurnContext): Promise<void>;
  onWorkspaceUsed?(sandboxName: string): Promise<void>;
  onSandboxDeleted?(sandboxName: string): Promise<void>;
  policyPrincipal(input: InboundRow | undefined): Promise<TurnPrincipal | undefined>;
  sessionGeneration(): Promise<number>; codingPrincipal(input: InboundRow | undefined): Promise<TurnPrincipal | undefined>;
  subagentCaller(input: InboundRow | undefined, selection: SubagentCallerSelection): Promise<SubagentCaller | undefined>;
  scheduleAccess(input: InboundRow | undefined): Promise<ScheduleAccess>; mcpAuthority(input: InboundRow | undefined): Promise<McpAuthority | undefined>;
  deliver(input: InboundRow, text: string, outputId: string, options?: { target?: Target; attachments?: AssetRef[] }): Promise<{ status: string; message_id?: string; reason?: string }>;
  hasPendingSubagentWork(current: Pick<InboundRow, "message_id" | "turn_id">): Promise<boolean>;
  imPendingWork(current: Pick<InboundRow, "message_id" | "turn_id">, target: Target): Promise<{ runningSubagents: number; queuedSubagentReports: number; queuedMessages: number }>;
  syncSelfModel(): Promise<void>; complete?: ExtractComplete; audit(kind: string, detail: object): Promise<unknown>; runtimeWake(wake: ReturnType<Harness["wake"]>): Promise<void>; onCompactionStart?(): void; closed(): void;
}
export async function applyToolProfile(runtime: Runtime, profile: ToolProfile, storage: DurableObjectStorage): Promise<void> { await storage.put("tool_profile", profile); runtime.profile = profile; }
export async function openThreadRuntime(host: ThreadRuntimeHost): Promise<Runtime> {
  const ns = await host.namespace(), selection = (await host.loadSettings(true)).model;
  const resources = host.env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
  const sandboxNameForInput = async (input: InboundRow | undefined, id?: string) => {
    const p = input ? await host.policyPrincipal(input) : undefined;
    if (p?.trust === "sandboxed") {
      if (id) throw new Error("permission_denied");
      return "ext:" + p.externalScope;
    }
    if (!id) return ns;
    const r = await resources.get(ns, id);
    if (!r) throw new Error("invalid_request");
    return r.name;
  };
  const mediaScopeForInput = async (input: InboundRow | undefined) => {
    const p = input ? await host.policyPrincipal(input) : undefined;
    return p?.trust === "sandboxed" ? "ext:" + p.externalScope : ns;
  };
  let runtimeRef: Runtime | undefined, mcp!: ThreadMcp, codemode!: ReturnType<typeof installCodemode>;
  const remindedInputs = new Set<string>(), approvedProposals = new Map<string, string>();
  const shared = await openAgentHarness({
    env: host.env, ctx: host.ctx, storage: host.ctx.storage, thread: ns, actor: "thread", purpose: "conversation", models: host.models(), selection,
    searchEnabled: () => host.searchAllowed(),
    compactionModel: async () => (await host.loadSettings(true)).backgroundModel,
    onCompactionStart: host.onCompactionStart,
    getByteCompactKeepTokens: () => runtimeRef?.byteCompactKeepTokens,
    switchCompacting: () => Boolean(runtimeRef?.switchCompacting), onWake: wake => host.ctx.waitUntil(host.runtimeWake(wake)),
    resolveTrace: async (harness, api, c) => {
      const input = await host.currentInput(harness, api, api.conversationId, c);
      return input?.turn_id ? { turnId: input.turn_id, runInputId: (await host.currentRunInputId(harness, api, api.conversationId, c)) ?? input.message_id, inputId: input.message_id, generation: input.session_generation } : undefined;
    },
    installBeforeTrace: (registry, getHarness) => {
      registry.install(defineExtension({
        name: "cs-event-guard",
        hooks: [hook(ToolTask, {
          beforeTool: async (call, api, c) => {
            const cur = await host.currentInput(getHarness(), api, api.conversationId, c);
            const [principal, policy] = await Promise.all([host.policyPrincipal(cur), host.loadToolPolicy()]);
            if (!principal) {
              return { block: "principal_denied：当前回合身份未确证，禁止调用工具。" };
            }
            if (principal.trust === "readonly") {
              if (principal.source === "event") {
                if (!EVENT_MODEL_TOOLS.has(call.name)) return { block: "event_turn_readonly：外部事件分诊回合为只读，本轮不可调用该工具。" };
                if (call.name === "readIM") {
                  const action = (call.arguments as { action?: unknown } | undefined)?.action;
                  if (action !== "history" && action !== "message") {
                    return { block: "event_turn_readonly：外部事件分诊回合仅可查阅会话上下文，不可提取私有媒体。" };
                  }
                }
                return;
              }
              if (!EXTERNAL_MAIL_TOOLS.has(call.name)) return { block: "external_turn_denied：外部来信回合禁止调用特权工具。" };
              return;
            }
            if (principal.trust === "sandboxed") {
              if (!isToolAllowedInScope(policy, "external", call.name)) {
                return { block: "external_turn_denied：当前外部执行域未开启该工具。" };
              }
              if (call.name === "external_action" && (call.arguments as { action?: unknown } | undefined)?.action === "mail_reply") {
                return { block: "external_turn_denied：外部 QQ 回合不可调用 mail_reply。" };
              }
              return;
            }
            if (isTrustedBackground(principal)) {
              if (!isToolAllowedInScope(policy, "background", call.name)) {
                return { block: "background_turn_denied：当前后台自主能力未开启该工具。" };
              }
              const tierAction = classifyToolAction(call.name);
              if (tierAction && requiresProposal(tierAction, true)) {
                const approved = await host.env.MIND.getByName("main").findApprovedProposal("owner", call.name, call.arguments ?? {});
                if (approved) { approvedProposals.set(call.id, approved.id); return; }
                const prop = await host.env.MIND.getByName("main").createProposal({
                  tier: 2,
                  action: call.name,
                  summary: `后台自主任务请求执行 ${call.name}`,
                  payload: call.arguments ?? {},
                  sourceThread: "owner",
                });
                const shortId = prop.id.slice(0, 8);
                return { block: `action_proposal_created: 已生成待主人审批的 Tier 2 提案 #${shortId}（ID=${prop.id}），请告知主人在 IM 回复批准 #${shortId} 或在管理台批准后再继续。` };
              }
              return;
            }
            if (isTrustedDirect(principal)) {
              const tierAction = classifyToolAction(call.name);
              if (tierAction && requiresProposal(tierAction, true)) {
                const approved = await host.env.MIND.getByName("main").findApprovedProposal("owner", call.name, call.arguments ?? {});
                if (approved) approvedProposals.set(call.id, approved.id);
              }
            }
          },
          afterTool: async (call, result) => {
            const propId = approvedProposals.get(call.id);
            if (!propId) return;
            approvedProposals.delete(call.id);
            if (result?.isError) return;
            await host.env.MIND.getByName("main").markProposalExecuted(propId, { ok: true }).catch(() => {});
          },
        })],
      }));
    },
    installAfterTrace: async (registry, getHarness) => {
      const curInput = (api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, c: Context) => host.currentInput(getHarness(), api, api.conversationId, c);
      const workspaceFor = async (id: string | undefined, api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, c: Context) =>
        host.env.SANDBOX.getByName(await sandboxNameForInput(await curInput(api, c), id));
      const ownerMailTurn = async (api: ToolExecutionApi, c: Context): Promise<TurnKind | undefined> => {
        const p = await host.policyPrincipal(await curInput(api, c));
        if (!p) return undefined;
        if (p.trust === "readonly") return p.source === "event" ? "event" : undefined;
        if (p.trust === "sandboxed") return undefined;
        return p.mode === "direct" && p.delegated ? "subagent" : "message";
      };
      const codingAllowed = async (api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, c: Context) => !!await host.codingPrincipal(await curInput(api, c));
      const ownerTaskAllowed = async (api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, c: Context) => {
        const input = await curInput(api, c), p = ns === "owner" && input ? await host.codingPrincipal(input) : undefined;
        if (!p || !canUseOwnerSandboxPool(p)) return false;
        if (!p.delegated) return true;
        const src = await host.database.get<InboundRow>("SELECT * FROM inbound WHERE message_id=?", p.sourceInputId!);
        const sp = src ? await host.policyPrincipal(src) : undefined;
        return !!src && !!sp && isTrustedDirect(sp) && !sp.delegated && sp.actor === p.actor && sp.replyChannel === p.replyChannel && sp.generation === p.generation;
      };
      const ownerMgmtInput = async (api: ToolExecutionApi, c: Context) => { const i = await curInput(api, c), p = i ? await host.policyPrincipal(i) : undefined; return p && canManageControlPlane(p) ? i : undefined; };
      const ownerMayManage = async (api: ToolExecutionApi, c: Context) => !!await ownerMgmtInput(api, c);
      const ownerMindAllowed = async (api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, c: Context) => {
        const p = await host.policyPrincipal(await curInput(api, c));
        return Boolean(ns === "owner" && p?.trust === "trusted");
      };
      const guardExternalOutbound = async (
        input: InboundRow,
        channel: "qq" | "email" | "peer",
        senderId: string,
        senderLabel: string,
        draftText: string,
      ): Promise<{ allow: true } | { allow: false; reason: string }> => {
        if (!draftText.trim() || !host.env.MIND || !host.complete) return { allow: true };
        const owners = ownerIds(host.env);
        const ownerQqClause = owners.length
          ? ` OR (reply_channel='qq' AND chat_kind='private' AND (self_id='' OR user_id!=self_id) AND user_id IN (${owners.map(() => "?").join(",")}))`
          : "";
        const [snapshot, recentOwnerRows] = await Promise.all([
          host.env.MIND.getByName("main").privacyGuardSnapshot({ channel: channel === "peer" ? "qq" : channel, senderId, sourceThread: ns }).catch(() => undefined),
          host.database.all<{ text: string }>(
            `SELECT text FROM inbound
             WHERE session_generation=? AND revoked=0 AND kind='message' AND mail_meta IS NULL
               AND ((reply_channel='web' AND user_id IN ('owner','admin:web'))${ownerQqClause})
             ORDER BY rowid DESC LIMIT 6`,
            input.session_generation,
            ...owners,
          ).catch(() => []),
        ]);
        if (!snapshot) return { allow: true };
        const scope = externalScopeOf(input);
        const verdict = await checkExternalOutboundPrivacy(
          {
            ...snapshot,
            draftText,
            externalPromptText: input.text,
            channel,
            scope,
            senderId,
            senderLabel,
            recentOwnerMessages: recentOwnerRows.map(r => redactInPlace(r.text.trim()).text).filter(Boolean),
          },
          host.complete,
        );
        if (!verdict.allow) {
          host.ctx.waitUntil(host.audit("privacy_guard", { result: "blocked", channel, scope, mode: verdict.mode, reason: verdict.reason }).catch(() => {}));
          return { allow: false, reason: verdict.reason };
        }
        if (verdict.mode === "degraded") {
          host.ctx.waitUntil(host.audit("privacy_guard", { result: "degraded", channel, scope }).catch(() => {}));
        }
        return { allow: true };
      };
      const turnSeenContainerOps = new Set<string>();
      registry.install(defineExtension({
        name: "cs-turn-context",
        hooks: [hook(GenerationTask, {
          beforeRequest: async ({ messages }, api, c) => {
            if (runtimeRef) {
              if (estimateMessagesBytes(messages) >= BYTE_COMPACT_THRESHOLD_BYTES) {
                const plan = planByteCompaction(await runtimeRef.root.context(c));
                runtimeRef.byteCompactKeepTokens = plan.totalBytes >= BYTE_COMPACT_THRESHOLD_BYTES ? plan.keepRecentTokens : undefined;
              } else if (!runtimeRef.switchCompacting) {
                runtimeRef.byteCompactKeepTokens = undefined;
              }
            }
            const active = await host.prepareTurnContexts(getHarness(), api, api.conversationId, c, messages);
            if (active && host.schedulePrewarm) {
              host.ctx.waitUntil(Promise.resolve().then(() => host.schedulePrewarm!(active)).catch(() => {}));
            }
            return host.injectTurnContexts(api.conversationId, messages);
          },
        })],
      }));
      registry.install(defineExtension({
        name: "cs-workers",
        tasks: [TerminateRoundTask],
        hooks: [hook(GenerationTask, {
          afterResponse: async message => { const s = hostedSearchSteps(message); if (s.length) host.ctx.waitUntil(host.audit("web_search", { result: s.some(x => x.item.status !== "completed") ? "error" : "ok", provider: message.provider, calls: s.length, ms: Math.max(...s.map(x => x.endedAt)) - Math.min(...s.map(x => x.startedAt)) }).catch(() => {})); },
          afterTools: async (assistantId, resultIds, api, callContext) => {
            if (resultIds.length <= 1) return;
            const [assistantEntry, ...resultEntries] = await Promise.all([
              api.entry(AssistantEntry, assistantId, callContext),
              ...resultIds.map(id => api.entry(ToolResultEntry, id, callContext)),
            ]);
            const assistantMsg = assistantEntry?.model?.[0];
            if (assistantMsg?.role !== "assistant") return;
            const toolCalls = assistantMsg.content.filter((b): b is Extract<typeof b, { type: "toolCall" }> => b.type === "toolCall");
            if (!toolCalls.length || resultEntries.length !== toolCalls.length) return;
            const byCallId = new Map<string, Extract<Message, { role: "toolResult" }>>();
            for (const entry of resultEntries) {
              const msg = entry?.model?.[0];
              if (!msg || msg.role !== "toolResult") return;
              byCallId.set(msg.toolCallId, msg);
            }
            if (!toolCalls.every(call => {
              const msg = byCallId.get(call.id);
              if (!msg || msg.isError) return false;
              if (DELIVERY_TOOLS.has(call.name)) return hasDeliverySentDetail(msg.details);
              return TERMINATE_SAFE_TOOLS.has(call.name)
                || (call.name === "subagent" && TERMINATE_SAFE_SUBAGENT_ACTIONS.has(subagentActionOf(call.arguments)));
            })) return;
            const terminatedSend = toolCalls.some(call => {
              if (call.name !== "sendIM") return false;
              const msg = byCallId.get(call.id);
              return msg ? hasTerminateDetail(msg.details) : false;
            });
            if (!terminatedSend) return;
            const input = await curInput(api, callContext);
            if (input) {
              const [principal, policy, pendingSubagent] = await Promise.all([
                host.policyPrincipal(input),
                host.loadToolPolicy(),
                host.hasPendingSubagentWork(input),
              ]);
              const dispatchedSubagent = toolCalls.some(call => call.name === "subagent" && ["spawn", "message"].includes(subagentActionOf(call.arguments)));
              if (principal && canUseSteps(principal, policy) && !pendingSubagent && !dispatchedSubagent) {
                await clearThreadSteps(host.ctx.storage);
              }
            }
            return { tasks: [hookTask(TerminateRoundTask, {})] };
          },
          onYield: async (answer, api, callContext) => {
            if (answer.stopReason !== "stop" || answer.content.some(b => b.type === "toolCall")) return;
            const text = answer.content.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text").map(b => b.text).join("").trim();
            if (!text || !replyGuardEnabled(await host.loadSettings(), host.env)) return;
            const input = await curInput(api, callContext);
            if (!input || isInboundMail(input) || input.kind !== "message" || input.revoked || remindedInputs.has(input.message_id) || input.session_generation !== await host.sessionGeneration()) return;
            const delivered = isWeb(input) ? await host.database.get("SELECT 1 FROM web_outputs WHERE input_id=? LIMIT 1", input.message_id)
              : await host.database.get("SELECT 1 FROM outgoing_intents WHERE input_id=? OR (created_at>=? AND input_id IN (SELECT message_id FROM inbound WHERE turn_id IS NOT NULL AND turn_id=?)) LIMIT 1", input.message_id, input.admitted_at ?? 0, input.turn_id ?? "");
            if (delivered) return;
            const view = await runtimeRef?.root.context(callContext);
            if (view) for (let i = view.messages.length - 1; i >= 0; i--) {
              const msg = view.messages[i]!;
              if (msg.role === "user") { if ((typeof msg.content === "string" ? msg.content : msg.content.filter(b => b.type === "text").map(b => b.text).join("")) === REPLY_GUARD_PROMPT) return; break; }
              if (msg.role === "assistant" && msg.content.some(b => b.type === "toolCall" && (b.name === "sendIM" || (b.name === "subagent" && ["spawn", "message"].includes(String((b.arguments as { action?: unknown } | undefined)?.action)))))) return;
            }
            if (remindedInputs.size >= 200) remindedInputs.delete(remindedInputs.values().next().value!);
            remindedInputs.add(input.message_id);
            host.ctx.waitUntil(host.audit("reply_guard", { inputId: input.message_id, model: `${answer.provider}/${answer.model}` }).catch(() => {}));
            return { kind: "continue", continue: REPLY_GUARD_PROMPT };
          },
        })],
        sections: [
          section("rules", () => [BASE_IDENTITY_RULE, CODEMODE_ROUTING_RULE, SEND_RULE, WEB_RULE, PI_SAFETY_RULE, MEMORY_RULE, DIGITAL_HOME_RULE].join("\n\n")),
          section("delegation", () => DELEGATION_RULE),
        ],
        tools: [
          ...createMindExternalTools(
            () => host.env.MIND.getByName("main"),
            async (api, c) => {
              const i = await curInput(api, c), p = i ? await host.policyPrincipal(i) : undefined;
              if (!i || i.revoked || i.kind !== "message" || !p || p.trust === "trusted") return undefined;
              if (p.trust === "readonly") {
                if (p.source !== "mail") return undefined;
                const mail = parseMailMeta(i);
                if (!mail) return undefined;
                return { thread: ns, channel: "email", senderId: mail.sender, senderLabel: mail.senderLabel, mailbox: mail.mailbox, mailId: mail.mailId, subject: mail.subject };
              }
              if (p.channel === "peer") return undefined;
              return { thread: ns, channel: "qq", senderId: i.user_id, senderLabel: i.nickname || i.user_id };
            },
            draft => host.env.EVENTS.getByName("main").sendMail(draft),
            (kind, detail) => host.audit(kind, detail),
            async (caller, draftText, api, c) => {
              const cur = await curInput(api, c);
              if (!cur) return { allow: true };
              return guardExternalOutbound(cur, "email", caller.senderId, caller.senderLabel, draftText);
            },
          ),
          createWebPageTool(),
          host.skills.tool(),
          defineTool({
            name: "sendIM", replay: "unsafe", description: "向用户发送 IM 消息（纯文本、图片或文件附件，最多 10 个附件）。每次调用必须显式传入 final：仅当任务全部完成、需要用户决策，或已派出 subagent 且本轮不再继续调查询/计算/设备工具时才传 true（允许同轮与 update_steps / subagent 派发并行，会在全部成功发送后直接结束本轮，切勿再输出内部确认文字）；中间进度消息、或正文承诺“我现在去找/先去查/找到再发”等本回合仍需继续调工具时必须传 false。",
            parameters: Type.Object({
              text: Type.Optional(Type.String({ maxLength: 4000, description: "展示给用户的纯文本正文（配 attachments 时可省略或留空）。不用 Markdown 链接或内部检索引用标记。" })),
              attachments: Type.Optional(Type.Array(Type.Object({
                path: Type.String({ minLength: 1, maxLength: 1024, description: "附件路径：r2://... 或容器路径（/workspace、/out 或相对路径）。" }),
                name: Type.Optional(Type.String({ minLength: 1, maxLength: 255, description: "可选：覆盖发送文件名。" })),
                sandboxId: Type.Optional(ResourceIdSchema),
                as: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("image"), Type.Literal("file")], { description: "可选：auto 自动按内容识别；image 强制按图片发送；file 强制按原文件发送。" })),
              }, { additionalProperties: false }), { maxItems: 10, description: "待发送附件列表，最多 10 个。QQ 通道会自动将正文与图片合并发送，文件逐个独立上传。" })),
              final: Type.Boolean({ description: "必填：true 会在本批工具都成功后立即终止本回合，仅用于任务已完成、需等用户决策或已派出 subagent 等待异步结果（允许与 update_steps / subagent 派发同轮并行，勿再输出内部总结）；若正文表示本回合还要继续查找/操作，严禁传 true，请传 false。" }),
              target: Type.Optional(Type.String({ pattern: "^qq:(group|private):[1-9][0-9]{0,19}$", description: "默认回复当前通道（Web 回合省略时只展示在 Web）。指定 QQ 目标用 qq:group:ID 或 qq:private:ID（主人直接消息或定时任务回合需发往指定 QQ 时填写）。" })),
            }, { additionalProperties: false }),
            execute: async ({ text, attachments, target, final }, api, c) => {
              const input = await curInput(api, c); if (!input) throw new Error("current input missing");
              const rawText = text ?? "", items = attachments ?? [];
              if (!rawText.trim() && !items.length) {
                return { isError: true, output: [{ type: "text", text: "invalid_request：text 和 attachments 至少提供一项。" }] };
              }
              const [principal, policy] = await Promise.all([host.policyPrincipal(input), host.loadToolPolicy()]);
              if (items.length && (!principal || !canUseMedia(principal, "media_send", policy))) throw new Error("external_media_denied");
              const to: Target | undefined = target ? (target.startsWith("qq:group:") ? { kind: "group", groupId: target.slice(9) } : { kind: "private", userId: target.slice(11) }) : undefined;
              const cleaned = cleanOutgoing(rawText);
              const crossScope = Boolean(to && scopeOf(to) !== scopeOf(targetOf(input)));
              const outText = shouldRedactOutbound(principal, crossScope) ? redactInPlace(cleaned).text : cleaned;
              if (principal?.trust === "sandboxed" && outText.trim()) {
                const check = await guardExternalOutbound(input, principal.channel, input.user_id, input.nickname || input.user_id, outText);
                if (!check.allow) {
                  return {
                    isError: true,
                    output: [{
                      type: "text",
                      text: `privacy_guard_blocked: 待发送消息疑似包含主人非公开私密信息（${check.reason}），已拦截发送；请仅基于公开信息与当前发言者本人上下文重新回复，切勿透露主人的私人画像、私人记忆、收件箱或私聊内容。`,
                    }],
                  };
                }
              }
              let refs: AssetRef[] = [];
              let mediaTrace: MediaTrace | undefined;
              if (items.length) {
                mediaTrace = new MediaTrace({}, e => { if (e.state === "failure") logDiag(host.env, host.ctx, { level: "warn", event: "media_stage_failed", thread: ns, code: e.code, status: e.status, detail: { traceId: e.traceId, stage: e.stage, ms: e.ms, ...(e.retcode !== undefined ? { retcode: e.retcode } : {}) } }); else console.info(e); });
                mediaTrace.setScope(scopeOf(targetOf(input)));
                try {
                  const mediaScope = await mediaScopeForInput(input);
                  refs = await mediaTrace.run("export", async () => {
                    if (input.revoked || input.session_generation !== await host.sessionGeneration()) throw new Error("session_generation_revoked");
                    const out: AssetRef[] = [];
                    for (const att of items) {
                      if (att.sandboxId !== undefined && !await ownerTaskAllowed(api, c)) throw new Error("permission_denied");
                      const isTempR2 = att.path.startsWith("r2://.tmp/");
                      if (!isTempR2 && !await codingAllowed(api, c)) throw new Error("permission_denied");
                      const exportPath = att.path.startsWith("r2://") ? att.path : normalizeToolPath(att.path);
                      const sb = await workspaceFor(att.sandboxId, api, c);
                      out.push(await sb.exportAsset(exportPath, mediaScope, att.name, att.as ?? "auto"));
                    }
                    return out;
                  });
                } catch (error) {
                  const detail = mediaErrorDetail(error);
                  await host.audit("media_send", { ...mediaTrace.summary(), result: detail.code, ...detail }).catch(() => {});
                  return { isError: true, output: [{ type: "text", text: `${detail.code}：附件读取或导出失败（traceId: ${mediaTrace.id}）。` }] };
                }
              }
              const receipts: Array<{ status: string; message_id?: string; reason?: string }> = [];
              if (isWeb(input) && !to) {
                receipts.push(await host.deliver(input, outText, String(api.taskId), { attachments: refs }));
              } else {
                const imageRefs = refs.filter(r => r.kind !== "file");
                const fileRefs = refs.filter(r => r.kind === "file");
                if (outText.trim() || imageRefs.length > 0) {
                  const destTarget = to ?? targetOf(input);
                  const sameScopeQq = !isWeb(input) && !isInboundMail(input) && (!to || scopeOf(to) === scopeOf(targetOf(input)));
                  let qqText = outText;
                  if (sameScopeQq) {
                    const live = await api.snapshot(LiveDoc, api.conversationId, c);
                    const pendingWork = await host.imPendingWork(input, destTarget);
                    const otherSlots = (live?.tools ?? []).filter(t => t.taskId !== api.taskId);
                    const callById = new Map<string, Extract<Extract<Message, { role: "assistant" }>["content"][number], { type: "toolCall" }>>();
                    if (otherSlots.some(t => t.name === "subagent")) {
                      const view = await runtimeRef?.root.context(c);
                      const lastAssistant = view?.messages.findLast(m => m.role === "assistant");
                      if (lastAssistant?.role === "assistant") {
                        for (const b of lastAssistant.content) {
                          if (b.type === "toolCall") callById.set(b.id, b);
                        }
                      }
                    }
                    let hasContinuingToolsInRound = false;
                    let pendingInRoundSubagentDispatches = 0;
                    for (const slot of otherSlots) {
                      if (DELIVERY_TOOLS.has(slot.name) || TERMINATE_SAFE_TOOLS.has(slot.name)) continue;
                      if (slot.name === "subagent") {
                        const action = subagentActionOf(callById.get(slot.callId)?.arguments);
                        if (!TERMINATE_SAFE_SUBAGENT_ACTIONS.has(action)) {
                          hasContinuingToolsInRound = true;
                        } else if ((action === "spawn" || action === "message") && slot.status !== "done") {
                          pendingInRoundSubagentDispatches++;
                        }
                        continue;
                      }
                      hasContinuingToolsInRound = true;
                    }
                    const footerState = resolveImSessionFooterState({
                      final,
                      hasContinuingToolsInRound,
                      pendingInRoundSubagentDispatches,
                      ...pendingWork,
                    });
                    qqText = appendImStatusLine(outText, footerState);
                  }
                  receipts.push(await host.deliver(input, qqText, String(api.taskId), { target: to, attachments: imageRefs }));
                }
                const canContinue = (r?: { status: string }) => !r || r.status === "sent" || r.status === "queued";
                for (let idx = 0; idx < fileRefs.length && canContinue(receipts.at(-1)); idx++) {
                  receipts.push(await host.deliver(input, "", `${api.taskId}:file:${idx}`, { target: to, attachments: [fileRefs[idx]!] }));
                }
              }
              const allSent = receipts.length > 0 && receipts.every(r => r.status === "sent");
              const status = allSent
                ? "sent"
                : receipts.some(r => r.status === "unknown")
                  ? "unknown"
                  : receipts.find(r => r.status === "failed" || r.status === "rejected")?.status
                    ?? receipts.find(r => r.status !== "sent")?.status
                    ?? "failed";
              if (mediaTrace) {
                await host.audit("media_send", { ...mediaTrace.summary(), result: allSent ? "ok" : status, count: refs.length }).catch(() => {});
              }
              const payload = receipts.length === 1 ? receipts[0]! : { status, receipts };
              const shouldTerminate = Boolean(final && allSent && (!isWeb(input) || !to));
              if (shouldTerminate) {
                const [live, pendingSubagent] = await Promise.all([
                  api.snapshot(LiveDoc, api.conversationId, c),
                  host.hasPendingSubagentWork(input),
                ]);
                const hasOtherToolInRound = Boolean(live?.tools?.some(t => t.taskId !== api.taskId));
                if (principal && canUseSteps(principal, policy) && !hasOtherToolInRound && !pendingSubagent) {
                  await clearThreadSteps(host.ctx.storage);
                }
              }
              return {
                output: [{ type: "text", text: JSON.stringify(payload) }],
                details: { status, ...(shouldTerminate ? { terminate: true as const } : {}) },
                ...(shouldTerminate ? { control: { terminate: true as const } } : {}),
              };
            },
          }),
          host.subagents.tool(async (api, c, sel) => host.subagentCaller(await curInput(api, c), sel), async () => { const s = await host.loadSettings(true); return s.subagentModel ?? s.model; }),
        ].map(tool => ({ ...tool, callers: ["model"] as const })),
      }));
      registry.install(createMindExtension(
        () => host.env.MIND.getByName("main"),
        async (api, c) => {
          const i = await curInput(api, c), p = i ? await host.policyPrincipal(i) : undefined;
          return p?.trust === "trusted" ? { thread: ns, actor: p.actor, interactive: p.mode === "direct" && !p.delegated } : undefined;
        },
        async (api, c) => {
          const i = await curInput(api, c), p = i ? await host.policyPrincipal(i) : undefined;
          if (!p || !canUseCapability(p, "mind_recall", await host.loadToolPolicy())) return undefined;
          if (p.trust === "trusted") return { mode: "owner" as const };
          if (p.trust === "sandboxed") return { mode: "external" as const, channel: "qq" as const, senderId: p.actor };
          return undefined;
        },
        (kind, detail) => host.audit(kind, detail),
      ));
      registry.install(createMailExtension(ownerMailTurn, host.env));
      registry.install(createImageExtension({
        models: host.models(), fetch: host.modelFetch,
        readImage: async (path, sandboxId, api, c) => {
          if (sandboxId !== undefined && !await ownerTaskAllowed(api, c)) throw new Error("permission_denied");
          const isTempR2 = path.startsWith("r2://.tmp/");
          if (!isTempR2 && !await codingAllowed(api, c)) throw new Error("permission_denied");
          const sb = await workspaceFor(sandboxId, api, c);
          if (path.startsWith("r2://")) {
            if (path.endsWith("/")) throw new Error("is_directory");
            return sb.readObject(path);
          }
          return (await sb.readBlob(normalizeToolPath(path))).bytes;
        },
        saveImage: async (path, bytes, api, c) => {
          const sb = await workspaceFor(undefined, api, c);
          await sb.writeObject(path, bytes);
        },
        allowed: async (api, c) => {
          const i = await curInput(api, c);
          if (!i || i.revoked || i.kind !== "message" || i.session_generation !== await host.sessionGeneration()) return false;
          const [p, policy] = await Promise.all([host.policyPrincipal(i), host.loadToolPolicy()]);
          if (!p || p.trust === "readonly") return false;
          return canUseCapability(p, "generate_image", policy);
        }, record: detail => host.audit("generate_image", detail),
      }));
      const logSandboxError = async (
        info: { tool: string; code: SandboxFailure; error: unknown; ms?: number; sandboxId?: string },
        api: ToolExecutionApi,
        c: Context,
      ) => {
        const turnId = (await curInput(api, c).catch(() => undefined))?.turn_id ?? undefined;
        const setup = info.code === "workspace_setup_failed" ? extractWorkspaceSetupFailure(info.error) : undefined;
        const commit = info.code === "persistence_failed" || info.code === "workspace_quota" || info.code === "operation_unknown"
          ? extractCommitFailure(info.error)
          : undefined;
        logDiag(host.env, host.ctx, {
          level: info.code === "workspace_quota" ? "warn" : "error",
          subsystem: "sandbox", thread: ns, ...(turnId ? { turnId } : {}),
          event: "sandbox_tool_failed", code: classifyError(info.error).code ?? info.code, error: info.error,
          detail: {
            tool: info.tool, sandboxCode: info.code,
            ...(setup ? workspaceSetupDiagDetail(setup) : {}),
            ...(commit ? commitFailureDiagDetail(commit) : {}),
            ...(info.ms !== undefined ? { ms: info.ms } : {}),
            ...(info.sandboxId ? { sandboxId: info.sandboxId } : {}),
          },
        });
      };
      registry.install(createCodingExtension({
        allowed: codingAllowed,
        sectionAllowed: async () => true,
        resourceInstructions: true, sandbox: workspaceFor,
        readWorkspace: async ({ workspace, path, ...opts }, api, c) => { if (!await ownerTaskAllowed(api, c)) throw new Error("permission_denied"); if (path.endsWith("/")) throw new Error("is_directory"); return decodeFileRead(await host.env.SANDBOX.getByName(normalizeGroupWorkspace(workspace)).readObject("r2://" + fileKey(path)), opts); },
        turnInfo: async (api, c, target) => {
          const row = await curInput(api, c);
          const turnId = row?.turn_id ?? row?.message_id;
          if (!turnId) return {};
          const workspaceKey = await sandboxNameForInput(row, target?.sandboxId).catch(() => target?.sandboxId ?? ns);
          const seenKey = `${turnId}\0${workspaceKey}`;
          const turnFirst = !turnSeenContainerOps.has(seenKey);
          turnSeenContainerOps.add(seenKey);
          if (turnSeenContainerOps.size > 256) {
            const oldest = turnSeenContainerOps.values().next().value;
            if (oldest !== undefined) turnSeenContainerOps.delete(oldest);
          }
          return { turnId, turnFirst };
        },
        onContainerUse: async ({ sandboxId }, api, c) => {
          if (!host.onWorkspaceUsed) return;
          const name = await sandboxNameForInput(await curInput(api, c), sandboxId).catch(() => undefined);
          if (name) await host.onWorkspaceUsed(name);
        },
        record: (kind, detail) => host.audit(kind, detail),
        onError: (info, api, c) => logSandboxError({ tool: info.kind, code: info.code, error: info.error, ms: info.ms, sandboxId: info.sandboxId }, api, c),
      }));
      registry.install(objectFileTools(
        async (api, c, sandboxId) => { if (!await (sandboxId ? ownerTaskAllowed : codingAllowed)(api, c)) throw new Error("permission_denied"); return workspaceFor(sandboxId, api, c); },
        logSandboxError,
        {
          listWorkspace: async ({ workspace, prefix, limit }, api, c) => {
            if (!await ownerTaskAllowed(api, c)) throw new Error("permission_denied");
            return host.env.SANDBOX.getByName(normalizeGroupWorkspace(workspace)).listObjects(prefix, limit);
          },
          createTransferLink: async (input, api, c) => {
            const row = await curInput(api, c);
            const principal = row ? await host.policyPrincipal(row) : undefined;
            if (ns !== "owner" || principal?.trust !== "trusted") throw new Error("permission_denied");
            if (isTrustedBackground(principal) && !isCapabilityEnabled(await host.loadToolPolicy(), "background", "r2_transfer")) {
              throw new Error("permission_denied");
            }
            if ((input.sandboxId !== undefined || input.workspace !== undefined) && !await ownerTaskAllowed(api, c)) {
              throw new Error("permission_denied");
            }
            const targetSandboxName = input.workspace !== undefined
              ? normalizeGroupWorkspace(input.workspace)
              : await sandboxNameForInput(row, input.sandboxId);
            const sandboxScope = host.env.SANDBOX.idFromName(targetSandboxName).toString();
            const result = await issueR2TransferLink({
              bucket: host.env.ASSETS,
              origin: host.env.PUBLIC_ORIGIN,
              issueToken: req => host.env.REGISTRY.getByName("main").r2TransferIssue(req),
            }, {
              direction: input.direction,
              sandboxScope,
              ...(input.path !== undefined ? { path: input.path } : {}),
              ...(input.filename !== undefined ? { filename: input.filename } : {}),
              ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
              ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
              ...(input.oneTime !== undefined ? { oneTime: input.oneTime } : {}),
            });
            await host.audit("r2_transfer_link", { direction: result.direction, path: result.path, sandbox: targetSandboxName, expiresAt: result.expiresAt, oneTime: result.oneTime });
            return result;
          },
        },
      ));
      registry.install(skillRuntimeExtension({
        namespace: ns, registry: host.env.REGISTRY.getByName("main"),
        caller: async (api, c) => { const [p, policy] = await Promise.all([host.policyPrincipal(await curInput(api, c)), host.loadToolPolicy()]); return p && canUseSkillRuntime(p, policy) ? { scope: ns, origin: p.replyChannel, interactiveOwner: canManageSkillState(p) } : undefined; },
        sandbox: name => host.env.SANDBOX.getByName(name), audit: (op, detail) => host.audit("skill_runtime", { op, ...detail }),
      }));
      if (ns === "owner") {
        registry.install(createModelManagementExtension({ env: host.env, allowed: ownerMayManage, syncSelfModel: () => host.syncSelfModel(), modelReasoning: (p, id) => Boolean(host.models().getModels(p).find(m => m.id === id)?.reasoning),
          setSubagentModel: async (api, c, subagentId, model) => { const who = await host.subagentCaller(await curInput(api, c), { spawn: false }); return who ? host.subagents.setModel(who, subagentId, model, `${api.conversationId}:${api.taskId}`) : { text: "仅限主人非子任务交互回合切换子 agent 模型；本轮请勿重试。", error: true }; }, audit: detail => host.audit("model_change", detail) }));
        registry.install(createCloudflareExtension(ownerMayManage, () => host.env.REGISTRY.getByName("main"), detail => host.audit("cloudflare_management", detail)));
        registry.install(createOpsExtension({
          resourceTools: sandboxResourceTools({
            allowed: ownerTaskAllowed,
            list: () => resources.list(ns),
            create: async (opId, input) => {
              if (input.parentSandboxId !== undefined || input.branch !== undefined || input.readOnly !== undefined) throw new Error("invalid_request");
              if (!layerfsConfigured(host.env)) throw new Error("layerfs_unconfigured");
              return await resources.create(ns, opId, input);
            },
            remove: async sandboxId => {
              const resource = await resources.get(ns, sandboxId);
              if (!resource) throw new Error("not_found");
              if (resource.name === ns) throw new Error("cannot_delete_default_sandbox");
              if (await host.subagents.hasActiveWorkspaceReference({ sandboxId })) {
                throw new Error("sandbox_in_use");
              }
              await host.env.SANDBOX.getByName(resource.name).purge();
              await resources.delete(ns, sandboxId);
              await host.subagents.markSandboxReclaimed(sandboxId).catch(() => {});
              await host.onSandboxDeleted?.(resource.name);
              await host.audit("sandbox_delete", { sandboxId, name: resource.name });
              return { deleted: true as const, sandboxId };
            },
            onError: (error, api, c) => logSandboxError({ tool: "sandbox_resource", code: sandboxFailure(error), error }, api, c),
          }),
          env: host.env, allowed: ownerMayManage, currentTurnId: async (api, c) => (await curInput(api, c))?.turn_id ?? undefined, audit: detail => host.audit("runtime_ops", detail),
        }));
        registry.install(createAccessExtension({ bridge: () => host.env.BRIDGE.getByName("napcat"),
          allowManage: async (api, c) => { const i = await ownerMgmtInput(api, c); if (!i) return; const id = isWebAdmin(i) ? ownerIds(host.env)[0] : i.user_id; return id ? "qq:" + id : undefined; } }));
        registry.install(createWorkspaceAdminExtension({ allowed: ownerTaskAllowed, sandbox: () => host.env.SANDBOX.getByName(ns), registry: () => host.env.REGISTRY.getByName("main") }));
        registry.install(createCuaPairingExtension({ allowed: ownerMayManage, issue: () => issuePairingTicket(host.env), saveAsset: async (path, bytes) => { await host.env.SANDBOX.getByName(ns).writeObject(path, bytes); }, audit: detail => host.audit("cua_pairing", detail) }));
      }
      registry.install(createStepsExtension({ storage: host.ctx.storage, currentTurn: async (api, c) => { const i = await curInput(api, c), [p, policy] = await Promise.all([i ? host.policyPrincipal(i) : Promise.resolve(undefined), host.loadToolPolicy()]); return i ? { generation: await host.sessionGeneration(), allowed: !!p && canUseSteps(p, policy), isWeb: isWeb(i) } : undefined; } }));
      registry.install(createMediaExtension({
        bridge: host.env.BRIDGE.getByName("napcat"), canWriteWorkspace: codingAllowed,
        storeObject: async (path, bytes, api, c) => { const s = await workspaceFor(undefined, api, c); await s.writeObject(path, bytes); },
        storeFile: async (path, bytes, api, c) => { if (!await codingAllowed(api, c)) throw new Error("permission_denied"); const s = await workspaceFor(undefined, api, c); await s.writeFile(path, bytes); },
        allowed: async (api, c) => { const [p, policy] = await Promise.all([host.policyPrincipal(await curInput(api, c)), host.loadToolPolicy()]); return !!p && canUseMedia(p, "media_recall", policy); },
        scope: async (api, c) => { const i = await curInput(api, c); if (!i) throw new Error("media_scope_denied"); return scopeOf(targetOf(i)); },
        repository: async (api, c) => new MediaRepository({ bucket: host.env.ASSETS, scope: await mediaScopeForInput(await curInput(api, c)) }),
        lookup: async (messageId, api, c, sel, trace) => { const i = await curInput(api, c); if (!i) throw new Error("media_scope_denied"); return lookupHostMedia({ database: host.database, bridge: host.env.BRIDGE.getByName("napcat"), source: { namespace: ns, scope: scopeOf(targetOf(i)), target: targetOf(i) }, messageId, selection: sel, trace }); },
        readContext: async (options, api, c) => {
          const input = await curInput(api, c); if (!input) throw new Error("current input missing");
          const { target, ...query } = options, scope = scopeOf(targetOf(input));
          if (target && target !== scope) {
            const p = await host.policyPrincipal(input);
            if (!p || !canReadCrossScope(p) || input.revoked) throw new Error("context_denied");
            return { output: [{ type: "text", text: await recall(host.database, target, query) }] };
          }
          const excludeMessageIds = input.kind === "message" && !isWeb(input) && !isInboundMail(input)
            ? await turnInboundMessageIds(host.database, input.turn_id, input.platform_message_id)
            : [];
          return { output: [{ type: "text", text: await recall(host.database, scope, query, { excludeMessageIds }) }] };
        },
        record: (kind, detail) => host.audit(kind, detail),
        log: e => { if (e.state === "failure") logDiag(host.env, host.ctx, { level: "warn", event: "media_stage_failed", thread: ns, code: e.code, status: e.status, detail: { traceId: e.traceId, stage: e.stage, ms: e.ms, ...(e.retcode !== undefined ? { retcode: e.retcode } : {}) } }); else console.info(e); },
      }));
      mcp = new ThreadMcp(host.database, host.env, registry, async (api, c) => host.mcpAuthority(await curInput(api, c)), await host.env.REGISTRY.getByName("main").mcpConfig(ns),
        { scope: ns, callerNamespace: host.ctx.id.toString(), current: (id, digest) => host.env.REGISTRY.getByName("main").mcpServerCurrent(id, digest) });
      if (ns === "owner") {
        registry.install(createMcpManagementExtension(host.env, ownerMayManage, async refresh => { await mcp.syncConfig(await host.env.REGISTRY.getByName("main").mcpConfig(ns)); if (refresh) await mcp.refreshAll(); }, change => host.audit("mcp_management", { ...change, source: "agent" })));
        registry.install(createPeerOutboundExtension({
          env: host.env,
          allowed: async (api, c) => {
            const i = await curInput(api, c);
            if (!i || i.revoked || i.session_generation !== await host.sessionGeneration()) return false;
            const [p, policy] = await Promise.all([host.policyPrincipal(i), host.loadToolPolicy()]);
            return Boolean(p?.trust === "trusted" && canUseCapability(p, "mcp_tools", policy));
          },
          currentTurnId: async (api, c) => (await curInput(api, c))?.turn_id ?? undefined,
          audit: detail => host.audit("peer_send", detail),
        }));
      }
      const codemodeAllowed = async (api: ToolExecutionApi, c: Context) => {
        if (await codingAllowed(api, c) || await mcp.canUseCodemode(api, c) || (ns === "owner" && await ownerMayManage(api, c)) || (await host.scheduleAccess(await curInput(api, c))).kind !== "none" || await ownerMindAllowed(api, c)) return true;
        const i = await curInput(api, c), [p, policy] = await Promise.all([i ? host.policyPrincipal(i) : Promise.resolve(undefined), host.loadToolPolicy()]);
        return Boolean(p?.trust === "sandboxed" && canUseCapability(p, "generate_image", policy));
      };
      registry.install(createSleepExtension({ allowed: codemodeAllowed }));
      codemode = installCodemode(registry, {
        allowed: codemodeAllowed,
        ...(ns === "owner"
          ? {
              getWeights: () => host.codemodeWeights(),
              onToolExecuted: async (toolName, now, toolApi, callContext) => {
                const cur = await curInput(toolApi, callContext);
                const principal = cur ? await host.policyPrincipal(cur) : undefined;
                if (principal?.trust === "trusted") {
                  await recordCodemodeToolUsage(host.database, toolName, now, "trusted");
                  return;
                }
                if (principal?.trust === "sandboxed") {
                  if (!isToolAllowedInScope(await host.loadToolPolicy(), "external", toolName)) return;
                  await recordCodemodeToolUsage(host.database, toolName, now, "external");
                }
              },
            }
          : {}),
      });
      let confirmedBaselineHeadId: number | undefined;
      const mindSectionPass = new WeakMap<object, Promise<{ selfText?: string; ownerText?: string }>>();
      const resolveMindSections = (api: { conversationId: Conversation["id"]; shown: Readonly<Record<string, string>> }): Promise<{ selfText?: string; ownerText?: string }> => {
        if (ns !== "owner" || !host.env.MIND) return Promise.resolve({});
        const cached = mindSectionPass.get(api);
        if (cached) return cached;
        const load = (async () => {
          const now = Date.now();
          const hasShownBaseline = Boolean(api.shown.rules);
          let postHeadNeedsBaseline = false;
          if (hasShownBaseline) {
            const convId = Number(api.conversationId);
            const latestHead = await host.database.get<{ id: number }>(
              "SELECT id FROM pi_entries WHERE conversation_id=? AND head IS NOT NULL ORDER BY id DESC LIMIT 1",
              convId,
            ).catch(() => undefined);
            if (latestHead && latestHead.id !== confirmedBaselineHeadId) {
              const hasSystemAfterHead = Boolean(await host.database.get(
                "SELECT 1 FROM pi_entries WHERE conversation_id=? AND id>? AND json_extract(record,'$.kind')='pi.system' ORDER BY id ASC LIMIT 1",
                convId,
                latestHead.id,
              ).catch(() => undefined));
              if (hasSystemAfterHead) confirmedBaselineHeadId = latestHead.id;
              else postHeadNeedsBaseline = true;
            }
          }
          const lastActiveAt = await host.ctx.storage.get<number>(MIND_SYSTEM_ACTIVE_AT_KEY);
          const idleExpired = lastActiveAt === undefined || now - lastActiveAt >= MIND_SYSTEM_IDLE_REFRESH_MS;
          const shouldRefresh = !hasShownBaseline || postHeadNeedsBaseline || idleExpired;
          if (!shouldRefresh) {
            await host.ctx.storage.put(MIND_SYSTEM_ACTIVE_AT_KEY, now);
            return {
              selfText: unwrapShownSection("mind-self", api.shown["mind-self"]),
              ownerText: unwrapShownSection("mind-owner", api.shown["mind-owner"]),
            };
          }
          const snap = await host.env.MIND.getByName("main").systemPromptSnapshot().catch(() => undefined);
          if (!snap) {
            if (hasShownBaseline) await host.ctx.storage.put(MIND_SYSTEM_ACTIVE_AT_KEY, now);
            return {
              selfText: unwrapShownSection("mind-self", api.shown["mind-self"]),
              ownerText: unwrapShownSection("mind-owner", api.shown["mind-owner"]),
            };
          }
          await host.ctx.storage.put(MIND_SYSTEM_ACTIVE_AT_KEY, now);
          return {
            selfText: renderSystemSelf(snap.self),
            ownerText: renderSystemOwner(snap.owner, snap.ownerMemories),
          };
        })();
        mindSectionPass.set(api, load);
        return load;
      };
      registry.install(defineExtension({
        name: "cs-dynamic-sections",
        sections: [
          section("mind-self", api => resolveMindSections(api).then(s => s.selfText)),
          section("mind-owner", api => resolveMindSections(api).then(s => s.ownerText)),
          section("skills", () => host.skills.section(), { tag: false }),
        ],
      }));
      registry.install(createScheduleExtension(host.env, "owner", async (api, c) => host.scheduleAccess(await curInput(api, c))));
    },
    executionEnv: (target, getHarness) => workspaceExecutionEnv({
      id: "cloudflare:" + host.env.SANDBOX.idFromName(ns), cwd: target.cwd,
      files: async c => {
        const input = await host.currentInput(getHarness(), target.read, target.conversationId, c);
        if (!await host.codingPrincipal(input)) throw new Error("permission_denied");
        return host.env.SANDBOX.getByName(await sandboxNameForInput(input));
      },
    }),
  });
  await mcp.restore();
  const savedProfile = await host.ctx.storage.get<ToolProfile>("tool_profile") ?? "chat";
  if ((await shared.harness.snapshot(AgentDoc, shared.root.id, context))?.modelTools !== undefined) await shared.root.configure({ modelTools: null }, context);
  runtimeRef = { ...shared, profile: savedProfile, mcp, recovered: false };
  host.ctx.waitUntil(mcp.refreshAll().then(() => {}));
  void shared.harness.closed.then(async () => { host.closed(); await codemode.close(); await mcp.close(); });
  return runtimeRef;
}
