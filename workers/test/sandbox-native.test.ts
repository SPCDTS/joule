import { env, reset, runInDurableObject } from "cloudflare:test";
import { Files } from "@cloudflare/sandbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import worker from "../src/index";
import { nativeSandboxClient, type NativeContainer, type NativeFiles } from "../src/sandbox/native";
import { SandboxDO } from "../src/sandbox/do";
import { MissionStore, MISSION_SCHEMA } from "../src/auth/policy";
import { sha256Hex } from "../src/shared/hash";
import { adminEnv } from "./mcp-helpers";

describe("sandbox native files and container", () => {
  const encoder = new TextEncoder();
  afterEach(async () => { await reset(); vi.restoreAllMocks(); });
  function fixture() {
    const contents = new Map<string, Uint8Array>(), directories = new Set(["/scratch", "/out"]);
    const calls: { command: string[]; input: unknown; options: ContainerExecOptions | undefined }[] = [];
    let helperResult: unknown = undefined, disconnected = false;
    const container: NativeContainer = {
      async exec(command, options) {
        if (disconnected) throw new Error("transport lost");
        if (!(options?.stdin instanceof ReadableStream)) throw new Error("expected native stdin");
        const input: unknown = await new Response(options.stdin).json();
        calls.push({ command, input, options });
        let result: unknown = helperResult;
        if (result === undefined && input && typeof input === "object" && "path" in input && typeof input.path === "string") {
          result = input.path.startsWith("/scratch/escape") ? { error: "path_denied" } : input.path;
        }
        if (result === undefined && command.at(-1) === "readSkillDir") result = { packageHash: "h1", files: [] };
        if (result === undefined && command.at(-1) === "exec") result = { stdout: "ok\n", stderr: "", code: 0, timedOut: false, truncated: false };
        return { stdin: null, stdout: null, stderr: null, pid: 1, isPty: false, exitCode: Promise.resolve(0), kill() {}, resize() {},
          async output() { return { stdout: await new Blob([JSON.stringify(result)]).arrayBuffer(), stderr: new ArrayBuffer(0), exitCode: 0 }; } };
      },
    };
    const missing = (path: string) => Object.assign(new Error("missing"), { name: "SandboxFileError", code: "ENOENT", operation: "stat", path, detail: "missing" });
    const nativeFiles: NativeFiles = {
      readFile: vi.fn<NativeFiles["readFile"]>(async path => { const bytes = contents.get(path); if (!bytes) throw missing(path); return new Response(bytes); }),
      writeFile: vi.fn<NativeFiles["writeFile"]>(async (path, value) => {
        const bytes = typeof value === "string" ? encoder.encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : ArrayBuffer.isView(value) ? new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) : new Uint8Array(await new Response(value).arrayBuffer());
        contents.set(path, bytes);
      }),
      stat: vi.fn<NativeFiles["stat"]>(async path => {
        const bytes = contents.get(path), isDir = directories.has(path);
        if (!bytes && !isDir) throw missing(path);
        return { type: isDir ? "directory" : "file", size: BigInt(bytes?.byteLength ?? 0), mode: 420, uid: 1000, gid: 1000, accessedAt: new Date(), modifiedAt: new Date(), changedAt: new Date() };
      }),
      mkdir: vi.fn<NativeFiles["mkdir"]>(async path => { directories.add(path); }),
      remove: vi.fn<NativeFiles["remove"]>(async () => {}),
    };
    const client = nativeSandboxClient({ container: async () => container, files: () => nativeFiles });
    return { client, container, contents, directories, calls, nativeFiles, result(value: unknown) { helperResult = value; }, disconnect() { disconnected = true; } };
  }
  
  describe("官方 Files 与原生 Container 适配器", () => {
    it("二进制写入保留子视图边界，目录自动创建受 /scratch /out 限制", async () => {
      const f = fixture(), bytes = new Uint8Array([10, 0, 255, 128, 20]).subarray(1, 4);
      expect(await f.client.writeFile(".codemode/out/image.png", bytes)).toEqual({ bytes: 3 });
      expect(f.nativeFiles.mkdir).toHaveBeenCalledWith("/scratch/.codemode/out", { recursive: true, user: "1000:1000" });
      expect(await f.client.readBlob(".codemode/out/image.png")).toEqual(new Uint8Array([0, 255, 128]));
    });
    it("原生 stdin 传递参数，文件读写使用 uid/gid 1000，返回 UTF-8 字节数", async () => {
      const f = fixture();
      expect(await f.client.writeFile("out/report.md", "中文\r\n第二行")).toEqual({ bytes: 17 });
      expect(f.nativeFiles.mkdir).toHaveBeenCalledWith("/scratch/out", { recursive: true, user: "1000:1000" });
      expect(f.nativeFiles.writeFile).toHaveBeenCalledWith("/scratch/out/report.md", "中文\r\n第二行", { user: "1000:1000" });
      expect(await f.client.readFile("out/report.md", { offset: 2, limit: 1 })).toEqual({ text: "第二行", startLine: 2, endLine: 2, totalLines: 2 });
      expect(f.calls[0]).toMatchObject({ command: ["/usr/local/bin/node", "/opt/sandbox/runtime.mjs", "resolve"], input: { path: "/scratch/out/report.md" } });
      await expect(f.client.readFile("out/report.md", { offset: 3 })).rejects.toThrow("offset_out_of_range");
      await expect(f.client.readFile("missing.txt")).rejects.toThrow("not_found");
    });
    it("edit 保留中文、UTF-8 BOM 与 CRLF，拒绝歧义或重叠且不改原文", async () => {
      const f = fixture(), original = "\uFEFF中文 alpha beta gamma beta\r\n第二行\r\n";
      f.contents.set("/scratch/a.md", encoder.encode(original));
      expect(await f.client.editFile("a.md", [{ oldText: "alpha", newText: "甲" }, { oldText: "gamma", newText: "丙" }])).toEqual({ replaced: 2 });
      const changed = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }).decode(f.contents.get("/scratch/a.md"));
      expect(changed).toBe("\uFEFF中文 甲 beta 丙 beta\r\n第二行\r\n");
      await expect(f.client.editFile("a.md", [{ oldText: "beta", newText: "乙" }])).rejects.toThrow("edit_ambiguous");
      await expect(f.client.editFile("a.md", [{ oldText: "甲 beta", newText: "一" }, { oldText: "beta 丙", newText: "二" }])).rejects.toThrow("edit_overlap");
      await expect(f.client.editFile("a.md", [{ oldText: "missing", newText: "" }])).rejects.toThrow("edit_not_found");
      expect(new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }).decode(f.contents.get("/scratch/a.md"))).toBe(changed);
    });
    it("图片按真实字节返回，普通二进制拒绝文本读取", async () => {
      const f = fixture(), png = new Uint8Array([137,80,78,71,13,10,26,10,0,255]);
      f.contents.set("/scratch/image.png", png); f.contents.set("/scratch/binary.bin", new Uint8Array([0,1])); f.contents.set("/scratch/report.md", encoder.encode("中文"));
      expect(await f.client.readFile("image.png")).toEqual({ kind: "image", data: "iVBORw0KGgoA/w==", mimeType: "image/png" });
      await expect(f.client.readFile("binary.bin")).rejects.toThrow("binary_file");
      expect(await f.client.readBlob("image.png")).toEqual(png);
    });
    it("词法路径与 realpath 两道边界拒绝逃逸，原生失联或非法回包不冒充结果", async () => {
      const f = fixture();
      await expect(f.client.readBlob("../outside")).rejects.toThrow("path_denied");
      await expect(f.client.writeFile("escape/new.txt", "x")).rejects.toThrow("path_denied");
      expect(f.nativeFiles.writeFile).not.toHaveBeenCalled();
      f.result({ stdout: "incomplete" });
      await expect(f.client.exec("echo hello", { timeoutMs: 100 })).rejects.toThrow("sandbox_unavailable");
      f.disconnect(); await expect(f.client.readBlob("a.txt")).rejects.toThrow("sandbox_unavailable");
    });
    it("命令只作为固定容器助手的数据输入，进程结果包含真实退出码", async () => {
      const f = fixture(), command = "printf '中文'; exit 7";
      f.result({ stdout: "中文", stderr: "", code: 7, timedOut: false, truncated: false });
      expect(await f.client.exec(command, { cwd: "out", timeoutMs: 200000 })).toMatchObject({ stdout: "中文", code: 7 });
      expect(f.calls[0]).toMatchObject({ command: ["/usr/local/bin/node", "/opt/sandbox/runtime.mjs", "exec"], input: { command, cwd: "/scratch/out", timeoutMs: 120000 }, options: { user: "0:0", cwd: "/scratch" } });
      expect(f.calls[0].options?.signal).toBeInstanceOf(AbortSignal);
    });
    it("readSkillDir 返回有效技能包并透传全部 6 类 Skill 校验错误码", async () => {
      const f = fixture();
      const hash = sha256Hex("hello");
      f.result({ packageHash: hash, files: [{ path: "SKILL.md", bytes: 5, sha256: hash, text: "hello" }] });
      await expect(f.client.readSkillDir!("/scratch/skills/demo")).resolves.toMatchObject({ packageHash: hash });
      for (const code of ["skill_markdown_missing", "skill_too_many_files", "skill_too_large", "file_too_large", "files_too_large", "skill_binary_file"]) {
        f.result({ error: code });
        await expect(f.client.readSkillDir!("/scratch/skills/demo")).rejects.toThrow(code);
      }
      f.result({ files: [{ path: "state.txt", sha256: "a".repeat(64), bytes: 4, mode: 0o644 }], directories: [], totalBytes: 4 });
      await expect(f.client.skillStateSnapshot!()).resolves.toMatchObject({ totalBytes: 4 });
      // 滚动发布期间旧版热容器仍可能附带 mime 字段，严格 Schema 须兼容可选 mime。
      f.result({ files: [{ path: "state.txt", sha256: "a".repeat(64), bytes: 4, mode: 0o644, mime: "text/plain" }], directories: [], totalBytes: 4 });
      await expect(f.client.skillStateSnapshot!()).resolves.toMatchObject({ files: [{ path: "state.txt", mime: "text/plain" }] });
    });
    it("SandboxDO 按需启动原生容器，复用回执，执行失联立即销毁且不重放", async () => {
      const f = fixture(), state = { running: false, starts: 0, destroyed: 0, idle: [] as number[] };
      vi.spyOn(Files.prototype, "mkdir").mockImplementation(f.nativeFiles.mkdir);
      vi.spyOn(Files.prototype, "remove").mockImplementation(f.nativeFiles.remove);
      const container = {
        ...f.container, get running() { return state.running; }, images: { sandbox: "registry.test/native:1" },
        start: vi.fn((options: unknown) => { expect(options).toEqual({ image: "registry.test/native:1", enableInternet: true, instance: "lite" }); state.running = true; state.starts++; }),
        monitor: () => new Promise<void>(() => {}),
        setInactivityTimeout: async (ms: number) => { state.idle.push(ms); },
        destroy: async () => { state.running = false; state.destroyed++; },
        getTcpPort: () => { throw new Error("HTTP control port must not be used"); },
      };
      await runInDurableObject(env.SANDBOX.getByName("native-lifecycle"), async (instance, ctx) => {
        if (!(instance instanceof SandboxDO)) throw new Error("expected SandboxDO");
        const proxied = new Proxy(ctx, { get: (target, key) => {
          if (key === "container") return container;
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        } });
        Object.defineProperty(instance, "ctx", { value: proxied });
        expect(await instance.status()).toBe("stopped");
        const options = { timeoutMs: 1000, operationId: "stable" };
        expect(await instance.exec("echo ok", options)).toMatchObject({ stdout: "ok\n", code: 0 });
        expect(await instance.exec("echo ok", options)).toMatchObject({ stdout: "ok\n", code: 0 });
        expect(f.calls.filter(call => call.command.at(-1) === "exec")).toHaveLength(1);
        f.disconnect();
        const input = { operationId: "uncertain", operation: { kind: "exec", command: "side effect" } } satisfies Parameters<SandboxDO["run"]>[0];
        expect(await instance.run(input)).toMatchObject({ status: "unknown" });
        expect(state.destroyed).toBe(1); expect(await instance.status()).toBe("stopped");
        expect(await instance.run(input)).toMatchObject({ status: "unknown" });
        expect(state.starts).toBe(1); expect(state.idle.every(ms => ms === SandboxDO.IDLE_MS)).toBe(true);
      });
    });
  });
});

describe("mission store workspace epoch binding", () => {
  afterEach(reset);
  it("binds the private workspace epoch on first pin and rejects late bindings after revocation", async () => {
    await runInDurableObject(env.THREAD.getByName("owner"), async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage), store = new MissionStore(db);
      await db.exec(MISSION_SCHEMA);
      await db.transaction(tx => store.ensureWorkspaceEpochColumn(tx));
      const input = { sourceInputId: "message:1", scope: "private:10000002", actor: "10000002", owner: false, generation: 2, replyChannel: "qq" as const };
      const lease = await store.issue(input);
      expect(await store.issue(input)).toEqual(lease);
      expect(await store.pinWorkspaceEpoch(lease.id, "epoch-1")).toBe("epoch-1");
      expect(await store.pinWorkspaceEpoch(lease.id, "epoch-2")).toBe("epoch-1");
      await store.bind("background:result", lease.id);
      const resumed = new MissionStore(db);
      expect(await resumed.inputMission("background:result")).toBe(lease.id);
      expect((await resumed.resolve(lease.id, { scope: input.scope, generation: 2, actor: "10000002", replyChannel: "qq", liveOwner: false }))?.workspaceEpoch).toBe("epoch-1");
      for (const changed of [{ actor: "other" }, { generation: 3 }, { liveOwner: true }, { scope: "group:1" }, { replyChannel: "web" as const }]) {
        expect(await resumed.resolve(lease.id, { scope: input.scope, generation: 2, actor: "10000002", replyChannel: "qq", liveOwner: false, ...changed })).toBeUndefined();
      }
      const other = await store.issue({ ...input, sourceInputId: "message:2" });
      await expect(store.bind("background:result", other.id)).rejects.toThrow("mission_binding_conflict");
      await store.revokeAll(["message:not-started"]);
      expect(await store.inputMission("message:not-started")).toBeNull();
      expect(await store.pinWorkspaceEpoch(lease.id, "epoch-3")).toBeUndefined();
      await expect(store.issue(input)).rejects.toThrow("mission_revoked");
      await expect(store.issue({ ...input, sourceInputId: "message:not-started" })).rejects.toThrow("mission_revoked");
      await expect(store.bind("late-result", lease.id)).rejects.toThrow("mission_revoked");
    });
  });
});

describe("retired admin device routes and cloudflare status", () => {
  afterEach(reset);

  it('旧客户端下载和配对 RPC 不再可达，独立 Cloudflare 状态仍由管理台读取', async () => {
    const request = (method: string, path: string) => worker.fetch(new Request(env.PUBLIC_ORIGIN + path, {
      method, headers:{Authorization:'Bearer synthetic-admin'},
    }), adminEnv());
    const id = crypto.randomUUID();
    expect((await request('GET','/admin/device-client.cjs')).status).toBe(404);
    expect((await request('GET','/admin/devices')).status).toBe(404);
    expect((await request('POST','/admin/devices')).status).toBe(404);
    for (const action of ['pair','ready','revoke'])
      expect((await request('POST','/admin/devices/' + id + '/' + action)).status).toBe(404);
    expect(await (await request('GET','/admin/cloudflare')).json()).toMatchObject({domain:null, reauth:false});
    for (const prefix of ['/admin/cloudflare'])
      expect(await (await request('GET',prefix + '/changes')).json()).toEqual([]);
  });
});
