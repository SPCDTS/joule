import type { Context } from "@earendil-works/chord/context";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { Type } from "typebox";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { AgentReceipt } from "../communication/service";
import type { Env } from "../env";
import { McpToolSelectionSchema, type McpToolSelection } from "../mcp/policy";
import { ResourceIdSchema } from "../sandbox/resources";
import { ownerIds, scopeOf, type InboundInput, type Target } from "../policy";
import { ModelSelectionSchema, type ModelSelection } from "../settings";
import { formatBeijingTime } from "../memory/types";
import { notifyAdmin } from "../requests/live-hub";
import { logDiag } from "../shared/diagnostics";
import { MIN_TIMEOUT_MS, SUBAGENT_ID, clip, confirmedIdentity, narrowIdentity, reportKey, reportText, shortSummary, stableId, subagentName, type ParentSubagentStatus, type SubagentCapabilities, type SubagentIdentity, type SubagentReport, type SubagentState } from "./model";

export const SUBAGENT_SCHEMA = `CREATE TABLE IF NOT EXISTS subagents (id TEXT PRIMARY KEY, task TEXT NOT NULL, summary TEXT, created_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed', 'cancelled', 'timeout')), ended_at INTEGER, identity_json TEXT NOT NULL, last_report_at INTEGER, origin_json TEXT NOT NULL, timeout_ms INTEGER NOT NULL, deadline INTEGER NOT NULL, child_version INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS subagents_deadline ON subagents(status, deadline);`;
export type SubagentOrigin = { sourceInputId?: string; workspaceEpoch?: string; capabilities?: SubagentCapabilities; model?: ModelSelection; generation?: number; target: Target; selfId: string; scopeName: string; replyChannel?: "web" };
export type SubagentCaller = { identity: SubagentIdentity; origin: SubagentOrigin };
export type SubagentView = { id: string; task: string; summary: string; status: ParentSubagentStatus; createdAt: number; deadline: number | null; endedAt?: number; lastReportAt?: number; spawner?: string; sandboxId?: string; model?: ModelSelection };
type Row = { id: string; task: string; summary: string | null; created_at: number; status: ParentSubagentStatus; ended_at: number | null; identity_json: string; last_report_at: number | null; origin_json: string; timeout_ms: number; deadline: number; child_version: number; revoked?: number | null };
type Dispatch = { actor: string; inputId: string };
type Reply = { text: string; error?: true; dispatch?: Dispatch };
type Host = { db: DurableObjectSqliteDatabase; env: Env; ctx?: { waitUntil(promise: Promise<unknown>): void }; thread(): Promise<string>; communicate(to: string, text: string, seed: string, identity: SubagentIdentity, nextModel?: ModelSelection, childSteer?: boolean): Promise<AgentReceipt>; wake(input: InboundInput): Promise<"accepted" | "duplicate">; wakeBy(at: number): Promise<void>; audit(kind: string, detail: object): Promise<unknown> };

const STATUS_TEXT: Record<ParentSubagentStatus, string> = { running: "运行中", done: "已完成", failed: "失败", cancelled: "已取消", timeout: "已超时" };
const ENDED = "('cancelled', 'timeout')", span = (ms: number) => ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`;
const reply = (text: string, error = false, dispatch?: Dispatch) => ({ ...(dispatch ? { details: { dispatch } } : {}), ...(error ? { isError: true } : {}), output: [{ type: "text" as const, text }] });
const PARAMETERS = Type.Object({
  action: Type.Union([Type.Literal("spawn"), Type.Literal("message"), Type.Literal("set_model"), Type.Literal("list"), Type.Literal("cancel")]),
  sandboxId: Type.Optional(ResourceIdSchema), mcpTools: Type.Optional(McpToolSelectionSchema),
  model: Type.Optional(Type.Object({ ...ModelSelectionSchema.properties }, { additionalProperties: false, description: "仅主人交互会话可用：为 spawn / message / set_model 显式指定或切换该子 agent 的模型（省略时沿用子任务默认模型或主模型）" })),
  task: Type.Optional(Type.String({ minLength: 1, maxLength: 20000, description: "spawn 必填：自包含的任务目标、上下文与验收标准" })),
  summary: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "spawn 必填：15–30 字中文任务简介（供管理台展示，不含凭据或原始参数）" })),
  id: Type.Optional(Type.String({ pattern: `^${SUBAGENT_ID}$`, description: "message / set_model / cancel 必填：spawn 或 list 返回的子 agent ID" })),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 20000, description: "message 必填：追加给该子 agent 的说明" })),
  mode: Type.Optional(Type.Union([Type.Literal("followUp"), Type.Literal("steer")], { description: "message 可选：followUp（默认，当前步骤完成后再处理）或 steer（若子 agent 正在运行，在下一工具边界立即注入纠偏；不可与 model 同用）" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: MIN_TIMEOUT_MS, description: "spawn 可选：明确截止时长（毫秒）；无硬期限请省略" })),
}, { additionalProperties: false });
const DESCRIPTION = "管理后台独立上下文子 agent（spawn 派出 / message 追问 / set_model 切换模型 / list 查看 / cancel 取消）。spawn 立即返回，结果以“[子 agent 完成]”自动唤醒父回合；勿轮询 list。对运行中的子任务需紧急纠偏或同步关键契约变更时，传 message(mode=\"steer\") 可在下一工具边界立即注入。默认继承子任务默认模型或当前主模型，主人会话可通过 model 为单个子任务指定或切换模型。默认继承当前任务租约已批准的技能、工作区与 MCP；传 mcpTools 可按服务与原始工具名收敛权限（空数组为不授 MCP，且不含 MCP 资源读取）。传 sandboxId 绑定 sandbox_list 中的工作区（同 ID 共享文件与运行时；需隔离请先调 sandbox_create 再传入返回 ID；省略则继承父默认工作区）。子 agent 不能直接发 QQ、改权限、改模型或发布技能；可用 agent_send 与授权会话通信。";

export class ParentSubagents {
  constructor(private readonly host: Host) {}
  private child(thread: string, id: string) { return this.host.env.SUBAGENT.getByName(subagentName(thread, id)); }
  private row(id: string) { return this.host.db.get<Row>("SELECT * FROM subagents WHERE id=?", id); }
  private apply(id: string, state: SubagentState) {
    return this.host.db.run(`UPDATE subagents SET status=?,child_version=?,ended_at=CASE WHEN ?='running' THEN NULL ELSE COALESCE(ended_at,?) END WHERE id=? AND child_version<? AND status NOT IN ${ENDED}`, state.status, state.version, state.status, Date.now(), id, state.version);
  }
  private input(row: Row, identity: SubagentIdentity, key: string, text: string): InboundInput {
    const origin = JSON.parse(row.origin_json) as SubagentOrigin, as = confirmedIdentity(identity, ownerIds(this.host.env)).as;
    return { messageId: key, selfId: origin.selfId, userId: as?.userId ?? "", nickname: as?.nickname ?? "", target: origin.target, text, routeText: text, time: Math.floor(Date.now() / 1000), mentionedSelf: false, replyToId: null, imageCount: 0, scopeName: origin.scopeName, replyChannel: origin.replyChannel, kind: "subagent" };
  }
  async spawn(caller: SubagentCaller, task: string, timeoutMs: number | undefined, model: ModelSelection, seed: string, summary?: string): Promise<Reply> {
    const thread = await this.host.thread(), id = await stableId(`${thread}:${seed}`), now = Date.now();
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || !Number.isSafeInteger(now + timeoutMs))) return { text: "timeoutMs 必须为至少 1000 的安全整数，且截止时间不能溢出。", error: true };
    const timeout = timeoutMs ?? 0, origin: SubagentOrigin = { ...caller.origin, model };
    await this.host.db.run(`INSERT OR IGNORE INTO subagents (id,task,summary,created_at,status,identity_json,origin_json,timeout_ms,deadline) VALUES (?,?,?,?,'running',?,?,?,?)`, id, task, shortSummary(summary || task), now, JSON.stringify(caller.identity), JSON.stringify(origin), timeout, timeout ? now + timeout : 0);
    const row = (await this.row(id))!;
    try { await this.apply(id, await this.child(thread, id).start({ parent: thread, id, task: row.task, summary: row.summary ?? shortSummary(row.task), identity: JSON.parse(row.identity_json) as SubagentIdentity, model, capabilities: (JSON.parse(row.origin_json) as SubagentOrigin).capabilities })); }
    catch (error) { logDiag(this.host.env, this.host.ctx, { event: "subagent_start_failed", thread, actor: id, error }); await this.host.db.run("UPDATE subagents SET status='failed',ended_at=? WHERE id=? AND status='running'", Date.now(), id); notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id }); return { text: "子 agent 启动失败，请稍后再试。", error: true }; }
    if (row.deadline) await this.host.wakeBy(row.deadline);
    await this.host.audit("subagent_spawn", { id, model: `${model.provider}/${model.id}`, timeoutMs: row.timeout_ms, chars: row.task.length });
    notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id });
    return { dispatch: { actor: id, inputId: "task" }, text: `已派出子 agent ${id}（模型 ${model.provider}/${model.id}，${row.timeout_ms ? "限时 " + span(row.timeout_ms) : "不设自动超时"}），完成后结果会作为「[子 agent 完成]」输入交回给你。` };
  }
  private async sourceActive(origin: SubagentOrigin, tx: SqliteExecutor = this.host.db): Promise<boolean> {
    if (!origin.sourceInputId || origin.generation === undefined) return false;
    const src = await tx.get<{ revoked: number | null; session_generation: number }>("SELECT revoked, session_generation FROM inbound WHERE message_id=?", origin.sourceInputId);
    return !!src && !src.revoked && src.session_generation === origin.generation;
  }
  async narrow(id: string, next: SubagentIdentity): Promise<void> {
    await this.host.db.transaction(async tx => {
      const row = await tx.get<Row>("SELECT * FROM subagents WHERE id=?", id);
      if (!row || row.revoked || !await this.sourceActive(JSON.parse(row.origin_json) as SubagentOrigin, tx)) throw new Error("agent_session_revoked");
      const current = JSON.parse(row.identity_json) as SubagentIdentity, identity = narrowIdentity(current, next);
      if (!identity.as || identity.as.owner !== current.as?.owner) throw new Error("agent_child_identity_denied");
      await tx.run("UPDATE subagents SET identity_json=? WHERE id=?", JSON.stringify(identity), id);
    });
  }
  async message(caller: SubagentCaller, id: string, text: string, seed: string, nextModel?: ModelSelection, steer = false): Promise<Reply> {
    if (nextModel && steer) return { text: "mode='steer' 不能与 model 切换同用；需要切换模型请省略 mode。", error: true };
    if (nextModel && (caller.identity.turn !== "message" || !caller.identity.as?.owner)) return { text: "只有 owner 权限的非子任务交互回合可以切换子 agent 的模型。", error: true };
    const row = await this.row(id); if (!row) return { text: `本会话没有子 agent ${id}`, error: true };
    if (row.status === "cancelled" || row.status === "timeout") return { text: `子 agent ${id} ${STATUS_TEXT[row.status]}，不能再发消息；需要的话重新 spawn。`, error: true };
    const savedOrigin = JSON.parse(row.origin_json) as SubagentOrigin;
    if (row.revoked || savedOrigin.generation !== caller.origin.generation || !await this.sourceActive(savedOrigin)) return { text: "该子任务属于已归档或已中止会话，请重新 spawn。", error: true };
    if (savedOrigin.replyChannel !== caller.origin.replyChannel) return { text: "这个子任务属于另一个回复入口，请在当前入口新建子任务。", error: true };
    try { await this.narrow(id, caller.identity); } catch (error) {
      if (error instanceof Error && (error.message === "agent_child_identity_denied" || error.message === "agent_session_revoked")) return { text: error.message === "agent_child_identity_denied" ? error.message : "该子任务属于已归档或已中止会话，请重新 spawn。", error: true };
      throw error;
    }
    const thread = await this.host.thread();
    let receipt: AgentReceipt;
    try { receipt = await this.host.communicate(subagentName(thread, id), text, seed, caller.identity, nextModel, steer); } catch (error) {
      const current = await this.child(thread, id).status().catch(() => undefined);
      const missing = error instanceof Error && /subagent_missing|no such table: meta|agent_session_ended/.test(error.message) && !current;
      if (nextModel) await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: missing ? "expired" : "rpc_failed" });
      if (current?.meta.status === "cancelled") { await this.apply(id, { status: current.meta.status, version: current.meta.version }); return { text: `子 agent ${id} 已取消，不能再发消息。`, error: true }; }
      if (missing) return { text: `子 agent ${id} 已过期清理，不能再发消息；需要的话重新 spawn。`, error: true };
      throw error;
    }
    const current = await this.child(thread, id).status();
    if (current) await this.apply(id, { status: current.meta.status, version: current.meta.version });
    if (receipt.status === "accepted" || nextModel) notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id });
    if (nextModel) {
      await this.host.db.run("UPDATE subagents SET origin_json=? WHERE id=?", JSON.stringify({ ...savedOrigin, model: current?.meta.model ?? nextModel }), id);
      if (receipt.status === "accepted") await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: "ok" });
    }
    const deadline = row.timeout_ms ? Date.now() + row.timeout_ms : 0;
    await this.host.db.run("UPDATE subagents SET deadline=? WHERE id=? AND status='running'", deadline, id);
    if (deadline) await this.host.wakeBy(deadline);
    const modelNote = !nextModel ? "" : receipt.status === "duplicate" ? "（原消息已处理，未重复切换模型）" : `（模型已切换为 ${nextModel.provider}/${nextModel.id}）`;
    const steerNote = !steer ? "" : receipt.status === "duplicate" ? "（原纠偏消息已处理）" : "（已设为即时纠偏，若正在运行将在下一工具边界立即注入）";
    return { dispatch: { actor: id, inputId: receipt.messageId }, text: `已把消息交给子 agent ${id}${modelNote}${steerNote}，回答会作为「[子 agent 完成]」输入交回给你。` };
  }
  async setModel(caller: SubagentCaller, id: string, nextModel: ModelSelection, seed: string): Promise<Reply> {
    const thread = await this.host.thread();
    if (caller.identity.turn !== "message" || !caller.identity.as?.owner) return { text: "只有 owner 权限的非子任务交互回合可以切换子 agent 的模型。", error: true };
    const check = await this.host.env.REGISTRY.getByName("main").validateModel(nextModel);
    if (!check.ok) { await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: "invalid_model" }); return { text: `目标模型不可用（${check.reason}），请先用 model_manage 查看已就绪模型。`, error: true }; }
    const row = await this.row(id);
    if (!row) return { text: `本会话没有子 agent ${id}`, error: true };
    if (row.status === "cancelled" || row.status === "timeout") return { text: `子 agent ${id} ${STATUS_TEXT[row.status]}，不能切换模型。`, error: true };
    const savedOrigin = JSON.parse(row.origin_json) as SubagentOrigin;
    if (row.revoked || savedOrigin.generation !== caller.origin.generation || !await this.sourceActive(savedOrigin)) return { text: "该子任务属于已归档或已中止会话，不能切换模型。", error: true };
    if (savedOrigin.replyChannel !== caller.origin.replyChannel) return { text: "这个子任务属于另一个回复入口，不能跨入口切换模型。", error: true };
    let rpcResult: { result: "updated" | "duplicate" | "ended"; state: SubagentState };
    try { rpcResult = await this.child(thread, id).setModel(`mm-${(await stableId(seed)).slice(0, 22)}`, nextModel); } catch (error) {
      const missing = error instanceof Error && /subagent_missing|no such table: meta/.test(error.message);
      await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: missing ? "expired" : "rpc_failed" });
      return { text: missing ? `子 agent ${id} 已过期清理，不能切换模型；需要的话重新 spawn。` : `子 agent ${id} 模型切换失败，请稍后再试。`, error: true };
    }
    await this.apply(id, rpcResult.state);
    if (rpcResult.result === "ended") return { text: `子 agent ${id} 已取消，不能切换模型。`, error: true };
    await this.host.db.run("UPDATE subagents SET origin_json=? WHERE id=?", JSON.stringify({ ...savedOrigin, model: nextModel }), id);
    if (rpcResult.result === "updated") await this.host.audit("model_change", { target: "subagent_instance", subagentId: id, model: `${nextModel.provider}/${nextModel.id}`, result: "ok" });
    return { text: `已将子 agent ${id} 的模型切换为 ${nextModel.provider}/${nextModel.id}${nextModel.reasoningEffort ? `（推理 ${nextModel.reasoningEffort}）` : ""}，自下一条子任务输入起生效。` };
  }
  async cancel(id: string): Promise<ParentSubagentStatus | undefined> {
    const row = await this.row(id); if (!row || row.status !== "running") return row?.status;
    const thread = await this.host.thread();
    try { await this.apply(id, await this.child(thread, id).cancel()); } catch (error) { logDiag(this.host.env, this.host.ctx, { event: "subagent_cancel_failed", thread, actor: id, error }); }
    await this.host.db.run("UPDATE subagents SET status='cancelled',ended_at=? WHERE id=? AND status='running'", Date.now(), id);
    notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id });
    return (await this.row(id))?.status;
  }
  async report(report: SubagentReport): Promise<"accepted" | "duplicate" | "ignored"> {
    const row = await this.row(report.subagentId);
    if (!row || row.revoked || row.status === "cancelled" || row.status === "timeout" || !await this.sourceActive(JSON.parse(row.origin_json) as SubagentOrigin)) return "ignored";
    await this.apply(row.id, report.state);
    await this.host.db.run("UPDATE subagents SET last_report_at=? WHERE id=?", Date.now(), row.id);
    notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread: await this.host.thread(), actor: row.id });
    const result = await this.host.wake(this.input(row, narrowIdentity(JSON.parse(row.identity_json) as SubagentIdentity, report.identity), reportKey(row.id, report.requestId), reportText(report.outcome, row.id, row.task, report.text)));
    if (result === "accepted") await this.host.audit("subagent_report", { id: row.id, outcome: report.outcome, ms: Date.now() - row.created_at, chars: report.text.length });
    return result;
  }
  async expire(now: number): Promise<void> {
    const thread = await this.host.thread();
    for (const row of await this.host.db.all<Row>("SELECT * FROM subagents WHERE status='running' AND revoked=0 AND deadline>0 AND deadline<=?", now)) {
      try { const st = await this.child(thread, row.id).cancel(); if (st.status === "done" || st.status === "failed") { await this.apply(row.id, st); continue; } }
      catch (error) { logDiag(this.host.env, this.host.ctx, { event: "subagent_cancel_failed", thread, actor: row.id, error }); }
      await this.host.wake(this.input(row, JSON.parse(row.identity_json) as SubagentIdentity, reportKey(row.id, `timeout@${row.deadline}`), reportText("timeout", row.id, row.task, `超过限时 ${span(row.timeout_ms)} 仍未完成，已取消。`)));
      await this.host.db.run("UPDATE subagents SET status='timeout',ended_at=? WHERE id=? AND status='running'", now, row.id);
      await this.host.audit("subagent_report", { id: row.id, outcome: "timeout", ms: now - row.created_at, chars: 0 });
      notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: row.id });
    }
  }
  nextDeadline(db: SqliteExecutor = this.host.db): Promise<number | undefined> { return db.get<{ at: number | null }>("SELECT MIN(deadline) AS at FROM subagents WHERE status='running' AND deadline>0").then(r => r?.at ?? undefined); }
  async list(): Promise<SubagentView[]> {
    return (await this.host.db.all<Row>("SELECT * FROM subagents ORDER BY created_at DESC LIMIT 50")).map(row => {
      const as = (JSON.parse(row.identity_json) as SubagentIdentity).as, origin = JSON.parse(row.origin_json) as SubagentOrigin, sandboxId = origin.capabilities?.sandboxId;
      return { ...(sandboxId ? { sandboxId } : {}), ...(origin.model ? { model: origin.model } : {}), id: row.id, task: clip(row.task, 200), summary: row.summary ?? shortSummary(row.task), status: row.status, createdAt: row.created_at, deadline: row.deadline || null, ...(row.ended_at === null ? {} : { endedAt: row.ended_at }), ...(row.last_report_at === null ? {} : { lastReportAt: row.last_report_at }), ...(as ? { spawner: `${as.owner ? "owner" : "成员"} ${as.userId}` } : {}) };
    });
  }
  async access(id: string, completed = false): Promise<{ scope: string; identity: SubagentIdentity; origin: SubagentOrigin; revoked: boolean } | undefined> {
    const row = await this.row(id);
    if (!row || row.status !== "running" && !(completed && (row.status === "done" || row.status === "failed"))) return;
    const origin = JSON.parse(row.origin_json) as SubagentOrigin, revoked = Boolean(row.revoked) || !await this.sourceActive(origin);
    return { scope: scopeOf(origin.target), origin, revoked, identity: confirmedIdentity(JSON.parse(row.identity_json) as SubagentIdentity, ownerIds(this.host.env)) };
  }
  async refresh(id: string): Promise<void> {
    const thread = await this.host.thread(), c = await this.child(thread, id).status();
    if (c) { await this.apply(id, { status: c.meta.status, version: c.meta.version }); notifyAdmin(this.host.env, this.host.ctx, { topics: ["subagents", "chat"], thread, actor: id }); }
  }
  tool(caller: (api: ToolExecutionApi, context: Context, selection: { spawn?: boolean; sandboxId?: string; mcpTools?: McpToolSelection }) => Promise<SubagentCaller | undefined>, model: () => Promise<ModelSelection>) {
    return defineTool({
      name: "subagent", description: DESCRIPTION, parameters: PARAMETERS, replay: "safe",
      execute: async (args, api, context) => {
        if ((args.sandboxId || args.mcpTools) && args.action !== "spawn") return reply("sandboxId 与 mcpTools 只用于 spawn；已有子任务不能改绑。", true);
        if (args.model && !["spawn", "message", "set_model"].includes(args.action)) return reply("model 只用于 spawn、message 或 set_model。", true);
        if (args.mode && args.action !== "message") return reply("mode 只用于 message。", true);
        if (args.mode === "steer" && args.model) return reply("mode='steer' 不能与 model 切换同用；需要切换模型请省略 mode。", true);
        const who = await caller(api, context, { spawn: args.action === "spawn", sandboxId: args.sandboxId, mcpTools: args.mcpTools });
        if (!who) return reply("子 agent 只能在有效任务回合使用（用户消息、已确证的子 agent 汇报或自有子 agent 阶段通信）；本轮请勿重试。", true);
        const seed = `${api.conversationId}:${api.taskId}`;
        if (args.action === "set_model") { if (!args.id || !args.model) return reply("set_model 需要 id 与 model", true); const res = await this.setModel(who, args.id, args.model, seed); return reply(res.text, res.error); }
        if (args.model) {
          if (who.identity.turn !== "message" || !who.identity.as?.owner) return reply("只有 owner 权限的非子任务交互回合可以指定或切换子 agent 的模型。", true);
          const check = await this.host.env.REGISTRY.getByName("main").validateModel(args.model);
          if (!check.ok) return reply(`目标模型不可用（${check.reason}），请先用 model_manage 查看已就绪模型。`, true);
        }
        if (args.action === "spawn") { if (!args.task || args.id || args.text) return reply("spawn 需要 task 与任务短简介 summary（可选 timeoutMs、model）", true); const res = await this.spawn(who, args.task, args.timeoutMs, args.model ?? await model(), seed, args.summary); return reply(res.text, res.error, res.dispatch); }
        if (args.action === "message") { if (!args.id || !args.text) return reply("message 需要 id 与 text", true); const res = await this.message(who, args.id, args.text, seed, args.model, args.mode === "steer"); return reply(res.text, res.error, res.dispatch); }
        if (args.action === "cancel") { if (!args.id) return reply("cancel 需要 id", true); const st = await this.cancel(args.id); return st ? reply(`子 agent ${args.id}：${STATUS_TEXT[st]}`) : reply(`本会话没有子 agent ${args.id}`, true); }
        return reply((await this.list()).map(v => `${v.id} · ${STATUS_TEXT[v.status]}${v.model ? ` · 模型 ${v.model.provider}/${v.model.id}` : ""}${v.sandboxId ? " · 沙箱 " + v.sandboxId : ""} · 派出 ${formatBeijingTime(v.createdAt)}（北京时间） · 任务：${clip(v.task.replace(/\s+/g, " "), 80)}`).join("\n") || "本会话没有子 agent。");
      },
    });
  }
}
