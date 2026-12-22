import {
  LUNAR_DAY_NAMES,
  LUNAR_MONTH_NAMES,
  MAX_LUNAR_YEAR,
  MIN_LUNAR_YEAR,
  beijingUtcMsToLunar,
  formatLunarRuleZh,
  lunarDateLabelAt,
  nextLunarFireAt,
  validateLunarRule,
  type LunarRule,
} from "../../src/shared/lunar";
import type { D7State, ScheduleItemView, ScheduleRuleSpec } from "../d7-state";
import {
  buildRruleFromPreset,
  formatRruleZh,
  formatScheduleRuleZh,
  formatUtcToBeijingInput,
  parseBeijingInputToUtc,
  parseRruleToPreset,
  type SchedulePresetMode,
  type WeekdayCode,
} from "../ops-format";
import {
  emptyPlateHTML,
  escapeHtml,
  fmtSec,
  fsHeroMetricHTML,
  setHtml,
  stageHeaderHTML,
  stageJouleFootHTML,
  type ModCtx,
  type ModuleCommandMutator,
} from "./shared";

interface CronPreset {
  label: string;
  mode: SchedulePresetMode;
  time: string;
  days?: WeekdayCode[];
  monthDay?: number;
  intervalMinutes?: number;
  lunarMonth?: number;
  lunarDay?: number;
  lunarLeap?: "skip" | "include" | "only";
  defaultName: string;
  defaultPrompt: string;
}

const PRESETS: readonly CronPreset[] = [
  { label: "每 30 分钟", mode: "interval", time: "08:30", intervalMinutes: 30, defaultName: "周期巡检", defaultPrompt: "巡检待办事项与未读提醒" },
  { label: "每日 08:30", mode: "daily", time: "08:30", defaultName: "晨间简报", defaultPrompt: "汇总今日日程、待办与关键通知" },
  { label: "每周五 18:00", mode: "weekly", time: "18:00", days: ["FR"], defaultName: "每周五周报", defaultPrompt: "汇总本周 PR 与待办进展" },
  { label: "每月 1 日", mode: "monthly", time: "09:00", monthDay: 1, defaultName: "月度复盘", defaultPrompt: "整理上月工作摘要与留存归档" },
  { label: "农历正月初一", mode: "lunar_yearly", time: "09:00", lunarMonth: 1, lunarDay: 1, lunarLeap: "skip", defaultName: "春节问候", defaultPrompt: "发送农历新年问候并整理新年计划" },
  { label: "农历每月十五", mode: "lunar_monthly", time: "20:00", lunarDay: 15, lunarLeap: "include", defaultName: "望日小结", defaultPrompt: "整理半月待办与重点事项" },
];

const KIND_OPTIONS: readonly [SchedulePresetMode, string][] = [
  ["daily", "每天"],
  ["weekly", "每周"],
  ["monthly", "每月"],
  ["interval", "间隔"],
  ["at", "一次性"],
  ["lunar_yearly", "每年农历"],
  ["lunar_monthly", "每月农历"],
  ["lunar_once", "一次性农历"],
  ["custom", "RRULE"],
];

const WEEKDAYS: readonly [WeekdayCode, string][] = [
  ["MO", "一"],
  ["TU", "二"],
  ["WE", "三"],
  ["TH", "四"],
  ["FR", "五"],
  ["SA", "六"],
  ["SU", "日"],
];

const defaultLunarYear = () => {
  const y = beijingUtcMsToLunar(Date.now())?.year ?? 2026;
  return Math.min(MAX_LUNAR_YEAR, Math.max(MIN_LUNAR_YEAR, y));
};

const composeDraft: {
  editingId: string | null;
  name: string;
  mode: SchedulePresetMode;
  time: string;
  days: WeekdayCode[];
  monthDay: number;
  intervalMinutes: number;
  atValue: string;
  custom: string;
  lunarYear: number;
  lunarMonth: number;
  lunarDay: number;
  lunarLeap: "skip" | "include" | "only";
  lunarIsLeap: boolean;
  prompt: string;
  error: string;
} = {
  editingId: null,
  name: "",
  mode: "daily",
  time: "08:30",
  days: ["MO", "TU", "WE", "TH", "FR"],
  monthDay: 1,
  intervalMinutes: 30,
  atValue: formatUtcToBeijingInput(Date.now() + 3600_000).replace("T", " "),
  custom: "",
  lunarYear: defaultLunarYear(),
  lunarMonth: 1,
  lunarDay: 1,
  lunarLeap: "skip",
  lunarIsLeap: false,
  prompt: "",
  error: "",
};

function resetComposeDraft(): void {
  composeDraft.editingId = null;
  composeDraft.name = "";
  composeDraft.mode = "daily";
  composeDraft.time = "08:30";
  composeDraft.days = ["MO", "TU", "WE", "TH", "FR"];
  composeDraft.monthDay = 1;
  composeDraft.intervalMinutes = 30;
  composeDraft.atValue = formatUtcToBeijingInput(Date.now() + 3600_000).replace("T", " ");
  composeDraft.custom = "";
  composeDraft.lunarYear = defaultLunarYear();
  composeDraft.lunarMonth = 1;
  composeDraft.lunarDay = 1;
  composeDraft.lunarLeap = "skip";
  composeDraft.lunarIsLeap = false;
  composeDraft.prompt = "";
  composeDraft.error = "";
}

function isLunarMode(mode: SchedulePresetMode): mode is "lunar_yearly" | "lunar_monthly" | "lunar_once" {
  return mode === "lunar_yearly" || mode === "lunar_monthly" || mode === "lunar_once";
}

function parseClockHm(raw: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return { hour, minute };
}

function buildLunarRuleFromDraft(): LunarRule | null {
  const hm = parseClockHm(composeDraft.time);
  if (!hm) return null;
  const month = Math.trunc(composeDraft.lunarMonth);
  const day = Math.trunc(composeDraft.lunarDay);
  if (composeDraft.mode === "lunar_monthly") {
    return {
      kind: "lunar",
      freq: "monthly",
      day,
      hour: hm.hour,
      minute: hm.minute,
      leap: composeDraft.lunarLeap === "skip" ? "skip" : "include",
    };
  }
  if (composeDraft.mode === "lunar_once") {
    const year = Math.trunc(composeDraft.lunarYear);
    if (!Number.isFinite(year)) return null;
    return {
      kind: "lunar",
      freq: "once",
      year,
      month,
      day,
      ...(composeDraft.lunarIsLeap ? { is_leap: true } : {}),
      hour: hm.hour,
      minute: hm.minute,
    };
  }
  return {
    kind: "lunar",
    freq: "yearly",
    month,
    day,
    hour: hm.hour,
    minute: hm.minute,
    leap: composeDraft.lunarLeap,
  };
}

function buildRuleAndPreview(): { rule: ScheduleRuleSpec | null; preview: string; error?: string } {
  const mode = composeDraft.mode;
  if (mode === "at") {
    const ms = parseBeijingInputToUtc(composeDraft.atValue);
    if (ms === null) return { rule: null, preview: "请填写有效北京时间 (YYYY-MM-DD HH:mm)" };
    if (ms <= Date.now()) return { rule: null, preview: "一次性触发时刻必须在未来", error: "触发时刻必须在未来" };
    return { rule: { kind: "at", at: ms }, preview: `预览：一次性 · ${composeDraft.atValue.replace("T", " ")}` };
  }
  if (isLunarMode(mode)) {
    const rule = buildLunarRuleFromDraft();
    if (!rule) return { rule: null, preview: "请填写有效的农历日期与时分" };
    try {
      validateLunarRule(rule);
      const next = nextLunarFireAt(rule, Date.now());
      if (next === null) {
        const msg = rule.freq === "yearly" && rule.leap === "only"
          ? "未来年份范围内没有对应的闰月"
          : "该农历时间已过，请选择未来日期";
        return { rule: null, preview: msg, error: msg };
      }
      const d = new Date(next + 8 * 3600_000);
      const pad = (n: number) => String(n).padStart(2, "0");
      const nextStr = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
      return { rule, preview: `预览：${formatLunarRuleZh(rule)} · 下次 ${nextStr}` };
    } catch (e) {
      const msg = e instanceof Error ? e.message : "农历规则无效";
      return { rule: null, preview: msg, error: msg };
    }
  }
  const rr = buildRruleFromPreset({
    mode,
    time: composeDraft.time,
    days: composeDraft.days,
    monthDay: composeDraft.monthDay,
    intervalMinutes: composeDraft.intervalMinutes,
    custom: composeDraft.custom,
  });
  if (!rr) return { rule: null, preview: "触发规则无效" };
  return {
    rule: { kind: "rrule", rrule: rr, dtstart: Date.now() },
    preview: `预览：${formatRruleZh(rr)} [${rr}]`,
  };
}

function loadDraftFromSchedule(s: ScheduleItemView, clone: boolean): void {
  composeDraft.editingId = clone ? null : s.id;
  composeDraft.name = clone ? `${s.name} (副本)` : s.name;
  composeDraft.prompt = s.prompt;
  composeDraft.error = "";
  const curLunarY = defaultLunarYear();
  composeDraft.time = "08:30";
  composeDraft.days = ["MO", "TU", "WE", "TH", "FR"];
  composeDraft.monthDay = 1;
  composeDraft.intervalMinutes = 30;
  composeDraft.atValue = formatUtcToBeijingInput(Date.now() + 3600_000).replace("T", " ");
  composeDraft.custom = "";
  composeDraft.lunarYear = curLunarY;
  composeDraft.lunarMonth = 1;
  composeDraft.lunarDay = 1;
  composeDraft.lunarLeap = "skip";
  composeDraft.lunarIsLeap = false;

  const r = s.rawRule;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (r.kind === "at") {
    composeDraft.mode = "at";
    const targetMs = clone && r.at <= Date.now() ? Date.now() + 3600_000 : r.at;
    composeDraft.atValue = formatUtcToBeijingInput(targetMs).replace("T", " ");
    return;
  }
  if (r.kind === "lunar") {
    composeDraft.time = `${pad(r.hour)}:${pad(r.minute)}`;
    composeDraft.lunarDay = r.day;
    if (r.freq === "yearly") {
      composeDraft.mode = "lunar_yearly";
      composeDraft.lunarMonth = r.month;
      composeDraft.lunarLeap = r.leap ?? "skip";
    } else if (r.freq === "monthly") {
      composeDraft.mode = "lunar_monthly";
      composeDraft.lunarLeap = r.leap ?? "include";
    } else {
      composeDraft.mode = "lunar_once";
      let year = r.year;
      let isLeap = Boolean(r.is_leap);
      if (clone && nextLunarFireAt(r, Date.now()) === null) {
        year = Math.max(year, curLunarY);
        if (nextLunarFireAt({ ...r, year, is_leap: isLeap }, Date.now()) === null && year < MAX_LUNAR_YEAR) {
          year += 1;
          isLeap = false;
        }
      }
      composeDraft.lunarYear = year;
      composeDraft.lunarMonth = r.month;
      composeDraft.lunarIsLeap = isLeap;
    }
    return;
  }

  const p = parseRruleToPreset(r.rrule);
  composeDraft.mode = p.mode || "custom";
  if (p.time) composeDraft.time = p.time;
  if (p.days) composeDraft.days = [...p.days];
  if (p.monthDay !== undefined) composeDraft.monthDay = p.monthDay;
  if (p.intervalMinutes !== undefined) composeDraft.intervalMinutes = p.intervalMinutes;
  if (p.custom) composeDraft.custom = p.custom;
}

function extractScheduleHours(item: ScheduleItemView): number[] {
  if (item.rawRule.kind === "lunar") {
    return [item.rawRule.hour];
  }
  const upper = item.rrule.toUpperCase();
  if (upper.includes("FREQ=MINUTELY")) {
    return Array.from({ length: 24 }, (_, hour) => hour);
  }
  const byHour = /BYHOUR=([0-9,]+)/.exec(upper);
  if (byHour?.[1]) {
    return byHour[1]
      .split(",")
      .map((part) => Number(part))
      .filter((hour) => Number.isInteger(hour) && hour >= 0 && hour < 24);
  }
  if (upper.includes("FREQ=HOURLY")) {
    const step = Math.max(1, Number(/INTERVAL=(\d+)/.exec(upper)?.[1] || 1));
    return Array.from({ length: 24 }, (_, hour) => hour).filter((hour) => hour % step === 0);
  }
  if (item.nextFireAt) {
    const bjFire = new Date(item.nextFireAt + 8 * 3600_000);
    return [bjFire.getUTCHours()];
  }
  if (upper.includes("FREQ=DAILY") || upper.includes("FREQ=WEEKLY") || upper.includes("FREQ=MONTHLY")) {
    return [8];
  }
  return [];
}

function formatCadence(item: ScheduleItemView): string {
  if (item.ruleLabel) return item.ruleLabel;
  return formatScheduleRuleZh(item.rawRule, () => item.rrule);
}

function formatNextFireClock(nextFireAt: number | null, enabled: boolean, status?: string): string {
  if (status === "completed") return "已结束";
  if (!enabled) return "已暂停";
  if (!nextFireAt) return "待调度";
  const bjNow = new Date(Date.now() + 8 * 3600_000);
  const bjFire = new Date(nextFireAt + 8 * 3600_000);
  const hh = String(bjFire.getUTCHours()).padStart(2, "0");
  const mi = String(bjFire.getUTCMinutes()).padStart(2, "0");
  if (
    bjFire.getUTCFullYear() === bjNow.getUTCFullYear() &&
    bjFire.getUTCMonth() === bjNow.getUTCMonth() &&
    bjFire.getUTCDate() === bjNow.getUTCDate()
  ) {
    return `今日 ${hh}:${mi}`;
  }
  const mm = String(bjFire.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(bjFire.getUTCDate()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

function renderCircadianTimelineHTML(
  enabledList: ScheduleItemView[],
  nextWake: ScheduleItemView | null,
  selectedId: string | null,
): { html: string; bjClock: string } {
  const bjNow = new Date(Date.now() + 8 * 3600_000);
  const bjHour = bjNow.getUTCHours();
  const bjMin = bjNow.getUTCMinutes();
  const bjClock = `${String(bjHour).padStart(2, "0")}:${String(bjMin).padStart(2, "0")}`;
  const needleX = (((bjHour * 60 + bjMin) / 1440) * 720).toFixed(1);

  const hourBuckets = Array.from({ length: 24 }, () => [] as ScheduleItemView[]);
  for (const item of enabledList) {
    for (const hour of extractScheduleHours(item)) {
      if (hour >= 0 && hour < 24) {
        hourBuckets[hour]!.push(item);
      }
    }
  }

  const nextHours = new Set(nextWake ? extractScheduleHours(nextWake) : []);
  const slots = hourBuckets
    .map((items, hour) => {
      const x = hour * 30 + 2;
      const baseTick = `<rect x="${x}" y="22" width="26" height="4" rx="0.5" fill="rgba(136,148,170,0.16)"></rect>`;
      const sysTick =
        hour === 3
          ? `<rect x="${x + 18}" y="8" width="8" height="12" rx="0.5" fill="#07bbd1" fill-opacity="0.72"><title>03:30 夜间记忆整理 (UTC 19:30)</title></rect>`
          : "";
      const pollRail = `<rect x="${x}" y="29" width="26" height="2" rx="0.5" fill="rgba(7,187,209,0.28)"></rect>`;

      if (items.length === 0) {
        return `${baseTick}${sysTick}${pollRail}`;
      }

      const isNextHour = nextWake !== null && nextHours.has(hour) && items.some((entry) => entry.id === nextWake.id);
      const selectedMatch = items.find((entry) => entry.id === selectedId);
      const primary = selectedMatch || (isNextHour ? nextWake : items[0]) || items[0]!;
      const barWidth = hour === 3 ? 16 : 26;
      const barHeight = isNextHour ? 18 : selectedMatch ? 15 : 11;
      const barY = 21 - barHeight;
      const fillOpacity = isNextHour ? "0.95" : selectedMatch ? "0.85" : "0.52";
      const summaryNames = items.map((entry) => `${entry.name} (${formatCadence(entry)})`).join(" / ");
      const beacon = isNextHour ? `<circle cx="${x + barWidth / 2}" cy="2" r="2" fill="#a8feff"></circle>` : "";

      return `
        ${sysTick}
        ${pollRail}
        <g class="cron-circ-hit" data-cron-open="${escapeHtml(primary.id)}">
          <title>${String(hour).padStart(2, "0")}:00 · ${escapeHtml(summaryNames)}</title>
          ${beacon}
          <rect x="${x}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="0.5" fill="#fcdf00" fill-opacity="${fillOpacity}"></rect>
        </g>`;
    })
    .join("");

  const html = `
    <div class="cron-circadian">
      <svg viewBox="0 0 720 34" preserveAspectRatio="none" class="cron-circadian-svg" aria-label="24小时昼夜调度时间轴">
        ${slots}
        <line x1="${needleX}" y1="0" x2="${needleX}" y2="34" stroke="#a8feff" stroke-width="1.5"></line>
      </svg>
      <div class="cron-circadian-axis">
        <div class="cron-circadian-hours">
          <span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span>
        </div>
        <div class="cron-circadian-legend">
          <span><i class="cron-legend-swatch is-next"></i>调度触发</span>
          <span><i class="cron-legend-swatch is-sys"></i>系统时钟</span>
          <span><i class="cron-legend-swatch is-now"></i>当前 ${escapeHtml(bjClock)}</span>
        </div>
      </div>
    </div>`;

  return { html, bjClock };
}

function renderScheduleCardHTML(
  item: ScheduleItemView,
  isSelected: boolean,
  armedDeleteId: string | null,
): string {
  const failCount = item.failures ?? 0;
  const cadence = formatCadence(item);
  const nextClock = formatNextFireClock(item.nextFireAt, item.enabled, item.status);
  const lunarTag = item.nextFireAt && item.rawRule.kind === "lunar" ? lunarDateLabelAt(item.nextFireAt) : null;
  const lastTone = failCount > 0 ? "is-err" : "";
  const isCompleted = item.status === "completed";
  const pipCls = failCount > 0 ? "hw-pulse-dot red" : item.enabled ? "hw-pulse-dot amber" : "p-pip muted";
  const statusLabel = failCount > 0 ? `失败 ${failCount}` : isCompleted ? "已结束" : item.enabled ? "启用" : "暂停";
  const statusCls = failCount > 0 ? "err" : item.enabled ? "ok" : isCompleted ? "" : "warn";
  const ruleCodeText =
    item.rawRule.kind === "lunar"
      ? `LUNAR:${item.rawRule.freq.toUpperCase()}`
      : item.rawRule.kind === "at"
        ? "ONE-SHOT AT"
        : item.rrule;

  const runsHTML =
    isSelected && item.runs && item.runs.length > 0
      ? `<div class="cron-runs-list">${item.runs
          .slice(0, 4)
          .map(
            (r) =>
              `<div class="cron-run-row"><span>${escapeHtml(r.fireAt)}</span><span class="px-badge ${r.status === "failed" ? "err" : r.status === "sent" ? "ok" : ""}">${escapeHtml(r.status)}</span>${r.note ? `<span class="muted">${escapeHtml(r.note)}</span>` : ""}</div>`,
          )
          .join("")}</div>`
      : "";

  return `
    <article class="fs-card cron-card ${isSelected ? "is-selected" : ""} ${!item.enabled ? "is-paused" : ""} ${failCount > 0 ? "is-err" : ""}" data-cron-open="${escapeHtml(item.id)}">
      <div class="fs-card-head">
        <div class="cron-card-title-wrap">
          <span class="${pipCls}"></span>
          <span class="cron-card-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
          ${item.rawRule.kind === "lunar" ? `<span class="px-badge">农历</span>` : ""}
        </div>
        <div class="cron-card-toggle">
          <span class="px-badge ${statusCls}">${statusLabel}</span>
          ${isCompleted ? "" : `<button type="button" class="px-switch ${item.enabled ? "is-on" : ""}" data-tog-s="${escapeHtml(item.id)}" aria-label="${escapeHtml(item.name)}"></button>`}
        </div>
      </div>
      <div class="cron-card-facts">
        <div class="cron-fact">
          <span class="cron-fact-k">周期</span>
          <span class="cron-fact-v is-cadence" title="${escapeHtml(cadence)}">${escapeHtml(cadence)}</span>
        </div>
        <div class="cron-fact">
          <span class="cron-fact-k">目标</span>
          <span class="cron-fact-v">${escapeHtml(item.thread)}</span>
        </div>
        <div class="cron-fact">
          <span class="cron-fact-k">下次</span>
          <span class="cron-fact-v" title="${escapeHtml(lunarTag || nextClock)}">${escapeHtml(nextClock)}${item.enabled && !isCompleted ? ` · <span data-cron-cd="${escapeHtml(item.id)}">${fmtSec(item.remainSec)}</span>` : ""}${lunarTag ? ` · ${escapeHtml(lunarTag)}` : ""}</span>
        </div>
        <div class="cron-fact">
          <span class="cron-fact-k">末次</span>
          <span class="cron-fact-v ${lastTone}" title="${escapeHtml(item.lastRun)}">${escapeHtml(item.lastRun)}</span>
        </div>
      </div>
      ${item.pauseReason ? `<div class="px-badge warn">暂停原因 · ${escapeHtml(item.pauseReason)}</div>` : ""}
      <div class="cron-card-prompt"><span class="cron-card-prompt-text ${isSelected ? "" : "is-clamped"}">${escapeHtml(item.prompt)}</span></div>
      ${runsHTML}
      <div class="cron-card-foot">
        <span class="cron-card-rrule" title="${escapeHtml(ruleCodeText)}">${escapeHtml(ruleCodeText)}</span>
        <div class="cron-card-actions">
          <button type="button" class="px-btn sm ${item.receipt ? "accent" : ""}" data-run-s="${escapeHtml(item.id)}">立即运行</button>
          ${isCompleted ? `<button type="button" class="px-btn sm" data-cron-clone="${escapeHtml(item.id)}">复用新建</button>` : `<button type="button" class="px-btn sm" data-cron-edit="${escapeHtml(item.id)}">编辑</button>`}
          <button type="button" class="px-btn sm danger" data-cron-del="${escapeHtml(item.id)}">${armedDeleteId === item.id ? "确认删除" : "删除"}</button>
        </div>
      </div>
    </article>`;
}

function renderComposeFieldsHTML(): string {
  const mode = composeDraft.mode;
  const lunar = isLunarMode(mode);
  const showTime = mode === "daily" || mode === "weekly" || mode === "monthly" || lunar;
  const { preview } = buildRuleAndPreview();

  const monthOpts = LUNAR_MONTH_NAMES.map(
    (name, idx) => `<option value="${idx + 1}" ${composeDraft.lunarMonth === idx + 1 ? "selected" : ""}>${name}月</option>`,
  ).join("");
  const dayOpts = LUNAR_DAY_NAMES.map(
    (name, idx) => `<option value="${idx + 1}" ${composeDraft.lunarDay === idx + 1 ? "selected" : ""}>${name}</option>`,
  ).join("");

  return `
    <div class="cron-form-grid">
      <input class="px-input" id="cron-new-name" value="${escapeHtml(composeDraft.name)}" placeholder="任务名称…" required>
      <select class="px-select" id="cron-new-kind" aria-label="周期类型">
        ${KIND_OPTIONS.map(([key, label]) => `<option value="${key}" ${mode === key ? "selected" : ""}>${label}</option>`).join("")}
      </select>
      ${
        showTime
          ? `<input class="px-input" id="cron-new-time" type="time" value="${escapeHtml(composeDraft.time)}" aria-label="触发时间">`
          : mode === "interval"
            ? `<input class="px-input" id="cron-new-interval" type="number" min="5" value="${composeDraft.intervalMinutes}" placeholder="间隔分钟 (>=5)" aria-label="间隔分钟">`
            : mode === "at"
              ? `<input class="px-input" id="cron-new-at" value="${escapeHtml(composeDraft.atValue)}" placeholder="YYYY-MM-DD HH:mm (北京)" aria-label="触发时间">`
              : `<input class="px-input" id="cron-new-rule" value="${escapeHtml(composeDraft.custom)}" placeholder="FREQ=DAILY;BYHOUR=8;BYMINUTE=30">`
      }
    </div>
    ${
      mode === "weekly"
        ? `<div class="cron-subfields" id="cron-weekdays-wrap">
            ${WEEKDAYS.map(
              ([code, label]) =>
                `<label class="cron-check"><input type="checkbox" value="${code}" ${composeDraft.days.includes(code) ? "checked" : ""}><span>周${label}</span></label>`,
            ).join("")}
          </div>`
        : ""
    }
    ${
      mode === "monthly"
        ? `<div class="cron-subfields">
            <label class="cron-inline-field"><span>每月日期</span><input class="px-input" id="cron-new-monthday" type="number" min="-31" max="31" value="${composeDraft.monthDay}"></label>
          </div>`
        : ""
    }
    ${
      lunar
        ? `<div class="cron-subfields cron-lunar-row">
            ${
              mode === "lunar_once"
                ? `<label class="cron-inline-field"><span>农历年</span><input class="px-input" id="cron-lunar-year" type="number" min="${MIN_LUNAR_YEAR}" max="${MAX_LUNAR_YEAR}" value="${composeDraft.lunarYear}"></label>`
                : ""
            }
            ${
              mode === "lunar_yearly" || mode === "lunar_once"
                ? `<label class="cron-inline-field"><span>农历月</span><select class="px-select" id="cron-lunar-month">${monthOpts}</select></label>`
                : ""
            }
            <label class="cron-inline-field"><span>农历日</span><select class="px-select" id="cron-lunar-day">${dayOpts}</select></label>
            ${
              mode === "lunar_yearly" || mode === "lunar_monthly"
                ? `<label class="cron-inline-field"><span>闰月策略</span><select class="px-select" id="cron-lunar-leap">
                    <option value="skip" ${composeDraft.lunarLeap === "skip" ? "selected" : ""}>跳过闰月</option>
                    <option value="include" ${composeDraft.lunarLeap === "include" ? "selected" : ""}>包含闰月</option>
                    ${mode === "lunar_yearly" ? `<option value="only" ${composeDraft.lunarLeap === "only" ? "selected" : ""}>仅闰月</option>` : ""}
                  </select></label>`
                : ""
            }
            ${
              mode === "lunar_once"
                ? `<label class="cron-check"><input id="cron-lunar-isleap" type="checkbox" ${composeDraft.lunarIsLeap ? "checked" : ""}><span>按闰月触发</span></label>`
                : ""
            }
          </div>`
        : ""
    }
    <div id="cron-preview" class="cron-preview">${escapeHtml(preview)}</div>
    ${composeDraft.error ? `<div id="cron-error" class="cron-error" role="alert">${escapeHtml(composeDraft.error)}</div>` : ""}`;
}

export function renderCron(el: HTMLElement, state: D7State, ctx: ModCtx): ModuleCommandMutator {
  const cr = state.cron;
  const queryLower = cr.query.trim().toLowerCase();
  const filtered = cr.schedules.filter((item) => {
    if (cr.filter === "active" && !item.enabled) return false;
    if (cr.filter === "paused" && item.enabled) return false;
    if (
      queryLower &&
      !item.name.toLowerCase().includes(queryLower) &&
      !item.prompt.toLowerCase().includes(queryLower) &&
      !item.rrule.toLowerCase().includes(queryLower) &&
      !item.ruleLabel.toLowerCase().includes(queryLower)
    ) {
      return false;
    }
    return true;
  });

  const enabledList = cr.schedules.filter((item) => item.enabled);
  const pausedCount = cr.schedules.length - enabledList.length;
  const nextWake = enabledList.slice().sort((left, right) => left.remainSec - right.remainSec)[0] || null;
  const totalFailures = cr.schedules.reduce((sum, item) => sum + (item.failures ?? 0), 0);
  const activeSchedule = filtered.find((item) => item.id === cr.selectedId) || filtered[0] || null;
  const nightlyOn = state.diag.opsSettings.consolidateNightly;
  const { html: circadianHTML } = renderCircadianTimelineHTML(enabledList, nextWake, activeSchedule?.id ?? null);

  const nextWakeMetricHTML = `
    <div class="fs-hero-metric">
      <span class="fs-stat-lbl">下次唤醒</span>
      <span class="fs-stat-big ${nextWake ? "amber" : ""}" ${nextWake ? `data-cron-cd="${escapeHtml(nextWake.id)}"` : ""}>${nextWake ? fmtSec(nextWake.remainSec) : "—"}</span>
      <span class="fs-stat-sub">${nextWake ? `${escapeHtml(nextWake.name)} · ${escapeHtml(formatNextFireClock(nextWake.nextFireAt, true, nextWake.status))}` : "当前无活跃调度"}</span>
    </div>`;

  const cardsHTML =
    filtered.length > 0
      ? filtered.map((item) => renderScheduleCardHTML(item, activeSchedule?.id === item.id, cr.armedDeleteId)).join("")
      : `<div class="cron-empty-span">${emptyPlateHTML(
          "NO_SCHEDULE",
          cr.schedules.length === 0 ? "暂无定时任务" : "无匹配定时任务",
          cr.schedules.length === 0 ? "展开下方「+ 新建任务」创建 ScheduleDO 定时调度" : "调整筛选条件或清空搜索关键词",
        )}</div>`;

  setHtml(
    el,
    `
    ${stageHeaderHTML("cron", state)}
    <section class="fs-hero cron-focal-hero m-stagger" style="--row-i:1">
      <div class="cron-focal-top">
        <div class="fs-hero-metrics">
          ${nextWakeMetricHTML}
          ${fsHeroMetricHTML("活跃调度", `${enabledList.length}/${cr.schedules.length}`, pausedCount > 0 ? `${pausedCount} 已暂停` : "全部在线", enabledList.length > 0 ? "accent" : "")}
          ${fsHeroMetricHTML("累计异常", String(totalFailures), totalFailures > 0 ? "存在失败调度" : "运行正常", totalFailures > 0 ? "err" : "")}
        </div>
        <div class="cron-focal-controls">
          <div class="px-seg">
            ${([["all", "全部"], ["active", "启用"], ["paused", "暂停"]] as const)
              .map(([key, label]) => `<button type="button" class="px-seg-btn ${cr.filter === key ? "is-on" : ""}" data-cr-f="${key}">${label}</button>`)
              .join("")}
          </div>
          <input type="search" class="px-input cron-search" id="cr-q" value="${escapeHtml(cr.query)}" placeholder="搜索任务…">
        </div>
      </div>
      ${circadianHTML}
    </section>
    <div class="fs-canvas m-stagger" style="--row-i:2">
      <div class="fs-split is-equal cron-cards-grid">
        ${cardsHTML}
      </div>
      <details class="fs-drawer" id="cron-compose-drawer" ${cr.composeOpen ? "open" : ""}>
        <summary>${composeDraft.editingId ? `编辑任务 · ${escapeHtml(composeDraft.name)}` : "+ 新建任务"}</summary>
        <div class="fs-drawer-body">
          <div class="cron-preset-row">
            ${PRESETS.map(
              (preset, idx) =>
                `<button type="button" class="px-btn sm" data-cron-preset="${idx}">${escapeHtml(preset.label)}</button>`,
            ).join("")}
          </div>
          <form id="cron-add-form" class="cron-form">
            ${renderComposeFieldsHTML()}
            <div class="cron-form-foot">
              <input class="px-input" style="flex:1 1 260px" id="cron-new-prompt" value="${escapeHtml(composeDraft.prompt)}" placeholder="执行指令（到点唤醒时发给 Joule）…" required>
              <div class="m-row-right">
                ${composeDraft.editingId ? `<button type="button" class="px-btn sm" id="cron-cancel-edit">取消编辑</button>` : ""}
                <button type="submit" class="px-btn sm accent" id="cron-submit-btn">${composeDraft.editingId ? "保存修改" : "创建任务"}</button>
              </div>
            </div>
          </form>
        </div>
      </details>
      <div class="cron-sys-strip">
        <span class="cron-sys-items">
          <span class="cron-sys-item"><span class="p-pip"></span><span>系统时钟</span></span>
          <span class="cron-sys-item"><code>*/5 * * * *</code><span>ScheduleDO 心跳与事件轮询</span></span>
          <span class="cron-sys-item"><code>30 19 * * *</code><span>UTC 19:30 / 北京 03:30 夜间记忆整理 (${nightlyOn ? "启用" : "关闭"})</span></span>
        </span>
        <span>wrangler.jsonc · 只读</span>
      </div>
    </div>
    ${stageJouleFootHTML("cron", [{ label: "周五周报", prompt: "加周五周报任务", reply: "已向 ScheduleDO 入队「每周五周报」", action: "add_friday" }], ctx.replies)}`,
  );

  const refreshPreview = () => {
    const previewEl = el.querySelector<HTMLElement>("#cron-preview");
    if (!previewEl) return;
    previewEl.textContent = buildRuleAndPreview().preview;
  };

  el.querySelectorAll<HTMLElement>("[data-cr-f]").forEach((filterEl) =>
    filterEl.addEventListener("click", () => {
      cr.filter = filterEl.dataset.crF as D7State["cron"]["filter"];
      ctx.refresh();
    }),
  );

  el.querySelector<HTMLInputElement>("#cr-q")?.addEventListener("input", (event) => {
    cr.query = (event.target as HTMLInputElement).value;
    ctx.refresh();
  });

  el.querySelector<HTMLDetailsElement>("#cron-compose-drawer")?.addEventListener("toggle", (event) => {
    cr.composeOpen = (event.currentTarget as HTMLDetailsElement).open;
  });

  el.querySelectorAll<HTMLElement>("[data-cron-open]").forEach((cardEl) =>
    cardEl.addEventListener("click", (event) => {
      if ((event.target as Element).closest("button")) return;
      cr.selectedId = cardEl.dataset.cronOpen!;
      cr.armedDeleteId = null;
      ctx.refresh();
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-tog-s]").forEach((togEl) =>
    togEl.addEventListener("click", () => {
      const target = cr.schedules.find((entry) => entry.id === togEl.dataset.togS);
      if (target) void ctx.sync.scheduleAction(target.id, target.enabled ? "pause" : "resume");
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-run-s]").forEach((runEl) =>
    runEl.addEventListener("click", () => void ctx.sync.scheduleAction(runEl.dataset.runS!, "run-now")),
  );

  el.querySelectorAll<HTMLElement>("[data-cron-del]").forEach((delEl) =>
    delEl.addEventListener("click", () => {
      const id = delEl.dataset.cronDel!;
      if (cr.armedDeleteId !== id) {
        cr.armedDeleteId = id;
        ctx.refresh();
        return;
      }
      void ctx.sync.scheduleAction(id, "delete");
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-cron-edit]").forEach((editEl) =>
    editEl.addEventListener("click", () => {
      const source = cr.schedules.find((entry) => entry.id === editEl.dataset.cronEdit);
      if (!source) return;
      loadDraftFromSchedule(source, false);
      cr.composeOpen = true;
      ctx.refresh();
      el.querySelector<HTMLInputElement>("#cron-new-name")?.focus();
    }),
  );

  el.querySelectorAll<HTMLElement>("[data-cron-clone]").forEach((cloneEl) =>
    cloneEl.addEventListener("click", () => {
      const source = cr.schedules.find((entry) => entry.id === cloneEl.dataset.cronClone);
      if (!source) return;
      loadDraftFromSchedule(source, true);
      cr.composeOpen = true;
      ctx.refresh();
      el.querySelector<HTMLInputElement>("#cron-new-name")?.focus();
    }),
  );

  el.querySelector("#cron-cancel-edit")?.addEventListener("click", () => {
    resetComposeDraft();
    ctx.refresh();
  });

  el.querySelectorAll<HTMLElement>("[data-cron-preset]").forEach((presetEl) =>
    presetEl.addEventListener("click", () => {
      const preset = PRESETS[Number(presetEl.dataset.cronPreset)];
      if (!preset) return;
      composeDraft.mode = preset.mode;
      composeDraft.time = preset.time;
      if (preset.days) composeDraft.days = [...preset.days];
      if (preset.monthDay !== undefined) composeDraft.monthDay = preset.monthDay;
      if (preset.intervalMinutes !== undefined) composeDraft.intervalMinutes = preset.intervalMinutes;
      if (preset.lunarMonth !== undefined) composeDraft.lunarMonth = preset.lunarMonth;
      if (preset.lunarDay !== undefined) composeDraft.lunarDay = preset.lunarDay;
      if (preset.lunarLeap !== undefined) composeDraft.lunarLeap = preset.lunarLeap;
      if (!composeDraft.name.trim()) composeDraft.name = preset.defaultName;
      if (!composeDraft.prompt.trim()) composeDraft.prompt = preset.defaultPrompt;
      composeDraft.error = "";
      cr.composeOpen = true;
      ctx.refresh();
    }),
  );

  el.querySelector<HTMLInputElement>("#cron-new-name")?.addEventListener("input", (event) => {
    composeDraft.name = (event.target as HTMLInputElement).value;
  });
  el.querySelector<HTMLSelectElement>("#cron-new-kind")?.addEventListener("change", (event) => {
    composeDraft.mode = (event.target as HTMLSelectElement).value as SchedulePresetMode;
    if (composeDraft.mode === "lunar_monthly" && composeDraft.lunarLeap === "only") {
      composeDraft.lunarLeap = "include";
    }
    composeDraft.error = "";
    ctx.refresh();
  });
  el.querySelector<HTMLInputElement>("#cron-new-time")?.addEventListener("input", (event) => {
    composeDraft.time = (event.target as HTMLInputElement).value;
    refreshPreview();
  });
  el.querySelector<HTMLInputElement>("#cron-new-interval")?.addEventListener("input", (event) => {
    composeDraft.intervalMinutes = Number((event.target as HTMLInputElement).value) || 5;
    refreshPreview();
  });
  el.querySelector<HTMLInputElement>("#cron-new-at")?.addEventListener("input", (event) => {
    composeDraft.atValue = (event.target as HTMLInputElement).value;
    refreshPreview();
  });
  el.querySelector<HTMLInputElement>("#cron-new-rule")?.addEventListener("input", (event) => {
    composeDraft.custom = (event.target as HTMLInputElement).value;
    refreshPreview();
  });
  el.querySelector<HTMLInputElement>("#cron-new-monthday")?.addEventListener("input", (event) => {
    composeDraft.monthDay = Number((event.target as HTMLInputElement).value) || 1;
    refreshPreview();
  });
  el.querySelectorAll<HTMLInputElement>("#cron-weekdays-wrap input[type=checkbox]").forEach((cb) =>
    cb.addEventListener("change", () => {
      composeDraft.days = Array.from(el.querySelectorAll<HTMLInputElement>("#cron-weekdays-wrap input:checked")).map(
        (b) => b.value as WeekdayCode,
      );
      refreshPreview();
    }),
  );
  el.querySelector<HTMLInputElement>("#cron-lunar-year")?.addEventListener("input", (event) => {
    composeDraft.lunarYear = Number((event.target as HTMLInputElement).value) || defaultLunarYear();
    refreshPreview();
  });
  el.querySelector<HTMLSelectElement>("#cron-lunar-month")?.addEventListener("change", (event) => {
    composeDraft.lunarMonth = Number((event.target as HTMLSelectElement).value) || 1;
    refreshPreview();
  });
  el.querySelector<HTMLSelectElement>("#cron-lunar-day")?.addEventListener("change", (event) => {
    composeDraft.lunarDay = Number((event.target as HTMLSelectElement).value) || 1;
    refreshPreview();
  });
  el.querySelector<HTMLSelectElement>("#cron-lunar-leap")?.addEventListener("change", (event) => {
    const val = (event.target as HTMLSelectElement).value;
    composeDraft.lunarLeap = val === "include" || val === "only" ? val : "skip";
    refreshPreview();
  });
  el.querySelector<HTMLInputElement>("#cron-lunar-isleap")?.addEventListener("change", (event) => {
    composeDraft.lunarIsLeap = (event.target as HTMLInputElement).checked;
    refreshPreview();
  });
  el.querySelector<HTMLInputElement>("#cron-new-prompt")?.addEventListener("input", (event) => {
    composeDraft.prompt = (event.target as HTMLInputElement).value;
  });

  el.querySelector("#cron-add-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = composeDraft.name.trim();
    const prompt = composeDraft.prompt.trim();
    if (!name || !prompt) return;
    const built = buildRuleAndPreview();
    if (!built.rule) {
      composeDraft.error = built.error || built.preview;
      ctx.refresh();
      return;
    }
    composeDraft.error = "";
    const editingId = composeDraft.editingId;
    const prevIds = new Set(cr.schedules.map((item) => item.id));
    const req = editingId
      ? ctx.sync.updateSchedule(editingId, { name, prompt, rule: built.rule })
      : ctx.sync.createSchedule({ name, prompt, rule: built.rule });

    void req.then((ok) => {
      if (!ok) return;
      const created = editingId
        ? cr.schedules.find((item) => item.id === editingId)
        : cr.schedules.find((item) => !prevIds.has(item.id));
      resetComposeDraft();
      if (created) cr.selectedId = created.id;
      cr.composeOpen = false;
      cr.armedDeleteId = null;
      ctx.refresh();
    });
  });

  return (cmd) => {
    if (cmd === "add_friday" || cmd.includes("周五")) {
      void ctx.sync.createSchedule({ name: "每周五周报", kind: "weekly", expr: "每周五 18:00", prompt: "汇总本周 PR 与待办进展" });
      return "已创建「每周五周报」";
    }
    return undefined;
  };
}
