import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { workspaceControl } from "../sandbox/workspace.mjs";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
async function fixture(work) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-workspace-")), root = path.join(base, "work");
  await fs.mkdir(root); const workspace = workspaceControl({ root, own: async () => {} });
  try { await work({ root, workspace }); }
  finally { assert.equal(path.dirname(root), base); await fs.rm(base, { recursive: true, force: true }); }
}
test("本地快照与两阶段恢复保留二进制、中文 CRLF 和空目录", () => fixture(async ({ root, workspace }) => {
  const bytes = Buffer.from([137,80,78,71,13,10,26,10,0,255,14]);
  await fs.mkdir(path.join(root, "empty")); await fs.writeFile(path.join(root, "image.png"), bytes); await fs.writeFile(path.join(root, "text.txt"), "中文\r\nline");
  const snapshot = await workspace.scan(); assert.equal(snapshot.files.length, 2); assert.deepEqual(snapshot.directories, ["empty"]);
  assert.equal(snapshot.files.find(file => file.path === "image.png").sha256, digest(bytes));
  const stored = new Map(await Promise.all(snapshot.files.map(async file => [file.path, await fs.readFile(path.join(root, file.path))])));
  const { id } = await workspace.start(snapshot); await fs.writeFile(path.join(root, "later.txt"), "should disappear");
  for (const file of snapshot.files) await workspace.put(id, file.path, stored.get(file.path));
  assert.deepEqual(await workspace.commit(id), { restored: true });
  assert.deepEqual(await fs.readFile(path.join(root, "image.png")), bytes);
  assert.equal(await fs.readFile(path.join(root, "text.txt"), "utf8"), "中文\r\nline");
  assert.deepEqual(await fs.readdir(root), ["empty", "image.png", "text.txt"]);
}));
test("新缓存不计入 R2 配额，旧 manifest 已追踪缓存继续保留", () => fixture(async ({ root, workspace }) => {
  for (const cache of ["node_modules", ".git", ".wrangler"]) {
    await fs.mkdir(path.join(root, cache)); await fs.writeFile(path.join(root, cache, "large.bin"), Buffer.alloc(10 * 1024 * 1024 + 1));
  }
  await fs.mkdir(path.join(root, "project", "node_modules"), { recursive: true });
  await fs.writeFile(path.join(root, "project", "node_modules", "old.txt"), "tracked");
  await fs.writeFile(path.join(root, "project", "node_modules", "new.txt"), "cache");
  assert.equal((await workspace.scan()).files.length, 0);
  const snapshot = await workspace.scan(["project", "project/node_modules", "project/node_modules/old.txt"]);
  assert.deepEqual(snapshot.files.map(file => file.path), ["project/node_modules/old.txt"]);
  assert.equal(await fs.readFile(path.join(root, "project", "node_modules", "new.txt"), "utf8"), "cache");
  await assert.rejects(workspace.scan(["node_modules", "node_modules/large.bin"]), error => error.message === "workspace_quota");
}));
test("快照拒绝链接、单文件和源文件总量超限", () => fixture(async ({ root, workspace }) => {
  await fs.writeFile(path.join(root, "large.bin"), Buffer.alloc(10 * 1024 * 1024 + 1));
  await assert.rejects(workspace.scan(), error => error.message === "workspace_quota" && error.issues.some(issue => issue.code === "file_too_large"));
  await fs.unlink(path.join(root, "large.bin"));
  for (let i = 0; i < 6; i++) await fs.writeFile(path.join(root, `part${i}`), Buffer.alloc(10 * 1024 * 1024));
  await assert.rejects(workspace.scan(), error => error.issues.some(issue => issue.code === "workspace_too_large"));
}));
test("恢复缺少、损坏 blob 或越界时保留原工作集", () => fixture(async ({ root, workspace }) => {
  await fs.writeFile(path.join(root, "keep.txt"), "keep");
  const files = [{ path: "new.bin", bytes: 2, sha256: digest(Buffer.from([1,2])), mime: "application/octet-stream", mode: 420 }];
  const { id } = await workspace.start({ files, directories: [], totalBytes: 2 });
  await assert.rejects(workspace.commit(id), /restore_incomplete/);
  await assert.rejects(workspace.put(id, "new.bin", Buffer.from([9,9])), /blob_corrupt/);
  await assert.rejects(workspace.start({ files: [{ ...files[0], path: "../escape" }], directories: [] }), /path_denied/);
  assert.equal(await fs.readFile(path.join(root, "keep.txt"), "utf8"), "keep");
}));

test("扩展缓存与裸 git 目录默认跳过，stat 缓存避免未变更文件重复读盘", () => fixture(async ({ root }) => {
  const statCachePath = path.join(path.dirname(root), "stat-cache.json");
  const ws = workspaceControl({ root, own: async () => {}, statCachePath });
  for (const cache of ["__pycache__", ".pytest_cache", ".cache", ".venv"]) {
    await fs.mkdir(path.join(root, cache));
    await fs.writeFile(path.join(root, cache, "big.bin"), Buffer.alloc(1024));
  }
  // 非 .git 命名的裸 git 目录（含 HEAD / config / objects）也应自动跳过
  await fs.mkdir(path.join(root, "bare-repo.cnkb", "objects"), { recursive: true });
  await fs.writeFile(path.join(root, "bare-repo.cnkb", "HEAD"), "ref: refs/heads/main\n");
  await fs.writeFile(path.join(root, "bare-repo.cnkb", "config"), "[core]\n\tbare = true\n");
  await fs.writeFile(path.join(root, "app.py"), "print('v1')\n");
  await fs.writeFile(path.join(root, "util.py"), "print('u1')\n");

  const first = await ws.scan();
  assert.deepEqual(first.files.map(f => f.path), ["app.py", "util.py"]);

  const reads = [];
  const origRead = fs.readFile.bind(fs);
  fs.readFile = async (p, ...rest) => {
    if (String(p).startsWith(root)) reads.push(path.relative(root, String(p)));
    return origRead(p, ...rest);
  };
  try {
    const second = await ws.scan();
    assert.deepEqual(reads, []);
    assert.equal(second.files[0].sha256, first.files[0].sha256);

    await fs.writeFile(path.join(root, "app.py"), "print('v2-modified')\n");
    const third = await ws.scan();
    assert.deepEqual(reads, ["app.py"]);
    assert.notEqual(third.files.find(f => f.path === "app.py").sha256, first.files[0].sha256);
    assert.equal(third.files.find(f => f.path === "util.py").sha256, first.files[1].sha256);
  } finally {
    fs.readFile = origRead;
  }

  // 旧 manifest 已追踪的 __pycache__ 仍保留
  const retained = await ws.scan(["__pycache__", "__pycache__/big.bin"]);
  assert.ok(retained.files.some(f => f.path === "__pycache__/big.bin"));
}));

test("patchInPlace 就地差量恢复、复用校验失败回退，且 commit 兼容 EXDEV", () => fixture(async ({ root, workspace }) => {
  const baseKeep = Buffer.from("unchanged-content");
  const baseOld = Buffer.from("remove-me");
  await fs.writeFile(path.join(root, "keep.txt"), baseKeep);
  await fs.writeFile(path.join(root, "stale.txt"), baseOld);

  const deltaBytes = Buffer.from("new-delta-file");
  const targetManifest = {
    files: [
      { path: "keep.txt", bytes: baseKeep.length, sha256: digest(baseKeep), mime: "application/octet-stream", mode: 0o644 },
      { path: "sub/added.txt", bytes: deltaBytes.length, sha256: digest(deltaBytes), mime: "application/octet-stream", mode: 0o644 },
    ],
    directories: ["sub"],
    totalBytes: baseKeep.length + deltaBytes.length,
  };
  const stage = await fs.mkdtemp(path.join(path.dirname(root), "delta-stage-"));
  await fs.mkdir(path.join(stage, "sub"), { recursive: true });
  await fs.writeFile(path.join(stage, "sub/added.txt"), deltaBytes);

  assert.equal(await workspace.patchInPlace(targetManifest, stage, new Set(["keep.txt"])), true);
  assert.equal(await fs.readFile(path.join(root, "keep.txt"), "utf8"), "unchanged-content");
  assert.equal(await fs.readFile(path.join(root, "sub/added.txt"), "utf8"), "new-delta-file");
  assert.deepEqual((await fs.readdir(root)).sort(), ["keep.txt", "sub"]);

  // 复用文件被篡改时返回 false 以触发回退
  await fs.writeFile(path.join(root, "keep.txt"), "corrupted-in-container");
  assert.equal(await workspace.patchInPlace(targetManifest, stage, new Set(["keep.txt"])), false);

  // 父目录为指向工作区外或工作区内其他目录的符号链接时，安全回退而不抛出 ENOENT 或删链
  await fs.writeFile(path.join(root, "keep.txt"), baseKeep);
  const escapeTarget = await fs.mkdtemp(path.join(path.dirname(root), "patch-escape-"));
  try {
    await fs.writeFile(path.join(escapeTarget, "nested.txt"), "inside-escape");
    const escapeHash = digest(Buffer.from("inside-escape"));
    const internalDir = path.join(root, "real-sub");
    await fs.mkdir(internalDir, { recursive: true });
    await fs.writeFile(path.join(internalDir, "nested.txt"), "inside-escape");
    await fs.symlink(escapeTarget, path.join(root, "ext-link"));
    await fs.symlink("real-sub", path.join(root, "int-link"));

    const symlinkManifestExternal = {
      files: [{ path: "ext-link/nested.txt", bytes: 13, sha256: escapeHash, mime: "application/octet-stream", mode: 0o644 }],
      directories: ["ext-link"],
      totalBytes: 13,
    };
    assert.equal(await workspace.patchInPlace(symlinkManifestExternal, stage, new Set(["ext-link/nested.txt"])), false);
    assert.equal((await fs.lstat(path.join(root, "ext-link"))).isSymbolicLink(), true);
    assert.equal(await fs.readFile(path.join(escapeTarget, "nested.txt"), "utf8"), "inside-escape");

    const symlinkManifestInternal = {
      files: [{ path: "int-link/nested.txt", bytes: 13, sha256: escapeHash, mime: "application/octet-stream", mode: 0o644 }],
      directories: ["int-link"],
      totalBytes: 13,
    };
    assert.equal(await workspace.patchInPlace(symlinkManifestInternal, stage, new Set(["int-link/nested.txt"])), false);
    assert.equal((await fs.lstat(path.join(root, "int-link"))).isSymbolicLink(), true);
    await fs.rm(path.join(root, "ext-link"), { force: true });
    await fs.rm(path.join(root, "int-link"), { force: true });
    await fs.rm(internalDir, { recursive: true, force: true });
  } finally {
    await fs.rm(escapeTarget, { recursive: true, force: true });
  }

  // 验证 commit() 在 rename 遇 EXDEV 时能跨设备复制回退
  const origRename = fs.rename.bind(fs);
  let exdevInjected = false;
  fs.rename = async (src, dst) => {
    if (!exdevInjected && String(dst).startsWith(root)) {
      exdevInjected = true;
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    }
    return origRename(src, dst);
  };
  try {
    const onlyDelta = { files: [targetManifest.files[1]], directories: ["sub"], totalBytes: deltaBytes.length };
    const { id } = await workspace.start(onlyDelta);
    await workspace.put(id, "sub/added.txt", deltaBytes);
    await workspace.commit(id);
    assert.equal(exdevInjected, true);
    assert.equal(await fs.readFile(path.join(root, "sub/added.txt"), "utf8"), "new-delta-file");
  } finally {
    fs.rename = origRename;
    await fs.rm(stage, { recursive: true, force: true });
  }
}));
