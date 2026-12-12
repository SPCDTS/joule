import { RRule, rrulestr } from "rrule";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { BEIJING_OFFSET_MS as SHANGHAI_OFFSET_MS, beijingShortTime } from "../memory/types";
import { cleanName } from "../policy";
import {
  MAX_LUNAR_YEAR,
  MIN_LUNAR_YEAR,
  formatLunarRuleZh,
  lunarDateLabelAt,
  missedLunarFires,
  nextLunarFireAt,
  validateLunarRule,
  type LunarLeapPolicy,
  type LunarRule,
} from "../shared/lunar";

export { formatLunarRuleZh, type LunarLeapPolicy, type LunarRule };
export type ScheduleConversation = "owner";
export type ScheduleRule = { kind: "rrule"; rrule: string; dtstart: number } | { kind: "at"; at: number } | LunarRule;
export type ScheduleStatus = "active" | "paused" | "completed";
export type ScheduleRunStatus = "queued" | "running" | "sent" | "silent" | "failed" | "skipped";
export interface ScheduleRun {
  fire_key: string; fire_at: number; status: ScheduleRunStatus;
  reason?: "stale" | "overlap" | "interrupted" | "paused" | "revision" | "timeout" | "backend_failed";
  skipped_count?: number; started_at?: number; ended_at?: number; sent?: number; note?: string; input_key?: string;
}
export interface Schedule {
  id: string; revision: number; name: string; prompt: string; conversation: ScheduleConversation; rule: ScheduleRule;
  status: ScheduleStatus; pause_reason?: string; mode: "thread"; options: { stale_after_ms: number };
  created_by: string; created_at: number; updated_at: number; next_fire_at: number | null; failures: number; runs: ScheduleRun[];
}
export type CreateSchedule = Pick<Schedule, "name" | "prompt" | "conversation" | "rule">;
export type UpdateSchedule = Partial<Pick<Schedule, "name" | "prompt" | "rule">>;

export const DEFAULT_SCHEDULE_OPTIONS = { stale_after_ms: 10 * 60_000 };
const MIN_INTERVAL_MINUTES = 5, timestamp = Type.Integer({ minimum: 0, maximum: Date.UTC(9998, 11, 31) });
const lunarHour = Type.Integer({ minimum: 0, maximum: 23 });
const lunarMinute = Type.Integer({ minimum: 0, maximum: 59 });
const lunarMonth = Type.Integer({ minimum: 1, maximum: 12 });
const lunarDay = Type.Integer({ minimum: 1, maximum: 30 });
const RuleSchema = Type.Union([
  Type.Object({ kind: Type.Literal("at"), at: timestamp }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("rrule"), rrule: Type.String({ minLength: 1, maxLength: 2000 }), dtstart: timestamp }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal("lunar"), freq: Type.Literal("yearly"),
    month: lunarMonth, day: lunarDay, hour: lunarHour, minute: lunarMinute,
    leap: Type.Optional(Type.Union([Type.Literal("skip"), Type.Literal("include"), Type.Literal("only")])),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal("lunar"), freq: Type.Literal("monthly"),
    day: lunarDay, hour: lunarHour, minute: lunarMinute,
    leap: Type.Optional(Type.Union([Type.Literal("skip"), Type.Literal("include")])),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal("lunar"), freq: Type.Literal("once"),
    year: Type.Integer({ minimum: MIN_LUNAR_YEAR, maximum: MAX_LUNAR_YEAR }),
    month: lunarMonth, day: lunarDay, is_leap: Type.Optional(Type.Boolean()),
    hour: lunarHour, minute: lunarMinute,
  }, { additionalProperties: false }),
]);
const fields = { name: Type.String({ minLength: 1, maxLength: 64 }), prompt: Type.String({ minLength: 1, maxLength: 8000 }), rule: RuleSchema };
export const CreateSchema = Type.Object({ ...fields, conversation: Type.Literal("owner") }, { additionalProperties: false });
export const UpdateSchema = Type.Object({ name: Type.Optional(fields.name), prompt: Type.Optional(fields.prompt), rule: Type.Optional(fields.rule) }, { additionalProperties: false });

function trimmed<T extends { name?: string; prompt?: string }>(value: T): T {
  const result = { ...value, ...(value.name === undefined ? {} : { name: value.name.trim() }), ...(value.prompt === undefined ? {} : { prompt: value.prompt.trim() }) };
  if (result.name === "" || result.prompt === "") throw new Error("定时任务名称和提示词不能为空");
  return result;
}
export function parseCreate(input: unknown): CreateSchedule {
  if (!Check(CreateSchema, input)) throw new Error("定时任务字段无效");
  const value = trimmed(input); return { ...value, conversation: value.conversation as ScheduleConversation };
}
export function parseUpdate(input: unknown): UpdateSchedule { if (!Check(UpdateSchema, input)) throw new Error("定时任务修改无效"); return trimmed(input); }

function recurrence(rule: Extract<ScheduleRule, { kind: "rrule" }>): RRule {
  if (!/^[A-Z]+=[A-Z0-9,+-]+(?:;[A-Z]+=[A-Z0-9,+-]+)*$/.test(rule.rrule)) throw new Error("rrule 只接受 RRULE 正文，不含 DTSTART 或其他行");
  const parts = rule.rrule.split(";").map(p => p.split("=") as [string, string]);
  if (new Set(parts.map(([k]) => k)).size !== parts.length) throw new Error("RRULE 字段不可重复");
  const ranges: Record<string, [number, number, boolean?]> = { INTERVAL: [1, 1_000_000], COUNT: [1, 1_000_000], BYSECOND: [0, 59], BYMINUTE: [0, 59], BYHOUR: [0, 23], BYMONTH: [1, 12], BYMONTHDAY: [-31, 31, true], BYYEARDAY: [-366, 366, true], BYWEEKNO: [-53, 53, true], BYSETPOS: [-366, 366, true] };
  const allowed = new Set(["FREQ", "UNTIL", "COUNT", "INTERVAL", "BYSECOND", "BYMINUTE", "BYHOUR", "BYDAY", "BYMONTHDAY", "BYYEARDAY", "BYWEEKNO", "BYMONTH", "BYSETPOS", "WKST"]);
  for (const [key, value] of parts) {
    if (!allowed.has(key)) throw new Error(`RRULE 不支持字段 ${key}`);
    if (key === "FREQ" && !/^(YEARLY|MONTHLY|WEEKLY|DAILY|HOURLY|MINUTELY|SECONDLY)$/.test(value)) throw new Error("RRULE FREQ 无效");
    if (key === "WKST" && !/^(MO|TU|WE|TH|FR|SA|SU)$/.test(value)) throw new Error("RRULE WKST 无效");
    const range = ranges[key];
    if (range && ((key === "INTERVAL" || key === "COUNT") && value.includes(",") || value.split(",").some(v => !/^-?\d+$/.test(v) || +v < range[0] || +v > range[1] || range[2] && +v === 0))) throw new Error(`RRULE ${key} 超出范围`);
    if (key === "BYDAY" && value.split(",").some(v => !/^([+-]?[1-9]\d?)?(MO|TU|WE|TH|FR|SA|SU)$/.test(v) || Math.abs(parseInt(v) || 0) > 53)) throw new Error("RRULE BYDAY 无效");
    if (key === "UNTIL") {
      if (!/^\d{8}T\d{6}Z$/.test(value)) throw new Error("RRULE UNTIL 必须是 UTC 日期时间");
      const d = new Date(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`);
      if (!Number.isFinite(d.getTime()) || d.toISOString().replace(/[-:]/g, "").replace(".000", "") !== value) throw new Error("RRULE UNTIL 日期无效");
    }
  }
  const values: Record<string, string> = Object.fromEntries(parts);
  if (!values.FREQ) throw new Error("RRULE 缺少 FREQ");
  if (values.COUNT && values.UNTIL) throw new Error("RRULE COUNT 与 UNTIL 不可同时使用");
  const unit = values.FREQ === "SECONDLY" ? 1000 : values.FREQ === "MINUTELY" ? 60_000 : undefined;
  if (unit && Number(values.INTERVAL ?? 1) * unit < MIN_INTERVAL_MINUTES * 60_000) throw new Error(`触发间隔不得少于 ${MIN_INTERVAL_MINUTES} 分钟`);
  let parsed;
  try {
    const start = new Date(Math.ceil(rule.dtstart / 1000) * 1000 + SHANGHAI_OFFSET_MS).toISOString().replace(/[-:]/g, "").slice(0, 15);
    parsed = rrulestr(`DTSTART;TZID=Asia/Shanghai:${start}\nRRULE:${rule.rrule}`);
  } catch { throw new Error("RRULE 无效"); }
  if (!(parsed instanceof RRule)) throw new Error("RRULE 无效");
  const options = { ...parsed.origOptions, tzid: "UTC" };
  if (options.until) options.until = new Date(options.until.getTime() + SHANGHAI_OFFSET_MS);
  return new RRule(options, true);
}
export function nextFireAt(rule: ScheduleRule, afterMs: number): number | null {
  if (rule.kind === "at") return rule.at > afterMs ? rule.at : null;
  if (rule.kind === "lunar") return nextLunarFireAt(rule, afterMs);
  const next = recurrence(rule).after(new Date(afterMs + SHANGHAI_OFFSET_MS), false);
  return next ? next.getTime() - SHANGHAI_OFFSET_MS : null;
}
export function validateRule(rule: ScheduleRule, now: number): number {
  if (rule.kind === "lunar") validateLunarRule(rule);
  const next = nextFireAt(rule, now);
  if (next === null) throw new Error("规则必须包含未来的触发时刻");
  if (rule.kind === "rrule") {
    let previous: number | undefined;
    recurrence(rule).all((date, index) => {
      const at = date.getTime() - SHANGHAI_OFFSET_MS;
      if (previous !== undefined && at - previous < MIN_INTERVAL_MINUTES * 60_000) throw new Error(`触发间隔不得少于 ${MIN_INTERVAL_MINUTES} 分钟`);
      previous = at; return index < 49;
    });
  }
  return next;
}
export function missedFires(rule: ScheduleRule, from: number, now: number): number {
  if (rule.kind === "at") return 1;
  if (rule.kind === "lunar") return missedLunarFires(rule, from, now);
  let count = 0; recurrence(rule).between(new Date(from + SHANGHAI_OFFSET_MS), new Date(now + SHANGHAI_OFFSET_MS), true, () => { count++; return true; });
  return Math.max(1, count);
}
export function parseBeijingTime(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) throw new Error("时间必须是北京时间 YYYY-MM-DD HH:mm");
  const wall = Date.parse(value.replace(" ", "T") + ":00.000Z");
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16).replace("T", " ") !== value || Number(value.slice(0, 4)) < 1970 || Number(value.slice(0, 4)) > 9998) throw new Error("北京时间日期或时分无效");
  return wall - SHANGHAI_OFFSET_MS;
}

export const scheduleInputKey = (fireKey: string) => `run_${fireKey}`;
export function parseScheduleInputKey(key: string): { scheduleId: string; fireAt: number; fireKey: string } | undefined {
  const m = /^run_([0-9a-f-]{36})@(\d{1,16})$/.exec(key);
  return m ? { scheduleId: m[1]!, fireAt: Number(m[2]), fireKey: `${m[1]}@${m[2]}` } : undefined;
}
const neutral = (text: string) => text.replace(/^(\s*)\[/gm, "$1(");
export function scheduledInput(schedule: Schedule, fireAt: number, ordinal: number): string {
  const recent = schedule.runs.filter(r => r.fire_at !== fireAt && r.status !== "queued" && r.status !== "running").slice(-3)
    .map(r => `${beijingShortTime(r.fire_at)} ${r.status}${r.note ? " " + r.note.replace(/\s+/g, " ").slice(0, 200) : ""}`);
  const targetHint = /^(group|private):[1-9][0-9]{0,19}$/.test(schedule.conversation) ? ` · 目标会话 qq:${schedule.conversation}` : "";
  const lunarHint = schedule.rule.kind === "lunar" ? lunarDateLabelAt(fireAt) : null;
  return `[定时任务] ${cleanName(schedule.name)} · 计划时间 ${beijingShortTime(fireAt)}（北京时间）${lunarHint ? `· ${lunarHint} ` : "· "}第 ${ordinal} 次 · 创建者 ${schedule.created_by}${targetHint}\n${neutral(schedule.prompt)}\n[最近运行] ${neutral(recent.join("；")) || "无"}\n[说明] 这是定时任务，不是用户消息。需要通知主人时省略 target 调用 send_message(final:true)；需发往指定 QQ 群或私聊时传 target（qq:group:ID 或 qq:private:ID）并按需设置 final；不需要发送就直接结束。需要停止后续触发时，请通过 codemode 调用 tools.schedule_control，说明暂停或完成的原因。`;
}
