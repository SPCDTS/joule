import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { ModelSelectionSchema, replyGuardEnabled, type ModelSelection } from "../settings";
import { SUBAGENT_ID } from "../subagent/model";
import { classifyError } from "../shared/diagnostics";

type ModelManagementDeps = {
  env: Env; allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  syncSelfModel(): Promise<void>; modelReasoning(provider: string, id: string): boolean;
  setSubagentModel(api: ToolExecutionApi, context: Context, subagentId: string, model: ModelSelection): Promise<{ text: string; error?: true }>;
  audit(detail: { target: string; model?: string; subagentId?: string; result: string }): Promise<unknown>;
};
const REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const PARAMETERS = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("set")]),
  target: Type.Optional(Type.Union([Type.Literal("self"), Type.Literal("subagent"), Type.Literal("background"), Type.Literal("both")],
    { description: "set 必填：self 修改主 agent 模型；subagent 修改子 agent 默认模型（或配合 subagentId 修改指定子任务）；background 修改记忆抽取、画像合成与历史摘要的后台轻量模型；both 同时修改主模型并令子任务默认跟随主模型。" })),
  model: Type.Optional(Type.Object({ ...ModelSelectionSchema.properties }, { additionalProperties: false, description: "目标模型 { provider, id, reasoningEffort? }；必须来自 list 返回的 available=true 供应商模型列表。" })),
  inheritSelf: Type.Optional(Type.Boolean({ description: "仅当 target='subagent'（未传 subagentId）或 target='background' 时可用：传 true 清除独立默认模型，恢复自动跟随上层模型。" })),
  subagentId: Type.Optional(Type.String({ pattern: `^${SUBAGENT_ID}$`, description: "可选（配合 target='subagent' 与 model）：仅切换本会话指定子 agent 实例的模型，不改全局默认。" })),
  replyGuard: Type.Optional(Type.Boolean({ description: "可选：开关主会话防漏发回复兜底（默认开启：用户消息回合若直接输出文字却漏调 send_message 时自动追问一次）。可单独传或与模型切换同传。" })),
}, { additionalProperties: false });
const jsonOut = (v: unknown, isError = false): ToolExecutionResult => ({ ...(isError ? { isError: true } : {}), output: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });

export function createModelManagementExtension(deps: ModelManagementDeps) {
  return defineExtension({
    name: "cs.model-management",
    namespace: { name: "model", description: "Inspect and switch active primary, subagent, or background models" },
    tools: [{
      ...defineTool({
        name: "model_manage", replay: "unsafe", parameters: PARAMETERS,
        description: "查看可用模型目录或切换主 agent / 子 agent 模型（仅限 owner 权限的非 subagent 交互回合；子 agent 自身不可用）。切换前可先调 action='list' 确认可用 provider 与 model id；target 支持 self（主模型，当前回合继续用原模型收尾回复、自下一回合起生效）、subagent（子任务默认模型立即用于后续新派发任务，或传 subagentId 改单个子任务的下一条输入，或传 inheritSelf=true 恢复跟随主模型）、both（主模型下一回合生效，子任务默认立即跟随）。",
        execute: async (args, api, context) => {
          if (!await deps.allowed(api, context)) { await deps.audit({ target: args.target ?? args.action, result: "denied" }).catch(() => {}); return jsonOut("model_denied：仅限 owner 权限的非 subagent 交互回合查看或修改模型配置。", true); }
          const registry = deps.env.REGISTRY.getByName("main");
          if (args.action === "list") {
            await deps.syncSelfModel().catch(() => {});
            const [view, settings] = await Promise.all([registry.modelView(), registry.settings()]);
            return jsonOut({
              self: view.current, subagentDefault: view.subagent ?? null, effectiveSubagentDefault: view.subagent ?? view.current,
              backgroundDefault: view.background ?? null, effectiveBackgroundDefault: view.background ?? view.subagent ?? view.current,
              replyGuard: replyGuardEnabled(settings.value, deps.env), reasoningEfforts: REASONING_EFFORTS, codexStatus: view.codex.status,
              providers: view.providers.map(p => ({ ...p, models: p.models.map(m => { const r = deps.modelReasoning(p.id, m.id); return { ...m, reasoning: r, ...(r ? { reasoningEfforts: REASONING_EFFORTS } : {}) }; }) })),
            });
          }
          const applyPatch = async (patch: Parameters<typeof registry.updateModels>[0], auditTarget: string, auditModel?: string, extra?: Record<string, unknown>) => {
            try {
              const saved = await registry.updateModels(patch);
              if (!saved.ok) {
                await deps.audit({ target: auditTarget, ...(auditModel ? { model: auditModel } : {}), result: auditModel ? "invalid_model" : saved.reason }).catch(() => {});
                return jsonOut({ error: saved.error, reason: saved.reason, ...(auditModel ? { message: "目标模型未配置或不可用，请先调用 model_manage(action='list') 查看可用模型。" } : {}) }, true);
              }
              let synced = true, syncError: string | undefined;
              try { await deps.syncSelfModel(); } catch (err) { synced = false; syncError = classifyError(err).code ?? "sync_failed"; }
              await deps.audit({ target: auditTarget, ...(auditModel ? { model: auditModel } : {}), result: synced ? "ok" : "sync_failed" }).catch(() => {});
              const current = saved.current.value;
              return jsonOut({
                status: "updated", synced, ...(syncError ? { syncError } : {}), ...extra, self: current.model,
                subagentDefault: current.subagentModel ?? null, effectiveSubagentDefault: current.subagentModel ?? current.model,
                backgroundDefault: current.backgroundModel ?? null, effectiveBackgroundDefault: current.backgroundModel ?? current.subagentModel ?? current.model,
                replyGuard: replyGuardEnabled(current, deps.env),
              });
            } catch (error) {
              const code = classifyError(error).code ?? "update_failed";
              await deps.audit({ target: auditTarget, ...(auditModel ? { model: auditModel } : {}), result: code }).catch(() => {});
              return jsonOut(`model_error：${code}`, true);
            }
          };
          if (!args.target && args.replyGuard !== undefined && !args.model && !args.inheritSelf && !args.subagentId) return applyPatch({ replyGuard: args.replyGuard }, "reply_guard", String(args.replyGuard));
          if (!args.target) return jsonOut("invalid_arguments：action='set' 必须指定 target（'self' | 'subagent' | 'background' | 'both'）或单独提供 replyGuard。", true);
          if (args.subagentId) {
            if (args.target !== "subagent" || !args.model || args.inheritSelf) return jsonOut("invalid_arguments：指定 subagentId 时必须设置 target='subagent' 且提供 model（不能同时传 inheritSelf）。", true);
            try {
              const res = await deps.setSubagentModel(api, context, args.subagentId, args.model);
              return jsonOut(res.error ? res.text : { status: "updated", target: "subagent_instance", subagentId: args.subagentId, model: args.model, message: res.text }, Boolean(res.error));
            } catch (error) {
              const code = classifyError(error).code ?? "update_failed";
              await deps.audit({ target: "subagent_instance", subagentId: args.subagentId, model: `${args.model.provider}/${args.model.id}`, result: code }).catch(() => {});
              return jsonOut(`model_error：${code}`, true);
            }
          }
          if (args.inheritSelf) {
            if ((args.target !== "subagent" && args.target !== "background") || args.model) return jsonOut("invalid_arguments：inheritSelf=true 仅用于 target='subagent' 或 target='background'，且不能同时提供 model。", true);
            return applyPatch(args.target === "subagent" ? { subagentModel: null } : { backgroundModel: null }, args.target, "inherit_self", { target: args.target });
          }
          if (!args.model) return jsonOut("invalid_arguments：action='set' 必须提供 model（或对 target='subagent'/'background' 传 inheritSelf=true）。", true);
          const basePatch = args.target === "self" ? { model: args.model } : args.target === "subagent" ? { subagentModel: args.model } : args.target === "background" ? { backgroundModel: args.model } : { model: args.model, subagentModel: null };
          return applyPatch(args.replyGuard !== undefined ? { ...basePatch, replyGuard: args.replyGuard } : basePatch, args.target, `${args.model.provider}/${args.model.id}`, {
            target: args.target,
            ...((args.target === "self" || args.target === "both") ? { effectiveFrom: "next_turn", note: "主模型配置已保存；当前回合仍由原模型完成收尾回复，下一回合切换前若历史较长会自动用原模型压缩上下文，再切换至新模型。" } : {}),
          });
        },
      }),
      callers: ["tools"] as const,
    }],
  });
}
