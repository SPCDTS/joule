import type { Context } from "@earendil-works/chord/context";
import { Type, type Static } from "typebox";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Env } from "../env";
import { formatBeijingTime } from "../memory/types";
import { MAX_LUNAR_YEAR, MIN_LUNAR_YEAR, formatLunarRuleZh, type LunarRule } from "../shared/lunar";
import { parseBeijingTime, type Schedule, type ScheduleConversation, type ScheduleRule } from "./model";

export type ScheduleAccess = { kind: "manage"; actor: string } | { kind: "control"; scheduleId: string; fireKey: string } | { kind: "none" };
type Action = "create" | "list" | "update" | "pause" | "resume" | "delete" | "run_now";
type Field = "id" | "name" | "prompt" | "rule";
const ACTION_FIELDS: Record<Action, { required: Field[]; optional: Field[] }> = {
  create: { required: ["name", "prompt", "rule"], optional: [] }, list: { required: [], optional: [] },
  update: { required: ["id"], optional: ["name", "prompt", "rule"] },
  pause: { required: ["id"], optional: [] }, resume: { required: ["id"], optional: [] }, delete: { required: ["id"], optional: [] }, run_now: { required: ["id"], optional: [] },
};
const time = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$", description: "北京时间 YYYY-MM-DD HH:mm" });
const clockTime = Type.String({ pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$", description: "北京时间 HH:mm" });
const lunarMonth = Type.Integer({ minimum: 1, maximum: 12, description: "农历月 1–12（正月为 1，腊月为 12）" });
const lunarDay = Type.Integer({ minimum: 1, maximum: 30, description: "农历日 1–30（初一为 1，三十为 30；小月无三十时循环规则自动落在廿九）" });
const lunarInput = Type.Union([
  Type.Object({ freq: Type.Literal("yearly"), month: lunarMonth, day: lunarDay, time: clockTime, leap: Type.Optional(Type.Union([Type.Literal("skip"), Type.Literal("include"), Type.Literal("only")])) }, { additionalProperties: false }),
  Type.Object({ freq: Type.Literal("monthly"), day: lunarDay, time: clockTime, leap: Type.Optional(Type.Union([Type.Literal("skip"), Type.Literal("include")])) }, { additionalProperties: false }),
  Type.Object({ freq: Type.Literal("once"), year: Type.Integer({ minimum: MIN_LUNAR_YEAR, maximum: MAX_LUNAR_YEAR }), month: lunarMonth, day: lunarDay, is_leap: Type.Optional(Type.Boolean()), time: clockTime }, { additionalProperties: false }),
]);
const ruleInput = Type.Union([
  Type.Object({ rrule: Type.String({ minLength: 1, maxLength: 2000 }), start: Type.Optional(time) }, { additionalProperties: false }),
  Type.Object({ at: time }, { additionalProperties: false }),
  Type.Object({ lunar: lunarInput }, { additionalProperties: false }),
]);
const scheduleParameters = Type.Object({
  action: Type.Union([Type.Literal("create"), Type.Literal("list"), Type.Literal("update"), Type.Literal("pause"), Type.Literal("resume"), Type.Literal("delete"), Type.Literal("run_now")]),
  id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })), name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })), rule: Type.Optional(ruleInput),
}, { additionalProperties: false });
const controlParameters = Type.Object({ action: Type.Union([Type.Literal("pause"), Type.Literal("complete")]), reason: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false });
const DESCRIPTIONS = {
  schedule: "管理当前会话的定时任务（主人或有定时授权者可用，被授权者仅能管理自己创建的任务）。create 需 name/prompt/rule；list 不带其他字段；update 需 id 及待改字段；pause/resume/delete/run_now 需 id。rule 传公历单次 at、公历循环 rrule（不含 DTSTART，可选 start 默认当前），或农历 lunar（freq 为 yearly/monthly/once，time 传北京时间 HH:mm；yearly 默认 leap='skip'，monthly 默认 leap='include'，循环规则遇到小月无三十自动落在廿九，once 传 is_leap 指定闰月）。触发时 prompt 在本会话执行，须写明要做什么及何时调 send_message（无新内容需静默时写明）。resume 跳过已错过的触发，run_now 不影响下次触发。",
  schedule_control: "仅限定时触发回合内使用：暂停（pause）或完成（complete，不再后续触发但保留本轮）当前定时任务并说明原因。",
};
const STATUS_TEXT = { active: "启用", paused: "暂停", completed: "已完成" } as const;
const summary = (s: Schedule) => `${s.id} · ${s.name} · 状态：${STATUS_TEXT[s.status]}（${s.status}）${s.rule.kind === "lunar" ? ` · 规则：${formatLunarRuleZh(s.rule)}` : ""} · 下次：${s.next_fire_at === null ? "无" : formatBeijingTime(s.next_fire_at) + "（北京时间）"}`;
function parseClock(value: string): { hour: number; minute: number } {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error("农历时间必须是北京时间 HH:mm");
  const [hour, minute] = value.split(":").map(Number);
  return { hour: hour!, minute: minute! };
}
function toolLunarRule(lunar: Static<typeof lunarInput>): LunarRule {
  const { hour, minute } = parseClock(lunar.time);
  if (lunar.freq === "once") return { kind: "lunar", freq: "once", year: lunar.year, month: lunar.month, day: lunar.day, ...(lunar.is_leap !== undefined ? { is_leap: lunar.is_leap } : {}), hour, minute };
  if (lunar.freq === "monthly") return { kind: "lunar", freq: "monthly", day: lunar.day, hour, minute, ...(lunar.leap !== undefined ? { leap: lunar.leap } : {}) };
  return { kind: "lunar", freq: "yearly", month: lunar.month, day: lunar.day, hour, minute, ...(lunar.leap !== undefined ? { leap: lunar.leap } : {}) };
}
const toolRule = (i: Static<typeof ruleInput>, now: number): ScheduleRule =>
  "at" in i ? { kind: "at", at: parseBeijingTime(i.at) }
    : "lunar" in i ? toolLunarRule(i.lunar)
      : { kind: "rrule", rrule: i.rrule, dtstart: i.start === undefined ? now : parseBeijingTime(i.start) };
function checkFields(args: Static<typeof scheduleParameters>): void {
  const { required, optional } = ACTION_FIELDS[args.action];
  const missing = required.filter(f => args[f] === undefined); if (missing.length) throw new Error(`${args.action} 需要字段：${missing.join("、")}`);
  const extra = (["id", "name", "prompt", "rule"] as const).filter(f => args[f] !== undefined && !required.includes(f) && !optional.includes(f));
  if (extra.length) throw new Error(`${args.action} 不接受字段：${extra.join("、")}`);
}
const text = (value: string, isError = false) => ({ ...(isError ? { isError } : {}), output: [{ type: "text" as const, text: value }] });

export function createScheduleExtension(env: Env, conversation: ScheduleConversation, access: (api: ToolExecutionApi, context: Context) => Promise<ScheduleAccess>) {
  const directory = () => env.SCHEDULE.getByName("main");
  async function owned(id: string, actor: string): Promise<Schedule> {
    const found = (await directory().listFor(conversation, actor)).find(s => s.id === id);
    if (!found) throw new Error("本会话没有这个定时任务"); return found;
  }
  async function manage(args: Static<typeof scheduleParameters>, actor: string): Promise<string> {
    checkFields(args); const schedules = directory();
    switch (args.action) {
      case "create": return summary(await schedules.create({ name: args.name, prompt: args.prompt, rule: toolRule(args.rule!, Date.now()), conversation }, actor));
      case "list": return (await schedules.listFor(conversation, actor)).map(summary).join("\n") || "没有可见的定时任务。";
      case "update": return summary(await schedules.update((await owned(args.id!, actor)).id, { name: args.name, prompt: args.prompt, ...(args.rule ? { rule: toolRule(args.rule, Date.now()) } : {}) }, actor));
      case "pause": case "resume": return summary(await schedules.setStatus((await owned(args.id!, actor)).id, args.action === "pause" ? "paused" : "active", undefined, actor));
      case "delete": { const id = (await owned(args.id!, actor)).id; await schedules.remove(id, actor); return `${id} · 状态：已删除 · 下次：无`; }
      case "run_now": {
        const id = (await owned(args.id!, actor)).id, run = await schedules.runNow(id, actor), after = (await schedules.listFor(conversation, actor)).find(s => s.id === id);
        return `${after ? summary(after) : `${id} · 状态：已删除 · 下次：无`}；本次运行：${run.status}`;
      }
    }
  }
  return defineExtension({
    name: "cs.schedule",
    namespace: { name: "schedule", description: "Create, manage, and control recurring or one-shot schedules" },
    tools: [
      defineTool({ name: "schedule", description: DESCRIPTIONS.schedule, parameters: scheduleParameters, replay: "unsafe", execute: async (args, api, ctx) => {
        try { const turn = await access(api, ctx); if (turn.kind !== "manage") throw new Error("本轮没有有效的定时管理授权；本轮请勿重试。"); return text(await manage(args, turn.actor)); }
        catch (e) { return text(e instanceof Error ? e.message : "定时任务操作失败", true); }
      } }),
      defineTool({ name: "schedule_control", description: DESCRIPTIONS.schedule_control, parameters: controlParameters, replay: "unsafe", execute: async (args, api, ctx) => {
        try { const turn = await access(api, ctx); if (turn.kind !== "control") throw new Error("schedule_control 仅限定时运行控制自己的任务；本轮请勿重试。"); return text(summary(await directory().setStatus(turn.scheduleId, args.action === "pause" ? "paused" : "completed", args.reason, `run:${turn.fireKey}`))); }
        catch (e) { return text(e instanceof Error ? e.message : "定时任务操作失败", true); }
      } }),
    ].map(tool => ({ ...tool, callers: ["tools"] as const })),
  });
}
