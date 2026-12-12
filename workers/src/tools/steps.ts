import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { safeText } from "../shared/redact";
import { StepItem, type StepStatus } from "../requests/types";

const STEPS_STORAGE_KEY = "thread_steps", STEPS_TTL_MS = 12 * 3600_000;
type SavedThreadSteps = { generation: number; updatedAt: number; steps: StepItem[] };
const isOpenStep = (status: StepStatus) => status === "pending" || status === "in_progress";

export function formatTurnStepsContext(steps: readonly StepItem[]): string | undefined {
  if (!steps.length || !steps.some(step => isOpenStep(step.status))) return undefined;
  const completed = steps.filter(step => step.status === "done" || step.status === "skipped").length;
  return `当前任务步骤清单（已完成 ${completed}/${steps.length}；仅随实质工具或收尾 send_message(final:true) 同轮并行调用 update_steps 更新状态，勿单独开一轮只更新步骤；若用户已切换至无关新话题请覆盖或传空数组清空）：\n${steps.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`).join("\n")}`;
}

export async function loadActiveThreadSteps(storage: Pick<DurableObjectStorage, "get" | "delete">, generation: number, now = Date.now()): Promise<StepItem[] | undefined> {
  const saved = await storage.get<SavedThreadSteps>(STEPS_STORAGE_KEY);
  if (!saved) return undefined;
  if (saved.generation !== generation || now - saved.updatedAt > STEPS_TTL_MS || !saved.steps.some(s => isOpenStep(s.status))) {
    await storage.delete(STEPS_STORAGE_KEY);
    return undefined;
  }
  return saved.steps;
}

export async function clearThreadSteps(storage: Pick<DurableObjectStorage, "delete">): Promise<void> {
  await storage.delete(STEPS_STORAGE_KEY);
}

export function createStepsExtension(deps: {
  storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
  currentTurn(api: ToolExecutionApi, context: Context): Promise<{ generation: number; allowed: boolean; isWeb?: boolean } | undefined>;
}) {
  return defineExtension({
    name: "cs.steps",
    tools: [{
      ...defineTool({
        name: "update_steps", replay: "safe",
        description: "维护当前多步任务的进度清单（管理台网页显示步骤卡片；QQ 入口需配合 send_message 同步关键步进）。仅用于含 3～12 个实质步骤的多步或并行任务；1～2 步简单问答、纯查询或仅单次派发子任务并转达结果时不调用。清单只追踪实质工作项（不把最终 send_message 本身列为末步）。标题用简短祈使句和大白话（4～14 字），不写步骤编号、内部 ID 或代码符号。每次传入完整有序列表全量覆盖（传 [] 清空，推进时保持原步骤标题一致）：须与首个或后续实质工具同轮并行初始化与推进，勿为了更新步骤单独跑一轮模型；中间步骤变为 done/failed 且仍有未完成项时，若当前为 QQ 入口，同轮调用 send_message(final:false) 按「[步骤 已完成/总数 ✓] 刚完成步骤标题\\n1～2 句结果与下一步」同步用户（失败用 ✕，跳过用 –；初始化和网页入口不发 QQ）；全部完成后将所有步骤标为 done 并可在同一轮并行调用 send_message(final:true) 直接结束本回合。",
        parameters: Type.Object({ steps: Type.Array(StepItem, { maxItems: 12, description: "完整有序步骤列表（最多 12 项，每次调用全量覆盖；传 [] 清空）。" }) }, { additionalProperties: false }),
        execute: async ({ steps }, api, context) => {
          const turn = await deps.currentTurn(api, context);
          if (!turn?.allowed) return { isError: true, output: [{ type: "text", text: "steps_denied：当前回合不支持更新步骤清单。" }] };
          const prev = await deps.storage.get<SavedThreadSteps>(STEPS_STORAGE_KEY);
          const prevStatus = new Map(prev?.generation === turn.generation ? prev.steps.map(s => [s.title, s.status]) : []);
          const normalized: StepItem[] = [];
          for (const item of steps) {
            const title = safeText(item.title).replace(/\s+/g, " ").trim().slice(0, 120);
            if (!title) return { isError: true, output: [{ type: "text", text: "invalid_step_title：步骤标题不能为空。" }] };
            normalized.push({ title, status: item.status });
          }
          const open = normalized.filter(s => isOpenStep(s.status)).length;
          const completed = normalized.filter(s => s.status === "done" || s.status === "skipped").length;
          const hasPrev = prev?.generation === turn.generation;
          const newlyDone = hasPrev ? normalized.filter(s => s.status === "done" && prevStatus.get(s.title) !== "done").map(s => s.title) : [];
          const newlyFailed = hasPrev ? normalized.filter(s => s.status === "failed" && prevStatus.get(s.title) !== "failed").map(s => s.title) : [];
          if (open > 0) await deps.storage.put(STEPS_STORAGE_KEY, { generation: turn.generation, updatedAt: Date.now(), steps: normalized } satisfies SavedThreadSteps);
          else await deps.storage.delete(STEPS_STORAGE_KEY);
          return {
            output: [{
              type: "text",
              text: JSON.stringify({
                ok: true,
                completed,
                total: normalized.length,
                open,
                ...(open > 0 && newlyDone.length ? { newlyDone } : {}),
                ...(open > 0 && newlyFailed.length ? { newlyFailed } : {}),
                ...(open > 0 && !turn.isWeb && (newlyDone.length || newlyFailed.length) ? {
                  hint: "如当前为 QQ 入口且本轮尚未同步本步进展，请顺手调用 send_message(final:false)，按「[步骤 已完成/总数 ✓] 标题\\n1～2 句结果与下一步」格式简短通知用户（失败用 ✕）。",
                } : {}),
              }),
            }],
          };
        },
      }),
      callers: ["model"] as const,
    }],
  });
}
