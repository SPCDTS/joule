import { abortAllDurableObjects, env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxClient, SkillExecResult } from "../src/sandbox/client";
import { SandboxDO } from "../src/sandbox/do";
import { scopePrefix } from "../src/media/repository";
import { TokenVault } from "../src/shared/crypto";
import { sha256Hex } from "../src/shared/hash";
import { SkillStateManager } from "../src/skill-runtime/state";
import worker from "../src/index";
import { TOKEN, gate, input, scriptedModel, seedPublishSkill } from "./helpers";

afterEach(async () => {
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const encoder = new TextEncoder(), decoder = new TextDecoder();
const registry = () => env.REGISTRY.getByName("main");

async function seedShopSkill() {
  await registry().skillPut({
    name: "shop", description: "商城查询",
    body: "---\nname: shop\ndescription: 商城查询\n---\n按说明调用 scripts/query.py 查询商品。",
    files: { "scripts/query.py": "print('query')" },
  });
}

function skillSandboxFixture(onExec: (ctx: { stateFiles: Map<string, Uint8Array>; outFiles: Map<string, Uint8Array>; command: string }) => Promise<SkillExecResult>) {
  let ready = false, stateFiles = new Map<string, Uint8Array>(), outFiles = new Map<string, Uint8Array>();
  const client: SandboxClient = {
    async readBlob(p) { const v = stateFiles.get(p.replace(/^\/opt\/skill-state\//, "")); if (!v) throw new Error("not_found"); return v; },
    async readSkillStateBlob(p) { const v = stateFiles.get(p); if (!v) throw new Error("not_found"); return v; },
    async exec() { return { stdout: "", stderr: "", code: 0, timedOut: false, truncated: false }; },
    async readFile() { return { text: "", startLine: 1, endLine: 1, totalLines: 1 }; },
    async writeFile() { return { bytes: 0 }; },
    async editFile() { return { replaced: 0 }; },
    async materializeSkill() {},
    async execSkillBash(call) { outFiles = new Map(); return onExec({ stateFiles, outFiles, command: call.command }); },
    async skillStateSnapshot() {
      const files = await Promise.all([...stateFiles.entries()].map(async ([path, bytes]) => ({
        path, bytes: bytes.byteLength, sha256: sha256Hex(bytes), mime: "application/octet-stream", mode: 0o600,
      })));
      return { files, directories: [], totalBytes: files.reduce((s, i) => s + i.bytes, 0) };
    },
    async skillStateRestore(snap, readBlob) {
      ready = true;
      stateFiles = new Map(await Promise.all(snap.files.map(async f => [f.path, await readBlob(f)] as [string, Uint8Array])));
    },
    async readSkillOutBlob(p) { const v = outFiles.get(p); if (!v) throw new Error("not_found"); return v; },
    async clearSkillOut() { outFiles.clear(); },
  };
  return { client, ready: () => ready, reset: async () => { ready = false; stateFiles = new Map(); outFiles = new Map(); return true; } };
}

describe("skill state runtime, publishing and scoped grants", () => {
  it("encrypts skill state in R2, rolls back timeouts, caps concurrency, GCs old manifests, and rejects path conflicts", async () => {
    const secretToken = "super-secret-oauth-refresh-token-12345";
    await runInDurableObject(env.SANDBOX.getByName("skill-state:shop"), async (_i, state) => {
      const hold = gate();
      let step = 0;
      const fx = skillSandboxFixture(async ({ stateFiles, outFiles }) => {
        step++;
        if (step === 1) {
          stateFiles.set("session.json", encoder.encode(JSON.stringify({ token: secretToken })));
          const outBytes = encoder.encode('{"ok":true}'); outFiles.set("out.json", outBytes);
          return { stdout: "step1", stderr: "", code: 0, timedOut: false, truncated: false, outputs: [{ path: "out.json", bytes: outBytes.byteLength, sha256: sha256Hex(outBytes) }] };
        }
        if (step === 2) {
          stateFiles.set("dirty.txt", encoder.encode("corrupt"));
          return { stdout: "", stderr: "timeout", code: null, timedOut: true, truncated: false, outputs: [] };
        }
        if (step === 3) await hold.promise;
        expect(decoder.decode(stateFiles.get("session.json") ?? new Uint8Array())).toContain(secretToken);
        expect(stateFiles.has("dirty.txt")).toBe(false);
        return { stdout: "restored", stderr: "", code: 0, timedOut: false, truncated: false, outputs: [] };
      });
      const mgr = new SkillStateManager({
        workspaceId: state.id.toString(), bucket: env.ASSETS, storage: state.storage, vault: new TokenVault("01".repeat(32)),
        runtime: fx.client, runtimeReady: fx.ready, resetRuntime: fx.reset,
      });

      try {
        const r1 = await mgr.runBash({ skill: "shop", revision: "r1", files: {}, installNpmDeps: false, depsHash: "", command: "node login.js", timeoutMs: 5000 });
        expect(decoder.decode(r1.outputs[0]!.data)).toBe('{"ok":true}');
        const prefix = `${await scopePrefix("skill-state:" + state.id.toString())}/skill-state/`;
        for (const obj of (await env.ASSETS.list({ prefix })).objects) {
          const raw = decoder.decode(await (await env.ASSETS.get(obj.key))!.arrayBuffer());
          expect(raw).not.toContain(secretToken);
        }

        const r2 = await mgr.runBash({ skill: "shop", revision: "r1", files: {}, installNpmDeps: false, depsHash: "", command: "sleep 10", timeoutMs: 5000 });
        expect(r2.timedOut).toBe(true);
        expect(r2.stateRevision).toBe(r1.stateRevision);
        expect(fx.ready()).toBe(false);

        const busy = [1, 2, 3, 4].map(() => mgr.runBash({ skill: "shop", revision: "r1", files: {}, installNpmDeps: false, depsHash: "", command: "ok", timeoutMs: 5000 }));
        await expect(mgr.runBash({ skill: "shop", revision: "r1", files: {}, installNpmDeps: false, depsHash: "", command: "ok", timeoutMs: 5000 })).rejects.toThrow("skill_busy");
        hold.open();
        expect((await Promise.all(busy)).every(r => r.stdout === "restored")).toBe(true);
      } finally { hold.open(); }

      for (let i = 1; i <= 5; i++) await mgr.importFiles({ skill: "shop", files: [{ path: "rolling.txt", bytes: encoder.encode("v-" + i) }] });
      const prefix = `${await scopePrefix("skill-state:" + state.id.toString())}/skill-state/`;
      const listed = await env.ASSETS.list({ prefix });
      expect(listed.objects.filter(o => o.key.includes("/manifests/"))).toHaveLength(3);
      expect(new Set(listed.objects.filter(o => o.key.includes("/blobs/")).map(o => o.key)).size).toBe(4);

      await mgr.importFiles({ skill: "shop", files: [{ path: "dir/file.txt", bytes: encoder.encode("ok") }] });
      await expect(mgr.importFiles({ skill: "shop", files: [{ path: "dir", bytes: encoder.encode("bad") }] })).rejects.toThrow("workspace_conflict");
      await mgr.clear("shop");
      expect((await mgr.list("shop")).fileCount).toBe(0);
    });
  });

  it("publishes skills with packageHash + CAS expectedRevision", async () => {
    const { packageHash } = await seedPublishSkill("owner");
    const seen = scriptedModel([
      { name: "codemode", args: { code: `text(await tools.skill_publish({path:"skills/example",packageHash:${JSON.stringify(packageHash)},expectedRevision:"absent"}));` } },
      { name: "codemode", args: { code: `try{text(await tools.skill_publish({path:"skills/example",packageHash:${JSON.stringify(packageHash)},expectedRevision:"absent"}))}catch(e){text(String(e))}` } },
    ]);
    await env.THREAD.getByName("owner").submit(input(1, "发布技能", 10000001));
    expect(seen.outputs[0]).toContain('"ok":true');
    expect(seen.outputs[1]).toContain('"ok":false');
    expect(seen.outputs[1]).toContain('"conflict"');
    expect((await registry().skillGet("example"))?.body).toContain("读取 sources.md");
  });

  it("enforces scoped skill_grant, skill_bash output isolation, and admin revoke", async () => {

    await seedShopSkill();
    const scope = "private:10000003", group = "group:200000001";
    const bash = vi.spyOn(SandboxDO.prototype, "skillBash").mockResolvedValue({
      stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false, stateRevision: "v1",
      outputs: [{ path: "out.txt", bytes: 6, data: encoder.encode("result") }],
    });
    const runSeen = scriptedModel([
      { name: "codemode", args: { code: `text(await tools.skill_grant({skill:"shop",group:"${scope}",enabled:true})); text(await tools.skill_grant({skill:"shop",group:"${group}",enabled:true}));` } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'const s=await tools.skill_bash({skill:"shop",command:"test"});text(await tools.r2_read({key:s.outputs[0].path}));' } },
      { name: "codemode", args: { code: 'text(await tools.r2_read({key:"unrelated"}));' } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'try{await tools.skill_state_list({skill:"shop"})}catch(e){text(String(e))}' } }, { name: "", args: {} },
      { name: "codemode", args: { code: 'text(await tools.skill_bash({skill:"shop",command:"again"}));' } },
    ]);
    await env.THREAD.getByName("owner").submit(input(2, "授权技能", 10000001));
    await env.THREAD.getByName(scope).submit(input(3, "私聊运行技能", 10000003));
    expect(runSeen.outputs[1]).toContain("result");
    expect(runSeen.outputs[2]).toContain("permission_denied");

    await env.THREAD.getByName(group).submit(input(4, "群禁止读状态", 10000004, 200000001, true));
    expect(runSeen.outputs[3]).toContain("does not exist");

    const revoke = await worker.fetch(new Request("https://test/admin/skill-runtime/shop/grants", {
      method: "PUT", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ group: scope, enabled: false }),
    }), { ...env, ADMIN_TOKEN: TOKEN });
    expect(revoke.status).toBe(200);
    await env.THREAD.getByName(scope).submit(input(5, "撤权后运行", 10000003));
    expect(runSeen.outputs.at(-1)).toContain("denied");
    expect(bash).toHaveBeenCalledTimes(1);
  });
});
