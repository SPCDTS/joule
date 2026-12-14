import { test, before, after } from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync, existsSync, chmodSync, readdirSync, lstatSync, promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createSandboxRuntime, layerfsLaunch, parseLayerfsSpans, timedLayerfsMount, resolveInside, tailCollector, OUTPUT_CAP } from "../sandbox/runtime.mjs";
import { workspaceControl } from "../sandbox/workspace.mjs";

test("LayerFS 使用匹配镜像布局的调用身份与 daemon 初始化方式", () => {
  assert.deepEqual(layerfsLaunch(true), { identity: { LAYERFS_CALLER: "agent" }, setup: null });
  assert.deepEqual(layerfsLaunch(false), {
    identity: { LAYERFS_AUTHOR: "agent" },
    setup: ["machine", "update", "linux-host", "--daemon", "/usr/local/bin/layerfs-daemon", "--json"],
  });
});

test("冷启动按命令分隔子阶段，仅保留白名单时长，失败也回收探针文件", async () => {
  const file = path.join(base, "timing");
  const mount = async step => {
    await step("connect", "health 132\ninvalid secret\nopen -2\n");
    await step("mount", "bind 8\nfuse 4\n");
    return { mounted: true };
  };
  const run = line => fs.appendFile(file, line);
  const own = async () => {};
  const result = await timedLayerfsMount(mount, run, own, file);
  assert.deepEqual(result.timing.steps.map(s => s.spans), [
    [{ name: "health", us: 132 }], [{ name: "bind", us: 8 }, { name: "fuse", us: 4 }],
  ]);
  assert.equal(parseLayerfsSpans("r2 42\n".repeat(100)).length, 24);
  assert.ok(!existsSync(file) && !JSON.stringify(result).includes("secret"));
  await assert.rejects(timedLayerfsMount(mount, async () => { throw Error("offline"); }, own, file), /offline/);
  assert.ok(!existsSync(file));
  await fs.writeFile(file, "open 55\n");
  const fallback = await timedLayerfsMount(mount, async () => {}, own, file);
  assert.deepEqual(fallback.timing.steps[0].spans, []);
  assert.equal(await fs.readFile(file, "utf8"), "open 55\n");
});

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "sandbox-node-")));
const scratchRoot = path.join(base, "scratch"), exportOutRoot = path.join(base, "out");
const stateRoot = path.join(base, "skill-state"), skillOutRoot = path.join(base, "skill-out"), outside = path.join(base, "outside");
const shell = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe") : "/bin/bash";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
let runtime;

before(() => {
  for (const d of [scratchRoot, exportOutRoot, stateRoot, skillOutRoot, outside]) mkdirSync(d);
  writeFileSync(path.join(outside, "secret.txt"), "outside");
  symlinkSync(outside, path.join(scratchRoot, "escape"), "junction");
  runtime = createSandboxRuntime({ scratchRoot, exportOutRoot, stateRoot, skillOutRoot, shell, env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {} });
});
after(() => { rmSync(base, { recursive: true, force: true }); });

test("native CLI 执行、超时终止后台进程、截断尾部并拦截路径逃逸", async () => {
  mkdirSync(path.join(scratchRoot, "sub"));
  const r = await runtime.exec({ command: "echo hi; echo oops >&2; pwd; exit 3", cwd: path.join(scratchRoot, "sub"), timeoutMs: 10000 });
  assert.equal(r.code, 3); assert.equal(r.stderr, "oops\n"); assert.match(r.stdout, /sub\n$/);

  const timed = await runtime.exec({ command: "echo begin; sleep 20", timeoutMs: 300 });
  assert.equal(timed.timedOut, true); assert.equal(timed.code, null); assert.equal(timed.stdout, "begin\n");

  const bg = await runtime.exec({ command: "sleep 20 & echo started", timeoutMs: 30000 });
  assert.equal(bg.stdout, "started\n"); assert.equal(bg.code, 0);

  const big = await runtime.exec({ command: "head -c 70000 /dev/zero | tr '\\0' a; echo END", timeoutMs: 10000 });
  assert.equal(big.truncated, true); assert.ok(big.stdout.endsWith("aEND\n"));
  assert.ok(Buffer.byteLength(big.stdout.slice(big.stdout.indexOf("\n") + 1)) <= OUTPUT_CAP);

  const cut = tailCollector(4); cut.push(Buffer.from("ab中文"));
  assert.equal(cut.result().text, "[前 5 字节已省略]\n文");

  for (const p of [path.join(scratchRoot, "../outside/secret.txt"), path.join(outside, "secret.txt"), path.join(scratchRoot, "escape/secret.txt")]) {
    await assert.rejects(resolveInside(scratchRoot, p), /path_denied/);
  }
  await assert.rejects(runtime.exec({ command: "pwd", cwd: path.join(scratchRoot, "escape") }), /path_denied/);
});

test("native CLI 支持写 /out、读取 Skill 包指纹与超限检测", async () => {
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII=", "base64");
  const server = createServer((req, res) => { res.setHeader("Content-Type", "image/png"); res.end(bytes); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = server.address().port;
    const src = `import { writeFile } from "node:fs/promises"; const r = await fetch("http://127.0.0.1:${port}/img"); await writeFile(${JSON.stringify(path.join(exportOutRoot, "img.png"))}, new Uint8Array(await r.arrayBuffer()));`;
    writeFileSync(path.join(scratchRoot, "dl.mjs"), src, "utf8");
    const quote = t => "'" + t.replaceAll("'", "'\\''") + "'";
    const res = await runtime.exec({ command: `${quote(process.execPath.replaceAll("\\", "/"))} dl.mjs`, timeoutMs: 10000 });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.outFiles[0]?.path, "img.png");
    await runtime.clearOut();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  }

  const draft = path.join(scratchRoot, "skills", "demo");
  mkdirSync(path.join(draft, "scripts"), { recursive: true });
  writeFileSync(path.join(draft, "SKILL.md"), "---\nname: demo\ndescription: 演示技能\n---\n步骤\n", "utf8");
  writeFileSync(path.join(draft, "scripts", "run.py"), "print('v1')\n", "utf8");
  const pkg1 = await runtime.readSkillDir({ path: draft });
  assert.deepEqual(pkg1.files.map(f => f.path).sort(), ["SKILL.md", "scripts/run.py"]);
  writeFileSync(path.join(draft, "scripts", "run.py"), "print('v2')\n", "utf8");
  assert.notEqual((await runtime.readSkillDir({ path: draft })).packageHash, pkg1.packageHash);
});

test("Skill 状态沙箱隔离 /opt/skill-state 与 /opt/skill-out，支持 ESM npm 依赖", async () => {
  const sBase = path.join(base, "skill-env"), sScratch = path.join(sBase, "scratch"), sOut = path.join(sBase, "out");
  const sState = path.join(sBase, "opt-state"), sSkillOut = path.join(sBase, "opt-out"), sCode = path.join(sBase, "opt-code"), sDeps = path.join(sBase, "opt-deps"), sCache = path.join(sBase, "cache");
  mkdirSync(sScratch, { recursive: true }); mkdirSync(sOut, { recursive: true });
  const envPath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const sr = createSandboxRuntime({ scratchRoot: sScratch, exportOutRoot: sOut, stateRoot: sState, skillOutRoot: sSkillOut, shell, env: { PATH: envPath }, skillCodeRoot: sCode, skillDepsRoot: sDeps, cacheRoot: sCache });
  const makeWritable = target => {
    if (!existsSync(target)) return;
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) { chmodSync(target, 0o755); for (const n of readdirSync(target)) makeWritable(path.join(target, n)); }
    else chmodSync(target, 0o644);
  };
  try {
    await sr.materializeSkill({
      revision: "rev-1",
      files: {
        "SKILL.md": "demo-skill-doc",
        "scripts/run.js": "const fs=require('node:fs'),p=require('node:path');const f=p.join(process.env.SKILL_STATE_DIR,'s.json');fs.writeFileSync(f,JSON.stringify({doc:fs.readFileSync(p.join(process.env.SKILL_DIR,'SKILL.md'),'utf8')}));fs.writeFileSync(p.join(process.env.SKILL_OUT_DIR,'r.json'),'{}');console.log('OK');",
      },
    });
    const first = await sr.execSkillBash({ command: "node scripts/run.js", timeoutMs: 10_000 });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.outputs[0].path, "r.json");
    assert.ok((await sr.skillStateSnapshot()).files.some(f => f.path === "s.json"));
    await assert.rejects(sr.execSkillBash({ command: 'ln -s "$SKILL_STATE_DIR/s.json" "$SKILL_OUT_DIR/leak.txt"', timeoutMs: 10_000 }), /path_denied/);
    await sr.clearSkillOut();
  } finally { makeWritable(sBase); rmSync(sBase, { recursive: true, force: true }); }
});

test("workspaceControl 快照、EXDEV 回退、配额校验与符号链接拒收", async () => {
  const wsBase = await fs.mkdtemp(path.join(tmpdir(), "sandbox-ws-")), root = path.join(wsBase, "scratch");
  await fs.mkdir(root);
  const ws = workspaceControl({ root, own: async () => {} });
  try {
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 14]);
    await fs.mkdir(path.join(root, "empty"));
    await fs.mkdir(path.join(root, "node_modules"));
    await fs.writeFile(path.join(root, "node_modules", "ignored.bin"), Buffer.alloc(1024));
    await fs.writeFile(path.join(root, "image.png"), bytes);
    await fs.writeFile(path.join(root, "text.txt"), "中文\r\nline");
    const snap = await ws.scan();
    assert.equal(snap.files.length, 2);
    assert.deepEqual(snap.directories, ["empty"]);

    const stage = await fs.mkdtemp(path.join(tmpdir(), "sandbox-stage-"));
    try {
      for (const f of snap.files) await fs.copyFile(path.join(root, f.path), path.join(stage, f.path));
      await fs.writeFile(path.join(root, "later.txt"), "disappear");
      assert.deepEqual(await ws.restoreFromDir(stage, snap), { restored: true });
      assert.deepEqual(await fs.readFile(path.join(root, "image.png")), bytes);
      assert.equal(await fs.readFile(path.join(root, "text.txt"), "utf8"), "中文\r\nline");

      await fs.writeFile(path.join(stage, "image.png"), Buffer.from([9, 9]));
      await assert.rejects(ws.restoreFromDir(stage, snap), /blob_corrupt/);
      await assert.rejects(ws.restoreFromDir(stage, { files: [{ path: "../escape", bytes: 1, sha256: digest(Buffer.from([1])), mode: 420 }], directories: [] }), /path_denied/);
    } finally { await fs.rm(stage, { recursive: true, force: true }); }

    const outsideDir = await fs.mkdtemp(path.join(tmpdir(), "sandbox-outside-")), linkStage = await fs.mkdtemp(path.join(tmpdir(), "sandbox-link-"));
    try {
      const sec = Buffer.from("secret");
      await fs.writeFile(path.join(outsideDir, "secret.txt"), sec);
      await fs.symlink(path.join(outsideDir, "secret.txt"), path.join(linkStage, "leak.txt"));
      await assert.rejects(ws.restoreFromDir(linkStage, { files: [{ path: "leak.txt", bytes: sec.length, sha256: digest(sec), mode: 0o644 }], directories: [], totalBytes: sec.length }), /path_denied/);
    } finally { await fs.rm(outsideDir, { recursive: true, force: true }); await fs.rm(linkStage, { recursive: true, force: true }); }
  } finally { await fs.rm(wsBase, { recursive: true, force: true }); }
});

test("LayerFS 模式下剥离 LAYERFS_* 敏感变量、在工作区内保留缓存并强制路径边界", async () => {
  const base = await fs.mkdtemp(path.join(tmpdir(), "sandbox-lfs-")), work = path.join(base, "workspace"), out = path.join(base, "out");
  await fs.mkdir(work);
  await fs.mkdir(out);
  const rt = createSandboxRuntime({
    scratchRoot: work,
    exportOutRoot: out,
    layerfs: true,
    env: { LAYERFS_SIGNING_KEY: "secret-key", LAYERFS_STORE_TOKEN: "secret-tok", KEEP_OK: "1" },
  });
  try {
    const res = await rt.exec({
      command: `${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({sign:process.env.LAYERFS_SIGNING_KEY||null,tok:process.env.LAYERFS_STORE_TOKEN||null,keep:process.env.KEEP_OK,uv:process.env.UV_CACHE_DIR,cwd:process.cwd()}))'`,
      timeoutMs: 10_000,
    });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.sign, null);
    assert.equal(parsed.tok, null);
    assert.equal(parsed.keep, "1");
    assert.equal(parsed.uv, path.join(work, ".uv-cache"));
    assert.equal(parsed.cwd, await fs.realpath(work));
    assert.equal(res.scratch, undefined);
    await assert.rejects(rt.resolve("../outside.txt"), /path_denied/);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("LayerFS 工作区助手以非 root UID 执行时兼容已挂载根目录与 spawn", async () => {
  const base = await fs.mkdtemp(path.join(tmpdir(), "sandbox-nonroot-")), work = path.join(base, "workspace"), out = path.join(base, "out");
  await fs.mkdir(work);
  await fs.mkdir(out);
  const skillDir = path.join(work, "skills", "demo");
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: nonroot\n---\nbody\n", "utf8");
  const rt = createSandboxRuntime({ scratchRoot: work, exportOutRoot: out, layerfs: true, user: { uid: 1000, gid: 1000 } });
  try {
    const res = await rt.exec({ command: "pwd", timeoutMs: 10_000 });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout.trim(), await fs.realpath(work));
    assert.equal(await rt.resolve("skills/demo/SKILL.md"), await fs.realpath(path.join(skillDir, "SKILL.md")));
    const pkg = await rt.readSkillDir({ path: "skills/demo" });
    assert.equal(pkg.files[0]?.path, "SKILL.md");
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("runtime 基于 cgroup oom_kill 计数增量识别子进程 OOM 且不误报普通非零退出", async () => {
  const oomBase = await fs.mkdtemp(path.join(tmpdir(), "sandbox-oom-"));
  const oomScratch = path.join(oomBase, "scratch"), oomOut = path.join(oomBase, "out");
  const oomState = path.join(oomBase, "skill-state"), oomSkillOut = path.join(oomBase, "skill-out");
  const oomCode = path.join(oomBase, "skill-code"), oomDeps = path.join(oomBase, "skill-deps"), oomCache = path.join(oomBase, "cache");
  await Promise.all([oomScratch, oomOut, oomState, oomSkillOut, oomCache].map(d => fs.mkdir(d, { recursive: true })));
  const oomCounts = [0, 0, 0, 1, 1, 1, 1, 2];
  const rt = createSandboxRuntime({
    scratchRoot: oomScratch,
    exportOutRoot: oomOut,
    stateRoot: oomState,
    skillOutRoot: oomSkillOut,
    skillCodeRoot: oomCode,
    skillDepsRoot: oomDeps,
    cacheRoot: oomCache,
    shell,
    env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {},
    readOomKillCount: () => oomCounts.shift() ?? 0,
  });
  const makeWritable = target => {
    if (!existsSync(target)) return;
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) { chmodSync(target, 0o755); for (const n of readdirSync(target)) makeWritable(path.join(target, n)); }
    else chmodSync(target, 0o644);
  };
  try {
    // 1. OOM counter stays unchanged -> exit 137 must NOT set oomKilled
    const nonOom = await rt.exec({ command: "exit 137", timeoutMs: 10_000 });
    assert.equal(nonOom.code, 137);
    assert.equal(nonOom.oomKilled, undefined);

    // 2. OOM counter increments during exec -> oomKilled === true
    const oomRun = await rt.exec({ command: `${JSON.stringify(process.execPath)} -e 'process.exit(137)'`, timeoutMs: 10_000 });
    assert.equal(oomRun.code, 137);
    assert.equal(oomRun.oomKilled, true);

    // 3. Skill bash reports oomKilled only when oom_kill increments
    await rt.materializeSkill({ revision: "rev-oom", files: { "SKILL.md": "demo", "run.sh": "exit 137\n" } });
    const skillNonOom = await rt.execSkillBash({ command: "exit 1", timeoutMs: 10_000 });
    assert.equal(skillNonOom.code, 1);
    assert.equal(skillNonOom.oomKilled, undefined);

    const skillOom = await rt.execSkillBash({ command: "sh run.sh", timeoutMs: 10_000 });
    assert.equal(skillOom.code, 137);
    assert.equal(skillOom.oomKilled, true);
  } finally {
    makeWritable(oomBase);
    await fs.rm(oomBase, { recursive: true, force: true }).catch(() => {});
  }
});

test("layerfsMount reports sanitized sub-stage failures without leaking secrets or paths, and keeps layerfsCommit as persistence_failed", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "joule-lfs-mount-"));
  const scenarioPath = path.join(base, "scenario.json");
  const fakeJsPath = path.join(base, "fake-layerfs.mjs");
  const fakeBin = path.join(base, "fake-layerfs");
  const layerfsRoot = path.join(base, "var-layerfs");
  const workspaceMountRoot = path.join(base, "workspace");
  const mountCfg = {
    storeBaseUrl: "https://store.secret.example/_internal/layerfs",
    storeKey: "store-key-secret-0123",
    r2Endpoint: "https://r2.secret.example",
    r2Bucket: "private-bucket-name",
    r2Prefix: "tenants/secret-prefix",
    storeToken: "tok-super-secret-value",
    r2AccessKey: "AKIA_SECRET_ACCESS",
    r2SecretKey: "SECRET_R2_KEY_VALUE",
    project: "workspace",
    branch: "work",
  };
  let mountedNow = false;
  const writeScenario = data => writeFileSync(scenarioPath, JSON.stringify(data));
  try {
    writeFileSync(fakeJsPath, [
      'import fs from "node:fs";',
      `const scenario = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioPath)}, "utf8"));`,
      'const key = process.argv.slice(2, 4).join(" ");',
      'if (key === "workspace mount" && process.argv[5] === "invalid!probe") { process.stderr.write(JSON.stringify({ code: "InvalidInput" })); process.exit(125); }',
      'const rule = scenario[key] || { code: 0, stdout: { ok: true } };',
      'if (rule.sleepMs) await new Promise(r => setTimeout(r, rule.sleepMs));',
      'if (rule.stdout !== undefined) process.stdout.write(typeof rule.stdout === "string" ? rule.stdout : JSON.stringify(rule.stdout));',
      'if (rule.stderr !== undefined) process.stderr.write(typeof rule.stderr === "string" ? rule.stderr : JSON.stringify(rule.stderr));',
      'if (rule.signal) { process.kill(process.pid, rule.signal); await new Promise(() => {}); }',
      'process.exit(rule.code ?? 0);',
    ].join("\n"));
    writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJsPath)} "$@"\n`);
    chmodSync(fakeBin, 0o755);

    const makeRuntime = (overrides = {}) => createSandboxRuntime({
      scratchRoot: workspaceMountRoot,
      exportOutRoot: path.join(base, "out"),
      stateRoot: path.join(base, "skill-state"),
      skillOutRoot: path.join(base, "skill-out"),
      layerfsRoot,
      layerfsBin: fakeBin,
      layerfsDaemonBin: "/usr/local/bin/layerfs-daemon",
      workspaceMountRoot,
      fuseDevicePath: "",
      isWorkspaceMounted: () => mountedNow,
      layerfsVerifyAttempts: 2,
      layerfsVerifyDelayMs: 5,
      layerfsTimeoutMs: 5000,
      ...overrides,
    });

    // 1. Sub-stage failure during store connect: structured refusal + raw secrets in stderr must never leak
    writeScenario({
      "home init": { code: 0, stdout: { initialized: true } },
      "machine update": { code: 0, stdout: { ok: true } },
      "store connect": {
        code: 125,
        stdout: "",
        stderr: `warning cloudflare+https://store.secret.example/_internal/layerfs/stores/store-key-secret-0123 token=${mountCfg.storeToken} path=${workspaceMountRoot}\n` +
          JSON.stringify({ code: "Unavailable", message: "connect failed at https://r2.secret.example", next: { step: "transport", url: mountCfg.r2Endpoint } }),
      },
    });
    const rt = makeRuntime();
    await assert.rejects(() => rt.layerfsMount(mountCfg), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "connect");
      assert.equal(err.issues.lastCompletedStep, "machine");
      assert.equal(err.issues.errorClass, "cli_unavailable");
      assert.equal(err.issues.connectionStep, "transport");
      assert.equal(err.issues.exitCode, 125);
      assert.equal(err.issues.steps.map(s => `${s.step}:${s.status}`).join(","), "prepare:ok,home:ok,machine:ok,connect:failed");
      const dumped = JSON.stringify(err.issues);
      for (const secret of [mountCfg.storeBaseUrl, mountCfg.storeKey, mountCfg.r2Endpoint, mountCfg.r2Bucket, mountCfg.r2Prefix, mountCfg.storeToken, mountCfg.r2AccessKey, mountCfg.r2SecretKey, workspaceMountRoot, "cloudflare+https"]) {
        assert.equal(dumped.includes(secret), false, `unexpected leak: ${secret}`);
      }
      return true;
    });

    // 2. Branch failure (non-Exists) records project skipped when workspace already in store, and lastCompletedStep=attach
    writeScenario({
      "home init": { code: 1, stderr: '{"code":"Exists"}' },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 125, stderr: JSON.stringify({ code: "Unavailable" }) },
    });
    await assert.rejects(() => rt.layerfsMount(mountCfg), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "branch");
      assert.equal(err.issues.lastCompletedStep, "attach");
      assert.equal(err.issues.errorClass, "cli_unavailable");
      assert.deepEqual(err.issues.steps.map(s => [s.step, s.status]), [
        ["prepare", "ok"], ["home", "skipped"], ["machine", "ok"], ["connect", "ok"], ["attach", "ok"], ["project", "skipped"], ["branch", "failed"],
      ]);
      return true;
    });

    // 3. Branch Exists is tolerated; mount terminated by SIGTERM reports signaled
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 125, stderr: JSON.stringify({ code: "Exists" }) },
      "workspace mount": { signal: "SIGTERM" },
    });
    await assert.rejects(() => rt.layerfsMount(mountCfg), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "mount");
      assert.equal(err.issues.lastCompletedStep, "branch");
      assert.equal(err.issues.errorClass, "signaled");
      assert.equal(err.issues.signal, "SIGTERM");
      return true;
    });

    // 4. Mount exits 0 without FUSE mount present -> verify fails with mount_not_present
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 0, stdout: {} },
      "workspace mount": { code: 0, stdout: { mounted: true } },
      "workspace commit": { code: 125, stderr: JSON.stringify({ code: "Unavailable" }) },
    });
    mountedNow = false;
    await assert.rejects(() => rt.layerfsMount(mountCfg), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "verify");
      assert.equal(err.issues.lastCompletedStep, "mount");
      assert.equal(err.issues.errorClass, "mount_not_present");
      return true;
    });

    // 5. Mount timeout under budget fails cleanly with errorClass=timeout; missing binary fails with binary_missing
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 0, stdout: {} },
      "workspace mount": { sleepMs: 1200 },
    });
    await assert.rejects(() => makeRuntime({ layerfsTimeoutMs: 500 }).layerfsMount(mountCfg), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "mount");
      assert.equal(err.issues.errorClass, "timeout");
      return true;
    });
    await assert.rejects(() => makeRuntime({ layerfsBin: path.join(base, "missing-layerfs") }).layerfsMount(mountCfg), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "home");
      assert.equal(err.issues.lastCompletedStep, "prepare");
      assert.equal(err.issues.errorClass, "binary_missing");
      return true;
    });

    // 6. Successful mount + commit failure preserves persistence_failed for post-execution persistence
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 0, stdout: {} },
      "workspace mount": { code: 0, stdout: {} },
      "workspace commit": { code: 125, stderr: JSON.stringify({ code: "Unavailable" }) },
    });
    await assert.rejects(rt.layerfsMount({ ...mountCfg, timing: true, invalidMountBranch: true }), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "mount");
      assert.equal(err.issues.lastCompletedStep, "branch");
      assert.equal(err.issues.exitCode, 125);
      assert.equal(JSON.stringify(err.issues).includes("invalid!probe"), false);
      return true;
    });
    let checks = 0;
    const timed = await makeRuntime({ isWorkspaceMounted: () => ++checks > 1 }).layerfsMount({ ...mountCfg, timing: true });
    assert.equal(timed.mounted, true);
    assert.deepEqual(timed.timing.steps.map(s => s.name), ["home", "machine", "connect", "attach", "branch", "mount"]);
    mountedNow = true;
    assert.deepEqual(await rt.layerfsMount(mountCfg), { mounted: true, path: workspaceMountRoot });
    await assert.rejects(() => rt.layerfsCommit({ message: "test" }), err => err.message === "persistence_failed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
