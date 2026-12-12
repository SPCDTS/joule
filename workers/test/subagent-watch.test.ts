import { describe, expect, it } from "vitest";
import {
  PROGRESS_NUDGE_MS,
  STALL_THRESHOLD_MS,
  WATCH_ALERT_COOLDOWN_MS,
  evaluateSubagentWatch,
  formatDurationBrief,
  formatSubagentLiveSummary,
  watchReportText,
} from "../src/subagent/model";
import { CODEMODE_ROUTING_RULE, DELEGATION_RULE, SEND_RULE } from "../src/prompt";
import { canCoalesceSubagentRows, isLifecycleSubagentReport, subagentIdOfReport } from "../src/thread/model";

const BASE = 1_700_000_000_000;

describe("evaluateSubagentWatch", () => {
  it("stays silent while active and within the progress nudge window", () => {
    const decision = evaluateSubagentWatch({
      now: BASE + 3 * 60_000,
      createdAt: BASE,
      lastUpdateAt: BASE,
      watchAlertAt: null,
      child: {
        status: "running",
        version: 1,
        live: { phase: "tool", toolName: "codemode", toolStartedAt: BASE + 150_000, lastEventAt: BASE + 150_000 },
      },
    });
    expect(decision).toEqual({ action: "noop" });
  });

  it("nudges progress once child is alive past PROGRESS_NUDGE_MS, respects cooldown, and nudges again after cooldown", () => {
    const child = {
      status: "running" as const,
      version: 2,
      live: { phase: "tool" as const, toolName: "bash", toolStartedAt: BASE + 350_000, lastEventAt: BASE + 350_000 },
    };
    expect(evaluateSubagentWatch({
      now: BASE + PROGRESS_NUDGE_MS,
      createdAt: BASE,
      lastUpdateAt: BASE,
      watchAlertAt: null,
      child,
    })).toEqual({ action: "progress", idleMs: 10_000, lastEventAt: BASE + 350_000 });

    const firstAlertAt = BASE + PROGRESS_NUDGE_MS;
    expect(evaluateSubagentWatch({
      now: firstAlertAt + WATCH_ALERT_COOLDOWN_MS - 1_000,
      createdAt: BASE,
      lastUpdateAt: firstAlertAt,
      watchAlertAt: firstAlertAt,
      child: { ...child, live: { phase: "model", lastEventAt: firstAlertAt + WATCH_ALERT_COOLDOWN_MS - 10_000 } },
    })).toEqual({ action: "noop" });

    expect(evaluateSubagentWatch({
      now: firstAlertAt + WATCH_ALERT_COOLDOWN_MS,
      createdAt: BASE,
      lastUpdateAt: firstAlertAt,
      watchAlertAt: firstAlertAt,
      child: { ...child, live: { phase: "model", lastEventAt: firstAlertAt + WATCH_ALERT_COOLDOWN_MS - 10_000 } },
    })).toEqual({
      action: "progress",
      idleMs: 10_000,
      lastEventAt: firstAlertAt + WATCH_ALERT_COOLDOWN_MS - 10_000,
    });
  });

  it("suppresses progress nudge if child already sent milestone or report recently", () => {
    expect(evaluateSubagentWatch({
      now: BASE + 7 * 60_000,
      createdAt: BASE,
      lastUpdateAt: BASE + 4 * 60_000,
      watchAlertAt: null,
      child: {
        status: "running",
        version: 2,
        live: { phase: "idle", lastEventAt: BASE + 6 * 60_000 },
      },
    })).toEqual({ action: "noop" });
  });

  it("flags stall when inactive >= STALL_THRESHOLD_MS or child is unreachable, and enforces cooldown", () => {
    const inactive = evaluateSubagentWatch({
      now: BASE + STALL_THRESHOLD_MS,
      createdAt: BASE,
      lastUpdateAt: BASE,
      watchAlertAt: null,
      child: { status: "running", version: 1, activityAt: BASE },
    });
    expect(inactive).toEqual({ action: "stall", reason: "inactive", idleMs: STALL_THRESHOLD_MS, lastEventAt: BASE });

    expect(evaluateSubagentWatch({
      now: BASE + STALL_THRESHOLD_MS + 3 * 60_000,
      createdAt: BASE,
      lastUpdateAt: BASE + STALL_THRESHOLD_MS,
      watchAlertAt: BASE + STALL_THRESHOLD_MS,
      child: "unreachable",
    })).toEqual({ action: "noop" });

    expect(evaluateSubagentWatch({
      now: BASE + 20 * 60_000,
      createdAt: BASE,
      lastUpdateAt: BASE + STALL_THRESHOLD_MS,
      watchAlertAt: BASE + STALL_THRESHOLD_MS,
      child: "unreachable",
    })).toEqual({ action: "stall", reason: "unreachable" });
  });

  it("syncs ended child state regardless of timestamps", () => {
    expect(evaluateSubagentWatch({
      now: BASE + 60_000,
      createdAt: BASE,
      lastUpdateAt: BASE,
      watchAlertAt: null,
      child: { status: "done", version: 4, progress: { kind: "result", text: "已完成", updatedAt: BASE + 50_000 } },
    })).toEqual({
      action: "sync_ended",
      status: "done",
      version: 4,
      progress: { kind: "result", text: "已完成", updatedAt: BASE + 50_000 },
    });
  });
});

describe("watch formatting helpers", () => {
  it("formats durations, live summary, and redacts secrets in watch reports", () => {
    expect(formatDurationBrief(0)).toBe("刚刚");
    expect(formatDurationBrief(28_400)).toBe("28 秒");
    expect(formatDurationBrief(6 * 60_000)).toBe("6 分钟");

    const summary = formatSubagentLiveSummary(BASE + 6 * 60_000, {
      createdAt: BASE,
      progress: { kind: "progress", text: "正在核对嘉年华第 12 抽", updatedAt: BASE + 300_000 },
      live: { phase: "tool", toolName: "bash", toolStartedAt: BASE + 6 * 60_000 - 28_000, lastEventAt: BASE + 6 * 60_000 - 28_000 },
    });
    expect(summary).toBe("已运行 6 分钟；当前阶段：执行工具 bash（已 28 秒）；最近进度：正在核对嘉年华第 12 抽；最近活动：28 秒前");

    const text = watchReportText("stall", "s1", "检查 token ghp_1234567890abcdefghij1234567890", "长时间无活动");
    expect(text).toContain("[子 agent 疑似停滞] id=s1");
    expect(text).toContain("[令牌已隐藏]");
    expect(text).not.toContain("ghp_1234567890abcdefghij1234567890");
  });

  it("distinguishes lifecycle subagent report keys from normal completions and keeps parallel prompt rules aligned", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(subagentIdOfReport(`subagent-report:${id}:req-1`)).toBe(id);
    expect(subagentIdOfReport("not-a-report")).toBeUndefined();
    expect(isLifecycleSubagentReport(`subagent-report:${id}:req-1`)).toBe(false);
    expect(isLifecycleSubagentReport(`subagent-report:${id}:watch-progress@1`)).toBe(true);
    expect(isLifecycleSubagentReport(`subagent-report:${id}:watch-stall@2`)).toBe(true);
    expect(isLifecycleSubagentReport(`subagent-report:${id}:timeout@1700000`)).toBe(true);

    expect(CODEMODE_ROUTING_RULE).toContain("并行");
    expect(SEND_RULE).toContain("update_steps");
    expect(DELEGATION_RULE).toContain("空输出结束本轮");

    const baseRow = {
      kind: "subagent" as const,
      message_id: `subagent-report:${id}:req-1`,
      reply_channel: "web" as const,
      chat_kind: "private" as const,
      chat_id: "10000001",
      user_id: "owner",
      session_generation: 0,
    };
    const sibRow = { ...baseRow, message_id: "subagent-report:22222222-2222-4222-8222-222222222222:req-2" };
    const lifecycleRow = { ...baseRow, message_id: "subagent-report:22222222-2222-4222-8222-222222222222:timeout@1700000" };
    const metaA = { sourceInputId: "web:1", domain: "owner", inboundMail: false, coding: true };
    expect(canCoalesceSubagentRows(baseRow, sibRow, metaA, { ...metaA })).toBe(true);
    expect(canCoalesceSubagentRows(baseRow, lifecycleRow, metaA, { ...metaA })).toBe(false);
    expect(canCoalesceSubagentRows(baseRow, sibRow, metaA, { ...metaA, sourceInputId: "web:2" })).toBe(false);
    expect(canCoalesceSubagentRows(baseRow, sibRow, metaA, { ...metaA, domain: "autonomous" })).toBe(false);
    expect(canCoalesceSubagentRows(baseRow, sibRow, metaA, { ...metaA, coding: false })).toBe(false);
    expect(canCoalesceSubagentRows(baseRow, sibRow, { ...metaA, sourceInputId: "" }, { ...metaA, sourceInputId: "" })).toBe(false);
  });
});
