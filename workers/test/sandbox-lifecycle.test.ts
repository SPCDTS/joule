import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { formatSandboxFailure } from "../src/sandbox/client";
import {
  beginPrewarmEpisode,
  buildLifecycleSnapshot,
  cloneLifecycleState,
  defaultSandboxLifecyclePolicy,
  effectiveSandboxInlineCommit,
  effectiveSandboxScratchInstance,
  emptyLifecycleState,
  episodeIdleDeadline,
  evaluateKeepalive,
  evaluatePrewarmEligibility,
  percentileMs,
  recordContainerStart,
  recordDemandActivity,
  recordPrewarmFailure,
  recordWorkspaceOpBegin,
  recordWorkspaceOpEnd,
  resolvePrewarmIntent,
  SANDBOX_BASE_IDLE_MS,
  settleEpisodeOnStop,
} from "../src/sandbox/lifecycle";
import { MountProfile } from "../src/sandbox/mount-profile";

it("LayerFS 新项目冷挂载的 8 步计时通过校验，最多允许 16 步", () => {
  const cold = ["home", "machine", "connect", "attach", "project", "project", "branch", "mount"];
  const profile = (names: string[]) => ({
    mounted: true,
    path: "/workspace",
    timing: { ms: names.length, steps: names.map(name => ({ name, ms: 1, spans: [] })) },
  });
  expect(Check(MountProfile, profile(cold))).toBe(true);
  expect(Check(MountProfile, profile([...cold, ...cold]))).toBe(true);
  expect(Check(MountProfile, profile([...cold, ...cold, "mount"]))).toBe(false);
});

describe("LayerFS 挂载容量提示", () => {
  const setup = { failedStep: "mount", lastCompletedStep: "branch", errorClass: "cli_quota", ms: 12, steps: [] };

  it.each([
    { ...setup, cliDetailCode: "Capacity" },
    { ...setup, errorClass: "cli_other", cliDetailCode: "Capacity" },
    { ...setup, errorClass: "cli_other", cliCode: "Capacity" },
    setup,
  ])("区分容器挂载槽位与 R2 存储配额并保留诊断 %#", failure => {
    const text = formatSandboxFailure("workspace_setup_failed", undefined, failure);
    expect(text).toContain("命令尚未执行");
    expect(text).toContain("LayerFS 守护进程已用尽工作区挂载槽位");
    expect(text).toContain("与 R2 存储字节配额无关");
    expect(text).toContain("reclaim");
    expect(text).toContain('sandboxPlacement="isolated"');
    expect(text).toContain(`步骤=mount，最后完成=branch，分类=${failure.errorClass}`);
    if ("cliDetailCode" in failure) expect(text).toContain("CLI详情码=Capacity");
    if ("cliCode" in failure) expect(text).toContain("CLI码=Capacity");
    expect(text).toContain("耗时=12ms");
  });

  it("其他步骤的 cli_quota 只提示核查对应限额", () => {
    const text = formatSandboxFailure("workspace_setup_failed", undefined, { ...setup, failedStep: "connect", lastCompletedStep: "machine" });
    expect(text).toContain("步骤=connect");
    expect(text).not.toMatch(/挂载槽位|R2/);
  });

  it("派发前拒绝时显示父挂载与共享子挂载用量", () => {
    const usage = { used: 17, limit: 17, submountsUsed: 16, submountsLimit: 16, parentMounts: 1 };
    const text = formatSandboxFailure("shared_submount_capacity", new Error("shared_submount_capacity:" + JSON.stringify(usage)));
    expect(text).toContain("挂载总数 17/17，父挂载 1，未回收的共享分支和快照 16/16");
    expect(text).toContain("未创建分支或子任务");
    expect(text).toContain("reclaim");
    expect(text).toContain('sandboxPlacement="isolated"');
  });
});

describe("sandbox lifecycle policy, keepalive, prewarm, and intent resolution", () => {
  it("preserves 3-minute baseline by default and allows opt-in env defaults", () => {
    const off = defaultSandboxLifecyclePolicy();
    expect(SANDBOX_BASE_IDLE_MS).toBe(180_000);
    expect(off.keepalive.enabled).toBe(false);
    expect(off.prewarm.enabled).toBe(false);
    expect(off.inlineCommit).toBe(true);
    expect(off.scratchInstance).toBe("lite");

    const on = defaultSandboxLifecyclePolicy({
      SANDBOX_KEEPALIVE_ENABLED: "true",
      SANDBOX_PREWARM_ENABLED: "1",
      SANDBOX_INLINE_COMMIT: "0",
      SANDBOX_SCRATCH_INSTANCE: "basic",
    });
    expect(on.keepalive.enabled).toBe(true);
    expect(on.prewarm.enabled).toBe(true);
    expect(on.keepalive.idleMs).toBe(600_000);
    expect(on.inlineCommit).toBe(false);
    expect(on.scratchInstance).toBe("basic");
    expect(effectiveSandboxInlineCommit(undefined, { SANDBOX_INLINE_COMMIT: "false" })).toBe(false);
    expect(effectiveSandboxScratchInstance({ scratchInstance: "basic" })).toBe("basic");
    expect(effectiveSandboxScratchInstance({})).toBe("lite");
  });

  it("accumulates live and settled runtime across cold boots without charging stopped time", () => {
    const policy = defaultSandboxLifecyclePolicy();
    const state = emptyLifecycleState();
    const keepalive = evaluateKeepalive(state, policy, "layerfs", 0);
    const snapshot = (now: number) => buildLifecycleSnapshot(state, policy, { containerAvailable: true, containerRunning: !!state.episode, now });
    recordContainerStart(state, keepalive.idleMs, 0);
    expect(snapshot(1_000)).toMatchObject({ totalContainerSeconds: 1, extraContainerSeconds: 0, workspaceOpCount: 0, coldStartCount: 1 });
    recordWorkspaceOpBegin(state, { now: 1_200, coldBoot: true, containerRunning: true, keepalive });
    expect(state.episode).toMatchObject({ bootedAt: 0, lastOpAt: 1_200 });
    expect(state.metrics.coldStartCount).toBe(1);
    expect(snapshot(2_350)).toMatchObject({ totalContainerSeconds: 2.4, extraContainerSeconds: 0 });
    expect(state.metrics.containerActiveMs).toBe(0);
    settleEpisodeOnStop(state, 5_000, "explicit_stop");
    expect(snapshot(30_000)).toMatchObject({ phase: "stopped", totalContainerSeconds: 5, extraContainerSeconds: 0, coldStartCount: 1 });

    recordWorkspaceOpBegin(state, { now: 60_000, coldBoot: true, keepalive });
    recordWorkspaceOpEnd(state, { finishedAt: 62_000, durationMs: 2_000, isFirstOp: true, failed: false });
    expect(snapshot(300_000).totalContainerSeconds).toBe(187);
    recordWorkspaceOpBegin(state, { now: 300_000, coldBoot: true, keepalive });
    expect(state.metrics.containerActiveMs).toBe(187_000);
    settleEpisodeOnStop(state, 301_000, "observed_stopped");
    expect(snapshot(302_000)).toMatchObject({ totalContainerSeconds: 188, extraContainerSeconds: 0, coldStartCount: 3 });
  });

  it("settles a failed initial mount only if the container started and stays stopped after ready", () => {
    const policy = defaultSandboxLifecyclePolicy();
    const state = emptyLifecycleState();
    const keepalive = evaluateKeepalive(state, policy, "layerfs", 0);
    const failedReady = (now: number) => recordWorkspaceOpBegin(state, { now, coldBoot: true, containerRunning: false, keepalive });
    failedReady(1_000);
    expect(state.episode).toBeNull();
    expect(state.metrics).toMatchObject({ containerActiveMs: 0, coldStartCount: 0 });

    recordContainerStart(state, keepalive.idleMs, 2_000, false);
    settleEpisodeOnStop(state, 5_250, "explicit_stop");
    failedReady(6_000);
    expect(state.episode).toBeNull();
    expect(state.metrics).toMatchObject({ containerActiveMs: 3_250, coldStartCount: 1, prewarmWasted: 0, prewarmExtraMs: 0, keepaliveExtraMs: 0 });
    expect(settleEpisodeOnStop(state, 30_000, "observed_stopped")).toBe(false);
  });

  it("counts shared submount and isolated snapshot parent boots including activity past base idle", () => {
    const policy = defaultSandboxLifecyclePolicy();
    const state = emptyLifecycleState();
    const snapshot = (now: number) => buildLifecycleSnapshot(state, policy, { containerAvailable: true, containerRunning: !!state.episode, now });
    recordContainerStart(state, SANDBOX_BASE_IDLE_MS, 0, false);
    expect(state.episode?.lastOpAt).toBeNull();
    expect(snapshot(4_000)).toMatchObject({ totalContainerSeconds: 4, extraContainerSeconds: 0, workspaceOpCount: 0, coldStartCount: 1, idleExpiresAt: 180_000 });
    expect(recordDemandActivity(state, 120_000)).toBe(true);
    expect(snapshot(250_000)).toMatchObject({ totalContainerSeconds: 250, extraContainerSeconds: 0, idleExpiresAt: 300_000 });
    settleEpisodeOnStop(state, 250_000, "explicit_stop");
    expect(snapshot(260_000)).toMatchObject({ phase: "stopped", totalContainerSeconds: 250, extraContainerSeconds: 0, coldStartCount: 1 });

    recordContainerStart(state, SANDBOX_BASE_IDLE_MS, 300_000, false);
    expect(recordDemandActivity(state, 315_000)).toBe(true);
    settleEpisodeOnStop(state, 385_896, "explicit_stop");
    expect(snapshot(400_000)).toMatchObject({ phase: "stopped", totalContainerSeconds: 335.9, extraContainerSeconds: 0, coldStartCount: 2, prewarmWasted: 0 });

    beginPrewarmEpisode(state, 120_000, 410_000);
    expect(recordDemandActivity(state, 420_000)).toBe(false);
    recordContainerStart(state, SANDBOX_BASE_IDLE_MS, 450_000, false);
    expect(state.episode).toMatchObject({ origin: "demand", bootedAt: 450_000 });
    expect(state.metrics).toMatchObject({ prewarmWasted: 1, coldStartCount: 3 });
  });

  it("preserves active keepalive accounting on demand activity and settles tail when extending past deadline", () => {
    const policy = defaultSandboxLifecyclePolicy();
    const state = emptyLifecycleState();
    const snapshot = (now: number) => buildLifecycleSnapshot(state, policy, { containerAvailable: true, containerRunning: !!state.episode, now });
    const keepalive = { idleMs: 600_000, extended: true, reason: "active" } as const;
    recordContainerStart(state, keepalive.idleMs, 0, false);
    recordWorkspaceOpBegin(state, { now: 40_000, coldBoot: true, containerRunning: true, keepalive });

    expect(recordDemandActivity(state, 340_000)).toBe(false);
    expect(state.episode).toMatchObject({ lastOpAt: 40_000, appliedIdleMs: 600_000, extraKeepaliveMs: 0 });
    expect(snapshot(340_000)).toMatchObject({ keepaliveActive: true, keepaliveExtraSec: 120, idleExpiresAt: 640_000 });

    const hit = recordWorkspaceOpBegin(state, { now: 400_000, coldBoot: false, keepalive });
    expect(hit.wasKeepaliveHit).toBe(true);
    expect(state.metrics.keepaliveExtraMs).toBe(180_000);
    expect(state.episode).toMatchObject({ lastOpAt: 400_000, appliedIdleMs: 600_000, extraKeepaliveMs: 180_000 });

    expect(recordDemandActivity(state, 900_000)).toBe(true);
    expect(state.episode).toMatchObject({ lastOpAt: 900_000, appliedIdleMs: SANDBOX_BASE_IDLE_MS, extraKeepaliveMs: 500_000 });
    expect(state.metrics.keepaliveExtraMs).toBe(500_000);
    expect(state.keepaliveBudgetWindow).toEqual([
      { at: 400_000, ms: 180_000 },
      { at: 900_000, ms: 320_000 },
    ]);
    expect(snapshot(900_000)).toMatchObject({ keepaliveActive: false, keepaliveExtraSec: 500, idleExpiresAt: 1_080_000 });

    const cappedState = emptyLifecycleState();
    recordContainerStart(cappedState, keepalive.idleMs, 0, false);
    recordWorkspaceOpBegin(cappedState, { now: 40_000, coldBoot: true, containerRunning: true, keepalive });
    expect(recordDemandActivity(cappedState, 700_000)).toBe(true);
    expect(cappedState.episode).toMatchObject({ lastOpAt: 700_000, appliedIdleMs: SANDBOX_BASE_IDLE_MS, extraKeepaliveMs: 420_000 });
    expect(cappedState.metrics.keepaliveExtraMs).toBe(420_000);
    expect(cappedState.keepaliveBudgetWindow).toEqual([{ at: 700_000, ms: 420_000 }]);
  });

  it("keeps the turn and keepalive when scratch starts lazily after ready", () => {
    const state = emptyLifecycleState();
    const keepalive = { idleMs: 600_000, extended: true, reason: "active" } as const;
    recordWorkspaceOpBegin(state, { now: 0, coldBoot: true, containerRunning: false, keepalive, turnId: "t1" });
    recordContainerStart(state, keepalive.idleMs, 1_000, false);
    recordWorkspaceOpEnd(state, { finishedAt: 3_000, durationMs: 3_000, isFirstOp: true, failed: false, turnId: "t1" });
    expect(state.episode).toMatchObject({ bootedAt: 1_000, lastOpAt: 3_000, extensionCount: 1, lastTurnKey: "t1" });
    settleEpisodeOnStop(state, 184_000, "explicit_stop");
    expect(state.metrics).toMatchObject({ containerActiveMs: 183_000, keepaliveExtraMs: 1_000, coldStartCount: 1 });
  });

  it("defaults missing runtime to zero when restoring older lifecycle metrics", () => {
    const state = emptyLifecycleState();
    state.metrics.coldStartCount = 3;
    Reflect.deleteProperty(state.metrics, "containerActiveMs");
    expect(cloneLifecycleState(state).metrics).toMatchObject({ coldStartCount: 3, containerActiveMs: 0 });
  });

  it("activates keepalive only for active windows and enforces extension & budget caps", () => {
    const t0 = 1_700_000_000_000;
    const policy = defaultSandboxLifecyclePolicy({ SANDBOX_KEEPALIVE_ENABLED: "true" });
    policy.keepalive.maxConsecutiveExtensions = 2;
    policy.keepalive.maxExtraRuntimeMs = 15 * 60_000;
    const state = emptyLifecycleState();

    // First op has < minRecentOps (2) recent ops -> stays on 3m baseline
    const d1 = evaluateKeepalive(state, policy, "layerfs", t0);
    expect(d1).toEqual({ idleMs: 180_000, extended: false, reason: "not_active" });
    const tr1 = recordWorkspaceOpBegin(state, { now: t0, coldBoot: true, keepalive: d1, turnId: "t1", turnFirst: true });
    expect(tr1).toEqual({ wasColdStart: true, wasPrewarmHit: false, wasKeepaliveHit: false, isFirstOp: true });
    recordWorkspaceOpEnd(state, { finishedAt: t0 + 3000, durationMs: 3000, isFirstOp: tr1.isFirstOp, failed: false });

    // Second op within activeWindowMs activates 10m keepalive
    const t1 = t0 + 40_000;
    const d2 = evaluateKeepalive(state, policy, "layerfs", t1);
    expect(d2).toEqual({ idleMs: 600_000, extended: true, reason: "active" });
    const tr2 = recordWorkspaceOpBegin(state, { now: t1, coldBoot: false, keepalive: d2, turnId: "t1", turnFirst: false });
    expect(tr2.wasKeepaliveHit).toBe(false);
    expect(state.metrics.keepaliveArmedCount).toBe(1);
    recordWorkspaceOpEnd(state, { finishedAt: t1 + 400, durationMs: 400, isFirstOp: tr2.isFirstOp, failed: false });

    // storageScope="layerfs" skips scratch workspaces even when active
    const layerfsOnly = structuredClone(policy);
    layerfsOnly.keepalive.storageScope = "layerfs";
    expect(evaluateKeepalive(state, layerfsOnly, "scratch", t1 + 10_000)).toEqual({
      idleMs: 180_000,
      extended: false,
      reason: "storage_scope",
    });

    // Op after 5 minutes (crossing 3m baseline under 10m keepalive) scores keepalive hit & extra runtime
    const t2 = t1 + 5 * 60_000;
    const liveDuringKeepalive = buildLifecycleSnapshot(state, policy, { containerAvailable: true, containerRunning: true, now: t2 });
    expect(liveDuringKeepalive.phase).toBe("running_keepalive");
    expect(liveDuringKeepalive.keepaliveActive).toBe(true);
    expect(liveDuringKeepalive.keepaliveExtraSec).toBeCloseTo(120, 0);
    expect(liveDuringKeepalive).toMatchObject({ totalContainerSeconds: 340, extraContainerSeconds: 119.6 });

    const d3 = evaluateKeepalive(state, policy, "layerfs", t2);
    expect(d3).toEqual({ idleMs: 600_000, extended: true, reason: "active" });
    const tr3 = recordWorkspaceOpBegin(state, { now: t2, coldBoot: false, keepalive: d3, turnId: "t2", turnFirst: true });
    expect(tr3.wasKeepaliveHit).toBe(true);
    expect(state.metrics.keepaliveHitCount).toBe(1);
    recordWorkspaceOpEnd(state, { finishedAt: t2 + 350, durationMs: 350, isFirstOp: tr3.isFirstOp, failed: false });

    // Next op after another 5m hits maxConsecutiveExtensions=2 -> falls back to 3m baseline
    const t3 = t2 + 5 * 60_000;
    const d4 = evaluateKeepalive(state, policy, "layerfs", t3);
    expect(d4).toEqual({ idleMs: 180_000, extended: false, reason: "capped_extensions" });
    recordWorkspaceOpBegin(state, { now: t3, coldBoot: false, keepalive: d4, turnId: "t3", turnFirst: true });
    expect(state.metrics.keepaliveCappedCount).toBe(1);

    // Subsequent op within 3m of fallback stays capped for the remainder of the container episode
    expect(evaluateKeepalive(state, policy, "layerfs", t3 + 60_000)).toEqual({
      idleMs: 180_000,
      extended: false,
      reason: "capped_extensions",
    });

    const snap = buildLifecycleSnapshot(state, policy, { containerAvailable: true, containerRunning: true, now: t3 + 100 });
    expect(snap.coldStartCount).toBe(1);
    expect(snap.warmHitCount).toBe(3);
    expect(snap.coldStartRatio).toBe(0.25);
    expect(snap.firstOpP50Ms).toBe(350);
    expect(snap.firstOpP95Ms).toBe(3000);
    expect(percentileMs([100, 200, 300, 400, 500], 0.95)).toBe(500);
  });

  it("accounts for prewarm hits, wasted stops, failures, cooldowns, and rolling budget caps", () => {
    const t0 = 1_700_000_000_000;
    const policy = defaultSandboxLifecyclePolicy({ SANDBOX_PREWARM_ENABLED: "true" });
    policy.prewarm.cooldownMs = 30_000;
    policy.prewarm.maxExtraRuntimeMs = 150_000;
    const state = emptyLifecycleState();

    // 1. Prewarmed then wasted when container stops without ops -> cooldown + budget accrue
    const e1 = evaluatePrewarmEligibility(state, policy, "layerfs", t0);
    expect(e1.allowed).toBe(true);
    beginPrewarmEpisode(state, 120_000, t0);
    expect(buildLifecycleSnapshot(state, policy, { containerAvailable: true, containerRunning: true, now: t0 + 10_000 }).phase).toBe("running_prewarmed");
    expect(settleEpisodeOnStop(state, t0 + 90_000, "observed_stopped")).toBe(true);
    expect(state.metrics.prewarmWasted).toBe(1);
    expect(state.metrics.prewarmExtraMs).toBe(90_000);
    expect(state.metrics.containerActiveMs).toBe(90_000);

    // During cooldown (< 30s after waste) -> denied
    expect(evaluatePrewarmEligibility(state, policy, "layerfs", t0 + 100_000)).toEqual({ allowed: false, reason: "cooldown" });

    // 2. After cooldown -> fails once -> enters cooldown again, no error leaked into firstOp samples
    const tFail = t0 + 130_000;
    expect(evaluatePrewarmEligibility(state, policy, "layerfs", tFail).allowed).toBe(true);
    beginPrewarmEpisode(state, 120_000, tFail);
    recordPrewarmFailure(state, tFail + 5_000);
    expect(state.metrics.prewarmFailures).toBe(1);
    expect(state.metrics.containerActiveMs).toBe(95_000);
    expect(evaluatePrewarmEligibility(state, policy, "layerfs", tFail + 10_000)).toEqual({ allowed: false, reason: "cooldown" });

    // 3. After cooldown -> prewarm hit consumes prewarm episode cleanly
    const tHit = tFail + 40_000;
    expect(evaluatePrewarmEligibility(state, policy, "layerfs", tHit).allowed).toBe(true);
    beginPrewarmEpisode(state, 120_000, tHit);
    recordContainerStart(state, 120_000, tHit + 1_000);
    const keepalive = evaluateKeepalive(state, policy, "layerfs", tHit + 65_000);
    const hitTr = recordWorkspaceOpBegin(state, { now: tHit + 65_000, coldBoot: false, keepalive, turnId: "hit", turnFirst: true });
    expect(hitTr).toEqual({ wasColdStart: false, wasPrewarmHit: true, wasKeepaliveHit: false, isFirstOp: true });
    recordWorkspaceOpEnd(state, { finishedAt: tHit + 65_380, durationMs: 380, isFirstOp: true, failed: false });

    // Rolling prewarm budget used = 90s + 5s + 65s = 160s >= 150s -> budget cap denies next prewarm
    expect(evaluatePrewarmEligibility(state, policy, "layerfs", tHit + 70_000)).toEqual({ allowed: false, reason: "budget" });

    const snap = buildLifecycleSnapshot(state, policy, { containerAvailable: true, containerRunning: true, now: tHit + 70_000 });
    expect(snap.prewarmAttempts).toBe(3);
    expect(snap.prewarmHits).toBe(1);
    expect(snap.prewarmWasted).toBe(1);
    expect(snap.prewarmFailures).toBe(1);
    expect(snap.prewarmHitRate).toBe(0.5);
    expect(snap.prewarmExtraSec).toBe(160);
    expect(snap).toMatchObject({ totalContainerSeconds: 165, extraContainerSeconds: 160 });
    expect(snap.firstOpP50Ms).toBe(380);
    settleEpisodeOnStop(state, tHit + 70_000, "explicit_stop");
    expect(state.metrics.containerActiveMs).toBe(165_000);
  });

  it("targets only explicit or active workspaces and ignores plain chat, r2-only, and event turns", () => {
    const now = 1_700_000_000_000;
    const base = { kind: "message" as const, currentGeneration: 2, recentWindowMs: 15 * 60_000, nowMs: now };

    expect(resolvePrewarmIntent({ ...base, text: "你好，今天怎么样？" })).toBeNull();
    expect(resolvePrewarmIntent({ ...base, text: "谢谢！" })).toBeNull();
    expect(resolvePrewarmIntent({ ...base, text: "LayerFS 是什么意思" })).toBeNull();
    expect(resolvePrewarmIntent({ ...base, text: "读取 r2://home/report.md 看看" })).toBeNull();
    expect(resolvePrewarmIntent({ ...base, kind: "event", text: "运行 /workspace/a.sh" })).toBeNull();
    expect(resolvePrewarmIntent({ ...base, inboundMail: true, text: "运行 /workspace/a.sh" })).toBeNull();
    expect(resolvePrewarmIntent({ ...base, kind: "subagent", text: "子任务完成，改了 /workspace/app.ts" })).toBeNull();

    const sbxId = "sbx:11111111-1111-4111-8111-111111111111";
    expect(resolvePrewarmIntent({ ...base, text: `请在 ${sbxId} 里跑测试` })).toEqual({
      kind: "resource",
      resourceId: sbxId,
      reason: "message_sandbox_id",
    });
    expect(resolvePrewarmIntent({ ...base, text: "看看 /workspace/src/main.ts 第 10 行" })).toEqual({
      kind: "default",
      reason: "explicit_workspace_path",
    });
    expect(resolvePrewarmIntent({ ...base, text: "用 bash 跑一下 npm test" })).toEqual({
      kind: "default",
      reason: "explicit_workspace_command",
    });

    // Follow-up action verb reuses same-generation recent workspace within window, ignoring stale generation/window
    expect(resolvePrewarmIntent({
      ...base,
      text: "再运行一次测试看看报错",
      recentWorkspace: { name: "resource:abc", at: now - 60_000, generation: 2 },
    })).toEqual({
      kind: "named",
      sandboxName: "resource:abc",
      reason: "recent_workspace",
    });
    expect(resolvePrewarmIntent({
      ...base,
      text: "再运行一次测试看看报错",
      recentWorkspace: { name: "resource:abc", at: now - 60_000, generation: 1 },
    })).toBeNull();
    expect(resolvePrewarmIntent({
      ...base,
      text: "再运行一次测试看看报错",
      recentWorkspace: { name: "resource:abc", at: now - 20 * 60_000, generation: 2 },
    })).toBeNull();
  });

  it("computes episodeIdleDeadline and counts per-workspace firstOp on new turnId even when turnFirst=false", () => {
    const policy = defaultSandboxLifecyclePolicy();
    const state = emptyLifecycleState();
    const t0 = 1_700_000_000_000;

    expect(episodeIdleDeadline(null)).toBeNull();
    beginPrewarmEpisode(state, 120_000, t0);
    expect(episodeIdleDeadline(state.episode)).toBe(t0 + 120_000);

    // Prewarm hit counts firstOp once; second op in same turn does not double-count
    const kaOff = evaluateKeepalive(state, policy, "layerfs", t0 + 10_000);
    const hit1 = recordWorkspaceOpBegin(state, { now: t0 + 10_000, coldBoot: false, keepalive: kaOff, turnId: "turn-a", turnFirst: true });
    expect(hit1.wasPrewarmHit).toBe(true);
    expect(hit1.isFirstOp).toBe(true);
    recordWorkspaceOpEnd(state, { finishedAt: t0 + 10_250, durationMs: 250, isFirstOp: hit1.isFirstOp, failed: false });
    expect(episodeIdleDeadline(state.episode)).toBe(t0 + 10_250 + 180_000);

    const sameTurn = recordWorkspaceOpBegin(state, { now: t0 + 12_000, coldBoot: false, keepalive: kaOff, turnId: "turn-a", turnFirst: false });
    expect(sameTurn.isFirstOp).toBe(false);
    recordWorkspaceOpEnd(state, { finishedAt: t0 + 12_100, durationMs: 100, isFirstOp: sameTurn.isFirstOp, failed: false });

    // Even if caller passed turnFirst=false (e.g. legacy turn-only tracking across multiple running stores),
    // a new turnId for this workspace still records its firstOp once without counting subsequent ops in turn-b.
    const nextTurnWrongFlag = recordWorkspaceOpBegin(state, { now: t0 + 25_000, coldBoot: false, keepalive: kaOff, turnId: "turn-b", turnFirst: false });
    expect(nextTurnWrongFlag.isFirstOp).toBe(true);
    recordWorkspaceOpEnd(state, { finishedAt: t0 + 25_400, durationMs: 400, isFirstOp: nextTurnWrongFlag.isFirstOp, failed: false });

    const nextTurnSecondOp = recordWorkspaceOpBegin(state, { now: t0 + 26_000, coldBoot: false, keepalive: kaOff, turnId: "turn-b", turnFirst: false });
    expect(nextTurnSecondOp.isFirstOp).toBe(false);
    recordWorkspaceOpEnd(state, { finishedAt: t0 + 26_150, durationMs: 150, isFirstOp: nextTurnSecondOp.isFirstOp, failed: false });

    const snap = buildLifecycleSnapshot(state, policy, { containerAvailable: true, containerRunning: true, now: t0 + 27_000 });
    expect(snap.firstOpCount).toBe(2);
    expect(snap.lastFirstOpMs).toBe(400);
  });
});
