import { describe, expect, it } from "vitest";
import {
  buildRruleFromPreset,
  formatRelativeTime,
  formatRruleZh,
  formatUtcToBeijingInput,
  parseBeijingInputToUtc,
  parseRruleToPreset,
} from "../browser/ops-format";

describe("ops-format helpers", () => {
  it("translates common RRULE strings to readable Chinese and falls back gracefully", () => {
    expect(formatRruleZh("FREQ=DAILY;BYHOUR=8;BYMINUTE=0")).toBe("每天 08:00");
    expect(formatRruleZh("FREQ=DAILY;BYHOUR=10;BYMINUTE=0;BYSECOND=0")).toBe("每天 10:00");
    expect(formatRruleZh("FREQ=DAILY;BYHOUR=10;BYMINUTE=0;BYSECOND=30")).toBe("FREQ=DAILY;BYHOUR=10;BYMINUTE=0;BYSECOND=30");
    expect(formatRruleZh("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=30")).toBe("每个工作日 09:30");
    expect(formatRruleZh("FREQ=WEEKLY;BYDAY=SA,SU;BYHOUR=10;BYMINUTE=0")).toBe("每周末 10:00");
    expect(formatRruleZh("FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=18;BYMINUTE=5")).toBe("每周一、三、五 18:05");
    expect(formatRruleZh("FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0")).toBe("每月 1 日 09:00");
    expect(formatRruleZh("FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=20;BYMINUTE=0")).toBe("每月 最后 1 天 20:00");
    expect(formatRruleZh("FREQ=HOURLY;INTERVAL=2")).toBe("每 2 小时");
    expect(formatRruleZh("FREQ=MINUTELY;INTERVAL=15;COUNT=4")).toBe("每 15 分钟（共 4 次）");
    expect(formatRruleZh("FREQ=DAILY;BYHOUR=8;BYMINUTE=0;UNTIL=20261231T000000Z")).toBe("每天 08:00（至 2026-12-31）");
    expect(formatRruleZh("FREQ=DAILY;BYSETPOS=-1")).toBe("FREQ=DAILY;BYSETPOS=-1");
    expect(formatRruleZh("FREQ=DAILY;BYHOUR=8;BYMINUTE=0,30")).toBe("FREQ=DAILY;BYHOUR=8;BYMINUTE=0,30");
    expect(formatRruleZh("FREQ=HOURLY;BYMINUTE=0,30")).toBe("FREQ=HOURLY;BYMINUTE=0,30");
    expect(formatRruleZh("FREQ=HOURLY;BYHOUR=9")).toBe("FREQ=HOURLY;BYHOUR=9");
  });

  it("formats relative future times cleanly", () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeTime(null, now)).toBe("");
    expect(formatRelativeTime(now - 1000, now)).toBe("");
    expect(formatRelativeTime(now + 30_000, now)).toBe("1 分钟内");
    expect(formatRelativeTime(now + 12 * 60_000, now)).toBe("12 分钟后");
    expect(formatRelativeTime(now + 2 * 3600_000 + 15 * 60_000, now)).toBe("2 小时 15 分后");
    expect(formatRelativeTime(now + 2 * 86400_000 + 3 * 3600_000, now)).toBe("2 天 3 小时后");
  });

  it("converts Beijing datetime inputs and rejects invalid calendar dates", () => {
    const utc = parseBeijingInputToUtc("2026-12-01T08:30");
    expect(utc).toBe(Date.UTC(2026, 11, 1, 0, 30));
    expect(formatUtcToBeijingInput(utc!)).toBe("2026-12-01T08:30");
    expect(parseBeijingInputToUtc("2026-02-30T08:00")).toBeNull();
    expect(parseBeijingInputToUtc("not-a-date")).toBeNull();
  });

  it("builds and roundtrips schedule presets", () => {
    const daily = buildRruleFromPreset({ mode: "daily", time: "08:15", days: ["MO"], monthDay: 1, intervalMinutes: 30, custom: "" });
    expect(daily).toBe("FREQ=DAILY;BYHOUR=8;BYMINUTE=15");
    expect(parseRruleToPreset(daily!)).toEqual({ mode: "daily", time: "08:15" });
    expect(parseRruleToPreset("FREQ=DAILY;BYHOUR=10;BYMINUTE=0;BYSECOND=0")).toEqual({ mode: "daily", time: "10:00" });

    const weekly = buildRruleFromPreset({ mode: "weekly", time: "09:30", days: ["FR", "MO"], monthDay: 1, intervalMinutes: 30, custom: "" });
    expect(weekly).toBe("FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=30");
    expect(parseRruleToPreset(weekly!)).toEqual({ mode: "weekly", days: ["MO", "FR"], time: "09:30" });

    const monthly = buildRruleFromPreset({ mode: "monthly", time: "21:00", days: [], monthDay: -1, intervalMinutes: 30, custom: "" });
    expect(monthly).toBe("FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=21;BYMINUTE=0");
    expect(parseRruleToPreset(monthly!)).toEqual({ mode: "monthly", monthDay: -1, time: "21:00" });

    expect(buildRruleFromPreset({ mode: "interval", time: "08:00", days: [], monthDay: 1, intervalMinutes: 3, custom: "" })).toBeNull();
    expect(buildRruleFromPreset({ mode: "interval", time: "08:00", days: [], monthDay: 1, intervalMinutes: 120, custom: "" })).toBe("FREQ=HOURLY;INTERVAL=2");
    expect(parseRruleToPreset("FREQ=HOURLY;INTERVAL=2")).toEqual({ mode: "interval", intervalMinutes: 120 });
    expect(parseRruleToPreset("FREQ=DAILY;COUNT=5")).toEqual({ mode: "custom", custom: "FREQ=DAILY;COUNT=5" });
    expect(parseRruleToPreset("FREQ=DAILY;BYHOUR=8;BYMINUTE=0,30")).toEqual({ mode: "custom", custom: "FREQ=DAILY;BYHOUR=8;BYMINUTE=0,30" });
    expect(parseRruleToPreset("FREQ=HOURLY;BYMINUTE=0,30")).toEqual({ mode: "custom", custom: "FREQ=HOURLY;BYMINUTE=0,30" });
  });
});
