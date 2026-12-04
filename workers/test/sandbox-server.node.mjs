import { test, before, after } from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync, existsSync, chmodSync, readdirSync, lstatSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createSandboxRuntime, resolveInside, tailCollector, OUTPUT_CAP } from "../sandbox/runtime.mjs";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "sandbox-native-")));
const scratchRoot = path.join(base, "scratch");
const exportOutRoot = path.join(base, "out");
const stateRoot = path.join(base, "skill-state");
const skillOutRoot = path.join(base, "skill-out");
const outside = path.join(base, "outside");
const shell = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe") : "/bin/bash";
let runtime;

before(() => {
  mkdirSync(scratchRoot);
  mkdirSync(exportOutRoot);
  mkdirSync(stateRoot);
  mkdirSync(skillOutRoot);
  mkdirSync(outside);
  writeFileSync(path.join(outside, "secret.txt"), "outside");
  symlinkSync(outside, path.join(scratchRoot, "escape"), "junction");
  runtime = createSandboxRuntime({
    scratchRoot,
    exportOutRoot,
    stateRoot,
    skillOutRoot,
    shell,
    env: process.platform === "win32" ? { PATH: "/usr/bin:/bin" } : {},
  });
});

after(() => { rmSync(base, { recursive: true, force: true }); });

test("native CLI 返回 stdout、stderr、退出码和 cwd", async () => {
  mkdirSync(path.join(scratchRoot, "sub"));
  const result = await runtime.exec({ command: "echo hi; echo oops >&2; pwd; exit 3", cwd: path.join(scratchRoot, "sub"), timeoutMs: 10000 });
  assert.equal(result.code, 3);
  assert.equal(result.stdout.split("\n")[0], "hi");
  assert.match(result.stdout, /sub\n$/);
  assert.equal(result.stderr, "oops\n");
  assert.deepEqual([result.timedOut, result.truncated], [false, false]);
});

test("native CLI 超时返回 null 退出码", async () => {
  const started = Date.now();
  const result = await runtime.exec({ command: "echo begin; sleep 20", timeoutMs: 300 });
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  assert.equal(result.stdout, "begin\n");
  assert.ok(Date.now() - started < 5000);
});

test("后台进程不拖住 native CLI", async () => {
  const started = Date.now();
  const result = await runtime.exec({ command: "sleep 20 & echo started", timeoutMs: 30000 });
  assert.equal(result.stdout, "started\n");
  assert.equal(result.code, 0);
  assert.ok(Date.now() - started < 5000);
});

test("超时和正常退出都终止 fork 的 JS 后台子进程，封存后不再写文件", { skip: process.platform === "win32" }, async () => {
  const childSource = "setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'late'),700);setInterval(()=>{},1000)";
  const parentSource = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{stdio:'ignore'});setInterval(()=>{},1000)";
  const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
  const marker = path.join(scratchRoot, "late.txt");
  const command = `${quote(process.execPath)} -e ${quote(parentSource)} ${quote(childSource)} ${quote(marker)}`;
  assert.equal((await runtime.exec({ command, timeoutMs: 200 })).timedOut, true);
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(existsSync(marker), false);
  const normal = `${quote(process.execPath)} -e ${quote(childSource)} ${quote(marker)} & echo done`;
  assert.equal((await runtime.exec({ command: normal, timeoutMs: 5000 })).code, 0);
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(existsSync(marker), false);
});

test("native CLI 输出超过 64 KiB 只保留尾部", async () => {
  const result = await runtime.exec({ command: "head -c 70000 /dev/zero | tr '\\0' a; echo END", timeoutMs: 10000 });
  assert.equal(result.truncated, true);
  assert.match(result.stdout, /^\[前 \d+ 字节已省略\]\n/);
  assert.ok(result.stdout.endsWith("aEND\n"));
  assert.ok(Buffer.byteLength(result.stdout.slice(result.stdout.indexOf("\n") + 1)) <= OUTPUT_CAP);
});

test("tailCollector 保留中文字符边界", () => {
  const collector = tailCollector(8);
  for (const part of ["0123", "4567", "89", "中文"]) collector.push(Buffer.from(part));
  assert.deepEqual(collector.result(), { text: "[前 8 字节已省略]\n89中文", truncated: true });
  const cut = tailCollector(4);
  cut.push(Buffer.from("ab中文"));
  assert.equal(cut.result().text, "[前 5 字节已省略]\n文");
});

test("realpath 拒绝工作区外路径、链接逃逸和经悬空链接写入", async () => {
  for (const input of [path.join(scratchRoot, "../outside/secret.txt"), path.join(outside, "secret.txt"), path.join(scratchRoot, "escape/secret.txt"), path.join(scratchRoot, "escape/new.txt")])
    await assert.rejects(resolveInside(scratchRoot, input), /path_denied/);
  await assert.rejects(runtime.exec({ command: "pwd", cwd: path.join(scratchRoot, "escape") }), /path_denied/);
  assert.equal(readFileSync(path.join(outside, "secret.txt"), "utf8"), "outside");
});

test("模型脚本经 native CLI 请求网页、解析相对图片地址并写入 /out", async () => {
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII=", "base64");
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === "/page") { response.setHeader("Content-Type", "text/html"); response.end('<img src="/jersey.png">'); }
    else if (request.url === "/jersey.png") { response.setHeader("Content-Type", "image/png"); response.end(bytes); }
    else { response.statusCode = 404; response.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.equal(typeof address, "object");
    const source = `import { writeFile } from "node:fs/promises";
const page = await fetch("http://127.0.0.1:${address.port}/page");
if (!page.ok) throw Error(String(page.status));
const relative = /<img src="([^"]+)"/.exec(await page.text())[1];
const image = await fetch(new URL(relative, page.url));
if (!image.ok) throw Error(String(image.status));
await writeFile(${JSON.stringify(path.join(exportOutRoot, "jersey.png"))}, new Uint8Array(await image.arrayBuffer()));`;
    writeFileSync(path.join(scratchRoot, "download.mjs"), source, "utf8");
    const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
    const result = await runtime.exec({ command: `${quote(process.execPath.replaceAll("\\", "/"))} download.mjs`, timeoutMs: 10000 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.timedOut, false);
    assert.deepEqual(requests, ["/page", "/jersey.png"]);
    assert.deepEqual(readFileSync(path.join(exportOutRoot, "jersey.png")), bytes);
    assert.equal(result.outFiles[0]?.path, "jersey.png");
    await runtime.clearOut();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("Skill 状态沙箱：独立 /opt/skill-state 与 /opt/skill-out、软链拦截与 ESM npm 依赖", async () => {
  const skillBase = path.join(base, "skill-env");
  const skillScratch = path.join(skillBase, "scratch");
  const skillExportOut = path.join(skillBase, "out");
  const skillStateRoot = path.join(skillBase, "opt-skill-state");
  const skillOutDir = path.join(skillBase, "opt-skill-out");
  const skillCodeRoot = path.join(skillBase, "opt-skill");
  const skillDepsRoot = path.join(skillBase, "opt-skill-deps");
  const cacheRoot = path.join(skillBase, "cache");
  mkdirSync(skillScratch, { recursive: true });
  mkdirSync(skillExportOut, { recursive: true });
  const envPath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const skillRuntime = createSandboxRuntime({
    scratchRoot: skillScratch,
    exportOutRoot: skillExportOut,
    stateRoot: skillStateRoot,
    skillOutRoot: skillOutDir,
    shell,
    env: { PATH: envPath },
    skillCodeRoot,
    skillDepsRoot,
    cacheRoot,
  });

  const script = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const stateFile = path.join(process.env.SKILL_STATE_DIR, 'session.json');",
    "const prev = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { count: 0 };",
    "prev.count += 1;",
    "prev.skillDoc = fs.readFileSync(path.join(process.env.SKILL_DIR, 'SKILL.md'), 'utf8').trim();",
    "fs.writeFileSync(stateFile, JSON.stringify(prev));",
    "fs.writeFileSync(path.join(process.env.SKILL_OUT_DIR, 'result.json'), JSON.stringify({ count: prev.count }));",
    "console.log('COUNT=' + prev.count);",
  ].join("\n");

  const makeWritable = target => {
    if (!existsSync(target)) return;
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      chmodSync(target, 0o755);
      for (const name of readdirSync(target)) makeWritable(path.join(target, name));
    } else {
      chmodSync(target, 0o644);
    }
  };

  try {
    await skillRuntime.materializeSkill({
      revision: "rev-1",
      files: {
        "SKILL.md": "demo-skill-doc",
        "scripts/run.js": script,
      },
    });
    const first = await skillRuntime.execSkillBash({
      command: "node scripts/run.js",
      timeoutMs: 10_000,
    });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout.trim(), "COUNT=1");
    assert.equal(first.outputs.length, 1);
    assert.equal(first.outputs[0].path, "result.json");
    const snap = await skillRuntime.skillStateSnapshot();
    assert.ok(snap.files.some(f => f.path === "session.json"));
    assert.ok(!snap.files.some(f => f.path === "result.json"));

    const bashRes = await skillRuntime.execSkillBash({
      command: "cat \"$SKILL_STATE_DIR/session.json\"",
      timeoutMs: 10_000,
    });
    assert.equal(bashRes.code, 0);
    assert.equal(JSON.parse(bashRes.stdout).skillDoc, "demo-skill-doc");

    await assert.rejects(
      skillRuntime.execSkillBash({
        command: "ln -s \"$SKILL_STATE_DIR/session.json\" \"$SKILL_OUT_DIR/leak.txt\"",
        timeoutMs: 10_000,
      }),
      /path_denied/,
    );
    await skillRuntime.clearSkillOut();

    const fakeBin = path.join(skillBase, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeNpm = path.join(fakeBin, "npm");
    writeFileSync(
      fakeNpm,
      [
        "#!/bin/sh",
        "set -e",
        "mkdir -p node_modules/esm-demo",
        "printf '{\"name\":\"esm-demo\",\"type\":\"module\",\"exports\":\"./index.mjs\"}' > node_modules/esm-demo/package.json",
        "printf 'export const msg = \"esm-ok\";\\n' > node_modules/esm-demo/index.mjs",
        "printf 'ok' > \"$npm_config_cache/cache-hit\"",
      ].join("\n"),
      { mode: 0o755 },
    );
    const depsRuntime = createSandboxRuntime({
      scratchRoot: skillScratch,
      exportOutRoot: skillExportOut,
      stateRoot: skillStateRoot,
      skillOutRoot: skillOutDir,
      shell,
      env: { PATH: `${fakeBin}:${envPath}` },
      skillCodeRoot,
      skillDepsRoot,
      cacheRoot,
    });
    await depsRuntime.materializeSkill({
      revision: "rev-esm-1",
      installNpmDeps: true,
      depsHash: "deps-h1",
      files: {
        "SKILL.md": "esm-skill",
        "package.json": "{\"name\":\"demo\",\"type\":\"module\"}",
        "package-lock.json": "{\"lockfileVersion\":3}",
        "scripts/esm-run.mjs": "import { msg } from 'esm-demo'; console.log(msg);\n",
      },
    });
    const esmRes = await depsRuntime.execSkillBash({
      command: "node scripts/esm-run.mjs",
      timeoutMs: 10_000,
    });
    assert.equal(esmRes.code, 0, esmRes.stderr);
    assert.equal(esmRes.stdout.trim(), "esm-ok");
  } finally {
    makeWritable(skillBase);
    rmSync(skillBase, { recursive: true, force: true });
  }
});

test("默认 /scratch 执行、/out 自动扫描清理与 readSkillDir 确定性摘要", async () => {
  const sandboxBase = realpathSync(mkdtempSync(path.join(tmpdir(), "sandbox-scratch-out-")));
  const dirScratch = path.join(sandboxBase, "scratch");
  const dirOut = path.join(sandboxBase, "out");
  const rt = createSandboxRuntime({ scratchRoot: dirScratch, exportOutRoot: dirOut, shell });
  try {
    const first = await rt.exec({ command: "pwd && echo hello > task.txt && echo deliverable > ../out/report.txt", cwd: dirScratch, timeoutMs: 10_000 });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout.trim(), dirScratch);
    assert.equal(first.scratch.empty, false);
    assert.equal(first.outFiles.length, 1);
    assert.equal(first.outFiles[0].path, "report.txt");
    assert.equal(await rt.resolve(path.join(dirOut, "report.txt"), true), path.join(dirOut, "report.txt"));
    await rt.clearOut();

    const second = await rt.exec({ command: "ls >/dev/null", cwd: dirScratch, timeoutMs: 10_000 });
    assert.equal(second.scratch.signature, first.scratch.signature);
    const third = await rt.exec({ command: "echo modified >> task.txt", cwd: dirScratch, timeoutMs: 10_000 });
    assert.notEqual(third.scratch.signature, first.scratch.signature);

    const draft = path.join(dirScratch, "skills", "demo");
    mkdirSync(path.join(draft, "scripts"), { recursive: true });
    writeFileSync(path.join(draft, "SKILL.md"), "---\nname: demo\ndescription: 演示技能\n---\n步骤\n", "utf8");
    writeFileSync(path.join(draft, "scripts", "run.py"), "print('v1')\n", "utf8");
    const pkg1 = await rt.readSkillDir({ path: draft });
    const pkg2 = await rt.readSkillDir({ path: draft });
    assert.equal(pkg1.packageHash, pkg2.packageHash);
    assert.deepEqual(pkg1.files.map(f => f.path).sort(), ["SKILL.md", "scripts/run.py"]);
    writeFileSync(path.join(draft, "scripts", "run.py"), "print('v2')\n", "utf8");
    const pkg3 = await rt.readSkillDir({ path: draft });
    assert.notEqual(pkg3.packageHash, pkg1.packageHash);
  } finally {
    rmSync(sandboxBase, { recursive: true, force: true });
  }
});

test("scratchFingerprint 统计非缓存大小与文件数，超限返回 overLimit 且 empty=false", async () => {
  const capBase = realpathSync(mkdtempSync(path.join(tmpdir(), "scratch-cap-")));
  const dirScratch = path.join(capBase, "scratch");
  mkdirSync(path.join(dirScratch, "node_modules"), { recursive: true });
  writeFileSync(path.join(dirScratch, "node_modules", "ignored.bin"), Buffer.alloc(1024));
  writeFileSync(path.join(dirScratch, "small.txt"), "hello");
  const rt = createSandboxRuntime({ scratchRoot: dirScratch, scratchMaxBytes: 100, scratchMaxFiles: 3, shell });
  try {
    const ok = await rt.scratchFingerprint();
    assert.equal(ok.overLimit, false);
    assert.equal(ok.empty, false);
    assert.equal(ok.fileCount, 1);
    assert.equal(ok.totalBytes, 5);

    writeFileSync(path.join(dirScratch, "f2.txt"), "a");
    writeFileSync(path.join(dirScratch, "f3.txt"), "b");
    writeFileSync(path.join(dirScratch, "f4.txt"), "c");
    const byCount = await rt.scratchFingerprint();
    assert.equal(byCount.overLimit, true);
    assert.equal(byCount.empty, false);

    rmSync(path.join(dirScratch, "f2.txt"));
    rmSync(path.join(dirScratch, "f3.txt"));
    rmSync(path.join(dirScratch, "f4.txt"));
    writeFileSync(path.join(dirScratch, "small.txt"), Buffer.alloc(120));
    const byBytes = await rt.scratchFingerprint();
    assert.equal(byBytes.overLimit, true);
    assert.equal(byBytes.empty, false);
  } finally {
    rmSync(capBase, { recursive: true, force: true });
  }
});
