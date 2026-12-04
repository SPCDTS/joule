import { createHash } from "node:crypto";
import { env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCRATCH_TTL_MS, WorkspaceManager } from "../src/sandbox/workspace";
import type { SandboxClient } from "../src/sandbox/client";
import { cleanupTemporaryObjects, ObjectFiles, temporaryFileRef, persistentFileKey } from "../src/sandbox/object-files";
import { createWorkspaceAdminApi } from "../src/sandbox/admin";
import { SandboxDO } from "../src/sandbox/do";
import { runtime } from "./sandbox-runtime-fixture";
import { LEGACY_ASSET_PREFIX, sha256 } from "../src/media/model";
import { scopePrefix } from "../src/media/repository";
import { inspectWorkspaceSkill, publishWorkspaceSkill, type SkillSandboxApi } from "../src/tools/workspace-admin";
import { scriptedModel } from "./events-helpers";
import { input, syncedView } from "./helpers";

describe("workspace persistence and gc", () => {
  afterEach(async () => { await reset(); vi.restoreAllMocks(); });

  describe("ObjectFiles 与管理台工作区视图", () => {
    it("自动附件和子资源产物跨资源到期回收，长期文件和新产物继续可读，管理 API 支持列表/下载/删除", async () => {
      const now = Date.now(), old = now - 8 * 86400_000;
      const owner = new ObjectFiles(env.ASSETS, "owner"), child = new ObjectFiles(env.ASSETS, "child");
      const attachment = temporaryFileRef("attachments/monthly.csv", old), output = child.outputPrefix("report", old) + "/output.txt";
      const fresh = child.outputPrefix("report", now) + "/output.txt", saved = "attachments/monthly.csv";
      await owner.write(attachment, "old");
      await child.write(output, "old");
      await child.write(fresh, "fresh");
      await owner.write(persistentFileKey(saved), "saved");
      expect(() => persistentFileKey(attachment)).toThrow("invalid_request");
      await expect(owner.read(fresh)).rejects.toThrow("not_found");
      await cleanupTemporaryObjects(env.ASSETS, now);
      await expect(owner.read(attachment)).rejects.toThrow("not_found");
      await expect(child.read(output)).rejects.toThrow("not_found");
      expect(new TextDecoder().decode(await owner.read(saved))).toBe("saved");
      expect(new TextDecoder().decode(await child.read(fresh))).toBe("fresh");

      const sandbox = env.SANDBOX.getByName("owner");
      await sandbox.writeObject("docs/spec.txt", "规范正文");
      await env.ASSETS.put(`${LEGACY_ASSET_PREFIX}/object-files/${env.SANDBOX.idFromName("owner")}/legacy/old.txt`, "遗留对象");
      const api = createWorkspaceAdminApi({ authorize: async () => {}, sandbox: () => sandbox });
      const summary = await api.summary();
      expect(summary.container).toBe("unavailable");
      expect(summary.scratch.hasBackup).toBe(false);
      expect(summary.objects.files.map(f => f.key).sort()).toEqual(["docs/spec.txt", "legacy/old.txt"]);
      const downloaded = await api.download({ key: "docs/spec.txt" });
      expect(new TextDecoder().decode(downloaded.bytes)).toBe("规范正文");
      expect(new TextDecoder().decode((await api.download({ key: "legacy/old.txt" })).bytes)).toBe("遗留对象");
      expect(await api.remove({ key: "docs/spec.txt" })).toEqual({ deleted: true, key: "docs/spec.txt" });
      expect(await api.remove({ key: "legacy/old.txt" })).toEqual({ deleted: true, key: "legacy/old.txt" });
      expect((await api.summary()).objects.files).toEqual([]);
      await expect(api.download({ key: ".tmp/1700000000000/secret" })).rejects.toThrow("invalid_request");
    });

    it("二进制输出按 /scratch 读写并校验 operation_conflict，目录删除生效", async () => {
      await runInDurableObject(env.SANDBOX.getByName("binary-output"), async (_instance, state) => {
        const first = runtime(), deps = { workspace: "workspace:binary", bucket: env.ASSETS, storage: state.storage, runtime: first.client, resetRuntime: first.reset, runtimeReady: first.ready };
        const manager = new WorkspaceManager(deps), path = "/scratch/.codemode/output/image.png", data = new Uint8Array([17, 0, 255, 128, 23]).subarray(1, 4);
        expect((await manager.run({ operationId: "dir", operation: { kind: "mkdir", path: "/scratch/.codemode/output" } })).status).toBe("committed");
        const write = { operationId: "image", operation: { kind: "writeBytes" as const, path, data } };
        const result = await manager.run(write);
        expect(result).toMatchObject({ status: "committed", result: { bytes: 3 } });
        expect(await manager.run(write)).toEqual(result);
        expect((await manager.readBlob(path)).bytes).toEqual(data);
        await expect(manager.run({ ...write, operation: { ...write.operation, data: new Uint8Array([0, 255, 129]) } })).rejects.toThrow("operation_conflict");
        expect((await manager.run({ operationId: "remove", operation: { kind: "remove", path: "/scratch/.codemode/output" } })).status).toBe("committed");
        await expect(manager.readBlob(path)).rejects.toThrow("not_found");
      });
    });

    it("write/exec 运行与稳定操作幂等，冲突参数拒绝", async () => {
      await runInDurableObject(env.SANDBOX.getByName("persistence-test"), async (_instance, state) => {
        const first = runtime(), deps = { workspace: "workspace:test", bucket: env.ASSETS, storage: state.storage, runtime: first.client, resetRuntime: first.reset, runtimeReady: first.ready };
        const manager = new WorkspaceManager(deps);
        const write = await manager.run({ operationId: "w", operation: { kind: "write", path: "note.txt", text: "中文" } });
        expect(write.status).toBe("committed");
        const execute = { operationId: "e", operation: { kind: "exec" as const, command: "create binary" } };
        const result = await manager.run(execute);
        expect(result.status).toBe("committed");
        expect(await manager.run(execute)).toEqual(result);
        expect(first.executions()).toBe(1);
        await expect(manager.run({ ...execute, operation: { kind: "exec", command: "different" } })).rejects.toThrow("operation_conflict");
        expect((await manager.readBlob("binary.bin")).bytes).toEqual(new Uint8Array([0, 255, 1]));
        const read = await manager.run({ operationId: "read", operation: { kind: "read", path: "note.txt" } });
        expect(read).toMatchObject({ status: "committed", result: { text: "中文" } });
      });
    });

    it("命令失联保存 unknown，重建后相同 ID 不再次执行", async () => {
      await runInDurableObject(env.SANDBOX.getByName("unknown-test"), async (_instance, state) => {
        const host = runtime(); host.fail();
        const deps = { workspace: "workspace:unknown", bucket: env.ASSETS, storage: state.storage, runtime: host.client, resetRuntime: host.reset, runtimeReady: host.ready };
        const input = { operationId: "uncertain", operation: { kind: "exec" as const, command: "side effect" } };
        expect((await new WorkspaceManager(deps).run(input)).status).toBe("unknown");
        expect((await new WorkspaceManager(deps).run(input)).status).toBe("unknown");
        expect(host.executions()).toBe(1);
      });
    });
  });
});

describe("workspace admin skill publish", () => {
  afterEach(async () => { await reset(); });

  it("检查 /scratch 技能目录并计算 packageHash 后发布，目录变更或旧版本拒绝覆盖", async () => {
    const body = "---\nname: demo\ndescription: 中文示例技能\n---\n先读取 references/guide.md，再执行。";
    const guide = "这是配套说明。";
    const enc = new TextEncoder();
    let packageHash = await sha256("v1");
    let currentGuide = guide;
    const readPaths: string[] = [];
    const sandbox: SkillSandboxApi = {
      readSkillDir: async path => {
        readPaths.push(path);
        const bodyBytes = enc.encode(body), guideBytes = enc.encode(currentGuide);
        return {
          packageHash,
          files: [
            { path: "SKILL.md", bytes: bodyBytes.byteLength, sha256: await sha256(bodyBytes), text: body },
            { path: "references/guide.md", bytes: guideBytes.byteLength, sha256: await sha256(guideBytes), text: currentGuide },
          ],
        };
      },
    };
    const registry = env.REGISTRY.getByName("main");
    const inspection = await inspectWorkspaceSkill(sandbox, registry, { path: "/scratch/skills/demo" });
    expect(inspection).toMatchObject({ name: "demo", description: "中文示例技能", packageHash, expectedRevision: "absent" });
    const request = { path: "skills/demo", packageHash: inspection.packageHash, expectedRevision: inspection.expectedRevision };
    expect(await publishWorkspaceSkill(sandbox, registry, request)).toMatchObject({ ok: true, value: { name: "demo", revision: expect.any(String) } });
    expect((await registry.skillGet("demo"))?.files).toEqual({ "references/guide.md": "这是配套说明。" });
    expect(readPaths).toEqual(["/scratch/skills/demo", "/scratch/skills/demo"]);

    // 若发布前目录内容改变，packageHash 校验拒绝发布
    currentGuide = "已篡改";
    packageHash = await sha256("v2");
    await expect(publishWorkspaceSkill(sandbox, registry, request)).rejects.toThrow("skill_package_changed");

    // 重新 inspect 拿到新 packageHash，用旧 expectedRevision 发布返回 Registry 冲突
    const nextInspection = await inspectWorkspaceSkill(sandbox, registry, { path: "skills/demo" });
    expect(await publishWorkspaceSkill(sandbox, registry, { path: "skills/demo", packageHash: nextInspection.packageHash, expectedRevision: "absent" }))
      .toMatchObject({ ok: false, conflict: { revision: await registry.skillRevision("demo") } });
  });
});

describe("cloudflare workspace resources", () => {
  afterEach(async () => { await reset(); vi.restoreAllMocks(); });
  const resources = () => env.CLOUDFLARE_WORKSPACE_RESOURCES.getByName("owner");
  const resourceId = (seed: string) => "sbx:" + createHash("sha256").update(seed).digest("hex");
  const legacyResource = (seed: string, name: string) => ({
    id: resourceId(seed), owner: "owner", kind: "cloudflare", providerId: "cloudflare", name, createdAt: 42,
  });

  it("维护页继续扫描登记表，只返回当前 owner 已就绪的 Cloudflare 工作区", async () => {
    const expected = Array.from({ length: 7 }, (_, index) => legacyResource("maintenance:" + index, "resource:maintenance-" + index));
    await runInDurableObject(resources(), async (_instance, state) => {
      for (const resource of expected) await state.storage.put("resource:" + resource.id, { kind: "ready", resource });
      await state.storage.put("resource:foreign", { kind: "ready", resource: { ...legacyResource("foreign", "group:200000001"), owner: "group:200000001" } });
      await state.storage.put("resource:preparing", { kind: "preparing", resource: legacyResource("preparing", "resource:preparing"), fingerprint: "" });
      await state.storage.put("resource:remote", { kind: "ready", resource: { id: "remote", kind: "remote" } });
    });
    const collected: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await resources().maintenancePage("owner", cursor);
      expect(page.resources.length).toBeLessThanOrEqual(5);
      collected.push(...page.resources.map(resource => resource.id)); cursor = page.cursor;
    } while (cursor);
    expect(collected.sort()).toEqual(expected.map(resource => resource.id).sort());
  });

  it("保留旧 Cloudflare ID 和物理名称，旧远程记录不出现也不占创建配额", async () => {
    const existing = legacyResource("owner:create:legacy", "resource:old-physical");
    const oldRemote = Array.from({ length: 256 }, (_, index) => {
      const id = resourceId("old-remote:" + index);
      return { id, owner: "owner", kind: "remote", providerId: "remote:legacy", workspace: id };
    });
    await runInDurableObject(resources(), async (_instance, state) => {
      for (const resource of oldRemote) {
        await state.storage.put("resource:" + resource.id, { kind: "ready", resource });
      }
      await state.storage.put("resource:" + existing.id, { kind: "ready", resource: existing, fingerprint: '{"providerId":"cloudflare"}' });
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await evictDurableObject(resources());
    const list = await resources().list("owner");
    expect(await runInDurableObject(resources(), (_instance, state) => state.storage.getAlarm())).toBeNull();
    expect(list.assignedSandboxId).toBe(resourceId("owner:cloudflare"));
    expect(list.resources).toEqual(expect.arrayContaining([existing, expect.objectContaining({ id: list.assignedSandboxId, name: "owner" })]));
    expect(list.resources).toHaveLength(2);
    expect(await resources().get("owner", oldRemote[0]!.id)).toBeNull();
    expect(await resources().get("group:200000001", existing.id)).toBeNull();
    expect(await resources().create("owner", "legacy", {})).toEqual(existing);
    expect((await resources().create("owner", "new", {})).id).toBe(resourceId("owner:create:new"));

    const legacyWithSource = { ...legacyResource("owner:create:with-source", "resource:with-source"), sourceId: list.assignedSandboxId };
    await runInDurableObject(resources(), async (_instance, state) => {
      await state.storage.put("resource:" + legacyWithSource.id, {
        kind: "ready", resource: legacyWithSource,
        fingerprint: JSON.stringify({ providerId: "cloudflare", sourceId: legacyWithSource.sourceId }),
      });
    });
    expect((await resources().list("owner")).resources).toEqual(expect.arrayContaining([legacyWithSource]));
    expect(await resources().get("owner", legacyWithSource.id)).toEqual(legacyWithSource);
    const maintained = [];
    for (let cursor: string | undefined; ; ) {
      const page = await resources().maintenancePage("owner", cursor);
      maintained.push(...page.resources);
      if (!page.cursor) break;
      cursor = page.cursor;
    }
    expect(maintained).toEqual(expect.arrayContaining([legacyWithSource]));
    await runInDurableObject(resources(), async r => {
      await expect(r.create("owner", "blocked-source", { sourceId: legacyWithSource.id })).rejects.toThrow("invalid_request");
    });
  });
});

describe("owner workspace read", () => {
  afterEach(async () => { await reset(); vi.restoreAllMocks(); });
  const groupA = "group:200000001", groupB = "group:200000002";
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);

  async function seed(workspace: string, label: string) {
    const sandbox = env.SANDBOX.getByName(workspace);
    await sandbox.writeObject("r2://out/report.md", "首行\n" + label + "\n末行");
    await sandbox.writeObject("r2://out/image.png", png);
  }

  it.each(["qq", "web"] as const)("owner %s 使用原 read 读取多个群的 r2:// 持久对象，保留分段和图片格式且不启动运行时", async channel => {
    await seed(groupA, "甲群内容");
    await seed(groupB, "乙群内容");
    const run = vi.spyOn(SandboxDO.prototype, "run");
    const seen = scriptedModel([{ name: "codemode", args: { code: [
      'text((await tools.read({workspace:"group:200000001",path:"r2://out/report.md",offset:2,limit:1})).text);',
      'text((await tools.read({workspace:"group:200000002",path:"out/report.md"})).text);',
      'const picture=await tools.read({workspace:"group:200000001",path:"r2://out/image.png"});text(picture);',
      'try { await tools.write({workspace:"group:200000001",path:"out/report.md",content:"禁止改写"}); } catch(error) { text(String(error)); }',
      'try { await tools.read({workspace:"group:200000001",path:"../../outside"}); } catch(error) { text(String(error)); }',
    ].join("\n") } }]);
    const thread = env.THREAD.getByName("owner");
    if (channel === "web") {
      await thread.submitWeb("owner", crypto.randomUUID(), "查看群产物");
      await expect.poll(async () => (await (await syncedView("owner")).chatView("owner")).active, { timeout: 5000 }).toBe(0);
    } else await thread.submit(input(1, "查看群产物", 10000001));
    const output = seen.outputs.join("\n");
    expect(output).toContain("甲群内容\n\n[Showing lines 2-2 of 3. Use offset=3 to continue.]");
    expect(output).toContain("乙群内容");
    expect(output).toContain('"kind":"image"');
    expect(output).toContain("iVBORw0KGgoA/w==");
    expect(output).toContain("invalid_request");
    expect(run).not.toHaveBeenCalled();
  });

  it.each([10000001, 10000004])("群回合中的用户 %s 不获得跨群读取权", async actor => {
    await seed(groupB, "乙群私有内容");
    const read = vi.spyOn(SandboxDO.prototype, "readObject");
    const seen = scriptedModel([{ name: "codemode", args: { code: 'text(await tools.read({workspace:"group:200000002",path:"r2://out/report.md"}));' } }]);
    await env.THREAD.getByName(groupA).submit(input(1, "跨群查看", actor, 200000001, true));
    expect(seen.outputs.join("\n")).toContain("permission_denied");
    expect(read).not.toHaveBeenCalled();
  });

  it("owner 任务撤销后下一次跨群读取立即拒绝", async () => {
    await seed(groupA, "授权期间可读");
    const original = SandboxDO.prototype.readObject;
    const read = vi.spyOn(SandboxDO.prototype, "readObject").mockImplementationOnce(async function (this: SandboxDO, key) {
      const value = await original.call(this, key);
      await runInDurableObject(env.THREAD.getByName("owner"), (_instance, state) => { state.storage.sql.exec("UPDATE sandbox_tasks SET revoked_at=1"); });
      return value;
    });
    const seen = scriptedModel([{ name: "codemode", args: { code: 'text((await tools.read({workspace:"group:200000001",path:"r2://out/report.md"})).text);text(await tools.read({workspace:"group:200000001",path:"r2://out/report.md"}));' } }]);
    await env.THREAD.getByName("owner").submit(input(1, "查看群产物", 10000001));
    expect(read).toHaveBeenCalledTimes(1);
    expect(seen.outputs.join("\n")).toContain("授权期间可读");
    expect(seen.outputs.join("\n")).toContain("本回合无权使用沙箱工具");
  });

  it("/scratch 任务态跨冷启恢复、无变化跳过备份，48 小时到期后自动清理 R2", async () => {
    await runInDurableObject(env.SANDBOX.getByName("scratch-ttl"), async (_instance, state) => {
      const workspace = "workspace:scratch-ttl";
      const prefix = `${await scopePrefix(workspace)}/scratch`;
      let scratchFiles = new Map<string, string>();
      const makeHost = () => {
        const base = runtime();
        const refresh = async () => ({
          empty: scratchFiles.size === 0,
          signature: await sha256([...scratchFiles.entries()].map(([k, v]) => `${k}:${v}`).join("|")),
        });
        const client = {
          ...base.client,
          async exec(cmd: string) {
            if (cmd === "write-scratch") scratchFiles.set("tmp.py", "print(1)");
            return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false, scratch: await refresh() };
          },
          scratchFingerprint: refresh,
          backupScratch: vi.fn(async () => {
            const id = crypto.randomUUID(), raw = JSON.stringify([...scratchFiles]);
            await env.ASSETS.put(`${prefix}/${id}.tar.zst`, raw);
            return { id, dir: "/scratch", size: raw.length, sha256: await sha256(raw), format: "tar+zstd/1" as const };
          }),
          restoreScratch: vi.fn(async record => {
            const obj = await env.ASSETS.get(`${prefix}/${record.id}.tar.zst`);
            expect(obj).not.toBeNull();
            scratchFiles = new Map(JSON.parse(await obj!.text()) as Array<[string, string]>);
          }),
        };
        return { ...base, client };
      };

      const h1 = makeHost();
      const m1 = new WorkspaceManager({ workspace, bucket: env.ASSETS, storage: state.storage, runtime: h1.client, resetRuntime: h1.reset, runtimeReady: h1.ready });
      expect((await m1.run({ operationId: "s1", operation: { kind: "exec", command: "write-scratch", cwd: "/scratch" } })).status).toBe("committed");
      expect(h1.client.backupScratch).toHaveBeenCalledTimes(1);

      expect((await m1.run({ operationId: "s2", operation: { kind: "exec", command: "noop", cwd: "/scratch" } })).status).toBe("committed");
      expect(h1.client.backupScratch).toHaveBeenCalledTimes(1);

      scratchFiles = new Map();
      const h2 = makeHost();
      const m2 = new WorkspaceManager({ workspace, bucket: env.ASSETS, storage: state.storage, runtime: h2.client, resetRuntime: h2.reset, runtimeReady: h2.ready });
      await m2.run({ operationId: "s3", operation: { kind: "exec", command: "noop", cwd: "/scratch" } });
      expect(h2.client.restoreScratch).toHaveBeenCalledTimes(1);
      expect(scratchFiles.get("tmp.py")).toBe("print(1)");

      const row = state.storage.sql.exec<{ record_json: string }>("SELECT record_json FROM workspace_scratch WHERE id = 1").one();
      const rec = JSON.parse(row.record_json) as { id: string };
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + SCRATCH_TTL_MS + 1000);
      expect(await m2.cleanupExpiredScratch()).toEqual({ cleared: true });
      expect(await env.ASSETS.head(`${prefix}/${rec.id}.tar.zst`)).toBeNull();
    });
  });

  it("SandboxDO 协调 scratch TTL 闹钟，单轮 gc 回收孤儿 scratch，R2 删除失败保留退避", async () => {
    const stub = env.SANDBOX.getByName("scratch-do-alarm");
    await runInDurableObject(stub, async (instance, state) => {
      if (!(instance instanceof SandboxDO)) throw new Error("expected SandboxDO");
      const workspace = "workspace:" + state.id.toString();
      const scratchPrefix = `${await scopePrefix(workspace)}/scratch`;
      let containerRunning = false;
      const proxied = new Proxy(state, {
        get: (target, prop) => {
          if (prop === "container") {
            return {
              get running() { return containerRunning; },
              images: { sandbox: "registry.test/native:1" },
              start: () => { containerRunning = true; },
              monitor: () => new Promise<void>(() => {}),
              setInactivityTimeout: async () => {},
              destroy: async () => { containerRunning = false; },
            };
          }
          const val: unknown = Reflect.get(target, prop);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      Object.defineProperty(instance, "ctx", { value: proxied });

      const base = runtime();
      let scratchFiles = new Map<string, string>();
      const fp = async () => ({
        empty: scratchFiles.size === 0,
        signature: await sha256([...scratchFiles.entries()].map(([k, v]) => `${k}:${v}`).join("|")),
        totalBytes: 8,
        fileCount: scratchFiles.size,
        overLimit: false,
      });
      const internalClient = (instance as unknown as { client: SandboxClient }).client;
      Object.assign(internalClient, {
        readBlob: base.client.readBlob.bind(base.client),
        scratchFingerprint: fp,
        backupScratch: async () => {
          const id = crypto.randomUUID(), raw = JSON.stringify([...scratchFiles]);
          await env.ASSETS.put(`${scratchPrefix}/${id}.tar.zst`, raw);
          return { id, dir: "/scratch", size: raw.length, sha256: await sha256(raw), format: "tar+zstd/1" as const };
        },
        restoreScratch: async () => {},
        exec: async (cmd: string) => {
          if (cmd === "write-scratch") scratchFiles.set("work.txt", "scratch");
          return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false, scratch: await fp() };
        },
      });

      const run = await instance.run({ operationId: "s-init", operation: { kind: "exec", command: "write-scratch", cwd: "/scratch" } });
      expect(run.status).toBe("committed");
      const row = state.storage.sql.exec<{ record_json: string; expires_at: number }>("SELECT record_json, expires_at FROM workspace_scratch WHERE id = 1").one();
      const activeId = (JSON.parse(row.record_json) as { id: string }).id;
      expect(await state.storage.getAlarm()).toBe(row.expires_at);

      const orphanA = `${scratchPrefix}/0000-orphan-a.tar.zst`;
      const orphanB = `${scratchPrefix}/zzzz-orphan-b.tar.zst`;
      await env.ASSETS.put(orphanA, "orphan-a");
      await env.ASSETS.put(orphanB, "orphan-b");
      const gcNow = row.expires_at - 60_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(gcNow);
      const report = await instance.gc({ dryRun: false, graceMs: 3600_000, batchSize: 1 });
      expect(report).toMatchObject({ candidates: 2, deleted: 2, dryRun: false });
      expect(await env.ASSETS.head(orphanA)).toBeNull();
      expect(await env.ASSETS.head(orphanB)).toBeNull();
      expect(await env.ASSETS.head(`${scratchPrefix}/${activeId}.tar.zst`)).not.toBeNull();
      expect(await state.storage.getAlarm()).toBe(row.expires_at);

      nowSpy.mockReturnValue(row.expires_at + 1000);
      const delFail = vi.spyOn(env.ASSETS, "delete").mockRejectedValueOnce(new Error("r2_unavailable"));
      await instance.alarm();
      delFail.mockRestore();
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM workspace_scratch").one().n).toBe(1);
      expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(row.expires_at + 1000 + 300_000);

      await instance.alarm();
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM workspace_scratch").one().n).toBe(0);
      expect(await env.ASSETS.head(`${scratchPrefix}/${activeId}.tar.zst`)).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("提交冲突或 /scratch 超配额时回滚未提交 R2 产物且保留前一版本", async () => {
    await runInDurableObject(env.SANDBOX.getByName("rollback-consistency"), async (_instance, state) => {
      const workspace = "workspace:rollback-consistency";
      const prefix = `${await scopePrefix(workspace)}/scratch`;
      let scratchFiles = new Map<string, string>();
      let forceOverLimit = false;
      const base = runtime();
      const objects = new ObjectFiles(env.ASSETS, state.id.toString());
      const fp = async () => ({
        empty: scratchFiles.size === 0 && !forceOverLimit,
        signature: await sha256((forceOverLimit ? "OVER:" : "") + [...scratchFiles.entries()].map(([k, v]) => `${k}:${v}`).join("|")),
        totalBytes: forceOverLimit ? 40 * 1024 * 1024 : 16,
        fileCount: scratchFiles.size,
        overLimit: forceOverLimit,
      });
      const outPayload = new TextEncoder().encode("out-artifact");
      const exportOutput = vi.fn(async (rel: string, bytes: Uint8Array) => {
        const ref = temporaryFileRef("out/" + crypto.randomUUID() + "-" + rel);
        const written = await objects.write(ref, bytes);
        return { path: ref, name: rel, bytes: written.bytes };
      });
      let bumpEpochDuringBackup = false;
      const client = {
        ...base.client,
        scratchFingerprint: fp,
        backupScratch: vi.fn(async () => {
          const id = crypto.randomUUID(), raw = JSON.stringify([...scratchFiles]);
          await env.ASSETS.put(`${prefix}/${id}.tar.zst`, raw);
          if (bumpEpochDuringBackup) {
            bumpEpochDuringBackup = false;
            await state.storage.put("workspace:epoch", (await state.storage.get<number>("workspace:epoch") ?? 0) + 1);
          }
          return { id, dir: "/scratch", size: raw.length, sha256: await sha256(raw), format: "tar+zstd/1" as const };
        }),
        restoreScratch: vi.fn(async () => {}),
        readOutBlob: vi.fn(async () => outPayload),
        clearOut: vi.fn(async () => {}),
        async exec(cmd: string) {
          if (cmd === "seed-s1") scratchFiles.set("v1.txt", "v1");
          if (cmd === "seed-s2") scratchFiles.set("v1.txt", "v2");
          return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false, scratch: await fp() };
        },
      };
      const manager = new WorkspaceManager({
        workspace, bucket: env.ASSETS, storage: state.storage, runtime: client,
        resetRuntime: base.reset, runtimeReady: base.ready, exportOutput,
        discardOutput: ref => objects.delete(ref),
      });

      expect((await manager.run({ operationId: "s1", operation: { kind: "exec", command: "seed-s1", cwd: "/scratch" } })).status).toBe("committed");
      const initialRow = state.storage.sql.exec<{ record_json: string }>("SELECT record_json FROM workspace_scratch WHERE id = 1").one();
      const v1Id = (JSON.parse(initialRow.record_json) as { id: string }).id;

      // 在 backupScratch 后发生 EPOCH 冲突：保留 v1 元数据与归档，删除未提交的新归档
      bumpEpochDuringBackup = true;
      const conflictRes = await manager.run({ operationId: "s2-conflict", operation: { kind: "exec", command: "seed-s2", cwd: "/scratch" } });
      expect(conflictRes).toMatchObject({ status: "failed", error: "workspace_conflict" });
      expect(state.storage.sql.exec<{ record_json: string }>("SELECT record_json FROM workspace_scratch WHERE id = 1").one().record_json).toBe(initialRow.record_json);
      expect(await env.ASSETS.head(`${prefix}/${v1Id}.tar.zst`)).not.toBeNull();
      const allScratchObjs = await env.ASSETS.list({ prefix: `${prefix}/` });
      expect(allScratchObjs.objects.map(o => o.key)).toEqual([`${prefix}/${v1Id}.tar.zst`]);

      // /scratch 超配额拒绝且不调用 backupScratch 或 exportOutput，原有 v1 不变
      forceOverLimit = true;
      client.backupScratch.mockClear();
      const overRes = await manager.run({ operationId: "s4-over", operation: { kind: "exec", command: "big-scratch", cwd: "/scratch" } });
      expect(overRes).toMatchObject({ status: "failed", error: "workspace_quota" });
      expect(client.backupScratch).not.toHaveBeenCalled();
      expect(exportOutput).not.toHaveBeenCalled();
      expect(await env.ASSETS.head(`${prefix}/${v1Id}.tar.zst`)).not.toBeNull();
    });
  });

  it("exec 退出自动导出 /out 为 r2://.tmp/ 引用，SQLite workspace_ops 保留 32 条结果并支持旧 KV 回落", async () => {
    await runInDurableObject(env.SANDBOX.getByName("out-and-ops"), async (_instance, state) => {
      const base = runtime();
      const payload = new TextEncoder().encode("exported-report");
      const payloadHash = await sha256(payload);
      let cleared = false;
      const client = {
        ...base.client,
        async exec() {
          return {
            stdout: "done", stderr: "", code: 0, timedOut: false, truncated: false,
            outFiles: [{ path: "report.txt", bytes: payload.byteLength, sha256: payloadHash }],
          };
        },
        readOutBlob: vi.fn(async () => payload),
        clearOut: vi.fn(async () => { cleared = true; }),
      };
      const objects = new ObjectFiles(env.ASSETS, state.id.toString());
      const manager = new WorkspaceManager({
        workspace: "workspace:out-and-ops", bucket: env.ASSETS, storage: state.storage,
        runtime: client, resetRuntime: base.reset, runtimeReady: base.ready,
        exportOutput: async (rel, bytes) => {
          const ref = temporaryFileRef("out/" + crypto.randomUUID() + "-" + rel);
          const written = await objects.write(ref, bytes);
          return { path: ref, name: rel, bytes: written.bytes };
        },
      });
      const res = await manager.run({ operationId: "op-export", operation: { kind: "exec", command: "gen", cwd: "/scratch" } });
      expect(res.status).toBe("committed");
      expect(cleared).toBe(true);
      if (res.status === "committed" && "outputs" in res.result) {
        expect(res.result.outputs).toHaveLength(1);
        expect(res.result.outputs![0]!.path).toMatch(/^r2:\/\/\.tmp\/\d{13}\/out\/.+-report\.txt$/);
        expect(new TextDecoder().decode(await objects.read(res.result.outputs![0]!.path))).toBe("exported-report");
      } else {
        throw new Error("expected exported outputs");
      }

      for (let i = 0; i < 33; i++) {
        await manager.run({ operationId: "batch-" + i, operation: { kind: "write", path: "/scratch/n.txt", text: String(i) } });
      }
      expect((await state.storage.list({ prefix: "workspace:op:" })).size).toBe(0);
      const firstBatch = await manager.run({ operationId: "batch-0", operation: { kind: "write", path: "/scratch/n.txt", text: "0" } });
      expect(firstBatch).toMatchObject({ status: "failed", error: "operation_expired" });

      const legacyId = "legacy-kv-op";
      const legacyOp = { kind: "write" as const, path: "/scratch/n.txt", text: "legacy" };
      const legacyKvKey = "workspace:op:" + await sha256(legacyId);
      const legacyFp = await sha256(JSON.stringify(legacyOp));
      await state.storage.put(legacyKvKey, { fingerprint: legacyFp, state: "committed", result: { kind: "inline", value: { bytes: 6 } } });
      expect(await manager.run({ operationId: legacyId, operation: legacyOp })).toMatchObject({ status: "committed", result: { bytes: 6 } });
    });
  });
});
