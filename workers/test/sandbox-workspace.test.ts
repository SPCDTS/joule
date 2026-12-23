import { createHash, createHmac } from "node:crypto";
import { createExecutionContext, env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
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
  await reset();
  vi.restoreAllMocks();
});

const encoder = new TextEncoder();
const fixtureSandbox = () => env.SANDBOX.getByName("workspace-fixture");
type MountLockHost = { wrapClientMountLock(client: SandboxClient): SandboxClient };
const adminFetch = (method: string, path: string, body?: unknown) => worker.fetch(new Request(`https://test${path}`, {
  method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
}), { ...env, ADMIN_TOKEN: TOKEN });

describe("sandbox native client, workspace persistence, r2:// and admin API", () => {
  it.each([false, true])("父工作区并发核验只统计历史队列等待，容器运行状态为 %s", async running => {
    await runInDurableObject(fixtureSandbox(), async (inst, state) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      Object.defineProperty(state, "container", { configurable: true, value: { running } });
      const { client, workspace } = inst as unknown as { client: SandboxClient; workspace: WorkspaceManager };
      Object.assign(inst, { isContainerReady: () => true, storeCredsExpiresAt: now + 120_000 });
      workspace.markHydrated();
      vi.spyOn(client, "layerfsBranchInspect").mockImplementation(async ({ project = "workspace", branch }) => {
        now += 4;
        return { project, branch, exists: false };
      });
      const verify = (id: string) => inst.verifyBranchMergedInto({ fromBranch: `sa-${id}`, intoBranch: `target-${id}` });
      const [first, second] = await Promise.all([verify("a"), verify("b")]);
      expect(first).toMatchObject({ branchMissing: true, historyQueueWaitMs: 0 });
      expect(second).toMatchObject({ branchMissing: true, historyQueueWaitMs: 8 });
      expect((await verify("c")).historyQueueWaitMs).toBe(0);
    });
  });

  it("区分挂载锁排队和执行耗时，失败后仍计时并释放锁", async () => {
    const sbx = fixtureSandbox();
    await runInDurableObject(sbx, async (inst, state) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const config = { storeKey: "private-store", timing: true } as LayerfsMountConfig;
      const steps = [{ name: "attach" as const, ms: 2, spans: [] }];
      const client = (inst as unknown as MountLockHost).wrapClientMountLock({
        ...sandboxRuntimeFixture().client,
        async layerfsMount() {
          now += 7;
          return { mounted: true, path: "/private", timing: { ms: 5, steps } };
        },
        async layerfsRemount() {
          now += 4;
          return { mounted: true, path: "/private", timing: { ms: 3, steps } };
        },
        async layerfsUnmount() {
          now += 6;
          throw new Error("busy");
        },
      });
      const first = client.layerfsMount!(config);
      const failed = expect(client.layerfsUnmount!()).rejects.toThrow("busy");
      const next = client.layerfsRemount!(config);
      now += 10;
      expect((await first).timing).toMatchObject({ mountLockQueuedAhead: 0, mountLockWaitMs: 0, mountLockHoldMs: 7, ms: 5, steps });
      await failed;
      expect((await next).timing).toMatchObject({ mountLockQueuedAhead: 2, mountLockWaitMs: 23, mountLockHoldMs: 4, ms: 3, steps });
      const reads = await Promise.all(Array.from({ length: 4 }, (_, index) => {
        const branch = `sa-${index}`;
        const workspace = new WorkspaceManager({
          workspace: branch, opNamespace: branch, runtime: client, bucket: env.ASSETS, storage: state.storage,
          storageMode: () => "layerfs", runtimeReady: () => false, resetRuntime: async () => false,
          layerfsConfig: async () => ({ ...config, branch }), timingTableEnabled: false,
        });
        return workspace.runWithTiming({ operationId: branch, operation: { kind: "read", path: "file.txt" } });
      }));
      expect(reads.map(r => r.timing.queueMs)).toEqual([0, 0, 0, 0]);
      expect(reads.map(r => r.timing.mountLockWaitMs)).toEqual([0, 7, 14, 21]);
      expect(reads[3].timing).toMatchObject({ mountLockQueuedAhead: 3, mountLockHoldMs: 7, helperMs: 5, steps });
      const stats = (await inst.timingSummary()).containerMountLock;
      expect(stats).toMatchObject({
        mount: { mountLockCount: 5, mountLockContendedCount: 3, maxMountLockWaitMs: 21, avgMountLockHoldMs: 7 },
        unmount: { mountLockCount: 1, mountLockContendedCount: 1, maxMountLockWaitMs: 17, avgMountLockHoldMs: 6 },
        remount: { mountLockCount: 1, mountLockContendedCount: 1, maxMountLockWaitMs: 23, avgHelperMs: 3, avgStepMs: { attach: 2 } },
      });
      expect(JSON.stringify(stats)).not.toContain("private");
    });
  });

  it("validates sandboxPath boundaries and native Container/Files UTF-8 + editFile BOM/CRLF semantics", async () => {
    expect(sandboxPath("a/b.py")).toBe("/scratch/a/b.py");
    expect(sandboxPath("/scratch/../out/a.py")).toBe("/out/a.py");
    for (const bad of ["../etc/passwd", "/work/a.py", "/tmp/cache", "/"]) expect(() => sandboxPath(bad)).toThrow("path_denied");
    expect(() => sandboxPath("a\0b")).toThrow("invalid_request");

    const contents = new Map<string, Uint8Array>(), dirs = new Set(["/scratch", "/out"]);
    const missing = (p: string) => Object.assign(new Error("missing"), { name: "SandboxFileError", code: "ENOENT", operation: "stat", path: p, detail: "missing" });
    const container: NativeContainer = {
      async exec(cmd, opts) {
        const inp = await new Response(opts?.stdin as ReadableStream).json() as { path?: string };
        const res = cmd.at(-1) === "exec" ? { stdout: "ok\n", stderr: "", code: 0, timedOut: false, truncated: false }
          : inp.path?.startsWith("/scratch/escape") ? { error: "path_denied" } : inp.path;
        return { stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
          async output() { return { stdout: await new Blob([JSON.stringify(res)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; } };
      },
    };
    const files: NativeFiles = {
      readFile: vi.fn(async p => { const b = contents.get(p); if (!b) throw missing(p); return new Response(b); }),
      writeFile: vi.fn(async (p, v) => {
        const b = typeof v === "string" ? encoder.encode(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(await new Response(v).arrayBuffer());
        contents.set(p, new Uint8Array(b));
      }),
      stat: vi.fn(async p => {
        const b = contents.get(p); if (!b && !dirs.has(p)) throw missing(p);
        return { type: dirs.has(p) ? "directory" as const : "file" as const, size: BigInt(b?.byteLength ?? 0), mode: 420, uid: 1000, gid: 1000, accessedAt: new Date(), modifiedAt: new Date(), changedAt: new Date() };
      }),
      mkdir: vi.fn(async p => { dirs.add(p); }),
      remove: vi.fn(async () => {}),
    };
    const client = nativeSandboxClient({ container: async () => container, files: () => files });
    const slice = new Uint8Array([10, 0, 255, 128, 20]).subarray(1, 4);
    expect(await client.writeFile(".codemode/out/img.bin", slice)).toEqual({ bytes: 3 });
    expect(await client.readBlob(".codemode/out/img.bin")).toEqual(new Uint8Array([0, 255, 128]));

    contents.set("/scratch/a.md", encoder.encode("\uFEFF中文 alpha beta gamma beta\r\n第二行\r\n"));
    expect(await client.editFile("a.md", [{ oldText: "alpha", newText: "甲" }, { oldText: "gamma", newText: "丙" }])).toEqual({ replaced: 2 });
    expect(new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }).decode(contents.get("/scratch/a.md"))).toBe("\uFEFF中文 甲 beta 丙 beta\r\n第二行\r\n");
    await expect(client.editFile("a.md", [{ oldText: "beta", newText: "乙" }])).rejects.toThrow("edit_ambiguous");
    await expect(client.editFile("a.md", [{ oldText: "甲 beta", newText: "1" }, { oldText: "beta 丙", newText: "2" }])).rejects.toThrow("edit_overlap");
    await expect(client.readFile("missing.txt")).rejects.toThrow("not_found");
  });

  it("handles ObjectFiles TTL GC, WorkspaceManager idempotency/unknown recovery, and /admin/threads/:key/workspace API", async () => {
    const now = Date.now(), old = now - 8 * 86_400_000;
    const ownerFiles = new ObjectFiles(env.ASSETS, "owner"), childFiles = new ObjectFiles(env.ASSETS, "child");
    const tmp = temporaryFileRef("attachments/m.csv", old), oldOut = childFiles.outputPrefix("r", old) + "/o.txt";
    const freshOut = childFiles.outputPrefix("r", now) + "/o.txt";
    await ownerFiles.write(tmp, "old"); await childFiles.write(oldOut, "old");
    await childFiles.write(freshOut, "fresh"); await ownerFiles.write(persistentFileKey("attachments/m.csv"), "saved");
    expect(() => persistentFileKey(tmp)).toThrow("invalid_request");
    await cleanupTemporaryObjects(env.ASSETS, now);
    await expect(ownerFiles.read(tmp)).rejects.toThrow("not_found");
    await expect(childFiles.read(oldOut)).rejects.toThrow("not_found");
    expect(new TextDecoder().decode(await ownerFiles.read("attachments/m.csv"))).toBe("saved");
    expect(new TextDecoder().decode(await childFiles.read(freshOut))).toBe("fresh");

    const sbx = env.SANDBOX.getByName("owner");
    await sbx.writeObject("docs/spec.txt", "规范正文");
    const api = createWorkspaceAdminApi({ sandbox: () => sbx });
    expect((await api.summary()).objects.files.map(f => f.key)).toEqual(["docs/spec.txt"]);
    expect((await (await adminFetch("GET", "/admin/threads/owner/workspace/file?key=docs%2Fspec.txt")).text())).toBe("规范正文");
    expect((await adminFetch("DELETE", "/admin/threads/owner/workspace/file?key=docs%2Fspec.txt")).status).toBe(200);
    expect((await adminFetch("GET", "/admin/threads/owner/workspace/file?key=docs%2Fspec.txt")).status).toBe(404);

    // WorkspaceManager operation_conflict & unknown recovery without re-executing
    await runInDurableObject(fixtureSandbox(), async (_i, state) => {
      const host = sandboxRuntimeFixture();
      const mgr = new WorkspaceManager({ workspace: "ws:test", bucket: env.ASSETS, storage: state.storage, runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready });
      const execOp = { operationId: "e1", operation: { kind: "exec" as const, command: "create binary" } };
      const res = await mgr.run(execOp);
      expect(res.status).toBe("committed");
      expect(await mgr.run(execOp)).toEqual(res);
      expect(host.executions()).toBe(1);
      await expect(mgr.run({ ...execOp, operation: { kind: "exec", command: "other" } })).rejects.toThrow("operation_conflict");
      expect((await mgr.readBlob("binary.bin")).bytes).toEqual(new Uint8Array([0, 255, 1]));

      host.fail();
      const mgr2 = new WorkspaceManager({ workspace: "ws:u", bucket: env.ASSETS, storage: state.storage, runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready });
      expect((await mgr2.run({ operationId: "uncertain", operation: { kind: "exec", command: "side" } })).status).toBe("unknown");
      expect((await mgr2.run({ operationId: "uncertain", operation: { kind: "exec", command: "side" } })).status).toBe("unknown");
      expect(host.executions()).toBe(2);
    });

    // SandboxDO /scratch backup + restore + outFiles export + alarm TTL GC + CloudflareWorkspaceResourcesDO legacy filter
    let outCleared = false, restoredBackupId = "";
    const outPayload = new TextEncoder().encode("out-report");
    await runInDurableObject(sbx, async (inst, state) => {
      const ws = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace;
      const client = sandboxRuntimeFixture().client;
      Object.assign(client, {
        scratchFingerprint: async () => ({ empty: false, signature: "sig-1", totalBytes: 128, fileCount: 1 }),
        backupScratch: async () => ({ id: "backup-1", dir: "/scratch", size: 128 } as never),
        restoreScratch: async (r: { id: string }) => { restoredBackupId = r.id; },
        readOutBlob: async () => outPayload,
        clearOut: async () => { outCleared = true; },
        exec: async () => ({ stdout: "exported", stderr: "", code: 0, timedOut: false, truncated: false,
          outFiles: [{ path: "result.txt", bytes: outPayload.byteLength, sha256: sha256Hex(outPayload) }],
          scratch: { empty: false, signature: "sig-1", totalBytes: 128, fileCount: 1 } }),
      });
      Object.assign(ws.deps, { runtime: client, runtimeReady: () => true, resetRuntime: async () => true });
      const runOut = await inst.run({ operationId: "exec-with-out", operation: { kind: "exec", command: "build" } });
      expect(runOut.status).toBe("committed");
      expect(outCleared).toBe(true);
      if (runOut.status === "committed" && "outputs" in runOut.result && runOut.result.outputs?.[0]) {
        expect(new TextDecoder().decode(await inst.readObject(runOut.result.outputs[0].path))).toBe("out-report");
      }
      expect((await inst.scratchStatus()).hasBackup).toBe(true);

      // Force resetRuntime + subsequent real DO eviction restores /scratch backup cleanly
      await inst.resetRuntime();
      await inst.run({ operationId: "read-triggers-restore", operation: { kind: "read", path: "a.txt" } });
      expect(restoredBackupId).toBe("backup-1");
    });

    await evictDurableObject(sbx);
    let evictedRestoreId = "";
    await runInDurableObject(sbx, async (inst, state) => {
      const ws = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace;
      const client = sandboxRuntimeFixture().client;
      Object.assign(client, { restoreScratch: async (r: { id: string }) => { evictedRestoreId = r.id; } });
      Object.assign(ws.deps, { runtime: client, runtimeReady: () => false, resetRuntime: async () => true });
      await inst.run({ operationId: "after-eviction-read", operation: { kind: "read", path: "a.txt" } });
      expect(evictedRestoreId).toBe("backup-1");

      // Expire scratch backup and trigger SandboxDO.alarm()
      state.storage.sql.exec("UPDATE workspace_scratch SET expires_at=1 WHERE id=1");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(sbx)).toBe(true);
    expect((await sbx.scratchStatus()).hasBackup).toBe(false);

    // CloudflareWorkspaceResourcesDO ignores legacy/corrupted records
    const resDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    await runInDurableObject(resDo, async (_i, state) => {
      await state.storage.put("resource:legacy-bad", { kind: "ready", resource: { id: "bad-id" } });
      await state.storage.put("resource:preparing-skip", { kind: "preparing", resource: { id: "sbx:" + "b".repeat(64), owner: "owner", createdAt: 1, kind: "cloudflare", providerId: "cloudflare", name: "n" } });
    });
    const listRes = await resDo.list("owner");
    expect(listRes.resources.every(r => r.id.startsWith("sbx:"))).toBe(true);
    expect(listRes.resources.some(r => r.id === "sbx:" + "b".repeat(64))).toBe(false);
  });

  it("isolates owner coding from non-owner private chats, keeps r2:// off Linux runtime, and bridges child r2 resources", async () => {
    const scope = "private:10000003";
    const sbx = env.SANDBOX.getByName("owner");
    const host = sandboxRuntimeFixture();
    await runInDurableObject(sbx, inst => {
      Object.assign((inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, { runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready });
    });
    const res = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create("owner", "r2-src", {});
    await env.SANDBOX.getByName(res.name).writeObject("reports/a.txt", "子资源对象");
    const writeSpy = vi.spyOn(host.client, "writeFile");

    const seen = scriptedModel([
      { name: "codemode", args: { code: `text(await tools.write({path:"r2://reports/a.txt",content:"独立对象"})); text(await tools.file_copy({fromSandboxId:${JSON.stringify(res.id)},from:"r2://reports/a.txt",to:"/scratch/local.txt"}));` } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.read({workspace:"qq:group:200000001",path:"r2://shared.txt"})))' } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'let out = ""; try { out += JSON.stringify(await tools.read({path:"r2://reports/a.txt"})); } catch (e) { out += "rerr:" + String(e); } out += "|" + JSON.stringify(await tools.write({path:"r2://trial.txt",content:"私聊文件"})); text(out);' } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'try { text(await tools.write({path:"r2://blocked.txt",content:"禁用"})); } catch (e) { text(String(e)); }' } },
      { name: "sendIM", args: { attachments: [{ path: "r2://trial.txt" }], final: true } },
    ]);

    const owner = env.THREAD.getByName("owner");
    await env.SANDBOX.getByName("group:200000001").writeObject("shared.txt", "跨群只读正文");
    await owner.submit(input(2, "桥接子资源到scratch", 10000001));
    await owner.submit(input(20, "跨会话读取群对象", 10000001));
    expect(seen.outputs.join("\n")).toContain("跨群只读正文");
    expect(new TextDecoder().decode(await sbx.readObject("r2://reports/a.txt"))).toBe("独立对象");
    expect(new TextDecoder().decode((await sbx.readBlob("local.txt")).bytes)).toBe("子资源对象");
    expect(writeSpy).toHaveBeenCalledTimes(1); // Only the explicit copy to /scratch/local.txt touched Linux runtime

    // By default, external private chat isolates writes to ext:<scope> and cannot read owner's R2 objects
    await owner.submit(input(3, "非主人使用隔离工作区", 10000003));
    const extReadWriteOut = seen.outputs.at(-1) ?? "";
    expect(extReadWriteOut).not.toContain("独立对象");
    expect(extReadWriteOut).toContain("trial.txt");
    expect(new TextDecoder().decode(await env.SANDBOX.getByName("ext:" + scope).readObject("r2://trial.txt"))).toBe("私聊文件");
    const ownerHasTrial = await runInDurableObject(sbx, async inst => {
      try { await inst.readObject("r2://trial.txt"); return true; } catch { return false; }
    });
    expect(ownerHasTrial).toBe(false);

    // When coding + send_file are disabled in external toolPolicy, r2_write & send_file are denied
    const pol = await env.REGISTRY.getByName("main").toolPolicy();
    await env.REGISTRY.getByName("main").putToolPolicy({ ...pol.value, external: pol.value.external.filter(id => id !== "coding" && id !== "sendIM") }, pol.revision);
    const exported = vi.spyOn(SandboxDO.prototype, "exportAsset");
    await owner.submit(input(4, "策略关闭后禁用工作区与导出", 10000003));
    expect(seen.outputs.slice(-2).join("\n")).toContain("external_turn_denied");
    expect(exported).not.toHaveBeenCalled();

    // Non-coding_exec `read` tool serves authorized attachment blobs via readFile without waking Linux runtime
    const recorded: string[] = [];
    const runSpy = vi.spyOn(SandboxDO.prototype, "run");
    const codingExt = createCodingExtension({
      allowed: async (_a, _c, kind) => kind === "coding_read",
      sandbox: () => env.SANDBOX.getByName("owner"),
      readFile: async ({ path }) => path === "r2://attachments/note.txt" ? { text: "attachment-body", startLine: 1, endLine: 1, totalLines: 1 } : undefined,
      record: async kind => { recorded.push(kind); },
    });
    const readTool = codingExt.tools!.find(t => t.name === "read")!;
    const readRes = await readTool.execute({ path: "r2://attachments/note.txt" } as never, { taskId: "r-1", conversationId: "owner" } as never, BACKGROUND_CONTEXT);
    expect(readRes.isError).not.toBe(true);
    expect(JSON.stringify(readRes)).toContain("attachment-body");
    expect(runSpy).not.toHaveBeenCalled();
    expect(recorded).toEqual(["coding_read"]);
  });

  it("supports legacy workspace_ops schema without revision default across write/edit/exec", async () => {
    const legacySbx = fixtureSandbox();
    const host = sandboxRuntimeFixture();
    host.client.editFile = async () => ({ replaced: 1 });
    await runInDurableObject(legacySbx, async (inst, state) => {
      state.storage.sql.exec("CREATE TABLE workspace_ops (op_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL, revision TEXT NOT NULL, result_json TEXT, error TEXT, issues_json TEXT, updated_at INTEGER NOT NULL);");
      Object.assign((inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, { runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready });
    });

    expect(await legacySbx.writeFile("a.txt", "hello", "legacy-w1")).toEqual({ bytes: 5 });
    expect(await legacySbx.writeFile("a.txt", "hello", "legacy-w1")).toEqual({ bytes: 5 });
    expect(await legacySbx.editFile("a.txt", [{ oldText: "hello", newText: "world" }], "legacy-e1")).toEqual({ replaced: 1 });
    const execRes = await legacySbx.exec("echo ok", { timeoutMs: 5000, operationId: "legacy-x1" });
    expect(execRes.code).toBe(0);

    await runInDurableObject(legacySbx, async (_inst, state) => {
      const rows = state.storage.sql.exec<{ revision: string; state: string }>("SELECT revision, state FROM workspace_ops").toArray();
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.revision).toBe("0");
        expect(row.state).toBe("committed");
      }
    });
  });

  it("records unexpected sandbox and tool failures to ops_logs without logging expected user errors", async () => {
    resetDiagRateLimiterForTest();
    const sbx = env.SANDBOX.getByName("owner");
    const host = sandboxRuntimeFixture();
    host.client.readFile = async () => { throw new Error("not_found"); };
    await runInDurableObject(sbx, async (inst, state) => {
      const ws = (inst as unknown as { workspace: { ensureTables(): void; deps: Record<string, unknown> } }).workspace;
      Object.assign(ws.deps, { runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready });
      ws.ensureTables();
      state.storage.sql.exec("CREATE TRIGGER fail_ws_ops BEFORE INSERT ON workspace_ops BEGIN SELECT RAISE(ABORT, 'NOT NULL constraint failed: workspace_ops.revision'); END;");
    });

    const seen = scriptedModel([
      { name: "codemode", args: { code: 'let rErr = "", wErr = ""; try { await tools.read({ path: "missing.txt" }); } catch (e) { rErr = String(e); } try { await tools.write({ path: "probe.txt", content: "hi" }); } catch (e) { wErr = String(e); } text(JSON.stringify({ rErr, wErr }));' } },
      { name: "", args: {} },
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.ops_logs({ subsystem: "sandbox", includeCurrentTurn: true })));' } },
      { name: "", args: {} },
    ]);

    const owner = env.THREAD.getByName("owner");
    await owner.submit(input(501, "触发沙箱写入故障", 10000001));
    expect(seen.outputs[0] ?? "").toContain("not_found");
    expect(seen.outputs[0] ?? "").toContain("sandbox_error");

    const reqStore = env.REQUESTS.getByName("main");
    await vi.waitFor(async () => {
      const { logs } = await reqStore.queryLogs({ subsystem: "sandbox", limit: 20 });
      expect(logs.some(l => l.event === "workspace_op_failed")).toBe(true);
      expect(logs.some(l => l.event === "sandbox_tool_failed")).toBe(true);
    }, { timeout: 2000, interval: 25 });

    await owner.submit(input(502, "查询沙箱诊断日志", 10000001));
    const rawLogs = seen.outputs[1] ?? "";
    const logsOut = JSON.parse(rawLogs.slice(rawLogs.indexOf("{"), rawLogs.lastIndexOf("}") + 1) || "{}") as { logs?: Array<{ event: string; stage?: string; code: string; thread?: string; turnId?: string; site?: string; detail?: Record<string, unknown> }> };
    const logs = logsOut.logs ?? [];
    const wsLog = logs.find(l => l.event === "workspace_op_failed");
    expect(wsLog).toBeDefined();
    expect(wsLog?.stage).toBe("setup");
    expect(wsLog?.code).toBe("sqlite_constraint");
    expect(wsLog?.detail?.op).toBe("write");
    expect(wsLog?.site).toContain("src/sandbox/workspace.ts");

    const toolLog = logs.find(l => l.event === "sandbox_tool_failed");
    expect(toolLog).toBeDefined();
    expect(toolLog?.thread).toBe("owner");
    expect(toolLog?.turnId).toBeTruthy();
    expect(toolLog?.code).toBe("sqlite_constraint");
    expect(toolLog?.detail?.tool).toBe("coding_write");
    expect(toolLog?.detail?.sandboxCode).toBe("sandbox_error");
    expect(logs.some(l => l.code === "not_found")).toBe(false);
  });

  it("supports multi-sandbox resource lifecycle, storage reclamation, file PUT/inline preview, and sandbox_delete tool", async () => {
    // 1. ObjectFiles.deleteAll + SandboxDO.clearScratch + SandboxDO.purge (safe without container binding)
    const purgeTarget = fixtureSandbox();
    await purgeTarget.writeObject("home/notes/a.md", "# Hello");
    await purgeTarget.writeObject("home/projects/b.txt", "data");
    await runInDurableObject(purgeTarget, async (inst, state) => {
      const ws = (inst as unknown as { workspace: { ensureTables(): void } }).workspace;
      ws.ensureTables();
      state.storage.sql.exec("INSERT INTO workspace_scratch (id, record_json, signature, updated_at, expires_at) VALUES (1, ?, 'sig', 10, 9999999999999)", JSON.stringify({ id: "b-1", dir: "/scratch", size: 64 }));
    });
    expect(await purgeTarget.clearScratch()).toEqual({ cleared: true, reset: false });
    expect((await purgeTarget.scratchStatus()).hasBackup).toBe(false);
    const purged = await purgeTarget.purge();
    expect(purged).toEqual({ clearedScratch: false, reset: false, deletedObjects: 2 });
    expect((await purgeTarget.listObjects("", 100)).files).toHaveLength(0);

    // 2. CloudflareWorkspaceResourcesDO label & delete semantics
    const resDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const defId = defaultSandboxId("owner");
    await expect((async () => await resDo.delete("owner", defId))()).rejects.toThrow("cannot_delete_default_sandbox");
    const labeled = await resDo.create("owner", "op-labeled", { label: "  代码审计  " });
    expect(labeled.label).toBe("代码审计");
    await expect((async () => await resDo.create("owner", "op-blank", { label: "   " }))()).rejects.toThrow("invalid_request");

    // 3. Admin HTTP API: resources list/create/delete, PUT file, inline=1 MIME, ?sandboxId= routing, clear-scratch
    const listRes = await adminFetch("GET", "/admin/threads/owner/workspace/resources");
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { assignedSandboxId: string; capacity: number; resources: Array<{ id: string; isDefault: boolean; label?: string; runningSubagents: number }> };
    expect(listJson.assignedSandboxId).toBe(defId);
    expect(listJson.capacity).toBe(SANDBOX_RESOURCE_LIMIT);
    expect(listJson.resources.find(r => r.id === defId)?.isDefault).toBe(true);
    expect(listJson.resources.find(r => r.id === labeled.id)?.label).toBe("代码审计");

    const createHttp = await adminFetch("POST", "/admin/threads/owner/workspace/resources", { label: "网页新建" });
    expect(createHttp.status).toBe(201);
    const createdHttp = await createHttp.json() as { id: string; name: string; label?: string };
    expect(createdHttp.label).toBe("网页新建");

    // PUT & inline=1 on isolated sandbox via ?sandboxId=
    const putMd = await worker.fetch(new Request(`https://test/admin/threads/owner/workspace/file?key=${encodeURIComponent("home/notes/hello.html")}&sandboxId=${encodeURIComponent(createdHttp.id)}`, {
      method: "PUT", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "text/plain" }, body: "<h1>Hi</h1>",
    }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(putMd.status).toBe(200);
    const inlineHtml = await adminFetch("GET", `/admin/threads/owner/workspace/file?key=${encodeURIComponent("home/notes/hello.html")}&sandboxId=${encodeURIComponent(createdHttp.id)}&inline=1`);
    expect(inlineHtml.status).toBe(200);
    expect(inlineHtml.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await inlineHtml.text()).toBe("<h1>Hi</h1>");

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const putPng = await worker.fetch(new Request(`https://test/admin/threads/owner/workspace/file?key=${encodeURIComponent("home/img.png")}&sandboxId=${encodeURIComponent(createdHttp.id)}`, {
      method: "PUT", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/octet-stream" }, body: pngBytes,
    }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(putPng.status).toBe(200);
    const inlinePng = await adminFetch("GET", `/admin/threads/owner/workspace/file?key=${encodeURIComponent("home/img.png")}&sandboxId=${encodeURIComponent(createdHttp.id)}&inline=1`);
    expect(inlinePng.headers.get("content-type")).toBe("image/png");
    expect(inlinePng.headers.get("content-disposition")).toBe("inline");

    // Reject .tmp/ write and oversized body (Content-Length > 10MiB)
    const putTmp = await worker.fetch(new Request(`https://test/admin/threads/owner/workspace/file?key=${encodeURIComponent(".tmp/bad.txt")}`, {
      method: "PUT", headers: { Authorization: `Bearer ${TOKEN}` }, body: "x",
    }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(putTmp.status).toBe(400);
    const putHuge = await worker.fetch(new Request(`https://test/admin/threads/owner/workspace/file?key=${encodeURIComponent("home/huge.bin")}`, {
      method: "PUT", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Length": String(11 * 1024 * 1024) }, body: "x",
    }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(putHuge.status).toBe(413);

    // clear-scratch HTTP endpoint
    expect((await adminFetch("POST", `/admin/threads/owner/workspace/clear-scratch?sandboxId=${encodeURIComponent(createdHttp.id)}`, {})).status).toBe(200);

    // Running subagent blocks deletion (409 sandbox_in_use); finishing subagent allows 200 purge + delete
    const owner = env.THREAD.getByName("owner");
    await owner.subagentList();
    const subId = "11111111-1111-4111-8111-111111111111";
    await runInDurableObject(owner, async (_inst, state) => {
      state.storage.sql.exec(
        "INSERT INTO subagents (id, task, summary, created_at, status, identity_json, origin_json, timeout_ms, deadline) VALUES (?, 't', 's', 1, 'running', '{}', ?, 0, 0)",
        subId, JSON.stringify({ capabilities: { coding: true, sandboxId: createdHttp.id }, target: { kind: "private", id: "10000001" }, selfId: "1", scopeName: "owner" }),
      );
    });
    expect((await adminFetch("DELETE", `/admin/threads/owner/workspace/resources/${defId}`)).status).toBe(400);
    expect((await adminFetch("DELETE", `/admin/threads/owner/workspace/resources/${createdHttp.id}`)).status).toBe(409);

    await runInDurableObject(owner, async (_inst, state) => {
      state.storage.sql.exec("UPDATE subagents SET status='done', ended_at=2 WHERE id=?", subId);
    });
    const delRes = await adminFetch("DELETE", `/admin/threads/owner/workspace/resources/${createdHttp.id}`);
    expect(delRes.status).toBe(200);
    expect(await resDo.get("owner", createdHttp.id)).toBeNull();
    expect((await env.SANDBOX.getByName(createdHttp.name).listObjects("", 100)).files).toHaveLength(0);

    // 4. Agent sandbox_delete tool
    let removedId = "";
    const resourceTools = sandboxResourceTools({
      allowed: async () => true,
      list: () => resDo.list("owner"),
      create: (opId, inp) => resDo.create("owner", opId, inp),
      remove: async id => {
        if (id === defId) throw new Error("cannot_delete_default_sandbox");
        const r = await resDo.get("owner", id);
        if (!r) throw new Error("not_found");
        await env.SANDBOX.getByName(r.name).purge();
        await resDo.delete("owner", id);
        removedId = id;
        return { deleted: true, sandboxId: id };
      },
    });
    const deleteTool = resourceTools.find(t => t.name === "sandbox_delete")!;
    const denyDef = await deleteTool.execute({ sandboxId: defId } as never, { taskId: "d1", conversationId: "owner" } as never, BACKGROUND_CONTEXT);
    expect(denyDef.isError).toBe(true);
    expect(JSON.stringify(denyDef)).toContain("cannot_delete_default_sandbox");
    const okDel = await deleteTool.execute({ sandboxId: labeled.id } as never, { taskId: "d2", conversationId: "owner" } as never, BACKGROUND_CONTEXT);
    expect(okDel.isError).not.toBe(true);
    expect(removedId).toBe(labeled.id);
    expect(await resDo.get("owner", labeled.id)).toBeNull();
  });

  it("supports optional layerfs workspace mode without 48h expiry, scoped GC/purge, and storage switching", async () => {
    // 1. Unconfigured LayerFS bindings reject switching/creation cleanly
    const unconfCreate = await adminFetch("POST", "/admin/threads/owner/workspace/resources", { label: "lfs-fail", storage: "layerfs" });
    expect(unconfCreate.status).toBe(400);
    expect(await unconfCreate.json()).toEqual({ error: "layerfs_unconfigured" });
    const unconfSwitch = await adminFetch("PUT", "/admin/threads/owner/workspace/storage", { storage: "layerfs" });
    expect(unconfSwitch.status).toBe(400);
    expect(await unconfSwitch.json()).toEqual({ error: "layerfs_unconfigured" });

    // 2. Configured WorkspaceManager + SandboxDO LayerFS lifecycle
    const sbx = env.SANDBOX.getByName("owner");
    const storeCalls: string[] = [];
    const mockStore = {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req = new Request(input, init);
        storeCalls.push(`${req.method} ${new URL(req.url).pathname} auth=${req.headers.get("Authorization")}`);
        return Response.json({ state: "mark_history", head_seq: 1, incarnation: 1 });
      },
    } as unknown as Fetcher;

    const mountedDirs: string[] = [];
    const commits: string[] = [];
    let commitMode: "committed" | "unchanged" | "unknown" | "fail_persist" | "fail_unavail" = "committed";
    let commitSeq = 0;
    let currentHead = "base-0";
    let unmounted = 0;
    let fakeReady = false;
    const files = new Map<string, string>();
    const host = sandboxRuntimeFixture();
    await runInDurableObject(sbx, async (inst, state) => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
        PUBLIC_ORIGIN: "https://joule.test",
      });
      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      Object.assign(wsDeps, {
        runtime: {
          ...host.client,
          exec: vi.fn(async (_cmd: string, opts: { cwd?: string; timing?: boolean; onTiming?: (t: Record<string, number>) => void }) => {
            if (opts.timing) opts.onTiming?.({ containerMs: 3, execRequestMs: 2, ipcMs: 1, startupMs: 1, helperMs: 2, commandMs: 1 });
            return { stdout: opts.cwd ?? "", stderr: "", code: 0, timedOut: false, truncated: false };
          }),
          writeFile: vi.fn(async (p: string, data: string | Uint8Array, opts?: { timing?: boolean; onTiming?: (t: Record<string, number>) => void }) => {
            if (opts?.timing) opts.onTiming?.({ resolveMs: 4, ioMs: 2, startupMs: 1, helperMs: 3, ipcMs: 1 });
            const text = typeof data === "string" ? data : new TextDecoder().decode(data);
            files.set(p, text);
            return { bytes: text.length };
          }),
          readFile: vi.fn(async (p: string, opts?: { timing?: boolean; onTiming?: (t: Record<string, number>) => void }) => {
            if (opts?.timing) opts.onTiming?.({ resolveMs: 2, ioMs: 1, helperMs: 2 });
            return { text: files.get(p) ?? "", startLine: 1, endLine: 1, totalLines: 1 };
          }),
          layerfsMount: vi.fn(async (cfg: { r2Prefix: string; storeBaseUrl: string; branch?: string; timing?: boolean }) => {
            fakeReady = true;
            mountedDirs.push(`${cfg.r2Prefix}:${cfg.branch ?? ""}`);
            return {
              mounted: true as const,
              path: "/workspace",
              ...(cfg.timing ? { timing: { ms: 42, startupMs: 3, ipcMs: 0, steps: [] } } : {}),
            };
          }),
          layerfsCommit: vi.fn(async (msg: string, opts?: { timing?: boolean }) => {
            commits.push(msg);
            if (commitMode === "fail_persist") throw new Error("persistence_failed");
            if (commitMode === "fail_unavail") throw new Error("sandbox_unavailable");
            if (commitMode === "committed") {
              currentHead = `c${++commitSeq}`;
              return {
                status: "committed" as const,
                committed: true,
                commit: currentHead,
                ...(opts?.timing ? { timing: { helperMs: 8, startupMs: 2, cliMs: 5, daemonMs: 4 } } : {}),
              };
            }
            if (commitMode === "unchanged") {
              return {
                status: "unchanged" as const,
                committed: false,
                commit: currentHead,
                ...(opts?.timing ? { timing: { helperMs: 5, startupMs: 1, cliMs: 3, daemonMs: 2 } } : {}),
              };
            }
            return {
              status: "unknown" as const,
              committed: false,
              commit: currentHead,
              ...(opts?.timing ? { timing: { helperMs: 6, cliMs: 4 } } : {}),
            };
          }),
          layerfsUnmount: vi.fn(async () => { unmounted += 1; return { unmounted: true, stillMounted: false }; }),
        },
        resetRuntime: async () => { const prev = fakeReady; fakeReady = false; return prev; },
        runtimeReady: () => fakeReady,
      });
      wsDeps.runtime = (inst as unknown as MountLockHost).wrapClientMountLock(wsDeps.runtime as SandboxClient);
      expect(state).toBeDefined();
    });

    // Switch default sandbox to layerfs
    expect(await sbx.setStorageMode("layerfs")).toEqual({ storage: "layerfs", reset: false });
    expect(await sbx.storageMode()).toBe("layerfs");

    // 2a. Cold write -> committed; warm read-only exec -> unchanged with non-empty head; read + /out write -> skipped; legacy -> unknown
    await sbx.writeFile("notes/todo.md", "persistent", "op-lfs-1");
    expect(files.get("/workspace/notes/todo.md")).toBe("persistent");
    commitMode = "unchanged";
    const execOut = await sbx.exec("printf 'readonly-secret-tok'", { timeoutMs: 5000, operationId: "op-lfs-2" });
    expect(execOut.stdout).toBe("/workspace");
    expect(await sbx.readFile("notes/todo.md")).toMatchObject({ text: "persistent" });
    await sbx.writeFile("/out/report.txt", "artifact", "op-lfs-out");
    commitMode = "unknown";
    await sbx.exec("echo legacy-command", { timeoutMs: 5000, operationId: "op-lfs-legacy" });
    expect(mountedDirs.length).toBe(1);
    expect(commits.length).toBe(3);

    // Idempotent replay must not re-execute commit or add duplicate warm timing samples
    commitMode = "committed";
    const execReplay = await sbx.exec("printf 'readonly-secret-tok'", { timeoutMs: 5000, operationId: "op-lfs-2" });
    expect(execReplay).toEqual(execOut);
    expect(commits.length).toBe(3);

    const adminApi = createWorkspaceAdminApi({ sandbox: () => sbx });
    const summary = await adminApi.summary();
    expect(summary.storage).toBe("layerfs");
    expect(summary.layerfs?.configured).toBe(true);
    expect(summary.layerfs?.maxBytes).toBeGreaterThan(0);
    expect(summary.layerfs?.lastColdStart).toMatchObject({
      operation: "write",
      commitStatus: "committed",
      committed: true,
      mountLockWaitMs: 0, mountLockHoldMs: expect.any(Number),
      helper: { ms: 42, startupMs: 3, mountLockWaitMs: 0, mountLockHoldMs: expect.any(Number) },
      executeDetail: { resolveMs: 4, ioMs: 2, startupMs: 1, helperMs: 3 },
      commitDetail: { helperMs: 8, startupMs: 2, cliMs: 5, daemonMs: 4 },
    });
    expect(summary.timing?.lastMount).toMatchObject({ mountLockWaitMs: 0, mountLockHoldMs: expect.any(Number), helperMs: 42, steps: [] });
    expect(summary.layerfs?.lastColdStart?.phases).toEqual(expect.objectContaining({
      reset: expect.any(Number),
      credentials: expect.any(Number),
      mount: expect.any(Number),
      execute: expect.any(Number),
      commit: expect.any(Number),
    }));
    expect(summary.layerfs?.warm).toMatchObject({
      totalOps: 4,
      coldStarts: 1,
      coldCommitCounts: { committed: 1, unchanged: 0, skipped: 0, failed: 0, unknown: 0 },
      commitCounts: { committed: 0, unchanged: 1, skipped: 2, failed: 0, unknown: 1 },
      byOperation: {
        exec: { count: 2 },
        read: { count: 1 },
        mutate: { count: 1 },
      },
      byCommitStatus: {
        unchanged: { count: 1, commitCounts: { unchanged: 1 } },
        skipped: { count: 2, commitCounts: { skipped: 2 } },
        unknown: { count: 1, commitCounts: { unknown: 1 } },
      },
    });
    expect(summary.layerfs?.warm?.samplingOverheadMs?.count).toBeGreaterThanOrEqual(4);
    const diagJson = JSON.stringify(summary.layerfs);
    for (const sensitive of ["notes/todo.md", "readonly-secret-tok", "echo legacy-command", "/out/report.txt", "test-store-tok", "test-signing-key"]) {
      expect(diagJson).not.toContain(sensitive);
    }

    // Timing persists across runtime resets, and captures failed / unknown commit outcomes on subsequent cold boots
    await sbx.resetRuntime();
    expect((await adminApi.summary()).layerfs?.warm?.totalOps).toBe(4);
    commitMode = "fail_persist";
    expect(await sbx.run({ operationId: "op-lfs-fail", operation: { kind: "write", path: "notes/fail.md", text: "fail" } })).toEqual({ status: "failed", error: "persistence_failed" });
    expect((await adminApi.summary()).layerfs?.lastColdStart).toMatchObject({
      operation: "write",
      commitStatus: "failed",
      committed: false,
      failedAt: "commit",
    });
    commitMode = "fail_unavail";
    expect(await sbx.run({ operationId: "op-lfs-unavail", operation: { kind: "exec", command: "echo unavail", timeoutMs: 5000 } })).toMatchObject({
      status: "unknown",
      operationId: "op-lfs-unavail",
      issues: { stage: "persist_unknown", errorClass: "container_unavailable" },
    });
    const afterFailures = await adminApi.summary();
    expect(afterFailures.layerfs?.lastColdStart).toMatchObject({
      operation: "exec",
      commitStatus: "unknown",
      committed: false,
      failedAt: "commit",
      commitFailure: { stage: "persist_unknown", errorClass: "container_unavailable" },
    });
    expect(afterFailures.layerfs?.warm?.coldStarts).toBe(3);
    expect(afterFailures.layerfs?.warm?.coldCommitCounts).toEqual({ committed: 1, unchanged: 0, skipped: 0, failed: 1, unknown: 1 });

    // SANDBOX_COLD_TIMING="0" disables timing recording without breaking workspace ops
    await runInDurableObject(sbx, async inst => {
      (inst as unknown as { env: Record<string, unknown> }).env.SANDBOX_COLD_TIMING = "0";
    });
    commitMode = "unchanged";
    await sbx.exec("echo timing-off", { timeoutMs: 5000, operationId: "op-lfs-notiming" });
    expect((await adminApi.summary()).layerfs?.warm?.coldStarts).toBe(3);
    expect((await adminApi.summary()).layerfs?.warm?.totalOps).toBe(4);
    await runInDurableObject(sbx, async inst => {
      delete (inst as unknown as { env: Record<string, unknown> }).env.SANDBOX_COLD_TIMING;
    });
    commitMode = "committed";

    await runInDurableObject(sbx, async (_inst, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });

    // Seed an R2 pack object for this storeKey, run GC & purge, verify store DO calls, timing clear, and R2 deletion
    const storePrefix = `layerfs/${summary.layerfs!.storeKey}/packs/deadbeef`;
    await env.ASSETS.put(storePrefix, new Uint8Array([1, 2, 3]));
    await sbx.gc({ dryRun: false, graceMs: 0 });
    expect(storeCalls.some(c => c.includes(`/stores/${summary.layerfs!.storeKey}/v1/gc/run auth=Bearer test-store-tok`))).toBe(true);

    await sbx.purge();
    expect(unmounted).toBeGreaterThanOrEqual(1);
    expect(await env.ASSETS.head(storePrefix)).toBeNull();
    expect((await adminApi.summary()).layerfs?.lastColdStart).toBeUndefined();
    expect((await adminApi.summary()).layerfs?.warm).toBeUndefined();

    // Switch back to scratch succeeds and persists
    expect((await sbx.setStorageMode("scratch")).storage).toBe("scratch");
    expect(await sbx.storageMode()).toBe("scratch");

    // 3. HTTP routes with configured LayerFS env: create resource, PUT /storage (with 409 sandbox_in_use guard), POST /gc
    const lfsEnv = {
      ...env,
      ADMIN_TOKEN: TOKEN,
      LAYERFS_STORE: mockStore,
      LAYERFS_STORE_TOKEN: "test-store-tok",
      LAYERFS_SIGNING_KEY: "test-signing-key",
    };
    const adminLfsFetch = (method: string, path: string, body?: unknown) => worker.fetch(new Request(`https://test${path}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), lfsEnv);

    const probeRejected = await adminLfsFetch("POST", "/admin/threads/owner/workspace/resources?layerfsProbe=invalid-branch", { label: "探针拒绝", storage: "layerfs" });
    expect(probeRejected.status).toBe(400);

    const createdLfsRes = await adminLfsFetch("POST", "/admin/threads/owner/workspace/resources", { label: "持久工程", storage: "layerfs" });
    expect(createdLfsRes.status).toBe(201);
    const createdLfs = await createdLfsRes.json() as { id: string; name: string; storage?: string };
    expect(createdLfs.storage).toBe("layerfs");
    expect(await env.SANDBOX.getByName(createdLfs.name).storageMode()).toBe("layerfs");
    const wsSummaryRes = await adminLfsFetch("GET", `/admin/threads/owner/workspace?sandboxId=${encodeURIComponent(createdLfs.id)}`);
    expect(wsSummaryRes.status).toBe(200);
    expect((await wsSummaryRes.json() as { layerfs?: { configured: boolean } }).layerfs?.configured).toBe(true);

    const createdSbx = env.SANDBOX.getByName(createdLfs.name);
    const unmountDiagFailure = {
      errorClass: "cli_other", cliCode: "Failed", cliDetailCode: "Detach", cliPhase: "kernel_teardown",
      exitCode: 1, stillMounted: true, detail: "teardown custody retained at Detach",
    };
    let savedUnmount: unknown;
    let savedRuntimeReady: unknown;
    await runInDurableObject(createdSbx, inst => {
      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      const client = (inst as unknown as { client: Record<string, unknown> }).client;
      savedUnmount = client.layerfsUnmount;
      savedRuntimeReady = wsDeps.runtimeReady;
      client.layerfsUnmount = async () => ({ unmounted: false, ...unmountDiagFailure });
      wsDeps.runtimeReady = () => true;
    });
    const fetchWithDiag = async (method: string, path: string) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`https://test${path}`, { method, headers: { Authorization: `Bearer ${TOKEN}` } }), lfsEnv, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    expect((await fetchWithDiag("POST", `/admin/threads/owner/workspace/reset-runtime?sandboxId=${encodeURIComponent(createdLfs.id)}`)).status).toBe(500);
    expect((await fetchWithDiag("DELETE", `/admin/threads/owner/workspace/resources/${encodeURIComponent(createdLfs.id)}`)).status).toBe(500);
    await runInDurableObject(createdSbx, inst => {
      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      const client = (inst as unknown as { client: Record<string, unknown> }).client;
      client.layerfsUnmount = savedUnmount;
      wsDeps.runtimeReady = savedRuntimeReady;
    });
    const { logs: wsAdminLogs } = await env.REQUESTS.getByName("main").queryLogs({ event: "workspace_admin_error", limit: 10 });
    expect(wsAdminLogs[0]).toMatchObject({
      event: "workspace_admin_error",
      code: "workspace_conflict",
      detail: { command: "workspace unmount", ...unmountDiagFailure },
    });
    const { logs: adminFailedLogs } = await env.REQUESTS.getByName("main").queryLogs({ event: "admin_failed", limit: 10 });
    expect(adminFailedLogs[0]).toMatchObject({
      event: "admin_failed",
      code: "workspace_conflict",
      detail: expect.objectContaining({ method: "DELETE", command: "workspace unmount", ...unmountDiagFailure }),
    });

    const ownerThread = env.THREAD.getByName("owner");
    await ownerThread.subagentList();
    const busySub = "22222222-2222-4222-8222-222222222222";
    await runInDurableObject(ownerThread, async (_inst, state) => {
      state.storage.sql.exec(
        "INSERT INTO subagents (id, task, summary, created_at, status, identity_json, origin_json, timeout_ms, deadline) VALUES (?, 't', 's', 1, 'running', '{}', ?, 0, 0)",
        busySub, JSON.stringify({ capabilities: { coding: true, sandboxId: createdLfs.id }, target: { kind: "private", id: "10000001" }, selfId: "1", scopeName: "owner" }),
      );
    });
    expect((await adminLfsFetch("PUT", `/admin/threads/owner/workspace/storage?sandboxId=${encodeURIComponent(createdLfs.id)}`, { storage: "scratch" })).status).toBe(409);

    await runInDurableObject(ownerThread, async (_inst, state) => {
      state.storage.sql.exec("UPDATE subagents SET status='done', ended_at=2 WHERE id=?", busySub);
    });
    const switchedRes = await adminLfsFetch("PUT", `/admin/threads/owner/workspace/storage?sandboxId=${encodeURIComponent(createdLfs.id)}`, { storage: "scratch" });
    expect(switchedRes.status).toBe(200);
    expect(await switchedRes.json()).toEqual({ storage: "scratch", reset: false });
    expect((await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").get("owner", createdLfs.id))?.storage).toBe("scratch");
    expect((await adminLfsFetch("POST", `/admin/threads/owner/workspace/gc?sandboxId=${encodeURIComponent(createdLfs.id)}`, {})).status).toBe(200);

    // Staging-gated layerfsProbe=invalid-branch acceptance (route forwarding + SandboxDO config)
    expect((await adminLfsFetch("DELETE", `/admin/threads/owner/workspace/resources/${encodeURIComponent(createdLfs.id)}`)).status).toBe(200);
    const probeCalls: Array<{ name: string; storage: string; probe: boolean | undefined }> = [];
    const stagingProbeRes = await worker.fetch(new Request("https://test/admin/threads/owner/workspace/resources?layerfsProbe=invalid-branch", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "探测分支", storage: "layerfs" }),
    }), {
      ...lfsEnv,
      PUBLIC_ORIGIN: "https://joule-staging.spcdts.dev",
      SANDBOX_COLD_TIMING: "1",
      SANDBOX: {
        getByName(name: string) {
          return {
            async setStorageMode(storage: string, probe?: boolean) {
              probeCalls.push({ name, storage, probe });
              return { storage, reset: false };
            },
          };
        },
      } as unknown as typeof env.SANDBOX,
    });
    expect(stagingProbeRes.status).toBe(201);
    const stagingProbe = await stagingProbeRes.json() as { id: string; name: string };
    expect(probeCalls).toEqual([{ name: stagingProbe.name, storage: "layerfs", probe: true }]);
    await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").delete("owner", stagingProbe.id);

    const probeDo = fixtureSandbox();
    await runInDurableObject(probeDo, async inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
        PUBLIC_ORIGIN: "https://joule-staging.spcdts.dev",
        SANDBOX_COLD_TIMING: "1",
      });
      await expect(inst.setStorageMode("layerfs", true)).resolves.toEqual({ storage: "layerfs", reset: false });
      const wsDeps = (inst as unknown as { workspace: { deps: { layerfsConfig?: () => Promise<{ invalidMountBranch?: boolean }> } } }).workspace.deps;
      expect((await wsDeps.layerfsConfig?.())?.invalidMountBranch).toBe(true);
      await inst.purge();
    });

    // 4. Verify normalizeToolPath, qq_attachment, and inspectWorkspaceSkill accept relative and /workspace paths
    expect(normalizeToolPath("in/a.bin")).toBe("in/a.bin");
    expect(normalizeToolPath("/workspace/in/a.bin")).toBe("/workspace/in/a.bin");
    expect(() => normalizeToolPath("../escape")).toThrow("path_denied");

    const savedAttachments: Array<{ path: string; bytes: number }> = [];
    const mediaExt = createMediaExtension({
      bridge: {
        async getMessage() { return {}; },
        async getFileAttachment() { return { bytes: encoder.encode("file-data"), name: "doc.txt" }; },
        async getImage() { return { bytes: encoder.encode("img"), name: "a.png" }; },
        async getRecord() { return ""; },
        async getFile() { return ""; },
      },
      canWriteWorkspace: async () => true,
      storeObject: async () => {},
      storeFile: async (path, bytes) => { savedAttachments.push({ path, bytes: bytes.byteLength }); },
      allowed: async () => true,
      repository: async () => ({ async put() { throw new Error("unused"); } }) as never,
      lookup: async () => [{ kind: "file", ordinal: 1, name: "doc.txt", fileId: "f1" }],
    });
    const readIM = mediaExt.tools!.find(t => t.name === "readIM")!;
    const att1 = await readIM.execute({ action: "media", messageId: "m1", ordinal: 1, saveTo: "in/doc.txt" } as never, { taskId: "a1", conversationId: "owner" } as never, BACKGROUND_CONTEXT);
    const att2 = await readIM.execute({ action: "media", messageId: "m1", ordinal: 1, saveTo: "/workspace/in/doc2.txt" } as never, { taskId: "a2", conversationId: "owner" } as never, BACKGROUND_CONTEXT);
    expect(att1.isError).not.toBe(true);
    expect(att2.isError).not.toBe(true);
    expect(savedAttachments).toEqual([
      { path: "in/doc.txt", bytes: 9 },
      { path: "/workspace/in/doc2.txt", bytes: 9 },
    ]);
    const deniedOut = await readIM.execute({ action: "media", messageId: "m1", ordinal: 1, saveTo: "/out/doc.txt" } as never, { taskId: "a3", conversationId: "owner" } as never, BACKGROUND_CONTEXT);
    expect(deniedOut.isError).toBe(true);
    const readonlyMediaExt = createMediaExtension({
      bridge: {
        async getMessage() { return {}; },
        async getFileAttachment() { return { bytes: encoder.encode("file-data"), name: "doc.txt" }; },
        async getImage() { return { bytes: encoder.encode("img"), name: "a.png" }; },
        async getRecord() { return ""; },
        async getFile() { return ""; },
      },
      canWriteWorkspace: async () => false,
      storeObject: async () => {},
      storeFile: async () => {},
      allowed: async () => true,
      repository: async () => ({ async put() { throw new Error("unused"); } }) as never,
      lookup: async () => [{ kind: "file", ordinal: 1, name: "doc.txt", fileId: "f1" }],
    });
    const deniedPerm = await readonlyMediaExt.tools!.find(t => t.name === "readIM")!.execute({ action: "media", messageId: "m1", ordinal: 1, saveTo: "/out/doc.txt" } as never, { taskId: "a4", conversationId: "owner" } as never, BACKGROUND_CONTEXT);
    expect(deniedPerm.isError).toBe(true);
    expect(JSON.stringify(deniedPerm)).toContain("permission_denied");

    const skillDirCalls: string[] = [];
    const inspected = await inspectWorkspaceSkill(
      {
        async readSkillDir(dir) {
          skillDirCalls.push(dir);
          return {
            files: [{ path: "SKILL.md", bytes: 32, sha256: "a".repeat(64), text: "---\nname: demo\ndescription: demo skill\n---\nbody\n" }],
            packageHash: "b".repeat(64),
          };
        },
      },
      { async skillRevision() { return undefined; }, async skillPublish() { return {}; } },
      { path: "/workspace/skills/demo" },
    );
    expect(inspected.name).toBe("demo");
    expect(skillDirCalls).toEqual(["/workspace/skills/demo"]);

    // 5. Verify nativeSandboxClient uses uid:gid 1000:1000 for LayerFS workspace helper calls while keeping 0:0 for privileged/scratch calls
    const makeHelperHarness = (root: string, opts: { commitMode?: "legacy" | "unchanged"; timing?: boolean; legacyResolveString?: boolean } = {}) => {
      const execUsers: Array<{ action: string; user: string | undefined }> = [];
      const container: NativeContainer = {
        async exec(cmd, execOpts) {
          const action = String(cmd.at(-1) ?? "");
          execUsers.push({ action, user: execOpts?.user });
          const inp = await new Response(execOpts?.stdin as ReadableStream).json() as { path?: string; scope?: string; timing?: boolean };
          const payload = action === "exec"
            ? { stdout: "ok\n", stderr: "", code: 0, timedOut: false, truncated: false, ...(inp.timing ? { timing: { helperMs: 3, startupMs: 1, commandMs: 1 } } : {}) }
            : action === "resolve"
              ? inp.scope === "skill-state"
                ? "/opt/skill-state/state.json"
                : inp.timing && !opts.legacyResolveString
                  ? { path: inp.path ?? `${root}/a.txt`, timing: { helperMs: 2, startupMs: 1 } }
                  : (inp.path ?? `${root}/a.txt`)
              : action === "readSkillDir" ? { files: [{ path: "SKILL.md", bytes: 4, sha256: "a".repeat(64), text: "body" }], packageHash: "b".repeat(64) }
                : action === "layerfsMount" ? { mounted: true, path: "/workspace", ...(inp.timing ? { timing: { ms: 12, startupMs: 2, steps: [] } } : {}) }
                  : action === "layerfsCommit"
                    ? opts.commitMode === "unchanged"
                      ? { status: "unchanged", committed: false, commit: "head-1", ...(inp.timing ? { timing: { helperMs: 4, startupMs: 1, cliMs: 2, daemonMs: 2 } } : {}) }
                      : { committed: true, commit: "c1" }
                    : action === "layerfsUnmount" ? { unmounted: true }
                      : { cleared: true };
          return { stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
            async output() { return { stdout: await new Blob([JSON.stringify(payload)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; } };
        },
      };
      const files: NativeFiles = {
        readFile: vi.fn(async () => new Response(encoder.encode("ok"))),
        writeFile: vi.fn(async () => {}),
        stat: vi.fn(async () => ({ type: "file" as const, size: 2n, mode: 420, uid: 1000, gid: 1000, accessedAt: new Date(), modifiedAt: new Date(), changedAt: new Date() })),
        mkdir: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
      };
      return { execUsers, client: nativeSandboxClient({ container: async () => container, files: () => files, workspaceRoot: () => root }) };
    };

    const lfsHarness = makeHelperHarness("/workspace");
    const timedExecSamples: unknown[] = [];
    const execTimedOut = await lfsHarness.client.exec("pwd", { timeoutMs: 5000, timing: true, onTiming: t => timedExecSamples.push(t) });
    expect("timing" in execTimedOut).toBe(false);
    expect(timedExecSamples[0]).toMatchObject({ helperMs: 3, startupMs: 1, commandMs: 1 });
    await lfsHarness.client.readFile("a.txt");
    await lfsHarness.client.writeFile("b.txt", "hi");
    await lfsHarness.client.readSkillDir!("skills/demo");
    await lfsHarness.client.readSkillStateBlob!("state.json");
    await lfsHarness.client.clearOut!();
    await lfsHarness.client.layerfsMount!({ storeBaseUrl: "https://e.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://e.test", r2Bucket: "b", r2Prefix: "p", storeToken: "t", r2AccessKey: "k", r2SecretKey: "s" });
    expect(await lfsHarness.client.layerfsCommit!("m")).toEqual({ status: "unknown", committed: false, commit: "c1" });
    await lfsHarness.client.layerfsUnmount!();

    const unchangedHarness = makeHelperHarness("/workspace", { commitMode: "unchanged", timing: true });
    expect(await unchangedHarness.client.layerfsCommit!("ro", { timing: true })).toMatchObject({
      status: "unchanged",
      committed: false,
      commit: "head-1",
      timing: { helperMs: 4, startupMs: 1, cliMs: 2, daemonMs: 2 },
    });

    const legacyResolveHarness = makeHelperHarness("/workspace", { legacyResolveString: true });
    const legacyTimings: unknown[] = [];
    expect(await legacyResolveHarness.client.readFile("a.txt", { timing: true, onTiming: t => legacyTimings.push(t) })).toMatchObject({ text: "ok" });
    expect(await legacyResolveHarness.client.writeFile("b.txt", "hi", { timing: true, onTiming: t => legacyTimings.push(t) })).toEqual({ bytes: 2 });
    expect(await legacyResolveHarness.client.editFile("a.txt", [{ oldText: "ok", newText: "new" }], { timing: true, onTiming: t => legacyTimings.push(t) })).toEqual({ replaced: 1 });
    expect(legacyTimings).toHaveLength(3);
    for (const sample of legacyTimings) {
      expect(sample).toMatchObject({ ioMs: expect.any(Number) });
      expect((sample as { helperMs?: unknown }).helperMs).toBeUndefined();
    }
    expect(lfsHarness.execUsers).toEqual([
      { action: "exec", user: "1000:1000" },
      { action: "resolve", user: "1000:1000" },
      { action: "resolve", user: "1000:1000" },
      { action: "readSkillDir", user: "1000:1000" },
      { action: "resolve", user: "0:0" },
      { action: "clearOut", user: "0:0" },
      { action: "layerfsMount", user: "0:0" },
      { action: "layerfsCommit", user: "0:0" },
      { action: "layerfsUnmount", user: "0:0" },
    ]);

    const scratchHarness = makeHelperHarness("/scratch");
    await scratchHarness.client.exec("pwd", { timeoutMs: 5000 });
    await scratchHarness.client.readFile("a.txt");
    await scratchHarness.client.readSkillDir!("skills/demo");
    expect(scratchHarness.execUsers).toEqual([
      { action: "exec", user: "0:0" },
      { action: "resolve", user: "0:0" },
      { action: "readSkillDir", user: "0:0" },
    ]);

    // 6. Verify SandboxDO container.monitor() classifies idle runtime signals as warn (no alert/exitCount) and unexpected exits with code/summary
    resetDiagRateLimiterForTest();
    const exitSbx = env.SANDBOX.getByName("exit-diag-test");
    await runInDurableObject(exitSbx, async (inst, state) => {
      const pending: Promise<unknown>[] = [];
      const origWaitUntil = state.waitUntil.bind(state);
      state.waitUntil = p => { pending.push(p); origWaitUntil(p); };

      let rejectMonitor: (error: unknown) => void = () => {};
      const fakeContainer = {
        running: false,
        images: { sandbox: {} },
        start() { fakeContainer.running = true; },
        setInactivityTimeout: async () => {},
        monitor: () => new Promise<void>((_res, rej) => { rejectMonitor = rej; }),
        destroy: async () => { fakeContainer.running = false; },
      };
      (inst as unknown as { container: () => unknown; startRuntime: () => Promise<unknown> }).container = () => fakeContainer;

      await (inst as unknown as { startRuntime: () => Promise<unknown> }).startRuntime();
      rejectMonitor(new Error("runtime signalled the container to exit: 143"));
      await Promise.all(pending.splice(0));

      const afterIdle = await inst.telemetry();
      expect(afterIdle.exitCount).toBe(0);
      expect(afterIdle.lastExitCode).toBeNull();

      fakeContainer.running = false;
      await (inst as unknown as { startRuntime: () => Promise<unknown> }).startRuntime();
      rejectMonitor(new Error("container exited with unexpected exit code: 137"));
      await Promise.all(pending.splice(0));

      const afterCrash = await inst.telemetry();
      expect(afterCrash.exitCount).toBe(1);
      expect(afterCrash.lastExitCode).toBe("exit_137");
    });

    const diagRes = await adminFetch("GET", "/admin/logs?subsystem=sandbox&limit=20");
    expect(diagRes.status).toBe(200);
    const diagLogs = ((await diagRes.json()) as { logs: Array<{ event: string; level: string; code: string; detail?: Record<string, unknown> }> }).logs;
    const idleLog = diagLogs.find(l => l.event === "sandbox_container_exit" && l.code === "runtime_signal_143");
    expect(idleLog).toMatchObject({ level: "warn", code: "runtime_signal_143", detail: { expected: true, signal: "SIGTERM" } });
    const crashLog = diagLogs.find(l => l.event === "sandbox_container_exit" && l.code === "exit_137");
    expect(crashLog).toMatchObject({ level: "error", code: "exit_137", detail: { expected: false, exitCode: 137, signal: "SIGKILL" } });

    const alertsRes = await adminFetch("GET", "/admin/alerts");
    expect(alertsRes.status).toBe(200);
    const alerts = ((await alertsRes.json()) as { alerts: Array<{ kind: string; scope: string; message: string }> }).alerts;
    const exitAlerts = alerts.filter(a => a.kind === "sandbox_error" && a.message.includes("exit_137"));
    expect(exitAlerts).toHaveLength(1);
    expect(alerts.some(a => a.kind === "sandbox_error" && a.message.includes("runtime_signal_143"))).toBe(false);
  });

  it("lists r2:// workspace directories via ObjectFiles.list and r2_list with prefix isolation and permission boundaries", async () => {
    const files = new ObjectFiles(env.ASSETS, "list-unit");
    await Promise.all([
      files.write("materials/alpha-9f2a.txt", "alpha"),
      files.write("materials/随机清单-01.md", "清单内容"),
      files.write("materials/weird_77.log", "log"),
      files.write("materials-2/unrelated.txt", "sibling"),
      files.write(temporaryFileRef("out/tmp.txt"), "temp"),
    ]);

    expect((await files.list("materials/")).files.map(f => f.key)).toEqual([
      "materials/alpha-9f2a.txt",
      "materials/weird_77.log",
      "materials/随机清单-01.md",
    ]);
    expect((await files.list("r2://materials/")).files.map(f => f.key)).toEqual([
      "materials/alpha-9f2a.txt",
      "materials/weird_77.log",
      "materials/随机清单-01.md",
    ]);
    for (const rootPrefix of ["", "r2://", "/", "."]) {
      expect((await files.list(rootPrefix)).files.map(f => f.key)).toEqual([
        "materials-2/unrelated.txt",
        "materials/alpha-9f2a.txt",
        "materials/weird_77.log",
        "materials/随机清单-01.md",
      ]);
    }
    const paged = await files.list("materials/", 2);
    expect(paged.files).toHaveLength(2);
    expect(paged.truncated).toBe(true);
    for (const bad of [".tmp", ".tmp/", ".tmp/out", "r2://.tmp/", "../escape"]) {
      await expect(files.list(bad)).rejects.toThrow("invalid_request");
    }

    const ownerSbx = env.SANDBOX.getByName("owner");
    const childRes = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create("owner", "r2-list-child", {});
    const extScope = "private:10000003";
    await Promise.all([
      ownerSbx.writeObject("materials/alpha-9f2a.txt", "Alpha 内容"),
      ownerSbx.writeObject("materials/随机清单-01.md", "随机正文"),
      ownerSbx.writeObject("materials/weird_77.log", "日志 77"),
      ownerSbx.writeObject("materials-2/unrelated.txt", "不应出现"),
      env.SANDBOX.getByName(childRes.name).writeObject("reports/q4.txt", "子资源报表"),
      env.SANDBOX.getByName("group:200000001").writeObject("shared/agenda.md", "群议程"),
      env.SANDBOX.getByName("ext:" + extScope).writeObject("notes/ext-only.txt", "外部私有"),
    ]);

    const runSpy = vi.spyOn(SandboxDO.prototype, "run");
    const seen = scriptedModel([
      {
        name: "codemode",
        args: {
          code: [
            'const listed = await tools.r2_list({ prefix: "materials/" });',
            'const contents = await Promise.all(listed.files.map(f => tools.read({ path: f.path })));',
            'let dirReadErr = "", r2DirErr = "", conflictErr = "", tmpListErr = "";',
            'try { await tools.read({ path: "r2://materials/" }); } catch (e) { dirReadErr = String(e); }',
            'try { await tools.file_copy({ from: "r2://materials/", to: "/scratch/x" }); } catch (e) { r2DirErr = String(e); }',
            'try { await tools.r2_list({ prefix: "r2://.tmp/" }); } catch (e) { tmpListErr = String(e); }',
            `const childList = await tools.r2_list({ sandboxId: ${JSON.stringify(childRes.id)}, prefix: "reports/" });`,
            'const groupList = await tools.r2_list({ workspace: "qq:group:200000001", prefix: "shared/" });',
            `try { await tools.r2_list({ workspace: "qq:group:200000001", sandboxId: ${JSON.stringify(childRes.id)} }); } catch (e) { conflictErr = String(e); }`,
            'text(JSON.stringify({ listed, contents: contents.map(c => c.text), dirReadErr, r2DirErr, tmpListErr, childKeys: childList.files.map(f => f.key), groupKeys: groupList.files.map(f => f.key), conflictErr }));',
          ].join("\n"),
        },
      },
      { name: "", args: {} },
      {
        name: "codemode",
        args: {
          code: [
            'const own = await tools.r2_list({ prefix: "materials/" });',
            'let wsErr = "", sbxErr = "";',
            'try { await tools.r2_list({ workspace: "group:200000001" }); } catch (e) { wsErr = String(e); }',
            `try { await tools.r2_list({ sandboxId: ${JSON.stringify(childRes.id)} }); } catch (e) { sbxErr = String(e); }`,
            'text(JSON.stringify({ ownCount: own.count, wsErr, sbxErr }));',
          ].join("\n"),
        },
      },
      { name: "", args: {} },
      {
        name: "codemode",
        args: {
          code: [
            'const extList = await tools.r2_list({});',
            'let wsErr = "", sbxErr = "";',
            'try { await tools.r2_list({ workspace: "group:200000001" }); } catch (e) { wsErr = String(e); }',
            `try { await tools.r2_list({ sandboxId: ${JSON.stringify(childRes.id)} }); } catch (e) { sbxErr = String(e); }`,
            'text(JSON.stringify({ extKeys: extList.files.map(f => f.key), wsErr, sbxErr }));',
          ].join("\n"),
        },
      },
      { name: "", args: {} },
      {
        name: "codemode",
        args: { code: 'try { text(JSON.stringify(await tools.r2_list({}))); } catch (e) { text(String(e)); }' },
      },
      { name: "", args: {} },
    ]);

    const owner = env.THREAD.getByName("owner");
    await owner.submit(input(601, "清点工作区 materials/ 目录", 10000001));
    expect(runSpy).not.toHaveBeenCalled();
    expect(seen.requests[0]?.sections.rules).toContain("r2_list");
    expect(seen.requests[0]?.sections.sandbox).toContain("r2_list");

    const ownerSummary = JSON.parse(seen.outputs[0]!.slice(seen.outputs[0]!.indexOf("{"), seen.outputs[0]!.lastIndexOf("}") + 1)) as {
      listed: { count: number; totalBytes: number; truncated: boolean; files: Array<{ key: string; path: string }> };
      contents: string[];
      dirReadErr: string;
      r2DirErr: string;
      tmpListErr: string;
      childKeys: string[];
      groupKeys: string[];
      conflictErr: string;
    };
    expect(ownerSummary.listed.count).toBe(3);
    expect(ownerSummary.listed.truncated).toBe(false);
    expect(ownerSummary.listed.files.map(f => f.path)).toEqual([
      "r2://materials/alpha-9f2a.txt",
      "r2://materials/weird_77.log",
      "r2://materials/随机清单-01.md",
    ]);
    expect(ownerSummary.contents).toEqual(["Alpha 内容", "日志 77", "随机正文"]);
    expect(ownerSummary.dirReadErr).toContain("is_directory");
    expect(ownerSummary.dirReadErr).toContain("r2_list");
    expect(ownerSummary.r2DirErr).toContain("is_directory");
    expect(ownerSummary.r2DirErr).toContain("r2_list");
    expect(ownerSummary.tmpListErr).toContain("invalid_request");
    expect(ownerSummary.tmpListErr).toContain("不支持 r2_list 枚举");
    expect(ownerSummary.childKeys).toEqual(["reports/q4.txt"]);
    expect(ownerSummary.groupKeys).toEqual(["shared/agenda.md"]);
    expect(ownerSummary.conflictErr).toContain("invalid_request");

    // Autonomous turns can list default owner R2 objects, but cannot access workspace="group:..." or sandboxId
    expect(await owner.deliverAutonomous({ messageId: "schedule:r2-list:1", text: "后台清点" })).toBe("accepted");
    await vi.waitFor(() => expect(seen.outputs.length).toBeGreaterThanOrEqual(2), { timeout: 8_000 });
    const autoOut = JSON.parse(seen.outputs[1]!.slice(seen.outputs[1]!.indexOf("{"), seen.outputs[1]!.lastIndexOf("}") + 1)) as {
      ownCount: number;
      wsErr: string;
      sbxErr: string;
    };
    expect(autoOut).toEqual({
      ownCount: 3,
      wsErr: "Error: permission_denied",
      sbxErr: "Error: permission_denied",
    });

    // External QQ turn lists only ext:<scope>, cannot see owner files, and is denied workspace/sandboxId
    await owner.submit(input(602, "外部通道列目录", 10000003));
    const extOut = JSON.parse(seen.outputs[2]!.slice(seen.outputs[2]!.indexOf("{"), seen.outputs[2]!.lastIndexOf("}") + 1)) as {
      extKeys: string[];
      wsErr: string;
      sbxErr: string;
    };
    expect(extOut).toEqual({
      extKeys: ["notes/ext-only.txt"],
      wsErr: "Error: permission_denied",
      sbxErr: "Error: permission_denied",
    });

    // Disabling coding capability in external toolPolicy blocks r2_list
    const pol = await env.REGISTRY.getByName("main").toolPolicy();
    await env.REGISTRY.getByName("main").putToolPolicy({ ...pol.value, external: pol.value.external.filter(id => id !== "coding") }, pol.revision);
    await owner.submit(input(603, "禁用编码后列目录", 10000003));
    expect(seen.outputs[3]).toContain("external_turn_denied");
    expect(runSpy).not.toHaveBeenCalled();
  });

  it("resets container without committing on timed-out exec and records cgroup OOM telemetry & status", async () => {
    // 1. LayerFS timed-out exec must skip layerfsCommit and reset container immediately to kill detached processes
    resetDiagRateLimiterForTest();
    const sbx = fixtureSandbox();
    const commits: string[] = [];
    let unmounted = 0;
    let mounts = 0;
    let resets = 0;
    let fakeReady = false;
    let nextExecResult = { stdout: "partial\n", stderr: "", code: null as number | null, timedOut: true, truncated: false, oomKilled: false };

    await runInDurableObject(sbx, async (inst, state) => {
      const pending: Promise<unknown>[] = [];
      const origWaitUntil = state.waitUntil.bind(state);
      state.waitUntil = p => { pending.push(p); origWaitUntil(p); };

      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      Object.assign(wsDeps, {
        storageMode: () => "layerfs",
        layerfsConfig: async () => ({
          storeBaseUrl: "https://joule.test/_internal/layerfs",
          storeKey: "0".repeat(32),
          r2Endpoint: "https://r2.test",
          r2Bucket: "b",
          r2Prefix: "p",
          storeToken: "tok",
          r2AccessKey: "k",
          r2SecretKey: "s",
        }),
        runtime: {
          ...sandboxRuntimeFixture().client,
          exec: vi.fn(async () => ({ ...nextExecResult })),
          layerfsMount: vi.fn(async () => { fakeReady = true; mounts += 1; return { mounted: true as const, path: "/workspace" }; }),
          layerfsCommit: vi.fn(async (msg: string) => { commits.push(msg); return { committed: true, commit: "c1" }; }),
          layerfsUnmount: vi.fn(async () => { unmounted += 1; return { unmounted: true, stillMounted: false }; }),
        },
        resetRuntime: async () => { resets += 1; const prev = fakeReady; fakeReady = false; return prev; },
        runtimeReady: () => fakeReady,
      });

      const timedOutRun = await inst.run({ operationId: "op-timeout-1", operation: { kind: "exec", command: "setsid sleep 30 & wait", timeoutMs: 1000 } });
      expect(timedOutRun.status).toBe("committed");
      expect(commits).toHaveLength(0);
      expect(unmounted).toBe(0);
      expect(resets).toBeGreaterThanOrEqual(2); // initial ensureRuntime + post-timeout reset
      expect(fakeReady).toBe(false);

      // 2. Subsequent OOM exec re-hydrates LayerFS, commits normal exit=137, increments oomCount, and logs warn diagnostic
      nextExecResult = { stdout: "", stderr: "Killed\n", code: 137, timedOut: false, truncated: false, oomKilled: true };
      const oomRun = await inst.run({ operationId: "op-oom-1", operation: { kind: "exec", command: "python3 alloc.py", timeoutMs: 5000 } });
      expect(oomRun.status).toBe("committed");
      expect(mounts).toBe(2);
      expect(commits).toHaveLength(1);
      await Promise.all(pending.splice(0));

      const tel = await inst.telemetry();
      expect(tel.execCount).toBe(2);
      expect(tel.timeoutCount).toBe(1);
      expect(tel.oomCount).toBe(1);
      expect(typeof tel.lastOomAt).toBe("number");
      expect(tel.exitCount).toBe(0);
    });

    const diagRes = await adminFetch("GET", "/admin/logs?subsystem=sandbox&code=oom_killed&limit=10");
    expect(diagRes.status).toBe(200);
    const diagLogs = ((await diagRes.json()) as { logs: Array<{ event: string; level: string; code: string; detail?: Record<string, unknown> }> }).logs;
    expect(diagLogs.some(l => l.event === "sandbox_exec_oom_killed" && l.level === "warn" && l.detail?.exitCode === 137)).toBe(true);

    // 3. codingTool bash renders clear OOM status + dual-stream bounded output, and nativeSandboxClient validates oomKilled on exec & execSkillBash
    const recorded: Array<{ kind: string; detail: Record<string, unknown> }> = [];
    const codingExt = createCodingExtension({
      allowed: async () => true,
      sandbox: () => sbx,
      record: async (kind, detail) => { recorded.push({ kind, detail: detail as Record<string, unknown> }); },
    });
    const bashTool = codingExt.tools!.find(t => t.name === "bash")!;
    const oomToolRes = await bashTool.execute({ command: "python3 alloc.py", timeout: 5 } as never, { taskId: "oom-1", conversationId: "owner" } as never, BACKGROUND_CONTEXT);
    expect(oomToolRes.isError).toBe(true);
    expect(oomToolRes.output?.[0]).toMatchObject({ type: "text" });
    expect((oomToolRes.output?.[0] as { text: string }).text).toContain("OOM, exit code 137");
    expect(recorded[0]?.detail).toMatchObject({ result: "oom_killed", code: 137, oomKilled: true });

    const nativeClient = nativeSandboxClient({
      container: async () => ({
        async exec(cmd) {
          const action = String(cmd.at(-1) ?? "");
          const payload = action === "execSkillBash"
            ? { stdout: "", stderr: "Killed\n", code: 137, timedOut: false, truncated: false, oomKilled: true, outputs: [] }
            : { stdout: "", stderr: "Killed\n", code: 137, timedOut: false, truncated: false, oomKilled: true };
          return { stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
            async output() { return { stdout: await new Blob([JSON.stringify(payload)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; } };
        },
      }),
    });
    expect((await nativeClient.exec("python3 alloc.py", { timeoutMs: 5000 })).oomKilled).toBe(true);
    expect((await nativeClient.execSkillBash!({ command: "python3 alloc.py", timeoutMs: 5000 })).oomKilled).toBe(true);

    // 4. Real pi-durable + codemode harness preserves 1-line stdout when stderr has >2000 short lines under 48 KiB
    const stderr2100 = Array.from({ length: 2100 }, (_, i) => `err-${i}`).join("\n");
    vi.spyOn(SandboxDO.prototype, "exec").mockResolvedValueOnce({
      stdout: "STDOUT_KEEP_ME\n",
      stderr: stderr2100,
      code: 0,
      timedOut: false,
      truncated: false,
    });
    const seen = scriptedModel([
      {
        name: "codemode",
        args: {
          code: [
            'const out = await tools.bash({ command: "echo ok" });',
            'text(JSON.stringify({',
            '  hasStdout: out.includes("STDOUT_KEEP_ME"),',
            '  hasHeader: out.includes("[stderr]"),',
            '  hasTail: out.includes("err-2099"),',
            '  lines: out.split("\\n").length,',
            '}));',
          ].join("\n"),
        },
      },
      { name: "", args: {} },
    ]);
    await env.THREAD.getByName("owner").submit(input(701, "测试多行 stderr 不吞 stdout", 10000001));
    const harnessCheck = JSON.parse(seen.outputs[0]!.slice(seen.outputs[0]!.indexOf("{"), seen.outputs[0]!.lastIndexOf("}") + 1)) as {
      hasStdout: boolean;
      hasHeader: boolean;
      hasTail: boolean;
      lines: number;
    };
    expect(harnessCheck).toMatchObject({ hasStdout: true, hasHeader: true, hasTail: true });
    expect(harnessCheck.lines).toBeGreaterThan(2000);
  });

  it("distinguishes workspace_setup_failed, persistence_failed, and operation_unknown through SandboxDO, coding tools, model outputs, and ops_logs", async () => {
    let mountBehavior: "fail_mount" | "ok" = "fail_mount";
    let execBehavior: "ok" | "unavailable" = "ok";
    let commitBehavior: "ok" | "fail" = "ok";
    let fakeReady = false;
    const execCalls: string[] = [];
    const encoder = new TextEncoder();

    const setupFailure = {
      failedStep: "mount" as const,
      lastCompletedStep: "branch" as const,
      errorClass: "cli_unavailable" as const,
      exitCode: 125,
      ms: 2643,
      steps: [
        { step: "prepare" as const, status: "ok" as const, ms: 3 },
        { step: "home" as const, status: "ok" as const, ms: 5 },
        { step: "machine" as const, status: "ok" as const, ms: 12 },
        { step: "connect" as const, status: "ok" as const, ms: 120 },
        { step: "attach" as const, status: "ok" as const, ms: 35 },
        { step: "project" as const, status: "skipped" as const, ms: 0 },
        { step: "branch" as const, status: "ok" as const, ms: 60 },
        { step: "mount" as const, status: "failed" as const, ms: 2408 },
      ],
    };

    // 1. nativeSandboxClient strips malformed/leaky issues at boundary while preserving valid setup failures
    const badClient = nativeSandboxClient({
      container: async () => ({
        exec: async () => ({
          output: async () => ({
            exitCode: 1,
            stdout: encoder.encode(JSON.stringify({ error: "workspace_setup_failed", issues: { ...setupFailure, stderr: "https://secret.test/token=abc" } })),
            stderr: new Uint8Array(),
          }),
        }) as unknown as Awaited<ReturnType<NativeContainer["exec"]>>,
      }),
    });
    await expect(badClient.layerfsMount!({
      storeBaseUrl: "https://e.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
      storeToken: "t", r2AccessKey: "k", r2SecretKey: "s",
    })).rejects.toMatchObject({ message: "workspace_setup_failed", issues: undefined });
    expect(parseWorkspaceSetupFailure({ ...setupFailure, extra: "leak" })).toBeUndefined();

    await runInDurableObject(env.SANDBOX.getByName("owner"), async inst => {
      const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
      Object.assign(wsDeps, {
        storageMode: () => "layerfs",
        layerfsConfig: async () => ({
          storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
          storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work",
        }),
        runtimeReady: () => fakeReady,
        resetRuntime: async () => { const prev = fakeReady; fakeReady = false; return prev; },
        runtime: {
          layerfsMount: async () => {
            if (mountBehavior === "fail_mount") throw new SandboxError("workspace_setup_failed", setupFailure);
            fakeReady = true;
            return { mounted: true as const, path: "/workspace" };
          },
          layerfsCommit: async () => {
            if (commitBehavior === "fail") throw new Error("persistence_failed");
            return { committed: true, commit: "c-ok" };
          },
          layerfsUnmount: async () => ({ unmounted: true }),
          exec: async (command: string) => {
            execCalls.push(command);
            if (execBehavior === "unavailable") throw new Error("sandbox_unavailable");
            return { stdout: `ran:${command}`, stderr: "", code: 0, timedOut: false, truncated: false };
          },
          readFile: async () => ({ text: "data", startLine: 1, endLine: 1, totalLines: 1 }),
          writeFile: async () => ({ bytes: 4 }),
          editFile: async () => ({ replaced: 1 }),
          readBlob: async () => new Uint8Array([1]),
        },
      });
    });

    const seen = scriptedModel([
      { name: "codemode", args: { code: 'try { text(await tools.bash({ command: "echo step1" })); } catch (e) { text("M1:" + String(e)); }' } },
      { name: "", args: {} },
      { name: "codemode", args: { code: 'try { text(await tools.bash({ command: "echo step2" })); } catch (e) { text("M2:" + String(e)); }' } },
      { name: "", args: {} },
      { name: "codemode", args: { code: 'try { text(await tools.bash({ command: "echo step3" })); } catch (e) { text("M3:" + String(e)); }' } },
      { name: "", args: {} },
    ]);

    // Scenario A: setup/mount failure -> command never executes, model sees workspace_setup_failed + sanitized steps, logs capture details
    await env.THREAD.getByName("owner").submit(input(811, "冷恢复挂载失败测试", 10000001));
    expect(execCalls).toHaveLength(0);
    const outSetup = seen.outputs[0] ?? "";
    expect(outSetup).toContain("M1:");
    expect(outSetup).toContain("workspace_setup_failed");
    expect(outSetup).toContain("命令尚未执行");
    expect(outSetup).toContain("未产生命令执行副作用");
    expect(outSetup).toContain("步骤=mount");
    expect(outSetup).toContain("最后完成=branch");
    expect(outSetup).toContain("分类=cli_unavailable");
    expect(outSetup).toContain("退出码=125");
    expect(outSetup).toContain("耗时=2643ms");
    expect(outSetup).not.toContain("命令已执行");
    expect(seen.requests[1]?.rawMessages).toContain("workspace_setup_failed");

    const diagRes = await adminFetch("GET", "/admin/logs?subsystem=sandbox&limit=20");
    expect(diagRes.status).toBe(200);
    const diagLogs = ((await diagRes.json()) as { logs: Array<{ event: string; code: string; detail?: Record<string, unknown> }> }).logs;
    const opFail = diagLogs.find(l => l.event === "workspace_op_failed" && l.code === "workspace_setup_failed");
    const toolFail = diagLogs.find(l => l.event === "sandbox_tool_failed" && l.code === "workspace_setup_failed");
    expect(opFail?.detail).toMatchObject({
      op: "exec", sandboxCode: "workspace_setup_failed", failedStep: "mount", lastCompletedStep: "branch",
      errorClass: "cli_unavailable", mountMs: 2643, exitCode: 125,
      completedSteps: "prepare,home,machine,connect,attach,branch",
    });
    expect(toolFail?.detail).toMatchObject({
      tool: "coding_exec", sandboxCode: "workspace_setup_failed", failedStep: "mount", lastCompletedStep: "branch",
      errorClass: "cli_unavailable", mountMs: 2643, exitCode: 125,
    });

    // Scenario B: mount succeeds, exec runs, layerfsCommit fails -> persistence_failed + executed warning + idempotent replay
    mountBehavior = "ok";
    commitBehavior = "fail";
    await env.THREAD.getByName("owner").submit(input(812, "已执行但提交失败测试", 10000001));
    expect(execCalls).toEqual(["echo step2"]);
    const outPersist = seen.outputs[1] ?? "";
    expect(outPersist).toContain("M2:");
    expect(outPersist).toContain("persistence_failed");
    expect(outPersist).toContain("命令已执行，但持久化失败");
    expect(outPersist).toContain("不要盲目重跑有副作用的命令");

    // Scenario C: mount succeeds, exec throws sandbox_unavailable -> operation_unknown + never blindly retry side-effectful commands
    commitBehavior = "ok";
    execBehavior = "unavailable";
    await env.THREAD.getByName("owner").submit(input(813, "执行状态未知测试", 10000001));
    expect(execCalls).toEqual(["echo step2", "echo step3"]);
    const outUnknown = seen.outputs[2] ?? "";
    expect(outUnknown).toContain("M3:");
    expect(outUnknown).toContain("operation_unknown");
    expect(outUnknown).toContain("命令执行状态未知");
    expect(outUnknown).toContain("不要盲目重试有副作用的命令");

    // Verify WorkspaceManager idempotent replay for both persistence_failed and operation_unknown
    execBehavior = "ok";
    commitBehavior = "fail";
    const persistRun = await env.SANDBOX.getByName("owner").run({ operationId: "direct-persist-fail", operation: { kind: "exec", command: "echo once" } });
    expect(persistRun).toEqual({ status: "failed", error: "persistence_failed" });
    const persistReplay = await env.SANDBOX.getByName("owner").run({ operationId: "direct-persist-fail", operation: { kind: "exec", command: "echo once" } });
    expect(persistReplay).toEqual({ status: "failed", error: "persistence_failed" });
    expect(execCalls).toEqual(["echo step2", "echo step3", "echo once"]);

    commitBehavior = "ok";
    execBehavior = "unavailable";
    const unknownRun = await env.SANDBOX.getByName("owner").run({ operationId: "direct-unknown", operation: { kind: "exec", command: "echo maybe" } });
    expect(unknownRun).toEqual({ status: "unknown", operationId: "direct-unknown" });
    execBehavior = "ok";
    const unknownReplay = await env.SANDBOX.getByName("owner").run({ operationId: "direct-unknown", operation: { kind: "exec", command: "echo maybe" } });
    expect(unknownReplay).toEqual({ status: "unknown", operationId: "direct-unknown" });
    expect(execCalls).toEqual(["echo step2", "echo step3", "echo once", "echo maybe"]);
  });

  it("enforces LayerfsQuotaDO atomic ledger, truncation protection, eviction/alarm recovery, and GC/purge sync in real workerd", async () => {
    const signPutOrDel = (method: "PUT" | "DELETE", url: string, accessKey: string, secretKey: string, body = "") => {
      const u = new URL(url);
      const bodyBytes = method === "DELETE" ? new Uint8Array(0) : encoder.encode(body);
      const payloadHash = createHash("sha256").update(bodyBytes).digest("hex");
      const amzDate = "20261214T060000Z";
      const date = amzDate.slice(0, 8);
      const headers: Record<string, string> = { host: u.host, "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash };
      const signed = ["host", "x-amz-content-sha256", "x-amz-date"];
      const canonical = [method, u.pathname, "", signed.map(n => `${n}:${headers[n]}\n`).join(""), signed.join(";"), payloadHash].join("\n");
      const scope = `${date}/auto/s3/aws4_request`;
      const sts = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
      const hmac = (k: Buffer | string, m: string) => createHmac("sha256", k).update(m).digest();
      const kSign = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, date), "auto"), "s3"), "aws4_request");
      headers.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed.join(";")}, Signature=${hmac(kSign, sts).toString("hex")}`;
      return new Request(u.toString(), { method, headers, ...(method === "PUT" ? { body: bodyBytes } : {}) });
    };

    const sbx = env.SANDBOX.getByName("owner");
    const mockStore = { fetch: async () => Response.json({ state: "mark_history", head_seq: 1, incarnation: 1 }) } as unknown as Fetcher;
    await runInDurableObject(sbx, inst => {
      Object.assign((inst as unknown as { env: Record<string, unknown> }).env, {
        LAYERFS_STORE: mockStore,
        LAYERFS_STORE_TOKEN: "test-store-tok",
        LAYERFS_SIGNING_KEY: "test-signing-key",
        LAYERFS_MAX_BYTES: "30",
      });
    });
    expect((await sbx.setStorageMode("layerfs")).storage).toBe("layerfs");
    const initialSummary = await sbx.layerfsSummary();
    const storeKey = initialSummary!.storeKey;
    const prefix = layerfsR2Prefix(storeKey);
    const creds = await mintLayerfsCredentials({ signingKey: "test-signing-key", storeKey, origin: "https://test" });
    const gwEnv = { ...env, LAYERFS_STORE: mockStore, LAYERFS_STORE_TOKEN: "test-store-tok", LAYERFS_SIGNING_KEY: "test-signing-key", LAYERFS_MAX_BYTES: "30" };

    // 1. Concurrent PUTs via real worker.fetch + LayerfsQuotaDO + Miniflare R2 prevent over-allocation
    const race = await Promise.all([
      worker.fetch(signPutOrDel("PUT", `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/a`, creds.r2AccessKey, creds.r2SecretKey, "a".repeat(15)), gwEnv),
      worker.fetch(signPutOrDel("PUT", `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/b`, creds.r2AccessKey, creds.r2SecretKey, "b".repeat(15)), gwEnv),
      worker.fetch(signPutOrDel("PUT", `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/c`, creds.r2AccessKey, creds.r2SecretKey, "c".repeat(15)), gwEnv),
    ]);
    expect(race.map(r => r.status).sort()).toEqual([200, 200, 507]);
    const winner = race[0].status === 200 ? "a" : "b";

    // Steady-state write uses 0 LIST calls and duplicate PUT at 30/30 succeeds
    const dup = await worker.fetch(signPutOrDel("PUT", `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/${winner}`, creds.r2AccessKey, creds.r2SecretKey, "d".repeat(15)), gwEnv);
    expect(dup.status).toBe(200);
    expect(dup.headers.get("X-Layerfs-Storage-Requests")).toBe("list=0,pages=0,head=1,put=1,delete=0");
    expect((await sbx.layerfsSummary())?.bytes).toBe(30);

    // 2. Eviction + stalled lease recovery via real LayerfsQuotaDO alarm (deterministic future alarm, no timer race)
    const quotaStub = env.LAYERFS_QUOTA.getByName(storeKey);
    await worker.fetch(signPutOrDel("DELETE", `${creds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${prefix}packs/${winner}`, creds.r2AccessKey, creds.r2SecretKey), gwEnv);
    const stalled = await quotaStub.reservePut({ storeKey, objectKey: `${prefix}packs/stalled`, newBytes: 15, maxBytes: 30, leaseTtlMs: 60_000 });
    expect(stalled.ok).toBe(true);
    await evictDurableObject(quotaStub);
    await runInDurableObject(quotaStub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE reservations SET expires_at = 1 WHERE status = 'reserved'");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(quotaStub)).toBe(true);
    const healedSummary = await sbx.layerfsSummary();
    expect(healedSummary?.ledgerStatus).toBe("ready");
    expect(healedSummary?.reservedBytes).toBe(0);
    expect(healedSummary?.bytes).toBe(15);

    // 3. Small-page truncation fixture in real LayerfsQuotaDO + Miniflare R2 fails closed then recovers after DELETE
    const truncStoreKey = layerfsStoreKey("existing-truncated-store");
    const truncPrefix = layerfsR2Prefix(truncStoreKey);
    const truncCreds = await mintLayerfsCredentials({ signingKey: "test-signing-key", storeKey: truncStoreKey, origin: "https://test" });
    const truncQuotaStub = env.LAYERFS_QUOTA.getByName(truncStoreKey);
    await Promise.all(Array.from({ length: 5 }, (_, i) =>
      env.ASSETS.put(`${truncPrefix}packs/seed-${i}`, new Uint8Array([1, 2, 3, 4])),
    ));
    await runInDurableObject(truncQuotaStub, inst => {
      const ledger = (inst as unknown as { ledger: LayerfsQuotaLedger }).ledger;
      ledger.setScanBounds({ maxPages: 2, pageLimit: 2 });
    });
    const truncRes = await worker.fetch(signPutOrDel("PUT", `${truncCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${truncPrefix}packs/over`, truncCreds.r2AccessKey, truncCreds.r2SecretKey, "xy"), gwEnv);
    expect(truncRes.status).toBe(507);
    expect(truncRes.headers.get("X-Layerfs-Quota-Status")).toBe("truncated");

    for (let i = 0; i < 2; i++) {
      expect((await worker.fetch(signPutOrDel("DELETE", `${truncCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${truncPrefix}packs/seed-${i}`, truncCreds.r2AccessKey, truncCreds.r2SecretKey), gwEnv)).status).toBe(204);
    }
    const okAfterDel = await worker.fetch(signPutOrDel("PUT", `${truncCreds.r2Endpoint}/${LAYERFS_BUCKET_NAME}/${truncPrefix}packs/ok`, truncCreds.r2AccessKey, truncCreds.r2SecretKey, "xy"), gwEnv);
    expect(okAfterDel.status).toBe(200);
    expect(okAfterDel.headers.get("X-Layerfs-Quota-Status")).toBe("ready");

    // 4. Out-of-band R2 object synced by gc({ dryRun: false }) and cleared by purge() with storeEpoch rotation
    await sbx.purge();
    const postPurgeSummary = await sbx.layerfsSummary();
    expect(postPurgeSummary?.storeEpoch).toBe(1);
    expect(postPurgeSummary?.storeKey).not.toBe(storeKey);
    const postPurgePrefix = layerfsR2Prefix(postPurgeSummary!.storeKey);
    await env.ASSETS.put(`${postPurgePrefix}packs/external`, new Uint8Array(6));
    await sbx.gc({ dryRun: false, graceMs: 0 });
    expect((await sbx.layerfsSummary())?.bytes).toBe(6);
    await sbx.purge();
    expect((await sbx.layerfsSummary())?.storeEpoch).toBe(2);
    expect((await sbx.layerfsSummary())?.bytes).toBe(0);
    expect((await sbx.layerfsSummary())?.objects).toBe(0);
    expect(await env.ASSETS.head(`${postPurgePrefix}packs/external`)).toBeNull();
  });

  it("maintains 3m baseline when disabled, extends active keepalive safely across 3m, and isolates/coalesces prewarm lifecycles", async () => {
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const prevPrewarm = gate();
    let holdMountGate: ReturnType<typeof gate> | null = null;
    try {
      let running = false;
      const timeouts: number[] = [];
      let resolveMonitor: ((code?: unknown) => void) | null = null;
      let mountCalls = 0;
      let unmountCalls = 0;
      let existingOnlyMounts = 0;
      let mountEntered = false;
      let failMount = false;
      let failConfig = false;
      let credTtl = 2 * 3600_000;

      const fakeContainer = {
        images: { sandbox: "lite", sandbox_layerfs: "basic" },
        get running() { return running; },
        start() { running = true; },
        monitor() {
          return new Promise(resolve => { resolveMonitor = resolve; });
        },
        async setInactivityTimeout(ms: number) { timeouts.push(ms); },
        async destroy() { running = false; resolveMonitor?.(0); resolveMonitor = null; },
      };

      const sbx = env.SANDBOX.getByName("owner");
      await runInDurableObject(sbx, async (inst, state) => {
        Object.defineProperty(state, "container", { configurable: true, get: () => fakeContainer });
        const wsDeps = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
        Object.assign(wsDeps, {
          storageMode: () => "layerfs",
          layerfsConfig: async (opts?: { ttlMs?: number; existingOnly?: boolean }) => {
            if (failConfig) throw new Error("layerfs_unconfigured");
            return {
              storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
              storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work",
              expiresAt: now + (opts?.ttlMs ?? credTtl),
              ...(opts?.existingOnly ? { existingOnly: true } : {}),
            };
          },
          runtime: {
            layerfsMount: async (cfg: { existingOnly?: boolean }) => {
              if (holdMountGate) {
                mountEntered = true;
                await holdMountGate.promise;
              }
              mountCalls++;
              if (cfg.existingOnly) existingOnlyMounts++;
              if (failMount) throw new Error("workspace_setup_failed");
              await (inst as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
              return { mounted: true as const, path: "/workspace" };
            },
            layerfsCommit: async () => ({ committed: true, commit: "c-1" }),
            layerfsUnmount: async () => { unmountCalls++; return { unmounted: true, stillMounted: false }; },
            exec: async (cmd: string) => {
              await (inst as unknown as { startRuntime(): Promise<unknown> }).startRuntime();
              return { stdout: `ok:${cmd}`, stderr: "", code: 0, timedOut: false, truncated: false };
            },
            readFile: async () => ({ text: "", startLine: 1, endLine: 1, totalLines: 1 }),
            writeFile: async () => ({ bytes: 1 }),
            editFile: async () => ({ replaced: 1 }),
            readBlob: async () => new Uint8Array([1]),
          },
        });
      });

      // 1. Baseline control (keepalive=false, prewarm=false): uses 3m IDLE_MS (180_000) and settles stopped container
      expect((await sbx.run({ operationId: "op-base-1", operation: { kind: "exec", command: "ls" }, turnId: "t1", turnFirst: true })).status).toBe("committed");
      expect(timeouts.at(-1)).toBe(180_000);
      now += 60_000;
      expect((await sbx.run({ operationId: "op-base-2", operation: { kind: "exec", command: "pwd" }, turnId: "t1", turnFirst: false })).status).toBe("committed");
      expect(timeouts.at(-1)).toBe(180_000);

      // Simulate container idle stop past 3m threshold inside DO context
      now += 185_000;
      await runInDurableObject(sbx, async () => {
        running = false;
        resolveMonitor?.(0);
        resolveMonitor = null;
        await Promise.resolve();
      });
      const afterBaseStop = await sbx.telemetry();
      expect(afterBaseStop.lifecycle.phase).toBe("stopped");
      expect(afterBaseStop.lifecycle.coldStartCount).toBe(1);
      expect(afterBaseStop.lifecycle.warmHitCount).toBe(1);

      // 2. Enable activity keepalive in REGISTRY.opsSettings -> active window extends timeout to 10m across 3m boundary
      const reg = env.REGISTRY.getByName("main");
      const opsSnap = await reg.opsSettings();
      const kaPolicy = defaultSandboxLifecyclePolicy();
      kaPolicy.keepalive.enabled = true;
      kaPolicy.keepalive.maxConsecutiveExtensions = 1;
      await reg.putOpsSettings({ ...opsSnap.value, sandbox: kaPolicy }, opsSnap.revision);
      await sbx.invalidateLifecyclePolicy();

      // Re-arm credentials fresh (ttl 2h) across long keepalive window
      credTtl = 2 * 3600_000;
      now += 10_000;
      expect((await sbx.run({ operationId: "op-ka-1", operation: { kind: "exec", command: "op1" }, turnId: "t2", turnFirst: true })).status).toBe("committed");
      now += 30_000;
      expect((await sbx.run({ operationId: "op-ka-2", operation: { kind: "exec", command: "op2" }, turnId: "t2", turnFirst: false })).status).toBe("committed");
      expect(timeouts.at(-1)).toBe(600_000);

      // Advance 4 minutes (past 3m base threshold while container stays running under keepalive)
      now += 240_000;
      const duringKa = await sbx.lifecycleStatus();
      expect(duringKa.phase).toBe("running_keepalive");
      expect(duringKa.keepaliveActive).toBe(true);
      expect((await sbx.run({ operationId: "op-ka-3", operation: { kind: "exec", command: "op3" }, turnId: "t3", turnFirst: true })).status).toBe("committed");
      const afterKa = await sbx.telemetry();
      expect(afterKa.lifecycle.keepaliveHitCount).toBe(1);
      expect(afterKa.lifecycle.keepaliveExtraSec).toBe(60);
      // Max consecutive extensions = 1 reached, next op falls back to 180_000 baseline
      expect(timeouts.at(-1)).toBe(180_000);

      // 3. Purge resets initialized LayerFS flag; prewarm on uninitialized LayerFS boots container_only cleanly and coalesces with run()
      await sbx.purge();
      expect(running).toBe(false);
      const pwSnap = await reg.opsSettings();
      const pwPolicy = defaultSandboxLifecyclePolicy();
      pwPolicy.prewarm.enabled = true;
      pwPolicy.prewarm.cooldownMs = 5_000;
      await reg.putOpsSettings({ ...pwSnap.value, sandbox: pwPolicy }, pwSnap.revision);
      await sbx.invalidateLifecyclePolicy();

      mountCalls = 0;
      const [pw1, pw2] = await Promise.all([
        sbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" }),
        sbx.prewarm({ threadId: "owner", reason: "explicit_workspace_path" }),
      ]);
      expect(pw1).toEqual({ status: "warmed", mode: "container_only" });
      expect(pw2).toEqual({ status: "coalesced" });
      expect(mountCalls).toBe(0);

      now += 15_000;
      expect((await sbx.run({ operationId: "op-pw-hit-1", operation: { kind: "exec", command: "run1" }, turnId: "t4", turnFirst: true })).status).toBe("committed");
      expect(mountCalls).toBe(1);
      const afterPwHit = await sbx.lifecycleStatus();
      expect(afterPwHit.prewarmHits).toBe(1);
      expect(afterPwHit.prewarmCoalesced).toBe(1);
      expect(afterPwHit.prewarmExtraSec).toBe(15);

      // 4. Initialized LayerFS prewarm uses existingOnly mount; concurrent run() coalesces behind in-flight prewarm; cancelPrewarm does NOT reset used container
      expect(await sbx.cancelPrewarm({ threadId: "owner" })).toEqual({ cancelled: false, reset: false });
      await sbx.resetRuntime();
      expect(running).toBe(false);

      now += 10_000;
      mountEntered = false;
      holdMountGate = gate();
      const prewarmPromise = sbx.prewarm({ threadId: "owner", reason: "recent_workspace" });
      await vi.waitFor(() => expect(mountEntered).toBe(true), { timeout: 3_000, interval: 10 });
      const concurrentRunPromise = sbx.run({ operationId: "op-pw-conc", operation: { kind: "exec", command: "conc" }, turnId: "t5", turnFirst: true });
      await runInDurableObject(sbx, async () => {
        holdMountGate?.open();
        holdMountGate = null;
      });
      const [pwInitRes, concRunRes] = await Promise.all([prewarmPromise, concurrentRunPromise]);
      expect(pwInitRes).toMatchObject({ status: "warmed", mode: "mounted" });
      expect(concRunRes.status).toBe("committed");
      expect(existingOnlyMounts).toBe(1);
      expect((await sbx.lifecycleStatus()).prewarmHits).toBe(2);

      // 5. Unused prewarm stop records waste & triggers cooldown; failure before boot never spawns unmount or double-counts waste
      await sbx.resetRuntime();
      now += 10_000;
      expect(await sbx.prewarm({ threadId: "owner", reason: "recent_workspace" })).toMatchObject({ status: "warmed", mode: "mounted" });
      now += 20_000;
      expect(await sbx.cancelPrewarm({ threadId: "owner" })).toEqual({ cancelled: true, reset: true });
      const wasted = await sbx.lifecycleStatus();
      expect(wasted.prewarmWasted).toBe(1);
      expect(await sbx.prewarm({ threadId: "owner" })).toEqual({ status: "skipped", reason: "cooldown" });

      now += 10_000;
      const unmountsBeforeFail = unmountCalls;
      failConfig = true;
      const failPw = await sbx.prewarm({ threadId: "owner" });
      expect(failPw).toMatchObject({ status: "failed" });
      failConfig = false;
      expect(unmountCalls).toBe(unmountsBeforeFail);
      expect(running).toBe(false);
      const afterFailStats = await sbx.lifecycleStatus();
      expect(afterFailStats.prewarmFailures).toBe(1);
      expect(afterFailStats.prewarmWasted).toBe(1);

      now += 10_000;
      failMount = true;
      expect(await sbx.prewarm({ threadId: "owner" })).toMatchObject({ status: "failed" });
      failMount = false;
      const afterMountFail = await sbx.lifecycleStatus();
      expect(afterMountFail.prewarmFailures).toBe(2);
      expect(afterMountFail.prewarmWasted).toBe(1);

      // 5b. Prior committed ops on scratch must NOT mark a newly switched layerfs workspace as layerfs-initialized
      await runInDurableObject(sbx, async inst => {
        const hostInst = inst as unknown as { currentStorage: string; layerfsInitializedFlag: boolean; workspace: { hasPriorCommittedOps(): boolean; deps: Record<string, unknown> } };
        expect(hostInst.workspace.hasPriorCommittedOps()).toBe(true);
        hostInst.layerfsInitializedFlag = false;
        expect((hostInst.workspace.deps.layerfsInitialized as () => boolean)()).toBe(false);
      });
      now += 10_000;
      const mountsBeforeSwitchPw = mountCalls;
      expect(await sbx.prewarm({ threadId: "owner", reason: "switched_layerfs" })).toEqual({ status: "warmed", mode: "container_only" });
      expect(mountCalls).toBe(mountsBeforeSwitchPw);
      await sbx.resetRuntime();

      // 6. Real demand op succeeds cleanly after prewarm failure and remounts when credentials near expiry
      now += 10_000;
      credTtl = 180_000;
      await sbx.purge();
      expect((await sbx.run({ operationId: "op-cred-1", operation: { kind: "exec", command: "c1" }, turnId: "t6", turnFirst: true })).status).toBe("committed");
      const mountsBeforeExpiry = mountCalls;
      now += 130_000; // within 60s expiry window (50s left) -> remount required
      expect((await sbx.run({ operationId: "op-cred-2", operation: { kind: "exec", command: "c2" }, turnId: "t7", turnFirst: true })).status).toBe("committed");
      expect(mountCalls).toBe(mountsBeforeExpiry + 1);
      prevPrewarm.open();
    } finally {
      if (holdMountGate) {
        await runInDurableObject(env.SANDBOX.getByName("owner"), () => {
          holdMountGate?.open();
        }).catch(() => {});
      }
      prevPrewarm.open();
      nowSpy.mockRestore();
    }
  });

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
