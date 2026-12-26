import { createHash, createHmac } from "node:crypto";
import { abortAllDurableObjects, createExecutionContext, env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractLayerfsCliFailure, normalizeToolPath, parseCommitFailure, parseWorkspaceSetupFailure, SandboxError, sandboxPath, type LayerfsMountConfig, type SandboxClient } from "../src/sandbox/client";
import { handleLayerfsGateway, inspectLayerfsStoreGcIntents, LAYERFS_BUCKET_NAME, layerfsR2Prefix, layerfsStoreKey, mintLayerfsCredentials } from "../src/sandbox/layerfs-gateway";
import { deriveLayerfsBranchId } from "../src/sandbox/layerfs-identity";
import type { LayerfsQuotaLedger } from "../src/sandbox/layerfs-quota-ledger";
import { nativeSandboxClient, type NativeContainer, type NativeFiles } from "../src/sandbox/native";
import { ObjectFiles, cleanupTemporaryObjects, persistentFileKey, temporaryFileRef } from "../src/sandbox/object-files";
import { SandboxDO, createWorkspaceAdminApi } from "../src/sandbox/do";
import { isRetainedClose, isRetainedCommit, WorkspaceManager } from "../src/sandbox/workspace";
import { resetDiagRateLimiterForTest } from "../src/shared/diagnostics";
import { sha256Hex } from "../src/shared/hash";
import { defaultSandboxId, SANDBOX_RESOURCE_LIMIT } from "../src/sandbox/resources";
import { createCodingExtension, sandboxResourceTools } from "../src/tools/coding";
import { createMediaExtension } from "../src/tools/media";
import { inspectWorkspaceSkill } from "../src/tools/workspace-admin";
import worker from "../src/index";
import { defaultSandboxLifecyclePolicy } from "../src/sandbox/lifecycle";
import { TOKEN, gate, input, sandboxRuntimeFixture, scriptedModel } from "./helpers";

afterEach(async () => {
  for (const key of ["LAYERFS_STORE", "LAYERFS_STORE_TOKEN", "LAYERFS_SIGNING_KEY", "LAYERFS_MAX_BYTES"]) {
    delete (env as unknown as Record<string, unknown>)[key];
  }
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const encoder = new TextEncoder();
const fixtureSandbox = () => env.SANDBOX.getByName("workspace-fixture");
type MountLockHost = { wrapClientMountLock(client: SandboxClient): SandboxClient };
const adminFetch = (method: string, path: string, body?: unknown) => worker.fetch(new Request(`https://test${path}`, {
  method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
}), { ...env, ADMIN_TOKEN: TOKEN });


describe("sandbox idle shutdown, credential refresh, custody recovery, and file_copy", () => {
  it("invalidates and cancels unused prewarm across owner and isolated pools on ops-settings disable while preserving consumed containers and single-counting natural expiry", async () => {
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const encoder = new TextEncoder();
      const baseEnv: Record<string, unknown> = {
        ...env,
        ADMIN_TOKEN: TOKEN,
        PUBLIC_ORIGIN: "https://joule.test",
        LAYERFS_STORE: { async fetch() { return Response.json({ ok: true }); } } as never,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
      };
      const adminOpsFetch = (method: string, path: string, body?: unknown, envOverrides: Record<string, unknown> = {}) => worker.fetch(new Request(`https://joule.test${path}`, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }), { ...baseEnv, ...envOverrides } as never);

      const makeMock = (storageMode: "scratch" | "layerfs") => {
        let running = false;
        let resolveMonitor: ((code?: unknown) => void) | null = null;
        const fakeContainer = {
          images: { sandbox: "img-scratch", sandbox_layerfs: "img-layerfs" },
          get running() { return running; },
          start() { running = true; },
          monitor() { return new Promise(resolve => { resolveMonitor = resolve; }); },
          async setInactivityTimeout() {},
          async destroy() {
            running = false;
            resolveMonitor?.(0);
            resolveMonitor = null;
          },
          async exec(cmd: string[]) {
            const action = String(cmd.at(-1) ?? "");
            const payload = action === "layerfsMount"
              ? { mounted: true, path: "/workspace" }
              : action === "exec"
                ? {
                    stdout: "ok\n",
                    stderr: "",
                    code: 0,
                    timedOut: false,
                    truncated: false,
                    ...(storageMode === "layerfs" ? { layerfsCommit: { status: "unchanged", committed: false, commit: "c-0" } } : {}),
                  }
                : { unmounted: true };
            return {
              stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
              async output() { return { stdout: await new Blob([JSON.stringify(payload)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; },
            };
          },
        };
        const mockFiles: NativeFiles = {
          readFile: vi.fn(async () => new Response(encoder.encode(""))),
          writeFile: vi.fn(async () => {}),
          stat: vi.fn(async () => ({ type: "file" as const, size: 2n, mode: 420, uid: 1000, gid: 1000, accessedAt: new Date(), modifiedAt: new Date(), changedAt: new Date() })),
          mkdir: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
        };
        return {
          fakeContainer,
          stopNaturally() {
            running = false;
            resolveMonitor?.(0);
            resolveMonitor = null;
          },
          setRunning(next: boolean) { running = next; },
          finishMonitor() {
            resolveMonitor?.(0);
            resolveMonitor = null;
          },
          async wire(stub: DurableObjectStub<SandboxDO>, envOverrides: Record<string, unknown> = {}) {
            await runInDurableObject(stub, inst => {
              Object.assign((inst as unknown as { env: Record<string, unknown> }).env, { ...baseEnv, ...envOverrides });
              Object.defineProperty((inst as unknown as { ctx: DurableObjectState }).ctx, "container", { configurable: true, get: () => fakeContainer });
              const client = nativeSandboxClient({
                container: () => (inst as unknown as { startRuntime(): Promise<Container> }).startRuntime(),
                files: () => mockFiles,
                workspaceRoot: () => storageMode === "layerfs" ? "/workspace" : "/scratch",
              });
              Object.assign(inst as unknown as { client: typeof client }, { client });
              const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
              Object.assign(wsDeps, { runtime: client });
            });
          },
        };
      };

      const ownerSbx = env.SANDBOX.getByName("owner");
      const ownerMock = makeMock("scratch");
      await ownerMock.wire(ownerSbx);

      const createdIsoRes = await adminOpsFetch("POST", "/admin/threads/owner/workspace/resources", { label: "pw-iso", storage: "layerfs" });
      expect(createdIsoRes.status).toBe(201);
      const createdIso = await createdIsoRes.json() as { id: string; name: string };
      const isoSbx = env.SANDBOX.getByName(createdIso.name);
      const isoMock = makeMock("layerfs");
      await isoMock.wire(isoSbx);

      const putPrewarm = async (enabled: boolean, overrides: Record<string, unknown> = {}) => {
        const snap = await (await adminOpsFetch("GET", "/admin/ops-settings", undefined, overrides)).json() as {
          revision: string;
          value: Record<string, unknown> & { sandbox: Record<string, unknown> & { prewarm: Record<string, unknown> } };
        };
        const res = await adminOpsFetch("PUT", "/admin/ops-settings", {
          expected: snap.revision,
          value: {
            ...snap.value,
            sandbox: {
              ...snap.value.sandbox,
              prewarm: { ...snap.value.sandbox.prewarm, enabled, cooldownMs: 5_000 },
            },
          },
        }, overrides);
        expect(res.status).toBe(200);
      };

      // 1. Explicit toggle-off stops unused prewarm on BOTH owner and isolated pool, and immediately updates cached policy
      await putPrewarm(true);
      expect(await ownerSbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" })).toMatchObject({ status: "warmed" });
      expect(await isoSbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" })).toMatchObject({ status: "warmed" });
      expect(ownerMock.fakeContainer.running).toBe(true);
      expect(isoMock.fakeContainer.running).toBe(true);
      expect((await ownerSbx.lifecycleStatus()).phase).toBe("running_prewarmed");
      expect((await isoSbx.lifecycleStatus()).phase).toBe("running_prewarmed");

      now += 15_000;
      await putPrewarm(false);
      expect(ownerMock.fakeContainer.running).toBe(false);
      expect(isoMock.fakeContainer.running).toBe(false);
      expect((await ownerSbx.lifecycleStatus()).prewarmWasted).toBe(1);
      expect((await isoSbx.lifecycleStatus()).prewarmWasted).toBe(1);
      expect((await ownerSbx.instanceSummary()).active).toBeNull();
      expect(await ownerSbx.prewarm({ threadId: "owner" })).toEqual({ status: "skipped", reason: "disabled" });
      expect(await isoSbx.prewarm({ threadId: "owner" })).toEqual({ status: "skipped", reason: "disabled" });

      // 2. Explicit toggle-off does NOT kill a prewarmed container already consumed by a real op (lastOpAt !== null)
      now += 10_000;
      await putPrewarm(true);
      expect(await isoSbx.prewarm({ threadId: "owner", reason: "recent_workspace" })).toMatchObject({ status: "warmed" });
      now += 10_000;
      expect((await isoSbx.run({ operationId: "pw-consumed-1", operation: { kind: "exec", command: "ls" }, turnId: "t1", turnFirst: true })).status).toBe("committed");
      expect((await isoSbx.lifecycleStatus()).prewarmHits).toBe(1);

      await putPrewarm(false);
      expect(isoMock.fakeContainer.running).toBe(true);
      expect((await isoSbx.lifecycleStatus()).prewarmWasted).toBe(1);
      expect((await isoSbx.lifecycleStatus()).prewarmHits).toBe(1);
      await isoSbx.resetRuntime();

      // 3a. Natural expiry past idleExpiresAt settles prewarmWasted once and clears bootedInstance; later ops-settings save does not double-count
      await putPrewarm(true);
      expect(await ownerSbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" })).toMatchObject({ status: "warmed" });
      expect((await ownerSbx.instanceSummary()).active).toBe("lite");
      now += 180_000;
      await runInDurableObject(ownerSbx, () => { ownerMock.stopNaturally(); });
      await vi.waitFor(async () => {
        const snap = await ownerSbx.lifecycleStatus();
        expect(snap.phase).toBe("stopped");
        expect(snap.prewarmWasted).toBe(2);
      }, { timeout: 3_000, interval: 10 });
      expect((await ownerSbx.lifecycleStatus()).prewarmExtraSec).toBe(135);
      expect((await ownerSbx.instanceSummary()).active).toBeNull();

      await putPrewarm(false);
      expect((await ownerSbx.lifecycleStatus()).prewarmWasted).toBe(2);
      expect((await ownerSbx.lifecycleStatus()).prewarmExtraSec).toBe(135);

      // 3b. Natural stop before monitor settles + ops-settings toggle-off settles once without double-count when delayed monitor finishes
      await putPrewarm(true);
      expect(await ownerSbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" })).toMatchObject({ status: "warmed" });
      now += 180_000;
      ownerMock.setRunning(false);
      await putPrewarm(false);
      expect((await ownerSbx.lifecycleStatus()).phase).toBe("stopped");
      expect((await ownerSbx.lifecycleStatus()).prewarmWasted).toBe(3);
      expect((await ownerSbx.lifecycleStatus()).prewarmExtraSec).toBe(255);
      await runInDurableObject(ownerSbx, () => { ownerMock.finishMonitor(); });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect((await ownerSbx.lifecycleStatus()).prewarmWasted).toBe(3);

      // 4. Env fallback (SANDBOX_PREWARM_ENABLED="1") with legacy OpsSettings omitting .sandbox does not trigger false prewarm cancellation
      await ownerMock.wire(ownerSbx, { SANDBOX_PREWARM_ENABLED: "1" });
      const reg = env.REGISTRY.getByName("main");
      const curOps = await reg.opsSettings();
      const legacyVal = { ...curOps.value };
      delete (legacyVal as { sandbox?: unknown }).sandbox;
      await reg.putOpsSettings(legacyVal, curOps.revision);
      await ownerSbx.invalidateLifecyclePolicy();

      expect(await ownerSbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" })).toMatchObject({ status: "warmed" });
      expect(ownerMock.fakeContainer.running).toBe(true);

      const legacySnap = await reg.opsSettings();
      const putLegacyUnrelated = await adminOpsFetch("PUT", "/admin/ops-settings", {
        expected: legacySnap.revision,
        value: { ...legacySnap.value, alertOwner: !legacySnap.value.alertOwner },
      }, { SANDBOX_PREWARM_ENABLED: "1" });
      expect(putLegacyUnrelated.status).toBe(200);
      expect(ownerMock.fakeContainer.running).toBe(true);
      expect((await ownerSbx.lifecycleStatus()).prewarmWasted).toBe(3);
      await ownerSbx.resetRuntime();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("enforces exact idle shutdown via DO alarm and read-only reaper, defers busy ops, refreshes non-default ops, and recovers on DO restart", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const reg = env.REGISTRY.getByName("main");
      const baseOps = await reg.opsSettings();
      let running = false;
      const onDiag = vi.fn();
      const unmount = vi.fn(async () => ({ unmounted: true, stillMounted: false }));
      const destroyReasons: Array<string | undefined> = [];
      const timeouts: number[] = [];
      let resolveMonitor: ((code?: unknown) => void) | null = null;
      let execGate: ReturnType<typeof gate> | null = null;
      let execEntered = false;

      const fakeContainer = {
        images: { sandbox: "lite", sandbox_layerfs: "basic" },
        get running() { return running; },
        start() { running = true; },
        monitor() { return new Promise(resolve => { resolveMonitor = resolve; }); },
        async setInactivityTimeout(ms: number) { timeouts.push(ms); },
        async destroy(reason?: string) {
          destroyReasons.push(reason);
          running = false;
          resolveMonitor?.(0);
          resolveMonitor = null;
        },
      };

      const sbx = env.SANDBOX.getByName("owner");
      await runInDurableObject(sbx, async (inst, state) => {
        Object.defineProperty(state, "container", { configurable: true, get: () => fakeContainer });
        Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
          PUBLIC_ORIGIN: "https://joule.test",
          LAYERFS_STORE: { async fetch() { return Response.json({ ok: true }); } },
          LAYERFS_STORE_TOKEN: "tok",
          LAYERFS_SIGNING_KEY: "key",
        });
        (inst as unknown as { currentStorage: string }).currentStorage = "layerfs";
        const runtimeMock = {
          layerfsMount: async () => {
            await (inst as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
            return { mounted: true as const, path: "/workspace" };
          },
          layerfsCommit: async () => ({ committed: true, commit: "c-1" }),
          layerfsUnmount: unmount,
          layerfsBranchStatus: async () => ({ dirty: false, changesCount: 0, headCommit: "c-1" }),
          exec: async (cmd: string) => {
            await (inst as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
            if (execGate) {
              execEntered = true;
              await execGate.promise;
            }
            return { stdout: `ok:${cmd}`, stderr: "", code: 0, timedOut: false, truncated: false };
          },
          readFile: async () => ({ text: "", startLine: 1, endLine: 1, totalLines: 1 }),
          writeFile: async () => ({ bytes: 1 }),
          editFile: async () => ({ replaced: 1 }),
          readBlob: async () => new Uint8Array([1]),
        };
        Object.assign((inst as unknown as { client: Record<string, unknown> }).client, runtimeMock);
        const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
        Object.assign(wsDeps, {
          onDiag,
          storageMode: () => "layerfs",
          layerfsConfig: async (opts?: { ttlMs?: number; existingOnly?: boolean }) => ({
            storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
            storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work",
            expiresAt: now + (opts?.ttlMs ?? 2 * 3600_000),
            ...(opts?.existingOnly ? { existingOnly: true } : {}),
          }),
          runtime: runtimeMock,
        });
      });
      const getAlarm = () => runInDurableObject(sbx, (_i, s) => s.storage.getAlarm());

      // 1. 3m baseline: scheduled alarm matches idleExpiresAt, status/lifecycleStatus/telemetry polling NEVER extends it, and alarm stops right at 180s
      const startBase = now;
      expect((await sbx.run({ operationId: "alarm-base-1", operation: { kind: "exec", command: "ls" }, turnId: "t1", turnFirst: true })).status).toBe("committed");
      expect(await getAlarm()).toBe(startBase + 180_000);
      expect(running).toBe(true);

      now += 150_000;
      const beforeExpire = await sbx.telemetry();
      expect(beforeExpire.status).toBe("running");
      expect(beforeExpire.lifecycle.idleExpiresAt).toBe(startBase + 180_000);
      expect(await getAlarm()).toBe(startBase + 180_000);
      expect(await runDurableObjectAlarm(sbx)).toBe(true);
      expect(running).toBe(true);

      now = startBase + 180_000;
      expect(await runDurableObjectAlarm(sbx)).toBe(true);
      expect(running).toBe(false);
      expect(unmount).toHaveBeenCalledTimes(1);
      expect(destroyReasons.at(-1)).toBe("idle timeout reached");
      expect(await getAlarm()).toBeNull();
      expect((await sbx.lifecycleStatus()).phase).toBe("stopped");
      expect((await sbx.instanceSummary()).active).toBeNull();

      // 2. 10m keepalive: active window extends idleExpiresAt and DO alarm stops right at finishAt + 600s
      const kaPolicy = defaultSandboxLifecyclePolicy();
      kaPolicy.keepalive.enabled = true;
      kaPolicy.keepalive.maxConsecutiveExtensions = 1;
      await reg.putOpsSettings({ ...baseOps.value, sandbox: kaPolicy }, baseOps.revision);
      await sbx.invalidateLifecyclePolicy();

      now += 5_000;
      expect((await sbx.run({ operationId: "alarm-ka-1", operation: { kind: "exec", command: "k1" }, turnId: "t2", turnFirst: true })).status).toBe("committed");
      now += 20_000;
      const kaAnchor = now;
      expect((await sbx.run({ operationId: "alarm-ka-2", operation: { kind: "exec", command: "k2" }, turnId: "t2", turnFirst: false })).status).toBe("committed");
      expect(await getAlarm()).toBe(kaAnchor + 600_000);

      now = kaAnchor + 240_000;
      expect((await sbx.lifecycleStatus()).phase).toBe("running_keepalive");
      expect(running).toBe(true);

      now = kaAnchor + 600_000;
      expect(await runDurableObjectAlarm(sbx)).toBe(true);
      expect(running).toBe(false);
      const afterKaStop = await sbx.lifecycleStatus();
      expect(afterKaStop.phase).toBe("stopped");
      expect(afterKaStop.keepaliveExtraSec).toBe(420);
      expect(await getAlarm()).toBeNull();

      // 3. 2m unconsumed prewarm: (a) read-only telemetry past 120s reaps and settles prewarmWasted=1 without needing alarm,
      //    and (b) DO alarm past 120s stops container and settles prewarmWasted=2
      const pwSnap = await reg.opsSettings();
      const pwPolicy = defaultSandboxLifecyclePolicy();
      pwPolicy.prewarm.enabled = true;
      pwPolicy.prewarm.cooldownMs = 5_000;
      pwPolicy.prewarm.credentialTtlMs = 180_000;
      await reg.putOpsSettings({ ...pwSnap.value, sandbox: pwPolicy }, pwSnap.revision);
      await sbx.invalidateLifecyclePolicy();

      now += 10_000;
      const pw1Boot = now;
      expect(await sbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" })).toMatchObject({ status: "warmed" });
      expect(await getAlarm()).toBe(pw1Boot + 120_000);
      expect((await sbx.lifecycleStatus()).phase).toBe("running_prewarmed");

      now = pw1Boot + 135_000;
      const reapedByTelemetry = await sbx.telemetry();
      expect(reapedByTelemetry.status).toBe("stopped");
      expect(reapedByTelemetry.lifecycle.phase).toBe("stopped");
      expect(reapedByTelemetry.lifecycle.prewarmWasted).toBe(1);
      expect(reapedByTelemetry.lifecycle.prewarmExtraSec).toBe(120);
      expect(reapedByTelemetry.instance?.active).toBeNull();
      expect(running).toBe(false);
      expect(await getAlarm()).toBeNull();

      now += 10_000;
      const pw2Boot = now;
      expect(await sbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" })).toMatchObject({ status: "warmed" });
      expect(await getAlarm()).toBe(pw2Boot + 120_000);
      now = pw2Boot + 120_000;
      expect(await runDurableObjectAlarm(sbx)).toBe(true);
      expect(running).toBe(false);
      const afterPw2Alarm = await sbx.lifecycleStatus();
      expect(afterPw2Alarm.phase).toBe("stopped");
      expect(afterPw2Alarm.prewarmWasted).toBe(2);
      expect(afterPw2Alarm.prewarmExtraSec).toBe(240);

      for (const retry of [false, true]) {
        now += 10_000;
        const boot = now;
        expect(await sbx.prewarm({ threadId: "owner" })).toMatchObject({ status: "warmed", mode: "mounted", expiresAt: boot + 180_000 });
        now = boot + 97_000;
        await sbx.readFile("active.txt");
        expect((await sbx.lifecycleStatus()).idleExpiresAt).toBe(boot + 277_000);
        expect(await getAlarm()).toBe(boot + 120_000);
        const beforeRecycle = unmount.mock.calls.length;
        now = boot + 120_000;
        if (retry) vi.spyOn(fakeContainer, "destroy").mockRejectedValueOnce(new Error("destroy failed"));
        expect(await runDurableObjectAlarm(sbx)).toBe(true);
        expect(unmount).toHaveBeenCalledTimes(beforeRecycle + 1);
        if (retry) {
          expect(await getAlarm()).toBe(now + 30_000);
          now += 30_000;
          await runDurableObjectAlarm(sbx);
        }
        expect(destroyReasons.at(-1)).toBe("daemon credentials expiring");
        expect(running).toBe(false);
        expect(await getAlarm()).toBeNull();
      }

      // 4. Busy deferral (activeOps > 0) does not stop in-flight op and reschedules +5s; branch ops refresh deadline
      now += 10_000;
      expect((await sbx.run({ operationId: "alarm-busy-seed", operation: { kind: "exec", command: "seed" }, turnId: "t3", turnFirst: true })).status).toBe("committed");
      execGate = gate();
      execEntered = false;
      now += 10_000;
      const busyRun = sbx.run({ operationId: "alarm-busy-long", operation: { kind: "exec", command: "long" }, turnId: "t4", turnFirst: true });
      await vi.waitFor(() => expect(execEntered).toBe(true), { timeout: 3_000, interval: 10 });
      now += 200_000;
      expect(await runDurableObjectAlarm(sbx)).toBe(true);
      expect(running).toBe(true);
      expect(await getAlarm()).toBe(now + 5_000);

      await runInDurableObject(sbx, () => {
        execGate?.open();
        execGate = null;
      });
      expect((await busyRun).status).toBe("committed");
      const busyFinishedAt = now;
      expect(await getAlarm()).toBe(busyFinishedAt + 180_000);

      now += 150_000;
      await sbx.branchHead({ branch: "work" });
      expect(await getAlarm()).toBe(now + 180_000);
      await sbx.resetRuntime();
      expect(await getAlarm()).toBeNull();

      expect((await sbx.run({ operationId: "alarm-retry", operation: { kind: "exec", command: "ls" } })).status).toBe("committed");
      const failure = {
        errorClass: "cli_other", cliCode: "Failed", cliDetailCode: "Detach", cliPhase: "kernel_teardown",
        exitCode: 1, stillMounted: true, detail: "teardown custody retained at Detach",
      };
      unmount.mockClear().mockResolvedValue({ unmounted: false, ...failure });
      onDiag.mockClear();
      for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
        now = (await getAlarm())!;
        const calls = unmount.mock.calls.length;
        expect(await runDurableObjectAlarm(sbx)).toBe(true);
        expect(await getAlarm()).toBe(now + delay);
        expect(await sbx.status()).toBe("running");
        expect(unmount).toHaveBeenCalledTimes(calls + 1);
        expect(onDiag).toHaveBeenCalledTimes(calls + 1);
      }
      expect(onDiag).toHaveBeenCalledWith(expect.objectContaining({
        event: "workspace_unmount_failed", level: "error", stage: "unmount", code: "workspace_conflict",
        detail: { command: "workspace unmount", ...failure },
      }));
      now += 1_000;
      await sbx.branchHead({ branch: "work" });
      expect(await getAlarm()).toBe(now + 180_000);
      now += 180_000;
      await runDurableObjectAlarm(sbx);
      expect(await getAlarm()).toBe(now + 30_000);
      now += 30_000;
      await runInDurableObject(sbx, inst => {
        const { workspace } = inst as unknown as { workspace: WorkspaceManager };
        vi.spyOn(workspace, "stopIfIdle").mockRejectedValueOnce(new Error("idle sweep failed"));
      });
      await runDurableObjectAlarm(sbx);
      expect(await getAlarm()).toBe(now + 60_000);
      now += 60_000;
      unmount.mockResolvedValue({ unmounted: true, stillMounted: false });
      vi.spyOn(fakeContainer, "destroy").mockRejectedValueOnce(new Error("destroy failed"));
      await runDurableObjectAlarm(sbx);
      expect(await getAlarm()).toBe(now + 120_000);
      now += 120_000;
      onDiag.mockClear();
      const retained = { ...failure, detail: "teardown custody retained at Detach; do not resend; LAYERFS_FUSERMOUNT_UNMOUNT /etc/mtab: No such file" };
      unmount.mockResolvedValueOnce({ unmounted: false, ...retained });
      await runDurableObjectAlarm(sbx);
      expect(onDiag).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "warn", event: "workspace_detach_custody_recovered" }));
      expect(running).toBe(false);
      await runInDurableObject(sbx, inst => {
        expect(inst).toMatchObject({ idleStopFailures: 0, idleStopBackoffUntil: null });
      });
      expect(await getAlarm()).toBeNull();

      // 5. DO constructor recovery with a still-running container re-arms setInactivityTimeout, alarm, and monitor
      now += 10_000;
      const pw3Boot = now;
      now += 30_000;
      const recoverSbx = fixtureSandbox();
      let recoverRunning = true;
      let recoverResolveMonitor: ((code?: unknown) => void) | null = null;
      const recoverTimeouts: number[] = [];
      const recoverContainer = {
        images: { sandbox: "lite", sandbox_layerfs: "basic" },
        get running() { return recoverRunning; },
        start() { recoverRunning = true; },
        monitor() { return new Promise(resolve => { recoverResolveMonitor = resolve; }); },
        async setInactivityTimeout(ms: number) { recoverTimeouts.push(ms); },
        async destroy() { recoverRunning = false; recoverResolveMonitor?.(0); recoverResolveMonitor = null; },
      };
      await runInDurableObject(recoverSbx, async (_inst, state) => {
        Object.defineProperty(state, "container", { configurable: true, get: () => recoverContainer });
        await state.storage.put("sandbox:lifecycle", {
          version: 1,
          episode: {
            origin: "prewarm",
            bootedAt: pw3Boot,
            lastOpAt: null,
            appliedIdleMs: 120_000,
            lastTimeoutSetAt: pw3Boot,
            extensionCount: 0,
            extraKeepaliveMs: 0,
            prewarmWaitMs: 0,
          },
          recentOpAt: [],
          keepaliveBudgetWindow: [],
          prewarmBudgetWindow: [],
          lastPrewarmAttemptAt: pw3Boot,
          lastPrewarmFailureAt: null,
          lastPrewarmWastedAt: null,
          firstOpSamplesMs: [],
          metrics: {
            workspaceOpCount: 0, coldStartCount: 0, warmHitCount: 0, workspaceErrorCount: 0,
            keepaliveArmedCount: 0, keepaliveHitCount: 0, keepaliveCappedCount: 0, keepaliveExtraMs: 0,
            prewarmAttempts: 1, prewarmCoalesced: 0, prewarmHits: 0, prewarmWasted: 0, prewarmFailures: 0,
            prewarmExtraMs: 0, lastFirstOpMs: null,
          },
        });
        await state.storage.deleteAlarm();
        const recovered = new SandboxDO(state, env);
        await vi.waitFor(async () => expect(await state.storage.getAlarm()).toBe(pw3Boot + 120_000), { timeout: 2_000 });
        expect(recoverTimeouts.at(-1)).toBe(90_000);
        expect(recoverResolveMonitor).not.toBeNull();

        now = pw3Boot + 125_000;
        await recovered.alarm();
        expect(recoverRunning).toBe(false);
        expect(await state.storage.getAlarm()).toBeNull();
        const snap = await recovered.lifecycleStatus();
        expect(snap.phase).toBe("stopped");
        expect(snap.prewarmWasted).toBe(1);
        expect(snap.prewarmExtraSec).toBe(120);
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("closes an expired prewarm after diff and reclaim without daemon sync, then persists across a cold restart and DELETE", async () => {
    const boot = Math.ceil(Date.now() / 1000) * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(boot);
    const resources = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const resource = await resources.create("owner", "ttl-close", { storage: "layerfs" });
    const sbx = env.SANDBOX.getByName(resource.name);
    const storeKey = layerfsStoreKey(`workspace:${sbx.id}`);
    const stackId = "31" + "ab".repeat(16), branch = "sa-reclaim";
    const entries: Array<{ seq: number; kind: string; payload: object }> = [];
    const append = (kind: string, payload: object) => entries.push({ seq: entries.length + 1, kind, payload });
    append("initialize_layerstack", { layer_stack: { id: stackId, name: "workspace" } });
    const bindings = {
      PUBLIC_ORIGIN: "https://joule.test", LAYERFS_SIGNING_KEY: "key", LAYERFS_STORE_TOKEN: "store-token",
      LAYERFS_STORE: { async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        if (path.endsWith("/v1/open")) return Response.json({ incarnation: 1, head_seq: entries.length });
        if (path.endsWith("/v1/sync")) return Response.json({ incarnation: 1, head_seq: entries.length, entries, has_more: false, reset_required: false });
        if (path.endsWith("/v1/gc/run")) return Response.json({});
        const { op, op_id } = await req.json() as { op: string; op_id: string };
        append(op, { op_id });
        return Response.json({ op, result: { released: true }, head_seq: entries.length, change_entries: entries.slice(-1) });
      } } as unknown as Fetcher,
    };
    const gateway = async (token: string, body?: object) => (await handleLayerfsGateway(new Request(
      `${bindings.PUBLIC_ORIGIN}/_internal/layerfs/stores/${storeKey}/v1/${body ? "history/op" : "sync"}`, {
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      }), { ...env, ...bindings }))!;
    let daemonToken = "", cliToken = "", mountSeq = 0, daemonSyncs = 0, removed = false;
    let committed = "seed", local = "";
    const destroy = vi.fn(async () => { container.running = false; local = ""; });
    const container = { running: false, destroy, async setInactivityTimeout() {} };
    const policy = defaultSandboxLifecyclePolicy();
    Object.assign(policy.prewarm, { enabled: true, credentialTtlMs: 180_000 });
    await runInDurableObject(sbx, async (inst, state) => {
      const host = inst as unknown as { env: object; client: object; ready: boolean };
      Object.assign(host.env, bindings);
      await inst.setStorageMode("layerfs");
      Object.defineProperty(state, "container", { configurable: true, value: container });
      Object.assign(host, { layerfsInitializedFlag: true, loadSandboxPolicy: async () => policy });
      Object.assign(host.client, {
        async layerfsMount(cfg: { storeToken: string }) {
          container.running = host.ready = true;
          daemonToken = cliToken = cfg.storeToken;
          local = committed;
          mountSeq = append("gc_register", {
            op_id: (entries.length + 1).toString(16).padStart(32, "0"), state: "live", kind: "mount",
            scope_kind: "branch", scope_id: deriveLayerfsBranchId(stackId, "work"), branch: "work",
          });
          return { mounted: true, path: "/workspace" };
        },
        async layerfsRefreshStoreCredentials(cfg: { storeToken: string }) { cliToken = cfg.storeToken; },
        async layerfsBranchDiff() {
          expect((await gateway(cliToken)).status).toBe(200);
          return { items: [] };
        },
        async layerfsBranchInspect() { return { project: "workspace", branch, branchId: deriveLayerfsBranchId(stackId, branch), exists: !removed }; },
        async layerfsBranchRemove() {
          append("remove_branch", { branch });
          removed = true;
          return { branch, removed };
        },
        async layerfsUnmount() {
          const res = await gateway(daemonToken, { op: "gc_release", op_id: mountSeq.toString(16).padStart(32, "0") });
          const reply = await res.json() as { head_seq: number; change_entries?: unknown; result?: { released: boolean } };
          if (reply.head_seq > mountSeq + 1 && "change_entries" in reply) {
            daemonSyncs++;
            expect((await gateway(daemonToken)).status).toBe(200);
          }
          return { unmounted: res.ok && reply.result?.released === true, stillMounted: false };
        },
        async readFile() { return { text: local, startLine: 1, endLine: 1, totalLines: 1 }; },
        async writeFile(_path: string, text: string) { local = text; return { bytes: text.length }; },
        async layerfsCommit() { committed = local; return { committed: true }; },
      });
    });
    expect(await sbx.prewarm({ threadId: "owner" })).toMatchObject({ status: "warmed", mode: "mounted", expiresAt: boot + 180_000 });
    const original = daemonToken;
    clock.mockReturnValue(boot + 97_000);
    expect(await sbx.readFile("note")).toMatchObject({ text: "seed" });
    clock.mockReturnValue(boot + 181_000);
    await sbx.diffBranch({ ref: branch });
    expect(cliToken).not.toBe(original);
    expect(daemonToken).toBe(original);
    await sbx.recoverDeadMountHoldersAndRemoveBranch({
      branch, expectedStoreKey: storeKey, verifyPreRemove: { mode: "force" }, ownerKind: "shared",
      ownerDeadProof: { taskNotRunning: true, noSiblingRefs: true },
    });
    expect(entries.length).toBeGreaterThan(mountSeq);
    expect(destroy).not.toHaveBeenCalled();
    await sbx.writeFile("note", "persisted");
    expect(daemonSyncs).toBe(0);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(daemonToken).not.toBe(original);
    expect(entries.slice(-2).map(e => e.kind)).toEqual(["gc_release", "gc_register"]);
    await sbx.resetRuntime();
    expect(await sbx.readFile("note")).toMatchObject({ text: "persisted" });
    expect((await adminFetch("DELETE", `/admin/threads/owner/workspace/resources/${encodeURIComponent(resource.id)}`)).status).toBe(200);
    expect(container.running).toBe(false);
    expect(await inspectLayerfsStoreGcIntents(bindings, storeKey)).toMatchObject({ activeIntents: [] });
  });

  it("refreshes scoped Store credentials in place for a surviving container and retries only auth failures once", async () => {
    await runInDurableObject(fixtureSandbox(), async (inst, state) => {
      const host = inst as unknown as { env: object; storeCredsExpiresAt: number | null };
      Object.assign(host.env, { PUBLIC_ORIGIN: "https://joule.test", LAYERFS_STORE: {}, LAYERFS_STORE_TOKEN: "tok", LAYERFS_SIGNING_KEY: "key" });
      const branch = "sn-read", storeKey = layerfsStoreKey("parent"), stackId = "31" + "ab".repeat(16);
      await inst.configureLayerfsBinding({ storeKey, stackId, scopeId: "99".repeat(32), branch, branchId: deriveLayerfsBranchId(stackId, branch), readOnly: true });
      const calls: string[] = [];
      const errors: object[] = [];
      let legacy = true, password = "";
      const container = {
        running: true,
        async setInactivityTimeout() {},
        async exec(cmd, opts) {
          const cli = cmd[0] === "/usr/local/bin/layerfs";
          const action = cli ? cmd.slice(1, 3).join(" ") : cmd.at(-1)!;
          calls.push(action);
          const input = await new Response(opts?.stdin as ReadableStream).text();
          let payload: object;
          if (action === "layerfsRefreshStoreCredentials") {
            const creds = JSON.parse(input);
            expect(creds.storeKey).toBe(storeKey);
            expect(creds.r2AccessKey).toMatch(/^lfs2_ro_/);
            password = creds.storeToken + "\n" + creds.r2SecretKey + "\n";
            payload = legacy ? { error: "invalid_request" } : { refreshed: true };
          } else if (cli) {
            expect(opts?.user).toBe("1000:1000");
            if (action === "store connect") {
              expect(input).toBe(password);
              expect(cmd).toContain("--password-stdin");
            }
            payload = { ok: true, outcome: "updated" };
          } else if (errors.length) {
            payload = { error: "persistence_failed", issues: errors.shift() };
          } else if (action === "layerfsBranchStatus") {
            payload = { project: "workspace", branch, mounted: false, dirty: false, changesCount: 0, headCommit: null, branchMoved: false, mountName: "ws" };
          } else {
            payload = { project: "workspace", branch, exists: true };
          }
          return { stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
            async output() { return { stdout: await new Blob([JSON.stringify(payload)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; } };
        },
      } satisfies NativeContainer & { running: boolean; setInactivityTimeout(): Promise<void> };
      Object.defineProperty(state, "container", { configurable: true, value: container });
      await inst.branchHead({ branch });
      expect(calls.splice(0)).toEqual(["layerfsRefreshStoreCredentials", "home init", "store connect", "layerfsBranchStatus"]);
      expect(host.storeCredsExpiresAt).toBeGreaterThan(Date.now() + 60_000);
      legacy = false;
      await inst.inspectBranch({ branch });
      expect(calls.splice(0)).toEqual(["layerfsBranchInspect"]);
      host.storeCredsExpiresAt = Date.now() + 60_000;
      await inst.refreshBranchMount({ branch });
      expect(calls.splice(0)).toEqual(["layerfsRefreshStoreCredentials", "layerfsBranchStatus"]);
      errors.push({ errorClass: "cli_other", detail: "HTTP 401 token_expired" });
      await inst.branchHead({ branch });
      expect(calls.splice(0)).toEqual(["layerfsBranchStatus", "layerfsRefreshStoreCredentials", "layerfsBranchStatus"]);
      errors.push({ errorClass: "cli_other", cliCode: "Denied" }, { errorClass: "cli_auth" });
      await expect(inst.inspectBranch({ branch })).rejects.toThrow("persistence_failed");
      expect(calls.splice(0)).toEqual(["layerfsBranchInspect", "layerfsRefreshStoreCredentials", "layerfsBranchInspect"]);
      errors.push({ errorClass: "cli_busy", cliCode: "Busy" });
      await expect(inst.inspectBranch({ branch })).rejects.toThrow("persistence_failed");
      expect(calls).toEqual(["layerfsBranchInspect"]);
      const remount = vi.fn(async () => ({ mounted: true, path: "/workspace" }));
      const statusMounted = vi.fn(async () => ({ project: "workspace", branch, mounted: true, dirty: false, changesCount: 0, headCommit: null, branchMoved: false, mountName: "ws" }));
      const wsHost = inst as unknown as {
        client: object; workspace: WorkspaceManager; ready: boolean; daemonCredsExpiresAt: number | null;
      };
      const destroyMock = vi.fn(async () => { (container as { running: boolean }).running = false; });
      Object.assign(container, { destroy: destroyMock });
      Object.assign(wsHost.client, {
        layerfsRemount: remount,
        layerfsBranchStatus: statusMounted,
        layerfsUnmount: vi.fn(async () => ({ unmounted: true, stillMounted: false })),
      });
      wsHost.ready = true;
      wsHost.daemonCredsExpiresAt = Date.now() + 30_000;
      wsHost.workspace.markHydrated(wsHost.daemonCredsExpiresAt);
      const expiringRes = await inst.refreshBranchMount({ branch });
      expect(expiringRes).toMatchObject({ status: "remounted", remountedCount: 1 });
      expect(wsHost.workspace.isHydratedReady()).toBe(false);
      expect(wsHost.workspace.mountedCredsExpiry()).toBeNull();
      const freshExpiry = Date.now() + 600_000;
      wsHost.daemonCredsExpiresAt = freshExpiry;
      wsHost.workspace.markHydrated(freshExpiry);
      const freshRes = await inst.refreshBranchMount({ branch });
      expect(freshRes).toMatchObject({ status: "remounted", remountedCount: 1 });
      expect(wsHost.workspace.isHydratedReady()).toBe(true);
      expect(wsHost.workspace.mountedCredsExpiry()).toBe(freshExpiry);
      const subHost = inst as unknown as { getOrCreateSubMountEntry(record: object): { client: object; workspace: WorkspaceManager } };
      const subEntry = subHost.getOrCreateSubMountEntry({
        mountKey: "sub-remount", mountName: "ws_sub_rm", mountPath: "/workspaces/m/subrm", project: "workspace", branch: "sa-sub-rm",
        forkFrom: "work", readOnly: false, createdAt: Date.now(),
      });
      const subMountMock = vi.fn(async () => { (container as { running: boolean }).running = true; return { mounted: true, path: "/workspaces/m/subrm" }; });
      const subUnmountMock = vi.fn(async () => ({ unmounted: true, stillMounted: false }));
      Object.assign(subEntry.client, {
        layerfsBranchStatus: async () => ({ project: "workspace", branch: "sa-sub-rm", mounted: true, dirty: false, changesCount: 0, headCommit: null, branchMoved: false, mountName: "ws_sub_rm" }),
        layerfsRemount: async () => ({ mounted: true, path: "/workspaces/m/subrm" }),
        layerfsUnmount: subUnmountMock,
        layerfsMount: subMountMock,
        readFile: async () => ({ text: "rebuilt", startLine: 1, endLine: 1, totalLines: 1 }),
        writeFile: async () => {
          wsHost.daemonCredsExpiresAt = null;
          throw new SandboxError("persistence_failed");
        },
      });
      const subFreshExpiry = Date.now() + 500_000;
      subEntry.workspace.markHydrated(subFreshExpiry);
      const scopedSentinel = Date.now() + 999_000;
      host.storeCredsExpiresAt = scopedSentinel;
      await inst.refreshBranchMount({ branch: "sa-sub-rm" });
      expect(subEntry.workspace.mountedCredsExpiry()).toBe(subFreshExpiry);
      expect(host.storeCredsExpiresAt).toBe(scopedSentinel);
      wsHost.daemonCredsExpiresAt = null;
      subEntry.workspace.clearHydrated();
      await inst.refreshBranchMount({ branch: "sa-sub-rm" });
      expect(subEntry.workspace.mountedCredsExpiry()).toBeNull();
      expect(subEntry.workspace.isHydratedReady()).toBe(false);
      expect(host.storeCredsExpiresAt).toBe(scopedSentinel);
      await expect(inst.readFile("f.txt", { mountKey: "sub-remount" })).resolves.toMatchObject({ text: "rebuilt" });
      expect(destroyMock).toHaveBeenCalledBefore(subMountMock);
      expect(wsHost.daemonCredsExpiresAt).toBeGreaterThan(Date.now() + 60_000);
      expect(subEntry.workspace.mountedCredsExpiry()).toBe(wsHost.daemonCredsExpiresAt);
      expect(host.storeCredsExpiresAt).toBeNull();
      wsHost.ready = true;
      subUnmountMock.mockClear();
      destroyMock.mockClear();
      await expect(inst.writeFile("f.txt", "boom", "op-sub-fail", { mountKey: "sub-remount" })).rejects.toThrow("persistence_failed");
      expect(subUnmountMock).toHaveBeenCalledTimes(1);
      expect(destroyMock).not.toHaveBeenCalled();
    });
  });

  it("recovers retained Close only for explicit discard during idle destruction", async () => {
    const failure = {
      command: "workspace unmount", cliCode: "Failed", cliDetailCode: "Close", errorClass: "cli_internal", stillMounted: false,
      cliPhase: "kernel_teardown", exitCode: 1, detail: "teardown custody retained at Close; do not resend",
    };
    const matches = (patch: object) => isRetainedClose(new SandboxError("persistence_failed", { ...failure, ...patch }));
    expect(matches({})).toBe(true);
    expect(matches({ detail: failure.detail + "; LAYERFS_FUSERMOUNT_UNMOUNT done" })).toBe(true);
    for (const patch of [
      { stillMounted: undefined }, { stillMounted: true }, { cliDetailCode: "Detach" }, { cliCode: "Busy" },
      { signal: "SIGTERM" }, { conflict: {} }, { holders: [{ machine: "host" }] }, { command: "workspace mount" },
      { errorClass: "timeout" }, { detail: "teardown custody retained at Close" },
      { detail: failure.detail + "; LAYERFS_FUSERMOUNT_UNMOUNT busy" },
    ]) expect(matches(patch)).toBe(false);
    await runInDurableObject(fixtureSandbox(), async (inst, state) => {
      const host = inst as unknown as {
        env: object; client: object; workspace: WorkspaceManager; activeOps: number;
        destroyRuntime(reason: string, label: string, options: object): Promise<boolean>;
        getOrCreateSubMountEntry(record: object): { client: object; workspace: WorkspaceManager };
      };
      Object.assign(host.env, { LAYERFS_STORE: { fetch: async () => Response.json({}) }, LAYERFS_STORE_TOKEN: "tok", LAYERFS_SIGNING_KEY: "key" });
      await inst.setStorageMode("layerfs");
      const container = { running: true, destroy: vi.fn(async () => { container.running = false; }) };
      Object.defineProperty(state, "container", { configurable: true, value: container });
      const retained = { unmounted: false, ...failure };
      const unmount = vi.fn(async () => retained);
      const onDiag = vi.fn();
      Object.assign(host.client, { layerfsUnmount: unmount });
      Object.assign((host.workspace as unknown as { deps: object }).deps, { onDiag });
      await expect(host.workspace.unmountOnly(true)).rejects.toThrow("persistence_failed");
      await expect(inst.purge({ discard: false })).rejects.toThrow("persistence_failed");
      unmount.mockResolvedValueOnce({ ...retained, stillMounted: true });
      await expect(inst.purge()).rejects.toThrow("workspace_conflict");
      unmount.mockImplementationOnce(async () => { host.activeOps = 1; return retained; });
      await expect(inst.purge()).rejects.toThrow("persistence_failed");
      host.activeOps = 0;
      expect(container.destroy).not.toHaveBeenCalled();
      expect(onDiag).not.toHaveBeenCalledWith(expect.objectContaining({ event: "workspace_close_custody_recovered" }));
      const sub = host.getOrCreateSubMountEntry({
        mountKey: "sub", mountName: "ws_sub", mountPath: "/workspaces/m/sub", project: "workspace", branch: "sa-sub",
        forkFrom: "work", readOnly: true, createdAt: Date.now(),
      });
      Object.assign(sub.client, { layerfsUnmount: unmount });
      await expect(host.destroyRuntime("explicit_stop", "setup", { duringSetup: true })).rejects.toThrow("workspace_conflict");
      await expect(inst.purge({ discard: false })).rejects.toThrow("workspace_conflict");
      expect(container.running).toBe(true);
      host.workspace.markHydrated(Date.now() + 600_000);
      sub.workspace.markHydrated(Date.now() + 600_000);
      onDiag.mockClear();
      unmount.mockClear();
      expect(await inst.purge({ discard: true })).toMatchObject({ reset: true });
      expect(unmount).toHaveBeenCalledTimes(2);
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(container.running).toBe(false);
      expect(host.workspace.mountedCredsExpiry()).toBeNull();
      expect(sub.workspace.mountedCredsExpiry()).toBeNull();
      expect(onDiag).toHaveBeenCalledExactlyOnceWith({
        level: "warn", stage: "unmount", event: "workspace_close_custody_recovered", code: "close_retained", detail: { ...failure, discard: true },
      });
    });
  });

  it("matches retained Commit custody only for admission failures", () => {
    const failure = {
      command: "workspace unmount", cliCode: "Unknown", cliPhase: "admission", errorClass: "cli_internal",
      detail: "original Commit custody retained; cleanup deferred",
    };
    const matches = (patch: object, code: "workspace_conflict" | "persistence_failed" | "operation_unknown" = "workspace_conflict") =>
      isRetainedCommit(new SandboxError(code, { ...failure, ...patch }));
    for (const code of ["workspace_conflict", "persistence_failed", "operation_unknown"] as const) {
      for (const stillMounted of [true, false, undefined]) expect(matches({ stillMounted }, code)).toBe(true);
    }
    for (const patch of [
      { cliCode: "Failed" }, { cliPhase: "publish" }, { cliPhase: undefined }, { signal: "SIGTERM" },
      { conflict: {} }, { holders: [{ machine: "host" }] }, { command: "workspace mount" }, { errorClass: "timeout" },
      { detail: "original Commit custody retained; dirty" }, { detail: "original Commit custody retained; busy" },
      { detail: "other custody retained" },
    ]) expect(matches(patch)).toBe(false);
  });

  it("recovers retained Commit custody only for explicit discard destruction and halts idle-stop retries at cap", async () => {
    resetDiagRateLimiterForTest();
    await runInDurableObject(fixtureSandbox(), async (inst, state) => {
      const host = inst as unknown as {
        env: object; client: object; workspace: WorkspaceManager; activeOps: number;
        destroyRuntime(reason: string, label: string, options: object): Promise<boolean>;
        getOrCreateSubMountEntry(record: object): { client: object; workspace: WorkspaceManager };
      };
      Object.assign(host.env, { LAYERFS_STORE: { fetch: async () => Response.json({}) }, LAYERFS_STORE_TOKEN: "tok", LAYERFS_SIGNING_KEY: "key" });
      await inst.setStorageMode("layerfs");
      const container = { running: true, destroy: vi.fn(async () => { container.running = false; }) };
      Object.defineProperty(state, "container", { configurable: true, value: container });
      const failure = {
        command: "workspace unmount", cliCode: "Unknown", cliPhase: "admission", errorClass: "cli_internal",
        stillMounted: true, detail: "original Commit custody retained",
      };
      const retained = { unmounted: false, ...failure };
      const unmount = vi.fn(async () => retained);
      const onDiag = vi.fn();
      Object.assign(host.client, { layerfsUnmount: unmount });
      Object.assign((host.workspace as unknown as { deps: object }).deps, { onDiag });

      await expect(host.workspace.unmountOnly(true)).rejects.toThrow("workspace_conflict");
      await expect(inst.purge({ discard: false })).rejects.toThrow("workspace_conflict");
      unmount.mockImplementationOnce(async () => { host.activeOps = 1; return retained; });
      await expect(inst.purge({ discard: true })).rejects.toThrow("workspace_conflict");
      host.activeOps = 0;
      await expect(host.destroyRuntime("explicit_stop", "setup", { duringSetup: true })).rejects.toThrow("workspace_conflict");
      expect(container.destroy).not.toHaveBeenCalled();
      expect(onDiag).not.toHaveBeenCalledWith(expect.objectContaining({ event: "workspace_commit_custody_recovered" }));

      host.workspace.markHydrated(Date.now() + 600_000);
      await expect(inst.resetRuntime()).resolves.toMatchObject({ reset: true });
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(host.workspace.isHydratedReady()).toBe(false);
      expect(onDiag).toHaveBeenCalledWith(expect.objectContaining({
        level: "warn", stage: "unmount", event: "workspace_commit_custody_recovered", code: "commit_retained",
      }));

      container.running = true;
      container.destroy.mockClear();
      onDiag.mockClear();
      host.workspace.markHydrated(Date.now() + 600_000);
      await expect(inst.resetLayerfs()).resolves.toMatchObject({ reset: true });
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(host.workspace.isHydratedReady()).toBe(false);
      expect(onDiag).toHaveBeenCalledWith(expect.objectContaining({ event: "workspace_commit_custody_recovered", code: "commit_retained" }));

      container.running = true;
      container.destroy.mockClear();
      onDiag.mockClear();
      unmount.mockClear();
      const sub = host.getOrCreateSubMountEntry({
        mountKey: "sub", mountName: "ws_sub", mountPath: "/workspaces/m/sub", project: "workspace", branch: "sa-sub",
        forkFrom: "work", readOnly: true, createdAt: Date.now(),
      });
      Object.assign(sub.client, { layerfsUnmount: unmount });
      host.workspace.markHydrated(Date.now() + 600_000);
      sub.workspace.markHydrated(Date.now() + 600_000);
      await expect(inst.purge({ discard: false })).rejects.toThrow("workspace_conflict");
      expect(container.destroy).not.toHaveBeenCalled();
      unmount.mockClear();
      expect(await inst.purge({ discard: true })).toMatchObject({ reset: true });
      expect(unmount).toHaveBeenCalledTimes(2);
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(container.running).toBe(false);
      expect(host.workspace.mountedCredsExpiry()).toBeNull();
      expect(sub.workspace.mountedCredsExpiry()).toBeNull();
      expect(onDiag).toHaveBeenCalledWith(expect.objectContaining({
        level: "warn", stage: "unmount", event: "workspace_commit_custody_recovered", code: "commit_retained",
      }));
    });

    const idleSbx = fixtureSandbox();
    const nowStart = Date.now();
    let now = nowStart;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const getAlarm = () => runInDurableObject(idleSbx, (_inst, state) => state.storage.getAlarm());
    const container = { running: true, destroy: vi.fn(async () => { container.running = false; }) };
    await runInDurableObject(idleSbx, async (inst, state) => {
      const host = inst as unknown as {
        env: object; client: object; workspace: WorkspaceManager;
        touchContainerIdle(at: number): void;
        reconcileAlarm(): Promise<void>;
        idleStopFailures: number;
        idleStopExhausted: boolean;
        idleStopBackoffUntil: number | null;
      };
      Object.assign(host.env, { LAYERFS_STORE: { fetch: async () => Response.json({}) }, LAYERFS_STORE_TOKEN: "tok", LAYERFS_SIGNING_KEY: "key" });
      await inst.setStorageMode("layerfs");
      Object.defineProperty(state, "container", { configurable: true, value: container });
      Object.assign(host.client, {
        layerfsUnmount: vi.fn(async () => ({
          unmounted: false, cliCode: "Dirty", errorClass: "cli_conflict", detail: "0 uncommitted change(s); unmount with discard to drop them",
        })),
      });
      expect(host.workspace.hasUnknownOp()).toBe(false);
      state.storage.sql.exec(
        "INSERT INTO workspace_ops (op_key, op_id, fingerprint, state, result_json, error, issues_json, updated_at, mount_key) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?)",
        "workspace:op:u1", "u1", "fp1", "unknown", now, "default",
      );
      expect(host.workspace.hasUnknownOp()).toBe(true);
      host.touchContainerIdle(now);
      await host.reconcileAlarm();
    });
    const delays = [30_000, 60_000, 120_000, 240_000, 300_000, 300_000];
    now += SandboxDO.IDLE_MS;
    for (const expectedDelay of delays) {
      await runDurableObjectAlarm(idleSbx);
      expect(await getAlarm()).toBe(now + expectedDelay);
      now += expectedDelay;
    }
    await runDurableObjectAlarm(idleSbx);
    expect(await getAlarm()).toBeNull();
    expect(container.running).toBe(true);
    expect(container.destroy).not.toHaveBeenCalled();
    await runInDurableObject(idleSbx, inst => {
      const host = inst as unknown as {
        idleStopFailures: number;
        idleStopExhausted: boolean;
        idleStopBackoffUntil: number | null;
        workspace: WorkspaceManager;
        touchContainerIdle(at: number): void;
      };
      expect(host.idleStopFailures).toBe(7);
      expect(host.idleStopExhausted).toBe(true);
      expect(host.idleStopBackoffUntil).toBeNull();
      expect(host.workspace.hasUnknownOp()).toBe(true);
      host.touchContainerIdle(now);
      expect(host.idleStopFailures).toBe(0);
      expect(host.idleStopExhausted).toBe(false);
      expect(host.idleStopBackoffUntil).toBeNull();
    });
    const diagRes = await adminFetch("GET", "/admin/logs?subsystem=sandbox&limit=50");
    expect(diagRes.status).toBe(200);
    const diagLogs = ((await diagRes.json()) as { logs: Array<{ event: string; level: string; code: string; detail?: Record<string, unknown> }> }).logs;
    expect(diagLogs.some(l => l.event === "sandbox_idle_stop_exhausted" && l.level === "error" && l.code === "idle_stop_exhausted" && l.detail?.failures === 7 && l.detail?.hasUnknownOp === true)).toBe(true);
  });

  it("recovers only irreversible Detach during destruction and keeps other mounts fail-closed", async () => {
    await runInDurableObject(fixtureSandbox(), async (inst, state) => {
      const host = inst as unknown as {
        env: object; client: object; workspace: WorkspaceManager; activeOps: number; storeCredsExpiresAt: number | null;
        daemonCredsExpiresAt: number | null; ready: boolean; subMounts: Map<string, object>;
        getOrCreateSubMountEntry(record: object): { client: object; workspace: WorkspaceManager };
      };
      Object.assign(host.env, { PUBLIC_ORIGIN: "https://joule.test", LAYERFS_STORE: { fetch: async () => Response.json({}) }, LAYERFS_STORE_TOKEN: "tok", LAYERFS_SIGNING_KEY: "key" });
      await inst.setStorageMode("layerfs");
      const retained = { unmounted: false, stillMounted: true, cliCode: "Failed", errorClass: "cli_internal", detail: "teardown custody retained at Detach; do not resend" };
      const unmount = vi.fn<() => Promise<{ unmounted: boolean; stillMounted?: boolean; cliCode?: string; errorClass?: string; detail?: string }>>(async () => retained);
      const destroy = vi.fn(async () => { container.running = false; });
      const container = { running: true, destroy, async setInactivityTimeout() {} };
      Object.defineProperty(state, "container", { configurable: true, value: container });
      Object.assign(host.client, { layerfsUnmount: unmount });
      const onDiag = vi.fn();
      Object.assign((host.workspace as unknown as { deps: object }).deps, { onDiag });
      await expect(host.workspace.unmountOnly()).rejects.toThrow("workspace_conflict");
      host.ready = true;
      host.daemonCredsExpiresAt = Date.now() + 600_000;
      host.workspace.markHydrated(host.daemonCredsExpiresAt);
      unmount.mockClear();
      host.activeOps = 1;
      await expect(inst.resetRuntime()).rejects.toThrow("operation_conflict");
      await expect(inst.resetLayerfs()).rejects.toThrow("operation_conflict");
      await expect(inst.purge()).rejects.toThrow("operation_conflict");
      container.running = false;
      await expect(inst.resetRuntime()).rejects.toThrow("operation_conflict");
      container.running = true;
      expect(unmount).not.toHaveBeenCalled();
      expect(host.workspace.isHydratedReady()).toBe(true);
      host.activeOps = 0;
      unmount.mockImplementationOnce(async () => {
        host.activeOps = 1;
        return { unmounted: true, stillMounted: false };
      });
      await expect(inst.resetRuntime()).rejects.toThrow("operation_conflict");
      expect(destroy).not.toHaveBeenCalled();
      host.activeOps = 0;
      for (const issue of [
        ...["Busy", "InUse", "MountsActive", "Dirty", "Conflict"].map(cliCode => ({ cliCode })),
        { errorClass: "timeout" }, { cliDetailCode: "Busy" },
        { detail: "aborted; a process still holds the mount" },
        { detail: "teardown custody retained at Detach" },
      ]) {
        unmount.mockResolvedValueOnce({ ...retained, ...issue });
        await expect(inst.resetRuntime()).rejects.toThrow("workspace_conflict");
      }
      expect(destroy).not.toHaveBeenCalled();
      const subUnmount = vi.fn<() => Promise<{ unmounted: boolean; stillMounted?: boolean; cliCode?: string; errorClass?: string; detail?: string }>>(async () => retained);
      const sub = host.getOrCreateSubMountEntry({
        mountKey: "sub", mountName: "ws_sub", mountPath: "/workspaces/m/sub", project: "workspace", branch: "sa-sub",
        forkFrom: "work", readOnly: false, createdAt: Date.now(),
      });
      const mount = vi.fn(async () => { container.running = true; return { mounted: true, path: "/workspaces/m/sub" }; });
      const wsDeps = (host.workspace as unknown as { deps: { resetRuntime(opts?: unknown): Promise<unknown> } }).deps;
      const origWsReset = wsDeps.resetRuntime;
      let wsUnmountHeld = false;
      let resolveWsEnteredReset!: () => void;
      let rejectWsEnteredReset!: (err: Error) => void;
      const wsEnteredResetP = new Promise<void>((res, rej) => { resolveWsEnteredReset = res; rejectWsEnteredReset = rej; });
      const wsMount = vi.fn(async () => { container.running = true; return { mounted: true, path: "/workspace" }; });
      const wsReadFile = vi.fn(async () => {
        if (wsUnmountHeld) rejectWsEnteredReset(new Error("bypassed_stopping_guard"));
        return { text: "ws-mounted", startLine: 1, endLine: 1, totalLines: 1 };
      });
      Object.assign(host.client, { layerfsMount: wsMount, readFile: wsReadFile });
      const subReadFile = vi.fn(async () => ({ text: "restarted", startLine: 1, endLine: 1, totalLines: 1 }));
      Object.assign(sub.client, {
        layerfsUnmount: subUnmount, layerfsMount: mount,
        readFile: subReadFile,
      });
      host.ready = true;
      host.daemonCredsExpiresAt = Date.now() + 600_000;
      host.workspace.markHydrated(host.daemonCredsExpiresAt);
      sub.workspace.clearHydrated();
      let releaseWsUnmount!: () => void;
      let wsUnmountStarted!: () => void;
      const wsUnmountStartedP = new Promise<void>(r => { wsUnmountStarted = r; });
      unmount.mockImplementationOnce(async () => {
        wsUnmountHeld = true;
        wsUnmountStarted();
        await new Promise<void>(r => { releaseWsUnmount = r; });
        wsUnmountHeld = false;
        return { unmounted: true, stillMounted: false };
      });
      wsDeps.resetRuntime = opts => {
        resolveWsEnteredReset();
        return origWsReset(opts);
      };
      let subDestroyRace: Promise<unknown>;
      let wsConcurrentRead: Promise<unknown>;
      try {
        subDestroyRace = inst.readFile("app.ts", { mountKey: "sub" });
        await wsUnmountStartedP;
        wsConcurrentRead = inst.readFile("ws.txt");
        await wsEnteredResetP;
        expect(wsReadFile).not.toHaveBeenCalled();
        releaseWsUnmount();
        await expect(subDestroyRace).rejects.toThrow("operation_conflict");
        await expect(wsConcurrentRead).rejects.toThrow("operation_conflict");
        expect(wsReadFile).not.toHaveBeenCalled();
        expect(destroy).not.toHaveBeenCalled();
      } finally {
        wsDeps.resetRuntime = origWsReset;
      }
      unmount.mockResolvedValueOnce({ unmounted: true, stillMounted: false });
      subUnmount.mockResolvedValueOnce({ unmounted: true, stillMounted: false });
      await expect(inst.readFile("ws.txt")).resolves.toMatchObject({ text: "ws-mounted" });
      expect(wsMount).toHaveBeenCalledBefore(wsReadFile);
      expect(destroy).toHaveBeenCalledTimes(1);
      destroy.mockClear();
      mount.mockClear();
      subReadFile.mockClear();
      container.running = true;
      host.ready = true;
      host.daemonCredsExpiresAt = Date.now() + 600_000;
      host.workspace.markHydrated(host.daemonCredsExpiresAt);
      sub.workspace.markHydrated(host.daemonCredsExpiresAt);
      let releaseSubUnmount!: () => void;
      let subUnmountStarted!: () => void;
      const subUnmountStartedP = new Promise<void>(r => { subUnmountStarted = r; });
      subUnmount.mockImplementationOnce(async () => {
        subUnmountStarted();
        await new Promise<void>(r => { releaseSubUnmount = r; });
        return { unmounted: true, stillMounted: false };
      });
      subUnmount.mockResolvedValueOnce({ unmounted: true, stillMounted: false });
      const resetRace = inst.resetRuntime();
      await subUnmountStartedP;
      const subConcurrentRead = inst.readFile("sub.txt", { mountKey: "sub" });
      await Promise.resolve();
      expect(subReadFile).not.toHaveBeenCalled();
      releaseSubUnmount();
      await expect(resetRace).rejects.toThrow("operation_conflict");
      await expect(subConcurrentRead).resolves.toMatchObject({ text: "restarted" });
      expect(mount).toHaveBeenCalledBefore(subReadFile);
      expect(destroy).not.toHaveBeenCalled();
      host.ready = true;
      host.daemonCredsExpiresAt = Date.now() + 600_000;
      host.workspace.markHydrated(host.daemonCredsExpiresAt);
      sub.workspace.clearHydrated();
      unmount.mockClear();
      mount.mockClear();
      subUnmount.mockResolvedValueOnce({ ...retained, cliCode: "Dirty" });
      await expect(inst.resetLayerfs()).rejects.toThrow("workspace_conflict");
      expect(unmount).not.toHaveBeenCalled();
      expect(host.workspace.isHydratedReady()).toBe(true);
      expect(destroy).not.toHaveBeenCalled();
      expect(host.subMounts.size).toBe(1);
      subUnmount.mockResolvedValueOnce({ ...retained, cliCode: "Dirty" });
      await expect(inst.purge({ discard: false })).rejects.toThrow("workspace_conflict");
      expect(unmount).not.toHaveBeenCalled();
      expect(host.workspace.isHydratedReady()).toBe(true);
      expect(destroy).not.toHaveBeenCalled();
      subUnmount.mockClear();
      await expect(inst.readFile("app.ts", { mountKey: "sub" })).resolves.toMatchObject({ text: "restarted" });
      expect(subUnmount).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledBefore(mount);
      expect(host.storeCredsExpiresAt).toBeGreaterThan(Date.now());
      destroy.mockClear();
      onDiag.mockClear();
      await inst.resetLayerfs();
      expect(host.subMounts.size).toBe(0);
      expect(host.storeCredsExpiresAt).toBeNull();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(onDiag).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: "warn", event: "workspace_detach_custody_recovered" }));
      container.running = true;
      await inst.purge();
      expect(destroy).toHaveBeenCalledTimes(2);
      const binding = { storeKey: layerfsStoreKey("parent"), project: "workspace", branch: "sa-child" };
      const stackId = "31" + "aa".repeat(16);
      await inst.configureLayerfsBinding({ ...binding, stackId, branchId: deriveLayerfsBranchId(stackId, binding.branch), scopeId: "99".repeat(32) });
      container.running = true;
      await inst.detachIsolatedBranch({ ...binding, discard: false });
      expect(destroy).toHaveBeenCalledTimes(3);
    });
  });

  it("resolves stackId/branchId for ro bindings and avoids cold child submounts in branchHead after container restart", async () => {
    const roAutoSbx = fixtureSandbox();
    let roMintedToken = "";
    let childMountCount = 0;
    const branchHeadCalls: Array<{ branch: string; mountName?: string; skipWorkspaceStatus?: boolean }> = [];
    const stackId = "31" + "ee".repeat(16);
    const parentStoreKey = layerfsStoreKey("workspace:ro-scope-parent");
    const roBranch = "sn-ro-auto";
    const LAYER_0 = "32" + "01".repeat(32);
    const C_PARENT_HEAD = "12" + "90".repeat(32);

    const scopeId = "8a".repeat(32);
    const storeEntries: Array<{ seq: number; kind: string; payload: Record<string, unknown> }> = [
      { seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: scopeId } } },
    ];
    const sharedStoreMock = {
      async fetch(req: RequestInfo | URL, init?: RequestInit) {
        const request = new Request(req, init);
        const u = new URL(request.url);
        if (u.pathname.endsWith("/v1/open")) {
          return Response.json({ ok: true, incarnation: 1, head_seq: storeEntries.length, snapshot_seq: null, compacted_seq: 0 });
        }
        if (u.pathname.endsWith("/v1/sync")) {
          const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
          return Response.json({ reset_required: false, incarnation: 1, head_seq: storeEntries.length, entries: storeEntries.filter(e => e.seq > afterSeq), has_more: false });
        }
        if (u.pathname.endsWith("/v1/history/op")) {
          const body = await request.json() as { op?: string; intent?: Record<string, unknown> };
          if (body.op === "gc_register_mount" && body.intent) {
            storeEntries.push({ seq: storeEntries.length + 1, kind: "gc_register", payload: { ...body.intent, uncertain: 0, state: "live", evidence: null } });
            return Response.json({ markers: { kind: "not_read" } });
          }
          if (body.op === "reserve_inodes") {
            return Response.json({ op: body.op, result: { reservation: { scope: scopeId, start: 1, count: 1024 } }, head_seq: storeEntries.length, incarnation: 1, change_entries: [] });
          }
          return Response.json({ released: true });
        }
        return Response.json({ ok: true });
      },
    } as unknown as Fetcher;

    const lfsAutoEnv = {
      LAYERFS_STORE: sharedStoreMock,
      LAYERFS_STORE_TOKEN: "tok",
      LAYERFS_SIGNING_KEY: "signing-secret-key",
      PUBLIC_ORIGIN: "https://joule.test",
    };

    await runInDurableObject(roAutoSbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsAutoEnv);
      const internal = inst as unknown as {
        client: unknown;
        isContainerReady: () => boolean;
        workspace: { deps: Record<string, unknown> };
      };
      const fakeRoClient = {
        ...sandboxRuntimeFixture().client,
        async layerfsUnmount() { return { unmounted: true }; },
        async layerfsMount(cfg: { storeToken: string }) {
          roMintedToken = cfg.storeToken;
          return { mounted: true as const, path: "/workspace" };
        },
        async readFile() {
          return { text: "ro-ok", startLine: 1, endLine: 1, totalLines: 1 };
        },
      };
      internal.client = fakeRoClient;
      internal.isContainerReady = () => true;
      internal.workspace.deps.runtime = fakeRoClient;
      internal.workspace.deps.runtimeReady = () => true;
    });

    await roAutoSbx.configureLayerfsBinding({
      storeKey: parentStoreKey,
      project: "workspace",
      branch: roBranch,
      readOnly: true,
      role: "ro",
      parentSandboxId: "sbx:parent",
    });
    expect(await roAutoSbx.readFile("README.md")).toMatchObject({ text: "ro-ok" });
    expect(roMintedToken).toMatch(/^lfs2\./);
    const derivedRoBranchId = deriveLayerfsBranchId(stackId, roBranch);
    const gwEnv = { ...env, ...lfsAutoEnv } as unknown as Env;
    const roReserveOk = await handleLayerfsGateway(new Request(`https://joule.test/_internal/layerfs/stores/${parentStoreKey}/v1/history/op`, {
      method: "POST",
      headers: { Authorization: `Bearer ${roMintedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ op: "reserve_inodes", scope: scopeId, count: 1024 }),
    }), gwEnv);
    expect(roReserveOk?.status).toBe(200);
    const roReserveForeign = await handleLayerfsGateway(new Request(`https://joule.test/_internal/layerfs/stores/${parentStoreKey}/v1/history/op`, {
      method: "POST",
      headers: { Authorization: `Bearer ${roMintedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ op: "reserve_inodes", scope: "12".repeat(32), count: 1024 }),
    }), gwEnv);
    expect(roReserveForeign?.status).toBe(403);
    const roGwReg = await handleLayerfsGateway(new Request(`https://joule.test/_internal/layerfs/stores/${parentStoreKey}/v1/history/op`, {
      method: "POST",
      headers: { Authorization: `Bearer ${roMintedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        op: "gc_register_mount",
        intent: { op_id: "aa".repeat(16), kind: "mount", scope_kind: "branch", scope_id: derivedRoBranchId, branch: roBranch, project: "workspace", workspace: "cc".repeat(32), sandbox: "host", machine: "linux-host", owner_runtime: "pid:1@1", owner_boot: "boot:1" },
        stack: stackId,
      }),
    }), gwEnv);
    expect(roGwReg?.status).toBe(200);
    const roGwRel = await handleLayerfsGateway(new Request(`https://joule.test/_internal/layerfs/stores/${parentStoreKey}/v1/history/op`, {
      method: "POST",
      headers: { Authorization: `Bearer ${roMintedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ op: "gc_release", op_id: "aa".repeat(16) }),
    }), gwEnv);
    expect(roGwRel?.status).toBe(200);
    await roAutoSbx.purge();

    const restartParent = env.SANDBOX.getByName("restart-submount-check");
    let containerUp = false;
    await runInDurableObject(restartParent, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsAutoEnv);
      const internal = inst as unknown as {
        client: unknown;
        isContainerReady: () => boolean;
        createSubClient: (rec: { mountKey: string; mountName: string; mountPath: string; readOnly: boolean }) => unknown;
        workspace: { deps: Record<string, unknown> };
      };
      const defClient = {
        ...sandboxRuntimeFixture().client,
        async layerfsUnmount() { return { unmounted: true }; },
        async layerfsMount() {
          containerUp = true;
          return { mounted: true as const, path: "/workspace" };
        },
        async layerfsBranchFork(opts: { branch: string }) {
          return { branch: opts.branch, commit: C_PARENT_HEAD, base: LAYER_0, branchId: deriveLayerfsBranchId(stackId, opts.branch), forkedFrom: C_PARENT_HEAD, outcome: "forked" as const };
        },
        async layerfsBranchStatus(opts: { branch: string; mountName?: string; skipWorkspaceStatus?: boolean }) {
          branchHeadCalls.push(opts);
          return {
            project: "workspace",
            branch: opts.branch,
            headCommit: C_PARENT_HEAD,
            baseLayer: LAYER_0,
            mounted: !opts.skipWorkspaceStatus,
            dirty: !opts.skipWorkspaceStatus,
            changesCount: opts.skipWorkspaceStatus ? 0 : 2,
            branchMoved: false,
            mountName: opts.mountName ?? "ws",
          };
        },
        async layerfsBranchRemove(opts: { branch: string }) {
          return { removed: true, branch: opts.branch };
        },
      };
      internal.client = defClient;
      internal.isContainerReady = () => containerUp;
      internal.workspace.deps.runtime = defClient;
      internal.workspace.deps.runtimeReady = () => containerUp;
      internal.createSubClient = () => ({
        ...defClient,
        async layerfsMount() {
          childMountCount += 1;
          throw new Error("should_not_cold_mount_dead_child");
        },
      });
    });
    await restartParent.setStorageMode("layerfs");
    containerUp = true;
    await restartParent.forkChildBranch({
      mountKey: "sub:restarted",
      project: "workspace",
      branch: "sa-restarted",
      forkFrom: "work",
      baselineCommit: C_PARENT_HEAD,
      registerSubMount: true,
    });
    containerUp = false;
    const headAfterRestart = await restartParent.branchHead({ project: "workspace", branch: "sa-restarted", mountKey: "sub:restarted" });
    expect(childMountCount).toBe(0);
    expect(headAfterRestart).toMatchObject({ headCommit: C_PARENT_HEAD, dirty: false, mounted: false });
    expect(branchHeadCalls.some(c => c.branch === "sa-restarted" && c.skipWorkspaceStatus === true)).toBe(true);
    await restartParent.purge();
  });

  it("fails closed on unmountOnly/reclaim/destroyRuntime unmount and guards recoverDeadMountHoldersAndRemoveBranch against unsafe holders", async () => {
    const parentSbx = fixtureSandbox();
    const stackId = "31" + "ab".repeat(16);
    const projectScopeId = "9c".repeat(32);
    const branchName = "sa-recover";
    const childBranchId = deriveLayerfsBranchId(stackId, branchName);
    const opLive = "11".repeat(16);
    const opUncertain = "22".repeat(16);
    const C_BASE = "12" + "aa".repeat(32);
    const C_HEAD = "12" + "bb".repeat(32);

    let unmountShouldFail = true;
    let holderKind: string = "mount";
    let holderLiveness: string = "uncertain";
    let holderStatus: string = "live";
    let holderUncertain = false;
    let previewScopeKind: string | null = null;
    let previewScopeId: string | null = null;
    let previewPage: string | null = null;
    let previewSize = 1;
    let ownerStopped = true;
    let changedAfterSettle = false;
    let nextHead = C_HEAD;
    let observedId: string | null = childBranchId;
    let observedFork: string | null = C_BASE;
    let incarnation = 1;
    let storeReads = 0;
    let mutateOnRelease = false;
    let mutateOnUnmount = false;
    let mutateOnRemove = false;
    let reappear = false;
    let removeCalls = 0;
    let branchRemoved = false;
    let branchExists = true;
    let containerUp = true;
    const storeIntents: Array<{ seq: number; kind: string; payload: Record<string, unknown> }> = [
      { seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: projectScopeId } } },
      {
        seq: 2,
        kind: "gc_register",
        payload: {
          op_id: opUncertain,
          kind: "mount",
          scope_kind: "branch",
          scope_id: childBranchId,
          state: "live", uncertain: 0,
          project: "workspace",
          branch: branchName,
          workspace: "cc".repeat(32),
          sandbox: "host",
          machine: "linux-host",
          owner_runtime: "pid:101@1",
          owner_boot: "boot:old",
          evidence: "place:v1;inc=inc:old",
        },
      },
      { seq: 3, kind: "gc_mark_uncertain", payload: { op_id: opUncertain } },
    ];
    const repairCalls: Array<{ action: string; op?: string; force?: boolean }> = [];
    const destroyedUnmounts: string[] = [];

    const mockStore = {
      async fetch(req: RequestInfo | URL, init?: RequestInit) {
        const u = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url);
        const bodyTxt = req instanceof Request ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
        const body = bodyTxt ? JSON.parse(bodyTxt) as { discover?: boolean } : {};
        if (u.pathname.endsWith("/v1/open")) {
          storeReads++;
          if (body.discover !== true) return Response.json({ code: "invalid_input" }, { status: 400 });
          return Response.json({ ok: true, incarnation, head_seq: storeIntents.at(-1)?.seq ?? 1, snapshot_seq: null, compacted_seq: 0 });
        }
        if (u.pathname.endsWith("/v1/sync")) {
          const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
          return Response.json({
            reset_required: false,
            incarnation,
            head_seq: storeIntents.at(-1)?.seq ?? 1,
            entries: storeIntents.filter(e => e.seq > afterSeq),
            has_more: false,
          });
        }
        return Response.json({ ok: true });
      },
    };

    const makeClient = (opts: { mountName: string }) => ({
      ...sandboxRuntimeFixture().client,
      async layerfsMount() { return { mounted: true as const, path: "/workspace" }; },
      async layerfsRefreshStoreCredentials() {},
      async layerfsUnmount(uOpts?: { mountName?: string; timeoutMs?: number }) {
        if (uOpts?.mountName) expect(uOpts.timeoutMs).toBeLessThanOrEqual(5000);
        if (uOpts?.mountName) destroyedUnmounts.push(uOpts.mountName);
        if (unmountShouldFail) {
          return {
            unmounted: false,
            stillMounted: true,
            cliCode: "Busy" as const,
            cliPhase: "kernel_teardown",
            exitCode: 125,
            errorClass: "cli_busy" as const,
            detail: "open file handle",
          };
        }
        if (mutateOnUnmount) incarnation++;
        return { unmounted: true, stillMounted: false };
      },
      async layerfsBranchStatus(sOpts: { branch: string; mountName?: string }) {
        return {
          project: "workspace",
          branch: sOpts.branch,
          headCommit: C_HEAD,
          baseLayer: C_BASE,
          mounted: false,
          dirty: false,
          changesCount: 0,
          branchMoved: false,
          mountName: sOpts.mountName ?? opts.mountName,
        };
      },
      async layerfsBranchFork(fOpts: { branch: string }) {
        return { branch: fOpts.branch, commit: C_BASE, base: C_BASE, branchId: deriveLayerfsBranchId(stackId, fOpts.branch), forkedFrom: C_BASE, outcome: "forked" as const };
      },
      async layerfsBranchInspect(iOpts: { branch: string }) {
        return {
          exists: iOpts.branch === "work" || branchExists,
          project: "workspace", branch: iOpts.branch,
          branchId: iOpts.branch === branchName ? observedId : deriveLayerfsBranchId(stackId, iOpts.branch),
          headCommit: iOpts.branch === branchName ? nextHead : C_HEAD,
          baseLayer: C_BASE, forkedFrom: observedFork,
        };
      },
      async layerfsCommitInBranch({ commit, branch }: { commit: string; branch: string }) {
        return { project: "workspace", commit, branch, found: true, isAncestor: true, matchedCommit: commit };
      },
      async layerfsBranchRemove(rOpts: { branch: string }) {
        removeCalls++;
        if (!branchRemoved) {
          throw new SandboxError("workspace_conflict", {
            command: "branch remove",
            errorClass: "cli_busy",
            cliCode: "InUse",
            cliDetailCode: "MountsActive",
            cliPhase: "gc_admission",
            exitCode: 125,
          });
        }
        if (mutateOnRemove) incarnation++;
        branchExists = reappear;
        return { removed: true, branch: rOpts.branch };
      },
      async layerfsRepairMountHolders(rOpts: { project?: string; branch?: string; action: "preview" | "settle" | "release"; operation?: string; force?: boolean }) {
        repairCalls.push({ action: rOpts.action, op: rOpts.operation, force: rOpts.force });
        if (rOpts.action === "preview") {
          const activeOp = holderUncertain ? opUncertain : opLive;
          expect(rOpts).toMatchObject({ limit: 50 });
          expect((rOpts as { timeoutMs?: number }).timeoutMs).toBeLessThanOrEqual(25_000);
          return {
            action: "preview" as const,
            project: "workspace",
            branch: branchName,
            branchId: childBranchId,
            holders: branchRemoved ? [] : Array.from({ length: previewSize }, () => ({
              operation: activeOp,
              kind: holderKind,
              scopeKind: previewScopeKind,
              scopeId: previewScopeId,
              project: "workspace",
              branch: branchName,
              workspace: "cc".repeat(32),
              sandbox: "host",
              machine: "linux-host",
              ownerRuntime: holderUncertain ? "pid:101@1" : "pid:102@1",
              ownerBoot: holderUncertain ? "boot:old" : "boot:prev",
              machineIncarnation: holderUncertain ? "inc:old" : "inc:prev",
              status: holderStatus,
              liveness: changedAfterSettle && holderStatus === "uncertain" ? "live" : holderLiveness,
              uncertain: holderUncertain,
              safe: true,
            })),
            nextCursor: previewPage,
          };
        }
        if (rOpts.action === "settle") {
          const opId = rOpts.operation ?? opLive;
          holderStatus = "uncertain";
          storeIntents.push({ seq: storeIntents.length + 1, kind: "gc_mark_uncertain", payload: { op_id: opId } });
          return { action: "settle" as const, project: "workspace", branch: branchName, holders: [], nextCursor: null, applied: true, operation: opId, status: "uncertain" as const };
        }
        const opId = rOpts.operation ?? opLive;
        storeIntents.push({ seq: storeIntents.length + 1, kind: "gc_release_done", payload: { op_id: opId } });
        if (mutateOnRelease) incarnation++;
        branchRemoved = true;
        return { action: "release" as const, project: "workspace", branch: branchName, holders: [], nextCursor: null, applied: true, operation: opId, status: "done" as const };
      },
    });

    await runInDurableObject(parentSbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "tok",
        LAYERFS_SIGNING_KEY: "d".repeat(64),
        PUBLIC_ORIGIN: "https://joule.test",
      });
      const internal = inst as unknown as {
        client: unknown;
        isContainerReady: () => boolean;
        createSubClient: (rec: { mountName: string }) => unknown;
        workspace: { deps: Record<string, unknown>; isHydratedReady(): boolean };
        subMounts: Map<string, { workspace: { isHydratedReady(): boolean } }>;
      };
      const def = makeClient({ mountName: "ws" });
      Object.defineProperty((inst as unknown as { ctx: object }).ctx, "container", {
        configurable: true, value: { get running() { return !ownerStopped; }, async destroy() { ownerStopped = true; }, async setInactivityTimeout() {} },
      });
      internal.client = def;
      internal.isContainerReady = () => containerUp;
      internal.workspace.deps.runtime = def;
      internal.workspace.deps.runtimeReady = () => containerUp;
      internal.createSubClient = rec => makeClient({ mountName: rec.mountName });
    });

    await parentSbx.setStorageMode("layerfs");
    await parentSbx.forkChildBranch({
      mountKey: "sub:rec",
      project: "workspace",
      branch: branchName,
      forkFrom: "work",
      baselineCommit: C_BASE,
      registerSubMount: true,
    });
    ownerStopped = false;
    await runInDurableObject(parentSbx, inst => {
      const sub = (inst as unknown as { subMounts: Map<string, { workspace: { markHydrated(): void } }> }).subMounts.get("sub:rec");
      sub?.workspace.markHydrated();
    });

    const { storeKey: expectedStoreKey } = await parentSbx.layerfsStoreIdentity();
    const input = {
      mountKey: "sub:rec", project: "workspace", branch: branchName, expectedStoreKey, expectedBranchId: childBranchId,
      expectedForkedFrom: C_BASE, verifyPreRemove: { mode: "merged_into", intoBranch: "work", expectedHead: C_HEAD },
      ownerKind: "shared", ownerDeadProof: { taskNotRunning: true, noSiblingRefs: true },
    } as const;
    const reclaim = async () => await parentSbx.recoverDeadMountHoldersAndRemoveBranch(input);
    const registrations = () => runInDurableObject(parentSbx, (_inst, state) =>
      state.storage.sql.exec<{ detached: number }>("SELECT detached FROM workspace_submounts WHERE mount_key='sub:rec'").toArray(),
    );
    for (const [patch, failure] of [
      [{ ownerDeadProof: { taskNotRunning: false, noSiblingRefs: true } }, "invalid_request"],
      [{ ownerDeadProof: { taskNotRunning: true, noSiblingRefs: false } }, "invalid_request"],
      [{ expectedStoreKey: "00".repeat(32) }, "workspace_conflict"],
      [{ expectedBranchId: deriveLayerfsBranchId(stackId, "work") }, "workspace_conflict"],
    ] as const) {
      await expect((async () => await parentSbx.recoverDeadMountHoldersAndRemoveBranch({ ...input, ...patch }))()).rejects.toThrow(failure);
    }
    await expect(reclaim()).rejects.toThrow("workspace_conflict");
    expect(await registrations()).toEqual([{ detached: 0 }]);
    unmountShouldFail = false;
    await runInDurableObject(parentSbx, async inst => {
      const sub = (inst as unknown as { subMounts: Map<string, { workspace: WorkspaceManager }> }).subMounts.get("sub:rec")!;
      const drain = gate();
      const unmount = sub.workspace.unmountOnly.bind(sub.workspace);
      vi.spyOn(sub.workspace, "unmountOnly").mockImplementationOnce(discard => {
        expect(discard).toBe(false);
        drain.open();
        return unmount(discard);
      });
      const writer = sub.workspace.serial(async () => { await drain.promise; nextHead = "12" + "cd".repeat(32); });
      const pending = inst.recoverDeadMountHoldersAndRemoveBranch(input);
      await writer;
      await expect(pending).rejects.toThrow("workspace_conflict");
    });
    expect(await registrations()).toEqual([{ detached: 1 }]);
    await expect((async () => await parentSbx.writeFile("x", "x", "blocked", { mountKey: input.mountKey }))()).rejects.toThrow();
    nextHead = C_HEAD;
    await expect((async () => await parentSbx.recoverDeadMountHoldersAndRemoveBranch({ ...input, verifyPreRemove: { mode: "absent_verified" } }))()).rejects.toThrow("workspace_conflict");
    observedId = null;
    await expect(reclaim()).rejects.toThrow("workspace_conflict");
    observedId = childBranchId;
    observedFork = null;
    await expect(reclaim()).rejects.toThrow("workspace_conflict");
    observedFork = C_BASE;
    await runInDurableObject(parentSbx, async inst => {
      const { client } = inst as unknown as { client: SandboxClient };
      const baseline = { ...input, verifyPreRemove: { mode: "unmodified" as const, baselineCommit: C_BASE } };
      nextHead = C_BASE;
      const diff = vi.fn().mockResolvedValueOnce({ items: [{ path: "pending", change: "added" }] })
        .mockResolvedValueOnce({ items: [], nextCursor: "incomplete" })
        .mockImplementationOnce(async () => { nextHead = C_HEAD; return { items: [] }; });
      Object.assign(client, { layerfsBranchDiff: diff });
      await expect(inst.recoverDeadMountHoldersAndRemoveBranch(baseline)).rejects.toThrow("unmerged_changes");
      await expect(inst.recoverDeadMountHoldersAndRemoveBranch(baseline)).rejects.toThrow("unmerged_changes");
      await expect(inst.recoverDeadMountHoldersAndRemoveBranch(baseline)).rejects.toThrow("head_moved");
      const original = client.layerfsBranchInspect!.bind(client);
      let targetReads = 0;
      let inFlight = 0;
      const inspections = vi.spyOn(client, "layerfsBranchInspect").mockImplementation(async args => {
        expect(++inFlight).toBe(1);
        const result = await original(args);
        inFlight--;
        return args.branch === "work" && ++targetReads === 2 ? { ...result, headCommit: C_BASE } : result;
      });
      const probe = await inst.verifyBranchMergedInto({ fromBranch: branchName, baselineCommit: C_BASE });
      expect(probe).toMatchObject({ movedConcurrently: true, merged: false });
      expect(inspections).toHaveBeenCalledTimes(4);
      expect(diff).toHaveBeenCalledTimes(3);
      inspections.mockRestore();

      nextHead = C_HEAD;
      const ancestorSpy = vi.spyOn(client, "layerfsCommitInBranch");
      const verifyTargetMoved = vi.spyOn(client, "layerfsBranchInspect");
      const preTargetMoved = await inst.verifyBranchForReclaim({
        project: "workspace", branch: branchName, shared: true, mountOnly: false, intoBranch: "work", baselineCommit: C_BASE,
      });
      expect(preTargetMoved.kind).toBe("merged");
      ancestorSpy.mockClear();
      verifyTargetMoved.mockClear();
      const origInspectMoved = verifyTargetMoved.getMockImplementation() ?? original;
      let workMovedCalls = 0;
      verifyTargetMoved.mockImplementation(async args => {
        const res = await origInspectMoved(args);
        if (args.branch === "work") return { ...res, headCommit: "12" + "aa".repeat(32) };
        if (args.branch === branchName && ++workMovedCalls === 2) return { ...res, root: "55".repeat(32) };
        return res;
      });
      await expect(inst.recoverDeadMountHoldersAndRemoveBranch(input)).rejects.toThrow("workspace_conflict");
      expect(ancestorSpy).toHaveBeenCalledTimes(1);
      ancestorSpy.mockRestore();
      verifyTargetMoved.mockRestore();
    });
    expect(removeCalls).toBe(0);

    holderUncertain = true;
    holderStatus = "uncertain";
    holderLiveness = "dead";
    await expect(reclaim()).rejects.toThrow("unexpected holder status");
    const liveIntent = { ...storeIntents[1]!.payload, op_id: opLive, project_id: stackId, owner_runtime: "pid:102@1", owner_boot: "boot:prev", evidence: "place:v1;inc=inc:prev" };
    storeIntents.splice(1, 2, { seq: 2, kind: "gc_register", payload: liveIntent });
    holderUncertain = false;
    holderStatus = "live";
    await expect(reclaim()).rejects.toThrow("original container death not proven");
    ownerStopped = true;
    for (holderLiveness of ["live", "uncertain"]) {
      const refusal = await reclaim().catch(error => extractLayerfsCliFailure(error));
      expect(refusal).toMatchObject({
        detail: "owner death not proven",
        holders: [{ operation: opLive, scopeKind: "branch", scopeId: childBranchId, projectId: stackId, liveness: holderLiveness }],
      });
    }
    await runInDurableObject(parentSbx, async inst => {
      const checkHolder = () => inst.recoverDeadMountHoldersAndRemoveBranch(input);
      holderLiveness = "dead";
      previewScopeKind = "project";
      await expect(checkHolder()).rejects.toThrow("missing or mismatched mount scope");
      previewScopeKind = null;
      previewScopeId = "11" + "ff".repeat(32);
      await expect(checkHolder()).rejects.toThrow("missing or mismatched mount scope");
      previewScopeId = null;
      for (const invalid of [{ scope_kind: undefined }, { scope_kind: "store" }, { scope_id: undefined }, { scope_id: "11" + "ff".repeat(32) }]) {
        storeIntents[1]!.payload = { ...liveIntent, ...invalid };
        await expect(checkHolder()).rejects.toThrow("missing or mismatched mount scope");
      }
      storeIntents[1]!.payload = liveIntent;
      holderKind = "removal";
      await expect(checkHolder()).rejects.toThrow("workspace_conflict");
      holderKind = "mount";
      previewPage = "more";
      await expect(checkHolder()).rejects.toThrow("workspace_conflict");
      previewPage = null;
      previewSize = 5;
      await expect(checkHolder()).rejects.toThrow("oversized");
      previewSize = 1;
      liveIntent.owner_boot = "";
      await expect(checkHolder()).rejects.toThrow("workspace_conflict");
      liveIntent.owner_boot = "boot:prev";
      expect(repairCalls.every(c => c.action === "preview")).toBe(true);
    });

    changedAfterSettle = true;
    await expect(reclaim()).rejects.toThrow("workspace_conflict");
    expect(repairCalls.filter(c => c.action === "settle")).toEqual([{ action: "settle", op: opLive, force: false }]);
    expect(repairCalls.some(c => c.action === "release")).toBe(false);
    changedAfterSettle = false;
    await expect(reclaim()).rejects.toThrow("workspace_conflict");
    expect(await registrations()).toEqual([{ detached: 1 }]);
    holderStatus = "live";
    storeIntents.push({ seq: storeIntents.length + 1, kind: "gc_register", payload: liveIntent });
    const callsBeforeRepair = removeCalls;
    mutateOnRelease = true;
    await expect(reclaim()).rejects.toThrow("workspace_conflict");
    expect(removeCalls).toBe(callsBeforeRepair + 1);
    expect(branchExists).toBe(true);
    mutateOnRelease = false;
    incarnation = 1;
    branchRemoved = false;
    holderStatus = "live";
    storeIntents.push({ seq: storeIntents.length + 1, kind: "gc_register", payload: liveIntent });
    storeReads = 0;
    const result = await reclaim();
    expect(storeReads).toBe(5);
    expect(removeCalls).toBe(callsBeforeRepair + 3);
    expect(result.releasedOps).toEqual([opLive]);
    expect(await registrations()).toEqual([]);
    expect(result.retirement).toMatchObject({ storeKey: expectedStoreKey, incarnation: 1, branchId: childBranchId });
    storeReads = 0;
    const replay = await parentSbx.recoverDeadMountHoldersAndRemoveBranch({ ...input, retirement: result.retirement });
    expect(replay).toMatchObject({ branchRemoved: true, alreadyMissing: true, unmountMs: 0 });
    expect(storeReads).toBe(2);
    expect(removeCalls).toBe(callsBeforeRepair + 3);
    incarnation = 2;
    await expect(reclaim()).rejects.toThrow("workspace_conflict");
    incarnation = 1;
    branchExists = true;
    await expect((async () => await parentSbx.recoverDeadMountHoldersAndRemoveBranch({ ...input, retirement: result.retirement }))()).rejects.toThrow("workspace_conflict");
    ownerStopped = false;

    destroyedUnmounts.length = 0;
    branchExists = true;
    const destroyMount = await parentSbx.forkChildBranch({
      mountKey: "sub:destroy-check",
      project: "workspace",
      branch: "sa-destroy-check",
      forkFrom: "work",
      baselineCommit: C_BASE,
      registerSubMount: true,
    });
    await runInDurableObject(parentSbx, async inst => {
      const internal = inst as unknown as {
        ready: boolean;
        ctx: Record<string, unknown>;
        subMounts: Map<string, { workspace: { markHydrated(): void } }>;
        destroyRuntime(): Promise<boolean>;
        isContainerReady(): boolean;
        workspace: WorkspaceManager;
      };
      const origContainer = internal.ctx.container;
      Object.defineProperty(internal.ctx, "container", {
        configurable: true,
        value: {
          running: true,
          destroy: async () => { containerUp = false; },
          setInactivityTimeout: async () => {},
        },
      });
      internal.ready = true;
      const sub = internal.subMounts.get("sub:destroy-check");
      sub?.workspace.markHydrated();
      try {
        unmountShouldFail = true;
        internal.ready = false;
        const ready = vi.spyOn(internal, "isContainerReady").mockReturnValue(false);
        const reset = vi.spyOn(internal.workspace, "resetRuntime");
        await inst.branchHead({ project: "workspace", branch: "sa-destroy-check", mountKey: "sub:destroy-check" });
        expect(reset).not.toHaveBeenCalled();
        ready.mockRestore();
        await expect(internal.destroyRuntime()).rejects.toThrow();
        expect(containerUp).toBe(true);
        unmountShouldFail = false;
        destroyedUnmounts.length = 0;
        await internal.destroyRuntime();
      } finally {
        Object.defineProperty(internal.ctx, "container", { configurable: true, value: origContainer });
      }
    });
    expect(destroyedUnmounts).toEqual([destroyMount.mountName, "ws"]);

    containerUp = true;
    branchRemoved = true;
    await parentSbx.forkChildBranch({
      mountKey: "sub:guard", branch: "sa-guard", baselineCommit: C_BASE, registerSubMount: true,
    });
    const raceInput = {
      ...input, mountKey: "sub:guard", branch: "sa-guard", expectedBranchId: deriveLayerfsBranchId(stackId, "sa-guard"),
      verifyPreRemove: { mode: "force" as const }, discard: true,
    };
    const race = async () => await parentSbx.recoverDeadMountHoldersAndRemoveBranch(raceInput);
    const initialCalls = removeCalls;
    mutateOnUnmount = true;
    await expect(race()).rejects.toThrow("workspace_conflict");
    expect(removeCalls).toBe(initialCalls);
    mutateOnUnmount = false;
    incarnation = 1;
    mutateOnRemove = true;
    await expect(race()).rejects.toThrow("workspace_conflict");
    expect(removeCalls).toBe(initialCalls + 1);
    mutateOnRemove = false;
    incarnation = 1;
    branchExists = true;
    reappear = true;
    await expect(race()).rejects.toThrow("branch_reappeared");
    reappear = false;
    await race();
    branchExists = true;
    await parentSbx.forkChildBranch({
      mountKey: "sub:race",
      project: "workspace",
      branch: "sa-race",
      forkFrom: "work",
      baselineCommit: C_BASE,
      registerSubMount: true,
    });
    await Promise.all([
      parentSbx.branchHead({ project: "workspace", branch: "sa-race", mountKey: "sub:race" }),
      parentSbx.recoverDeadMountHoldersAndRemoveBranch({ ...input, mountKey: "sub:race", branch: "sa-race",
        expectedBranchId: deriveLayerfsBranchId(stackId, "sa-race"), verifyPreRemove: { mode: "force" }, discard: true }),
    ]);

    expect(await parentSbx.refreshBranchMount({ project: "workspace", branch: "sa-unmounted" })).toMatchObject({
      status: "skipped_not_mounted",
      branch: "sa-unmounted",
      remountedCount: 0,
    });

    ownerStopped = true;
    await parentSbx.purge();
  });

  async function checkWorkspaceQueueTiming() {
    for (const mode of ["scratch", "layerfs"] as const) {
      resetDiagRateLimiterForTest();
      const sharedSbx = env.SANDBOX.getByName(`shared-${mode}`);
      let sharedExecStarted = false;
      let releaseSharedExec: (() => void) | undefined;
      let sharedExecReleased = false;
      let sharedReady = false;
      let sharedInFlight = 0;
      let sharedPeakInFlight = 0;
      let sharedReadsStarted = 0;
      let sharedCommits = 0;
      let sharedResets = 0;
      const sharedFiles = new Map<string, string>();
      const markerRoot = mode === "layerfs" ? "/workspace" : "/scratch";
      sharedFiles.set(`${markerRoot}/marker.txt`, `${mode}-marker-ok`);
      await sharedSbx.writeObject("shared/marker.txt", `${mode}-r2-marker-ok`);

      await runInDurableObject(sharedSbx, async inst => {
        const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
        Object.assign(wsDeps, {
          storageMode: () => mode,
          queueWarnMs: 15,
          ...(mode === "layerfs" ? {
            layerfsConfig: async () => ({
              storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
              storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work",
            }),
          } : {}),
          runtimeReady: () => sharedReady,
          resetRuntime: async () => { sharedResets += 1; const prev = sharedReady; sharedReady = false; return prev; },
          runtime: {
            ...sandboxRuntimeFixture().client,
            ...(mode === "layerfs" ? {
              layerfsMount: async () => { sharedReady = true; return { mounted: true as const, path: "/workspace" }; },
              layerfsCommit: async () => { sharedCommits += 1; return { committed: true, commit: `c-${sharedCommits}` }; },
              layerfsUnmount: async () => ({ unmounted: true }),
            } : {
              scratchFingerprint: async () => ({ empty: false, signature: `sig-${sharedFiles.size}`, totalBytes: 64, fileCount: sharedFiles.size }),
              backupScratch: async () => ({ id: "b-shared", dir: "/scratch", size: 64 } as never),
              restoreScratch: async () => { sharedReady = true; },
            }),
            exec: async (cmd: string) => {
              sharedInFlight += 1;
              sharedPeakInFlight = Math.max(sharedPeakInFlight, sharedInFlight);
              try {
                if (cmd.includes("long-build")) {
                  sharedExecStarted = true;
                  await new Promise<void>(resolve => {
                    releaseSharedExec = resolve;
                  });
                }
                return { stdout: `ran:${cmd}`, stderr: "", code: 0, timedOut: false, truncated: false, ...(mode === "scratch" ? { scratch: { empty: false, signature: "sig-build", totalBytes: 64, fileCount: 1 } } : {}) };
              } finally {
                sharedInFlight -= 1;
              }
            },
            readFile: async (p: string) => {
              sharedReadsStarted += 1;
              sharedInFlight += 1;
              sharedPeakInFlight = Math.max(sharedPeakInFlight, sharedInFlight);
              try {
                const text = sharedFiles.get(p);
                if (text === undefined) throw new Error("not_found");
                return { text, startLine: 1, endLine: 1, totalLines: 1 };
              } finally {
                sharedInFlight -= 1;
              }
            },
            writeFile: async (p: string, data: string | Uint8Array) => {
              sharedFiles.set(p, typeof data === "string" ? data : new TextDecoder().decode(data));
              return { bytes: 8 };
            },
          },
        });
      });

      // Warm up container first
      await sharedSbx.exec("warmup", { timeoutMs: 5000, operationId: `warm-${mode}` });
      expect(sharedResets).toBe(1);

      // Prepare 7 isolated workspaces of the exact same backend mode
      const isoStubs = Array.from({ length: 7 }, (_, i) => env.SANDBOX.getByName(`iso-${mode}-${i}`));
      let isoActive = 0;
      let isoPeakActive = 0;
      const isoEnteredFlags = Array<boolean>(7).fill(false);
      const isoResolvers = Array<(() => void) | undefined>(7).fill(undefined);
      let isoReadsReleased = false;
      const releaseIsoReads = () => isoStubs.map((iso, idx) => runInDurableObject(iso, () => {
        isoResolvers[idx]?.();
      }));
      await Promise.all(isoStubs.map((iso, idx) =>
        runInDurableObject(iso, inst => {
          let isoReady = true;
          const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
          Object.assign(wsDeps, {
            storageMode: () => mode,
            ...(mode === "layerfs" ? {
              layerfsConfig: async () => ({
                storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: "1".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
                storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work",
              }),
            } : {}),
            runtimeReady: () => isoReady,
            resetRuntime: async () => { const prev = isoReady; isoReady = false; return prev; },
            runtime: {
              ...sandboxRuntimeFixture().client,
              ...(mode === "layerfs" ? {
                layerfsMount: async () => { isoReady = true; return { mounted: true as const, path: "/workspace" }; },
                layerfsCommit: async () => ({ committed: true, commit: `iso-c-${idx}` }),
                layerfsUnmount: async () => ({ unmounted: true }),
              } : {}),
              readFile: async () => {
                isoActive += 1;
                isoPeakActive = Math.max(isoPeakActive, isoActive);
                isoEnteredFlags[idx] = true;
                await new Promise<void>(resolve => {
                  isoResolvers[idx] = resolve;
                });
                isoActive -= 1;
                return { text: `${mode}-iso-marker-${idx}`, startLine: 1, endLine: 1, totalLines: 1 };
              },
              exec: async (cmd: string) => ({ stdout: `iso:${cmd}`, stderr: "", code: 0, timedOut: false, truncated: false }),
            },
          });
        }),
      ));

      try {
        // 1) Pin long exec inside execute() BEFORE dispatching reads
        const longExecPromise = sharedSbx.runWithTiming({
          operationId: `long-${mode}`,
          operation: { kind: "exec", command: "long-build-secret-token", timeoutMs: 10_000 },
        });
        await vi.waitFor(() => {
          expect(sharedExecStarted).toBe(true);
        }, { timeout: 3_000, interval: 10 });

        // 2) Dispatch 7 shared container reads, 7 r2:// reads on same shared DO, and 7 isolated reads
        const sharedReadPromises = Array.from({ length: 7 }, (_, i) =>
          sharedSbx.runWithTiming({ operationId: `sread-${mode}-${i}`, operation: { kind: "read", path: "marker.txt" } }),
        );
        const r2ReadPromises = Array.from({ length: 7 }, () =>
          sharedSbx.readObject("r2://shared/marker.txt").then(b => new TextDecoder().decode(b)),
        );
        const isoReadPromises = isoStubs.map((iso, i) =>
          iso.runWithTiming({ operationId: `iread-${mode}-${i}`, operation: { kind: "read", path: "marker.txt" } }),
        );

        // Wait until all 7 isolated reads are concurrently inside their containers AND r2:// reads complete BEFORE long exec finishes
        await vi.waitFor(() => {
          expect(isoEnteredFlags.every(Boolean)).toBe(true);
        }, { timeout: 3_000, interval: 10 });
        expect(isoPeakActive).toBe(7);
        expect(await Promise.all(r2ReadPromises)).toEqual(Array(7).fill(`${mode}-r2-marker-ok`));
        expect(sharedReadsStarted).toBe(0);
        expect(sharedPeakInFlight).toBe(1);

        await Promise.all(releaseIsoReads());
        isoReadsReleased = true;
        const isoResults = await Promise.all(isoReadPromises);
        for (const [idx, r] of isoResults.entries()) {
          expect(r.outcome).toEqual({ status: "committed", result: { text: `${mode}-iso-marker-${idx}`, startLine: 1, endLine: 1, totalLines: 1 } });
          expect(r.timing.queueMs).toBe(0);
          expect(r.timing.queuedAhead).toBe(0);
        }

        // Hold long exec >= 25ms so shared reads measure real queueMs > queueWarnMs (15ms)
        await new Promise(resolve => setTimeout(resolve, 25));
        sharedExecReleased = true;
        await runInDurableObject(sharedSbx, () => {
          releaseSharedExec?.();
        });

        const [longOut, ...sharedReadOuts] = await Promise.all([longExecPromise, ...sharedReadPromises]);
        expect(longOut.outcome.status).toBe("committed");
        expect(longOut.timing.queueMs).toBe(0);
        expect(longOut.timing.queuedAhead).toBe(0);
        expect(longOut.timing.commitMs).toBeGreaterThanOrEqual(0);
        expect(sharedPeakInFlight).toBe(1);
        for (const [idx, r] of sharedReadOuts.entries()) {
          expect(r.outcome).toEqual({ status: "committed", result: { text: `${mode}-marker-ok`, startLine: 1, endLine: 1, totalLines: 1 } });
          expect(r.timing.queuedAhead).toBe(idx + 1);
          expect(r.timing.queueMs).toBeGreaterThanOrEqual(15);
          expect(r.timing.commitMs).toBe(0);
        }
      } finally {
        if (!isoReadsReleased) await Promise.allSettled(releaseIsoReads());
        if (!sharedExecReleased) {
          await runInDurableObject(sharedSbx, () => {
            releaseSharedExec?.();
          }).catch(() => {});
        }
      }

      const summary = await sharedSbx.timingSummary();
      expect(summary.contendedOps).toBe(7);
      expect(summary.maxQueueMs).toBeGreaterThanOrEqual(15);
      expect(summary.byOp.read?.contendedCount).toBe(7);
      expect(summary.byOp.exec?.count).toBe(2);

      const tel = await sharedSbx.telemetry();
      expect(tel.contendedOps).toBe(7);
      expect(tel.maxQueueMs).toBeGreaterThanOrEqual(15);
      expect(tel.timing.contendedOps).toBe(7);

      const adminWs = await createWorkspaceAdminApi({ sandbox: () => sharedSbx }).summary();
      expect(adminWs.timing?.contendedOps).toBe(7);

      await vi.waitFor(async () => {
        const { logs } = await env.REQUESTS.getByName("main").queryLogs({ subsystem: "sandbox", event: "workspace_queue_wait", limit: 20 });
        expect(logs.length).toBeGreaterThan(0);
        expect(logs[0]?.detail).toMatchObject({ mode, op: "read" });
        expect(JSON.stringify(logs[0])).not.toContain("long-build-secret-token");
        expect(JSON.stringify(logs[0])).not.toContain("marker.txt");
      }, { timeout: 5_000, interval: 25 });
    }
  }

  async function checkWorkspaceRollbackIsolation() {
    for (const mode of ["scratch", "layerfs"] as const) {
      const wsA = env.SANDBOX.getByName(`iso-fault-a-${mode}`);
      const wsB = env.SANDBOX.getByName(`iso-fault-b-${mode}`);
      let readyA = false, resetsA = 0, failPersistA = false, nextTimeoutA = false;
      let readyB = false, resetsB = 0;
      let committedA = new Map<string, string>(), workingA = new Map<string, string>();
      const committedB = new Map<string, string>(), workingB = new Map<string, string>();
      const root = mode === "layerfs" ? "/workspace" : "/scratch";

      const wireFaultSandbox = (stub: DurableObjectStub<SandboxDO>, kind: "A" | "B") => runInDurableObject(stub, inst => {
        const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
        Object.assign(wsDeps, {
          storageMode: () => mode,
          ...(mode === "layerfs" ? {
            layerfsConfig: async () => ({
              storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: (kind === "A" ? "a" : "b").repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
              storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work",
            }),
          } : {}),
          runtimeReady: () => kind === "A" ? readyA : readyB,
          resetRuntime: async () => {
            if (kind === "A") {
              resetsA += 1; const prev = readyA; readyA = false;
              workingA = new Map(committedA);
              return prev;
            }
            resetsB += 1; const prev = readyB; readyB = false;
            return prev;
          },
          runtime: {
            ...sandboxRuntimeFixture().client,
            ...(mode === "layerfs" ? {
              layerfsMount: async () => {
                if (kind === "A") { readyA = true; workingA = new Map(committedA); }
                else { readyB = true; workingB.clear(); for (const [k, v] of committedB) workingB.set(k, v); }
                return { mounted: true as const, path: "/workspace" };
              },
              layerfsCommit: async () => {
                if (kind === "A" && failPersistA) throw new Error("commit_boom");
                if (kind === "A") committedA = new Map(workingA);
                else { committedB.clear(); for (const [k, v] of workingB) committedB.set(k, v); }
                return { committed: true, commit: "c-ok" };
              },
              layerfsUnmount: async () => ({ unmounted: true }),
            } : {
              scratchFingerprint: async () => ({ empty: false, signature: `sig-${kind}-${(kind === "A" ? workingA : workingB).size}-${[...(kind === "A" ? workingA : workingB).values()].join(",")}`, totalBytes: 64, fileCount: 1 }),
              backupScratch: async () => {
                if (kind === "A" && failPersistA) throw new Error("backup_boom");
                if (kind === "A") committedA = new Map(workingA);
                else { committedB.clear(); for (const [k, v] of workingB) committedB.set(k, v); }
                return { id: `bak-${kind}`, dir: "/scratch", size: 64 } as never;
              },
              restoreScratch: async () => {
                if (kind === "A") { readyA = true; workingA = new Map(committedA); }
                else { readyB = true; workingB.clear(); for (const [k, v] of committedB) workingB.set(k, v); }
              },
            }),
            writeFile: async (p: string, data: string | Uint8Array) => {
              const text = typeof data === "string" ? data : new TextDecoder().decode(data);
              if (kind === "A") { readyA = true; workingA.set(p, text); } else { readyB = true; workingB.set(p, text); }
              return { bytes: text.length };
            },
            readFile: async (p: string) => {
              const map = kind === "A" ? workingA : workingB;
              const text = map.get(p);
              if (text === undefined) throw new Error("not_found");
              return { text, startLine: 1, endLine: 1, totalLines: 1 };
            },
            exec: async () => {
              if (kind === "A") {
                readyA = true;
                workingA.set(`${root}/confirmed.txt`, "dirty-uncommitted");
                if (nextTimeoutA) return { stdout: "", stderr: "", code: null, timedOut: true, truncated: false };
                return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false, ...(mode === "scratch" ? { scratch: { empty: false, signature: "dirty", totalBytes: 32, fileCount: 1 } } : {}) };
              }
              readyB = true;
              return { stdout: "b-ok", stderr: "", code: 0, timedOut: false, truncated: false };
            },
          },
        });
      });

      await Promise.all([wireFaultSandbox(wsA, "A"), wireFaultSandbox(wsB, "B")]);
      await wsA.writeFile("confirmed.txt", `persisted-a-${mode}`, `w-a-${mode}`);
      await wsB.writeFile("confirmed.txt", `persisted-b-${mode}`, `w-b-${mode}`);

      // Reboot / DO eviction preserves confirmed writes
      await Promise.all([evictDurableObject(wsA), evictDurableObject(wsB)]);
      await Promise.all([wireFaultSandbox(wsA, "A"), wireFaultSandbox(wsB, "B")]);
      expect(await wsA.readFile("confirmed.txt")).toMatchObject({ text: `persisted-a-${mode}` });
      expect(await wsB.readFile("confirmed.txt")).toMatchObject({ text: `persisted-b-${mode}` });
      const resetsBBeforeFault = resetsB;
      expect(readyB).toBe(true);

      // Timeout on A discards uncommitted mutation & resets A without touching B
      nextTimeoutA = true;
      const timedOutA = await wsA.exec("mutate-and-timeout", { timeoutMs: 1000, operationId: `to-${mode}` });
      expect(timedOutA.timedOut).toBe(true);
      expect(readyA).toBe(false);
      expect(readyB).toBe(true);
      expect(resetsB).toBe(resetsBBeforeFault);
      expect(await wsA.readFile("confirmed.txt")).toMatchObject({ text: `persisted-a-${mode}` });

      // Persistence rollback on A fails closed & resets A without touching B
      nextTimeoutA = false;
      failPersistA = true;
      const persistFailA = await wsA.run({ operationId: `pf-${mode}`, operation: { kind: "write", path: "confirmed.txt", text: "uncommitted-overwrite" } });
      expect(persistFailA).toEqual({ status: "failed", error: "persistence_failed" });
      expect(readyA).toBe(false);
      expect(readyB).toBe(true);
      expect(resetsB).toBe(resetsBBeforeFault);
      expect(await wsA.readFile("confirmed.txt")).toMatchObject({ text: `persisted-a-${mode}` });
      expect(await wsB.readFile("confirmed.txt")).toMatchObject({ text: `persisted-b-${mode}` });
    }
  }

  it("quantifies queue/setup/execute/commit timings, serializes shared container reads while keeping r2:// and isolated sandboxes parallel, and isolates timeout/rollback across scratch and layerfs", async () => {
    await checkWorkspaceQueueTiming();
    await checkWorkspaceRollbackIsolation();
  });

  it("supports direct write/edit on durable r2:// without waking container, rejects r2://.tmp/, and copies files with file_copy across directions and sandboxes", async () => {
    const sbx = env.SANDBOX.getByName("owner");
    const host = sandboxRuntimeFixture();
    await runInDurableObject(sbx, inst => {
      Object.assign((inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, {
        runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready,
      });
    });
    const childRes = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create("owner", "copy-src", {});
    const childSbx = env.SANDBOX.getByName(childRes.name);
    await childSbx.writeObject("r2://home/from-child.bin", Uint8Array.from([0, 1, 2, 255]));
    const tmpRef = temporaryFileRef("out/artifact.txt");
    await sbx.writeObject(tmpRef, "temp-payload");
    await sbx.writeObject("r2://home/binary.bin", Uint8Array.from([1, 0, 2]));
    const runSpy = vi.spyOn(SandboxDO.prototype, "run");

    const seen = scriptedModel([
      {
        name: "codemode",
        args: {
          code: [
            'const w = await tools.write({ path: "r2://home/doc.txt", content: "hello world\\nsecond line" });',
            'const e = await tools.edit({ path: "r2://home/doc.txt", edits: [{ oldText: "world", newText: "joule" }] });',
            'const r = await tools.read({ path: "r2://home/doc.txt" });',
            `let wTmpErr = "", eTmpErr = "", eBinErr = "", eMissErr = "";`,
            `try { await tools.write({ path: ${JSON.stringify(tmpRef)}, content: "no" }); } catch (err) { wTmpErr = String(err); }`,
            `try { await tools.edit({ path: ${JSON.stringify(tmpRef)}, edits: [{ oldText: "temp", newText: "x" }] }); } catch (err) { eTmpErr = String(err); }`,
            'try { await tools.edit({ path: "r2://home/binary.bin", edits: [{ oldText: "a", newText: "b" }] }); } catch (err) { eBinErr = String(err); }',
            'try { await tools.edit({ path: "r2://home/doc.txt", edits: [{ oldText: "missing", newText: "x" }] }); } catch (err) { eMissErr = String(err); }',
            'text(JSON.stringify({ w, e, text: r.text, wTmpErr, eTmpErr, eBinErr, eMissErr }));',
          ].join("\n"),
        },
      },
      { name: "", args: {} },
      {
        name: "codemode",
        args: {
          code: [
            `const c1 = await tools.file_copy({ from: ${JSON.stringify(tmpRef)}, to: "r2://home/promoted.txt" });`,
            'const c2 = await tools.file_copy({ from: "r2://home/promoted.txt", to: "/scratch/copied.txt" });',
            'const c3 = await tools.file_copy({ from: "/scratch/copied.txt", to: "r2://home/roundtrip.txt" });',
            `const c4 = await tools.file_copy({ fromSandboxId: ${JSON.stringify(childRes.id)}, from: "r2://home/from-child.bin", to: "r2://home/from-child.bin" });`,
            'let toTmpErr = "";',
            `try { await tools.file_copy({ from: "/scratch/copied.txt", to: ${JSON.stringify(tmpRef)} }); } catch (err) { toTmpErr = String(err); }`,
            'text(JSON.stringify({ c1, c2, c3, c4, toTmpErr }));',
          ].join("\n"),
        },
      },
      { name: "", args: {} },
    ]);

    const owner = env.THREAD.getByName("owner");
    await owner.submit(input(61, "测试 r2 write/edit", 10000001));
    const r1Raw = seen.outputs[0]!;
    const r1 = JSON.parse(r1Raw.slice(r1Raw.indexOf("{"))) as { text: string; wTmpErr: string; eTmpErr: string; eBinErr: string; eMissErr: string };
    expect(r1.text).toContain("hello joule");
    expect(r1.wTmpErr).toContain("invalid_request");
    expect(r1.eTmpErr).toContain("invalid_request");
    expect(r1.eBinErr).toContain("binary_file");
    expect(r1.eMissErr).toContain("edit_not_found");
    expect(runSpy).not.toHaveBeenCalled();

    await owner.submit(input(62, "测试 file_copy", 10000001));
    const r2Raw = seen.outputs[1]!;
    const r2 = JSON.parse(r2Raw.slice(r2Raw.indexOf("{"))) as { c1: { bytes: number }; c2: { bytes: number }; c3: { bytes: number }; c4: { bytes: number }; toTmpErr: string };
    expect(r2.c1.bytes).toBe(12);
    expect(r2.c2.bytes).toBe(12);
    expect(r2.c3.bytes).toBe(12);
    expect(r2.c4.bytes).toBe(4);
    expect(r2.toTmpErr).toContain("invalid_request");
    expect(new TextDecoder().decode(await sbx.readObject("r2://home/roundtrip.txt"))).toBe("temp-payload");
    expect(Array.from(await sbx.readObject("r2://home/from-child.bin"))).toEqual([0, 1, 2, 255]);
  });
});
