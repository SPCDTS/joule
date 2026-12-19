import { test, before, after } from "node:test";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync, existsSync, chmodSync, readdirSync, lstatSync, promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { classifyLayerfsCommit, classifyLayerfsCommitFailure, collectDaemonProcStats, collectResourceSnapshot, createSandboxRuntime, extractLayerfsCommitTiming, layerfsLaunch, parseLayerfsTraceSteps, parseSandboxDaemonStats, resolveInside, resolveLayerfsHome, tailCollector, timedLayerfsMount, OUTPUT_CAP } from "../sandbox/runtime.mjs";
import { workspaceControl } from "../sandbox/workspace.mjs";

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

test("timedLayerfsMount 只记录前 16 步并继续执行挂载", async () => {
  const timed = await timedLayerfsMount(async run => {
    for (let i = 0; i < 16; i++) await run("project");
    return run("mount", { mounted: true, path: "/workspace" });
  }, async result => result, async () => {}, path.join(base, "probe-retries"));
  assert.equal(timed.mounted, true);
  assert.deepEqual(timed.timing.steps.map(s => s.name), Array(16).fill("project"));
});

test("layerfsMount reports sanitized sub-stage failures without leaking secrets or paths, and keeps layerfsCommit as persistence_failed", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "joule-lfs-mount-"));
  const scenarioPath = path.join(base, "scenario.json");
  const callsPath = path.join(base, "calls.jsonl");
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
  const forkReply = { branch: "work", commit: "12" + "aa".repeat(32), base: "32" + "01".repeat(32), outcome: "forked" };
  let mountedNow = false;
  const writeScenario = data => {
    writeFileSync(callsPath, "");
    writeFileSync(scenarioPath, JSON.stringify(data));
  };
  const readCalls = () => readFileSync(callsPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
  try {
    writeFileSync(fakeJsPath, [
      'import fs from "node:fs";',
      `fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
      `const scenario = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioPath)}, "utf8"));`,
      'const key = process.argv.slice(2, 4).join(" ");',
      'if (key === "workspace mount" && process.argv.includes("invalid!probe")) { process.stderr.write("invalid branch invalid!probe"); process.exit(125); }',
      'const rule = scenario[key] || { code: 0, stdout: { ok: true } };',
      'if (rule.stdin && fs.readFileSync(0, "utf8") !== rule.stdin) process.exit(2);',
      'if (rule.rejectDetail && process.argv.includes("--detail")) { process.stderr.write("unknown option: --detail"); process.exit(2); }',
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

    await assert.rejects(rt.layerfsRefreshStoreCredentials(mountCfg), err => {
      assert.equal(err.message, "persistence_failed");
      assert.equal(err.issues, undefined);
      return true;
    });
    for (const outcome of ["updated", "connected"]) {
      writeScenario({
        "home init": { code: 1, stderr: { code: "Exists" } },
        "store connect": { stdin: mountCfg.storeToken + "\n" + mountCfg.r2SecretKey + "\n", stdout: { ok: true, outcome } },
      });
      assert.deepEqual(await rt.layerfsRefreshStoreCredentials(mountCfg), { refreshed: true });
      assert.deepEqual(readCalls(), [
        ["home", "init", "--json"],
        ["store", "connect", "ws", "cloudflare+https://store.secret.example/_internal/layerfs/stores/store-key-secret-0123?r2=https%3A%2F%2Fr2.secret.example&bucket=private-bucket-name&prefix=tenants%2Fsecret-prefix", "--user", mountCfg.r2AccessKey, "--password-stdin", "--json"],
        ...(outcome === "updated" ? [] : [["store", "attach", "ws", "--machine", "linux-host", "--json"]]),
      ]);
    }
    writeScenario({ "branch get": { code: 1, stderr: { code: "Denied", message: "HTTP 401 token_expired" } } });
    await assert.rejects(rt.layerfsBranchInspect({ branch: "work" }), err => err.issues.errorClass === "cli_auth" && err.issues.cliCode === "Denied");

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
      assert.equal(err.issues.subStep, "branch_fork");
      assert.equal(err.issues.lastCompletedStep, "attach");
      assert.equal(err.issues.errorClass, "cli_unavailable");
      assert.deepEqual(err.issues.steps.map(s => [s.step, s.status]), [
        ["prepare", "ok"], ["home", "skipped"], ["machine", "ok"], ["connect", "ok"], ["attach", "ok"], ["project", "skipped"], ["branch", "failed"],
      ]);
      return true;
    });

    const branchInfo = { branch: "work", id: "11" + "aa".repeat(16), forked_from: forkReply.commit };
    const busy = { code: 125, stderr: { code: "Busy" } };
    const childProcesses = channel("child_process");
    let inFlight = 0, maxInFlight = 0;
    const trackLookup = ({ process: child }) => child.once("spawn", () => {
      const [bin, command, action] = child.spawnargs;
      if (bin !== fakeBin || action !== "get" || !["branch", "commit"].includes(command)) return;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      child.once("close", () => { inFlight--; });
    });
    childProcesses.subscribe(trackLookup);
    try {
      for (const [config, branchGet, subStep, errorClass, lookups] of [
        [{}, busy, "branch_get", "cli_busy", ["branch work"]],
        [{}, { stdout: { ...branchInfo, id: "invalid" } }, "branch_get", "invalid_json", ["branch work"]],
        [{}, { stdout: { ...branchInfo, forked_from: null } }, "branch_get", "cli_conflict", ["branch work"]],
        [{ expectedBranchId: "11" + "bb".repeat(16) }, { stdout: branchInfo }, "branch_get", "cli_conflict", ["branch work"]],
        [{}, { stdout: branchInfo }, "branch_baseline_get", "invalid_json", ["branch work", "branch main"]],
        [{ baselineCommit: "12aaaaaa" }, { stdout: branchInfo }, "commit_get", "cli_busy", ["branch work", "commit 12aaaaaa"]],
        [{ forkFrom: "12aaaaaa" }, { stdout: branchInfo }, "commit_get", "cli_busy", ["branch work", "commit 12aaaaaa"]],
      ]) {
        writeScenario({
          "store connect": { stdout: { projects: ["workspace"], outcome: "updated" } },
          "branch fork": { code: 125, stderr: { code: "Exists" } },
          "branch get": branchGet,
          "commit get": busy,
        });
        await assert.rejects(rt.layerfsMount({ ...mountCfg, ...config }), err => {
          assert.equal(err.message, "workspace_setup_failed");
          assert.partialDeepStrictEqual(err.issues, { failedStep: "branch", subStep, errorClass });
          return true;
        });
        const calls = readCalls();
        assert.equal(calls.filter(args => args[1] === "fork").length, 1);
        assert.deepEqual(calls.filter(args => args[1] === "get").map(args => `${args[0]} ${args[3]}`), lookups);
      }
      assert.equal(maxInFlight, 1);
    } finally {
      childProcesses.unsubscribe(trackLookup);
    }

    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 125, stderr: JSON.stringify({ code: "Exists" }) },
      "branch get": {
        code: 0,
        stdout: {
          branch: "work",
          id: "11" + "aa".repeat(16),
          commit: "12" + "aa".repeat(32),
          base_layer: "32" + "00".repeat(32),
          forked_from: "12" + "aa".repeat(32),
        },
      },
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

    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 125, stderr: JSON.stringify({ code: "Exists" }) },
      "branch get": {
        code: 0,
        stdout: {
          branch: "work",
          id: "11" + "aa".repeat(16),
          commit: "12" + "aa".repeat(32),
          base_layer: "32" + "00".repeat(32),
          forked_from: "12" + "ff".repeat(32),
        },
      },
    });
    await assert.rejects(() => rt.layerfsMount({ ...mountCfg, baselineCommit: "12" + "aa".repeat(32) }), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "branch");
      assert.equal(err.issues.subStep, "branch_get");
      assert.equal(err.issues.errorClass, "cli_conflict");
      return true;
    });

    // 4. Mount exits 0 without FUSE mount present -> verify fails with mount_not_present
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 0, stdout: forkReply },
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
    const fastTimeoutBin = path.join(base, "fast-timeout-layerfs");
    writeFileSync(fastTimeoutBin, [
      "#!/bin/sh",
      'case "$1 $2" in',
      '  "store connect") printf \'{"projects":["workspace"]}\' ;;',
      '  "workspace mount") exec sleep 5 ;;',
      "  *) printf '{}' ;;",
      "esac",
    ].join("\n"));
    chmodSync(fastTimeoutBin, 0o755);
    await assert.rejects(() => makeRuntime({ layerfsBin: fastTimeoutBin, layerfsTimeoutMs: 2000 }).layerfsMount(mountCfg), err => {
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

    // 6. Verify mount timing, invalidMountBranch, bundled launch, and commit failure
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 1, stderr: { code: "InUse" } },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "branch fork": { code: 0, stdout: forkReply },
      "store get": { code: 0, stdout: { store: "ws", url: "cloudflare+" + mountCfg.storeBaseUrl + "/stores/" + mountCfg.storeKey } },
      "workspace list": { code: 0, stdout: { items: [{ workspace: "host:ws", sandbox: "host", project: "ws/workspace", branch: "work", path: workspaceMountRoot }] } },
      "workspace status": { code: 0, stdout: { branch: "work", state: "ready", activity: "idle", partial: false, changes: [], changes_count: 0 } },
      "workspace mount": { code: 0, stdout: {} },
      "workspace commit": { code: 125, stderr: JSON.stringify({ code: "Unavailable" }) },
    });
    assert.deepEqual(layerfsLaunch(true), {
      identity: { LAYERFS_CALLER: "agent" },
      setup: ["machine", "update", "linux-host", "--workspaces", "17", "--json"],
    });
    assert.deepEqual(layerfsLaunch(false, "/custom/daemon"), {
      identity: { LAYERFS_AUTHOR: "agent" },
      setup: ["machine", "update", "linux-host", "--daemon", "/custom/daemon", "--workspaces", "17", "--json"],
    });
    await assert.rejects(rt.layerfsMount({ ...mountCfg, timing: true, invalidMountBranch: true }), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.steps.find(s => s.step === "machine").status, "skipped");
      assert.equal(err.issues.failedStep, "mount");
      assert.equal(err.issues.lastCompletedStep, "branch");
      assert.equal(err.issues.exitCode, 125);
      assert.equal(JSON.stringify(err.issues).includes("invalid!probe"), false);
      return true;
    });
    let checks = 0;
    const timed = await makeRuntime({ layerfs: true, layerfsBundled: true, isWorkspaceMounted: () => ++checks > 1, probePath: path.join(base, "probe-mount") }).layerfsMount({ ...mountCfg, timing: true });
    assert.equal(timed.mounted, true);
    assert.deepEqual(readCalls().filter(args => args[0] === "machine"), [layerfsLaunch(false).setup, layerfsLaunch(true).setup]);
    assert.deepEqual(timed.timing.steps.map(s => s.name), ["home", "machine", "connect", "attach", "branch", "mount"]);

    mountedNow = true;
    assert.deepEqual(await rt.layerfsMount(mountCfg), { mounted: true, path: workspaceMountRoot });
    await assert.rejects(() => rt.layerfsCommit({ message: "test" }), err => {
      assert.equal(err.message, "persistence_failed");
      assert.equal(err.issues.stage, "commit_cli");
      assert.equal(err.issues.errorClass, "gateway_unavailable");
      assert.equal(err.issues.cliCode, "Unavailable");
      assert.equal(err.issues.exitCode, 125);
      return true;
    });

    // 7. existingOnly mount (used by prewarm) mounts existing project/branch cleanly and refuses to run project init or branch fork
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {} },
      "store get": { code: 0, stdout: { store: "ws", url: "cloudflare+" + mountCfg.storeBaseUrl + "/stores/" + mountCfg.storeKey } },
      "workspace list": { code: 0, stdout: { items: [{ workspace: "host:ws", sandbox: "host", project: "ws/workspace", branch: "work", path: workspaceMountRoot }] } },
      "workspace status": { code: 0, stdout: { branch: "work", state: "ready", activity: "idle", partial: false, changes: [], changes_count: 0 } },
      "workspace mount": { code: 0, stdout: {} },
    });
    mountedNow = true;
    assert.deepEqual(await rt.layerfsMount({ ...mountCfg, existingOnly: true }), { mounted: true, path: workspaceMountRoot });

    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: [] } },
      "store attach": { code: 0, stdout: {} },
      "project get": { code: 125, stderr: JSON.stringify({ error: "NotFound" }) },
      "project init": { code: 0, stdout: {} },
      "branch fork": { code: 0, stdout: forkReply },
    });
    mountedNow = false;
    await assert.rejects(() => rt.layerfsMount({ ...mountCfg, existingOnly: true }), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "project");
      assert.equal(err.issues.errorClass, "cli_not_found");
      assert.equal(err.issues.cliCode, "NotFound");
      return true;
    });
    assert.equal(readCalls().some(c => c[0] === "project" && c[1] === "init"), false);

    const cold = await makeRuntime({
      layerfsBundled: true,
      isWorkspaceMounted: () => readCalls().some(c => c[0] === "workspace" && c[1] === "mount"),
      probePath: path.join(base, "probe-mount"),
    }).layerfsMount({ ...mountCfg, timing: true });
    assert.equal(cold.mounted, true);
    assert.deepEqual(cold.timing.steps.map(s => s.name), ["home", "machine", "connect", "attach", "project", "project", "branch", "mount"]);

    // 8. store connect returning { ok: true, outcome: "updated", projects: null } probes read-only `project get` before deciding
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { ok: true, outcome: "updated", projects: null, projects_count: null } },
      "store attach": { code: 0, stdout: {} },
      "project get": { code: 0, stdout: { project: "workspace" } },
      "store get": { code: 0, stdout: { store: "ws", url: "cloudflare+" + mountCfg.storeBaseUrl + "/stores/" + mountCfg.storeKey } },
      "workspace list": { code: 0, stdout: { items: [{ workspace: "host:ws", sandbox: "host", project: "ws/workspace", branch: "work", path: workspaceMountRoot }] } },
      "workspace status": { code: 0, stdout: { branch: "work", state: "ready", activity: "idle", partial: false, changes: [], changes_count: 0 } },
      "workspace mount": { code: 0, stdout: { mounted: true } },
    });
    mountedNow = true;
    assert.deepEqual(await rt.layerfsMount({ ...mountCfg, existingOnly: true, skipFork: true }), { mounted: true, path: workspaceMountRoot });
    mountedNow = false;
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { ok: true, outcome: "updated", projects: null, projects_count: null } },
      "store attach": { code: 0, stdout: {} },
      "project get": { code: 0, stdout: { project: "workspace" } },
      "workspace status": { code: 0, stdout: { branch: "work", state: "ready", activity: "idle", partial: false, changes: [], changes_count: 0 } },
      "workspace mount": { code: 0, stdout: { mounted: true } },
    });
    const updatedRes = await makeRuntime({
      isWorkspaceMounted: () => readCalls().some(c => c[0] === "workspace" && c[1] === "mount"),
    }).layerfsMount({ ...mountCfg, existingOnly: true, skipFork: true });
    assert.deepEqual(updatedRes, { mounted: true, path: workspaceMountRoot });
    const updatedCalls = readCalls();
    assert.equal(updatedCalls.some(c => c[0] === "store" && c[1] === "attach"), false);
    assert.equal(updatedCalls.some(c => c[0] === "project" && c[1] === "get"), true);
    assert.equal(updatedCalls.some(c => c[0] === "project" && c[1] === "init"), false);
    assert.equal(updatedCalls.some(c => c[0] === "branch" && c[1] === "fork"), false);

    // 8b. Non-existingOnly with `updated` + projects: null skips `project init` when `project get` succeeds, and runs `project init` only when `project get` returns NotFound
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { ok: true, outcome: "updated", projects: null } },
      "store attach": { code: 0, stdout: {} },
      "project get": { code: 0, stdout: { project: "workspace" } },
      "branch fork": { code: 0, stdout: forkReply },
      "workspace mount": { code: 0, stdout: { mounted: true } },
    });
    await makeRuntime({
      isWorkspaceMounted: () => readCalls().some(c => c[0] === "workspace" && c[1] === "mount"),
    }).layerfsMount(mountCfg);
    assert.equal(readCalls().some(c => c[0] === "project" && c[1] === "init"), false);

    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { ok: true, outcome: "updated", projects: null } },
      "store attach": { code: 0, stdout: {} },
      "project get": { code: 125, stderr: JSON.stringify({ error: "NotFound" }) },
      "project init": { code: 0, stdout: {} },
      "branch fork": { code: 0, stdout: forkReply },
      "workspace mount": { code: 0, stdout: { mounted: true } },
    });
    await makeRuntime({
      isWorkspaceMounted: () => readCalls().some(c => c[0] === "workspace" && c[1] === "mount"),
    }).layerfsMount(mountCfg);
    assert.equal(readCalls().some(c => c[0] === "project" && c[1] === "init"), true);

    // 9. mount --detail --json exposes closed-enum cliCode + cliPhase on refusal (and falls back on exit 2 --detail unsupported)
    writeScenario({
      "home init": { code: 0, stdout: {} },
      "machine update": { code: 0, stdout: {} },
      "store connect": { code: 0, stdout: { projects: ["workspace"] } },
      "store attach": { code: 0, stdout: {}, rejectDetail: true },
      "workspace mount": {
        code: 125,
        stderr: JSON.stringify({
          error: "Failed",
          message: `rejected at ${mountCfg.storeBaseUrl} token=${mountCfg.storeToken}`,
          fix: null,
          detail: { phase: "bind Snapshot", url: mountCfg.r2Endpoint },
        }),
      },
    });
    await assert.rejects(() => rt.layerfsMount({ ...mountCfg, existingOnly: true, skipFork: true }), err => {
      assert.equal(err.message, "workspace_setup_failed");
      assert.equal(err.issues.failedStep, "mount");
      assert.equal(err.issues.lastCompletedStep, "attach");
      assert.equal(err.issues.errorClass, "cli_internal");
      assert.equal(err.issues.cliCode, "Failed");
      assert.equal(err.issues.cliPhase, "bind_snapshot");
      assert.equal(err.issues.exitCode, 125);
      const dumped = JSON.stringify(err.issues);
      assert.equal(dumped.includes(mountCfg.storeBaseUrl), false);
      assert.equal(dumped.includes(mountCfg.storeToken), false);
      assert.equal(dumped.includes(mountCfg.r2Endpoint), false);
      return true;
    });
    assert.equal(readCalls().filter(c => c[0] === "store" && c[1] === "attach").length, 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("layerfsCommit classifies committed, unchanged, legacy unknown, conflicts, and splits timing with branch history verification", async () => {
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: { commit: "c2", unchanged: false, outcome: "committed" } }), { status: "committed", committed: true, commit: "c2" });
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: { commit: "base0", unchanged: true, outcome: "unchanged" } }), { status: "unchanged", committed: false, commit: "base0" });
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: { commit: "c1", unchanged: true } }), { status: "unchanged", committed: false, commit: "c1" });
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: { commit: "c1" } }), { status: "unknown", committed: false, commit: "c1" });
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: {} }), { status: "unknown", committed: false, commit: null });
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: { commit: "c1", unchanged: true, outcome: "committed" } }), { status: "unknown", committed: false, commit: "c1" });
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: { commit: "c1", unchanged: false, outcome: "unchanged" } }), { status: "unknown", committed: false, commit: "c1" });
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: { commit: "c1", unchanged: "yes" } }), { status: "unknown", committed: false, commit: "c1" });
  assert.deepEqual(classifyLayerfsCommit({ ok: true, data: { commit: "c1", outcome: "merged" } }), { status: "unknown", committed: false, commit: "c1" });
  assert.deepEqual(classifyLayerfsCommit({ ok: false, data: {}, stderr: "nothing to commit" }), { status: "unchanged", committed: false, commit: null });
  assert.equal(classifyLayerfsCommit({ ok: false, data: { code: "Unavailable" }, stderr: "" }), null);

  assert.deepEqual(extractLayerfsCommitTiming({ timing: { daemonMs: 12.345, cliMs: 25.5, spans: [{ name: "daemon", us: 12345 }, { name: "bad", us: 1 }] } }), {
    daemonMs: 12.35,
    reportedCliMs: 25.5,
    spans: [{ name: "daemon", us: 12345 }],
  });

  const lfsBase = realpathSync(mkdtempSync(path.join(tmpdir(), "joule-lfs-commit-")));
  const statePath = path.join(lfsBase, "branch-state.json");
  const fakeJsPath = path.join(lfsBase, "stateful-layerfs.mjs");
  const fakeBin = path.join(lfsBase, "stateful-layerfs");
  const workspaceRoot = path.join(lfsBase, "workspace");
  const backingRoot = path.join(lfsBase, "backing");
  const probePath = path.join(lfsBase, "probe-timing");
  const layerfsRoot = path.join(lfsBase, "var-layerfs");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(backingRoot, { recursive: true });

  const saveState = st => writeFileSync(statePath, JSON.stringify(st));
  const loadState = () => JSON.parse(readFileSync(statePath, "utf8"));

  try {
    saveState({
      baseLayer: "layer_base_00",
      head: null,
      commits: [],
      mode: "normal",
      failNextCommit: false,
      rejectDetail: false,
      emitDaemonTiming: false,
      writeProbeSpan: false,
    });

    writeFileSync(fakeJsPath, `
      import fs from "node:fs";
      import path from "node:path";
      const statePath = ${JSON.stringify(statePath)};
      const workspaceRoot = ${JSON.stringify(workspaceRoot)};
      const backingRoot = ${JSON.stringify(backingRoot)};
      const probePath = ${JSON.stringify(probePath)};
      const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const cmd = process.argv.slice(2, 4).join(" ");
      const hasDetail = process.argv.includes("--detail");
      if (cmd !== "workspace commit") {
        process.stdout.write(JSON.stringify({ ok: true, projects: ["workspace"] }));
        process.exit(0);
      }
      if (st.rejectDetail && hasDetail) {
        process.stderr.write("workspace.commit: unknown option --detail\\n");
        process.exit(2);
      }
      if (st.failNextCommit) {
        process.stderr.write(JSON.stringify({ code: "Unavailable" }));
        process.exit(125);
      }
      const snapshotDir = dir => {
        const out = {};
        if (!fs.existsSync(dir)) return out;
        for (const name of fs.readdirSync(dir).sort()) {
          const full = path.join(dir, name);
          if (fs.statSync(full).isFile()) out[name] = fs.readFileSync(full, "utf8");
        }
        return out;
      };
      const cur = snapshotDir(workspaceRoot);
      const prev = snapshotDir(backingRoot);
      const changed = JSON.stringify(cur) !== JSON.stringify(prev);
      let payload;
      if (changed) {
        const nextId = "commit_" + String(st.commits.length + 1).padStart(3, "0");
        const parent = st.head ?? st.baseLayer;
        st.commits.push({ commit: nextId, parent, files: cur });
        st.head = nextId;
        for (const [k, v] of Object.entries(cur)) fs.writeFileSync(path.join(backingRoot, k), v);
        fs.writeFileSync(statePath, JSON.stringify(st));
        payload = { commit: nextId, unchanged: false, outcome: "committed", parent };
      } else {
        const currentHead = st.head ?? st.baseLayer;
        payload = { commit: currentHead, unchanged: true, outcome: "unchanged", parent: null };
      }
      if (st.mode === "short_detail_off" || !hasDetail) {
        if (payload.unchanged) payload = { commit: payload.commit, unchanged: true };
        else payload = { commit: payload.commit };
      } else if (st.mode === "legacy_missing") {
        payload = { commit: payload.commit };
      } else if (st.mode === "conflict") {
        payload = { commit: payload.commit, unchanged: true, outcome: "committed" };
      }
      if (st.emitDaemonTiming) payload.timing = { daemonMs: 9.5, cliMs: 14.2 };
      if (st.writeProbeSpan && fs.existsSync(probePath)) {
        fs.appendFileSync(probePath, "drain 1200\\npublish 4300\\n");
      }
      process.stdout.write(JSON.stringify(payload));
    `);
    writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJsPath)} "$@"\n`);
    chmodSync(fakeBin, 0o755);

    const makeRt = (extra = {}) => createSandboxRuntime({
      scratchRoot: workspaceRoot,
      exportOutRoot: path.join(lfsBase, "out"),
      stateRoot: path.join(lfsBase, "skill-state"),
      skillOutRoot: path.join(lfsBase, "skill-out"),
      layerfsRoot,
      layerfsBin: fakeBin,
      workspaceMountRoot: workspaceRoot,
      fuseDevicePath: "",
      isWorkspaceMounted: () => true,
      probePath,
      ...extra,
    });
    const rt = makeRt();

    // 1. Fresh branch without commits: read-only printf -> unchanged with non-empty baseLayer, 0 branch commits
    const ro1 = await rt.exec({ command: "printf 'hello\\n'", timeoutMs: 5000, timing: true });
    assert.equal(ro1.code, 0);
    assert.equal(typeof ro1.timing?.helperMs, "number");
    assert.equal(typeof ro1.timing?.commandMs, "number");
    const cFresh = await rt.layerfsCommit({ message: "op:fresh-ro", timing: true });
    assert.equal(cFresh.status, "unchanged");
    assert.equal(cFresh.committed, false);
    assert.equal(cFresh.commit, "layer_base_00");
    assert.equal(typeof cFresh.timing?.cliMs, "number");
    assert.equal(cFresh.timing?.daemonMs, undefined);
    assert.equal(loadState().commits.length, 0);

    // 2. Actual write -> committed, branch history advances, remounted runtime reads back exact file
    writeFileSync(path.join(workspaceRoot, "note.txt"), "hello-layerfs");
    const cWrite = await rt.layerfsCommit({ message: "op:write-1", timing: true });
    assert.deepEqual({ status: cWrite.status, committed: cWrite.committed, commit: cWrite.commit }, {
      status: "committed", committed: true, commit: "commit_001",
    });
    assert.equal(loadState().commits.length, 1);
    assert.equal(loadState().head, "commit_001");
    // Simulate container stop + remount readback from backing history
    writeFileSync(path.join(workspaceRoot, "note.txt"), "");
    const saved = loadState().commits.at(-1).files["note.txt"];
    writeFileSync(path.join(workspaceRoot, "note.txt"), saved);
    assert.equal(readFileSync(path.join(workspaceRoot, "note.txt"), "utf8"), "hello-layerfs");

    // 3. Read-only on existing head -> unchanged with non-empty head commit, 0 new commits
    await rt.exec({ command: "printf 'read-only'", timeoutMs: 5000 });
    const cHeadRo = await rt.layerfsCommit({ message: "op:head-ro" });
    assert.deepEqual(cHeadRo, { status: "unchanged", committed: false, commit: "commit_001" });
    assert.equal(loadState().commits.length, 1);

    // 4. Legacy response missing criteria -> degrades to unknown cleanly without throwing
    saveState({ ...loadState(), mode: "legacy_missing" });
    const cLegacy = await rt.layerfsCommit({ message: "op:legacy" });
    assert.deepEqual(cLegacy, { status: "unknown", committed: false, commit: "commit_001" });

    // 5. Conflicting fields -> degrades to unknown cleanly
    saveState({ ...loadState(), mode: "conflict" });
    const cConflict = await rt.layerfsCommit({ message: "op:conflict" });
    assert.deepEqual(cConflict, { status: "unknown", committed: false, commit: "commit_001" });

    // 6. Legacy CLI rejecting --detail falls back once without --detail; short-form unchanged still recognized
    saveState({ ...loadState(), mode: "normal", rejectDetail: true });
    const cFallbackUnchanged = await rt.layerfsCommit({ message: "op:fallback-unchanged" });
    assert.deepEqual(cFallbackUnchanged, { status: "unchanged", committed: false, commit: "commit_001" });

    // 7. Optional JSON daemon timing & probe span splitting
    saveState({ ...loadState(), mode: "normal", rejectDetail: false, emitDaemonTiming: true });
    const cJsonTiming = await rt.layerfsCommit({ message: "op:json-timing", timing: true });
    assert.equal(cJsonTiming.timing?.daemonMs, 9.5);
    assert.equal(cJsonTiming.timing?.cliMs, 14.2);

    saveState({ ...loadState(), emitDaemonTiming: false, writeProbeSpan: true });
    const cProbeTiming = await makeRt({ layerfsTimingProbe: true }).layerfsCommit({ message: "op:probe-timing", timing: true });
    assert.equal(cProbeTiming.timing?.daemonMs, 5.5);
    assert.deepEqual(cProbeTiming.timing?.spans, [{ name: "drain", us: 1200 }, { name: "publish", us: 4300 }]);
    assert.equal(existsSync(probePath), false);

    // 8. Commit failure rejects with persistence_failed and leaves branch history intact
    saveState({ ...loadState(), failNextCommit: true, writeProbeSpan: false });
    await assert.rejects(() => rt.layerfsCommit({ message: "op:fail" }), err => err.message === "persistence_failed");
    assert.equal(loadState().commits.length, 1);

    // 9. Exec + LayerFS commit propagate helperMs, commandMs/cliMs, and _startupMs; CLI entrypoint cleanly rejects unknown action
    const timedExec = await rt.exec({ command: "printf ok", timeoutMs: 5000, timing: true, _startupMs: 2.5 });
    assert.equal(timedExec.timing?.startupMs, 2.5);
    assert.equal(typeof timedExec.timing?.helperMs, "number");
    assert.equal(typeof timedExec.timing?.commandMs, "number");

    saveState({ ...loadState(), failNextCommit: false, writeProbeSpan: false, emitDaemonTiming: true });
    const timedCommit = await rt.layerfsCommit({ message: "op:startup", timing: true, _startupMs: 3.5 });
    assert.equal(timedCommit.timing?.startupMs, 3.5);
    assert.equal(typeof timedCommit.timing?.helperMs, "number");

    const cliUrl = new URL("../sandbox/runtime.mjs", import.meta.url).pathname;
    const unknownOut = spawnSync(process.execPath, [cliUrl, "unknown"], {
      input: JSON.stringify({ timing: true }),
      encoding: "utf8",
    });
    assert.equal(unknownOut.status, 1);
    assert.deepEqual(JSON.parse(unknownOut.stdout), { error: "invalid_request" });
  } finally {
    rmSync(lfsBase, { recursive: true, force: true });
  }
});

test("exec with inline commitMessage runs single-call commit across read-only, write, non-zero exit, timeout, and failure modes", async () => {
  const baseDir = realpathSync(mkdtempSync(path.join(tmpdir(), "joule-lfs-inline-")));
  const statePath = path.join(baseDir, "branch-state.json");
  const fakeJsPath = path.join(baseDir, "inline-layerfs.mjs");
  const fakeBin = path.join(baseDir, "inline-layerfs");
  const workspaceRoot = path.join(baseDir, "workspace");
  const backingRoot = path.join(baseDir, "backing");
  const layerfsRoot = path.join(baseDir, "var-layerfs");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(backingRoot, { recursive: true });

  const saveState = st => writeFileSync(statePath, JSON.stringify(st));
  const loadState = () => JSON.parse(readFileSync(statePath, "utf8"));

  try {
    saveState({
      baseLayer: "layer_base_inline",
      head: null,
      commits: [],
      commitCalls: 0,
      failMode: "none",
    });

    writeFileSync(fakeJsPath, `
      import fs from "node:fs";
      import path from "node:path";
      const statePath = ${JSON.stringify(statePath)};
      const workspaceRoot = ${JSON.stringify(workspaceRoot)};
      const backingRoot = ${JSON.stringify(backingRoot)};
      const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      st.commitCalls += 1;
      fs.writeFileSync(statePath, JSON.stringify(st));
      if (st.failMode === "conflict") {
        process.stderr.write(JSON.stringify({ code: "Conflict", message: "head moved" }));
        process.exit(125);
      }
      if (st.failMode === "timeout") {
        await new Promise(r => setTimeout(r, 3000));
        process.exit(0);
      }
      const snap = dir => {
        const out = {};
        if (!fs.existsSync(dir)) return out;
        for (const name of fs.readdirSync(dir).sort()) {
          const full = path.join(dir, name);
          if (fs.statSync(full).isFile()) out[name] = fs.readFileSync(full, "utf8");
        }
        return out;
      };
      const cur = snap(workspaceRoot), prev = snap(backingRoot);
      const changed = JSON.stringify(cur) !== JSON.stringify(prev);
      let payload;
      if (changed) {
        const nextId = "c_" + String(st.commits.length + 1).padStart(3, "0");
        st.commits.push({ commit: nextId, files: cur });
        st.head = nextId;
        for (const [k, v] of Object.entries(cur)) fs.writeFileSync(path.join(backingRoot, k), v);
        fs.writeFileSync(statePath, JSON.stringify(st));
        payload = { commit: nextId, unchanged: false, outcome: "committed", timing: { daemonMs: 6.5, cliMs: 11.2 } };
      } else {
        payload = { commit: st.head ?? st.baseLayer, unchanged: true, outcome: "unchanged", timing: { daemonMs: 3.1, cliMs: 7.4 } };
      }
      process.stdout.write(JSON.stringify(payload));
    `);
    writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJsPath)} "$@"\n`);
    chmodSync(fakeBin, 0o755);

    const rt = createSandboxRuntime({
      scratchRoot: workspaceRoot,
      exportOutRoot: path.join(baseDir, "out"),
      stateRoot: path.join(baseDir, "skill-state"),
      skillOutRoot: path.join(baseDir, "skill-out"),
      layerfs: true,
      layerfsRoot,
      layerfsBin: fakeBin,
      workspaceMountRoot: workspaceRoot,
      fuseDevicePath: "",
      isWorkspaceMounted: () => true,
      layerfsCommitTimeoutMs: 1000,
      shell,
      env: { ...(process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {}), LAYERFS_SIGNING_KEY: "secret-inline-key" },
    });

    // 1. Read-only exec with commitMessage -> unchanged, 0 commits, preserves timing without duplicate startupMs
    const ro = await rt.exec({ command: "printf '%s' \"$LAYERFS_SIGNING_KEY\" && echo ro-ok", timeoutMs: 5000, timing: true, commitMessage: "op:ro", _startupMs: 2.5 });
    assert.equal(ro.code, 0);
    assert.equal(ro.stdout.trim(), "ro-ok");
    assert.equal(ro.timing?.startupMs, 2.5);
    assert.equal(typeof ro.timing?.helperMs, "number");
    assert.equal(typeof ro.timing?.commandMs, "number");
    assert.equal(ro.layerfsCommit?.status, "unchanged");
    assert.equal(ro.layerfsCommit?.committed, false);
    assert.equal(ro.layerfsCommit?.commit, "layer_base_inline");
    assert.equal(ro.layerfsCommit?.timing?.daemonMs, 3.1);
    assert.equal(ro.layerfsCommit?.timing?.startupMs, undefined);
    assert.equal(loadState().commits.length, 0);
    assert.equal(loadState().commitCalls, 1);

    // 2. Write exec -> committed, readable after overlay reset from backing store
    const wr = await rt.exec({ command: "printf 'persisted-v1' > a.txt", timeoutMs: 5000, timing: true, commitMessage: "op:write" });
    assert.equal(wr.code, 0);
    assert.equal(wr.layerfsCommit?.status, "committed");
    assert.equal(wr.layerfsCommit?.committed, true);
    assert.equal(wr.layerfsCommit?.commit, "c_001");
    assert.equal(loadState().commits.length, 1);

    // 3. Write followed by non-zero exit -> still runs commit and persists
    const nz = await rt.exec({ command: "printf 'partial-write' > err.txt; exit 7", timeoutMs: 5000, timing: true, commitMessage: "op:nonzero" });
    assert.equal(nz.code, 7);
    assert.equal(nz.timedOut, false);
    assert.equal(nz.layerfsCommit?.status, "committed");
    assert.equal(nz.layerfsCommit?.committed, true);
    assert.equal(nz.layerfsCommit?.commit, "c_002");
    assert.equal(loadState().commits.length, 2);
    assert.equal(readFileSync(path.join(backingRoot, "err.txt"), "utf8"), "partial-write");

    // 4. Timeout -> skips commit completely and preserves previous head
    const timed = await rt.exec({ command: "printf 'dropped' > tmp.txt; sleep 5", timeoutMs: 150, timing: true, commitMessage: "op:timeout" });
    assert.equal(timed.timedOut, true);
    assert.equal(timed.code, null);
    assert.equal(timed.layerfsCommit, undefined);
    assert.equal(loadState().commits.length, 2);
    assert.equal(loadState().commitCalls, 3);

    // 5. Commit conflict/refusal & commit CLI timeout -> preserves exec output and reports failed/unknown persistence
    saveState({ ...loadState(), failMode: "conflict" });
    const conflict = await rt.exec({ command: "echo ran-before-conflict", timeoutMs: 5000, timing: true, commitMessage: "op:conflict" });
    assert.equal(conflict.code, 0);
    assert.equal(conflict.stdout, "ran-before-conflict\n");
    assert.equal(conflict.layerfsCommit?.status, "failed");
    assert.equal(conflict.layerfsCommit?.committed, false);
    assert.equal(conflict.layerfsCommit?.commit, null);
    assert.equal(conflict.layerfsCommit?.error, "persistence_failed");
    assert.equal(typeof conflict.layerfsCommit?.timing?.cliMs, "number");

    saveState({ ...loadState(), failMode: "timeout" });
    const commitTimed = await rt.exec({ command: "echo ran-before-commit-timeout", timeoutMs: 5000, timing: true, commitMessage: "op:commit-timeout" });
    assert.equal(commitTimed.code, 0);
    assert.equal(commitTimed.stdout, "ran-before-commit-timeout\n");
    assert.equal(commitTimed.layerfsCommit?.status, "unknown");
    assert.equal(commitTimed.layerfsCommit?.committed, false);
    assert.equal(commitTimed.layerfsCommit?.commit, null);
    assert.equal(commitTimed.layerfsCommit?.error, "operation_unknown");
    assert.equal(commitTimed.layerfsCommit?.issues?.stage, "commit_timeout");
    assert.equal(commitTimed.layerfsCommit?.issues?.errorClass, "cli_timeout");
    assert.equal(typeof commitTimed.layerfsCommit?.timing?.cliMs, "number");

    // 6. Invalid commitMessage and path boundary rejected cleanly
    await assert.rejects(() => rt.exec({ command: "echo hi", timeoutMs: 5000, commitMessage: "   " }), /invalid_request/);
    await assert.rejects(() => rt.exec({ command: "echo hi", cwd: baseDir, timeoutMs: 5000, commitMessage: "op:escape" }), /path_denied/);

    // 7. Single Node CLI entrypoint validates commitMessage & scratch mode ignores commitMessage
    saveState({ ...loadState(), failMode: "none" });
    const cliUrl = new URL("../sandbox/runtime.mjs", import.meta.url).pathname;
    const cliInvalidRes = spawnSync(process.execPath, [cliUrl, "exec"], {
      env: { ...process.env, SANDBOX_WORKSPACE_ROOT: "/workspace" },
      input: JSON.stringify({ command: "echo cli-ro", timeoutMs: 5000, timing: true, commitMessage: "" }),
      encoding: "utf8",
    });
    assert.equal(cliInvalidRes.status, 1);
    assert.equal(JSON.parse(cliInvalidRes.stdout).error, "invalid_request");

    const scratchRt = createSandboxRuntime({
      scratchRoot: workspaceRoot,
      exportOutRoot: path.join(baseDir, "out"),
      stateRoot: path.join(baseDir, "skill-state"),
      skillOutRoot: path.join(baseDir, "skill-out"),
      layerfs: false,
      layerfsBin: fakeBin,
      shell,
    });
    const scratchCallsBefore = loadState().commitCalls;
    const scratchExec = await scratchRt.exec({ command: "echo scratch-only", timeoutMs: 5000, commitMessage: "op:ignored" });
    assert.equal(scratchExec.code, 0);
    assert.equal(scratchExec.layerfsCommit, undefined);
    assert.equal(loadState().commitCalls, scratchCallsBefore);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("layerfsCommit separates quota refusals, definite failures, OOM/timeout/unknown outcomes without leaking stderr, paths, or secrets", async () => {
  // 1. Unit-level mapping checks across LayerFS CLI public codes & raw stderr fallbacks
  const capRes = classifyLayerfsCommitFailure({
    ok: false,
    exitCode: 125,
    stderr: JSON.stringify({
      error: "Capacity",
      message: "store full at https://secret.example/store_tok=abc /var/lib/layerfs/secret",
      detail: { phase: "Commit Publish", code: "NoSpace", attempted: false },
    }),
  }, { ms: 420.4 });
  assert.equal(capRes.code, "workspace_quota");
  assert.deepEqual(capRes.issues, {
    stage: "commit_cli",
    errorClass: "no_space",
    cliCode: "Capacity",
    cliDetailCode: "NoSpace",
    cliPhase: "publish",
    attempted: false,
    exitCode: 125,
    ms: 420,
  });
  assert.equal(JSON.stringify(capRes.issues).includes("secret.example"), false);
  assert.equal(JSON.stringify(capRes.issues).includes("/var/lib/layerfs"), false);

  const tooLargeRes = classifyLayerfsCommitFailure({
    ok: false,
    exitCode: 125,
    stderr: JSON.stringify({ error: "InvalidInput", detail: { code: "TooLarge", phase: "construct" } }),
  }, { ms: 12 });
  assert.equal(tooLargeRes.code, "workspace_quota");
  assert.equal(tooLargeRes.issues.errorClass, "payload_too_large");
  assert.equal(tooLargeRes.issues.cliCode, "InvalidInput");
  assert.equal(tooLargeRes.issues.cliPhase, "construct");

  const daemonDropRes = classifyLayerfsCommitFailure({
    ok: false,
    exitCode: 125,
    stderr: JSON.stringify({ error: "Unavailable", outcome: "unknown", attempted: true, detail: { phase: "Commit Publish" } }),
  }, { ms: 900 });
  assert.equal(daemonDropRes.code, "operation_unknown");
  assert.equal(daemonDropRes.issues.errorClass, "cli_outcome_unknown");
  assert.equal(daemonDropRes.issues.attempted, true);

  const stoppedRes = classifyLayerfsCommitFailure({
    ok: false,
    exitCode: 130,
    stderr: JSON.stringify({ error: "Stopped", detail: { phase: "publish" } }),
  }, { ms: 300 });
  assert.equal(stoppedRes.code, "operation_unknown");
  assert.equal(stoppedRes.issues.errorClass, "cli_stopped");

  const busyRes = classifyLayerfsCommitFailure({
    ok: false,
    exitCode: 125,
    stderr: JSON.stringify({ error: "Busy", detail: { phase: "admission" } }),
  }, { ms: 55 });
  assert.equal(busyRes.code, "persistence_failed");
  assert.equal(busyRes.issues.errorClass, "cli_busy");

  const fallback507 = classifyLayerfsCommitFailure({ ok: false, exitCode: 1, stderr: "R2 HTTP 507 InsufficientStorage at https://secret.example/key" }, { ms: 10 });
  assert.equal(fallback507.code, "workspace_quota");
  assert.equal(fallback507.issues.errorClass, "quota_exceeded");
  assert.equal(JSON.stringify(fallback507.issues).includes("secret.example"), false);

  const fallbackTimeout = classifyLayerfsCommitFailure({ ok: false, timedOut: true, exitCode: null, oomKilled: false, stderr: "raw secret line" }, { ms: 60000 });
  assert.equal(fallbackTimeout.code, "operation_unknown");
  assert.deepEqual(fallbackTimeout.issues, { stage: "commit_timeout", errorClass: "cli_timeout", ms: 60000 });

  const enospcSpawn = classifyLayerfsCommitFailure({ ok: false, spawnErrorCode: "ENOSPC", exitCode: 127, stderr: "ENOSPC /var/lib/layerfs" }, { ms: 3 });
  assert.equal(enospcSpawn.code, "workspace_quota");
  assert.equal(enospcSpawn.issues.stage, "commit_prepare");
  assert.equal(enospcSpawn.issues.errorClass, "no_space");

  // 2. End-to-end runtime.layerfsCommit checks: real timeout, OOM, SIGKILL, Capacity with raw stderr secrets stripped
  const lfsBase = mkdtempSync(path.join(tmpdir(), "joule-lfs-commit-diag-"));
  const workspaceRoot = path.join(lfsBase, "workspace");
  const layerfsRoot = path.join(lfsBase, "layerfs");
  const modePath = path.join(lfsBase, "mode.txt");
  const fakeJsPath = path.join(lfsBase, "fake-layerfs.mjs");
  const fakeBin = path.join(lfsBase, "bin", "layerfs");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(layerfsRoot, { recursive: true });
  mkdirSync(path.dirname(fakeBin), { recursive: true });
  writeFileSync(fakeJsPath, `
    import fs from "node:fs";
    const mode = fs.readFileSync(${JSON.stringify(modePath)}, "utf8").trim();
    if (mode === "quota") {
      process.stderr.write(JSON.stringify({
        error: "Capacity",
        message: "secret https://r2.internal/AKIASECRETKEY123456 /workspace/part9.bin",
        detail: { phase: "Commit Publish", code: "Capacity", attempted: false },
      }));
      process.exit(125);
    }
    if (mode === "oom") {
      process.stderr.write("Killed");
      process.exit(137);
    }
    if (mode === "sigkill") {
      process.kill(process.pid, "SIGKILL");
    }
    if (mode === "hang") {
      setTimeout(() => {}, 5000);
    }
  `);
  writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJsPath)} "$@"\n`);
  chmodSync(fakeBin, 0o755);

  const oomCounts = [];
  const makeRt = (extra = {}) => createSandboxRuntime({
    scratchRoot: workspaceRoot,
    exportOutRoot: path.join(lfsBase, "out"),
    stateRoot: path.join(lfsBase, "skill-state"),
    skillOutRoot: path.join(lfsBase, "skill-out"),
    layerfs: true,
    layerfsRoot,
    layerfsBin: fakeBin,
    workspaceMountRoot: workspaceRoot,
    fuseDevicePath: "",
    isWorkspaceMounted: () => true,
    readOomKillCount: () => oomCounts.shift() ?? 0,
    ...extra,
  });
  const rt = makeRt();

  try {
    writeFileSync(modePath, "quota");
    await assert.rejects(() => rt.layerfsCommit({ message: "op:quota" }), err => {
      assert.equal(err.message, "workspace_quota");
      assert.equal(err.issues.stage, "commit_cli");
      assert.equal(err.issues.errorClass, "quota_exceeded");
      assert.equal(err.issues.cliCode, "Capacity");
      assert.equal(err.issues.cliPhase, "publish");
      assert.equal(err.issues.exitCode, 125);
      const serialized = JSON.stringify(err.issues);
      assert.equal(serialized.includes("AKIA"), false);
      assert.equal(serialized.includes("r2.internal"), false);
      assert.equal(serialized.includes("part9.bin"), false);
      return true;
    });

    writeFileSync(modePath, "oom");
    oomCounts.push(0, 1);
    await assert.rejects(() => rt.layerfsCommit({ message: "op:oom" }), err => {
      assert.equal(err.message, "operation_unknown");
      assert.equal(err.issues.errorClass, "oom_killed");
      assert.equal(err.issues.oomKilled, true);
      assert.equal(err.issues.exitCode, 137);
      return true;
    });

    writeFileSync(modePath, "sigkill");
    await assert.rejects(() => rt.layerfsCommit({ message: "op:sigkill" }), err => {
      assert.equal(err.message, "operation_unknown");
      assert.equal(err.issues.errorClass, "process_killed");
      assert.equal(err.issues.signal, "SIGKILL");
      return true;
    });

    writeFileSync(modePath, "hang");
    const shortTimeoutRt = makeRt({ layerfsCommitTimeoutMs: 50 });
    await assert.rejects(() => shortTimeoutRt.layerfsCommit({ message: "op:timeout" }), err => {
      assert.equal(err.message, "operation_unknown");
      assert.equal(err.issues.stage, "commit_timeout");
      assert.equal(err.issues.errorClass, "cli_timeout");
      return true;
    });

    writeFileSync(modePath, "quota");
    const inlineQuota = await rt.exec({ command: "printf ok", timeoutMs: 5000, commitMessage: "op:inline-quota" });
    assert.equal(inlineQuota.code, 0);
    assert.equal(inlineQuota.layerfsCommit?.status, "failed");
    assert.equal(inlineQuota.layerfsCommit?.error, "workspace_quota");
    assert.equal(inlineQuota.layerfsCommit?.issues?.cliCode, "Capacity");
    assert.equal(inlineQuota.layerfsCommit?.issues?.cliPhase, "publish");
    assert.equal(JSON.stringify(inlineQuota.layerfsCommit?.issues).includes("AKIA"), false);
  } finally {
    rmSync(lfsBase, { recursive: true, force: true });
  }
});

test("abortExec targets in-flight operationId process group, prevents queued spawn, and validates PID bounds", async () => {
  const regDir = path.join(base, "exec-registry");
  const wsDir = path.join(base, "abort-scratch");
  mkdirSync(wsDir, { recursive: true });
  const rt = createSandboxRuntime({ scratchRoot: wsDir, exportOutRoot, stateRoot, skillOutRoot, shell, execRegistryDir: regDir, env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {} });

  // 1. Pre-spawn .abort barrier stops exec before child spawns
  const preAbort = await rt.abortExec({ operationId: "op-pre-aborted" });
  assert.deepEqual(preAbort, { status: "not_started", confirmed: true });
  const blocked = await rt.exec({ command: "printf spawned > never.txt", timeoutMs: 5000, operationId: "op-pre-aborted" });
  assert.equal(blocked.aborted, true);
  assert.equal(blocked.code, null);
  assert.equal(blocked.timedOut, false);
  assert.equal(existsSync(path.join(wsDir, "never.txt")), false);

  // 2. Kill in-flight bash + sleep by operationId before end marker is written (even with inline commitMessage)
  const fakeLayerfsDir = path.join(base, "abort-lfs-commit");
  const lfsCallsPath = path.join(fakeLayerfsDir, "calls.txt");
  const fakeLfsJs = path.join(fakeLayerfsDir, "lfs.mjs");
  const fakeLfsBin = path.join(fakeLayerfsDir, "lfs");
  mkdirSync(fakeLayerfsDir, { recursive: true });
  writeFileSync(fakeLfsJs, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(lfsCallsPath)}, "commit\\n"); process.stdout.write(JSON.stringify({ commit: "c_1", unchanged: false, outcome: "committed" }));`);
  writeFileSync(fakeLfsBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeLfsJs)} "$@"\n`);
  chmodSync(fakeLfsBin, 0o755);
  const lfsRt = createSandboxRuntime({
    scratchRoot: wsDir,
    exportOutRoot,
    stateRoot,
    skillOutRoot,
    layerfs: true,
    layerfsBin: fakeLfsBin,
    workspaceMountRoot: wsDir,
    fuseDevicePath: "",
    isWorkspaceMounted: () => true,
    shell,
    execRegistryDir: regDir,
    env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {},
  });

  const opId = "sub:child-1:exec-1";
  const running = lfsRt.exec({
    command: "printf started > cancelstart.txt && sleep 20 && printf ended > cancelend.txt && printf TARGET",
    timeoutMs: 30000,
    operationId: opId,
    commitMessage: "op:aborted-inline",
  });
  const startDeadline = Date.now() + 3000;
  while (!existsSync(path.join(wsDir, "cancelstart.txt")) && Date.now() < startDeadline) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(readFileSync(path.join(wsDir, "cancelstart.txt"), "utf8"), "started");

  const abortedAt = Date.now();
  const killRes = await lfsRt.abortExec({ operationId: opId, graceMs: 150, killWaitMs: 400 });
  assert.equal(killRes.confirmed, true);
  assert.equal(killRes.status, "killed");

  const execRes = await running;
  assert.ok(Date.now() - abortedAt < 5000);
  assert.equal(execRes.aborted, true);
  assert.equal(execRes.timedOut, false);
  assert.equal(execRes.code, null);
  assert.equal(execRes.layerfsCommit, undefined);
  assert.equal(existsSync(lfsCallsPath), false);
  assert.equal(existsSync(path.join(wsDir, "cancelend.txt")), false);

  await new Promise(r => setTimeout(r, 200));
  assert.equal(existsSync(path.join(wsDir, "cancelend.txt")), false);

  // 3. Rejects invalid operationId & unsafe PID metadata (PID <= 1 / self)
  await assert.rejects(() => rt.abortExec({ operationId: "" }), /invalid_request/);
  const unsafeOp = "op-unsafe-pid";
  const unsafeHash = createHash("sha256").update(unsafeOp).digest("hex");
  mkdirSync(regDir, { recursive: true });
  writeFileSync(path.join(regDir, `${unsafeHash}.json`), JSON.stringify({ pid: 1, pgid: 1 }));
  assert.deepEqual(await rt.abortExec({ operationId: unsafeOp }), { status: "not_found", confirmed: false });
  writeFileSync(path.join(regDir, `${unsafeHash}.json`), JSON.stringify({ pid: process.pid, pgid: process.pid }));
  assert.deepEqual(await rt.abortExec({ operationId: unsafeOp }), { status: "not_found", confirmed: false });
});

test("layerfs multi-mount reuse, branch fork/diff/merge/publish/remove, remount, snapshotRead, and read-only enforcement", async () => {
  const mBase = realpathSync(mkdtempSync(path.join(tmpdir(), "joule-lfs-branch-cli-")));
  const subMount = path.join(mBase, "sub");
  const wsDir = path.join(mBase, "ws");
  const mountedMarker = path.join(mBase, "mounted.flag");
  const fakeJs = path.join(mBase, "cli.mjs");
  const fakeBin = path.join(mBase, "cli");
  const logPath = path.join(mBase, "invocations.jsonl");
  const subMountPath = "/workspaces/m/001122334455";
  const readLogs = () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  mkdirSync(subMount, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(logPath, "");

  const mountedPaths = new Set();
  const statePath = path.join(mBase, "cli-state.json");
  writeFileSync(statePath, JSON.stringify({ rejectDetail: true, mergeConflict: false, missingRemove: false }));

  writeFileSync(fakeJs, `
    import fs from "node:fs";
    const argv = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(argv) + "\\n");
    const st = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
    const key = argv.slice(0, 2).join(" ");

    if (key === "store connect") {
      process.stderr.write(JSON.stringify({ code: "Exists", message: "store already connected" }));
      process.exit(125);
    }
    if (key === "store get") {
      process.stdout.write(JSON.stringify({ store: "ws", url: "cloudflare+https://joule.test/_internal/layerfs/stores/" + "a".repeat(32) }));
      process.exit(0);
    }
    if (key === "project attach" || key === "project get" || key === "project create") {
      process.stdout.write(JSON.stringify({ project: "ws/workspace", ok: true }));
      process.exit(0);
    }
    const LAYER_0 = "32" + "01".repeat(32);
    const C_BASE = "12" + "ab".repeat(32);
    const C_HEAD = "12" + "cd".repeat(32);
    const C_MERGE_1 = "12" + "ef".repeat(32);
    const C_PUB = "32" + "22".repeat(32);
    if (key === "branch fork") {
      if (st.forkExists) {
        process.stderr.write(JSON.stringify({ code: "Exists", message: "branch exists" }));
        process.exit(125);
      }
      if (st.forkNotFound) {
        process.stderr.write(JSON.stringify({ code: "NotFound", message: "missing source" }));
        process.exit(125);
      }
      if (st.forkInvalidInput) {
        process.stderr.write(JSON.stringify({ code: "InvalidInput", message: "bad ref" }));
        process.exit(125);
      }
      process.stdout.write(JSON.stringify({ branch: argv[3], commit: C_BASE, base: LAYER_0, outcome: "forked" }));
      process.exit(0);
    }
    if (key === "branch get") {
      if (st.missingRemove && argv[3] === "sa-sub1") {
        process.stderr.write(JSON.stringify({ code: "NotFound", detail: { code: "NoSuchBranch" } }));
        process.exit(125);
      }
      const targetBranch = argv[3];
      process.stdout.write(JSON.stringify({
        id: targetBranch === "work" ? "11" + "aa".repeat(16) : "11" + "bb".repeat(16),
        branch: targetBranch,
        commit: targetBranch === "work" ? C_BASE : targetBranch === "main" ? LAYER_0 : C_HEAD,
        base_layer: LAYER_0,
        forked_from: targetBranch === "sa-sub1" ? C_BASE : LAYER_0,
      }));
      process.exit(0);
    }
    if (key === "project get") {
      process.stdout.write(JSON.stringify({ project: "workspace", ok: true }));
      process.exit(0);
    }
    if (key === "workspace status") {
      if (st.parentDirtyBranch) {
        process.stdout.write(JSON.stringify({ branch: "work", state: "ready", activity: "idle", partial: false, changes: [{ path: "parent.txt", change: "modified" }], changes_count: 1, branch_moved: false, base_layer: LAYER_0 }));
      } else {
        process.stdout.write(JSON.stringify({ branch: "work", state: "ready", activity: "idle", partial: false, changes: [], changes_count: 0, branch_moved: false, base_layer: LAYER_0 }));
      }
      process.exit(0);
    }
    if (key === "workspace mount") {
      fs.writeFileSync(${JSON.stringify(mountedMarker)}, "1");
      process.stdout.write(JSON.stringify({ ok: true }));
      process.exit(0);
    }
    if (key === "workspace unmount") {
      fs.rmSync(${JSON.stringify(mountedMarker)}, { force: true });
      process.stdout.write(JSON.stringify({ ok: true }));
      process.exit(0);
    }
    if (key === "commit diff") {
      if (st.rejectDetail && argv.includes("--detail")) {
        process.stderr.write("unknown flag: --detail");
        process.exit(2);
      }
      process.stdout.write(JSON.stringify({
        from: C_BASE,
        to: C_HEAD,
        items: [{ path: "src/app.ts", change: "modified", content: true, metadata: false, identity: false, hunks: [{ op: "add", text: "+line\\n" }], hunks_omitted: false, no_text: null }],
        next_cursor: null,
      }));
      process.exit(0);
    }
    if (key === "branch merge") {
      if (st.mergeConflict) {
        process.stderr.write(JSON.stringify({
          code: "Conflict",
          detail: {
            mergeBase: C_BASE,
            paths: ["src/app.ts"],
            total: 1,
            conflicts: [{ path: "src/app.ts", kind: "content", detail: "both modified" }],
          },
        }));
        process.exit(125);
      }
      if (st.mergeOverwrittenNull) {
        process.stdout.write(JSON.stringify({ status: "merged", branch: argv[3], commit: C_MERGE_1, parent: C_BASE, second_parent: C_HEAD, overwritten: ["src/a.ts", "src/b.ts"], overwritten_count: null }));
        process.exit(0);
      }
      process.stdout.write(JSON.stringify({ status: "merged", branch: argv[3], commit: C_MERGE_1, parent: C_BASE, second_parent: C_HEAD, overwritten: [], overwritten_count: 0 }));
      process.exit(0);
    }
    if (key === "branch publish") {
      process.stdout.write(JSON.stringify({ branch: argv[3], commit: C_PUB, previous: LAYER_0, outcome: "published" }));
      process.exit(0);
    }
    if (key === "branch remove") {
      if (st.inUseRemove) {
        process.stderr.write(JSON.stringify({ code: "InUse", message: "mounts active" }));
        process.exit(125);
      }
      if (st.missingRemove) {
        process.stderr.write(JSON.stringify({ code: "NotFound", detail: { code: "NoSuchBranch" } }));
        process.exit(125);
      }
      process.stdout.write(JSON.stringify({ ok: true, outcome: "removed", branch: argv[3], removed_at: "2026-12-01T00:00:00Z" }));
      process.exit(0);
    }
    if (key === "file read") {
      process.stdout.write(JSON.stringify({ text: "hello snapshot", binary: false, size: 14, next_line: null }));
      process.exit(0);
    }
    if (key === "file list") {
      process.stdout.write(JSON.stringify({ items: [{ name: "app.ts", kind: "file", size: 42 }], next_cursor: null }));
      process.exit(0);
    }
    if (key === "file stat") {
      process.stdout.write(JSON.stringify({ type: "file", size: 42, mode: "0644" }));
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({ ok: true }));
  `);
  writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJs)} "$@"\n`);
  chmodSync(fakeBin, 0o755);

  const rt = createSandboxRuntime({
    scratchRoot: wsDir,
    exportOutRoot,
    stateRoot,
    skillOutRoot,
    layerfs: true,
    layerfsBin: fakeBin,
    layerfsRoot: path.join(mBase, "lfs-root"),
    workspaceMountRoot: wsDir,
    fuseDevicePath: "",
    isWorkspaceMounted: () => existsSync(mountedMarker),
    shell,
    env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {},
  });

  const LAYER_0 = "32" + "01".repeat(32);
  const C_BASE = "12" + "ab".repeat(32);
  const C_HEAD = "12" + "cd".repeat(32);
  const C_MERGE_1 = "12" + "ef".repeat(32);
  const C_PUB = "32" + "22".repeat(32);

  // Override mkdir/fsrm side effects on /workspaces/m/... by testing mount via mocked isWorkspaceMounted
  const origExec = await Promise.resolve().then(async () => {
    const mountRes = await rt.layerfsMount({
      storeBaseUrl: "https://joule.test/_internal/layerfs",
      storeKey: "a".repeat(32),
      storeToken: "tok",
      r2Endpoint: "https://r2.test",
      r2Bucket: "b",
      r2Prefix: "p/",
      r2AccessKey: "ak",
      r2SecretKey: "sk",
      project: "workspace",
      branch: "sn-sub1",
      baselineCommit: C_BASE,
      mountName: "ws_sub01",
      mountPath: wsDir,
      readOnly: true,
      skipFork: true,
    });
    assert.deepEqual(mountRes, { mounted: true, path: wsDir });
    const callsAfterMount = readLogs();
    assert.ok(callsAfterMount.some(c => c[0] === "store" && c[1] === "get" && c[2] === "ws"));
    const wMountCall = callsAfterMount.find(c => c[0] === "workspace" && c[1] === "mount");
    assert.ok(wMountCall.includes("--host") && wMountCall.includes("--name") && wMountCall.includes("ws_sub01") && !wMountCall.includes("--read-only"));
    writeFileSync(logPath, "");

    const remountRes = await rt.layerfsRemount({
      storeBaseUrl: "https://joule.test/_internal/layerfs",
      storeKey: "a".repeat(32),
      storeToken: "tok",
      r2Endpoint: "https://r2.test",
      r2Bucket: "b",
      r2Prefix: "p/",
      r2AccessKey: "ak",
      r2SecretKey: "sk",
      project: "workspace",
      branch: "work",
      mountName: "ws",
      mountPath: wsDir,
    });
    assert.deepEqual(remountRes, { mounted: true, path: wsDir });
    writeFileSync(logPath, "");
    // Verify read-only commit skips CLI completely
    assert.deepEqual(await rt.layerfsCommit({ mountName: "ws_001122334455", readOnly: true }), {
      status: "skipped",
      committed: false,
      commit: null,
    });
    assert.equal(readLogs().length, 0);

    const st = await rt.layerfsBranchStatus({ project: "workspace", branch: "work", mountName: "ws" });
    assert.equal(st.headCommit, C_BASE);
    assert.equal(st.baseLayer, LAYER_0);
    assert.equal(st.dirty, false);

    writeFileSync(statePath, JSON.stringify({ parentDirtyBranch: true, rejectDetail: true, mergeConflict: false, missingRemove: false }));
    await assert.rejects(() => rt.layerfsBranchStatus({ project: "workspace", branch: "sa-sub1", mountName: "ws" }), err => {
      assert.equal(err.message, "workspace_conflict");
      assert.equal(err.issues?.conflict?.kind, "branch_mismatch");
      return true;
    });
    writeFileSync(logPath, "");
    const skippedWsSt = await rt.layerfsBranchStatus({ project: "workspace", branch: "sa-sub1", mountName: "ws", skipWorkspaceStatus: true });
    assert.equal(skippedWsSt.dirty, false);
    assert.equal(skippedWsSt.mounted, false);
    assert.equal(skippedWsSt.headCommit, C_HEAD);
    assert.equal(readLogs().some(c => c[0] === "workspace" && c[1] === "status"), false);
    writeFileSync(statePath, JSON.stringify({ rejectDetail: true, mergeConflict: false, missingRemove: false }));

    const forked = await rt.layerfsBranchFork({ project: "workspace", branch: "sa-sub1", forkFrom: "work", baselineCommit: C_BASE });
    assert.equal(forked.outcome, "forked");
    assert.equal(forked.commit, C_BASE);
    assert.equal(forked.base, LAYER_0);

    const forkedFromLayer = await rt.layerfsBranchFork({ project: "workspace", branch: "sa-sub2", forkFrom: "main", baselineCommit: LAYER_0 });
    assert.equal(forkedFromLayer.outcome, "forked");

    writeFileSync(statePath, JSON.stringify({ forkExists: true }));
    const forkedExists = await rt.layerfsBranchFork({ project: "workspace", branch: "sa-sub1", forkFrom: "work", baselineCommit: C_BASE });
    assert.equal(forkedExists.outcome, "exists");
    assert.equal(forkedExists.commit, C_HEAD);
    assert.equal(forkedExists.base, LAYER_0);

    writeFileSync(statePath, JSON.stringify({ forkNotFound: true }));
    await assert.rejects(() => rt.layerfsBranchFork({ project: "workspace", branch: "sa-sub1", forkFrom: "work" }), /not_found/);
    writeFileSync(statePath, JSON.stringify({ forkInvalidInput: true }));
    await assert.rejects(() => rt.layerfsBranchFork({ project: "workspace", branch: "sa-sub1", forkFrom: "work" }), /invalid_request/);
    writeFileSync(statePath, JSON.stringify({ rejectDetail: true, mergeConflict: false, missingRemove: false }));

    const diffed = await rt.layerfsBranchDiff({ project: "workspace", ref: "sa-sub1", from: C_BASE });
    assert.deepEqual(diffed.items, [{ path: "src/app.ts", change: "modified", content: true, metadata: false, identity: false, hunks: [{ op: "add", text: "+line\n" }], hunks_omitted: false, no_text: null }]);
    const diffedByIds = await rt.layerfsBranchDiff({ project: "workspace", ref: C_HEAD, from: LAYER_0 });
    assert.equal(diffedByIds.from, C_BASE);

    const merged = await rt.layerfsBranchMerge({ project: "workspace", into: "work", from: "sa-sub1", expected: C_BASE });
    assert.equal(merged.status, "merged");
    assert.equal(merged.commit, C_MERGE_1);
    assert.equal(merged.parent, C_BASE);
    assert.equal(merged.secondParent, C_HEAD);
    assert.equal(merged.overwrittenCount, 0);

    writeFileSync(statePath, JSON.stringify({ mergeOverwrittenNull: true }));
    const mergedNullCount = await rt.layerfsBranchMerge({ project: "workspace", into: "work", from: "sa-sub1" });
    assert.equal(mergedNullCount.status, "merged");
    assert.equal(mergedNullCount.overwrittenCount, 2);

    writeFileSync(statePath, JSON.stringify({ rejectDetail: false, mergeConflict: true, missingRemove: false }));
    const conflict = await rt.layerfsBranchMerge({ project: "workspace", into: "work", from: "sa-sub1" });
    assert.equal(conflict.status, "conflict");
    if (conflict.status === "conflict") {
      assert.deepEqual(conflict.paths, ["src/app.ts"]);
      assert.equal(conflict.mergeBase, C_BASE);
      assert.equal(conflict.total, 1);
    }

    const pub = await rt.layerfsBranchPublish({ project: "workspace", branch: "work", at: C_MERGE_1, expected: LAYER_0 });
    assert.equal(pub.outcome, "published");
    assert.equal(pub.commit, C_PUB);

    writeFileSync(statePath, JSON.stringify({ inUseRemove: true }));
    await assert.rejects(() => rt.layerfsBranchRemove({ project: "workspace", branch: "sa-sub1" }), /workspace_conflict/);

    writeFileSync(statePath, JSON.stringify({ rejectDetail: false, mergeConflict: false, missingRemove: false }));
    assert.deepEqual(await rt.layerfsBranchRemove({ project: "workspace", branch: "sa-sub1" }), { removed: true, branch: "sa-sub1" });
    writeFileSync(statePath, JSON.stringify({ rejectDetail: false, mergeConflict: false, missingRemove: true }));
    assert.deepEqual(await rt.layerfsBranchRemove({ project: "workspace", branch: "sa-sub1" }), { removed: true, branch: "sa-sub1", alreadyMissing: true });

    const snapFile = await rt.layerfsSnapshotRead({ project: "workspace", branch: "sn-sub1", path: "/app.ts", at: C_BASE, mode: "read" });
    assert.deepEqual(snapFile, { kind: "file", path: "/app.ts", text: "hello snapshot", binary: false, size: 14, nextLine: null });
    const snapLayerFile = await rt.layerfsSnapshotRead({ project: "workspace", branch: "sn-sub1", path: "/app.ts", at: LAYER_0, mode: "read" });
    assert.equal(snapLayerFile.kind, "file");
    const snapList = await rt.layerfsSnapshotRead({ project: "workspace", branch: "sn-sub1", path: "/", mode: "list" });
    assert.equal(snapList.kind, "list");
    assert.equal(snapList.entries.length, 1);
    const snapStat = await rt.layerfsSnapshotRead({ project: "workspace", branch: "sn-sub1", path: "/app.ts", mode: "stat" });
    assert.deepEqual(snapStat, { kind: "stat", path: "/app.ts", type: "file", size: 42, mode: 420 });

    // Confirm invalid names, 0x-prefixed refs, over-long refs, and CLI flag injection reject cleanly before invoking CLI
    writeFileSync(logPath, "");
    await assert.rejects(() => rt.layerfsMount({
      storeBaseUrl: "https://joule.test/_internal/layerfs",
      storeKey: "a".repeat(32),
      storeToken: "tok",
      r2Endpoint: "https://r2.test",
      r2Bucket: "b",
      r2Prefix: "p/",
      r2AccessKey: "ak",
      r2SecretKey: "sk",
      project: "workspace",
      branch: "sn-sub2",
      baselineCommit: `0x${C_BASE}`,
    }), /invalid_request/);
    await assert.rejects(() => rt.layerfsBranchFork({ project: "workspace", branch: "-bad", forkFrom: "work" }), /invalid_request/);
    await assert.rejects(() => rt.layerfsBranchFork({ project: "workspace", branch: "sa-sub1", forkFrom: "work", baselineCommit: "-flag" }), /invalid_request/);
    await assert.rejects(() => rt.layerfsBranchFork({ project: "workspace", branch: "sa-sub1", forkFrom: "work", baselineCommit: `0x${C_BASE}` }), /invalid_request/);
    await assert.rejects(() => rt.layerfsBranchFork({ project: "workspace", branch: "sa-sub1", forkFrom: "work", baselineCommit: `${C_BASE}aa` }), /invalid_request/);
    await assert.rejects(() => rt.layerfsBranchDiff({ project: "workspace", ref: "--help" }), /invalid_request/);
    await assert.rejects(() => rt.layerfsBranchMerge({ project: "workspace", into: "work", from: "--help" }), /invalid_request/);
    await assert.rejects(() => rt.layerfsBranchMerge({ project: "workspace", into: "work", from: "sa-sub1", expected: `0x${C_BASE}` }), /invalid_request/);
    await assert.rejects(() => rt.layerfsBranchPublish({ project: "workspace", branch: "work", at: "-bad" }), /invalid_request/);
    await assert.rejects(() => rt.layerfsSnapshotRead({ project: "workspace", branch: "sn-sub1", path: "/app.ts", at: `0x${C_BASE}` }), /invalid_request/);
    assert.equal(readLogs().length, 0);

    // Confirm invalid submount paths still fail path validation cleanly
    await assert.rejects(() => rt.layerfsUnmount({ mountName: "ws_001122334455", mountPath: "/etc/nope" }), /invalid_request/);
    void subMountPath;
    void subMount;
    void mountedPaths;
  });
  void origExec;
  rmSync(mBase, { recursive: true, force: true });
});

test("runtime collects CLI step traces numerically, cleans temp trace files, collects cgroup/daemon proc resources, and parses daemon stats safely", async () => {
  const tBase = realpathSync(mkdtempSync(path.join(tmpdir(), "sandbox-trace-")));
  const cgDir = path.join(tBase, "cgroup");
  const pDir = path.join(tBase, "proc");
  const lfsDir = path.join(tBase, "lfs");
  const legacyLinuxHostRoot = path.join(lfsDir, "sandbox", "linux-host", "daemon");
  const hostDaemonRoot = path.join(lfsDir, "sandbox", "host", "daemon");
  const traceSeenFile = path.join(tBase, "seen-traces.txt");
  const fakeJs = path.join(tBase, "fake-lfs.mjs");
  const fakeBin = path.join(tBase, "fake-lfs");
  try {
    mkdirSync(cgDir, { recursive: true });
    mkdirSync(path.join(pDir, "777"), { recursive: true });
    mkdirSync(path.join(pDir, "888"), { recursive: true });
    mkdirSync(path.join(legacyLinuxHostRoot, "ws"), { recursive: true });
    mkdirSync(path.join(tBase, "ws"), { recursive: true });
    writeFileSync(path.join(cgDir, "memory.current"), String(64 * 1024 * 1024));
    writeFileSync(path.join(cgDir, "memory.peak"), String(96 * 1024 * 1024));
    writeFileSync(path.join(cgDir, "memory.max"), String(1024 * 1024 * 1024));
    writeFileSync(path.join(cgDir, "pids.current"), "5");
    writeFileSync(path.join(cgDir, "cpu.stat"), "usage_usec 25000\nuser_usec 15000\nsystem_usec 10000\nnr_throttled 2\nthrottled_usec 4000\n");
    writeFileSync(path.join(legacyLinuxHostRoot, "ws", "record.json"), JSON.stringify({ pid: 777 }));
    writeFileSync(path.join(pDir, "777", "stat"), "777 (layerfs-daemon) S 1 777 777 0 -1 0 0 0 0 0 12 3 0 0 20 0 4 0 100 0 0");
    writeFileSync(path.join(pDir, "777", "status"), "Name:\tlayerfs-daemon\nVmHWM:\t   24576 kB\nVmRSS:\t   18432 kB\nThreads:\t4\n");
    writeFileSync(path.join(pDir, "888", "stat"), "888 (layerfs-daemon) S 1 888 888 0 -1 0 0 0 0 0 8 4 0 0 20 0 3 0 100 0 0");
    writeFileSync(path.join(pDir, "888", "status"), "Name:\tlayerfs-daemon\nVmHWM:\t   26624 kB\nVmRSS:\t   20480 kB\nThreads:\t3\n");

    const parsedSteps = parseLayerfsTraceSteps(
      [
        JSON.stringify({ event: "step", op: "workspace.commit", step: "dispatch", us: 1200, secret: "https://user:pass@evil.test/bucket" }),
        JSON.stringify({ event: "step", op: "workspace.commit", step: "by_name", us: 2400 }),
        JSON.stringify({ event: "step", op: "workspace.commit", step: "records", us: 800 }),
        JSON.stringify({ event: "step", op: "workspace.commit", step: "host_args", us: 400 }),
        JSON.stringify({ event: "step", op: "workspace.commit", step: "store_open", us: 5600 }),
        JSON.stringify({ event: "step", op: "close", step: "stores", us: 1000 }),
        JSON.stringify({ event: "step", op: "close", step: "sessions", us: 2500 }),
        "not-json https://secret-token@evil.test",
      ].join("\n"),
      30,
    );
    assert.deepEqual(parsedSteps, {
      dispatchMs: 1.2,
      byNameMs: 2.4,
      recordsMs: 0.8,
      hostArgsMs: 0.4,
      storeOpenMs: 5.6,
      closeStoresMs: 1,
      closeSessionsMs: 2.5,
      commitRpcMs: 16.1,
    });
    assert.equal(JSON.stringify(parsedSteps).includes("evil.test"), false);

    // Records written only under sandbox/linux-host/daemon must NOT match host daemonRoot
    const wrongRootSnap = collectResourceSnapshot({ includeDaemon: true, cgroupDir: cgDir, procDir: pDir, daemonRoot: hostDaemonRoot });
    assert.equal(wrongRootSnap?.cgroupMemoryBytes, 64 * 1024 * 1024);
    assert.equal(wrongRootSnap?.daemonPid, undefined);
    assert.equal(wrongRootSnap?.daemonRssKb, undefined);

    // Flat layout marks <layerfsRoot>/layerfs.json and writes sandbox/host/daemon/ws/record.json
    mkdirSync(path.join(hostDaemonRoot, "ws"), { recursive: true });
    writeFileSync(path.join(lfsDir, "layerfs.json"), JSON.stringify({ layout: 4, id: "0".repeat(32) }));
    writeFileSync(path.join(hostDaemonRoot, "ws", "record.json"), JSON.stringify({ pid: 777 }));

    const directSnap = collectResourceSnapshot({ includeDaemon: true, cgroupDir: cgDir, procDir: pDir, daemonRoot: hostDaemonRoot });
    assert.equal(directSnap?.cgroupMemoryBytes, 64 * 1024 * 1024);
    assert.equal(directSnap?.cgroupMemoryLimitBytes, 1024 * 1024 * 1024);
    assert.equal(directSnap?.cgroupNrThrottled, 2);
    assert.equal(directSnap?.daemonPid, 777);
    assert.equal(directSnap?.daemonRssKb, 18432);
    assert.equal(directSnap?.daemonHwmKb, 24576);
    assert.equal(directSnap?.daemonThreads, 4);
    assert.equal(directSnap?.daemonCpuMs, 150);

    const parsedDaemonStats = parseSandboxDaemonStats({
      stats: {
        daemon: { pid: 777, started_at: "2026-12-14T10:00:00Z", binary_path: "/usr/local/bin/secret" },
        daemon_capacity: { admission: { pool_vacant: 7, pool_running: 1, reserved_vacant: 2, reserved_running: 0 }, retained: ["w1"] },
        workspaces: [{ workspace: "/workspace/secret", overlay_bytes: 4096 }],
      },
    });
    assert.equal(parsedDaemonStats?.daemonPid, 777);
    assert.equal(parsedDaemonStats?.poolVacant, 7);
    assert.equal(parsedDaemonStats?.poolRunning, 1);
    assert.equal(parsedDaemonStats?.retainedCount, 1);
    assert.equal(parsedDaemonStats?.overlayBytes, 4096);
    assert.equal(JSON.stringify(parsedDaemonStats).includes("secret"), false);

    writeFileSync(fakeJs, `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "sandbox" && args[1] === "get") {
  if (args[2] !== "host" || args[3] !== "--with" || args[4] !== "stats") {
    process.stderr.write(JSON.stringify({ code: "NoSuchSandbox", sandbox: args[2] }));
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ stats: { daemon: { pid: 777 }, daemon_capacity: { admission: { pool_vacant: 8, pool_running: 1 } }, workspaces: [{ overlay_bytes: 1024 }] } }));
  process.exit(0);
}
if (process.env.LAYERFS_TRACE) {
  appendFileSync(${JSON.stringify(traceSeenFile)}, process.env.LAYERFS_TRACE + "\\n");
  if (process.env.LAYERFS_TRACE_STEP === "1") {
    appendFileSync(process.env.LAYERFS_TRACE, [
      JSON.stringify({ event: "step", op: "workspace.commit", step: "dispatch", us: 1000, path: "https://secret@evil.test/p" }),
      JSON.stringify({ event: "step", op: "workspace.commit", step: "by_name", us: 2400 }),
      JSON.stringify({ event: "step", op: "close", step: "stores", us: 300 }),
      JSON.stringify({ event: "step", op: "close", step: "sessions", us: 2000 }),
    ].join("\\n") + "\\n");
  }
} else {
  appendFileSync(${JSON.stringify(traceSeenFile)}, "NO_TRACE\\n");
}
process.stdout.write(JSON.stringify({ commit: "c_trace_1", unchanged: true, outcome: "unchanged" }));
`);
    writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJs)} "$@"\n`);
    chmodSync(fakeBin, 0o755);

    // Deliberately omit daemonRoot so createSandboxRuntime derives <layerfsRoot>/sandbox/host/daemon by default
    const rt = createSandboxRuntime({
      scratchRoot: path.join(tBase, "ws"),
      exportOutRoot,
      stateRoot,
      skillOutRoot,
      layerfs: true,
      layerfsRoot: lfsDir,
      layerfsBin: fakeBin,
      workspaceMountRoot: path.join(tBase, "ws"),
      fuseDevicePath: "",
      isWorkspaceMounted: () => true,
      shell,
      cgroupDir: cgDir,
      procDir: pDir,
      env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {},
    });

    const untraced = await rt.layerfsCommit({ message: "op:untraced", timing: false });
    assert.equal(untraced.status, "unchanged");
    assert.equal(untraced.timing, undefined);

    const traced = await rt.layerfsCommit({ message: "op:traced", timing: true });
    assert.equal(traced.status, "unchanged");
    assert.equal(traced.timing?.cliSteps?.dispatchMs, 1);
    assert.equal(traced.timing?.cliSteps?.byNameMs, 2.4);
    assert.equal(traced.timing?.cliSteps?.storeOpenMs, undefined);
    assert.equal(traced.timing?.cliSteps?.closeSessionsMs, 2);
    assert.ok(typeof traced.timing?.traceReadMs === "number");
    assert.equal(traced.timing?.resources?.daemonPid, 777);
    assert.equal(traced.timing?.resources?.daemonRssKb, 18432);
    assert.equal(traced.timing?.resources?.daemonThreads, 4);
    assert.equal(JSON.stringify(traced).includes("evil.test"), false);
    assert.equal(JSON.stringify(traced).includes(".lfs-trace-"), false);

    // Compatible with mountName-keyed record paths and submounts sharing the ws daemon record
    mkdirSync(path.join(hostDaemonRoot, "ws_sub1"), { recursive: true });
    writeFileSync(path.join(hostDaemonRoot, "ws_sub1", "record.json"), JSON.stringify({ pid: 888 }));
    const subNamed = await rt.layerfsCommit({ message: "op:sub1", timing: true, mountName: "ws_sub1" });
    assert.equal(subNamed.timing?.resources?.daemonPid, 888);
    assert.equal(subNamed.timing?.resources?.daemonRssKb, 20480);
    assert.equal(subNamed.timing?.resources?.daemonThreads, 3);
    const subShared = await rt.layerfsCommit({ message: "op:sub2", timing: true, mountName: "ws_sub2" });
    assert.equal(subShared.timing?.resources?.daemonPid, 777);
    assert.equal(subShared.timing?.resources?.daemonRssKb, 18432);

    const seen = readFileSync(traceSeenFile, "utf8").trim().split("\n");
    assert.equal(seen[0], "NO_TRACE");
    assert.equal(existsSync(seen[1]), false);

    const statsRes = await rt.sandboxStats();
    assert.equal(statsRes.stats?.daemonPid, 777);
    assert.equal(statsRes.stats?.poolVacant, 8);
    assert.equal(statsRes.stats?.overlayBytes, 1024);
    assert.equal(statsRes.resources?.cgroupMemoryLimitBytes, 1024 * 1024 * 1024);
    assert.equal(statsRes.resources?.daemonRssKb, 18432);
    assert.equal(statsRes.resources?.daemonThreads, 4);

    const execRes = await rt.exec({ command: "printf flat-ok", timing: true });
    assert.equal(execRes.code, 0);
    assert.equal(execRes.timing?.resources?.daemonPid, 777);
    assert.equal(execRes.timing?.resources?.daemonRssKb, 18432);
    assert.equal(execRes.timing?.resources?.daemonThreads, 4);

    // Scratch exec also attaches container/cgroup resource telemetry when timing=true
    const scratchRt = createSandboxRuntime({
      scratchRoot: path.join(tBase, "ws"),
      exportOutRoot,
      stateRoot,
      skillOutRoot,
      layerfs: false,
      shell,
      cgroupDir: cgDir,
      procDir: pDir,
      env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {},
    });
    const scratchExec = await scratchRt.exec({ command: "printf ok", timing: true });
    assert.equal(scratchExec.code, 0);
    assert.equal(scratchExec.timing?.resources?.cgroupMemoryBytes, 64 * 1024 * 1024);
    assert.equal(scratchExec.timing?.resources?.daemonPid, undefined);
  } finally {
    rmSync(tBase, { recursive: true, force: true });
  }
});

test("runtime resolves LayerFS home_in layouts (root/home vs flat) and safely skips missing, dead, zombie, or non-daemon PIDs", async () => {
  const tBase = realpathSync(mkdtempSync(path.join(tmpdir(), "sandbox-home-in-")));
  const cgDir = path.join(tBase, "cgroup");
  const pDir = path.join(tBase, "proc");
  const containerRoot = path.join(tBase, "container-lfs");
  const fallbackRoot = path.join(tBase, "fallback-lfs");
  const flatRoot = path.join(tBase, "flat-lfs");
  const symlinkFlatRoot = path.join(tBase, "symlink-flat-lfs");
  const fakeJs = path.join(tBase, "fake-lfs.mjs");
  const fakeBin = path.join(tBase, "fake-lfs");
  try {
    mkdirSync(cgDir, { recursive: true });
    mkdirSync(path.join(pDir, "515"), { recursive: true });
    mkdirSync(path.join(pDir, "666"), { recursive: true });
    mkdirSync(path.join(pDir, "778"), { recursive: true });
    mkdirSync(path.join(tBase, "ws"), { recursive: true });
    writeFileSync(path.join(cgDir, "memory.current"), String(32 * 1024 * 1024));
    writeFileSync(path.join(cgDir, "pids.current"), "4");
    writeFileSync(path.join(pDir, "515", "stat"), "515 (layerfs-daemon) S 1 515 515 0 -1 0 0 0 0 0 20 5 0 0 20 0 9 0 100 0 0");
    writeFileSync(path.join(pDir, "515", "status"), "Name:\tlayerfs-daemon\nVmHWM:\t   31192 kB\nVmRSS:\t   31192 kB\nThreads:\t9\n");
    writeFileSync(path.join(pDir, "666", "stat"), "666 (sleep) S 1 666 666 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 100 0 0");
    writeFileSync(path.join(pDir, "666", "status"), "Name:\tsleep\nVmHWM:\t   1024 kB\nVmRSS:\t   512 kB\nThreads:\t1\n");
    writeFileSync(path.join(pDir, "778", "stat"), "778 (layerfs-daemon) Z 1 778 778 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 100 0 0");
    writeFileSync(path.join(pDir, "778", "status"), "Name:\tlayerfs-daemon\nVmHWM:\t   1024 kB\nVmRSS:\t   512 kB\nThreads:\t1\n");

    // 1. Standard container layout: no root layerfs.json, home/layerfs.json present
    mkdirSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws"), { recursive: true });
    writeFileSync(path.join(containerRoot, "home", "layerfs.json"), JSON.stringify({ layout: 4, id: "1".repeat(32) }));
    assert.equal(resolveLayerfsHome(containerRoot), path.join(containerRoot, "home"));

    // 2. Fallback layout: no layerfs.json at root or home -> still defaults to <root>/home
    mkdirSync(path.join(fallbackRoot, "sandbox", "host", "daemon", "ws"), { recursive: true });
    writeFileSync(path.join(fallbackRoot, "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 515 }));
    mkdirSync(path.join(fallbackRoot, "home", "sandbox", "host", "daemon", "ws"), { recursive: true });
    assert.equal(resolveLayerfsHome(fallbackRoot), path.join(fallbackRoot, "home"));
    // Missing record.json under home/sandbox/host/daemon/ws must not fall back to root-level sandbox/host/daemon without root layerfs.json
    assert.equal(collectDaemonProcStats({ procDir: pDir, layerfsRoot: fallbackRoot }), undefined);
    const missingRecSnap = collectResourceSnapshot({ includeDaemon: true, cgroupDir: cgDir, procDir: pDir, layerfsRoot: fallbackRoot });
    assert.equal(missingRecSnap?.cgroupMemoryBytes, 32 * 1024 * 1024);
    assert.equal(missingRecSnap?.daemonPid, undefined);

    writeFileSync(path.join(fallbackRoot, "home", "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 515 }));
    const fallbackHomeSnap = collectResourceSnapshot({ includeDaemon: true, cgroupDir: cgDir, procDir: pDir, layerfsRoot: fallbackRoot });
    assert.equal(fallbackHomeSnap?.daemonPid, 515);
    assert.equal(fallbackHomeSnap?.daemonRssKb, 31192);
    assert.equal(fallbackHomeSnap?.daemonThreads, 9);

    // 3. Flat layout (including symlinked layerfs.json matching lstat semantics): prefers <root> even if home/layerfs.json exists
    mkdirSync(path.join(flatRoot, "sandbox", "host", "daemon", "ws"), { recursive: true });
    mkdirSync(path.join(flatRoot, "home", "sandbox", "host", "daemon", "ws"), { recursive: true });
    writeFileSync(path.join(flatRoot, "layerfs.json"), JSON.stringify({ layout: 4, id: "2".repeat(32) }));
    writeFileSync(path.join(flatRoot, "home", "layerfs.json"), JSON.stringify({ layout: 4, id: "3".repeat(32) }));
    writeFileSync(path.join(flatRoot, "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 515 }));
    assert.equal(resolveLayerfsHome(flatRoot), flatRoot);
    assert.equal(collectDaemonProcStats({ procDir: pDir, layerfsRoot: flatRoot })?.daemonPid, 515);

    mkdirSync(symlinkFlatRoot, { recursive: true });
    symlinkSync(path.join(symlinkFlatRoot, "missing-target.json"), path.join(symlinkFlatRoot, "layerfs.json"));
    assert.equal(resolveLayerfsHome(symlinkFlatRoot), symlinkFlatRoot);

    // Explicit daemonRoot override is respected regardless of layerfsRoot
    const explicitOverrideSnap = collectResourceSnapshot({
      includeDaemon: true,
      cgroupDir: cgDir,
      procDir: pDir,
      layerfsRoot: flatRoot,
      daemonRoot: path.join(containerRoot, "home", "sandbox", "host", "daemon"),
    });
    assert.equal(explicitOverrideSnap?.daemonPid, undefined);

    mkdirSync(path.join(pDir, "779"), { recursive: true });
    mkdirSync(path.join(pDir, "780"), { recursive: true });
    writeFileSync(path.join(pDir, "779", "stat"), "779 (layerfs-daemon) S 1 779 779 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 100 0 0");
    writeFileSync(path.join(pDir, "779", "status"), "Name:\tbash\nVmHWM:\t   1024 kB\nVmRSS:\t   512 kB\nThreads:\t1\n");
    writeFileSync(path.join(pDir, "780", "stat"), "780 (layerfs-daemon) S 1 780 780 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 100 0 0");

    // 4. Stale/dead PID, zombie PID, and recycled non-layerfs-daemon PID are skipped safely
    writeFileSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 999999 }));
    assert.equal(collectDaemonProcStats({ procDir: pDir, layerfsRoot: containerRoot }), undefined);

    writeFileSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 666 }));
    assert.equal(collectDaemonProcStats({ procDir: pDir, layerfsRoot: containerRoot }), undefined);

    writeFileSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 778 }));
    assert.equal(collectDaemonProcStats({ procDir: pDir, layerfsRoot: containerRoot }), undefined);

    writeFileSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 779 }));
    assert.equal(collectDaemonProcStats({ procDir: pDir, layerfsRoot: containerRoot }), undefined);

    writeFileSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 780 }));
    assert.deepEqual(collectDaemonProcStats({ procDir: pDir, layerfsRoot: containerRoot }), { daemonPid: 780, daemonCpuMs: 150 });

    // Submount with stale PID safely falls through to live ws daemon record
    mkdirSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws_stale"), { recursive: true });
    writeFileSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws_stale", "record.json"), JSON.stringify({ pid: 666 }));
    writeFileSync(path.join(containerRoot, "home", "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 515 }));
    const fallthroughStats = collectDaemonProcStats({ procDir: pDir, layerfsRoot: containerRoot, mountName: "ws_stale" });
    assert.equal(fallthroughStats?.daemonPid, 515);
    assert.equal(fallthroughStats?.daemonRssKb, 31192);
    assert.equal(fallthroughStats?.daemonThreads, 9);

    // 5. createSandboxRuntime on container layout (resolving dynamically across exec, layerfsCommit, and sandboxStats)
    writeFileSync(fakeJs, `
const args = process.argv.slice(2);
if (args[0] === "sandbox" && args[1] === "get") {
  process.stdout.write(JSON.stringify({ stats: { daemon: { pid: 515 }, daemon_capacity: { admission: { pool_vacant: 7, pool_running: 1 } } } }));
  process.exit(0);
}
process.stdout.write(JSON.stringify({ commit: "c_home_1", unchanged: true, outcome: "unchanged" }));
`);
    writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJs)} "$@"\n`);
    chmodSync(fakeBin, 0o755);

    const lateRoot = path.join(tBase, "late-container-lfs");
    const lateRt = createSandboxRuntime({
      scratchRoot: path.join(tBase, "ws"),
      exportOutRoot,
      stateRoot,
      skillOutRoot,
      layerfs: true,
      layerfsRoot: lateRoot,
      layerfsBin: fakeBin,
      workspaceMountRoot: path.join(tBase, "ws"),
      fuseDevicePath: "",
      isWorkspaceMounted: () => true,
      shell,
      cgroupDir: cgDir,
      procDir: pDir,
      env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {},
    });

    // Populate home/layerfs.json and daemon record after runtime creation (simulating cold-start mount)
    mkdirSync(path.join(lateRoot, "home", "sandbox", "host", "daemon", "ws"), { recursive: true });
    writeFileSync(path.join(lateRoot, "home", "layerfs.json"), JSON.stringify({ layout: 4, id: "4".repeat(32) }));
    writeFileSync(path.join(lateRoot, "home", "sandbox", "host", "daemon", "ws", "record.json"), JSON.stringify({ pid: 515 }));

    const execRes = await lateRt.exec({ command: "printf home-ok", timing: true });
    assert.equal(execRes.code, 0);
    assert.equal(execRes.timing?.resources?.daemonPid, 515);
    assert.equal(execRes.timing?.resources?.daemonRssKb, 31192);
    assert.equal(execRes.timing?.resources?.daemonHwmKb, 31192);
    assert.equal(execRes.timing?.resources?.daemonThreads, 9);
    assert.equal(execRes.timing?.resources?.daemonCpuMs, 250);

    const commitRes = await lateRt.layerfsCommit({ message: "op:home", timing: true });
    assert.equal(commitRes.status, "unchanged");
    assert.equal(commitRes.timing?.resources?.daemonPid, 515);
    assert.equal(commitRes.timing?.resources?.daemonRssKb, 31192);
    assert.equal(commitRes.timing?.resources?.daemonThreads, 9);

    const statsRes = await lateRt.sandboxStats();
    assert.equal(statsRes.stats?.poolRunning, 1);
    assert.equal(statsRes.resources?.daemonPid, 515);
    assert.equal(statsRes.resources?.daemonRssKb, 31192);
    assert.equal(statsRes.resources?.daemonThreads, 9);
  } finally {
    rmSync(tBase, { recursive: true, force: true });
  }
});

test("runtime fail-closed unmount, remount safety, strict JSON, mount identity check, and holder repair CLI mapping", async () => {
  const fBase = realpathSync(mkdtempSync(path.join(tmpdir(), "joule-lfs-failclosed-")));
  const wsDir = path.join(fBase, "ws");
  const fakeJs = path.join(fBase, "cli.mjs");
  const fakeBin = path.join(fBase, "cli");
  const statePath = path.join(fBase, "state.json");
  const callsPath = path.join(fBase, "calls.jsonl");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(callsPath, "");
  writeFileSync(statePath, JSON.stringify({}));
  let mountedFlag = true;
  let mountsShouldThrow = false;

  try {
    writeFileSync(fakeJs, `
      import fs from "node:fs";
      const argv = process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(argv) + "\\n");
      const st = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
      const cmd = argv.slice(0, 2).join(" ");
      if (st.invalid === cmd) {
        process.stdout.write(JSON.stringify(st.reply ?? {}));
        process.exit(0);
      }
      if (st.notFound === cmd) {
        process.stderr.write(JSON.stringify({ code: "NotFound", detail: { code: st.detail } }));
        process.exit(125);
      }
      if (cmd === "workspace unmount") {
        if (st.unmountFailed) {
          process.stderr.write(JSON.stringify({ code: "Failed", message: "teardown custody retained at Detach; do not resend", detail: { stage: "Detach", detached: false } }));
          process.exit(1);
        }
        if (st.unmountBusy) {
          process.stderr.write(JSON.stringify({ code: "Busy", detail: { phase: "kernel_teardown" }, message: "device busy" }));
          process.exit(125);
        }
        process.stdout.write(JSON.stringify({ ok: true }));
        process.exit(0);
      }
      if (cmd === "store get") {
        process.stdout.write(JSON.stringify({
          store: "ws",
          url: "cloudflare+https://joule.test/_internal/layerfs/stores/" + "a".repeat(32),
        }));
        process.exit(0);
      }
      if (cmd === "workspace list") {
        if (argv.includes("--project")) {
          process.stderr.write("error: unexpected argument '--project' found");
          process.exit(2);
        }
        const cursorIdx = argv.indexOf("--cursor");
        const cursor = cursorIdx >= 0 ? argv[cursorIdx + 1] : null;
        if (st.listPaginated && !cursor) {
          process.stdout.write(JSON.stringify({
            items: [{ workspace: "host:other", sandbox: "host", project: "ws/other", branch: "work", path: "/tmp/other" }],
            next_cursor: "page-2",
          }));
          process.exit(0);
        }
        process.stdout.write(JSON.stringify({
          items: [{
            workspace: "host:ws",
            sandbox: "host",
            project: st.listProject ?? "ws/workspace",
            branch: st.mountedBranch ?? "work",
            path: ${JSON.stringify(wsDir)},
          }],
          next_cursor: null,
        }));
        process.exit(0);
      }
      if (cmd === "workspace status") {
        if (st.statusFail) {
          process.stderr.write(JSON.stringify({ code: "Unavailable", message: "daemon offline" }));
          process.exit(125);
        }
        if (st.statusBlank) process.exit(0);
        process.stdout.write(JSON.stringify({
          branch: st.mountedBranch ?? "work",
          state: st.wsState ?? "ready",
          activity: "idle",
          partial: Boolean(st.wsPartial),
          changes: [],
          changes_count: 0,
          ...(st.wsPendingMerge ? { pending_merge: st.wsPendingMerge } : {}),
          ...(st.wsDrain ? { drain: st.wsDrain } : {}),
          ...st.statusPatch,
        }));
        process.exit(0);
      }
      if (cmd === "branch get") {
        if (st.branchMissing) {
          process.stderr.write(JSON.stringify({ code: "NotFound", detail: { code: "NoSuchBranch" } }));
          process.exit(125);
        }
        if (st.branchGetBlank) process.exit(0);
        process.stdout.write(JSON.stringify({
          branch: argv[3],
          id: "11" + "aa".repeat(16),
          commit: argv[3] === "work" ? "12" + "aa".repeat(32) : "12" + "cc".repeat(32),
          base_layer: "32" + "01".repeat(32),
          forked_from: st.forkedFrom ?? ("12" + "aa".repeat(32)),
        }));
        process.exit(0);
      }
      if (cmd === "project get") {
        if (st.projectBusy) {
          process.stderr.write(JSON.stringify({ code: "Busy" }));
          process.exit(125);
        }
        if (st.projectMissing) {
          process.stderr.write(JSON.stringify({ code: "NotFound", detail: { code: "NoSuchProject" } }));
          process.exit(125);
        }
        process.stdout.write(JSON.stringify({ project: "workspace", ok: true }));
        process.exit(0);
      }
      if (cmd === "branch fork") {
        if (st.forkExists) {
          process.stderr.write(JSON.stringify({ code: "Exists", detail: { code: "NameTaken" }, message: "already exists" }));
          process.exit(125);
        }
        process.stdout.write(JSON.stringify({ branch: argv[3], commit: "12" + "aa".repeat(32), base: "32" + "01".repeat(32), outcome: "forked" }));
        process.exit(0);
      }
      if (cmd === "commit get") {
        if (st.commitNotInHistory) {
          process.stderr.write(JSON.stringify({ code: "NotFound", detail: { code: "NotInHistory" }, message: "not in branch history" }));
          process.exit(125);
        }
        if (st.commitNoSuchCommit) {
          process.stderr.write(JSON.stringify({ code: "NotFound", detail: { code: "NoSuchCommit" }, message: "no such commit" }));
          process.exit(125);
        }
        process.stdout.write(JSON.stringify({ commit: argv[3] }));
        process.exit(0);
      }
      if (cmd === "commit diff") {
        if (st.diffMissingItems) {
          process.stdout.write(JSON.stringify({ from: "12" + "aa".repeat(32), to: "12" + "cc".repeat(32), next_cursor: null }));
          process.exit(0);
        }
        process.stdout.write(JSON.stringify({
          from: "12" + "aa".repeat(32),
          to: "12" + "cc".repeat(32),
          from_root: "rootA",
          to_root: "rootB",
          items: [{ path: "a.ts", change: "modified", content: true, metadata: false, identity: false, hunks: [{ op: "add", text: "+hello\\n" }], hunks_omitted: false, no_text: null }],
          next_cursor: null,
        }));
        process.exit(0);
      }
      if (cmd === "branch remove") {
        if (st.removeInUse) {
          process.stderr.write(JSON.stringify({
            code: "InUse",
            detail: { code: "MountsActive", phase: "gc_admission", holders: [{ op: "11".repeat(16), kind: "mount", scope_kind: "branch", status: "live", entity: "sa-child" }] },
            message: "mounts active",
          }));
          process.exit(125);
        }
        if (st.removeNotFound) {
          process.stderr.write(JSON.stringify({ code: "NotFound", detail: { code: "NoSuchBranch" } }));
          process.exit(125);
        }
        process.stdout.write(JSON.stringify({ ok: true, outcome: "removed", branch: argv[3], removed_at: "2026-12-01T00:00:00Z" }));
        process.exit(0);
      }
      if (cmd === "store repair-mount-holders") {
        const action = argv[4];
        if (action === "preview") {
          const curIdx = argv.indexOf("--cursor");
          const cursor = curIdx >= 0 ? argv[curIdx + 1] : null;
          if (st.paginatedPreview && !cursor) {
            process.stdout.write(JSON.stringify({
              action: "preview",
              items: [{
                operation: "aa".repeat(16),
                kind: "mount",
                project: "workspace", sandbox: "host", machine: "linux-host", owner_boot: "boot-a", owner_runtime: "pid:1@2",
                workspace: "bb".repeat(32),
                branch: argv[3],
                status: st.holderStatus ?? "live",
                liveness: st.holderLiveness ?? "dead",
                safe: true,
              }],
              next_cursor: "page-2",
            }));
            process.exit(0);
          }
          process.stdout.write(JSON.stringify({
            action: "preview",
            items: [{
              operation: st.paginatedPreview ? "bb".repeat(16) : "aa".repeat(16),
              kind: "mount",
              workspace: "bb".repeat(32),
              branch: argv[3],
              status: st.holderStatus ?? "live",
              liveness: st.holderLiveness ?? "dead",
              safe: true,
            }],
            next_cursor: null,
          }));
          process.exit(0);
        }
        if (st.badRepairReply) {
          process.stdout.write(JSON.stringify({ action, operation: "aa".repeat(16), status: "unexpected" }));
          process.exit(0);
        }
        process.stdout.write(JSON.stringify({ action, operation: "aa".repeat(16), status: action === "settle" ? "uncertain" : "done" }));
        process.exit(0);
      }
      process.stdout.write(JSON.stringify({ ok: true }));
    `);
    writeFileSync(fakeBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJs)} "$@"\n`);
    chmodSync(fakeBin, 0o755);

    const rt = createSandboxRuntime({
      scratchRoot: wsDir,
      exportOutRoot: path.join(fBase, "out"),
      stateRoot: path.join(fBase, "state"),
      skillOutRoot: path.join(fBase, "skill-out"),
      layerfs: true,
      layerfsRoot: path.join(fBase, "lfs"),
      layerfsBin: fakeBin,
      workspaceMountRoot: wsDir,
      fuseDevicePath: "",
      isWorkspaceMounted: () => {
        if (mountsShouldThrow) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return mountedFlag;
      },
      shell,
      env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {},
    });

    const daemonDir = path.join(fBase, "lfs", "home", "sandbox", "host", "daemon", "ws");
    mkdirSync(daemonDir, { recursive: true });
    const log = path.join(daemonDir, "daemon.log");
    const marker = "LAYERFS_FUSERMOUNT_UNMOUNT";
    writeFileSync(statePath, JSON.stringify({ unmountFailed: true }));
    writeFileSync(log, `${marker} stale\n${"x".repeat(8192)}`);
    const retained = await rt.layerfsUnmount();
    assert.equal(retained.unmounted, false);
    assert.equal(retained.errorClass, "cli_internal");
    assert.equal(retained.detail, "teardown custody retained at Detach; do not resend");
    writeFileSync(log, `\n${marker} older\n${marker} /etc/mtab: No such file or directory token=hidden https://private.test ${"y".repeat(1000)}\nother\n`, { flag: "a" });
    const failed = await rt.layerfsUnmount();
    assert.equal(failed.cliCode, "Failed");
    assert.equal(failed.stillMounted, true);
    assert.ok(failed.detail.startsWith(`${retained.detail}; ${marker} /etc/mtab: No such file or directory token=[redacted] [url]`));
    assert.equal(failed.detail.length, 900);
    const subFailed = await rt.layerfsUnmount({ mountName: "ws_1234567890ab", mountPath: wsDir });
    assert.equal(subFailed.cliCode, "Failed");
    assert.equal(subFailed.stillMounted, true);
    assert.ok(subFailed.detail.startsWith(`${retained.detail}; ${marker} /etc/mtab: No such file or directory token=[redacted] [url]`));
    assert.equal(subFailed.detail.length, 900);

    writeFileSync(statePath, JSON.stringify({ unmountBusy: true }));
    const busyRes = await rt.layerfsUnmount({ mountName: "ws", mountPath: wsDir });
    assert.deepEqual(busyRes, {
      unmounted: false,
      stillMounted: true,
      cliCode: "Busy",
      cliPhase: "kernel_teardown",
      exitCode: 125,
      errorClass: "cli_busy",
      detail: "device busy",
    });

    writeFileSync(statePath, JSON.stringify({}));
    mountedFlag = true;
    const stillRes = await rt.layerfsUnmount({ mountName: "ws", mountPath: wsDir });
    assert.equal(stillRes.unmounted, false);
    assert.equal(stillRes.stillMounted, true);
    assert.equal(stillRes.errorClass, "fuse_error");

    await assert.rejects(() => rt.layerfsRemount({ project: "workspace", branch: "work", mountName: "ws", mountPath: wsDir }), err => {
      assert.equal(err.message, "workspace_conflict");
      assert.equal(err.issues?.stillMounted, true);
      return true;
    });

    mountsShouldThrow = true;
    const ioUnmount = await rt.layerfsUnmount({ mountName: "ws", mountPath: wsDir });
    assert.equal(ioUnmount.unmounted, false);
    assert.equal(ioUnmount.stillMounted, true);
    assert.equal(ioUnmount.errorClass, "fs_io");
    mountsShouldThrow = false;

    writeFileSync(statePath, JSON.stringify({ statusFail: true }));
    await assert.rejects(() => rt.layerfsBranchStatus({ project: "workspace", branch: "work", mountName: "ws", mountPath: wsDir }), err => {
      assert.equal(err.message, "persistence_failed");
      assert.equal(err.issues?.cliCode, "Unavailable");
      return true;
    });
    writeFileSync(statePath, JSON.stringify({ statusBlank: true }));
    await assert.rejects(() => rt.layerfsBranchStatus({ project: "workspace", branch: "work", mountName: "ws", mountPath: wsDir }), err => {
      assert.equal(err.message, "persistence_failed");
      assert.equal(err.issues?.errorClass, "invalid_json");
      return true;
    });

    writeFileSync(statePath, JSON.stringify({ wsState: "broken" }));
    const brokenSt = await rt.layerfsBranchStatus({ project: "workspace", branch: "work", mountName: "ws", mountPath: wsDir });
    assert.equal(brokenSt.dirty, true);
    assert.equal(brokenSt.unhealthy, true);
    assert.equal(brokenSt.state, "broken");
    writeFileSync(statePath, JSON.stringify({ wsPartial: true }));
    const partialSt = await rt.layerfsBranchStatus({ project: "workspace", branch: "work", mountName: "ws", mountPath: wsDir });
    assert.equal(partialSt.dirty, true);
    assert.equal(partialSt.partial, true);
    assert.equal(partialSt.unhealthy, true);
    writeFileSync(statePath, JSON.stringify({ wsPendingMerge: { into: "work" } }));
    const pendingMergeSt = await rt.layerfsBranchStatus({ project: "workspace", branch: "work", mountName: "ws", mountPath: wsDir });
    assert.equal(pendingMergeSt.dirty, true);
    assert.equal(pendingMergeSt.pendingMerge, true);
    assert.equal(pendingMergeSt.unhealthy, true);

    writeFileSync(statePath, JSON.stringify({ branchGetBlank: true }));
    await assert.rejects(() => rt.layerfsBranchStatus({ project: "workspace", branch: "work", skipWorkspaceStatus: true }), /persistence_failed/);

    mountedFlag = true;
    const baseMountCfg = {
      storeBaseUrl: "https://joule.test/_internal/layerfs",
      storeKey: "a".repeat(32),
      storeToken: "tok",
      r2Endpoint: "https://r2.test",
      r2Bucket: "b",
      r2Prefix: "p/",
      r2AccessKey: "ak",
      r2SecretKey: "sk",
      project: "workspace",
      branch: "work",
      mountName: "ws",
      mountPath: wsDir,
    };
    writeFileSync(statePath, JSON.stringify({ listPaginated: true }));
    assert.deepEqual(await rt.layerfsMount(baseMountCfg), { mounted: true, path: wsDir });
    writeFileSync(statePath, JSON.stringify({ listProject: "ws/foreign" }));
    await assert.rejects(() => rt.layerfsMount(baseMountCfg), err => {
      assert.equal(err.message, "workspace_conflict");
      assert.equal(err.issues?.conflict?.kind, "identity_mismatch");
      return true;
    });
    writeFileSync(statePath, JSON.stringify({ mountedBranch: "wrong-branch" }));
    await assert.rejects(() => rt.layerfsMount(baseMountCfg), err => {
      assert.equal(err.message, "workspace_conflict");
      assert.equal(err.issues?.conflict?.kind, "branch_mismatch");
      return true;
    });

    writeFileSync(statePath, JSON.stringify({ removeInUse: true }));
    await assert.rejects(() => rt.layerfsBranchRemove({ project: "workspace", branch: "sa-child" }), err => {
      assert.equal(err.message, "workspace_conflict");
      assert.equal(err.issues?.cliCode, "InUse");
      assert.equal(err.issues?.cliDetailCode, "MountsActive");
      assert.equal(err.issues?.cliPhase, "gc_admission");
      assert.equal(err.issues?.holders?.[0]?.operation, "11".repeat(16));
      assert.equal(err.issues?.holders?.[0]?.entity, "sa-child");
      return true;
    });
    writeFileSync(statePath, JSON.stringify({ removeNotFound: true, branchMissing: false }));
    await assert.rejects(() => rt.layerfsBranchRemove({ project: "workspace", branch: "sa-child" }), /persistence_failed/);
    writeFileSync(statePath, JSON.stringify({ removeNotFound: true, projectMissing: true }));
    await assert.rejects(() => rt.layerfsBranchRemove({ project: "workspace", branch: "sa-child" }), /not_found/);

    const childProcesses = channel("child_process");
    const events = [];
    const trackRemoval = ({ process: child }) => child.once("spawn", () => {
      const [bin, command, action] = child.spawnargs;
      if (bin !== fakeBin) return;
      events.push(`${command} ${action}`);
      child.once("close", () => events.push(`${command} closed`));
    });
    childProcesses.subscribe(trackRemoval);
    try {
      const remove = () => rt.layerfsBranchRemove({ branch: "sa-child" });
      writeFileSync(statePath, JSON.stringify({ removeNotFound: true, branchMissing: true }));
      assert.deepEqual(await remove(), { removed: true, branch: "sa-child", alreadyMissing: true });
      const projectOnly = ["branch remove", "branch closed", "project get", "project closed"];
      assert.deepEqual(events, [...projectOnly, "branch get", "branch closed"]);
      for (const [scenario, error] of [[{ projectMissing: true }, /not_found/], [{ projectBusy: true }, /persistence_failed/]]) {
        events.length = 0;
        writeFileSync(statePath, JSON.stringify({ removeNotFound: true, ...scenario }));
        await assert.rejects(remove, error);
        assert.deepEqual(events, projectOnly);
      }
    } finally {
      childProcesses.unsubscribe(trackRemoval);
    }

    writeFileSync(statePath, JSON.stringify({}));
    const verifiedFork = await rt.layerfsBranchFork({ branch: "sa-child", forkFrom: "work", expectedBranchId: "11" + "aa".repeat(16) });
    assert.equal(verifiedFork.forkedFrom, "12" + "aa".repeat(32));
    assert.equal(verifiedFork.outcome, "forked");
    await assert.rejects(() => rt.layerfsBranchFork({ branch: "sa-child", forkFrom: "work", expectedBranchId: "11" + "bb".repeat(16) }), /workspace_conflict/);
    writeFileSync(statePath, JSON.stringify({ forkExists: true, forkedFrom: "12" + "ff".repeat(32) }));
    await assert.rejects(() => rt.layerfsBranchFork({ project: "workspace", branch: "sa-child", forkFrom: "work" }), /workspace_conflict/);
    writeFileSync(statePath, JSON.stringify({ forkExists: true, forkedFrom: "12" + "aa".repeat(32) }));
    const matchedFork = await rt.layerfsBranchFork({ project: "workspace", branch: "sa-child", forkFrom: "work" });
    assert.equal(matchedFork.outcome, "exists");

    await assert.rejects(() => rt.layerfsBranchFork({ branch: "sa-child", forkFrom: "work", expectedBranchId: "11" + "bb".repeat(16) }), /workspace_conflict/);
    writeFileSync(statePath, JSON.stringify({ forkExists: true, notFound: "commit get", detail: "Ambiguous" }));
    await assert.rejects(() => rt.layerfsBranchFork({ branch: "sa-child", forkFrom: "work", baselineCommit: "12aaaaaa" }), /not_found/);
    for (const detail of [undefined, "Removed"]) {
      for (const [notFound, invoke] of [
        ["commit get", () => rt.layerfsCommitInBranch({ commit: "12" + "aa".repeat(32), branch: "work" })],
        ["branch get", () => rt.layerfsBranchInspect({ branch: "sa-child" })],
        ["branch remove", () => rt.layerfsBranchRemove({ branch: "sa-child" })],
      ]) {
        writeFileSync(statePath, JSON.stringify({ notFound, detail }));
        await assert.rejects(invoke, err => err.issues?.cliDetailCode === detail);
      }
    }
    mountedFlag = false;
    writeFileSync(statePath, JSON.stringify({ invalid: "workspace unmount" }));
    assert.equal((await rt.layerfsUnmount({ mountName: "ws", mountPath: wsDir })).unmounted, false);
    writeFileSync(statePath, JSON.stringify({ invalid: "branch remove" }));
    await assert.rejects(() => rt.layerfsBranchRemove({ branch: "sa-child" }), /persistence_failed/);
    writeFileSync(statePath, JSON.stringify({ invalid: "branch merge" }));
    await assert.rejects(() => rt.layerfsBranchMerge({ from: "sa-child" }), /persistence_failed/);
    for (const reply of [{ action: "settle", items: [] }, { action: "preview", items: [null] }]) {
      writeFileSync(statePath, JSON.stringify({ invalid: "store repair-mount-holders", reply }));
      await assert.rejects(() => rt.layerfsRepairMountHolders({ branch: "sa-child" }), /persistence_failed/);
    }
    for (const field of ["content", "metadata", "identity"]) {
      writeFileSync(statePath, JSON.stringify({ invalid: "commit diff", reply: { items: [{ path: "a", change: "modified", [field]: "true" }] } }));
      await assert.rejects(() => rt.layerfsBranchDiff({ ref: "sa-child" }), /persistence_failed/);
    }
    const op = { name: "commit", phase: "write", started_at: "2026-12-01T00:00:00Z" };
    for (const statusPatch of [{ op }, { activity: null }, { state: null }, { changes: {} }, { branch_moved: true }]) {
      writeFileSync(statePath, JSON.stringify({ statusPatch }));
      const status = await rt.layerfsBranchStatus({ branch: "work" });
      assert.equal(status.unhealthy, true);
      if (statusPatch.op) assert.deepEqual(status.op, op);
    }

    writeFileSync(statePath, JSON.stringify({}));
    const diff = await rt.layerfsBranchDiff({ project: "workspace", ref: "sa-child", withPatch: true, compact: true });
    assert.equal(diff.fromRoot, "rootA");
    assert.deepEqual(diff.items[0].hunks, [{ op: "add", text: "+hello\n" }]);
    assert.equal(diff.items[0].no_text, null);
    assert.equal(diff.items[0].hunks_omitted, false);
    writeFileSync(statePath, JSON.stringify({ diffMissingItems: true }));
    await assert.rejects(() => rt.layerfsBranchDiff({ project: "workspace", ref: "sa-child" }), /persistence_failed/);

    writeFileSync(statePath, JSON.stringify({}));
    const inspected = await rt.layerfsBranchInspect({ project: "workspace", branch: "sa-child" });
    assert.equal(inspected.branch, "sa-child");
    assert.equal(inspected.branchId, "11" + "aa".repeat(16));
    assert.equal(inspected.forkedFrom, "12" + "aa".repeat(32));
    assert.equal((await rt.layerfsCommitInBranch({ project: "workspace", commit: "12" + "cc".repeat(32), branch: "work" })).isAncestor, true);
    writeFileSync(statePath, JSON.stringify({ commitNotInHistory: true }));
    const notAncestor = await rt.layerfsCommitInBranch({ project: "workspace", commit: "12" + "cc".repeat(32), branch: "work" });
    assert.equal(notAncestor.isAncestor, false);
    assert.equal(notAncestor.cliDetailCode, "NotInHistory");
    writeFileSync(statePath, JSON.stringify({ commitNoSuchCommit: true }));
    await assert.rejects(() => rt.layerfsCommitInBranch({ project: "workspace", commit: "12" + "cc".repeat(32), branch: "work" }), err => {
      assert.equal(err.message, "not_found");
      assert.equal(err.issues?.cliDetailCode, "NoSuchCommit");
      return true;
    });

    writeFileSync(statePath, JSON.stringify({ paginatedPreview: true }));
    const page1 = await rt.layerfsRepairMountHolders({ project: "workspace", branch: "sa-child", action: "preview", limit: 1 });
    assert.equal(page1.holders[0]?.operation, "aa".repeat(16));
    assert.equal(page1.holders[0]?.scopeKind, null);
    assert.equal(page1.holders[0]?.scopeId, null);
    assert.equal(page1.nextCursor, "page-2");
    const page2 = await rt.layerfsRepairMountHolders({ project: "workspace", branch: "sa-child", action: "preview", cursor: page1.nextCursor ?? undefined });
    assert.equal(page2.holders[0]?.operation, "bb".repeat(16));
    assert.equal(page2.nextCursor, null);
    assert.equal((await rt.layerfsRepairMountHolders({ project: "workspace", branch: "sa-child", action: "settle", operation: "aa".repeat(16), force: true })).applied, true);
    assert.equal((await rt.layerfsRepairMountHolders({ project: "workspace", branch: "sa-child", action: "release", operation: "aa".repeat(16) })).applied, true);
    writeFileSync(statePath, JSON.stringify({ badRepairReply: true }));
    await assert.rejects(() => rt.layerfsRepairMountHolders({ project: "workspace", branch: "sa-child", action: "settle", operation: "aa".repeat(16), force: true }), /persistence_failed/);
    await assert.rejects(() => rt.layerfsRepairMountHolders({ project: "workspace", branch: "sa-child", action: "release", operation: "aa".repeat(16) }), /persistence_failed/);
  } finally {
    rmSync(fBase, { recursive: true, force: true });
  }
});
