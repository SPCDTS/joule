import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { workspaceControl } from "../sandbox/workspace.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(work) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-workspace-")), root = path.join(base, "scratch");
  await fs.mkdir(root);
  const workspace = workspaceControl({ root, own: async () => {} });
  try { await work({ root, workspace }); }
  finally { assert.equal(path.dirname(root), base); await fs.rm(base, { recursive: true, force: true }); }
}

test("本地快照与单步恢复保留二进制、中文 CRLF 和空目录", () => fixture(async ({ root, workspace }) => {
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 14]);
  await fs.mkdir(path.join(root, "empty"));
  await fs.writeFile(path.join(root, "image.png"), bytes);
  await fs.writeFile(path.join(root, "text.txt"), "中文\r\nline");
  const snapshot = await workspace.scan();
  assert.equal(snapshot.files.length, 2);
  assert.deepEqual(snapshot.directories, ["empty"]);
  assert.equal(snapshot.files.find(file => file.path === "image.png").sha256, digest(bytes));
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-stage-"));
  try {
    for (const file of snapshot.files) {
      const target = path.join(stage, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(path.join(root, file.path), target);
    }
    await fs.writeFile(path.join(root, "later.txt"), "should disappear");
    assert.deepEqual(await workspace.restoreFromDir(stage, snapshot), { restored: true });
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  assert.deepEqual(await fs.readFile(path.join(root, "image.png")), bytes);
  assert.equal(await fs.readFile(path.join(root, "text.txt"), "utf8"), "中文\r\nline");
  assert.deepEqual(await fs.readdir(root), ["empty", "image.png", "text.txt"]);
}));

test("缓存与裸 git 目录默认跳过，不计入配额", () => fixture(async ({ root, workspace }) => {
  for (const cache of ["node_modules", ".git", ".wrangler", "__pycache__", ".pytest_cache", ".cache", ".venv"]) {
    await fs.mkdir(path.join(root, cache));
    await fs.writeFile(path.join(root, cache, "large.bin"), Buffer.alloc(1024));
  }
  await fs.mkdir(path.join(root, "bare-repo.cnkb", "objects"), { recursive: true });
  await fs.writeFile(path.join(root, "bare-repo.cnkb", "HEAD"), "ref: refs/heads/main\n");
  await fs.writeFile(path.join(root, "bare-repo.cnkb", "config"), "[core]\n\tbare = true\n");
  await fs.writeFile(path.join(root, "app.py"), "print('v1')\n");

  const snapshot = await workspace.scan();
  assert.deepEqual(snapshot.files.map(file => file.path), ["app.py"]);
}));

test("快照拒绝链接、单文件和总量超限", () => fixture(async ({ root, workspace }) => {
  await fs.writeFile(path.join(root, "large.bin"), Buffer.alloc(10 * 1024 * 1024 + 1));
  await assert.rejects(workspace.scan(), error => error.message === "workspace_quota" && error.issues.some(issue => issue.code === "file_too_large"));
  await fs.unlink(path.join(root, "large.bin"));
  for (let i = 0; i < 6; i++) await fs.writeFile(path.join(root, `part${i}`), Buffer.alloc(10 * 1024 * 1024));
  await assert.rejects(workspace.scan(), error => error.issues.some(issue => issue.code === "workspace_too_large"));
}));

test("恢复缺少、损坏 blob 或越界时保留原工作集", () => fixture(async ({ root, workspace }) => {
  await fs.writeFile(path.join(root, "keep.txt"), "keep");
  const files = [{ path: "new.bin", bytes: 2, sha256: digest(Buffer.from([1, 2])), mode: 420 }];
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-stage-"));
  try {
    await assert.rejects(workspace.restoreFromDir(stage, { files, directories: [], totalBytes: 2 }), /not_found/);
    await fs.writeFile(path.join(stage, "new.bin"), Buffer.from([9, 9]));
    await assert.rejects(workspace.restoreFromDir(stage, { files, directories: [], totalBytes: 2 }), /blob_corrupt/);
    await assert.rejects(workspace.restoreFromDir(stage, { files: [{ ...files[0], path: "../escape" }], directories: [] }), /path_denied/);
    assert.equal(await fs.readFile(path.join(root, "keep.txt"), "utf8"), "keep");
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}));

test("restoreFromDir 兼容 EXDEV 跨设备移动回退", () => fixture(async ({ root, workspace }) => {
  const deltaBytes = Buffer.from("new-delta-file");
  const origRename = fs.rename.bind(fs);
  let exdevInjected = false;
  fs.rename = async (src, dst) => {
    if (!exdevInjected && String(dst).startsWith(root)) {
      exdevInjected = true;
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    }
    return origRename(src, dst);
  };
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-stage-"));
  try {
    await fs.mkdir(path.join(stage, "sub"), { recursive: true });
    await fs.writeFile(path.join(stage, "sub/added.txt"), deltaBytes);
    const manifest = {
      files: [{ path: "sub/added.txt", bytes: deltaBytes.length, sha256: digest(deltaBytes), mode: 0o644 }],
      directories: ["sub"],
      totalBytes: deltaBytes.length,
    };
    await workspace.restoreFromDir(stage, manifest);
    assert.equal(exdevInjected, true);
    assert.equal(await fs.readFile(path.join(root, "sub/added.txt"), "utf8"), "new-delta-file");
  } finally {
    fs.rename = origRename;
    await fs.rm(stage, { recursive: true, force: true });
  }
}));

test("restoreFromDir 拒绝暂存目录、父级或源文件为符号链接且保持原工作集不变", () => fixture(async ({ root, workspace }) => {
  await fs.writeFile(path.join(root, "keep.txt"), "keep");
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-outside-"));
  const secretBytes = Buffer.from("secret-outside-content");
  await fs.writeFile(path.join(outsideDir, "secret.txt"), secretBytes);
  const manifestFor = rel => ({
    files: [{ path: rel, bytes: secretBytes.length, sha256: digest(secretBytes), mode: 0o644 }],
    directories: [],
    totalBytes: secretBytes.length,
  });

  const stageFileLink = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-stage-filelink-"));
  const stageDirLink = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-stage-dirlink-"));
  const stageRootLink = path.join(outsideDir, "stage-symlink");
  try {
    await fs.symlink(path.join(outsideDir, "secret.txt"), path.join(stageFileLink, "leak.txt"));
    await assert.rejects(workspace.restoreFromDir(stageFileLink, manifestFor("leak.txt")), /path_denied/);

    await fs.symlink(outsideDir, path.join(stageDirLink, "escape"));
    await assert.rejects(workspace.restoreFromDir(stageDirLink, manifestFor("escape/secret.txt")), /path_denied/);

    await fs.symlink(stageFileLink, stageRootLink);
    await assert.rejects(workspace.restoreFromDir(stageRootLink, manifestFor("leak.txt")), /path_denied/);

    assert.equal(await fs.readFile(path.join(root, "keep.txt"), "utf8"), "keep");
    assert.deepEqual(await fs.readdir(root), ["keep.txt"]);
  } finally {
    await fs.rm(stageFileLink, { recursive: true, force: true });
    await fs.rm(stageDirLink, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
}));
