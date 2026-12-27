import { describe, expect, it, vi } from "vitest";
import {
  PROGRESS_NUDGE_MS,
  ReclaimTimer,
  STALL_THRESHOLD_MS,
  WATCH_ALERT_COOLDOWN_MS,
  evaluateSubagentWatch,
  formatDurationBrief,
  formatSubagentLiveSummary,
  isValidMergeTargetBranch,
  mergeValidationError,
  validReclaimIds,
  watchReportText,
} from "../src/subagent/model";
import { CODEMODE_ROUTING_RULE, DELEGATION_RULE, SEND_RULE } from "../src/prompt";
import { canCoalesceSubagentRows, isLifecycleSubagentReport, subagentIdOfReport } from "../src/thread/model";

const BASE = 1_700_000_000_000;

describe("subagent reclaim", () => {
  it("接受 1 到 16 个不重复的有效 ID", () => {
    const ids = Array.from({ length: 16 }, () => crypto.randomUUID());
    expect(validReclaimIds(ids)).toBe(true);
    expect(validReclaimIds(ids.slice(0, 1))).toBe(true);
    for (const invalid of [[], ids[0], [ids[0], ids[0]], ["bad"], [null], [...ids, crypto.randomUUID()]]) {
      expect(validReclaimIds(invalid)).toBe(false);
    }
  });

  it("校验批量合并的目标分支、提交引用和 ID 列表", () => {
    const ids = Array.from({ length: 16 }, () => crypto.randomUUID());
    const validCommit = "12" + "a".repeat(64);
    expect(isValidMergeTargetBranch("work")).toBe(true);
    expect(isValidMergeTargetBranch("feat-1")).toBe(true);
    for (const bad of ["main", "sn-locked", "bad/name", ""]) {
      expect(isValidMergeTargetBranch(bad)).toBe(false);
    }
    expect(mergeValidationError(ids, { targetBranch: "work", expectedTargetCommit: validCommit })).toBeUndefined();
    expect(mergeValidationError(ids.slice(0, 1), { expectedTargetCommit: validCommit.slice(0, 12) })).toBeUndefined();
    for (const invalidIds of [[], [ids[0], ids[0]], [ids[0], "bad"], [ids[0].toUpperCase()], [...ids, crypto.randomUUID()]]) {
      expect(mergeValidationError(invalidIds, {})).toBeTruthy();
    }
    for (const targetBranch of ["main", "sn-locked", "bad/name", ""]) {
      expect(mergeValidationError(ids.slice(0, 1), { targetBranch })).toBeTruthy();
    }
    for (const expectedTargetCommit of ["xyz", "1234", "A".repeat(12)]) {
      expect(mergeValidationError(ids.slice(0, 1), { expectedTargetCommit })).toBeTruthy();
    }
  });

  it.each([
    { waits: [undefined, 0, undefined], verifyMs: 3, removeBranchMs: 10, detachMs: 5, historyQueueWaitMs: 0 },
    { waits: [1, 1, 4], verifyMs: 1, removeBranchMs: 6, detachMs: 5, historyQueueWaitMs: 6 },
    { waits: [2, 8, 12], verifyMs: 0, removeBranchMs: 0, detachMs: 3, historyQueueWaitMs: 15 },
    { waits: [-1, 0, 20], verifyMs: 3, removeBranchMs: 0, detachMs: 0, historyQueueWaitMs: 15 },
  ])("按阶段扣除历史队列等待 $waits 和共享卸载时间，累计重复预检", ({ waits, ...expected }) => {
    let now = BASE;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const timer = new ReclaimTimer();
      now += 2;
      timer.enter("verifyMs");
      now += 3;
      timer.addHistoryQueueWait(waits[0]);
      timer.addHistoryQueueWait(waits[1]);
      timer.enter("preflightMs");
      now += 4;
      timer.enter("removeBranchMs");
      now += 15;
      timer.addHistoryQueueWait(waits[2]);
      timer.unmountMs = 5;
      timer.enter("cleanupResourceMs");
      now += 7;
      expect(timer.finish()).toEqual({ ...expected, preflightMs: 6, cleanupResourceMs: 7, totalMs: 31 });
    } finally {
      clock.mockRestore();
    }
  });
});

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

    const staleMoving = formatSubagentLiveSummary(BASE + 25 * 60_000, {
      createdAt: BASE,
      progress: { kind: "progress", text: "正在读取技能说明", updatedAt: BASE + 60_000 },
      live: {
        phase: "tool",
        toolName: "codemode",
        toolStartedAt: BASE + 25 * 60_000 - 2_000,
        lastEventAt: BASE + 25 * 60_000 - 2_000,
        modelCalls: 90,
        toolCalls: 301,
        lastToolName: "android_tap",
        lastToolAt: BASE + 25 * 60_000 - 2_000,
      },
    });
    expect(staleMoving).toContain("累计活动：模型 90 次、工具 301 次（最近工具：android_tap，2 秒前）");
    expect(staleMoving).toContain("最近进度（24 分钟前上报，此后仍有工具/模型推进）：正在读取技能说明");

    const staleQuiet = formatSubagentLiveSummary(BASE + 11 * 60_000, {
      createdAt: BASE,
      progress: { kind: "progress", text: "等待页面加载", updatedAt: BASE + 60_000 },
      live: {
        phase: "model",
        lastEventAt: BASE + 60_000,
        modelCalls: 3,
      },
    });
    expect(staleQuiet).toContain("累计活动：模型 3 次；");
    expect(staleQuiet).toContain("最近进度（10 分钟前上报）：等待页面加载");
    expect(staleQuiet).not.toContain("此后仍有工具/模型推进");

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
    expect(SEND_RULE).toContain("严禁传 final:true");
    expect(DELEGATION_RULE).toContain("高噪声");
    expect(DELEGATION_RULE).toContain("空输出结束本轮");
    expect(DELEGATION_RULE).toContain('subagent(action="merge", ids=[...])');
    expect(DELEGATION_RULE).not.toContain("合计最多 16 个");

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
