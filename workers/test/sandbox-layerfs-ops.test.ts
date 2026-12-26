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


describe("sandbox LayerFS inline commit, cancellation, sub-mounts, and spec selection", () => {
  it("merges LayerFS exec + commit into a single container.exec call, deduplicates edit resolve, and preserves invariants across restarts, conflicts, and replays", async () => {
    resetDiagRateLimiterForTest();
    const encoder = new TextEncoder();

    // 1. nativeSandboxClient: single-call exec+commit, ipcMs without double-counting commitHelperMs, single-resolve editFile, and legacy fallback
    const containerActions: Array<{ action: string; user: string | undefined; commitMessage?: string }> = [];
    const fileMap = new Map<string, string>([["/workspace/notes.txt", "alpha"]]);
    let legacyNoInlineCommit = false;
    let inlineCommitMode: "committed" | "unchanged" | "conflict" | "timeout" = "unchanged";
    const mockNativeContainer: NativeContainer = {
      async exec(cmd, opts) {
        const action = String(cmd.at(-1) ?? "");
        const inp = await new Response(opts?.stdin as ReadableStream).json() as { path?: string; timing?: boolean; commitMessage?: string };
        containerActions.push({ action, user: opts?.user, ...(inp.commitMessage ? { commitMessage: inp.commitMessage } : {}) });
        let payload: unknown;
        if (action === "exec") {
          payload = {
            stdout: "ok\n",
            stderr: "",
            code: 0,
            timedOut: false,
            truncated: false,
            ...(inp.timing ? { timing: { helperMs: 4, startupMs: 1.5, commandMs: 2 } } : {}),
            ...(!legacyNoInlineCommit && inp.commitMessage
              ? inlineCommitMode === "conflict"
                ? { layerfsCommit: { status: "failed", committed: false, commit: null, error: "persistence_failed", ...(inp.timing ? { timing: { helperMs: 5, cliMs: 4 } } : {}) } }
                : inlineCommitMode === "timeout"
                  ? { layerfsCommit: { status: "unknown", committed: false, commit: null, error: "sandbox_unavailable", ...(inp.timing ? { timing: { helperMs: 6, cliMs: 5.5 } } : {}) } }
                  : {
                      layerfsCommit: {
                        status: inlineCommitMode,
                        committed: inlineCommitMode === "committed",
                        commit: inlineCommitMode === "committed" ? "c-inline-1" : "base-0",
                        ...(inp.timing ? { timing: { helperMs: 6, cliMs: 5, daemonMs: 3 } } : {}),
                      },
                    }
              : {}),
          };
        } else if (action === "resolve") {
          const resolved = inp.path ?? "/workspace/notes.txt";
          payload = inp.timing ? { path: resolved, timing: { helperMs: 1, startupMs: 1 } } : resolved;
        } else if (action === "layerfsCommit") {
          payload = { status: "unchanged", committed: false, commit: "base-legacy" };
        } else if (action === "layerfsMount") {
          payload = { mounted: true, path: "/workspace" };
        } else {
          payload = { unmounted: true };
        }
        return {
          stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
          async output() { return { stdout: await new Blob([JSON.stringify(payload)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; },
        };
      },
    };
    const mockNativeFiles: NativeFiles = {
      readFile: vi.fn(async p => new Response(encoder.encode(fileMap.get(p) ?? ""))),
      writeFile: vi.fn(async (p, v) => { fileMap.set(p, typeof v === "string" ? v : new TextDecoder().decode(v)); }),
      stat: vi.fn(async () => ({ type: "file" as const, size: 5n, mode: 420, uid: 1000, gid: 1000, accessedAt: new Date(), modifiedAt: new Date(), changedAt: new Date() })),
      mkdir: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    };
    const nativeClient = nativeSandboxClient({
      container: async () => mockNativeContainer,
      files: () => mockNativeFiles,
      workspaceRoot: () => "/workspace",
    });

    const reportedTimings: unknown[] = [];
    const reportedCommits: unknown[] = [];
    const inlineExecOut = await nativeClient.exec("printf hi", {
      timeoutMs: 5000,
      timing: true,
      onTiming: t => reportedTimings.push(t),
      layerfsCommitMessage: "op:inline-ro",
      onLayerfsCommit: c => reportedCommits.push(c),
    });
    expect("layerfsCommit" in inlineExecOut).toBe(false);
    expect(containerActions).toEqual([{ action: "exec", user: "1000:1000", commitMessage: "op:inline-ro" }]);
    expect(reportedTimings[0]).toMatchObject({ helperMs: 4, startupMs: 1.5, commandMs: 2 });
    expect(reportedCommits[0]).toEqual({
      kind: "ok",
      status: "unchanged",
      committed: false,
      commit: "base-0",
      timing: { helperMs: 6, cliMs: 5, daemonMs: 3 },
    });

    for (const [mode, expected] of [
      ["committed", { kind: "ok", status: "committed", committed: true, commit: "c-inline-1", timing: { helperMs: 6, cliMs: 5, daemonMs: 3 } }],
      ["conflict", { kind: "error", status: "failed", error: "persistence_failed", timing: { helperMs: 5, cliMs: 4 } }],
      ["timeout", { kind: "error", status: "unknown", error: "sandbox_unavailable", timing: { helperMs: 6, cliMs: 5.5 } }],
    ] as const) {
      reportedCommits.length = 0;
      inlineCommitMode = mode;
      await nativeClient.exec(`printf ${mode}`, {
        timeoutMs: 5000,
        timing: true,
        layerfsCommitMessage: `op:inline-${mode}`,
        onLayerfsCommit: c => reportedCommits.push(c),
      });
      expect(reportedCommits[0]).toEqual(expected);
    }
    inlineCommitMode = "unchanged";

    // editFile resolves only once instead of twice
    containerActions.length = 0;
    expect(await nativeClient.editFile("notes.txt", [{ oldText: "alpha", newText: "beta" }], { timing: true })).toEqual({ replaced: 1 });
    expect(containerActions).toEqual([{ action: "resolve", user: "1000:1000" }]);
    expect(fileMap.get("/workspace/notes.txt")).toBe("beta");

    // Legacy container without layerfsCommit omits onLayerfsCommit cleanly
    containerActions.length = 0;
    reportedCommits.length = 0;
    legacyNoInlineCommit = true;
    await nativeClient.exec("printf legacy", {
      timeoutMs: 5000,
      layerfsCommitMessage: "op:legacy-fallback",
      onLayerfsCommit: c => reportedCommits.push(c),
    });
    expect(reportedCommits).toHaveLength(0);
    legacyNoInlineCommit = false;

    // 2. End-to-end SandboxDO + WorkspaceManager + nativeSandboxClient with stateful backing store
    const sbx = fixtureSandbox();
    const backing = new Map<string, string>();
    let overlay = new Map<string, string>();
    let branchHead: string | null = null;
    const commitHistory: Array<{ commit: string; files: Record<string, string> }> = [];
    const execTrace: Array<{ action: string; command?: string }> = [];
    let containerReady = false;
    let transportFailNextExec = false;
    let nextExecInlineCommitMode: "normal" | "conflict" | "timeout" = "normal";

    const e2eContainer: NativeContainer = {
      async exec(cmd, opts) {
        const action = String(cmd.at(-1) ?? "");
        const inp = await new Response(opts?.stdin as ReadableStream).json() as { command?: string; path?: string; timeoutMs?: number; timing?: boolean; commitMessage?: string };
        execTrace.push({ action, ...(inp.command ? { command: inp.command } : {}) });
        if (action === "layerfsMount") {
          containerReady = true;
          overlay = new Map(backing);
          return {
            stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
            async output() { return { stdout: await new Blob([JSON.stringify({ mounted: true, path: "/workspace", ...(inp.timing ? { timing: { ms: 15, startupMs: 1, steps: [] } } : {}) })]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; },
          };
        }
        if (action === "layerfsUnmount") {
          return {
            stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
            async output() { return { stdout: await new Blob([JSON.stringify({ unmounted: true })]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; },
          };
        }
        if (action === "resolve") {
          const resolved = inp.path ?? "/workspace";
          const payload = inp.timing ? { path: resolved, timing: { helperMs: 1, startupMs: 1 } } : resolved;
          return {
            stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
            async output() { return { stdout: await new Blob([JSON.stringify(payload)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; },
          };
        }
        if (action === "exec") {
          if (transportFailNextExec) {
            transportFailNextExec = false;
            throw new Error("sandbox_unavailable");
          }
          const c = inp.command ?? "";
          let timedOut = false;
          let code: number | null = 0;
          let stdout = "";
          if (c.startsWith("write:")) {
            const [, name, body] = c.split(":");
            overlay.set(`/workspace/${name}`, body ?? "");
            stdout = "wrote\n";
          } else if (c.startsWith("nonzero:")) {
            const [, name, body] = c.split(":");
            overlay.set(`/workspace/${name}`, body ?? "");
            code = 7;
            stdout = "failed-after-write\n";
          } else if (c.startsWith("timeout:")) {
            const [, name, body] = c.split(":");
            overlay.set(`/workspace/${name}`, body ?? "");
            timedOut = true;
            code = null;
          } else {
            stdout = "ro\n";
          }
          let layerfsCommit: unknown;
          if (!timedOut && code !== null && inp.commitMessage) {
            if (nextExecInlineCommitMode === "conflict") {
              layerfsCommit = { status: "failed", committed: false, commit: null, error: "persistence_failed", ...(inp.timing ? { timing: { helperMs: 4, cliMs: 3 } } : {}) };
            } else if (nextExecInlineCommitMode === "timeout") {
              layerfsCommit = { status: "unknown", committed: false, commit: null, error: "sandbox_unavailable", ...(inp.timing ? { timing: { helperMs: 5, cliMs: 4 } } : {}) };
            } else {
              const changed = overlay.size !== backing.size || [...overlay.entries()].some(([k, v]) => backing.get(k) !== v);
              if (changed) {
                const nextCommit = `c-${commitHistory.length + 1}`;
                branchHead = nextCommit;
                for (const [k, v] of overlay.entries()) backing.set(k, v);
                commitHistory.push({ commit: nextCommit, files: Object.fromEntries(backing.entries()) });
                layerfsCommit = { status: "committed", committed: true, commit: nextCommit, ...(inp.timing ? { timing: { helperMs: 6, cliMs: 5, daemonMs: 2 } } : {}) };
              } else {
                layerfsCommit = { status: "unchanged", committed: false, commit: branchHead ?? "base-layer", ...(inp.timing ? { timing: { helperMs: 3, cliMs: 2, daemonMs: 1 } } : {}) };
              }
            }
          }
          const payload = {
            stdout,
            stderr: "",
            code,
            timedOut,
            truncated: false,
            ...(inp.timing ? { timing: { helperMs: 4, startupMs: 1.5, commandMs: 2 } } : {}),
            ...(layerfsCommit ? { layerfsCommit } : {}),
          };
          return {
            stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
            async output() { return { stdout: await new Blob([JSON.stringify(payload)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; },
          };
        }
        throw new Error(`unexpected action ${action}`);
      },
    };
    const e2eMissing = (op: string, p: string) => Object.assign(new Error("missing"), { name: "SandboxFileError", code: "ENOENT", operation: op, path: p, detail: "missing" });
    const e2eFiles: NativeFiles = {
      readFile: vi.fn(async p => {
        const text = overlay.get(p);
        if (text === undefined) throw e2eMissing("readFile", p);
        return new Response(encoder.encode(text));
      }),
      writeFile: vi.fn(async (p, v) => { overlay.set(p, typeof v === "string" ? v : new TextDecoder().decode(v)); }),
      stat: vi.fn(async p => {
        const text = overlay.get(p);
        if (text === undefined) throw e2eMissing("stat", p);
        return { type: "file" as const, size: BigInt(encoder.encode(text).byteLength), mode: 420, uid: 1000, gid: 1000, accessedAt: new Date(), modifiedAt: new Date(), changedAt: new Date() };
      }),
      mkdir: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    };
    const e2eClient = nativeSandboxClient({
      container: async () => e2eContainer,
      files: () => e2eFiles,
      workspaceRoot: () => "/workspace",
    });

    await runInDurableObject(sbx, async inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: { async fetch() { return Response.json({ ok: true }); } },
        LAYERFS_STORE_TOKEN: "tok",
        LAYERFS_SIGNING_KEY: "signing-key",
        PUBLIC_ORIGIN: "https://joule.test",
      });
      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      Object.assign(wsDeps, {
        runtime: e2eClient,
        runtimeReady: () => containerReady,
        resetRuntime: async () => { const prev = containerReady; containerReady = false; overlay = new Map(); return prev; },
      });
    });
    expect(await sbx.setStorageMode("layerfs")).toEqual({ storage: "layerfs", reset: false });

    // Cold read-only exec -> 1 mount + 1 merged exec (0 separate layerfsCommit), unchanged, 0 commits
    const roRes = await sbx.run({ operationId: "e2e-ro-1", operation: { kind: "exec", command: "ro:printf" } });
    expect(roRes).toEqual({ status: "committed", result: { stdout: "ro\n", stderr: "", code: 0, timedOut: false, truncated: false } });
    expect(commitHistory).toHaveLength(0);
    expect(execTrace.map(e => e.action)).toEqual(["layerfsMount", "exec"]);

    // Warm write (code 0) + warm write with non-zero exit (code 7) -> both persist in 1 exec call each
    const wrRes = await sbx.run({ operationId: "e2e-wr-1", operation: { kind: "exec", command: "write:a.txt:ok-v1" } });
    expect(wrRes.status).toBe("committed");
    const nzRes = await sbx.run({ operationId: "e2e-nz-1", operation: { kind: "exec", command: "nonzero:b.txt:nonzero-v1" } });
    expect(nzRes).toEqual({ status: "committed", result: { stdout: "failed-after-write\n", stderr: "", code: 7, timedOut: false, truncated: false } });
    expect(commitHistory).toHaveLength(2);
    expect(execTrace.filter(e => e.action === "layerfsCommit")).toHaveLength(0);

    // Timeout skips commit and resets container; restart/remount reads back committed exit-0 and exit-7 writes while discarding timed-out write
    const toRes = await sbx.run({ operationId: "e2e-to-1", operation: { kind: "exec", command: "timeout:dropped.txt:bad" } });
    expect(toRes).toEqual({ status: "committed", result: { stdout: "", stderr: "", code: null, timedOut: true, truncated: false } });
    expect(commitHistory).toHaveLength(2);
    expect(containerReady).toBe(false);

    // Snapshot summary right after initial cold + warm ops before subsequent remounts overwrite lastColdStart
    const adminApi = createWorkspaceAdminApi({ sandbox: () => sbx });
    const midSummary = (await adminApi.summary()).layerfs!;
    expect(midSummary.lastColdStart).toMatchObject({
      operation: "exec",
      commitStatus: "unchanged",
      committed: false,
      executeDetail: { startupMs: 1.5, helperMs: 4, commandMs: 2 },
      commitDetail: { helperMs: 3, cliMs: 2, daemonMs: 1 },
    });
    expect(midSummary.lastColdStart?.phases.commit).toBe(3);

    // After container stop/remount, read back both a.txt and b.txt; dropped.txt must be absent
    expect(await sbx.readFile("a.txt")).toMatchObject({ text: "ok-v1" });
    expect(await sbx.readFile("b.txt")).toMatchObject({ text: "nonzero-v1" });
    await expect((async () => await sbx.readFile("dropped.txt"))()).rejects.toThrow("not_found");

    // Head conflict / persistence failure after exec -> returns persistence_failed (NOT operation_unknown), resets runtime, and idempotent replay does not rerun
    nextExecInlineCommitMode = "conflict";
    const conflictCountBefore = execTrace.filter(e => e.action === "exec").length;
    const conflictRun = await sbx.run({ operationId: "e2e-conflict-1", operation: { kind: "exec", command: "write:c.txt:conflict" } });
    expect(conflictRun).toEqual({ status: "failed", error: "persistence_failed" });
    expect(containerReady).toBe(false);
    expect(await sbx.run({ operationId: "e2e-conflict-1", operation: { kind: "exec", command: "write:c.txt:conflict" } })).toEqual({ status: "failed", error: "persistence_failed" });
    await expect((async () => await sbx.run({ operationId: "e2e-conflict-1", operation: { kind: "exec", command: "write:c.txt:other" } }))()).rejects.toThrow("operation_conflict");
    expect(execTrace.filter(e => e.action === "exec").length).toBe(conflictCountBefore + 1);

    // Commit CLI timeout after exec -> returns operation_unknown with commitStatus=unknown and CommitFailure issues
    nextExecInlineCommitMode = "timeout";
    expect(await sbx.run({ operationId: "e2e-commit-to-1", operation: { kind: "exec", command: "write:d.txt:ctimeout" } })).toMatchObject({
      status: "unknown",
      operationId: "e2e-commit-to-1",
      issues: { stage: "persist_unknown", errorClass: "container_unavailable" },
    });

    // Transport drop before exec response -> operation_unknown, replay does not rerun
    nextExecInlineCommitMode = "normal";
    transportFailNextExec = true;
    const unknownCountBefore = execTrace.filter(e => e.action === "exec").length;
    expect(await sbx.run({ operationId: "e2e-unknown-1", operation: { kind: "exec", command: "write:e.txt:maybe" } })).toEqual({ status: "unknown", operationId: "e2e-unknown-1" });
    expect(await sbx.run({ operationId: "e2e-unknown-1", operation: { kind: "exec", command: "write:e.txt:maybe" } })).toEqual({ status: "unknown", operationId: "e2e-unknown-1" });
    expect(execTrace.filter(e => e.action === "exec").length).toBe(unknownCountBefore + 1);

    // Verify LayerFS timing & commitCounts summary reflect merged calls accurately without separate commit container calls
    const lfsSummary = (await adminApi.summary()).layerfs!;
    expect(lfsSummary.lastColdStart).toMatchObject({
      operation: "exec",
      failedAt: "execute",
      commitStatus: "skipped",
      committed: false,
    });
    expect(lfsSummary.warm?.commitCounts).toEqual({ committed: 2, unchanged: 0, skipped: 3, failed: 1, unknown: 0 });
    expect(lfsSummary.warm?.coldCommitCounts).toEqual({ committed: 0, unchanged: 1, skipped: 2, failed: 0, unknown: 1 });
    expect(lfsSummary.warm?.byOperation.exec?.breakdown.startupMs?.p50).toBe(1.5);
    expect(lfsSummary.warm?.byOperation.exec?.breakdown.cliMs?.p50).toBe(5);
  });

  it("validates CommitFailure boundaries, upgrades LayerfsQuotaDO 507 rejections to workspace_quota, and keeps operation_unknown idempotent without command replay", async () => {
    const encoder = new TextEncoder();
    const validCommitFailure = {
      stage: "commit_cli" as const,
      errorClass: "cli_rejected" as const,
      cliCode: "Failed" as const,
      cliPhase: "publish" as const,
      exitCode: 125,
      ms: 820,
    };

    // 1. nativeSandboxClient strips leaky issues on persistence_failed and converts commit crash / invalid output into operation_unknown
    const leakyClient = nativeSandboxClient({
      container: async () => ({
        exec: async () => ({
          output: async () => ({
            exitCode: 1,
            stdout: encoder.encode(JSON.stringify({
              error: "persistence_failed",
              issues: { ...validCommitFailure, stderr: "https://secret.test/token=abc" },
            })),
            stderr: new Uint8Array(),
          }),
        }) as unknown as Awaited<ReturnType<NativeContainer["exec"]>>,
      }),
    });
    await expect(leakyClient.layerfsCommit!("op:leaky")).rejects.toMatchObject({ message: "persistence_failed", issues: undefined });
    expect(parseCommitFailure({ ...validCommitFailure, url: "https://leak" })).toBeUndefined();

    const leakyInlineReported: unknown[] = [];
    const leakyInlineClient = nativeSandboxClient({
      container: async () => ({
        exec: async () => ({
          output: async () => ({
            exitCode: 0,
            stdout: encoder.encode(JSON.stringify({
              stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false,
              layerfsCommit: {
                status: "failed", committed: false, commit: null, error: "workspace_quota",
                issues: { ...validCommitFailure, extraLeak: "https://secret.test" },
              },
            })),
            stderr: new Uint8Array(),
          }),
        }) as unknown as Awaited<ReturnType<NativeContainer["exec"]>>,
      }),
      workspaceRoot: () => "/workspace",
    });
    await leakyInlineClient.exec("echo hi", {
      timeoutMs: 5000,
      layerfsCommitMessage: "op:inline-leaky",
      onLayerfsCommit: c => leakyInlineReported.push(c),
    });
    expect(leakyInlineReported[0]).toEqual({ kind: "error", status: "failed", error: "workspace_quota" });

    const validClient = nativeSandboxClient({
      container: async () => ({
        exec: async () => ({
          output: async () => ({
            exitCode: 1,
            stdout: encoder.encode(JSON.stringify({ error: "persistence_failed", issues: validCommitFailure })),
            stderr: new Uint8Array(),
          }),
        }) as unknown as Awaited<ReturnType<NativeContainer["exec"]>>,
      }),
    });
    await expect(validClient.layerfsCommit!("op:valid")).rejects.toMatchObject({ message: "persistence_failed", issues: validCommitFailure });

    const crashClient = nativeSandboxClient({
      container: async () => ({
        exec: async () => ({
          output: async () => ({
            exitCode: 137,
            stdout: new Uint8Array(),
            stderr: encoder.encode("Killed"),
          }),
        }) as unknown as Awaited<ReturnType<NativeContainer["exec"]>>,
      }),
    });
    await expect(crashClient.layerfsCommit!("op:crash")).rejects.toMatchObject({
      message: "operation_unknown",
      issues: { stage: "commit_parse", errorClass: "nonzero_exit", exitCode: 137 },
    });

    const disconnectClient = nativeSandboxClient({
      container: async () => ({
        exec: async () => { throw new Error("socket closed mid-commit"); },
      }),
    });
    await expect(disconnectClient.layerfsCommit!("op:disconnect")).rejects.toMatchObject({
      message: "operation_unknown",
      issues: { stage: "persist_unknown", errorClass: "container_unavailable" },
    });

    // 2. SandboxDO + LayerfsQuotaDO 507-unknown upgrade (via inline exec commit) -> workspace_quota (warn) + OOM commit -> operation_unknown (error, idempotent replay) + subsequent op writable
    let putRejectedQuota = 0;
    let commitOutcomeMode: "quota_507_unknown" | "oom_unknown" | "ok" = "quota_507_unknown";
    let fakeReady = false;
    const execCalls: string[] = [];
    const writtenPaths: string[] = [];

    await runInDurableObject(env.SANDBOX.getByName("owner"), async inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: { fetch: async () => Response.json({ state: "mark_history", head_seq: 1, incarnation: 1 }) } as unknown as Fetcher,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
        PUBLIC_ORIGIN: "https://joule.test",
      });
      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      Object.assign(wsDeps, {
        layerfsConfig: async () => ({
          storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
          storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work",
        }),
        layerfsQuotaSummary: async () => ({ metrics: { putRejectedQuota } }),
        runtimeReady: () => fakeReady,
        resetRuntime: async () => { const prev = fakeReady; fakeReady = false; return prev; },
        runtime: {
          layerfsMount: async () => { fakeReady = true; return { mounted: true as const, path: "/workspace" }; },
          layerfsCommit: async () => {
            if (commitOutcomeMode === "oom_unknown") {
              throw new SandboxError("operation_unknown", {
                stage: "commit_cli", errorClass: "oom_killed", oomKilled: true, exitCode: 137, ms: 10824,
              });
            }
            return { committed: true, commit: "c-recovered" };
          },
          layerfsUnmount: async () => ({ unmounted: true }),
          exec: async (command: string, opts?: { onLayerfsCommit?: (commit: unknown) => void }) => {
            execCalls.push(command);
            if (commitOutcomeMode === "quota_507_unknown") {
              putRejectedQuota += 3;
              opts?.onLayerfsCommit?.({
                kind: "error",
                status: "unknown",
                error: "operation_unknown",
                issues: { stage: "commit_cli", errorClass: "cli_outcome_unknown", cliCode: "Unknown", cliPhase: "publish", exitCode: 125, ms: 950 },
                timing: { helperMs: 950, cliMs: 940 },
              });
            } else if (commitOutcomeMode === "oom_unknown") {
              opts?.onLayerfsCommit?.({
                kind: "error",
                status: "unknown",
                error: "operation_unknown",
                issues: { stage: "commit_cli", errorClass: "oom_killed", oomKilled: true, exitCode: 137, ms: 10824 },
                timing: { helperMs: 10824, cliMs: 10820 },
              });
            } else {
              opts?.onLayerfsCommit?.({ kind: "ok", status: "committed", committed: true, commit: "c-recovered" });
            }
            return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false };
          },
          readFile: async () => ({ text: "ok", startLine: 1, endLine: 1, totalLines: 1 }),
          writeFile: async (p: string) => { writtenPaths.push(p); return { bytes: 4 }; },
          editFile: async () => ({ replaced: 1 }),
          readBlob: async () => new Uint8Array([1]),
        },
      });
    });

    expect((await env.SANDBOX.getByName("owner").setStorageMode("layerfs")).storage).toBe("layerfs");

    const seen = scriptedModel([
      { name: "codemode", args: { code: 'try { text(await tools.bash({ command: "echo fill" })); } catch (e) { text("Q:" + String(e)); }' } },
      { name: "", args: {} },
      { name: "codemode", args: { code: 'try { text(await tools.bash({ command: "echo big" })); } catch (e) { text("U:" + String(e)); }' } },
      { name: "", args: {} },
    ]);

    // 2a. Gateway 507 mapped as CLI Unknown + LayerfsQuotaDO.putRejectedQuota delta -> upgraded to workspace_quota
    await env.THREAD.getByName("owner").submit(input(831, "配额拒绝识别测试", 10000001));
    expect(seen.outputs[0]).toContain("Q:");
    expect(seen.outputs[0]).toContain("workspace_quota");
    expect(seen.outputs[0]).toContain("配额或容量上限拒绝提交");
    expect(seen.outputs[0]).toContain("配额拒绝=3");
    expect(fakeReady).toBe(false);

    // 2b. OOM during inline commit -> operation_unknown with commitFailure telemetry, persisted unknown replay without re-running command
    commitOutcomeMode = "oom_unknown";
    await env.THREAD.getByName("owner").submit(input(832, "提交未知结果测试", 10000001));
    expect(seen.outputs[1]).toContain("U:");
    expect(seen.outputs[1]).toContain("operation_unknown");
    expect(seen.outputs[1]).toContain("工作区提交结果未知");
    expect(seen.outputs[1]).toContain("OOM=true");
    expect(seen.outputs[1]).toContain("退出码=137");
    expect(fakeReady).toBe(false);

    const adminApi = createWorkspaceAdminApi({ sandbox: () => env.SANDBOX.getByName("owner") });
    const summaryAfterOom = await adminApi.summary();
    expect(summaryAfterOom.layerfs?.lastColdStart).toMatchObject({
      operation: "exec",
      commitStatus: "unknown",
      committed: false,
      failedAt: "commit",
      commitFailure: { stage: "commit_cli", errorClass: "oom_killed", oomKilled: true, exitCode: 137, ms: 10824 },
    });

    const directUnknown = await env.SANDBOX.getByName("owner").run({ operationId: "op-oom-replay", operation: { kind: "exec", command: "echo never-replay" } });
    expect(directUnknown).toMatchObject({
      status: "unknown",
      operationId: "op-oom-replay",
      issues: { stage: "commit_cli", errorClass: "oom_killed", oomKilled: true, exitCode: 137 },
    });
    commitOutcomeMode = "ok";
    const replayedUnknown = await env.SANDBOX.getByName("owner").run({ operationId: "op-oom-replay", operation: { kind: "exec", command: "echo never-replay" } });
    expect(replayedUnknown).toEqual(directUnknown);
    expect(execCalls).toEqual(["echo fill", "echo big", "echo never-replay"]);

    // 2c. Subsequent brand-new write succeeds cleanly after reset without replaying previous failed/unknown commands
    const nextOp = await env.SANDBOX.getByName("owner").run({ operationId: "op-fresh-write", operation: { kind: "write", path: "fresh.txt", text: "safe" } });
    expect(nextOp).toEqual({ status: "committed", result: { bytes: 4 } });
    expect(writtenPaths).toEqual(["/workspace/fresh.txt"]);

    const logRes = await adminFetch("GET", "/admin/logs?subsystem=sandbox&limit=20");
    expect(logRes.status).toBe(200);
    const logs = ((await logRes.json()) as { logs: Array<{ event: string; level?: string; code?: string; detail?: Record<string, unknown> }> }).logs;
    expect(logs.some(l => l.event === "workspace_op_failed" && l.level === "warn" && l.code === "workspace_quota" && l.detail?.quotaRejected === 3)).toBe(true);
    expect(logs.some(l => l.event === "sandbox_tool_failed" && l.level === "warn" && l.code === "workspace_quota" && l.detail?.commitErrorClass === "quota_exceeded")).toBe(true);
    expect(logs.some(l => l.event === "workspace_op_failed" && l.level === "error" && l.code === "operation_unknown" && l.detail?.commitErrorClass === "oom_killed" && l.detail?.oomKilled === true)).toBe(true);
    expect(logs.some(l => l.event === "sandbox_tool_failed" && l.level === "error" && l.code === "operation_unknown" && l.detail?.exitCode === 137)).toBe(true);
  });

  describe("operation cancellation and phased confirmation", () => {
    const createCancelHarness = async () => {
      const sbx = env.SANDBOX.getByName("owner");
      const mockStore = { fetch: async () => Response.json({ state: "mark_history", head_seq: 1, incarnation: 1 }) } as unknown as Fetcher;
      await runInDurableObject(sbx, inst => {
        Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
          LAYERFS_STORE: mockStore,
          LAYERFS_STORE_TOKEN: "test-store-tok",
          LAYERFS_SIGNING_KEY: "test-signing-key",
        });
      });
      expect((await sbx.setStorageMode("layerfs")).storage).toBe("layerfs");

      const committedStore = new Map<string, string>();
      let uncommittedFs = new Map<string, string>();
      let mounted = false;
      let commitCount = 0;
      let resetCount = 0;
      let holdMount = false;
      let mountEntered = false;
      let releaseMount: (() => void) | null = null;
      const execHolds = new Map<string, { resolveAbort: (killed: boolean) => void; command: string }>();
      const abortedOps: string[] = [];
      const executedOps: string[] = [];

      const installHost = async () => {
        await runInDurableObject(sbx, inst => {
          const ws = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace;
          ws.deps.runtime = {
            async layerfsMount() {
              if (holdMount) {
                mountEntered = true;
                await new Promise<void>(resolve => { releaseMount = resolve; });
              }
              uncommittedFs = new Map(committedStore);
              mounted = true;
              return { mounted: true, path: "/workspace" };
            },
            async layerfsCommit() {
              commitCount++;
              committedStore.clear();
              for (const [k, v] of uncommittedFs.entries()) committedStore.set(k, v);
              return { status: "committed", committed: true, commit: `c-${commitCount}` };
            },
            async layerfsUnmount() { mounted = false; return { unmounted: true }; },
            async readBlob(p: string) {
              const val = uncommittedFs.get(p);
              if (val === undefined) throw new SandboxError("not_found");
              return encoder.encode(val);
            },
            async readFile(p: string) {
              const val = uncommittedFs.get(p);
              if (val === undefined) throw new SandboxError("not_found");
              return { text: val, startLine: 1, endLine: 1, totalLines: 1 };
            },
            async writeFile(p: string, content: string | Uint8Array) {
              const text = typeof content === "string" ? content : new TextDecoder().decode(content);
              uncommittedFs.set(p, text);
              return { bytes: text.length };
            },
            async editFile() { return { replaced: 1 }; },
            async exec(command: string, opts: { operationId?: string; timeoutMs: number }) {
              const opId = opts.operationId ?? "";
              executedOps.push(opId || command);
              if (command.includes("HOLD_START:")) {
                const marker = command.split("HOLD_START:")[1]!.split(":")[0]!;
                uncommittedFs.set(`/workspace/${marker}`, "started");
                const killed = await new Promise<boolean>(resolve => {
                  execHolds.set(opId, { resolveAbort: resolve, command });
                });
                execHolds.delete(opId);
                if (killed) return { stdout: "", stderr: "", code: null, timedOut: false, aborted: true, truncated: false };
                uncommittedFs.set("/workspace/cancelend.txt", "ended");
                return { stdout: "done", stderr: "", code: 0, timedOut: false, truncated: false };
              }
              if (command.startsWith("WRITE:")) {
                const [, path, text] = command.split(":");
                uncommittedFs.set(path!, text!);
              }
              return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false };
            },
            async abortExec(input: { operationId: string }) {
              abortedOps.push(input.operationId);
              const pending = execHolds.get(input.operationId);
              if (pending) { pending.resolveAbort(true); return { status: "killed" as const, confirmed: true }; }
              return { status: "not_started" as const, confirmed: true };
            },
          };
          ws.deps.runtimeReady = () => mounted;
          ws.deps.resetRuntime = async () => { resetCount++; mounted = false; uncommittedFs = new Map(); return true; };
        });
      };

      await installHost();
      return {
        sbx, installHost, execHolds, abortedOps, executedOps,
        uncommittedFs: () => uncommittedFs,
        commitCount: () => commitCount,
        resetCount: () => resetCount,
        setHoldMount: (v: boolean) => { holdMount = v; mountEntered = false; },
        mountEntered: () => mountEntered,
        releaseMount: () => runInDurableObject(sbx, () => { holdMount = false; releaseMount?.(); releaseMount = null; }),
      };
    };

    it("aborts executing operations by prefix and preserves peer commits across immediate stop", async () => {
      const h = await createCancelHarness();
      expect(await h.sbx.run({ operationId: "sub:peer:w1", operation: { kind: "write", path: "cancelpeer.txt", text: "peer" } })).toEqual({ status: "committed", result: { bytes: 4 } });
      const commitsBeforeAbort = h.commitCount();

      const slowExec = h.sbx.run({ operationId: "sub:t1:exec-1", operation: { kind: "exec", command: "HOLD_START:cancelstart.txt:sleep24", timeoutMs: 60_000 } });
      await vi.waitFor(() => expect(h.execHolds.has("sub:t1:exec-1")).toBe(true), { timeout: 3_000, interval: 10 });
      expect(h.uncommittedFs().get("/workspace/cancelstart.txt")).toBe("started");

      expect(await h.sbx.cancelOperations({ operationPrefix: "sub:t1:", confirmTimeoutMs: 200 })).toMatchObject({
        matched: 1, preventedQueued: 0, abortedInFlight: 1, confirmed: "confirmed", status: "aborted_confirmed", mayHaveSideEffects: false,
      });
      expect(h.abortedOps).toContain("sub:t1:exec-1");
      expect(h.commitCount()).toBe(commitsBeforeAbort);
      expect(h.resetCount()).toBeGreaterThan(0);
      expect(await slowExec).toEqual({ status: "aborted", operationId: "sub:t1:exec-1", stage: "executing", confirmation: "confirmed", mayHaveSideEffects: false });

      // Idempotent replay of aborted operation and repeated cancel
      expect(await h.sbx.run({ operationId: "sub:t1:exec-1", operation: { kind: "exec", command: "HOLD_START:cancelstart.txt:sleep24", timeoutMs: 60_000 } })).toEqual({
        status: "aborted", operationId: "sub:t1:exec-1", stage: "executing", confirmation: "confirmed", mayHaveSideEffects: false,
      });
      expect(await h.sbx.cancelOperations({ operationPrefix: "sub:t1:" })).toMatchObject({ status: "aborted_confirmed", confirmed: "confirmed", mayHaveSideEffects: false });

      // Path 1: Immediate container stop & eviction read-back -> only peer file exists
      await h.sbx.resetRuntime();
      await evictDurableObject(h.sbx);
      await h.installHost();
      expect(await h.sbx.run({ operationId: "verify:peer:1", operation: { kind: "read", path: "cancelpeer.txt" } })).toMatchObject({ status: "committed", result: { text: "peer" } });
      await expect((async () => await h.sbx.readFile("cancelstart.txt"))()).rejects.toThrow("not_found");
      await expect((async () => await h.sbx.readFile("cancelend.txt"))()).rejects.toThrow("not_found");
    });

    it("discards aborted dirty writes even when same workspace later commits normal ops before stop", async () => {
      const h = await createCancelHarness();
      expect(await h.sbx.run({ operationId: "sub:peer:w1", operation: { kind: "write", path: "cancelpeer.txt", text: "peer" } })).toEqual({ status: "committed", result: { bytes: 4 } });

      const dirtyExec = h.sbx.run({ operationId: "sub:t2:exec-dirty", operation: { kind: "exec", command: "HOLD_START:cancelstart.txt:dirty", timeoutMs: 60_000 } });
      await vi.waitFor(() => expect(h.execHolds.has("sub:t2:exec-dirty")).toBe(true), { timeout: 3_000, interval: 10 });
      expect((await h.sbx.cancelOperations({ operationPrefix: "sub:t2:", confirmTimeoutMs: 200 })).status).toBe("aborted_confirmed");
      expect((await dirtyExec).status).toBe("aborted");

      // Path 2 (SPCDTS persistence follow-up): subsequent read + write/commit on same workspace BEFORE stop/eviction
      expect(await h.sbx.run({ operationId: "sub:peer:read-mid", operation: { kind: "read", path: "cancelpeer.txt" } })).toMatchObject({ status: "committed", result: { text: "peer" } });
      expect(await h.sbx.run({ operationId: "sub:peer:write-after", operation: { kind: "write", path: "after.txt", text: "after-ok" } })).toEqual({ status: "committed", result: { bytes: 8 } });

      await h.sbx.resetRuntime();
      await evictDurableObject(h.sbx);
      await h.installHost();
      expect(await h.sbx.readFile("cancelpeer.txt")).toMatchObject({ text: "peer" });
      expect(await h.sbx.readFile("after.txt")).toMatchObject({ text: "after-ok" });
      await expect((async () => await h.sbx.readFile("cancelstart.txt"))()).rejects.toThrow("not_found");
    });

    it("aborts queued and setup operations by prefix while isolating peers and blocking late RPCs", async () => {
      const h = await createCancelHarness();
      expect(await h.sbx.run({ operationId: "sub:peer:w1", operation: { kind: "write", path: "cancelpeer.txt", text: "peer" } })).toEqual({ status: "committed", result: { bytes: 4 } });

      // Queued cancellation stops waiting ops before start, preserves concurrent peer ops, and blocks late RPCs (including reads)
      const peerHold = h.sbx.run({ operationId: "sub:peer:hold", operation: { kind: "exec", command: "HOLD_START:peerhold.txt:wait", timeoutMs: 60_000 } });
      await vi.waitFor(() => expect(h.execHolds.has("sub:peer:hold")).toBe(true), { timeout: 3_000, interval: 10 });
      const queuedTarget = h.sbx.run({ operationId: "sub:q1:queued-exec", operation: { kind: "exec", command: "WRITE:/workspace/q.txt:never", timeoutMs: 60_000 } });
      const queuedPeer = h.sbx.run({ operationId: "sub:peer:queued-write", operation: { kind: "write", path: "peer2.txt", text: "p2" } });

      expect(await h.sbx.cancelOperations({ operationPrefix: "sub:q1:" })).toMatchObject({
        matched: 1, preventedQueued: 1, abortedInFlight: 0, confirmed: "confirmed", status: "aborted_confirmed", mayHaveSideEffects: false,
      });
      expect(await queuedTarget).toEqual({ status: "aborted", operationId: "sub:q1:queued-exec", stage: "queued", confirmation: "confirmed", mayHaveSideEffects: false });
      expect(h.executedOps).not.toContain("sub:q1:queued-exec");
      expect(await h.sbx.run({ operationId: "sub:q1:late-read", operation: { kind: "read", path: "cancelpeer.txt" } })).toEqual({
        status: "aborted", operationId: "sub:q1:late-read", stage: "queued", confirmation: "confirmed", mayHaveSideEffects: false,
      });

      await runInDurableObject(h.sbx, () => { h.execHolds.get("sub:peer:hold")!.resolveAbort(false); });
      expect((await peerHold).status).toBe("committed");
      expect((await queuedPeer).status).toBe("committed");
      expect(await h.sbx.readFile("peer2.txt")).toMatchObject({ text: "p2" });
      await expect((async () => await h.sbx.readFile("q.txt"))()).rejects.toThrow("not_found");
      expect(await h.sbx.run({ operationId: "sub:new-spawn:w1", operation: { kind: "write", path: "fresh.txt", text: "fresh" } })).toEqual({ status: "committed", result: { bytes: 5 } });

      // Setup-stage cancellation interrupts before execute() runs
      await h.sbx.resetRuntime();
      h.setHoldMount(true);
      const setupOp = h.sbx.run({ operationId: "sub:setup1:exec", operation: { kind: "exec", command: "WRITE:/workspace/setup.txt:never", timeoutMs: 60_000 } });
      await vi.waitFor(() => expect(h.mountEntered()).toBe(true), { timeout: 3_000, interval: 10 });
      const setupCancelPromise = h.sbx.cancelOperations({ operationPrefix: "sub:setup1:", confirmTimeoutMs: 1_000 });
      await vi.waitFor(async () => {
        const requested = await runInDurableObject(h.sbx, inst => (inst as unknown as { workspace: { activeOp?: { abortRequested?: boolean } | null } }).workspace.activeOp?.abortRequested === true);
        expect(requested).toBe(true);
      }, { timeout: 3_000, interval: 10 });
      await h.releaseMount();
      expect(await setupCancelPromise).toMatchObject({ status: "aborted_confirmed", confirmed: "confirmed", mayHaveSideEffects: false, abortedInFlight: 1 });
      expect(await setupOp).toEqual({ status: "aborted", operationId: "sub:setup1:exec", stage: "setup", confirmation: "confirmed", mayHaveSideEffects: false });
      expect(h.executedOps).not.toContain("sub:setup1:exec");
    });
  });

  it("preserves committing/committed operations and reports unknown confirmation when execution runtime fails or DO evicts mid-exec", async () => {
    const sbx = env.SANDBOX.getByName("owner");
    const mockStore = { fetch: async () => Response.json({ state: "mark_history", head_seq: 1, incarnation: 1 }) } as unknown as Fetcher;
    await runInDurableObject(sbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
      });
    });
    expect((await sbx.setStorageMode("layerfs")).storage).toBe("layerfs");

    const committedStore = new Map<string, string>();
    let uncommittedFs = new Map<string, string>();
    let mounted = false;
    let holdCommit = false;
    let commitEntered = false;
    let releaseCommit: (() => void) | null = null;
    let holdExecHang = false;
    let execHangEntered = false;
    let releaseExecHang: (() => void) | null = null;
    let abortMode: "ok" | "throw" | "still_running" = "ok";

    await runInDurableObject(sbx, inst => {
      const ws = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace;
      ws.deps.runtime = {
        async layerfsMount() {
          uncommittedFs = new Map(committedStore);
          mounted = true;
          return { mounted: true, path: "/workspace" };
        },
        async layerfsCommit() {
          if (holdCommit) {
            commitEntered = true;
            await new Promise<void>(resolve => { releaseCommit = resolve; });
          }
          committedStore.clear();
          for (const [k, v] of uncommittedFs.entries()) committedStore.set(k, v);
          return { status: "committed", committed: true, commit: "c-commit" };
        },
        async layerfsUnmount() {
          mounted = false;
        return { unmounted: true, stillMounted: false };
        },
        async readBlob(p: string) {
          const val = uncommittedFs.get(p);
          if (val === undefined) throw new SandboxError("not_found");
          return encoder.encode(val);
        },
        async readFile(p: string) {
          const val = uncommittedFs.get(p);
          if (val === undefined) throw new SandboxError("not_found");
          return { text: val, startLine: 1, endLine: 1, totalLines: 1 };
        },
        async writeFile(p: string, content: string | Uint8Array) {
          const text = typeof content === "string" ? content : new TextDecoder().decode(content);
          uncommittedFs.set(p, text);
          return { bytes: text.length };
        },
        async editFile() {
          return { replaced: 1 };
        },
        async exec(command: string) {
          if (command === "HANG_UNKNOWN" && holdExecHang) {
            execHangEntered = true;
            await new Promise<void>(resolve => { releaseExecHang = resolve; });
          }
          return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false };
        },
        async abortExec() {
          if (abortMode === "throw") throw new Error("sandbox_unavailable");
          if (abortMode === "still_running") return { status: "still_running" as const, confirmed: false };
          return { status: "killed" as const, confirmed: true };
        },
      };
      ws.deps.runtimeReady = () => mounted;
      ws.deps.resetRuntime = async () => {
        mounted = false;
        uncommittedFs = new Map();
        return true;
      };
    });

    // 1. Cancel during committing does NOT roll back or cancel commit; reports committing (unknown) then already_committed
    holdCommit = true;
    commitEntered = false;
    const commitRun = sbx.run({
      operationId: "sub:c1:write-1",
      operation: { kind: "write", path: "committed.txt", text: "safe" },
    });
    await vi.waitFor(() => expect(commitEntered).toBe(true), { timeout: 3_000, interval: 10 });

    const duringCommit = await sbx.cancelOperations({ operationId: "sub:c1:write-1", confirmTimeoutMs: 60 });
    expect(duringCommit).toMatchObject({
      status: "committing",
      confirmed: "unknown",
      mayHaveSideEffects: true,
      committingIds: ["sub:c1:write-1"],
    });
    expect(mounted).toBe(true);

    await runInDurableObject(sbx, () => {
      holdCommit = false;
      releaseCommit?.();
      releaseCommit = null;
    });
    expect(await commitRun).toEqual({ status: "committed", result: { bytes: 4 } });
    expect(committedStore.get("/workspace/committed.txt")).toBe("safe");

    const afterCommit = await sbx.cancelOperations({ operationId: "sub:c1:write-1" });
    expect(afterCommit).toMatchObject({
      status: "already_committed",
      confirmed: "confirmed",
      mayHaveSideEffects: true,
      committedIds: ["sub:c1:write-1"],
    });

    // 2. Unconfirmed abort (abortExec fails + exec hangs past confirmTimeoutMs) degrades to abort_requested_unknown
    abortMode = "throw";
    holdExecHang = true;
    execHangEntered = false;
    const hungExec = sbx.run({
      operationId: "sub:u1:hang",
      operation: { kind: "exec", command: "HANG_UNKNOWN", timeoutMs: 60_000 },
    });
    await vi.waitFor(() => expect(execHangEntered).toBe(true), { timeout: 3_000, interval: 10 });
    const unknownSummary = await sbx.cancelOperations({ operationPrefix: "sub:u1:", confirmTimeoutMs: 60 });
    expect(unknownSummary).toMatchObject({
      status: "abort_requested_unknown",
      confirmed: "unknown",
      mayHaveSideEffects: true,
      abortedInFlight: 1,
    });
    await runInDurableObject(sbx, () => {
      holdExecHang = false;
      releaseExecHang?.();
      releaseExecHang = null;
    });
    expect(await hungExec).toMatchObject({
      status: "aborted",
      stage: "executing",
      confirmation: "unknown",
      mayHaveSideEffects: true,
    });
    abortMode = "ok";

    // 3. Mid-exec DO restart recovery marks orphaned executing op as unknown with side-effect warning
    await runInDurableObject(sbx, (_inst, state) => {
      const opId = "sub:evict:orphaned";
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO workspace_ops(op_key, op_id, fingerprint, state, revision, updated_at) VALUES (?, ?, 'fp-evict', 'executing', '0', ?)",
        `workspace:op:${sha256Hex(opId)}`, opId, Date.now(),
      );
    });
    expect(await sbx.cancelOperations({ operationPrefix: "sub:evict:" })).toMatchObject({
      status: "abort_requested_unknown",
      confirmed: "unknown",
      mayHaveSideEffects: true,
    });
  });

  it("supports LayerFS sub-mounts in parallel, isolated cancel fan-out, sub-mount-only reset, merge remount, and child store purge protection", async () => {
    const parentSbx = env.SANDBOX.getByName("branch-parent");
    const childSbx = env.SANDBOX.getByName("branch-iso-child");
    const stackId = "31" + "aa".repeat(16);
    const parentStoreKey = layerfsStoreKey("branch-parent");
    const protectedR2Key = `${layerfsR2Prefix(parentStoreKey)}packs/protected01`;
    await env.ASSETS.put(protectedR2Key, "immutable-parent-pack");

    const LAYER_0 = "32" + "01".repeat(32);
    const C_WORK_0 = "12" + "10".repeat(32);
    const C_MERGED_FINAL = "12" + "99".repeat(32);
    const branchHeads: Record<string, string | null> = { work: C_WORK_0 };
    const mounts = new Map<string, { mountPath: string; branch: string; readOnly: boolean }>();
    const fsByMount = new Map<string, string>();
    const unmountCalls: Array<{ mountName?: string; mountPath?: string; discard?: boolean }> = [];
    const remountCalls: Array<{ mountName?: string; branch?: string }> = [];
    const commitCalls: Array<{ mountName?: string; msg: string }> = [];
    const dirtyBranches = new Set<string>();
    const removedBranches: string[] = [];
    let parentDirty = false;
    let remountShouldFail = false;
    let mergeMode: "merged" | "conflict" = "conflict";
    let subAExecEntered = false;
    let releaseSubAExec: (() => void) | null = null;
    let parentResetCount = 0;

    const mockStore = {
      async fetch(req: RequestInfo | URL, init?: RequestInit) {
        const u = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url);
        if (u.pathname.endsWith("/v1/open")) {
          const rawText = req instanceof Request ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
          const body = rawText ? JSON.parse(rawText) as { discover?: boolean; binding_key?: string } : {};
          if (body.discover !== true && !body.binding_key) {
            return Response.json({ code: "invalid_input" }, { status: 400 });
          }
          return Response.json({ ok: true, incarnation: 1, head_seq: 1, snapshot_seq: null, compacted_seq: 0 });
        }
        if (u.pathname.endsWith("/v1/sync")) {
          const afterSeq = Number(u.searchParams.get("after_seq") ?? "0");
          return Response.json(afterSeq === 0 ? {
            reset_required: false, incarnation: 1, head_seq: 1,
            entries: [{ seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: stackId, name: "workspace", scope: "ab".repeat(32) } } }],
            has_more: false,
          } : { reset_required: false, incarnation: 1, head_seq: 1, entries: [], has_more: false });
        }
        if (u.pathname.endsWith("/v1/gc/run")) return new Response("gc_should_not_run_on_child", { status: 500 });
        return Response.json({ ok: true });
      },
    };

    let targetStatus = {};
    let targetProbeFails = false;
    let advanceSourceOnMerge = false;
    const makeMockClient = (opts: { mountKey: string; mountName: string; rootPath: string; readOnly: boolean }) => ({
      ...sandboxRuntimeFixture().client,
      async layerfsMount(cfg: { branch?: string; mountName?: string; mountPath?: string; readOnly?: boolean }) {
        mounts.set(cfg.mountName ?? opts.mountName, {
          mountPath: cfg.mountPath ?? opts.rootPath,
          branch: cfg.branch ?? "work",
          readOnly: Boolean(cfg.readOnly),
        });
        return { mounted: true as const, path: cfg.mountPath ?? opts.rootPath, timing: { ms: 9, steps: [{ name: "mount" as const, ms: 6, spans: [] }] } };
      },
      async layerfsCommit(msg: string, cOpts?: { mountName?: string; readOnly?: boolean }) {
        if (cOpts?.readOnly || opts.readOnly) return { status: "skipped" as const, committed: false, commit: null };
        const mName = cOpts?.mountName ?? opts.mountName;
        commitCalls.push({ mountName: mName, msg });
        const m = mounts.get(mName);
        if (m) {
          dirtyBranches.delete(m.branch);
          branchHeads[m.branch] = "12" + sha256Hex(`commit:${m.branch}`).slice(0, 64);
        }
        return { status: "committed" as const, committed: true, commit: m ? (branchHeads[m.branch] ?? C_WORK_0) : C_WORK_0 };
      },
      async layerfsUnmount(uOpts?: { mountName?: string; mountPath?: string; discard?: boolean }) {
        unmountCalls.push(uOpts ?? {});
        if (uOpts?.mountName) mounts.delete(uOpts.mountName);
        return { unmounted: true, stillMounted: false };
      },
      async layerfsRemount(cfg: { mountName?: string; branch?: string }) {
        if (remountShouldFail) throw new Error("remount_failed");
        remountCalls.push({ mountName: cfg.mountName, branch: cfg.branch });
        return { mounted: true as const, path: "/workspace" };
      },
      async layerfsBranchStatus(sOpts: { branch: string; mountName?: string }) {
        if (targetProbeFails && sOpts.branch === "sa-sub-c") throw new SandboxError("permission_denied");
        const dirty = sOpts.branch === "work" ? parentDirty : dirtyBranches.has(sOpts.branch);
        return {
          project: "workspace",
          branch: sOpts.branch,
          headCommit: branchHeads[sOpts.branch] ?? null,
          baseLayer: LAYER_0,
          mounted: mounts.has(sOpts.mountName ?? opts.mountName),
          dirty,
          changesCount: dirty ? 1 : 0,
          branchMoved: false,
          ...(sOpts.branch === "sa-sub-c" ? targetStatus : {}),
          mountName: sOpts.mountName ?? opts.mountName,
        };
      },
      async layerfsBranchFork(fOpts: { branch: string; baselineCommit?: string }) {
        branchHeads[fOpts.branch] = fOpts.baselineCommit ?? branchHeads.work ?? C_WORK_0;
        return { branch: fOpts.branch, commit: branchHeads[fOpts.branch] ?? null, base: branchHeads.work ?? null, branchId: deriveLayerfsBranchId(stackId, fOpts.branch), forkedFrom: branchHeads[fOpts.branch] ?? null, outcome: "forked" as const };
      },
      async layerfsBranchDiff(dOpts: { ref: string; from?: string }) {
        return {
          from: dOpts.from ?? C_WORK_0,
          to: branchHeads[dOpts.ref] ?? null,
          items: [{ path: `${opts.rootPath}/out.txt`, change: "added" }],
          nextCursor: null,
        };
      },
      async layerfsBranchMerge(mOpts: { into: string; from: string }) {
        if (mergeMode === "conflict") {
          return {
            status: "conflict" as const,
            branch: mOpts.into,
            mergeBase: C_WORK_0,
            paths: ["shared.txt"],
            total: 1,
            conflicts: [{ path: "shared.txt", kind: "content" }],
          };
        }
        if (advanceSourceOnMerge) branchHeads[mOpts.from] = "12" + "dd".repeat(32);
        branchHeads[mOpts.into] = C_MERGED_FINAL;
        return { status: "merged" as const, branch: mOpts.into, commit: C_MERGED_FINAL, overwritten: [], overwrittenCount: 0 };
      },
      async layerfsBranchInspect({ branch }: { branch: string }) {
        return { exists: Boolean(branchHeads[branch]), branch, project: "workspace",
          branchId: deriveLayerfsBranchId(stackId, branch), headCommit: branchHeads[branch] };
      },
      async layerfsBranchRemove(rOpts: { branch: string }) {
        removedBranches.push(rOpts.branch);
        delete branchHeads[rOpts.branch];
        return { removed: true, branch: rOpts.branch };
      },
      async writeFile(p: string, data: string | Uint8Array) {
        if (opts.readOnly) throw new SandboxError("readonly_workspace");
        const txt = typeof data === "string" ? data : new TextDecoder().decode(data);
        fsByMount.set(p, txt);
        return { bytes: txt.length };
      },
      async readFile(p: string) {
        return { text: fsByMount.get(p) ?? `default:${p}`, startLine: 1, endLine: 1, totalLines: 1 };
      },
      async exec(cmd: string) {
        if (cmd === "HOLD_A") {
          subAExecEntered = true;
          await new Promise<void>(resolve => { releaseSubAExec = resolve; });
        }
        return { stdout: `ok:${cmd}`, stderr: "", code: 0, timedOut: false, truncated: false };
      },
      async abortExec() {
        releaseSubAExec?.();
        return { status: "killed" as const, confirmed: true };
      },
    });

    await runInDurableObject(parentSbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "tok",
        LAYERFS_SIGNING_KEY: "a".repeat(64),
        PUBLIC_ORIGIN: "https://joule.test",
      });
      const internal = inst as unknown as {
        client: unknown;
        isContainerReady: () => boolean;
        createSubClient: (rec: { mountKey: string; mountName: string; mountPath: string; readOnly: boolean }) => unknown;
        workspace: { deps: Record<string, unknown> };
      };
      const defaultClient = makeMockClient({ mountKey: "default", mountName: "ws", rootPath: "/workspace", readOnly: false });
      internal.client = defaultClient;
      internal.isContainerReady = () => mounts.has("ws");
      internal.createSubClient = rec => (inst as unknown as MountLockHost).wrapClientMountLock(makeMockClient({ mountKey: rec.mountKey, mountName: rec.mountName, rootPath: rec.mountPath, readOnly: rec.readOnly }));
      internal.workspace.deps.runtime = defaultClient;
      internal.workspace.deps.runtimeReady = () => mounts.has("ws");
      internal.workspace.deps.resetRuntime = async () => {
        parentResetCount += 1;
        mounts.delete("ws");
        return true;
      };
    });

    await parentSbx.setStorageMode("layerfs");
    mounts.set("ws", { mountPath: "/workspace", branch: "work", readOnly: false });

    // DO boundary guards reject 0x refs, CLI flag injection, and invalid branch names before invoking container
    await expect((async () => await parentSbx.forkChildBranch({ branch: "sa-bad", forkFrom: "work", baselineCommit: `0x${C_WORK_0}` }))()).rejects.toThrow("invalid_request");
    await expect((async () => await parentSbx.forkChildBranch({ branch: "-bad", forkFrom: "work" }))()).rejects.toThrow("invalid_request");
    await expect((async () => await parentSbx.diffBranch({ ref: "--help" }))()).rejects.toThrow("invalid_request");
    await expect((async () => await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "work", expectedHead: "-bad" }))()).rejects.toThrow("invalid_request");
    await expect((async () => await parentSbx.publishBranch({ branch: "main" }))()).rejects.toThrow("invalid_request");
    await expect((async () => await parentSbx.snapshotRead({ branch: "sn-sub-b", path: "/file.txt", at: `0x${C_WORK_0}` }))()).rejects.toThrow("invalid_request");

    // 2 writers + 1 reader on shared container with real 66-hex CommitId / LayerId baselines
    const forkA = await parentSbx.forkChildBranch({
      mountKey: "sub:a",
      project: "workspace",
      branch: "sa-sub-a",
      forkFrom: "work",
      baselineCommit: C_WORK_0,
      registerSubMount: true,
    });
    const forkC = await parentSbx.forkChildBranch({
      mountKey: "sub:c",
      project: "workspace",
      branch: "sa-sub-c",
      forkFrom: "work",
      baselineCommit: C_WORK_0,
      registerSubMount: true,
    });
    const forkB = await parentSbx.forkChildBranch({
      mountKey: "sub:b",
      project: "workspace",
      branch: "sn-sub-b",
      forkFrom: "work",
      baselineCommit: LAYER_0,
      readOnly: true,
      registerSubMount: true,
    });
    expect(forkA.mountPath).toMatch(/^\/workspaces\/m\/[a-f0-9]{12}$/);
    expect(forkB.mountPath).toMatch(/^\/workspaces\/m\/[a-f0-9]{12}$/);
    expect(forkC.mountPath).toMatch(/^\/workspaces\/m\/[a-f0-9]{12}$/);
    expect(new Set([forkA.mountPath, forkB.mountPath, forkC.mountPath]).size).toBe(3);
    expect(await parentSbx.subMountSummary()).toHaveLength(3);

    // Parallel sub-mounts: blocked HOLD_A on sub:a must not block readFile on sub:b
    const execAPromise = parentSbx.run({
      operationId: "sub:a:exec-1",
      operation: { kind: "exec", command: "HOLD_A", timeoutMs: 30_000 },
      mountKey: "sub:a",
    });
    await vi.waitFor(() => expect(subAExecEntered).toBe(true), { timeout: 3_000, interval: 10 });

    const readB = await parentSbx.run({
      operationId: "sub:b:read-1",
      operation: { kind: "read", path: "file.txt" },
      mountKey: "sub:b",
    });
    expect(readB).toEqual({ status: "committed", result: { text: `default:${forkB.mountPath}/file.txt`, startLine: 1, endLine: 1, totalLines: 1 } });
    expect((await parentSbx.subMountTimings())["sub:b"]).toMatchObject({
      lastRun: { queueMs: 0, mountLockWaitMs: 0, mountLockHoldMs: expect.any(Number), helperMs: 9, steps: [{ name: "mount", ms: 6 }] },
      byOp: { read: { mountLockCount: 1, avgHelperMs: 9, avgStepMs: { mount: 6 } } },
    });

    // Read-only sub:b blocks writes immediately
    await expect((async () => await parentSbx.writeFile("blocked.txt", "nope", "sub:b:w1", { mountKey: "sub:b" }))()).rejects.toThrow("readonly_workspace");

    // Mount-scoped cancel only cancels sub:a, leaving sub:b and parent mount untouched
    const resetsBeforeCancel = parentResetCount;
    const cancelA = await parentSbx.cancelOperations({ operationPrefix: "sub:", mountKey: "sub:a" });
    expect(cancelA).toMatchObject({ matched: 1, abortedInFlight: 1, confirmed: "confirmed" });
    await execAPromise;
    await expect((async () => await parentSbx.readFile("/workspace/secret.txt", { mountKey: "sub:a" }))()).rejects.toThrow("path_denied");
    expect(parentResetCount).toBe(resetsBeforeCancel);
    expect(mounts.has("ws")).toBe(true);

    // Parent dirty guard, conflict response, then successful merge (with expectedHead) + remountParent
    parentDirty = true;
    expect(await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "work" })).toEqual({ status: "parent_dirty", branch: "work", changesCount: 1 });
    parentDirty = false;
    mergeMode = "conflict";
    expect(await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "work", expectedHead: C_WORK_0 })).toMatchObject({ status: "conflict", paths: ["shared.txt"], mergeBase: C_WORK_0 });
    mergeMode = "merged";
    expect(await parentSbx.diffBranch({ ref: "sa-sub-c", from: C_WORK_0 })).toMatchObject({ from: C_WORK_0 });
    expect(await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "work", expectedHead: C_WORK_0 })).toMatchObject({ status: "merged", commit: C_MERGED_FINAL });
    expect(await parentSbx.mergeBranch({ fromBranch: "sa-sub-c", intoBranch: "work", expectedHead: C_MERGED_FINAL })).toMatchObject({ status: "merged", commit: C_MERGED_FINAL });
    expect(remountCalls.some(r => r.mountName === "ws" && r.branch === "work")).toBe(true);

    const adminWs = await createWorkspaceAdminApi({ sandbox: () => parentSbx }).summary();
    expect(adminWs.subMounts).toHaveLength(3);
    expect(unmountCalls.some(u => (u.mountName ?? "ws") === "ws")).toBe(false);
    expect(unmountCalls.some(u => u.mountName === forkA.mountName)).toBe(true);

    // branchBaseline({ mountKey: "sub:a", autoCommit: true }) commits ONLY sub:a mountName, never parent "ws"
    dirtyBranches.add("sa-sub-a");
    commitCalls.length = 0;
    const subBase = await parentSbx.branchBaseline({ mountKey: "sub:a", autoCommit: true, commitMessage: "sub checkpoint" });
    expect(subBase.branch).toBe("sa-sub-a");
    expect(commitCalls).toEqual([{ mountName: forkA.mountName!, msg: "sub checkpoint" }]);

    remountShouldFail = true;
    await expect((async () => await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "work" }))()).resolves.toMatchObject({
      status: "merged",
      commit: C_MERGED_FINAL,
      remounted: false,
      remountError: "remount_failed",
    });
    const hydratedAfterRemountFail = await runInDurableObject(parentSbx, inst =>
      (inst as unknown as { workspace: { isHydratedReady(): boolean } }).workspace.isHydratedReady(),
    );
    expect(hydratedAfterRemountFail).toBe(false);
    remountShouldFail = false;
    await expect((async () => await parentSbx.readFile("note.txt"))()).resolves.toBeDefined();

    await expect((async () => await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "feature-branch" }))()).rejects.toThrow("workspace_conflict");
    await expect((async () => await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "sn-sub-b" }))()).rejects.toThrow("readonly_workspace");
    for (targetStatus of [{ dirty: true }, { unhealthy: true }, { branchMoved: true }, { changesCount: 1 }]) {
      expect(await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "sa-sub-c" })).toMatchObject({ status: "parent_dirty" });
    }
    targetStatus = {};
    targetProbeFails = true;
    expect(await parentSbx.refreshBranchMount({ branch: "sa-sub-c" })).toMatchObject({ status: "failed" });
    targetProbeFails = false;
    const sourceHead = branchHeads["sa-sub-a"];
    advanceSourceOnMerge = true;
    expect(await parentSbx.mergeBranch({ fromBranch: "sa-sub-a", intoBranch: "sa-sub-c" })).toMatchObject({ sourceHead });
    expect(branchHeads["sa-sub-a"]).not.toBe(sourceHead);
    const { storeKey: expectedStoreKey } = await parentSbx.layerfsStoreIdentity();
    for (const [mountKey, branch] of [["sub:b", "sn-sub-b"], ["sub:c", "sa-sub-c"]] as const) {
      expect(await parentSbx.recoverDeadMountHoldersAndRemoveBranch({
        mountKey, branch, expectedStoreKey, ownerKind: "shared", discard: true, verifyPreRemove: { mode: "force" },
        ownerDeadProof: { taskNotRunning: true, noSiblingRefs: true },
      })).toMatchObject({ unmounted: true, branchRemoved: true });
    }
    expect(removedBranches).toContain("sn-sub-b");
    expect(removedBranches).toContain("sa-sub-c");
    expect(mounts.has("ws")).toBe(true);

    // Borrowed child SandboxDO purge & gc MUST NOT touch parent Store R2 objects
    await runInDurableObject(childSbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "tok",
        LAYERFS_SIGNING_KEY: "a".repeat(64),
        PUBLIC_ORIGIN: "https://joule.test",
      });
    });
    await childSbx.configureLayerfsBinding({
      storeKey: parentStoreKey,
      project: "workspace",
      branch: "sa-iso",
      stackId,
      branchId: deriveLayerfsBranchId(stackId, "sa-iso"),
      baselineCommit: C_WORK_0,
      role: "branch_rw",
      parentSandboxId: "sbx:parent",
    });
    await expect((async () => await childSbx.configureLayerfsBinding({
      storeKey: parentStoreKey,
      project: "workspace",
      branch: "sa-iso-bad",
      baselineCommit: `0x${C_WORK_0}`,
    }))()).rejects.toThrow("invalid_request");
    expect(await childSbx.gc({ dryRun: false })).toMatchObject({ scanned: 0, candidates: 0, deleted: 0, dryRun: false });
    await expect((async () => await childSbx.resetLayerfs())()).rejects.toThrow("cannot_reset_borrowed_store");
    await childSbx.purge();
    expect(await env.ASSETS.get(protectedR2Key)).not.toBeNull();
  });

  it("rotates store_epoch on resetLayerfs() and owning purge() while preserving r2:// and /scratch and blocking borrowed/in-use sandboxes", async () => {
    const sbx = env.SANDBOX.getByName("owner");
    const setupFailure = {
      failedStep: "branch", subStep: "branch_get", lastCompletedStep: "attach", errorClass: "cli_busy", cliCode: "Busy",
      exitCode: 125, ms: 12, steps: [{ step: "branch", status: "failed", ms: 12 }],
    };
    const mountedStoreKeys: string[] = [];
    const storeOpenKeys: string[] = [];
    const unmountEvents: Array<{ discard?: boolean }> = [];
    let containerRunning = false;
    let destroyCount = 0;

    const mockStore = {
      fetch: async (req: RequestInfo | URL) => {
        const u = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url);
        const m = /^\/stores\/([^/]+)\/v1\/open$/.exec(u.pathname);
        if (m) storeOpenKeys.push(m[1]!);
        if (u.pathname.endsWith("/v1/sync")) {
          return Response.json({
            reset_required: false,
            entries: [{ seq: 1, kind: "initialize_layerstack", payload: { layer_stack: { id: "31" + "cc".repeat(16), name: "workspace" } } }],
            has_more: false,
          });
        }
        if (u.pathname.endsWith("/v1/gc/run")) return new Response("gc_not_expected_on_reset", { status: 500 });
        return Response.json({ ok: true, incarnation: 1, head_seq: 1, snapshot_seq: null, compacted_seq: 0 });
      },
    } as unknown as Fetcher;

    const sbxId = await runInDurableObject(sbx, (inst, state) => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
        PUBLIC_ORIGIN: "https://test",
      });
      const internal = inst as unknown as {
        ready: boolean;
        client: unknown;
        workspace: { deps: Record<string, unknown> };
      };
      const fakeClient = {
        ...sandboxRuntimeFixture().client,
        layerfsMount: vi.fn(async (cfg: { storeKey: string }) => {
          mountedStoreKeys.push(cfg.storeKey);
          containerRunning = true;
          internal.ready = true;
          return { mounted: true as const, path: "/workspace" };
        }).mockRejectedValueOnce(new SandboxError("workspace_setup_failed", setupFailure)),
        layerfsUnmount: async (opts?: { discard?: boolean }) => {
          unmountEvents.push(opts ?? {});
          return { unmounted: true, stillMounted: false };
        },
        writeFile: async (_p: string, data: string | Uint8Array) => ({
          bytes: typeof data === "string" ? data.length : data.byteLength,
        }),
        layerfsCommit: async () => ({ status: "committed" as const, committed: true, commit: "12" + "aa".repeat(32) }),
        layerfsBranchStatus: async () => ({ project: "workspace", branch: "work", headCommit: "12" + "bb".repeat(32), baseLayer: null, mounted: true, dirty: false, changesCount: 0 }),
      };
      internal.client = fakeClient;
      internal.workspace.deps.runtime = fakeClient;
      internal.workspace.deps.runtimeReady = () => containerRunning;
      internal.workspace.deps.resetRuntime = async () => {
        const was = containerRunning;
        containerRunning = false;
        internal.ready = false;
        destroyCount += 1;
        return was;
      };
      internal.workspace.deps.warmContainerOnly = async () => {
        containerRunning = true;
        internal.ready = true;
      };
      // Verify workspace_config lazy column store_epoch exists with default 0
      const cols = state.storage.sql.exec<{ name: string }>("PRAGMA table_info(workspace_config)").toArray();
      expect(cols.some(c => c.name === "store_epoch")).toBe(true);
      return state.id.toString();
    });

    const httpEnv = {
      ...env,
      ADMIN_TOKEN: TOKEN,
      LAYERFS_STORE: mockStore,
      LAYERFS_STORE_TOKEN: "test-store-tok",
      LAYERFS_SIGNING_KEY: "test-signing-key",
      PUBLIC_ORIGIN: "https://test",
    };
    const adminLfs = (method: string, path: string, body?: unknown) => worker.fetch(new Request(`https://test${path}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), httpEnv);

    // 1. Calling /reset-layerfs on scratch mode returns 400 invalid_request
    const scratchReject = await adminLfs("POST", "/admin/threads/owner/workspace/reset-layerfs", {});
    expect(scratchReject.status).toBe(400);
    expect(await scratchReject.json()).toEqual({ error: "invalid_request" });

    // 2. Preserve r2:// persistent files and /scratch backup across resetLayerfs()
    await sbx.writeObject("home/export/keep.txt", "exported-content");
    await runInDurableObject(sbx, (_inst, state) => {
      const ws = (_inst as unknown as { workspace: { ensureTables(): void } }).workspace;
      ws.ensureTables();
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO workspace_scratch(id, record_json, signature, updated_at, expires_at) VALUES (1, ?, 'sig', 100, 9999999999999)",
        JSON.stringify({ id: "keep-scratch", dir: "/scratch", size: 42 }),
      );
    });

    expect((await sbx.setStorageMode("layerfs")).storage).toBe("layerfs");
    const epoch0Key = layerfsStoreKey(`workspace:${sbxId}`);
    expect(await sbx.layerfsSummary()).toMatchObject({ storeKey: epoch0Key, storeEpoch: 0 });
    expect((await sbx.layerfsSummary())?.borrowed).toBeUndefined();

    const adminApi = createWorkspaceAdminApi({ sandbox: () => sbx });
    await expect((async () => await sbx.writeFile("app.ts", "v1", "op-mount-busy"))()).rejects.toThrow("workspace_setup_failed");
    const failed = (await adminApi.summary()).layerfs;
    expect(failed?.lastColdStart).toMatchObject({ failedAt: "mount", setupFailure });
    expect(failed?.lastColdStartFailure).toEqual(failed?.lastColdStart);

    // Initialize epoch 0 store, seed stackIdCache, seed R2 pack + quota ledger, and cancel an op
    await sbx.writeFile("app.ts", "v1", "op-reset-reuse");
    const recovered = (await adminApi.summary()).layerfs;
    expect(recovered?.lastColdStart).toMatchObject({ operation: "write", commitStatus: "committed" });
    expect(recovered?.lastColdStart?.setupFailure).toBeUndefined();
    expect(recovered?.lastColdStartFailure).toEqual(failed?.lastColdStart);
    await runInDurableObject(sbx, inst => {
      (inst as unknown as { stackInfoCache: Map<string, { stackId: string; scopeId: string | null }> }).stackInfoCache.set(`${epoch0Key}:workspace`, {
        stackId: "31" + "cc".repeat(16),
        scopeId: "4f".repeat(32),
      });
    });
    expect(mountedStoreKeys).toEqual([epoch0Key]);
    const oldPackKey = `${layerfsR2Prefix(epoch0Key)}packs/old-v1`;
    await env.ASSETS.put(oldPackKey, new Uint8Array([1, 2, 3, 4, 5]));
    const oldQuota = env.LAYERFS_QUOTA.getByName(epoch0Key);
    const beforeResetQuota = await oldQuota.reconcile({ storeKey: epoch0Key, force: true });
    expect(beforeResetQuota.objects).toBe(1);
    expect(beforeResetQuota.bytes).toBe(5);
    await sbx.cancelOperations({ operationId: "op-cancelled-1" });

    // 3. Running or unreclaimed subagent referencing owner sandbox blocks reset-layerfs with 409 sandbox_in_use
    const ownerThread = env.THREAD.getByName("owner");
    await ownerThread.subagentList();
    const defId = defaultSandboxId("owner");
    const branchSubId = "33333333-3333-4333-8333-333333333333";
    await runInDurableObject(ownerThread, (_inst, state) => {
      state.storage.sql.exec(
        "INSERT INTO subagents (id, task, summary, created_at, status, identity_json, origin_json, timeout_ms, deadline) VALUES (?, 't', 's', 1, 'done', '{}', ?, 0, 0)",
        branchSubId, JSON.stringify({ capabilities: { coding: true, sandboxId: defId }, target: { kind: "private", id: "10000001" }, selfId: "1", scopeName: "owner" }),
      );
      state.storage.sql.exec(
        "INSERT INTO subagent_workspaces (subagent_id, parent_sandbox_id, mode, placement, storage_kind, project, branch, merge_status, reclaim_status, created_at, updated_at) VALUES (?, ?, 'branch', 'shared', 'layerfs', 'workspace', 'sa-busy', 'pending', 'active', 1, 1)",
        branchSubId, defId,
      );
    });
    const busyRes = await adminLfs("POST", "/admin/threads/owner/workspace/reset-layerfs", {});
    expect(busyRes.status).toBe(409);
    expect(await busyRes.json()).toEqual({ error: "sandbox_in_use" });

    await runInDurableObject(ownerThread, (_inst, state) => {
      state.storage.sql.exec("UPDATE subagent_workspaces SET reclaim_status='reclaimed' WHERE subagent_id=?", branchSubId);
    });

    // 4. Successful POST /reset-layerfs cleans old R2, marks quota purged, rotates storeKey, preserves r2:// & /scratch
    const destroyBefore = destroyCount;
    const resetRes = await adminLfs("POST", "/admin/threads/owner/workspace/reset-layerfs", {});
    expect(resetRes.status).toBe(200);
    const cleared = (await adminApi.summary()).layerfs;
    expect(cleared?.storeEpoch).toBe(1);
    expect(cleared?.lastColdStart).toBeUndefined();
    expect(cleared?.lastColdStartFailure).toBeUndefined();
    const epoch1Key = layerfsStoreKey(`workspace:${sbxId}:epoch:1`);
    expect(epoch1Key).not.toBe(epoch0Key);
    expect(await resetRes.json()).toEqual({
      reset: true,
      previousStoreKey: epoch0Key,
      storeKey: epoch1Key,
      storeEpoch: 1,
      deletedObjects: 1,
    });
    expect(unmountEvents.some(e => e.discard === true)).toBe(true);
    expect(destroyCount).toBeGreaterThan(destroyBefore);
    expect(await env.ASSETS.head(oldPackKey)).toBeNull();

    const afterResetQuota = await oldQuota.summary({ storeKey: epoch0Key, maxBytes: 1024 * 1024, skipAutoReconcile: true });
    expect(afterResetQuota.status).toBe("ready");
    expect(afterResetQuota.objects).toBe(0);
    expect(afterResetQuota.bytes).toBe(0);
    expect(afterResetQuota.generation).toBeGreaterThanOrEqual(1);
    expect(afterResetQuota.metrics.deleteRequests).toBeGreaterThanOrEqual(1);

    // Persistent r2:// and /scratch backup are preserved; ops/cancelled/timing/initialized/stackIdCache are cleared
    expect(new TextDecoder().decode(await sbx.readObject("home/export/keep.txt"))).toBe("exported-content");
    expect((await sbx.scratchStatus()).hasBackup).toBe(true);
    await runInDurableObject(sbx, (inst, state) => {
      const host = inst as unknown as {
        layerfsInitializedFlag: boolean;
        stackInfoCache: Map<string, { stackId: string; scopeId: string | null }>;
        workspace: { hasPriorCommittedOps(): boolean };
      };
      expect(host.layerfsInitializedFlag).toBe(false);
      expect(host.stackInfoCache.size).toBe(0);
      expect(host.workspace.hasPriorCommittedOps()).toBe(false);
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM workspace_cancelled_ops").one().n).toBe(0);
    });

    // 5. Eviction & restart preserves store_epoch=1; subsequent write mounts brand-new storeKey (even reusing old operationId)
    await evictDurableObject(sbx);
    await runInDurableObject(sbx, (inst, state) => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
        PUBLIC_ORIGIN: "https://test",
      });
      const internal = inst as unknown as { ready: boolean; client: unknown; workspace: { deps: Record<string, unknown> } };
      const fakeClient = {
        ...sandboxRuntimeFixture().client,
        layerfsMount: async (cfg: { storeKey: string }) => {
          mountedStoreKeys.push(cfg.storeKey);
          containerRunning = true;
          internal.ready = true;
          return { mounted: true as const, path: "/workspace" };
        },
        layerfsUnmount: async (opts?: { discard?: boolean }) => {
          unmountEvents.push(opts ?? {});
          return { unmounted: true, stillMounted: false };
        },
        writeFile: async (_p: string, data: string | Uint8Array) => ({
          bytes: typeof data === "string" ? data.length : data.byteLength,
        }),
        layerfsCommit: async () => ({ status: "committed" as const, committed: true, commit: "12" + "cc".repeat(32) }),
        layerfsBranchStatus: async () => ({ project: "workspace", branch: "work", headCommit: "12" + "cc".repeat(32), baseLayer: null, mounted: true, dirty: false, changesCount: 0 }),
      };
      internal.client = fakeClient;
      internal.workspace.deps.runtime = fakeClient;
      internal.workspace.deps.runtimeReady = () => containerRunning;
      internal.workspace.deps.resetRuntime = async () => {
        containerRunning = false;
        internal.ready = false;
        return false;
      };
      expect(state.storage.sql.exec<{ store_epoch: number }>("SELECT store_epoch FROM workspace_config WHERE id=1").one().store_epoch).toBe(1);
    });
    expect(await sbx.layerfsSummary()).toMatchObject({ storeKey: epoch1Key, storeEpoch: 1, objects: 0, bytes: 0 });
    await sbx.writeFile("app.ts", "v2", "op-reset-reuse");
    expect((await sbx.branchBaseline()).storeKey).toBe(epoch1Key);
    expect(mountedStoreKeys).toEqual([epoch0Key, epoch1Key]);
    expect(storeOpenKeys).toEqual([epoch1Key]);

    // 6. Borrowed child resource rejects HTTP POST /reset-layerfs with 400 and never rotates parent store
    const borrowedRes = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create("owner", "op-borrowed-reset", {
      label: "borrowed-child",
      storage: "layerfs",
      parentSandboxId: defId,
      branch: "sa-child",
    });
    const borrowedStub = env.SANDBOX.getByName(borrowedRes.name);
    await runInDurableObject(borrowedStub, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
      });
    });
    await borrowedStub.configureLayerfsBinding({
      storeKey: epoch1Key,
      project: "workspace",
      branch: "sa-child",
      stackId: "31" + "bb".repeat(16),
      role: "branch_rw",
      parentSandboxId: defId,
    });
    expect(await borrowedStub.layerfsSummary()).toMatchObject({ storeKey: epoch1Key, borrowed: true });
    const borrowedReject = await adminLfs("POST", `/admin/threads/owner/workspace/reset-layerfs?sandboxId=${encodeURIComponent(borrowedRes.id)}`, {});
    expect(borrowedReject.status).toBe(400);
    expect(await borrowedReject.json()).toEqual({ error: "cannot_reset_borrowed_store" });
    expect((await sbx.layerfsSummary())?.storeKey).toBe(epoch1Key);
    expect((await sbx.layerfsSummary())?.storeEpoch).toBe(1);

    // 7. Owning purge() clears stackIdCache and rotates store_epoch from 1 -> 2 after cleaning epoch1 R2
    await env.ASSETS.put(`${layerfsR2Prefix(epoch1Key)}packs/e1`, new Uint8Array([9]));
    await sbx.purge();
    const epoch2Key = layerfsStoreKey(`workspace:${sbxId}:epoch:2`);
    expect(await env.ASSETS.head(`${layerfsR2Prefix(epoch1Key)}packs/e1`)).toBeNull();
    expect(await sbx.layerfsSummary()).toMatchObject({ storeKey: epoch2Key, storeEpoch: 2, objects: 0, bytes: 0 });
    await runInDurableObject(sbx, inst => {
      expect((inst as unknown as { stackInfoCache: Map<string, { stackId: string; scopeId: string | null }> }).stackInfoCache.size).toBe(0);
    });
  });

  it("supports scratchInstance cold-restart spec selection, inlineCommit dual-call fallback with immediate ops-settings cache invalidation across isolated pools, unified scratch timing, and ?stats=1 diagnostics", async () => {
    resetDiagRateLimiterForTest();
    const encoder = new TextEncoder();
    const lfsEnv = {
      ...env,
      ADMIN_TOKEN: TOKEN,
      PUBLIC_ORIGIN: "https://joule.test",
      LAYERFS_STORE: { async fetch() { return Response.json({ ok: true }); } } as never,
      LAYERFS_STORE_TOKEN: "test-store-tok",
      LAYERFS_SIGNING_KEY: "test-signing-key",
    };
    const adminOpsFetch = (method: string, path: string, body?: unknown) => worker.fetch(new Request(`https://joule.test${path}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), lfsEnv);

    const makeMockSandbox = (storageMode: "scratch" | "layerfs") => {
      let running = false;
      const startedInstances: Array<string | undefined> = [];
      const containerActions: Array<{ action: string; hasCommitMessage: boolean }> = [];
      let resolveMonitor: ((code?: unknown) => void) | null = null;
      const root = storageMode === "layerfs" ? "/workspace" : "/scratch";
      const fileMap = new Map<string, string>();

      const fakeContainer = {
        images: { sandbox: "img-scratch", sandbox_layerfs: "img-layerfs" },
        get running() { return running; },
        start(opts?: { instance?: string }) {
          running = true;
          startedInstances.push(opts?.instance);
        },
        monitor() {
          return new Promise(resolve => { resolveMonitor = resolve; });
        },
        async setInactivityTimeout() {},
        async destroy() {
          running = false;
          resolveMonitor?.(0);
          resolveMonitor = null;
        },
        async exec(cmd: string[], opts?: { stdin?: unknown }) {
          const action = String(cmd.at(-1) ?? "");
          const inp = await new Response(opts?.stdin as ReadableStream).json() as { timing?: boolean; commitMessage?: string; command?: string };
          containerActions.push({ action, hasCommitMessage: Boolean(inp.commitMessage) });
          let payload: unknown;
          if (action === "exec") {
            const resources = {
              capturedAt: 1_700_000_000_000,
              cgroupMemoryBytes: 64 * 1024 * 1024,
              cgroupMemoryPeakBytes: 96 * 1024 * 1024,
              cgroupMemoryLimitBytes: startedInstances.at(-1) === "basic" ? 1024 * 1024 * 1024 : 256 * 1024 * 1024,
              ...(storageMode === "layerfs" ? { daemonPid: 42, daemonRssKb: 16384 } : {}),
            };
            payload = {
              stdout: "ok\n",
              stderr: "",
              code: 0,
              timedOut: false,
              truncated: false,
              ...(storageMode === "scratch" ? {
                scratch: { empty: false, signature: sha256Hex(inp.command ?? "ok"), totalBytes: 12, fileCount: 1, overLimit: false },
              } : {}),
              ...(inp.timing ? { timing: { helperMs: 4, startupMs: 1.5, commandMs: 2, ...(inp.commitMessage ? {} : { resources }) } } : {}),
              ...(storageMode === "layerfs" && inp.commitMessage ? {
                layerfsCommit: {
                  status: "unchanged",
                  committed: false,
                  commit: "base-0",
                  ...(inp.timing ? { timing: { helperMs: 10, cliMs: 8, cliSteps: { dispatchMs: 1, storeOpenMs: 2, commitRpcMs: 4, closeSessionsMs: 1 }, resources } } : {}),
                },
              } : {}),
            };
          } else if (action === "layerfsCommit") {
            payload = {
              status: "committed",
              committed: true,
              commit: "c-dual-1",
              ...(inp.timing ? {
                timing: {
                  helperMs: 14,
                  cliMs: 11,
                  startupMs: 2,
                  cliSteps: { dispatchMs: 1, storeOpenMs: 3, commitRpcMs: 5, closeSessionsMs: 2 },
                  resources: { capturedAt: 1_700_000_000_100, cgroupMemoryBytes: 80 * 1024 * 1024, daemonPid: 42, daemonRssKb: 18432 },
                },
              } : {}),
            };
          } else if (action === "layerfsMount") {
            payload = { mounted: true, path: "/workspace", ...(inp.timing ? { timing: { ms: 25, startupMs: 2, steps: [] } } : {}) };
          } else if (action === "sandboxStats") {
            payload = {
              stats: { daemonPid: 42, poolVacant: 6, poolRunning: 1, reservedVacant: 2, reservedRunning: 0, overlayBytes: 4096, sampledAt: 1_700_000_000_200 },
              resources: { capturedAt: 1_700_000_000_200, cgroupMemoryBytes: 82 * 1024 * 1024, daemonPid: 42, daemonRssKb: 18432 },
            };
          } else {
            payload = { unmounted: true };
          }
          return {
            stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
            async output() { return { stdout: await new Blob([JSON.stringify(payload)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; },
          };
        },
      };

      const mockFiles: NativeFiles = {
        readFile: vi.fn(async p => new Response(encoder.encode(fileMap.get(p) ?? ""))),
        writeFile: vi.fn(async (p, v) => { fileMap.set(p, typeof v === "string" ? v : new TextDecoder().decode(v)); }),
        stat: vi.fn(async () => ({ type: "file" as const, size: 2n, mode: 420, uid: 1000, gid: 1000, accessedAt: new Date(), modifiedAt: new Date(), changedAt: new Date() })),
        mkdir: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
      };

      return { fakeContainer, mockFiles, root, startedInstances, containerActions };
    };

    const wireSandbox = async (stub: DurableObjectStub<SandboxDO>, mock: ReturnType<typeof makeMockSandbox>, storageMode: "scratch" | "layerfs") => {
      await runInDurableObject(stub, inst => {
        Object.assign((inst as unknown as { env: Record<string, unknown> }).env, lfsEnv);
        Object.defineProperty((inst as unknown as { ctx: DurableObjectState }).ctx, "container", { configurable: true, get: () => mock.fakeContainer });
        const client = nativeSandboxClient({
          container: () => (inst as unknown as { startRuntime(): Promise<Container> }).startRuntime(),
          files: () => mock.mockFiles,
          workspaceRoot: () => mock.root,
          ...(storageMode === "scratch" ? {
            scratchBackup: async () => ({
              backup: async () => ({ id: "bak-1", dir: "/scratch", size: 16, sha256: sha256Hex("bak"), format: "tar+zstd/1" as const }),
              restore: async () => {},
            }),
          } : {}),
        });
        Object.assign(inst as unknown as { client: typeof client }, { client });
        const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
        Object.assign(wsDeps, { runtime: client });
      });
    };

    // 1. owner scratch defaults to "lite", collects scratch warm breakdown/resources, then switches to "basic" after cold restart
    const ownerSbx = env.SANDBOX.getByName("owner");
    const scratchMock = makeMockSandbox("scratch");
    await wireSandbox(ownerSbx, scratchMock, "scratch");

    expect((await ownerSbx.run({ operationId: "sc-cold-1", operation: { kind: "exec", command: "echo hi" } })).status).toBe("committed");
    expect(scratchMock.startedInstances).toEqual(["lite"]);
    expect((await ownerSbx.run({ operationId: "sc-warm-1", operation: { kind: "exec", command: "echo hi" } })).status).toBe("committed");

    const scratchSummaryRes = await adminOpsFetch("GET", "/admin/threads/owner/workspace");
    expect(scratchSummaryRes.status).toBe(200);
    const scratchSummary = await scratchSummaryRes.json() as {
      layerfs: unknown;
      instance?: { active: string | null; configured: string; configuredScratch: string; inlineCommit: boolean; restartRequired: boolean };
      resources?: { cgroupMemoryBytes?: number; cgroupMemoryLimitBytes?: number };
      scratch: { lastColdStart?: { operation: string; commitStatus: string }; warm?: { totalOps: number; byOperation: { exec?: { breakdown: { cgroupMemKb?: { p50: number } } } } } };
    };
    expect(scratchSummary.layerfs).toBeNull();
    expect(scratchSummary.instance).toEqual({ active: "lite", configured: "lite", configuredScratch: "lite", inlineCommit: true, restartRequired: false });
    expect(scratchSummary.resources?.cgroupMemoryLimitBytes).toBe(256 * 1024 * 1024);
    expect(scratchSummary.scratch.lastColdStart?.operation).toBe("exec");
    expect(scratchSummary.scratch.warm?.totalOps).toBe(1);
    expect(scratchSummary.scratch.warm?.byOperation.exec?.breakdown.cgroupMemKb?.p50).toBe(64 * 1024);

    // Switch scratchInstance to "basic" while running -> marks restartRequired without killing active container
    const opsSnap1 = await (await adminOpsFetch("GET", "/admin/ops-settings")).json() as { revision: string; value: Record<string, unknown> & { sandbox: Record<string, unknown> } };
    const putBasic = await adminOpsFetch("PUT", "/admin/ops-settings", {
      expected: opsSnap1.revision,
      value: { ...opsSnap1.value, sandbox: { ...opsSnap1.value.sandbox, scratchInstance: "basic", inlineCommit: true } },
    });
    expect(putBasic.status).toBe(200);
    const pendingRestart = await (await adminOpsFetch("GET", "/admin/threads/owner/workspace")).json() as {
      instance?: { active: string | null; configured: string; restartRequired: boolean };
    };
    expect(pendingRestart.instance).toMatchObject({ active: "lite", configured: "basic", restartRequired: true });

    await ownerSbx.resetRuntime();
    expect((await ownerSbx.run({ operationId: "sc-cold-2", operation: { kind: "exec", command: "echo basic" } })).status).toBe("committed");
    expect(scratchMock.startedInstances).toEqual(["lite", "basic"]);
    const afterBasicRestart = await (await adminOpsFetch("GET", "/admin/threads/owner/workspace")).json() as {
      instance?: { active: string | null; configured: string; restartRequired: boolean };
      resources?: { cgroupMemoryLimitBytes?: number };
    };
    expect(afterBasicRestart.instance).toMatchObject({ active: "basic", configured: "basic", restartRequired: false });
    expect(afterBasicRestart.resources?.cgroupMemoryLimitBytes).toBe(1024 * 1024 * 1024);

    // 2. Isolated LayerFS pool runs single-call inline by default, then PUT /admin/ops-settings immediately invalidates its cache and flips to dual-call
    const createdLfsRes = await adminOpsFetch("POST", "/admin/threads/owner/workspace/resources", { label: "ab-iso", storage: "layerfs" });
    expect(createdLfsRes.status).toBe(201);
    const createdLfs = await createdLfsRes.json() as { id: string; name: string };
    const isoSbx = env.SANDBOX.getByName(createdLfs.name);
    const lfsMock = makeMockSandbox("layerfs");
    await wireSandbox(isoSbx, lfsMock, "layerfs");

    expect((await isoSbx.run({ operationId: "lfs-inline-cold", operation: { kind: "exec", command: "ls" } })).status).toBe("committed");
    expect((await isoSbx.run({ operationId: "lfs-inline-warm", operation: { kind: "exec", command: "pwd" } })).status).toBe("committed");
    expect(lfsMock.startedInstances).toEqual(["basic"]);
    expect(lfsMock.containerActions).toEqual([
      { action: "layerfsMount", hasCommitMessage: false },
      { action: "exec", hasCommitMessage: true },
      { action: "exec", hasCommitMessage: true },
    ]);

    const opsSnap2 = await (await adminOpsFetch("GET", "/admin/ops-settings")).json() as { revision: string; value: Record<string, unknown> & { sandbox: Record<string, unknown> } };
    const putDual = await adminOpsFetch("PUT", "/admin/ops-settings", {
      expected: opsSnap2.revision,
      value: { ...opsSnap2.value, sandbox: { ...opsSnap2.value.sandbox, inlineCommit: false } },
    });
    expect(putDual.status).toBe(200);

    // Immediately executes WITHOUT waiting for POLICY_CACHE_MS and without manual invalidateLifecyclePolicy()
    expect((await isoSbx.run({ operationId: "lfs-dual-warm", operation: { kind: "exec", command: "pwd" } })).status).toBe("committed");
    expect(lfsMock.containerActions.slice(3)).toEqual([
      { action: "exec", hasCommitMessage: false },
      { action: "layerfsCommit", hasCommitMessage: false },
    ]);

    const lfsStatsRes = await adminOpsFetch("GET", `/admin/threads/owner/workspace?sandboxId=${encodeURIComponent(createdLfs.id)}&stats=1`);
    expect(lfsStatsRes.status).toBe(200);
    const lfsStats = await lfsStatsRes.json() as {
      instance?: { active: string | null; configured: string; inlineCommit: boolean; restartRequired: boolean };
      daemonStats?: { daemonPid?: number; poolVacant?: number; overlayBytes?: number };
      resources?: { daemonPid?: number; daemonRssKb?: number };
      layerfs?: { warm?: { commitModes?: { inline: number; separate: number; skipped: number }; byOperation: { exec?: { breakdown: { commitRpcMs?: { p50: number }; storeOpenMs?: { p50: number } } } } } };
    };
    expect(lfsStats.instance).toEqual({ active: "basic", configured: "basic", configuredScratch: "basic", inlineCommit: false, restartRequired: false });
    expect(lfsStats.daemonStats).toMatchObject({ daemonPid: 42, poolVacant: 6, poolRunning: 1, overlayBytes: 4096 });
    expect(lfsStats.resources).toMatchObject({ daemonPid: 42, daemonRssKb: 18432 });
    expect(lfsStats.layerfs?.warm?.commitModes).toEqual({ inline: 1, separate: 1, skipped: 0 });
    expect(lfsStats.layerfs?.warm?.byOperation.exec?.breakdown.storeOpenMs?.p50).toBeTypeOf("number");
    expect(lfsStats.layerfs?.warm?.byOperation.exec?.breakdown.commitRpcMs?.p50).toBeTypeOf("number");
  });

});
