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
  return `当前任务步骤清单（已完成 ${completed}/${steps.length}；阶段推进或收尾时请用 update_steps 更新状态，若用户已切换至无关新话题请覆盖或传空数组清空）：\n${steps.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`).join("\n")}`;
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
  currentTurn(api: ToolExecutionApi, context: Context): Promise<{ generation: number; allowed: boolean } | undefined>;
}) {
  return defineExtension({
    name: "cs.steps",
    tools: [{
      ...defineTool({
        name: "update_steps", replay: "safe",
        description: "维护当前多步任务的进度清单（在管理台网页实时展示步骤卡片，不向 QQ 群发刷屏）。当任务包含 3～12 个实质步骤（尤其是并行工具、多个 subagent 或跨回合推进）时使用；1～2 步简单问答不调用。清单只追踪实质工作项（不必把最终 send_message 本身列为末步）。每次传入完整有序列表全量替换旧列表（传 [] 清空）：当前执行项标为 in_progress（并行时可多项同时），其余标为 pending、done、skipped 或 failed；在首个实质工具调用时并行初始化，实质工作全部完成或调用 send_message(final:true) 前标为 done。",
        parameters: Type.Object({ steps: Type.Array(StepItem, { maxItems: 12, description: "完整有序步骤列表（最多 12 项，每次调用全量覆盖；传 [] 清空）。" }) }, { additionalProperties: false }),
        execute: async ({ steps }, api, context) => {
          const turn = await deps.currentTurn(api, context);
          if (!turn?.allowed) return { isError: true, output: [{ type: "text", text: "steps_denied：当前回合不支持更新步骤清单。" }] };
          const normalized: StepItem[] = [];
          for (const item of steps) {
            const title = safeText(item.title).replace(/\s+/g, " ").trim().slice(0, 120);
            if (!title) return { isError: true, output: [{ type: "text", text: "invalid_step_title：步骤标题不能为空。" }] };
            normalized.push({ title, status: item.status });
          }
          const open = normalized.filter(s => isOpenStep(s.status)).length;
          const completed = normalized.filter(s => s.status === "done" || s.status === "skipped").length;
          if (open > 0) await deps.storage.put(STEPS_STORAGE_KEY, { generation: turn.generation, updatedAt: Date.now(), steps: normalized } satisfies SavedThreadSteps);
          else await deps.storage.delete(STEPS_STORAGE_KEY);
          return { output: [{ type: "text", text: JSON.stringify({ ok: true, completed, total: normalized.length, open }) }] };
        },
      }),
      callers: ["model"] as const,
    }],
  });
}
