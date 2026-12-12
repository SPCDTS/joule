/**
 * 1900-2150 年中国农历（GB/T 33661-2017）零依赖压缩查表与北京时间换算工具。
 * 前后端（Workers 与 Browser SPA）共用。
 *
 * 每年编码为 23-bit 无符号整数：
 * - bit 0..3: leapMonth（0 表示无闰月，1..12 表示闰几月）
 * - bit 4..16: 该年按时间顺序 12/13 个月的天数掩码（1 = 30 天，0 = 29 天）
 * - bit 17..22: 该农历年正月初一相对公历该年 1 月 1 日的 0-based 天数偏移
 */

const DAY_MS = 86_400_000;
const BJ_OFFSET_MS = 8 * 3_600_000;
const TABLE_BASE_YEAR = 1900;
export const MIN_LUNAR_YEAR = 1901;
export const MAX_LUNAR_YEAR = 2150;

const LUNAR_YEAR_DATA = [
  0x3d6d28, 0x627520, 0x4cea50, 0x3964a5, 0x5c64b0, 0x44a9b0, 0x315564, 0x5656a0, 0x40b590, 0x2b7522,
  0x507520, 0x3bb256, 0x60b250, 0x48a4b0, 0x334ab5, 0x582ad0, 0x4256b0, 0x2cb692, 0x52da90, 0x3fd927,
  0x64e920, 0x4cd250, 0x37a4d5, 0x5ca560, 0x462b60, 0x2f5b54, 0x566d40, 0x40ea90, 0x2de922, 0x50e920,
  0x3ad266, 0x5e52b0, 0x48a570, 0x332b65, 0x58b5a0, 0x446d40, 0x2eec93, 0x527490, 0x3d6937, 0x62a930,
  0x4c52b0, 0x34a5b6, 0x5aaad0, 0x4656a0, 0x31b554, 0x56ba40, 0x40b490, 0x2ba932, 0x50a950, 0x3952d7,
  0x5e5360, 0x48aad0, 0x355aa5, 0x585b20, 0x42da50, 0x2fd4a3, 0x54d4a0, 0x3ca958, 0x60a970, 0x4c5560,
  0x36ab56, 0x5aad50, 0x466d20, 0x30ea54, 0x56ea50, 0x4064a0, 0x28c973, 0x4ea9b0, 0x3b55a7, 0x5e56a0,
  0x48b690, 0x357525, 0x5ab520, 0x42b250, 0x2d64b4, 0x52a4b0, 0x3d4ab8, 0x602ad0, 0x4a56d0, 0x36b696,
  0x5cda90, 0x46d920, 0x31d254, 0x56d250, 0x41a4da, 0x64a560, 0x4e2b60, 0x385b56, 0x5e6d50, 0x48ea90,
  0x35e925, 0x5ae920, 0x44d260, 0x2ca563, 0x50a570, 0x3d4d68, 0x6235a0, 0x4a6d50, 0x376c95, 0x5c7490,
  0x466930, 0x2f52b4, 0x5452b0, 0x3ea5b0, 0x2b55a2, 0x4e56a0, 0x39b557, 0x60ba40, 0x4ab490, 0x33a935,
  0x58a950, 0x4252d0, 0x2caad4, 0x50ab50, 0x3d5aa9, 0x625d20, 0x4cda50, 0x37d4a6, 0x5cd4a0, 0x46c950,
  0x3152e4, 0x545560, 0x3eab50, 0x2b5b22, 0x506d20, 0x38ea56, 0x5e7250, 0x4864b0, 0x32c975, 0x56cab0,
  0x4255a0, 0x2cad63, 0x52b690, 0x3d752b, 0x62b520, 0x4cb250, 0x37a4b6, 0x5aa4b0, 0x444ab0, 0x2e55b5,
  0x545ad0, 0x3eb6a0, 0x2bb522, 0x50d920, 0x3bd257, 0x5ed250, 0x48a550, 0x334ad5, 0x584b60, 0x405b50,
  0x2cdaa3, 0x52ec90, 0x3fe928, 0x62e920, 0x4cd260, 0x36a566, 0x5aa570, 0x444d60, 0x2e6d54, 0x547550,
  0x407490, 0x28e933, 0x4e6930, 0x3952b7, 0x5e52b0, 0x46a5b0, 0x3355a5, 0x5856a0, 0x42b650, 0x2d74a4,
  0x52b4a0, 0x3da958, 0x62a950, 0x4a52d0, 0x34aad6, 0x5aab50, 0x465aa0, 0x2eba54, 0x54da50, 0x40d4a0,
  0x2bc953, 0x4ec960, 0x3994e7, 0x5e5560, 0x48ab50, 0x335b25, 0x586d20, 0x42ea50, 0x2ee4a4, 0x5068b0,
  0x3ac978, 0x604ab0, 0x4a55b0, 0x34ad66, 0x5ab6a0, 0x467520, 0x317254, 0x54b450, 0x3ea8b0, 0x2949b2,
  0x4e4ab0, 0x3895b7, 0x5e5ad0, 0x4abaa0, 0x37b525, 0x5ad920, 0x44d250, 0x2fa4b4, 0x54a550, 0x3d4ad9,
  0x624b60, 0x4c6b50, 0x38daa6, 0x5cec90, 0x48e920, 0x33d264, 0x58d2a0, 0x40a560, 0x2b4b63, 0x505560,
  0x3aad57, 0x5eb550, 0x4a74a0, 0x34e935, 0x5a6950, 0x4252b0, 0x2ca574, 0x52a9b0, 0x3f55ab, 0x6256a0,
  0x4cb650, 0x3974a6, 0x5eb4a0, 0x46b150, 0x3152b5, 0x5654d0, 0x40aad0, 0x2b56a2, 0x505aa0, 0x3aba57,
  0x60da50, 0x4ad4a0, 0x35d155, 0x5ad160, 0x4494e0, 0x2caad4, 0x52ad60, 0x3f5b4b, 0x646d20, 0x4cea50,
  0x38e8a6,
] as const;

export const LUNAR_MONTH_NAMES = ["正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊"] as const;
export const LUNAR_DAY_NAMES = [
  "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
  "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
  "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
] as const;

export type LunarLeapPolicy = "skip" | "include" | "only";
export type LunarRule =
  | { kind: "lunar"; freq: "yearly"; month: number; day: number; hour: number; minute: number; leap?: LunarLeapPolicy }
  | { kind: "lunar"; freq: "monthly"; day: number; hour: number; minute: number; leap?: "skip" | "include" }
  | { kind: "lunar"; freq: "once"; year: number; month: number; day: number; is_leap?: boolean; hour: number; minute: number };

const validTableYear = (year: number): boolean =>
  Number.isInteger(year) && year >= TABLE_BASE_YEAR && year <= MAX_LUNAR_YEAR;

function yearMonths(year: number): { month: number; isLeap: boolean; days: number }[] {
  const code = LUNAR_YEAR_DATA[year - TABLE_BASE_YEAR]!;
  const leap = code & 0xf;
  const count = leap > 0 ? 13 : 12;
  const out: { month: number; isLeap: boolean; days: number }[] = [];
  for (let i = 0, m = 1; i < count; i++) {
    const isLeap = leap > 0 && i === leap;
    const month = isLeap ? leap : m++;
    const days = ((code >> (4 + i)) & 1) ? 30 : 29;
    out.push({ month, isLeap, days });
  }
  return out;
}

function cnyDayNumber(year: number): number {
  const code = LUNAR_YEAR_DATA[year - TABLE_BASE_YEAR]!;
  return Math.floor(Date.UTC(year, 0, 1) / DAY_MS) + ((code >>> 17) & 0x3f);
}

/** 返回指定农历年的闰月月份（0 表示无闰月，1..12 表示闰几月）。 */
export function lunarLeapMonth(year: number): number {
  if (!validTableYear(year)) return 0;
  return LUNAR_YEAR_DATA[year - TABLE_BASE_YEAR]! & 0xf;
}

/** 返回指定农历年月的天数（29 或 30），不存在则返回 null。 */
export function lunarMonthDays(year: number, month: number, isLeap = false): number | null {
  if (!validTableYear(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
  const found = yearMonths(year).find(item => item.month === month && item.isLeap === isLeap);
  return found ? found.days : null;
}

/** 将农历日期 + 北京时间时分转换为 UTC 毫秒时间戳，不存在则返回 null。 */
export function lunarToBeijingUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  isLeap = false,
): number | null {
  if (!Number.isInteger(year) || year < MIN_LUNAR_YEAR || year > MAX_LUNAR_YEAR) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 30) return null;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let offset = day - 1;
  for (const item of yearMonths(year)) {
    if (item.month === month && item.isLeap === isLeap) {
      if (day > item.days) return null;
      return (cnyDayNumber(year) + offset) * DAY_MS + (hour * 60 + minute) * 60_000 - BJ_OFFSET_MS;
    }
    offset += item.days;
  }
  return null;
}

/** 将 UTC 毫秒时间戳按北京时间日历日转换为农历日期，超出范围返回 null。 */
export function beijingUtcMsToLunar(utcMs: number): { year: number; month: number; day: number; isLeap: boolean } | null {
  if (!Number.isFinite(utcMs)) return null;
  const bjDayNum = Math.floor((utcMs + BJ_OFFSET_MS) / DAY_MS);
  const approxYear = new Date(bjDayNum * DAY_MS).getUTCFullYear();
  let year = Math.min(MAX_LUNAR_YEAR, Math.max(TABLE_BASE_YEAR, approxYear));
  if (cnyDayNumber(year) > bjDayNum) year--;
  if (year < TABLE_BASE_YEAR) return null;

  let rem = bjDayNum - cnyDayNumber(year);
  for (const item of yearMonths(year)) {
    if (rem < item.days) return { year, month: item.month, day: rem + 1, isLeap: item.isLeap };
    rem -= item.days;
  }
  return null;
}

/** 校验农历规则字段与一次性的具体闰月/大小月合法性，非法时抛出中文错误。 */
export function validateLunarRule(rule: LunarRule): void {
  if (!Number.isInteger(rule.hour) || rule.hour < 0 || rule.hour > 23) throw new Error("农历时间小时必须在 0–23 之间");
  if (!Number.isInteger(rule.minute) || rule.minute < 0 || rule.minute > 59) throw new Error("农历时间分钟必须在 0–59 之间");
  if (!Number.isInteger(rule.day) || rule.day < 1 || rule.day > 30) throw new Error("农历日期必须在初一到三十（1–30）之间");
  if (rule.freq === "monthly") return;
  if (!Number.isInteger(rule.month) || rule.month < 1 || rule.month > 12) throw new Error("农历月份必须在 1–12 之间");
  if (rule.freq !== "once") return;

  if (!Number.isInteger(rule.year) || rule.year < MIN_LUNAR_YEAR || rule.year > MAX_LUNAR_YEAR) {
    throw new Error(`农历年份必须在 ${MIN_LUNAR_YEAR}–${MAX_LUNAR_YEAR} 之间`);
  }
  const isLeap = Boolean(rule.is_leap);
  const mName = LUNAR_MONTH_NAMES[rule.month - 1]!;
  if (isLeap && lunarLeapMonth(rule.year) !== rule.month) {
    throw new Error(`农历 ${rule.year} 年没有闰${mName}月`);
  }
  const days = lunarMonthDays(rule.year, rule.month, isLeap);
  if (days !== null && rule.day > days) {
    throw new Error(`农历 ${rule.year} 年${isLeap ? "闰" : ""}${mName}月为小月（共 ${days} 天），请改用廿九`);
  }
}

/** 计算严格晚于 `afterMs` 的下一次农历触发 UTC 毫秒时间戳，不可达则返回 null。 */
export function nextLunarFireAt(rule: LunarRule, afterMs: number): number | null {
  if (!Number.isFinite(afterMs)) return null;
  if (rule.freq === "once") {
    const ts = lunarToBeijingUtcMs(rule.year, rule.month, rule.day, rule.hour, rule.minute, Boolean(rule.is_leap));
    return ts !== null && ts > afterMs ? ts : null;
  }

  const current = beijingUtcMsToLunar(afterMs);
  const startYear = current ? Math.max(MIN_LUNAR_YEAR, current.year) : MIN_LUNAR_YEAR;
  if (startYear > MAX_LUNAR_YEAR) return null;

  if (rule.freq === "yearly") {
    const policy = rule.leap ?? "skip";
    for (let year = startYear; year <= MAX_LUNAR_YEAR; year++) {
      const hasLeap = lunarLeapMonth(year) === rule.month;
      const candidates = policy === "only" ? (hasLeap ? [true] : []) : policy === "include" && hasLeap ? [false, true] : [false];
      for (const isLeap of candidates) {
        const days = lunarMonthDays(year, rule.month, isLeap);
        if (days === null) continue;
        const ts = lunarToBeijingUtcMs(year, rule.month, Math.min(rule.day, days), rule.hour, rule.minute, isLeap);
        if (ts !== null && ts > afterMs) return ts;
      }
    }
    return null;
  }

  const leapPolicy = rule.leap ?? "include";
  for (let year = startYear; year <= MAX_LUNAR_YEAR; year++) {
    for (const item of yearMonths(year)) {
      if (item.isLeap && leapPolicy === "skip") continue;
      const ts = lunarToBeijingUtcMs(year, item.month, Math.min(rule.day, item.days), rule.hour, rule.minute, item.isLeap);
      if (ts !== null && ts > afterMs) return ts;
    }
  }
  return null;
}

/** 统计从 `fromMs`（含）到 `nowMs`（含）之间错过的农历触发次数，至少返回 1。 */
export function missedLunarFires(rule: LunarRule, fromMs: number, nowMs: number): number {
  if (rule.freq === "once" || nowMs <= fromMs) return 1;
  let count = 1;
  let cur = fromMs;
  for (let i = 0; i < 10_000; i++) {
    const next = nextLunarFireAt(rule, cur);
    if (next === null || next > nowMs) break;
    count++;
    cur = next;
  }
  return count;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 将农历年月日格式化为中文日期，如 `2027年正月初一` 或 `闰六月初一`。 */
export function formatLunarDateZh(year: number, month: number, day: number, isLeap = false, withYear = true): string {
  const monthText = `${isLeap ? "闰" : ""}${LUNAR_MONTH_NAMES[month - 1] ?? `${month}`}月`;
  const dayText = LUNAR_DAY_NAMES[day - 1] ?? `${day}日`;
  return `${withYear ? `${year}年` : ""}${monthText}${dayText}`;
}

/** 将 `LunarRule` 格式化为中文可读规则描述。 */
export function formatLunarRuleZh(rule: LunarRule): string {
  const clock = `${pad2(rule.hour)}:${pad2(rule.minute)}`;
  if (rule.freq === "once") {
    return `一次性农历 · ${formatLunarDateZh(rule.year, rule.month, rule.day, Boolean(rule.is_leap), true)} ${clock}`;
  }
  if (rule.freq === "monthly") {
    const dayText = LUNAR_DAY_NAMES[rule.day - 1] ?? `${rule.day}日`;
    const suffix = rule.leap === "skip" ? "（跳过闰月）" : "";
    return `每月农历${dayText} ${clock}${suffix}`;
  }
  const monthName = LUNAR_MONTH_NAMES[rule.month - 1] ?? `${rule.month}`;
  const dayText = LUNAR_DAY_NAMES[rule.day - 1] ?? `${rule.day}日`;
  const suffix = rule.leap === "include" ? "（含闰月）" : rule.leap === "only" ? "（仅闰月）" : "";
  return `每年农历${monthName}月${dayText} ${clock}${suffix}`;
}

/** 按北京时间返回给定 UTC 时间戳对应的农历日期标注，如 `农历正月初一`。 */
export function lunarDateLabelAt(utcMs: number): string | null {
  const d = beijingUtcMsToLunar(utcMs);
  return d ? `农历${formatLunarDateZh(d.year, d.month, d.day, d.isLeap, false)}` : null;
}
