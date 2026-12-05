export const BEIJING_OFFSET_S = 8 * 3600;
export const BEIJING_OFFSET_MS = BEIJING_OFFSET_S * 1000;
const BEIJING_WEEKDAYS = "日一二三四五六";

export const beijingIso = (ms: number): string => new Date(ms + BEIJING_OFFSET_MS).toISOString();
export const beijingShortTime = (ms: number): string => beijingIso(ms).slice(5, 16).replace("T", " ");
export const beijingWeekday = (ms: number): string => BEIJING_WEEKDAYS[new Date(ms + BEIJING_OFFSET_MS).getUTCDay()]!;
export const formatBeijingTime = (ms: number): string => beijingIso(ms).slice(0, 16).replace("T", " ");

export function parseMemoryTime(value: string, field = "时间"): number {
  const full = value.length === 10 ? value + " 00:00" : value;
  const ms = Date.parse(full.replace(" ", "T") + ":00+08:00");
  // Date.parse 会把二月三十日折到三月，必须往返核对才能拒绝无效日期。
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(full) || !Number.isFinite(ms)
    || Number(full.slice(0, 4)) < 1970 || Number(full.slice(0, 4)) > 9998 || formatBeijingTime(ms) !== full) {
    throw new Error(`${field} 的北京时间日期或时分无效；请使用有效的 YYYY-MM-DD 或 YYYY-MM-DD HH:mm（年份 1970～9998）。`);
  }
  return Math.floor(ms / 1000);
}
export const parseClearableTime = (value: string | undefined, field: string) => value === undefined ? undefined : value === "" ? null : parseMemoryTime(value, field);
