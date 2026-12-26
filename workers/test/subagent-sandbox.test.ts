import { abortAllDurableObjects, env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEST_GROUP,
  TOKEN,
  admin,
  adminStatus,
  child,
  createSubagentFixture,
  gate,
  idOf,
  input,
  login,
  onlySubagent,
  reports,
  rows,
  sandboxRuntimeFixture,
  seedThreadInput,
  spawn,
  thread,
  threadView,
  twoModels,
  fakeRemote,
} from "./helpers";
import { createRegistry } from "@earendil-works/pi-durable";
import { Check } from "typebox/value";
import { installDelegatedCapabilities } from "../src/mcp/delegated";
import { workspaceExecutionEnv } from "../src/sandbox/execution-env";
import { deriveLayerfsBranchId, isValidLayerfsBranchName, isValidLayerfsCommitOrBranchRef, isValidLayerfsCommitRef } from "../src/sandbox/layerfs-identity";
import { SandboxToolCreateSchema } from "../src/sandbox/resources";
import { sha256Hex } from "../src/shared/hash";
import { createSubagentCapabilityHost } from "../src/mcp/delegated";
import { ModelAlarm } from "../src/models";
import { toolNames } from "../src/mcp/config";
import { SandboxError } from "../src/sandbox/client";
import { SandboxDO } from "../src/sandbox/do";
import { WorkspaceManager } from "../src/sandbox/workspace";
import { defaultSandboxLifecyclePolicy } from "../src/sandbox/lifecycle";
import { CloudflareWorkspaceResourcesDO, defaultSandboxId } from "../src/sandbox/resources";
import { SubagentDO } from "../src/subagent/do";
import { PROGRESS_NUDGE_MS, STALL_THRESHOLD_MS, WATCH_INTERVAL_MS, reportText } from "../src/subagent/model";
import { ThreadSubagentRuntime } from "../src/thread/subagent";
import type { ParentSubagents } from "../src/subagent/parent";
import { ThreadDO } from "../src/thread";
import type { SubagentView } from "../src/subagent/parent";
import worker from "../src/index";

afterEach(async () => {
  for (const key of ["LAYERFS_STORE", "LAYERFS_STORE_TOKEN", "LAYERFS_SIGNING_KEY", "LAYERFS_MAX_BYTES"]) {
    delete (env as unknown as Record<string, unknown>)[key];
  }
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});


describe("subagent isolated sandbox allocation, cancel fan-out, and read-only guards", () => {
  it("supports subagent(spawn, sandbox='isolated'), enforces sandbox_manage policy & clean validation, and runs isolated + r2:// reads while shared bash is pinned", async () => {
    const ownerSbx = env.SANDBOX.getByName("owner");
    await ownerSbx.writeObject("shared/marker.txt", "r2-marker-body");
    let ownerExecStarted = false;
    let releaseOwnerExec: (() => void) | undefined;
    let ownerExecReleased = false;
    let ownerReady = false;
    await runInDurableObject(ownerSbx, inst => {
      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      Object.assign(wsDeps, {
        runtimeReady: () => ownerReady,
        resetRuntime: async () => { const prev = ownerReady; ownerReady = false; return prev; },
        runtime: {
          ...sandboxRuntimeFixture().client,
          exec: async (cmd: string) => {
            ownerReady = true;
            if (cmd.includes("long-shared-job")) {
              ownerExecStarted = true;
              await new Promise<void>(resolve => {
                releaseOwnerExec = resolve;
              });
            }
            return { stdout: `done:${cmd}`, stderr: "", code: 0, timedOut: false, truncated: false };
          },
        },
      });
    });

    // Spy on SandboxDO.run for isolated resources by wiring prototype or intercepting via SandboxDO.prototype
    const origRun = SandboxDO.prototype.run;
    vi.spyOn(SandboxDO.prototype, "run").mockImplementation(async function (this: SandboxDO, req) {
      const wsDeps = (this as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      if (!(wsDeps as { __isoWired?: boolean }).__isoWired && (this as unknown as { ctx: DurableObjectState }).ctx.id.toString() !== env.SANDBOX.idFromName("owner").toString()) {
        const host = sandboxRuntimeFixture();
        Object.assign(wsDeps, { __isoWired: true, runtime: host.client, runtimeReady: host.ready, resetRuntime: host.reset });
      }
      return origRun.call(this, req);
    });

    const { outputs } = twoModels([
      // Validation errors & model precheck without leaking isolated slots
      { tool: "subagent", args: { action: "list", sandbox: "isolated" } },
      { tool: "subagent", args: { action: "spawn", task: "冲突参数", sandboxId: defaultSandboxId("owner"), sandbox: "isolated" } },
      { tool: "subagent", args: { action: "spawn", task: "storage缺isolated", sandboxStorage: "layerfs" } },
      { tool: "subagent", args: { action: "spawn", task: "无效模型", sandbox: "isolated", model: { provider: "missing", id: "bad" } } },
      { text: "校验完成" },
      // External QQ & autonomous schedule denial for sandbox='isolated'
      { tool: "subagent", args: { action: "spawn", task: "外部越权隔离", sandbox: "isolated" } },
      { text: "外部拒绝对话" },
      { tool: "subagent", args: { action: "spawn", task: "自主越权隔离", sandbox: "isolated" } },
      { text: "自主拒绝对话" },
      // 1) Shared long bash child on owner workspace
      spawn("长耗时共享构建", { summary: "共享沙箱长耗时执行" }),
      { text: "已派出长任务" },
      // 2) Isolated child spawned while shared bash is pinned inside execute()
      spawn("隔离并行写入并读取", { summary: "隔离沙箱并行执行", sandbox: "isolated" }),
      { text: "已派出隔离任务" },
      { text: "收到隔离任务结果" },
      // 3) Shared r2:// read child spawned while shared bash is still pinned inside execute()
      spawn("同工作区无锁读取 r2 标记", { summary: "同工作区读取 r2 对象" }),
      { text: "已派出 r2 读取任务" },
      { text: "收到 r2 读取结果" },
    ], [
      // Child 1: long bash on shared owner SandboxDO (remains blocked until cancelled)
      { tool: "codemode", args: { code: 'text(await tools.bash({ command: "long-shared-job" }))' } },
      // Child 2: isolated write + read + bash on dedicated SandboxDO
      { tool: "codemode", args: { code: 'await tools.write({ path: "iso.txt", content: "iso-data" }); const r = await tools.read({ path: "iso.txt" }); const b = await tools.bash({ command: "echo iso-ok" }); text(JSON.stringify({ text: r.text, bash: b }));' } },
      { text: "隔离任务完成" },
      // Child 3: r2:// read on shared owner SandboxDO without waiting on long bash
      { tool: "codemode", args: { code: 'const r = await tools.read({ path: "r2://shared/marker.txt" }); text(r.text);' } },
      { text: "r2 读取完成" },
    ]);

    try {
      const resourcesDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
      // Validation errors + invalid model never create extra resources
      await thread("owner").submit(input(801, "校验参数与无效模型", 10000001));
      expect(outputs.parent[0]).toContain("只用于 spawn");
      expect(outputs.parent[1]).toContain("不能同时传入");
      expect(outputs.parent[2]).toContain("sandboxStorage 仅可与");
      expect(outputs.parent[3]).toContain("目标模型不可用");
      expect((await resourcesDo.list("owner")).resources).toHaveLength(1);

      // Attempting to grant sandbox_manage to external/autonomous is ignored by normalizeToolPolicy, and both remain denied
      const pol = await env.REGISTRY.getByName("main").toolPolicy();
      const attemptUnlock = await env.REGISTRY.getByName("main").putToolPolicy({
        ...pol.value,
        background: [...pol.value.background, "sandbox_manage"],
        external: [...pol.value.external, "sandbox_manage"],
      }, pol.revision);
      expect(attemptUnlock.ok).toBe(true);
      if (attemptUnlock.ok) {
        expect(attemptUnlock.current.value.background).not.toContain("sandbox_manage");
        expect(attemptUnlock.current.value.external).not.toContain("sandbox_manage");
      }

      // External QQ denied sandbox='isolated'
      await thread("owner").submit(input(802, "外部尝试隔离子任务", 10000004, 200000001, true));
      expect(outputs.parent[4]).toContain("无权新建或指定该工作区");

      // Autonomous schedule turn denied sandbox='isolated' (sandbox_manage is owner-only)
      expect(await thread("owner").deliverAutonomous({ messageId: "schedule:iso-deny:1", text: "自主尝试隔离" })).toBe("accepted");
      await vi.waitFor(async () => {
        expect(outputs.parent.length).toBeGreaterThanOrEqual(6);
        expect(await rows<{ status: string }>("owner", "SELECT status FROM inbound WHERE message_id = ?", "schedule:iso-deny:1")).toEqual([{ status: "done" }]);
      }, { timeout: 5_000 });
      expect(outputs.parent[5]).toContain("无权新建或指定该工作区");
      if (attemptUnlock.ok) await env.REGISTRY.getByName("main").putToolPolicy(pol.defaults, attemptUnlock.current.revision);

      // Spawn Child 1 (shared long bash) and wait until it is pinned inside SandboxDO execute()
      await thread("owner").submit(input(804, "先派共享长任务", 10000001));
      await vi.waitFor(() => {
        expect(ownerExecStarted).toBe(true);
      }, { timeout: 3_000, interval: 10 });

      // Spawn Child 2 (sandbox='isolated') while Child 1 is STILL blocked inside execute()
      await thread("owner").submit(input(805, "长任务执行中派隔离子任务", 10000001));
      const isoReport = await reports("owner", 1);
      expect(isoReport[0]?.text).toContain("隔离任务完成");
      expect(outputs.child.some(o => o.includes("iso-data") && o.includes("ok"))).toBe(true);
      const listAfterIso = await resourcesDo.list("owner");
      expect(listAfterIso.resources).toHaveLength(2);
      const isoResource = listAfterIso.resources.find(r => r.id !== listAfterIso.assignedSandboxId)!;
      expect(outputs.parent.some(o => o.includes(`独立工作区 ${isoResource.id}`))).toBe(true);
      const isoTel = await env.SANDBOX.getByName(isoResource.name).telemetry();
      expect(isoTel.timing.maxQueueMs).toBe(0);
      expect(isoTel.timing.contendedOps).toBe(0);

      // Spawn Child 3 (r2:// read on shared owner SandboxDO) while Child 1 is STILL blocked inside execute()
      await thread("owner").submit(input(806, "长任务执行中派 r2 无锁读取", 10000001));
      const r2Reports = await reports("owner", 2);
      expect(r2Reports[1]?.text).toContain("r2 读取完成");
      expect(outputs.child.at(-1)).toContain("r2-marker-body");

      // Cancel Child 1 while blocked -> Child 2's isolated workspace stays intact and deletable after completion
      const runningSub = (await threadView("owner").subagentList()).find(s => s.status === "running")!;
      await env.THREAD.getByName("owner").cancelSubagent(runningSub.id);
      expect(await env.SANDBOX.getByName(isoResource.name).readFile("iso.txt")).toMatchObject({ text: "iso-data" });

      // Purge + delete isolated resource
      await env.SANDBOX.getByName(isoResource.name).purge();
      expect(await resourcesDo.delete("owner", isoResource.id)).toMatchObject({ deleted: true });

      // Release Child 1's blocked exec cleanly
      ownerExecReleased = true;
      await runInDurableObject(ownerSbx, () => {
        releaseOwnerExec?.();
      });
      await vi.waitFor(async () => expect((await child("owner", runningSub.id).status())?.meta.status).toBe("cancelled"), { timeout: 5_000 });
    } finally {
      if (!ownerExecReleased) {
        await runInDurableObject(ownerSbx, () => {
          releaseOwnerExec?.();
        }).catch(() => {});
      }
    }
  });

  it("prevents isolated sandbox slot leaks on timeoutMs/model/admission/storage errors and keeps same-seed replays safe", async () => {
    const resourcesDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const createSpy = vi.spyOn(CloudflareWorkspaceResourcesDO.prototype, "create");
    const purgeSpy = vi.spyOn(SandboxDO.prototype, "purge");

    // 1. Pre-allocation checks: invalid timeoutMs & model() failure never allocate a 256-slot resource
    twoModels([
      { tool: "subagent", args: { action: "spawn", task: "超时边界溢出", summary: "超时溢出检查", sandbox: "isolated", timeoutMs: Number.MAX_SAFE_INTEGER } },
      { text: "拦截超时溢出" },
    ], []);

    await thread("owner").submit(input(810, "用溢出 timeoutMs 尝试隔离派发", 10000001));
    expect((await resourcesDo.list("owner")).resources).toHaveLength(1);
    expect(createSpy).not.toHaveBeenCalled();

    // Seed an active owner inbound message row on owner ThreadDO so caller() resolves a valid owner turn
    await seedThreadInput("owner", 10000001, 811);

    // 2. SubagentDO.start() failure rolls back newly created isolated resource & strips sandboxId; same-seed replay does not reallocate or return deleted sandboxId
    const startSpy = vi.spyOn(SubagentDO.prototype, "start").mockRejectedValueOnce(new Error("start_boom"));
    const replayToolOutputs = await runInDurableObject(thread("owner"), async inst => {
      const host = inst as unknown as {
        database: { get<T>(sql: string, ...args: unknown[]): Promise<T | undefined> };
        subagents: ParentSubagents;
        subagentHost: { subagentCaller: ThreadSubagentRuntime["subagentCaller"]; deps: { env: Record<string, unknown> } };
      };
      const inbound = await host.database.get<Record<string, unknown>>(
        "SELECT * FROM inbound ORDER BY rowid DESC LIMIT 1",
      );
      expect(inbound).toBeTruthy();

      const mkApi = (taskId: string) => ({ conversationId: "conv:leak-check", taskId } as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[1]);
      const ctx = {} as unknown as Parameters<ReturnType<ParentSubagents["tool"]>["execute"]>[2];
      const callerFn: Parameters<ParentSubagents["tool"]>[0] = (api, _c, sel) => {
        void api;
        return host.subagentHost.subagentCaller(inbound as never, sel);
      };

      // First test failing model() before allocation
      const failingModelTool = host.subagents.tool(callerFn, async () => { throw new Error("model_unavailable"); });
      await expect(failingModelTool.execute(
        { action: "spawn", task: "模型解析失败", summary: "模型失败无泄漏", sandbox: "isolated" },
        mkApi("task-model-fail"),
        ctx,
      )).rejects.toThrow("model_unavailable");
      expect(createSpy).not.toHaveBeenCalled();

      // Now run failing SubagentDO.start() on a fresh deterministic seed
      const tool = host.subagents.tool(callerFn, async () => ({ provider: "faux", id: "test" }));
      const firstFail = await tool.execute(
        { action: "spawn", task: "启动失败隔离任务", summary: "启动失败回收", sandbox: "isolated" },
        mkApi("task-start-fail"),
        ctx,
      );
      // Same-seed replay must NOT allocate a resource or expose a deleted sandboxId
      const replayFail = await tool.execute(
        { action: "spawn", task: "启动失败隔离任务", summary: "启动失败回收", sandbox: "isolated" },
        mkApi("task-start-fail"),
        ctx,
      );
      const listAfterFail = await tool.execute({ action: "list" }, mkApi("task-list-after-fail"), ctx);

      // Next, test replay of an ALREADY-admitted isolated child preserves its active sandbox
      const admittedFirst = await tool.execute(
        { action: "spawn", task: "成功隔离任务", summary: "正常保留工作区", sandbox: "isolated" },
        mkApi("task-admit-ok"),
        ctx,
      );
      const admittedReplay = await tool.execute(
        { action: "spawn", task: "成功隔离任务", summary: "正常保留工作区", sandbox: "isolated" },
        mkApi("task-admit-ok"),
        ctx,
      );

      // Finally, test setStorageMode('layerfs') failure inside subagentCaller rolls back newly allocated resource
      const prevEnv = {
        LAYERFS_STORE: host.subagentHost.deps.env.LAYERFS_STORE,
        LAYERFS_STORE_TOKEN: host.subagentHost.deps.env.LAYERFS_STORE_TOKEN,
        LAYERFS_SIGNING_KEY: host.subagentHost.deps.env.LAYERFS_SIGNING_KEY,
      };
      Object.assign(host.subagentHost.deps.env, {
        LAYERFS_STORE: {},
        LAYERFS_STORE_TOKEN: "tok",
        LAYERFS_SIGNING_KEY: "a".repeat(64),
      });
      const setStorageSpy = vi.spyOn(SandboxDO.prototype, "setStorageMode").mockRejectedValueOnce(new Error("storage_mode_boom"));
      let storageErr = "";
      try {
        await host.subagentHost.subagentCaller(inbound as never, {
          spawn: true,
          sandbox: "isolated",
          sandboxStorage: "layerfs",
          sandboxSeed: "conv:leak-check:task-layerfs-fail",
          sandboxLabel: "切层失败回收",
        });
      } catch (err) {
        storageErr = err instanceof Error ? err.message : "";
      } finally {
        setStorageSpy.mockRestore();
        Object.assign(host.subagentHost.deps.env, prevEnv);
      }

      return { firstFail, replayFail, listAfterFail, admittedFirst, admittedReplay, storageErr };
    });

    expect(startSpy).toHaveBeenCalledTimes(3); // 1 failed start + 2 idempotent start calls for task-admit-ok
    expect(replayToolOutputs.firstFail.isError).toBe(true);
    expect(replayToolOutputs.firstFail.output?.[0]).toMatchObject({ type: "text", text: expect.stringContaining("子 agent 启动失败") });
    expect(replayToolOutputs.replayFail.isError).toBe(true);
    expect(replayToolOutputs.replayFail.output?.[0]).toMatchObject({ type: "text", text: expect.stringContaining("子 agent 启动失败") });
    // list must NOT reference any deleted sandboxId on the failed row
    const listText = (replayToolOutputs.listAfterFail.output?.[0] as { text: string } | undefined)?.text ?? "";
    const failedLine = listText.split("\n").find(l => l.includes("启动失败隔离任务")) ?? "";
    expect(failedLine).toContain("失败");
    expect(failedLine).not.toContain("sbx:");
    // Only 2 resources remain (default owner + the 1 active admitted isolated child; both failed allocations were cleaned up!)
    const finalList = await resourcesDo.list("owner");
    expect(finalList.resources).toHaveLength(2);
    expect(purgeSpy).toHaveBeenCalled();
    expect(replayToolOutputs.storageErr).toBe("storage_mode_boom");
    expect((replayToolOutputs.admittedFirst.output?.[0] as { text: string } | undefined)?.text ?? "").toContain("独立工作区");
    expect((replayToolOutputs.admittedReplay.output?.[0] as { text: string } | undefined)?.text ?? "").toContain("独立工作区");
    // Clean up the 1 admitted child's sandbox
    const okIso = finalList.resources.find(r => r.id !== finalList.assignedSandboxId)!;
    await env.SANDBOX.getByName(okIso.name).purge();
    expect(await resourcesDo.delete("owner", okIso.id)).toMatchObject({ deleted: true });
  });

  const createSubagentCancelHost = async () => {
    fakeRemote();
    await login();
    const sbxRes = await (await worker.fetch(new Request("https://test/admin/threads/owner/workspace/resources", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "cancel-shared", storage: "scratch" }),
    }), { ...env, ADMIN_TOKEN: TOKEN })).json<{ id: string; name: string }>();

    const sbxStub = env.SANDBOX.getByName(sbxRes.name);
    const committedFiles = new Map<string, Uint8Array>();
    let liveFiles = new Map<string, Uint8Array>();
    let containerUp = false;
    const runningAborts = new Map<string, (killed: boolean) => void>();
    const abortCalls: string[] = [];
    let abortBehavior: "ok" | "unknown" = "ok";

    const installWorkspaceHost = async () => {
      await runInDurableObject(sbxStub, inst => {
        const ws = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace;
        ws.deps.runtime = {
          scratchFingerprint: async () => {
            const entries = [...liveFiles.entries()].sort((a, b) => a[0].localeCompare(b[0]));
            const text = entries.map(([k, v]) => `${k}:${v.byteLength}:${new TextDecoder().decode(v)}`).join("|");
            return { empty: entries.length === 0, signature: text || "empty", totalBytes: text.length, fileCount: entries.length, overLimit: false };
          },
          backupScratch: async () => {
            committedFiles.clear();
            for (const [k, v] of liveFiles.entries()) committedFiles.set(k, new Uint8Array(v));
            return { id: `snap-${committedFiles.size}`, dir: "/scratch", size: committedFiles.size };
          },
          restoreScratch: async () => {
            liveFiles = new Map([...committedFiles.entries()].map(([k, v]) => [k, new Uint8Array(v)]));
          },
          readFile: async (p: string) => {
            const v = liveFiles.get(p);
            if (!v) throw new Error("not_found");
            return { text: new TextDecoder().decode(v), startLine: 1, endLine: 1, totalLines: 1 };
          },
          writeFile: async (p: string, c: string | Uint8Array) => {
            const b = typeof c === "string" ? new TextEncoder().encode(c) : new Uint8Array(c);
            liveFiles.set(p, b);
            return { bytes: b.byteLength };
          },
          editFile: async () => ({ replaced: 1 }),
          exec: async (cmd: string, opts: { operationId?: string; signal?: AbortSignal }) => {
            containerUp = true;
            if (cmd.includes("HOLD_EXEC")) {
              liveFiles.set("/scratch/cancelstart.txt", new TextEncoder().encode("started"));
              const killed = await new Promise<boolean>(resolve => {
                const onSignal = () => resolve(false);
                opts.signal?.addEventListener("abort", onSignal, { once: true });
                runningAborts.set(opts.operationId ?? "", k => {
                  opts.signal?.removeEventListener("abort", onSignal);
                  resolve(k);
                });
              });
              runningAborts.delete(opts.operationId ?? "");
              if (killed) return { stdout: "started", stderr: "", code: null, timedOut: false, aborted: true, truncated: false };
              liveFiles.set("/scratch/cancelend.txt", new TextEncoder().encode("ended"));
              return { stdout: "finished", stderr: "", code: 0, timedOut: false, truncated: false, scratch: { empty: false, signature: "done", totalBytes: 20, fileCount: 2, overLimit: false } };
            }
            if (cmd.includes("WRITE_PEER")) liveFiles.set("/scratch/cancelpeer.txt", new TextEncoder().encode("peer"));
            return { stdout: "peer-ok", stderr: "", code: 0, timedOut: false, truncated: false, scratch: { empty: false, signature: "peer", totalBytes: 4, fileCount: 1, overLimit: false } };
          },
          abortExec: async (input: { operationId: string }) => {
            abortCalls.push(input.operationId);
            if (abortBehavior === "unknown") throw new Error("sandbox_unavailable");
            const killer = runningAborts.get(input.operationId);
            if (killer) { killer(true); return { status: "killed" as const, confirmed: true }; }
            return { status: "not_started" as const, confirmed: true };
          },
        };
        ws.deps.runtimeReady = () => containerUp;
        ws.deps.resetRuntime = async () => { containerUp = false; liveFiles = new Map(); return true; };
      });
    };
    await installWorkspaceHost();
    return {
      sbxRes, sbxStub, runningAborts, abortCalls, installWorkspaceHost,
      setAbortBehavior: (b: "ok" | "unknown") => { abortBehavior = b; },
    };
  };

  it("propagates subagent admin cancel to SandboxDO & RequestsDO with peer isolation, repeat idempotency, and re-spawn", async () => {
    const h = await createSubagentCancelHost();
    twoModels([
      spawn("同伴写入", { sandboxId: h.sbxRes.id }),
      { text: "已派出同伴" },
      { text: "已收到同伴结果" },
      spawn("目标长耗时执行", { sandboxId: h.sbxRes.id }),
      { text: "已派出目标" },
      { tool: "subagent", args: { action: "spawn", task: "重派新任务", sandboxId: h.sbxRes.id } },
      { text: "重派已启动" },
      { text: "已收到重派结果" },
    ], [
      { tool: "codemode", args: { code: 'text(await tools.bash({command:"WRITE_PEER"}));' } },
      { text: "同伴完成" },
      { tool: "codemode", args: { code: 'text(await tools.bash({command:"HOLD_EXEC", timeout:60}));' } },
      { tool: "codemode", args: { code: 'text(await tools.write({path:"respawn.txt", content:"ok"})); text(await tools.read({path:"cancelpeer.txt"}));' } },
      { text: "重派完成" },
    ]);

    expect(await thread("owner").submit(input(800, "同伴写入", 10000001))).toEqual({ status: "done" });
    await reports("owner", 1);
    const peerSub = await onlySubagent("owner");

    expect(await thread("owner").submit(input(801, "并发长耗时目标", 10000001))).toEqual({ status: "done" });
    const targetSub = (await threadView("owner").subagentList()).find(s => s.id !== peerSub.id)!;

    await vi.waitFor(() => expect([...h.runningAborts.keys()].some(op => op.startsWith(`sub:${targetSub.id}:`))).toBe(true), { timeout: 5_000 });
    await vi.waitFor(async () => {
      const reqs = await env.REQUESTS.getByName("main").list({ since: 0, until: Date.now() + 60_000, thread: "owner", actor: targetSub.id, limit: 10 });
      expect(reqs.requests.length).toBeGreaterThan(0);
    }, { timeout: 5_000 });

    const cancelBody = await (await admin("POST", `/admin/subagents/${targetSub.id}/cancel?thread=owner`)).json<{ id: string; status: string; cancellation: { cancelScheduling: boolean; abortRequested: boolean; confirmation: string; stage: string; status: string; mayHaveSideEffects: boolean; message: string } }>();
    expect(cancelBody).toMatchObject({
      id: targetSub.id,
      status: "cancelled",
      cancellation: { cancelScheduling: true, abortRequested: true, confirmation: "confirmed", stage: "executing", status: "aborted_confirmed", mayHaveSideEffects: false },
    });
    expect(h.abortCalls.some(op => op.startsWith(`sub:${targetSub.id}:`))).toBe(true);

    const repeatRes = await (await admin("POST", `/admin/subagents/${targetSub.id}/cancel?thread=owner`)).json<typeof cancelBody>();
    expect(repeatRes).toMatchObject({ id: targetSub.id, status: "cancelled", cancellation: { confirmation: "confirmed", status: "aborted_confirmed", mayHaveSideEffects: false } });

    const [targetSubRow] = await rows<{ origin_json: string }>("owner", "SELECT origin_json FROM subagents WHERE id=?", targetSub.id);
    const targetSourceId = (JSON.parse(targetSubRow!.origin_json) as { sourceInputId: string }).sourceInputId;
    const [parentDispatchRow] = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE message_id=?", targetSourceId);
    await vi.waitFor(async () => {
      const trace = await (await admin("GET", `/admin/threads/owner/trace?turn=${encodeURIComponent(parentDispatchRow!.turn_id)}`)).json<{
        observations: Array<{ id: string; kind: string; actor: string; status: string; cancellation?: { confirmation: string; status: string; mayHaveSideEffects: boolean } }>;
      }>();
      const toolObs = trace.observations.find(o => o.kind === "tool" && o.actor === targetSub.id);
      expect(toolObs).toMatchObject({ status: "aborted", cancellation: { confirmation: "confirmed", status: "aborted_confirmed", mayHaveSideEffects: false } });
      const detail = await (await admin("GET", `/admin/tools/${toolObs!.id}`)).json<{ status: string; result?: { text: string }; cancellation?: { confirmation: string } }>();
      expect(detail.status).toBe("aborted");
      expect(detail.cancellation?.confirmation).toBe("confirmed");
      expect(detail.result?.text).toContain("已确认执行端终止");
    }, { timeout: 5_000 });

    const afterCoding = await runInDurableObject(thread("owner"), i => i.subagentCoding(targetSub.id, { kind: "read", operationId: "after-cancel-r", path: "cancelpeer.txt" }));
    expect(afterCoding.isError).toBe(true);

    expect(await thread("owner").submit(input(802, "重派验证", 10000001))).toEqual({ status: "done" });
    await reports("owner", 2);
    await h.sbxStub.resetRuntime();
    await evictDurableObject(h.sbxStub);
    await h.installWorkspaceHost();
    expect(await h.sbxStub.readFile("cancelpeer.txt")).toMatchObject({ text: "peer" });
    expect(await h.sbxStub.readFile("respawn.txt")).toMatchObject({ text: "ok" });
    await expect((async () => await h.sbxStub.readFile("cancelstart.txt"))()).rejects.toThrow("not_found");
    await expect((async () => await h.sbxStub.readFile("cancelend.txt"))()).rejects.toThrow("not_found");
  });

  it("reports confirmed tool cancel and explicit unknown side-effects warning when abort confirmation fails", async () => {
    const h = await createSubagentCancelHost();
    let toolCancelId = "";
    const holdUnknown = gate();
    const { outputs } = twoModels([
      spawn("父工具确认取消", { sandboxId: h.sbxRes.id }),
      { text: "已派出父工具取消目标" },
      () => ({ tool: "subagent", args: { action: "cancel", id: toolCancelId } }),
      { text: "父工具已处理取消" },
      spawn("未知确认测试", { sandboxId: h.sbxRes.id }),
      { text: "已派出未知测试" },
    ], [
      { tool: "codemode", args: { code: 'text(await tools.bash({command:"HOLD_EXEC", timeout:60}));' } },
      { tool: "codemode", args: { code: 'text(await tools.bash({command:"HOLD_EXEC", timeout:60}));' } },
      { text: "不会完成", after: holdUnknown.promise },
    ]);

    expect(await thread("owner").submit(input(803, "派出父工具取消目标", 10000001))).toEqual({ status: "done" });
    const toolCancelSub = (await threadView("owner").subagentList()).find(s => s.task.includes("父工具确认取消"))!;
    toolCancelId = toolCancelSub.id;
    await vi.waitFor(() => expect([...h.runningAborts.keys()].some(op => op.startsWith(`sub:${toolCancelSub.id}:`))).toBe(true), { timeout: 5_000 });
    expect(await thread("owner").submit(input(804, "调用subagent取消", 10000001))).toEqual({ status: "done" });
    expect((await threadView("owner").subagentList()).find(s => s.id === toolCancelSub.id)?.status).toBe("cancelled");
    expect(outputs.parent.some(o => o.includes("已确认执行端终止"))).toBe(true);

    h.setAbortBehavior("unknown");
    expect(await thread("owner").submit(input(805, "未知确认取消", 10000001))).toEqual({ status: "done" });
    const unkSub = (await threadView("owner").subagentList()).find(s => s.task.includes("未知确认测试"))!;
    await vi.waitFor(() => expect([...h.runningAborts.keys()].some(op => op.startsWith(`sub:${unkSub.id}:`))).toBe(true), { timeout: 5_000 });

    const [unkSubRow] = await rows<{ origin_json: string }>("owner", "SELECT origin_json FROM subagents WHERE id=?", unkSub.id);
    const unkSourceId = (JSON.parse(unkSubRow!.origin_json) as { sourceInputId: string }).sourceInputId;
    const [unkDispatchRow] = await rows<{ turn_id: string }>("owner", "SELECT turn_id FROM inbound WHERE message_id=?", unkSourceId);
    const cancelUnkDirect = await runInDurableObject(thread("owner"), i => i.cancelSubagentDetailed(unkSub.id, 60));
    expect(cancelUnkDirect?.cancellation).toMatchObject({
      cancelScheduling: true, abortRequested: true, confirmation: "unknown", status: "abort_requested_unknown", mayHaveSideEffects: true,
    });
    expect(cancelUnkDirect?.cancellation.message).toContain("仍可能有副作用");
    await vi.waitFor(async () => {
      const trace = await (await admin("GET", `/admin/threads/owner/trace?turn=${encodeURIComponent(unkDispatchRow!.turn_id)}`)).json<{
        observations: Array<{ id: string; kind: string; actor: string; status: string; cancellation?: { confirmation: string; mayHaveSideEffects: boolean } }>;
      }>();
      const unkObs = trace.observations.find(o => o.kind === "tool" && o.actor === unkSub.id);
      expect(unkObs?.status).toBe("aborted");
      expect(unkObs?.cancellation).toMatchObject({ confirmation: "unknown", mayHaveSideEffects: true });
      const unkDetail = await (await admin("GET", `/admin/tools/${unkObs!.id}`)).json<{ result?: { text: string } }>();
      expect(unkDetail.result?.text).toContain("仍可能有副作用");
    }, { timeout: 5_000 });
    holdUnknown.open();
    await runInDurableObject(h.sbxStub, () => {
      for (const kill of h.runningAborts.values()) kill(true);
      h.runningAborts.clear();
    });
  });

  it("propagates expire() and ThreadDO.stop() to SandboxDO.cancelOperations", async () => {
    const cancelSpy = vi.spyOn(ThreadSubagentRuntime.prototype, "cancelSubagentOperations");
    const hold = gate();
    try {
      twoModels(
        [spawn("超时停工作区", { timeoutMs: 1000 }), { text: "已派出" }, { text: "超时结果" }, spawn("stop停工作区"), { text: "已派出2" }],
        [{ text: "迟到", after: hold.promise }, { text: "stop迟到", after: hold.promise }],
      );
      expect(await thread("owner").submit(input(810, "超时取消工作区", 10000001))).toEqual({ status: "done" });
      const sub1 = await onlySubagent("owner");
      await rows("owner", "UPDATE subagents SET deadline=? WHERE id=?", Date.now() - 1, sub1.id);
      await runDurableObjectAlarm(thread("owner"));
      expect((await threadView("owner").subagentList()).find(s => s.id === sub1.id)?.status).toBe("timeout");
      await reports("owner", 1);
      expect(cancelSpy).toHaveBeenCalledWith(sub1.id, undefined);
      const spyResult1 = await (cancelSpy.mock.results[0]?.value as Promise<unknown>);
      const [sub1Row] = await rows<{ origin_json: string }>("owner", "SELECT origin_json FROM subagents WHERE id=?", sub1.id);
      expect({ spyResult1, origin: JSON.parse(sub1Row!.origin_json) }).toMatchObject({ spyResult1: { status: "nothing_running" } });
      const cancelledAfterExpire = await runInDurableObject(env.SANDBOX.getByName("owner"), (_inst, state) =>
        state.storage.sql.exec<{ pattern: string }>("SELECT pattern FROM workspace_cancelled_ops ORDER BY pattern").toArray(),
      );
      expect(cancelledAfterExpire.some(r => r.pattern === `sub:${sub1.id}:`)).toBe(true);

      expect(await thread("owner").submit(input(811, "stop取消工作区", 10000001))).toEqual({ status: "done" });
      const sub2 = (await threadView("owner").subagentList()).find(s => s.id !== sub1.id)!;
      expect(sub2.status).toBe("running");
      await thread("owner").stop();
      expect(cancelSpy).toHaveBeenCalledWith(sub2.id, undefined);
      expect((await threadView("owner").subagentList()).find(s => s.id === sub2.id)?.status).toBe("cancelled");
      const cancelledAfterStop = await runInDurableObject(env.SANDBOX.getByName("owner"), (_inst, state) =>
        state.storage.sql.exec<{ pattern: string }>("SELECT pattern FROM workspace_cancelled_ops ORDER BY pattern").toArray(),
      );
      expect(cancelledAfterStop.some(r => r.pattern === `sub:${sub2.id}:`)).toBe(true);
    } finally {
      hold.open();
    }
  });

  it("propagates subagent cancel for sandbox='isolated' exclusively to the allocated SandboxDO", async () => {
    const hold = gate();
    try {
      twoModels(
        [{ tool: "subagent", args: { action: "spawn", task: "隔离并行工作区任务", summary: "隔离并行", sandbox: "isolated" } }, { text: "已派出隔离任务" }],
        [{ text: "隔离完成", after: hold.promise }],
      );
      expect(await thread("owner").submit(input(812, "派出隔离沙箱测试取消", 10000001))).toEqual({ status: "done" });
      const isoSub = await onlySubagent("owner");
      expect(isoSub.sandboxId).toBeDefined();

      const resList = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").list("owner");
      const isoResource = resList.resources.find(r => r.id === isoSub.sandboxId)!;
      expect(isoResource).toBeDefined();
      expect(isoResource.name).not.toBe("owner");

      const cancelBody = await (await admin("POST", `/admin/subagents/${isoSub.id}/cancel?thread=owner`)).json<{ status: string; cancellation: { cancelScheduling: boolean; confirmation: string } }>();
      expect(cancelBody).toMatchObject({ status: "cancelled", cancellation: { cancelScheduling: true, confirmation: "confirmed" } });

      const isoCancelled = await runInDurableObject(env.SANDBOX.getByName(isoResource.name), (_inst, state) =>
        state.storage.sql.exec<{ pattern: string }>("SELECT pattern FROM workspace_cancelled_ops ORDER BY pattern").toArray(),
      );
      expect(isoCancelled.some(r => r.pattern === `sub:${isoSub.id}:`)).toBe(true);

      const ownerHasCancelledTable = await runInDurableObject(env.SANDBOX.getByName("owner"), (_inst, state) =>
        state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_cancelled_ops'").toArray(),
      );
      expect(ownerHasCancelledTable).toHaveLength(0);

      await env.SANDBOX.getByName(isoResource.name).purge();
      expect(await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").delete("owner", isoResource.id)).toMatchObject({ deleted: true });
    } finally {
      hold.open();
    }
  });

  it("narrows subagent readIM to history/message and enforces readOnly guard on both container and durable r2:// while permitting r2://.tmp spills", async () => {
    const contextCalls: unknown[] = [];
    const writeCalls: string[] = [];
    const writeObjCalls: string[] = [];
    const reg = createRegistry();
    const host = {
      validateSubagentAccess: async () => ({
        authority: { trust: "trusted" as const, scope: "owner" as const, actor: "10000001", generation: 0, replyChannel: "qq" as const, subagentId: "s-ro" },
        capabilities: { coding: true, readOnly: true, mountPath: "/workspace" },
      }),
      subagentMcp: async () => ({ output: [] }),
      subagentSkill: async () => ({ output: [] }),
      subagentSkillList: async () => ({ output: [] }),
      subagentSkillBash: async () => ({ output: [] }),
      subagentCoding: async (_id: string, op: { kind: string; path?: string }) => {
        if (op.kind === "write" && op.path) writeCalls.push(op.path);
        return { output: [{ type: "text" as const, text: "ok" }] };
      },
    };
    const delegated = installDelegatedCapabilities(reg, host, "s-ro", { coding: true, readOnly: true, mountPath: "/workspace" });
    try {
      const { objectFileTools } = await import("../src/tools/object-files");
      reg.install(objectFileTools(
        async () => ({
          readObject: async () => new TextEncoder().encode("r2-data"),
          writeObject: async key => { writeObjCalls.push(key); return { bytes: 7 }; },
          readBlob: async () => ({ bytes: new TextEncoder().encode("ro-data"), mime: "text/plain", name: "a.txt" }),
          writeFile: async () => { throw new Error("should_not_write_container"); },
          listObjects: async () => ({ files: [], totalBytes: 0, truncated: false }),
        }),
        undefined,
        { allowWrite: () => false },
      ));
      const toolMap = new Map(reg.snapshot().tools().map(({ tool }) => [tool.name, tool]));
      expect(toolMap.has("r2_read")).toBe(false);
      expect(toolMap.has("r2_write")).toBe(false);
      expect(toolMap.has("write")).toBe(false);
      expect(toolMap.has("edit")).toBe(false);
      expect(toolMap.has("file_copy")).toBe(true);
      const copyTool = toolMap.get("file_copy")!;
      const deniedCopy = await copyTool.execute({ from: "r2://home/a.txt", to: "/workspace/a.txt" } as never, { taskId: "c1", conversationId: "s" } as never, {} as never);
      expect(deniedCopy.isError).toBe(true);
      expect(JSON.stringify(deniedCopy)).toContain("readonly_workspace");
      const deniedR2Copy = await copyTool.execute({ from: "/workspace/a.txt", to: "r2://home/exported.txt" } as never, { taskId: "c2", conversationId: "s" } as never, {} as never);
      expect(deniedR2Copy.isError).toBe(true);
      expect(JSON.stringify(deniedR2Copy)).toContain("readonly_workspace");
      expect(writeObjCalls).toEqual([]);

      await seedThreadInput("owner", 10000001, 9001, "turn-ro");
      await runInDurableObject(env.SANDBOX.getByName("owner"), async sbx => {
        await sbx.writeObject("r2://home/sub-doc.txt", "before");
      });
      await runInDurableObject(thread("owner"), async inst => {
        const subRt = (inst as unknown as { subagentHost: ThreadSubagentRuntime }).subagentHost;
        const accessSpy = vi.spyOn(subRt as unknown as { subagentAccess: () => Promise<unknown> }, "subagentAccess").mockResolvedValue({
          authority: { scope: "owner", kind: "subagent", actor: "10000001", owner: true, generation: 0, replyChannel: "qq", subagentId: "s-ro" },
          capabilities: { coding: true, readOnly: true, mountPath: "/workspace" },
          sandboxName: "owner",
        });
        const wsRes = await subRt.subagentCoding("s-ro", { kind: "write", operationId: "op1", path: "r2://home/sub-doc.txt", content: "alpha beta" });
        expect(wsRes.isError).toBe(true);
        expect(JSON.stringify(wsRes)).toContain("readonly_workspace");
        const editRes = await subRt.subagentCoding("s-ro", { kind: "edit", operationId: "op2", path: "r2://home/sub-doc.txt", edits: [{ oldText: "beta", newText: "gamma" }] });
        expect(editRes.isError).toBe(true);
        expect(JSON.stringify(editRes)).toContain("readonly_workspace");
        const containerDeny = await subRt.subagentCoding("s-ro", { kind: "write", operationId: "op3", path: "/workspace/denied.txt", content: "nope" });
        expect(containerDeny.isError).toBe(true);
        expect(JSON.stringify(containerDeny)).toContain("readonly_workspace");
        await expect(subRt.subagentWriteFile("s-ro", "r2://home/sub-doc.txt", "no")).rejects.toThrow("readonly_workspace");
        await expect(subRt.subagentWriteObject("s-ro", "home/sub-doc.txt", "no")).rejects.toThrow("readonly_workspace");
        const tmpRef = await subRt.subagentCreateOutputPrefix("s-ro", "spill");
        const tmpWrite = await subRt.subagentWriteObject("s-ro", tmpRef + ".txt", "spill-ok");
        expect(tmpWrite.bytes).toBe(8);
        accessSpy.mockRestore();
      });
      expect(new TextDecoder().decode(await env.SANDBOX.getByName("owner").readObject("r2://home/sub-doc.txt"))).toBe("before");
      expect(writeCalls).toEqual([]);
      expect(contextCalls).toEqual([]);

      const { SUBAGENT_READ_IM_PARAMETERS } = await import("../src/context");
      expect(Check(SUBAGENT_READ_IM_PARAMETERS, { action: "history", query: "hi" })).toBe(true);
      expect(Check(SUBAGENT_READ_IM_PARAMETERS, { action: "message", messageId: "m1" })).toBe(true);
      expect(Check(SUBAGENT_READ_IM_PARAMETERS, { action: "media", messageId: "m1" })).toBe(false);
      expect(Check(SUBAGENT_READ_IM_PARAMETERS, { action: "history", target: "qq:group:200000001" })).toBe(false);
    } finally {
      await delegated.close();
    }
  });
});
