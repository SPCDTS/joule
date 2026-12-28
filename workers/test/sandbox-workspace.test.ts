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
import { MediaRepository, scopePrefix } from "../src/media/repository";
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

describe("sandbox native client, workspace persistence, r2:// and admin API", () => {
  it.each([false, true])("父工作区并发核验只统计历史队列等待，容器运行状态为 %s", async running => {
    await runInDurableObject(fixtureSandbox(), async (inst, state) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      Object.defineProperty(state, "container", { configurable: true, value: { running } });
      const { client, workspace } = inst as unknown as { client: SandboxClient; workspace: WorkspaceManager };
      Object.assign(inst, { isContainerReady: () => true, storeCredsExpiresAt: now + 120_000, daemonCredsExpiresAt: now + 120_000 });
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
          runtimeReady: () => false, resetRuntime: async () => false,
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
    expect(sandboxPath("a/b.py")).toBe("/workspace/a/b.py");
    expect(sandboxPath("/workspace/../out/a.py")).toBe("/out/a.py");
    for (const bad of ["../etc/passwd", "/work/a.py", "/tmp/cache", "/"]) expect(() => sandboxPath(bad)).toThrow("path_denied");
    expect(() => sandboxPath("a\0b")).toThrow("invalid_request");

    const contents = new Map<string, Uint8Array>(), dirs = new Set(["/workspace", "/out"]);
    const missing = (p: string) => Object.assign(new Error("missing"), { name: "SandboxFileError", code: "ENOENT", operation: "stat", path: p, detail: "missing" });
    const container: NativeContainer = {
      async exec(cmd, opts) {
        const inp = await new Response(opts?.stdin as ReadableStream).json() as { path?: string };
        const res = cmd.at(-1) === "exec" ? { stdout: "ok\n", stderr: "", code: 0, timedOut: false, truncated: false }
          : inp.path?.startsWith("/workspace/escape") ? { error: "path_denied" } : inp.path;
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

    contents.set("/workspace/a.md", encoder.encode("\uFEFF中文 alpha beta gamma beta\r\n第二行\r\n"));
    expect(await client.editFile("a.md", [{ oldText: "alpha", newText: "甲" }, { oldText: "gamma", newText: "丙" }])).toEqual({ replaced: 2 });
    expect(new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }).decode(contents.get("/workspace/a.md"))).toBe("\uFEFF中文 甲 beta 丙 beta\r\n第二行\r\n");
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
      const testLayerfsConfig = async () => ({
        storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
        storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000,
      });
      const mgr = new WorkspaceManager({ workspace: "ws:test", bucket: env.ASSETS, storage: state.storage, runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready, layerfsConfig: testLayerfsConfig });
      const execOp = { operationId: "e1", operation: { kind: "exec" as const, command: "create binary" } };
      const res = await mgr.run(execOp);
      expect(res.status).toBe("committed");
      expect(await mgr.run(execOp)).toEqual(res);
      expect(host.executions()).toBe(1);
      await expect(mgr.run({ ...execOp, operation: { kind: "exec", command: "other" } })).rejects.toThrow("operation_conflict");
      expect((await mgr.readBlob("binary.bin")).bytes).toEqual(new Uint8Array([0, 255, 1]));

      host.fail();
      const mgr2 = new WorkspaceManager({ workspace: "ws:u", bucket: env.ASSETS, storage: state.storage, runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready, layerfsConfig: testLayerfsConfig });
      expect((await mgr2.run({ operationId: "uncertain", operation: { kind: "exec", command: "side" } })).status).toBe("unknown");
      expect((await mgr2.run({ operationId: "uncertain", operation: { kind: "exec", command: "side" } })).status).toBe("unknown");
      expect(host.executions()).toBe(2);
    });

    let outCleared = false;
    const outPayload = new TextEncoder().encode("out-report");
    await runInDurableObject(sbx, async inst => {
      const ws = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace;
      const client = sandboxRuntimeFixture().client;
      Object.assign(client, {
        readOutBlob: async () => outPayload,
        clearOut: async () => { outCleared = true; },
        exec: async () => ({
          stdout: "exported",
          stderr: "",
          code: 0,
          timedOut: false,
          truncated: false,
          outFiles: [{ path: "result.txt", bytes: outPayload.byteLength, sha256: sha256Hex(outPayload) }],
        }),
      });
      Object.assign(ws.deps, {
        runtime: client,
        runtimeReady: () => true,
        resetRuntime: async () => true,
        layerfsConfig: async () => ({ storeKey: "0".repeat(32), endpoint: "https://test", token: "tok", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000 }),
      });
      const runOut = await inst.run({ operationId: "exec-with-out", operation: { kind: "exec", command: "build" } });
      expect(runOut.status).toBe("committed");
      expect(outCleared).toBe(true);
      if (runOut.status === "committed" && "outputs" in runOut.result && runOut.result.outputs?.[0]) {
        expect(new TextDecoder().decode(await inst.readObject(runOut.result.outputs[0].path))).toBe("out-report");
      }
    });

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
      Object.assign((inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, {
        runtime: host.client,
        resetRuntime: host.reset,
        runtimeReady: host.ready,
        layerfsConfig: async () => ({ storeKey: "0".repeat(32), endpoint: "https://test", token: "tok", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000 }),
      });
    });
    const res = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create("owner", "r2-src", {});
    await env.SANDBOX.getByName(res.name).writeObject("reports/a.txt", "子资源对象");
    const writeSpy = vi.spyOn(host.client, "writeFile");

    const seen = scriptedModel([
      { name: "codemode", args: { code: `text(await tools.write({path:"r2://reports/a.txt",content:"独立对象"})); text(await tools.file_copy({fromSandboxId:${JSON.stringify(res.id)},from:"r2://reports/a.txt",to:"/workspace/local.txt"}));` } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'text(JSON.stringify(await tools.read({workspace:"qq:group:200000001",path:"r2://shared.txt"})))' } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'let out = ""; try { out += JSON.stringify(await tools.read({path:"r2://reports/a.txt"})); } catch (e) { out += "rerr:" + String(e); } out += "|" + JSON.stringify(await tools.write({path:"r2://trial.txt",content:"私聊文件"})); text(out);' } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'try { text(await tools.write({path:"r2://blocked.txt",content:"禁用"})); } catch (e) { text(String(e)); }' } },
      { name: "sendIM", args: { attachments: [{ path: "r2://trial.txt" }], final: true } },
    ]);

    const owner = env.THREAD.getByName("owner");
    await env.SANDBOX.getByName("group:200000001").writeObject("shared.txt", "跨群只读正文");
    await owner.submit(input(2, "桥接子资源到工作区", 10000001));
    await owner.submit(input(20, "跨会话读取群对象", 10000001));
    expect(seen.outputs.join("\n")).toContain("跨群只读正文");
    expect(new TextDecoder().decode(await sbx.readObject("r2://reports/a.txt"))).toBe("独立对象");
    expect(new TextDecoder().decode((await sbx.readBlob("local.txt")).bytes)).toBe("子资源对象");
    expect(writeSpy).toHaveBeenCalledTimes(1);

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
      Object.assign((inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps, { runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready, layerfsConfig: async () => ({ storeKey: "0".repeat(32), endpoint: "https://test", token: "tok", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000 }) });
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
      Object.assign(ws.deps, { runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready, layerfsConfig: async () => ({ storeKey: "0".repeat(32), endpoint: "https://test", token: "tok", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000 }) });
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
    const purgeTarget = fixtureSandbox();
    await purgeTarget.writeObject("home/notes/a.md", "# Hello");
    await purgeTarget.writeObject("home/projects/b.txt", "data");
    const purged = await purgeTarget.purge();
    expect(purged).toEqual({ reset: false, deletedObjects: 2 });
    expect((await purgeTarget.listObjects("", 100)).files).toHaveLength(0);

    // 2. CloudflareWorkspaceResourcesDO label & delete semantics
    const resDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const defId = defaultSandboxId("owner");
    await expect((async () => await resDo.delete("owner", defId))()).rejects.toThrow("cannot_delete_default_sandbox");
    const labeled = await resDo.create("owner", "op-labeled", { label: "  代码审计  " });
    expect(labeled.label).toBe("代码审计");
    await expect((async () => await resDo.create("owner", "op-blank", { label: "   " }))()).rejects.toThrow("invalid_request");

    const listRes = await adminFetch("GET", "/admin/threads/owner/workspace/resources");
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { assignedSandboxId: string; capacity: number; resources: Array<{ id: string; isDefault: boolean; label?: string; runningSubagents: number }> };
    expect(listJson.assignedSandboxId).toBe(defId);
    expect(listJson.capacity).toBe(SANDBOX_RESOURCE_LIMIT);
    expect(listJson.resources.find(r => r.id === defId)?.isDefault).toBe(true);
    expect(listJson.resources.find(r => r.id === labeled.id)?.label).toBe("代码审计");

    const createHttp = await worker.fetch(new Request("https://test/admin/threads/owner/workspace/resources", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "网页新建" }),
    }), { ...env, ADMIN_TOKEN: TOKEN, LAYERFS_STORE: { fetch: async () => Response.json({ ok: true }) } as unknown as Fetcher, LAYERFS_STORE_TOKEN: "tok", LAYERFS_SIGNING_KEY: "sign" });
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

  it("supports layerfs workspace mode without 48h expiry and scoped GC/purge", async () => {
    const unconfCreate = await adminFetch("POST", "/admin/threads/owner/workspace/resources", { label: "lfs-fail" });
    expect(unconfCreate.status).toBe(400);
    expect(await unconfCreate.json()).toEqual({ error: "layerfs_unconfigured" });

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

    const probeRejected = await adminLfsFetch("POST", "/admin/threads/owner/workspace/resources?layerfsProbe=invalid-branch", { label: "探针拒绝" });
    expect(probeRejected.status).toBe(400);

    const createdLfsRes = await adminLfsFetch("POST", "/admin/threads/owner/workspace/resources", { label: "持久工程" });
    expect(createdLfsRes.status).toBe(201);
    const createdLfs = await createdLfsRes.json() as { id: string; name: string };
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
      (inst as unknown as { layerfsInitializedFlag: boolean }).layerfsInitializedFlag = true;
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
    await runInDurableObject(ownerThread, async (_inst, state) => {
      state.storage.sql.exec("UPDATE subagents SET status='done', ended_at=2 WHERE id=?", busySub);
    });
    expect((await adminLfsFetch("POST", `/admin/threads/owner/workspace/gc?sandboxId=${encodeURIComponent(createdLfs.id)}`, {})).status).toBe(200);

    expect((await adminLfsFetch("DELETE", `/admin/threads/owner/workspace/resources/${encodeURIComponent(createdLfs.id)}`)).status).toBe(200);
    const probeCalls: string[] = [];
    const stagingProbeRes = await worker.fetch(new Request("https://test/admin/threads/owner/workspace/resources?layerfsProbe=invalid-branch", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "探测分支" }),
    }), {
      ...lfsEnv,
      PUBLIC_ORIGIN: "https://joule-staging.spcdts.dev",
      SANDBOX_COLD_TIMING: "1",
      SANDBOX: {
        getByName(name: string) {
          return {
            async armLayerfsMountProbe() {
              probeCalls.push(name);
              return { armed: true };
            },
          };
        },
      } as unknown as typeof env.SANDBOX,
    });
    expect(stagingProbeRes.status).toBe(201);
    const stagingProbe = await stagingProbeRes.json() as { id: string; name: string };
    expect(probeCalls).toEqual([stagingProbe.name]);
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
      await expect(inst.armLayerfsMountProbe()).resolves.toEqual({ armed: true });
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
        images: { sandbox_layerfs: "basic" },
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
            'try { await tools.file_copy({ from: "r2://materials/", to: "/workspace/x" }); } catch (e) { r2DirErr = String(e); }',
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
        images: { sandbox_layerfs: "basic" },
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
        Object.assign((inst as unknown as { client: Record<string, unknown> }).client, {
          layerfsUnmount: async () => { unmountCalls++; return { unmounted: true, stillMounted: false }; },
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

      await runInDurableObject(sbx, async inst => {
        const hostInst = inst as unknown as { layerfsInitializedFlag: boolean; workspace: { hasPriorCommittedOps(): boolean; deps: Record<string, unknown> } };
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

  it("handles legacy resource KV records with storage fields and preserves corrupt records on allocate", async () => {
    const resDo = env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
    const scratchOp = "legacy-scratch-op";
    const layerfsOp = "legacy-layerfs-op";
    const corruptOp = "legacy-corrupt-op";
    const scratchId = "sbx:" + sha256Hex("owner:create:" + scratchOp);
    const layerfsId = "sbx:" + sha256Hex("owner:create:" + layerfsOp);
    const corruptId = "sbx:" + sha256Hex("owner:create:" + corruptOp);
    const scratchName = "resource:" + scratchId.slice(4);
    const layerfsName = "resource:" + layerfsId.slice(4);
    await runInDurableObject(resDo, async (_inst, state) => {
      await state.storage.put(`resource:${scratchId}`, {
        kind: "ready",
        resource: { id: scratchId, owner: "owner", createdAt: 1, kind: "cloudflare", providerId: "cloudflare", name: scratchName, storage: "scratch", label: "legacy-s" },
        fingerprint: JSON.stringify({ providerId: "cloudflare", storage: "scratch", label: "legacy-s" }),
      });
      await state.storage.put(`resource:${layerfsId}`, {
        kind: "ready",
        resource: { id: layerfsId, owner: "owner", createdAt: 2, kind: "cloudflare", providerId: "cloudflare", name: layerfsName, storage: "layerfs" },
        fingerprint: JSON.stringify({ providerId: "cloudflare", storage: "layerfs" }),
      });
      await state.storage.put(`resource:${corruptId}`, { broken: true });
    });

    const listed = await resDo.list("owner");
    const listedIds = listed.resources.map(r => r.id);
    expect(listedIds).toContain(scratchId);
    expect(listedIds).toContain(layerfsId);
    expect("storage" in (listed.resources.find(r => r.id === scratchId) ?? {})).toBe(false);
    expect("storage" in (listed.resources.find(r => r.id === layerfsId) ?? {})).toBe(false);

    expect(await resDo.get("owner", scratchId)).toMatchObject({ id: scratchId, label: "legacy-s" });
    expect(await resDo.get("owner", layerfsId)).toMatchObject({ id: layerfsId });

    const page = await resDo.maintenancePage("owner");
    expect(page.resources.map(r => r.id)).toEqual(expect.arrayContaining([scratchId, layerfsId]));

    const replayedScratch = await resDo.allocate("owner", scratchOp, { label: "legacy-s" });
    expect(replayedScratch.created).toBe(false);
    expect(replayedScratch.resource.id).toBe(scratchId);

    const replayedLayerfs = await resDo.allocate("owner", layerfsOp, {});
    expect(replayedLayerfs.created).toBe(false);
    expect(replayedLayerfs.resource.id).toBe(layerfsId);

    await expect((async () => await resDo.allocate("owner", corruptOp, {}))()).rejects.toThrow("operation_conflict");
    const retainedCorrupt = await runInDurableObject(resDo, (_inst, state) => state.storage.get(`resource:${corruptId}`));
    expect(retainedCorrupt).toEqual({ broken: true });

    expect(await resDo.delete("owner", scratchId)).toMatchObject({ deleted: true });
    expect(await resDo.get("owner", scratchId)).toBeNull();
  });

  it("upgrades legacy scratch workspace_config to layerfs and sweeps legacy scratch R2 prefix and table on gc and purge", async () => {
    const gcSbx = env.SANDBOX.getByName("legacy-scratch-gc");
    const purgeSbx = env.SANDBOX.getByName("legacy-scratch-purge");
    const seedLegacy = async (stub: DurableObjectStub<SandboxDO>) => {
      let legacyKey = "";
      let mounted = false;
      await runInDurableObject(stub, async (inst, state) => {
        legacyKey = `${await scopePrefix("workspace:" + state.id.toString())}/scratch/old.tar.zst`;
        await env.ASSETS.put(legacyKey, "legacy-archive");
        state.storage.sql.exec("CREATE TABLE IF NOT EXISTS workspace_scratch (id INTEGER PRIMARY KEY CHECK (id=1), manifest_json TEXT NOT NULL)");
        state.storage.sql.exec("INSERT OR REPLACE INTO workspace_scratch(id, manifest_json) VALUES (1, '{}')");
        state.storage.sql.exec("INSERT INTO workspace_config(id, storage, layerfs_initialized, store_epoch) VALUES (1, 'scratch', 0, 0) ON CONFLICT(id) DO UPDATE SET storage='scratch', layerfs_initialized=0");
        const ws = (inst as unknown as { workspace: { deps: Record<string, unknown> } }).workspace;
        Object.assign(ws.deps, {
          layerfsConfig: async () => ({
            storeBaseUrl: "https://joule.test/_internal/layerfs", storeKey: "0".repeat(32), r2Endpoint: "https://r2.test", r2Bucket: "b", r2Prefix: "p",
            storeToken: "tok", r2AccessKey: "ak", r2SecretKey: "sk", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000,
          }),
          runtimeReady: () => mounted,
          resetRuntime: async () => { const prev = mounted; mounted = false; return prev; },
          runtime: {
            ...sandboxRuntimeFixture().client,
            layerfsMount: async () => { mounted = true; return { mounted: true as const, path: "/workspace" }; },
            layerfsCommit: async () => ({ committed: true, commit: "c-legacy" }),
            layerfsUnmount: async () => ({ unmounted: true }),
            exec: async () => ({ stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false }),
          },
        });
      });
      return { legacyKey, wasMounted: () => mounted };
    };

    const seededGc = await seedLegacy(gcSbx);
    const execRes = await gcSbx.run({ operationId: "legacy-op-1", operation: { kind: "exec", command: "echo ok" } });
    expect(execRes.status).toBe("committed");
    expect(seededGc.wasMounted()).toBe(true);

    const gcRes = await gcSbx.gc({ dryRun: false });
    expect(gcRes.deleted).toBeGreaterThanOrEqual(1);
    expect(await env.ASSETS.get(seededGc.legacyKey)).toBeNull();
    const gcHasTable = await runInDurableObject(gcSbx, (_i, state) =>
      state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_scratch'").toArray().length,
    );
    expect(gcHasTable).toBe(0);

    const seededPurge = await seedLegacy(purgeSbx);
    await purgeSbx.purge();
    expect(await env.ASSETS.get(seededPurge.legacyKey)).toBeNull();
    const purgeHasTable = await runInDurableObject(purgeSbx, (_i, state) =>
      state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_scratch'").toArray().length,
    );
    expect(purgeHasTable).toBe(0);
  });

  it("preserves original /out filename without UUID prefix when exportAsset omits name", async () => {
    const sbx = fixtureSandbox();
    const payload = encoder.encode("joule-out-content");
    const out = await runInDurableObject(sbx, async inst => {
      const ws = (inst as unknown as { workspace: { deps: { exportOutput(rel: string, bytes: Uint8Array): Promise<{ path: string; name: string; bytes: number }> } } }).workspace;
      return ws.deps.exportOutput("nested/joule-file-abc.txt", payload);
    });
    expect(out.path).toMatch(/^r2:\/\/\.tmp\/\d+\/out\/[0-9a-f-]{36}\/joule-file-abc\.txt$/);
    expect(out.bytes).toBe(payload.byteLength);
    const exported = await sbx.exportAsset(out.path, "owner");
    expect(exported.name).toBe("joule-file-abc.txt");
    const stored = await new MediaRepository({ bucket: env.ASSETS, scope: "owner" }).get(exported.id);
    expect(stored.ref.name).toBe("joule-file-abc.txt");
    expect(stored.bytes).toEqual(payload);
  });

  it("issues pure-HTTP signed upload/download links via r2_transfer_link and streams directly to/from R2 with strict lifecycle and permissions", async () => {
    const ownerSbx = env.SANDBOX.getByName("owner");
    const childRes = await env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner").create("owner", "r2-transfer-child", {});
    const groupSbx = env.SANDBOX.getByName("group:200000001");
    await Promise.all([
      groupSbx.writeObject("shared/group-doc.bin", new Uint8Array([10, 20, 30])),
      env.SANDBOX.getByName(childRes.name).writeObject("sub/item.txt", "child-data"),
    ]);

    const runSpy = vi.spyOn(SandboxDO.prototype, "run");
    const seen = scriptedModel([
      {
        name: "codemode",
        args: {
          code: [
            'const tmpUp = await tools.r2_transfer_link({ direction: "upload", filename: "voice.m4a", maxBytes: 1024 });',
            'const durableUp = await tools.r2_transfer_link({ direction: "upload", path: "r2://inbox/demo.bin" });',
            'const groupDown = await tools.r2_transfer_link({ direction: "download", workspace: "qq:group:200000001", path: "r2://shared/group-doc.bin" });',
            'const groupOneTime = await tools.r2_transfer_link({ direction: "download", workspace: "qq:group:200000001", path: "r2://shared/group-doc.bin", oneTime: true });',
            'const childDown = await tools.r2_transfer_link({ direction: "download", sandboxId: ' + JSON.stringify(childRes.id) + ', path: "r2://sub/item.txt" });',
            'let groupUpErr = "", missingErr = "", dirErr = "", tmpPathErr = "";',
            'try { await tools.r2_transfer_link({ direction: "upload", workspace: "qq:group:200000001", path: "r2://shared/x" }); } catch (e) { groupUpErr = String(e); }',
            'try { await tools.r2_transfer_link({ direction: "download", path: "r2://missing.bin" }); } catch (e) { missingErr = String(e); }',
            'try { await tools.r2_transfer_link({ direction: "download", path: "r2://inbox/" }); } catch (e) { dirErr = String(e); }',
            'try { await tools.r2_transfer_link({ direction: "upload", path: "r2://.tmp/1700000000000/x" }); } catch (e) { tmpPathErr = String(e); }',
            'text(JSON.stringify({ tmpUp, durableUp, groupDown, groupOneTime, childDown, groupUpErr, missingErr, dirErr, tmpPathErr }));',
          ].join("\n"),
        },
      },
      { name: "", args: {} },
      {
        name: "codemode",
        args: {
          code: 'try { text(JSON.stringify(await tools.r2_transfer_link({ direction: "upload" }))); } catch (e) { text(String(e)); }',
        },
      },
      { name: "", args: {} },
    ]);

    const owner = env.THREAD.getByName("owner");
    await owner.submit(input(701, "签发直传链接", 10000001));
    expect(runSpy).not.toHaveBeenCalled();

    const parsed = JSON.parse(seen.outputs[0]!.slice(seen.outputs[0]!.indexOf("{"), seen.outputs[0]!.lastIndexOf("}") + 1)) as {
      tmpUp: { url: string; path: string; oneTime: boolean; maxBytes: number; commands: { curl: string; powershell: string } };
      durableUp: { url: string; path: string; oneTime: boolean };
      groupDown: { url: string; bytes: number; oneTime: boolean };
      groupOneTime: { url: string; bytes: number; oneTime: boolean };
      childDown: { url: string; bytes: number };
      groupUpErr: string;
      missingErr: string;
      dirErr: string;
      tmpPathErr: string;
    };

    expect(parsed.tmpUp.path).toMatch(/^r2:\/\/\.tmp\/\d{13}\/transfer\/[0-9a-f-]{36}\/voice\.m4a$/);
    expect(parsed.tmpUp.oneTime).toBe(true);
    expect(parsed.tmpUp.maxBytes).toBe(1024);
    expect(parsed.tmpUp.commands.curl).toContain("curl -fsS -T");
    expect(parsed.durableUp.path).toBe("r2://inbox/demo.bin");
    expect(parsed.groupDown.bytes).toBe(3);
    expect(parsed.groupDown.oneTime).toBe(false);
    expect(parsed.groupOneTime.oneTime).toBe(true);
    expect(parsed.childDown.bytes).toBe(10);
    expect(parsed.groupUpErr).toContain("permission_denied");
    expect(parsed.missingErr).toContain("not_found");
    expect(parsed.dirErr).toContain("is_directory");
    expect(parsed.tmpPathErr).toContain("invalid_request");

    const getUpload = await worker.fetch(new Request(parsed.tmpUp.url, { method: "GET" }), env);
    expect(getUpload.status).toBe(405);
    expect(getUpload.headers.get("Allow")).toBe("PUT, POST");

    const tooLargeRes = await worker.fetch(new Request(parsed.tmpUp.url, { method: "PUT", body: new Uint8Array(2048), headers: { "Content-Length": "2048" } }), env);
    expect(tooLargeRes.status).toBe(413);

    const formRes = await worker.fetch(new Request(parsed.tmpUp.url, { method: "POST", body: "--x--", headers: { "Content-Type": "multipart/form-data; boundary=x" } }), env);
    expect(formRes.status).toBe(415);

    const audioBytes = new Uint8Array([0, 1, 2, 3, 255, 128, 64]);
    const uploadOk = await worker.fetch(new Request(parsed.tmpUp.url, { method: "PUT", body: audioBytes, headers: { "Content-Type": "audio/mp4", "Content-Length": String(audioBytes.byteLength) } }), env);
    expect(uploadOk.status).toBe(200);
    expect(await uploadOk.json()).toEqual({ ok: true, path: parsed.tmpUp.path, bytes: audioBytes.byteLength });
    expect(await ownerSbx.readObject(parsed.tmpUp.path)).toEqual(audioBytes);

    const replayUp = await worker.fetch(new Request(parsed.tmpUp.url, { method: "PUT", body: new Uint8Array([9]) }), env);
    expect(replayUp.status).toBe(410);

    const chunkedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("hello "));
        controller.enqueue(encoder.encode("world"));
        controller.close();
      },
    });
    const durableRes = await worker.fetch(new Request(parsed.durableUp.url, { method: "POST", body: chunkedBody, duplex: "half" } as RequestInit), env);
    expect(durableRes.status).toBe(200);
    expect(await durableRes.json()).toEqual({ ok: true, path: "r2://inbox/demo.bin", bytes: 11 });
    expect((await ownerSbx.listObjects("inbox/")).files.map(f => f.key)).toEqual(["inbox/demo.bin"]);
    expect(new TextDecoder().decode(await ownerSbx.readObject("inbox/demo.bin"))).toBe("hello world");

    const headRes = await worker.fetch(new Request(parsed.groupDown.url, { method: "HEAD" }), env);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Length")).toBe("3");
    expect(headRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(headRes.headers.get("ETag")).toBeTruthy();
    expect(headRes.headers.get("Content-Disposition")).toContain("group-doc.bin");
    expect(headRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");

    const dl1 = await worker.fetch(new Request(parsed.groupDown.url, { method: "GET" }), env);
    const dl2 = await worker.fetch(new Request(parsed.groupDown.url, { method: "GET" }), env);
    expect(dl1.status).toBe(200);
    expect(dl2.status).toBe(200);
    expect(dl1.headers.get("Accept-Ranges")).toBe("bytes");
    expect(dl1.headers.get("ETag")).toBe(headRes.headers.get("ETag"));
    expect(new Uint8Array(await dl1.arrayBuffer())).toEqual(new Uint8Array([10, 20, 30]));
    expect(new Uint8Array(await dl2.arrayBuffer())).toEqual(new Uint8Array([10, 20, 30]));

    for (const [range, expected, contentRange] of [
      ["bytes=1-2", [20, 30], "bytes 1-2/3"],
      ["bytes=1-", [20, 30], "bytes 1-2/3"],
      ["bytes=-2", [20, 30], "bytes 1-2/3"],
      ["bytes=1-99", [20, 30], "bytes 1-2/3"],
    ] as const) {
      const ranged = await worker.fetch(new Request(parsed.groupDown.url, { headers: { Range: range } }), env);
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("Content-Range")).toBe(contentRange);
      expect(ranged.headers.get("Content-Length")).toBe(String(expected.length));
      expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(new Uint8Array(expected));
    }
    for (const range of ["bytes=3-", "bytes=-0", "bytes=2-1", "bytes=0-1,2-3", "bad", "bytes=-"]) {
      const unsatisfied = await worker.fetch(new Request(parsed.groupDown.url, { headers: { Range: range } }), env);
      expect(unsatisfied.status).toBe(416);
      expect(unsatisfied.headers.get("Content-Range")).toBe("bytes */3");
      expect(unsatisfied.headers.get("Accept-Ranges")).toBe("bytes");
    }
    await ownerSbx.writeObject("inbox/empty.bin", new Uint8Array(0));
    const emptyKey = "joule/v1/object-files/" + env.SANDBOX.idFromName("owner").toString() + "/inbox/empty.bin";
    const emptyLink = await env.REGISTRY.getByName("main").r2TransferIssue({
      direction: "download",
      sandboxScope: env.SANDBOX.idFromName("owner").toString(),
      r2Path: "r2://inbox/empty.bin",
      objectKey: emptyKey,
      filename: "empty.bin",
    });
    const emptyRange = await worker.fetch(new Request(`https://agent.example.com/t/d/${emptyLink.token}`, { headers: { Range: "bytes=0-" } }), env);
    expect(emptyRange.status).toBe(416);
    expect(emptyRange.headers.get("Content-Range")).toBe("bytes */0");
    const strongIfRange = await worker.fetch(new Request(parsed.groupDown.url, { headers: { Range: "bytes=1-1", "If-Range": headRes.headers.get("ETag")! } }), env);
    expect(strongIfRange.status).toBe(206);
    expect(new Uint8Array(await strongIfRange.arrayBuffer())).toEqual(new Uint8Array([20]));
    const mismatchIfRange = await worker.fetch(new Request(parsed.groupDown.url, { headers: { Range: "bytes=1-1", "If-Range": '"different"' } }), env);
    expect(mismatchIfRange.status).toBe(200);
    expect(new Uint8Array(await mismatchIfRange.arrayBuffer())).toEqual(new Uint8Array([10, 20, 30]));
    const weakIfRange = await worker.fetch(new Request(parsed.groupDown.url, { headers: { Range: "bytes=1-1", "If-Range": `W/${headRes.headers.get("ETag")}` } }), env);
    expect(weakIfRange.status).toBe(200);
    expect(new Uint8Array(await weakIfRange.arrayBuffer())).toEqual(new Uint8Array([10, 20, 30]));

    const one1 = await worker.fetch(new Request(parsed.groupOneTime.url, { method: "GET", headers: { Range: "bytes=0-1" } }), env);
    const one2 = await worker.fetch(new Request(parsed.groupOneTime.url, { method: "GET" }), env);
    expect(one1.status).toBe(206);
    expect(new Uint8Array(await one1.arrayBuffer())).toEqual(new Uint8Array([10, 20]));
    expect(one2.status).toBe(410);

    const childDl = await worker.fetch(new Request(parsed.childDown.url, { method: "GET" }), env);
    expect(childDl.status).toBe(200);
    expect(await childDl.text()).toBe("child-data");

    expect((await worker.fetch(new Request("https://agent.example.com/t/d/bad", { method: "GET" }), env)).status).toBe(404);
    expect((await worker.fetch(new Request(parsed.groupDown.url, { method: "PUT", body: "x" }), env)).status).toBe(405);

    await owner.submit(input(702, "外部通道尝试签发直传链接", 10000003));
    expect(seen.outputs[1]).toContain("external_turn_denied");
    expect(runSpy).not.toHaveBeenCalled();

    let registryCalls = 0;
    const countingEnv = {
      ...env,
      REGISTRY: {
        getByName: () => ({
          r2TransferClaim: () => { registryCalls++; throw new Error("unexpected_call"); },
          r2TransferInspect: () => { registryCalls++; throw new Error("unexpected_call"); },
          r2TransferFinishUpload: () => { registryCalls++; throw new Error("unexpected_call"); },
        }),
      },
    } as unknown as typeof env;
    expect((await worker.fetch(new Request("https://agent.example.com/t/u/bad", { method: "PUT", body: "x" }), countingEnv)).status).toBe(404);
    expect((await worker.fetch(new Request("https://agent.example.com/t/d/bad", { method: "GET" }), countingEnv)).status).toBe(404);
    expect((await worker.fetch(new Request("https://agent.example.com/t/d/bad", { method: "HEAD" }), countingEnv)).status).toBe(404);
    expect(registryCalls).toBe(0);

    const realRegistry = env.REGISTRY.getByName("main");
    const finishOutcomes: string[] = [];
    const failingFinishEnv = {
      ...env,
      REGISTRY: {
        getByName: () => ({
          r2TransferClaim: (token: string, direction: "upload" | "download") => realRegistry.r2TransferClaim(token, direction),
          r2TransferInspect: (token: string, direction: "upload" | "download") => realRegistry.r2TransferInspect(token, direction),
          r2TransferFinishUpload: async (_token: string, outcome: "consumed" | "release") => {
            finishOutcomes.push(outcome);
            if (outcome === "consumed") throw new Error("finish_failed");
          },
        }),
      },
    } as unknown as typeof env;
    const issuedFailFinish = await realRegistry.r2TransferIssue({
      direction: "upload",
      sandboxScope: env.SANDBOX.idFromName("owner").toString(),
      r2Path: "r2://inbox/finish-fail.bin",
      objectKey: "joule/v1/object-files/" + env.SANDBOX.idFromName("owner").toString() + "/inbox/finish-fail.bin",
      filename: "finish-fail.bin",
    });
    const failFinishRes = await worker.fetch(
      new Request(`https://agent.example.com/t/u/${issuedFailFinish.token}`, { method: "PUT", body: new Uint8Array([1, 2, 3]), headers: { "Content-Length": "3" } }),
      failingFinishEnv,
    );
    expect(failFinishRes.status).toBe(500);
    expect(finishOutcomes).toEqual(["consumed"]);
    expect((await worker.fetch(new Request(`https://agent.example.com/t/u/${issuedFailFinish.token}`, { method: "PUT", body: new Uint8Array([9]) }), env)).status).toBe(409);

    const recordedDiags: Array<Record<string, unknown>> = [];
    const failingGetEnv = {
      ...env,
      ASSETS: {
        head: (key: string) => env.ASSETS.head(key),
        get: async () => { throw new Error("r2_get_boom"); },
      },
      REQUESTS: {
        getByName: () => ({
          recordDiag: async (record: Record<string, unknown>) => { recordedDiags.push(record); },
        }),
      },
    } as unknown as typeof env;
    const waitList: Promise<unknown>[] = [];
    const fakeCtx = { waitUntil: (p: Promise<unknown>) => { waitList.push(p); } } as unknown as ExecutionContext;
    const dlFailRes = await worker.fetch(new Request(parsed.groupDown.url, { method: "GET", headers: { Range: "bytes=0-1" } }), failingGetEnv, fakeCtx);
    await Promise.all(waitList);
    expect(dlFailRes.status).toBe(500);
    expect(await dlFailRes.json()).toEqual({ ok: false, error: "download_failed" });
    expect(recordedDiags).toHaveLength(1);
    expect(recordedDiags[0]).toMatchObject({ event: "r2_transfer_download_failed", subsystem: "sandbox", stage: "range_get", code: "r2_get_boom", detail: { direction: "download", method: "GET", ranged: true, rangeStart: 0, rangeLength: 2, expectedBytes: 3 } });
    expect(JSON.stringify(recordedDiags[0])).not.toContain(parsed.groupDown.url.split("/").at(-1)!);
    expect(JSON.stringify(recordedDiags[0])).not.toContain("group-doc.bin");
  });

});
