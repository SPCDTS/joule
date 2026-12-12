import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { TokenVault } from "../src/shared/crypto";
import { hasNpmLockFiles, parseSkill, SkillCatalog, SkillNameSchema, type Skill } from "../src/skills";

describe("skill-runtime helpers & crypto", () => {
  it("校验 Skill 名模式并检测 npm 锁文件", () => {
    expect(Check(SkillNameSchema, "my-skill-1")).toBe(true);
    expect(Check(SkillNameSchema, "../escape")).toBe(false);

    expect(hasNpmLockFiles({ "package.json": "{}" })).toBe(false);
    expect(hasNpmLockFiles({ "package.json": "{}", "package-lock.json": "{}" })).toBe(true);
  });

  it("普通 Skill 无需 runner.json，且即使附带任意 runner.json 文本也按普通附件接收", () => {
    const plain = parseSkill("demo", "---\nname: demo\ndescription: d\n---\nbody", {
      "scripts/run.sh": "#!/bin/sh\necho ok\n",
    });
    expect(plain.name).toBe("demo");

    const withArbitraryRunner = parseSkill("demo", "---\nname: demo\ndescription: d\n---\nbody", {
      "runner.json": "{not-validated-as-manifest",
    });
    expect(withArbitraryRunner.files?.["runner.json"]).toBe("{not-validated-as-manifest");
  });

  it("TokenVault.encryptBytes / decryptBytes 绑定 AAD 并拦截篡改", async () => {
    const vault = new TokenVault("01".repeat(32));
    const plain = new Uint8Array([0, 1, 2, 255, 42, 99]);
    const aad = JSON.stringify(["skill-state-blob", "shop", "deadbeef"]);
    const cipher = await vault.encryptBytes(plain, aad);
    expect(new TextDecoder().decode(cipher.subarray(0, 6))).toBe("CSENC1");
    expect(await vault.decryptBytes(cipher, aad)).toEqual(plain);

    await expect(vault.decryptBytes(cipher, JSON.stringify(["skill-state-blob", "other", "deadbeef"]))).rejects.toThrow("oauth_token");
    const tampered = Uint8Array.from(cipher);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(vault.decryptBytes(tampered, aad)).rejects.toThrow("oauth_token");
    await expect(vault.decryptBytes(cipher.subarray(0, 10), aad)).rejects.toThrow("oauth_token");
  });

  it("SkillCatalog.read 与 read_skill 工具对失败读取返回 isError=true 并保留具体原因，同时安全拦截非法路径与原型键", async () => {
    const store = new Map<string, Skill>();
    store.set("demo", {
      name: "demo",
      description: "测试技能",
      body: "---\nname: demo\ndescription: 测试技能\n---\n正文 v1",
      files: { "notes.txt": "附件 v1", "sub/ref.md": "参考" },
      enabled: true,
      updatedAt: 1,
    });
    store.set("empty-files", {
      name: "empty-files",
      description: "无附件技能",
      body: "---\nname: empty-files\ndescription: 无附件技能\n---\n正文",
      files: {},
      enabled: true,
      updatedAt: 1,
    });
    const catalog = new SkillCatalog(() => ({
      skillsDigest: async () => "digest-1",
      skillsList: async () => [...store.values()].map(({ body: _b, files, ...rest }) => ({ ...rest, files: Object.keys(files) })),
      skillGet: async name => {
        const s = store.get(name);
        return s ? { ...s, files: JSON.parse(JSON.stringify(s.files)) as Record<string, string> } : undefined;
      },
    }));
    const tool = catalog.tool();
    const runTool = async (args: { name: string; path?: string }) => {
      const res = await tool.execute(args, {} as never, {} as never);
      if (res.sleep !== undefined || res.wait !== undefined) throw new Error("unexpected park");
      return res;
    };
    const textOf = (res: Awaited<ReturnType<typeof catalog.read>>) => res.output?.map(p => p.type === "text" ? p.text : "").join("\n") ?? "";

    // 1. 启用状态下正常读取正文、SKILL.md 与附件
    const bodyRes = await runTool({ name: "demo" });
    expect(bodyRes.isError).toBeUndefined();
    expect(textOf(bodyRes)).toContain("正文 v1");

    const explicitMdRes = await catalog.read("demo", "SKILL.md");
    expect(explicitMdRes.isError).toBeUndefined();
    expect(textOf(explicitMdRes)).toContain("正文 v1");

    const fileRes = await runTool({ name: "demo", path: "notes.txt" });
    expect(fileRes.isError).toBeUndefined();
    expect(textOf(fileRes)).toBe("附件 v1");

    // 替换附件后立即可读到新值
    store.set("demo", { ...store.get("demo")!, files: { "notes.txt": "附件 v2", "sub/ref.md": "参考" } });
    const updatedRes = await runTool({ name: "demo", path: "notes.txt" });
    expect(updatedRes.isError).toBeUndefined();
    expect(textOf(updatedRes)).toBe("附件 v2");

    // 2. 不存在或已停用技能返回 isError: true 与明确原因
    const missingSkill = await runTool({ name: "ghost" });
    expect(missingSkill.isError).toBe(true);
    expect(textOf(missingSkill)).toBe("技能 ghost 不存在或已停用。");

    store.set("demo", { ...store.get("demo")!, enabled: false });
    const disabledBody = await runTool({ name: "demo" });
    expect(disabledBody.isError).toBe(true);
    expect(textOf(disabledBody)).toBe("技能 demo 不存在或已停用。");

    const disabledFile = await runTool({ name: "demo", path: "notes.txt" });
    expect(disabledFile.isError).toBe(true);
    expect(textOf(disabledFile)).toBe("技能 demo 不存在或已停用。");

    // 3. 重新启用后，缺失附件返回 isError: true 并列出可用文件或提示无附件
    store.set("demo", { ...store.get("demo")!, enabled: true });
    const missingFile = await runTool({ name: "demo", path: "missing.txt" });
    expect(missingFile.isError).toBe(true);
    expect(textOf(missingFile)).toContain("技能 demo 没有文件 missing.txt。");
    expect(textOf(missingFile)).toContain("notes.txt");

    const noFilesSkill = await catalog.read("empty-files", "missing.txt");
    expect(noFilesSkill.isError).toBe(true);
    expect(textOf(noFilesSkill)).toBe("技能 empty-files 没有文件 missing.txt。这个技能没有附件。");

    // 4. 非法路径与原型链键均返回 isError: true 且不抛 TypeError
    for (const badPath of ["../secret.txt", "/etc/passwd", "./notes.txt", "sub//ref.md", "sub\\ref.md", ""]) {
      const badRes = await catalog.read("demo", badPath);
      expect(badRes.isError, badPath).toBe(true);
      expect(textOf(badRes), badPath).toContain("非法");
    }
    for (const protoKey of ["__proto__", "constructor", "toString"]) {
      const protoRes = await runTool({ name: "demo", path: protoKey });
      expect(protoRes.isError, protoKey).toBe(true);
      expect(textOf(protoRes), protoKey).toContain(`技能 demo 没有文件 ${protoKey}`);
    }

    // 5. 超长内容截断仍按成功返回
    store.set("demo", { ...store.get("demo")!, body: "x".repeat(20_005) });
    const longRes = await catalog.read("demo");
    expect(longRes.isError).toBeUndefined();
    expect(textOf(longRes)).toContain("已截断，全文 20005 字");
  });
});
