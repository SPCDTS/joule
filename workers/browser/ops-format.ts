import { formatLunarRuleZh, type LunarRule } from "../src/shared/lunar";

export { formatLunarRuleZh };
const SHANGHAI_OFFSET_MS = 8 * 3600_000;

export const EVENT_KIND_LABEL: Record<string, string> = {
  mcp_call: "MCP 调用", mcp_catalog: "MCP 目录", mcp_management: "MCP 管理",
  memory_extract: "记忆抽取", memory_recall: "记忆检索", memory_write: "记忆写入", memory_consolidate: "记忆整理", privacy_guard: "出站隐私安检", cloudflare_management: "Cloudflare 管理",
  web_search: "联网搜索", generate_image: "图像生成", reply_guard: "防漏发兜底",
  coding_exec: "沙箱命令", coding_read: "工作区读文件", coding_write: "工作区写文件",
  coding_edit: "工作区改文件", cua_pairing: "设备配对",
};

export const SOURCE_PAUSE_LABEL: Record<string, string> = { manual: "手动暂停", turn_failures: "连续 3 次事件回合失败" };
export const GITHUB_STATE_LABEL: Record<string, readonly [string, string]> = {
  held: ["暂存待合并", "warn"], queued: ["排队执行", "warn"], enqueued: ["已入队", "warn"],
  started: ["执行中", "warn"], finished: ["已结束", "ok"], suppressed: ["已抑制", "neutral"], rejected: ["已拒收", "bad"],
};
export const GITHUB_OUTCOME_TONE: Record<string, string> = { sent: "ok", silent: "neutral", failed: "bad" };
export const GITHUB_OUTCOME_LABEL: Record<string, string> = { sent: "已送达", silent: "静默处理", failed: "处理失败" };

const WEEKDAY_ORDER = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type WeekdayCode = typeof WEEKDAY_ORDER[number];
const WEEKDAY_ZH: Record<string, string> = { MO: "一", TU: "二", WE: "三", TH: "四", FR: "五", SA: "六", SU: "日" };
const pad2 = (n: number) => String(n).padStart(2, "0");

function formatClock(hour?: string, minute?: string): string | null {
  if (hour === undefined && minute === undefined) return "";
  if (hour === undefined || !/^\d{1,2}$/.test(hour)) return null;
  const h = Number(hour);
  if (h > 23) return null;
  if (minute !== undefined && !/^\d{1,2}$/.test(minute)) return null;
  const m = minute === undefined ? 0 : Number(minute);
  return m > 59 ? null : ` ${pad2(h)}:${pad2(m)}`;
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
  const freq = map.FREQ, interval = map.INTERVAL ? Number(map.INTERVAL) : 1;
  if (!freq || !Number.isInteger(interval) || interval < 1) return trimmed;
  const known = new Set(["FREQ", "INTERVAL", "BYHOUR", "BYMINUTE", "BYSECOND", "BYDAY", "BYMONTHDAY", "COUNT", "UNTIL"]);
  if (Object.keys(map).some(k => !known.has(k)) || (map.BYSECOND !== undefined && map.BYSECOND !== "0")) return trimmed;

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
    } else base = (interval === 1 ? "每周" : `每 ${interval} 周`) + clock;
  } else if (freq === "MONTHLY" && !map.BYDAY) {
    if (clock === null) return trimmed;
    if (map.BYMONTHDAY && /^-?\d{1,2}$/.test(map.BYMONTHDAY)) {
      const d = Number(map.BYMONTHDAY);
      const dayText = d === -1 ? "最后 1 天" : d < 0 ? `倒数第 ${Math.abs(d)} 天` : `${d} 日`;
      base = (interval === 1 ? `每月 ${dayText}` : `每 ${interval} 个月 ${dayText}`) + clock;
    } else if (!map.BYMONTHDAY) base = (interval === 1 ? "每月" : `每 ${interval} 个月`) + clock;
    else return trimmed;
  } else if (freq === "HOURLY" && !map.BYDAY && !map.BYMONTHDAY && map.BYHOUR === undefined) {
    base = interval === 1 ? "每小时" : `每 ${interval} 小时`;
    if (map.BYMINUTE !== undefined) {
      if (!/^\d{1,2}$/.test(map.BYMINUTE) || Number(map.BYMINUTE) > 59) return trimmed;
      base += ` :${pad2(Number(map.BYMINUTE))}`;
    }
  } else if (freq === "MINUTELY" && !map.BYDAY && !map.BYMONTHDAY && !map.BYHOUR && !map.BYMINUTE) {
    base = `每 ${interval} 分钟`;
  } else return trimmed;

  if (map.COUNT && /^\d+$/.test(map.COUNT)) base += `（共 ${map.COUNT} 次）`;
  if (map.UNTIL && /^\d{8}T\d{6}Z$/.test(map.UNTIL)) base += `（至 ${map.UNTIL.slice(0, 4)}-${map.UNTIL.slice(4, 6)}-${map.UNTIL.slice(6, 8)}）`;
  return base;
}

export function formatRelativeTime(targetMs: number | null | undefined, now = Date.now()): string {
  if (!targetMs || targetMs <= now) return "";
  const diff = targetMs - now;
  if (diff < 60_000) return "1 分钟内";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后`;
  const hours = Math.floor(mins / 60), remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours} 小时 ${remMins} 分后` : `${hours} 小时后`;
  const days = Math.floor(hours / 24), remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时后` : `${days} 天后`;
}

export function parseBeijingInputToUtc(value: string): number | null {
  const norm = value.trim().replace("T", " ");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(norm)) return null;
  const year = Number(norm.slice(0, 4));
  if (year < 1970 || year > 9998) return null;
  const wall = Date.parse(norm.replace(" ", "T") + ":00.000Z");
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16).replace("T", " ") !== norm) return null;
  return wall - SHANGHAI_OFFSET_MS;
}

export function formatScheduleRuleZh(
  rule: { kind: "rrule"; rrule: string } | { kind: "at"; at: number } | LunarRule,
  formatAt: (ms: number) => string,
): string {
  if (rule.kind === "rrule") return formatRruleZh(rule.rrule);
  if (rule.kind === "lunar") return formatLunarRuleZh(rule);
  return "一次性 · " + formatAt(rule.at);
}

export const formatUtcToBeijingInput = (ms: number) => new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 16);

export type SchedulePresetMode = "daily" | "weekly" | "monthly" | "interval" | "at" | "lunar_yearly" | "lunar_monthly" | "lunar_once" | "custom";
type SchedulePreset = { mode: SchedulePresetMode; time: string; days: WeekdayCode[]; monthDay: number; intervalMinutes: number; atValue: string; custom: string };

export function buildRruleFromPreset(input: Pick<SchedulePreset, "mode" | "time" | "days" | "monthDay" | "intervalMinutes" | "custom">): string | null {
  if (input.mode === "custom") return input.custom.trim().toUpperCase() || null;
  if (input.mode === "interval") {
    const mins = Math.trunc(input.intervalMinutes);
    if (!Number.isFinite(mins) || mins < 5) return null;
    return mins % 60 === 0 ? `FREQ=HOURLY;INTERVAL=${mins / 60}` : `FREQ=MINUTELY;INTERVAL=${mins}`;
  }
  const m = /^(\d{2}):(\d{2})$/.exec(input.time.trim());
  if (!m) return null;
  const hour = Number(m[1]), minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  if (input.mode === "daily") return `FREQ=DAILY;BYHOUR=${hour};BYMINUTE=${minute}`;
  if (input.mode === "weekly") {
    const sorted = WEEKDAY_ORDER.filter(d => input.days.includes(d));
    return sorted.length ? `FREQ=WEEKLY;BYDAY=${sorted.join(",")};BYHOUR=${hour};BYMINUTE=${minute}` : null;
  }
  if (input.mode === "monthly") {
    const d = Math.trunc(input.monthDay);
    return Number.isFinite(d) && d !== 0 && d >= -31 && d <= 31 ? `FREQ=MONTHLY;BYMONTHDAY=${d};BYHOUR=${hour};BYMINUTE=${minute}` : null;
  }
  return null;
}

export function parseRruleToPreset(rrule: string): Partial<SchedulePreset> {
  const clean = rrule.trim(), map = Object.fromEntries(clean.split(";").map(p => p.split("=") as [string, string]));
  const allowed = new Set(["FREQ", "INTERVAL", "BYHOUR", "BYMINUTE", "BYSECOND", "BYDAY", "BYMONTHDAY"]);
  if (!map.FREQ || Object.keys(map).some(k => !allowed.has(k)) || (map.BYSECOND !== undefined && map.BYSECOND !== "0")
    || (map.INTERVAL && map.INTERVAL !== "1" && map.FREQ !== "MINUTELY" && map.FREQ !== "HOURLY")) return { mode: "custom", custom: clean };
  let time: string | null = null;
  if (map.BYHOUR !== undefined && /^\d{1,2}$/.test(map.BYHOUR)) {
    const h = Number(map.BYHOUR), mOk = map.BYMINUTE === undefined || (/^\d{1,2}$/.test(map.BYMINUTE) && Number(map.BYMINUTE) <= 59);
    if (h <= 23 && mOk) time = `${pad2(h)}:${pad2(map.BYMINUTE === undefined ? 0 : Number(map.BYMINUTE))}`;
  }
  if (map.FREQ === "DAILY" && !map.BYDAY && !map.BYMONTHDAY && time) return { mode: "daily", time };
  if (map.FREQ === "WEEKLY" && map.BYDAY && !map.BYMONTHDAY && time) {
    const days = map.BYDAY.split(",").filter(Boolean);
    if (days.every((d): d is WeekdayCode => (WEEKDAY_ORDER as readonly string[]).includes(d))) return { mode: "weekly", days, time };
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

function escapeSingleQuoted(raw: string, style: "ps" | "sh"): string {
  return style === "ps" ? raw.replace(/'/g, "''") : raw.replace(/'/g, "'\\''");
}

/** 生成跨平台 Cua 桌面配对一次性命令，确保 Windows 与 macOS 均传入必需的 Origin 与 Ticket。 */
export function formatCuaPairingCommand(platform: "mac" | "win", origin: string, ticket: string): string {
  if (platform === "win") {
    const psOrigin = escapeSingleQuoted(origin, "ps");
    const psTicket = escapeSingleQuoted(ticket, "ps");
    return `$p = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + '.ps1'); try { Invoke-WebRequest -ErrorAction Stop -UseBasicParsing '${psOrigin}/cua/join/windows.ps1' -OutFile $p; & $p -Origin '${psOrigin}' -Ticket '${psTicket}' } finally { Remove-Item -LiteralPath $p -ErrorAction SilentlyContinue }`;
  }
  const shOrigin = escapeSingleQuoted(origin, "sh");
  const shTicket = escapeSingleQuoted(ticket, "sh");
  return `(p=$(mktemp) || exit 1; trap 'rm -f "$p"' EXIT; curl -fsS '${shOrigin}/cua/join/mac.sh' -o "$p" && /bin/bash "$p" '${shOrigin}' '${shTicket}')`;
}
