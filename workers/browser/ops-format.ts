export const SHANGHAI_OFFSET_MS = 8 * 3600_000;

export const EVENT_KIND_LABEL: Record<string, string> = {
  mcp_call: "MCP 调用",
  mcp_catalog: "MCP 目录",
  mcp_management: "MCP 管理",
  memory_extract: "记忆抽取",
  memory_write: "记忆写入",
  cloudflare_management: "Cloudflare 管理",
  web_search: "联网搜索",
  generate_image: "图像生成",
  reply_guard: "防漏发兜底",
  coding_exec: "沙箱命令",
  coding_read: "工作区读文件",
  coding_write: "工作区写文件",
  coding_edit: "工作区改文件",
  cua_pairing: "设备配对",
};

export const SOURCE_PAUSE_LABEL: Record<string, string> = {
  manual: "手动暂停",
  turn_failures: "连续 3 次事件回合失败",
};

export const GITHUB_STATE_LABEL: Record<string, readonly [string, string]> = {
  held: ["暂存待合并", "warn"],
  queued: ["排队执行", "warn"],
  enqueued: ["已入队", "warn"],
  started: ["执行中", "warn"],
  finished: ["已结束", "ok"],
  suppressed: ["已抑制", "neutral"],
  rejected: ["已拒收", "bad"],
};

export const GITHUB_OUTCOME_TONE: Record<string, string> = {
  sent: "ok",
  silent: "neutral",
  failed: "bad",
};

export const GITHUB_OUTCOME_LABEL: Record<string, string> = {
  sent: "已送达",
  silent: "静默处理",
  failed: "处理失败",
};

const WEEKDAY_ORDER = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type WeekdayCode = typeof WEEKDAY_ORDER[number];
const WEEKDAY_ZH: Record<string, string> = {
  MO: "一", TU: "二", WE: "三", TH: "四", FR: "五", SA: "六", SU: "日",
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatClock(hour?: string, minute?: string): string | null {
  if (hour === undefined && minute === undefined) return "";
  if (hour === undefined || !/^\d{1,2}$/.test(hour)) return null;
  const h = Number(hour);
  if (h > 23) return null;
  if (minute !== undefined && !/^\d{1,2}$/.test(minute)) return null;
  const m = minute === undefined ? 0 : Number(minute);
  if (m > 59) return null;
  return ` ${pad2(h)}:${pad2(m)}`;
}

function formatByDay(raw: string): string | null {
  const days = raw.split(",").map(s => s.trim()).filter(Boolean);
  if (!days.length || days.some(d => !(d in WEEKDAY_ZH))) return null;
  const sorted = [...new Set(days)].sort((a, b) => WEEKDAY_ORDER.indexOf(a as WeekdayCode) - WEEKDAY_ORDER.indexOf(b as WeekdayCode));
  if (sorted.join(",") === "MO,TU,WE,TH,FR") return "每个工作日";
  if (sorted.join(",") === "SA,SU") return "每周末";
  return "每周" + sorted.map(d => WEEKDAY_ZH[d]).join("、");
}

/** 将常见 RRULE 译为中文可读描述，无法无损简化时回退原始规则。 */
export function formatRruleZh(rrule: string): string {
  const trimmed = rrule.trim();
  if (!trimmed) return trimmed;
  const parts = trimmed.split(";").map(p => p.split("=") as [string, string]);
  if (parts.some(([k, v]) => !k || v === undefined)) return trimmed;
  const map = Object.fromEntries(parts);
  const freq = map.FREQ;
  if (!freq) return trimmed;
  const interval = map.INTERVAL ? Number(map.INTERVAL) : 1;
  if (!Number.isInteger(interval) || interval < 1) return trimmed;

  const knownKeys = new Set(["FREQ", "INTERVAL", "BYHOUR", "BYMINUTE", "BYSECOND", "BYDAY", "BYMONTHDAY", "COUNT", "UNTIL"]);
  if (Object.keys(map).some(k => !knownKeys.has(k))) return trimmed;
  if (map.BYSECOND !== undefined && map.BYSECOND !== "0") return trimmed;

  const clock = formatClock(map.BYHOUR, map.BYMINUTE);
  let base = "";
  if (freq === "DAILY" && !map.BYDAY && !map.BYMONTHDAY) {
    if (clock === null) return trimmed;
    base = (interval === 1 ? "每天" : `每 ${interval} 天`) + clock;
  } else if (freq === "WEEKLY" && !map.BYMONTHDAY) {
    if (clock === null) return trimmed;
    if (map.BYDAY) {
      const label = formatByDay(map.BYDAY);
      if (!label) return trimmed;
      base = (interval === 1 ? label : `每 ${interval} 周（${label.replace(/^每周/, "周")}）`) + clock;
    } else {
      base = (interval === 1 ? "每周" : `每 ${interval} 周`) + clock;
    }
  } else if (freq === "MONTHLY" && !map.BYDAY) {
    if (clock === null) return trimmed;
    if (map.BYMONTHDAY && /^-?\d{1,2}$/.test(map.BYMONTHDAY)) {
      const d = Number(map.BYMONTHDAY);
      const dayText = d === -1 ? "最后 1 天" : d < 0 ? `倒数第 ${Math.abs(d)} 天` : `${d} 日`;
      base = (interval === 1 ? `每月 ${dayText}` : `每 ${interval} 个月 ${dayText}`) + clock;
    } else if (!map.BYMONTHDAY) {
      base = (interval === 1 ? "每月" : `每 ${interval} 个月`) + clock;
    } else {
      return trimmed;
    }
  } else if (freq === "HOURLY" && !map.BYDAY && !map.BYMONTHDAY && map.BYHOUR === undefined) {
    base = interval === 1 ? "每小时" : `每 ${interval} 小时`;
    if (map.BYMINUTE !== undefined) {
      if (!/^\d{1,2}$/.test(map.BYMINUTE) || Number(map.BYMINUTE) > 59) return trimmed;
      base += ` :${pad2(Number(map.BYMINUTE))}`;
    }
  } else if (freq === "MINUTELY" && !map.BYDAY && !map.BYMONTHDAY && !map.BYHOUR && !map.BYMINUTE) {
    base = `每 ${interval} 分钟`;
  } else {
    return trimmed;
  }

  if (map.COUNT && /^\d+$/.test(map.COUNT)) base += `（共 ${map.COUNT} 次）`;
  if (map.UNTIL && /^\d{8}T\d{6}Z$/.test(map.UNTIL)) {
    base += `（至 ${map.UNTIL.slice(0, 4)}-${map.UNTIL.slice(4, 6)}-${map.UNTIL.slice(6, 8)}）`;
  }
  return base;
}

export function formatRelativeTime(targetMs: number | null | undefined, now = Date.now()): string {
  if (!targetMs || targetMs <= now) return "";
  const diff = targetMs - now;
  if (diff < 60_000) return "1 分钟内";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours} 小时 ${remMins} 分后` : `${hours} 小时后`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时后` : `${days} 天后`;
}

export function parseBeijingInputToUtc(value: string): number | null {
  const normalized = value.trim().replace("T", " ");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(normalized)) return null;
  const year = Number(normalized.slice(0, 4));
  if (year < 1970 || year > 9998) return null;
  const wall = Date.parse(normalized.replace(" ", "T") + ":00.000Z");
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16).replace("T", " ") !== normalized) return null;
  return wall - SHANGHAI_OFFSET_MS;
}

export function formatUtcToBeijingInput(ms: number): string {
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 16);
}

export type SchedulePresetMode = "daily" | "weekly" | "monthly" | "interval" | "at" | "custom";
export type SchedulePreset = {
  mode: SchedulePresetMode;
  time: string;
  days: WeekdayCode[];
  monthDay: number;
  intervalMinutes: number;
  atValue: string;
  custom: string;
};

export function buildRruleFromPreset(input: Pick<SchedulePreset, "mode" | "time" | "days" | "monthDay" | "intervalMinutes" | "custom">): string | null {
  if (input.mode === "custom") {
    const clean = input.custom.trim().toUpperCase();
    return clean || null;
  }
  if (input.mode === "interval") {
    const mins = Math.trunc(input.intervalMinutes);
    if (!Number.isFinite(mins) || mins < 5) return null;
    return mins % 60 === 0 ? `FREQ=HOURLY;INTERVAL=${mins / 60}` : `FREQ=MINUTELY;INTERVAL=${mins}`;
  }
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(input.time.trim());
  if (!timeMatch) return null;
  const hour = Number(timeMatch[1]), minute = Number(timeMatch[2]);
  if (hour > 23 || minute > 59) return null;
  if (input.mode === "daily") return `FREQ=DAILY;BYHOUR=${hour};BYMINUTE=${minute}`;
  if (input.mode === "weekly") {
    const sorted = WEEKDAY_ORDER.filter(d => input.days.includes(d));
    if (!sorted.length) return null;
    return `FREQ=WEEKLY;BYDAY=${sorted.join(",")};BYHOUR=${hour};BYMINUTE=${minute}`;
  }
  if (input.mode === "monthly") {
    const d = Math.trunc(input.monthDay);
    if (!Number.isFinite(d) || d === 0 || d < -31 || d > 31) return null;
    return `FREQ=MONTHLY;BYMONTHDAY=${d};BYHOUR=${hour};BYMINUTE=${minute}`;
  }
  return null;
}

export function parseRruleToPreset(rrule: string): Partial<SchedulePreset> {
  const clean = rrule.trim();
  const parts = clean.split(";").map(p => p.split("=") as [string, string]);
  const map = Object.fromEntries(parts);
  const allowed = new Set(["FREQ", "INTERVAL", "BYHOUR", "BYMINUTE", "BYSECOND", "BYDAY", "BYMONTHDAY"]);
  if (!map.FREQ || Object.keys(map).some(k => !allowed.has(k)) || (map.BYSECOND !== undefined && map.BYSECOND !== "0") || (map.INTERVAL && map.INTERVAL !== "1" && map.FREQ !== "MINUTELY" && map.FREQ !== "HOURLY")) {
    return { mode: "custom", custom: clean };
  }
  let time: string | null = null;
  if (map.BYHOUR !== undefined && /^\d{1,2}$/.test(map.BYHOUR)) {
    const h = Number(map.BYHOUR);
    const minuteValid = map.BYMINUTE === undefined || (/^\d{1,2}$/.test(map.BYMINUTE) && Number(map.BYMINUTE) <= 59);
    if (h <= 23 && minuteValid) {
      const m = map.BYMINUTE === undefined ? 0 : Number(map.BYMINUTE);
      time = `${pad2(h)}:${pad2(m)}`;
    }
  }

  if (map.FREQ === "DAILY" && !map.BYDAY && !map.BYMONTHDAY && time) {
    return { mode: "daily", time };
  }
  if (map.FREQ === "WEEKLY" && map.BYDAY && !map.BYMONTHDAY && time) {
    const rawDays = map.BYDAY.split(",").filter(Boolean);
    if (rawDays.every((d): d is WeekdayCode => (WEEKDAY_ORDER as readonly string[]).includes(d))) {
      return { mode: "weekly", days: rawDays, time };
    }
  }
  if (map.FREQ === "MONTHLY" && !map.BYDAY && map.BYMONTHDAY && /^-?\d{1,2}$/.test(map.BYMONTHDAY) && time) {
    const d = Number(map.BYMONTHDAY);
    if (d !== 0 && d >= -31 && d <= 31) return { mode: "monthly", monthDay: d, time };
  }
  if (map.FREQ === "MINUTELY" && !map.BYHOUR && !map.BYMINUTE && !map.BYDAY && !map.BYMONTHDAY) {
    const interval = Number(map.INTERVAL || "1");
    if (Number.isInteger(interval) && interval >= 5) return { mode: "interval", intervalMinutes: interval };
  }
  if (map.FREQ === "HOURLY" && !map.BYHOUR && !map.BYMINUTE && !map.BYDAY && !map.BYMONTHDAY) {
    const interval = Number(map.INTERVAL || "1");
    if (Number.isInteger(interval) && interval >= 1) return { mode: "interval", intervalMinutes: interval * 60 };
  }
  return { mode: "custom", custom: clean };
}
