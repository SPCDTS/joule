// 容器内隔离目录（/opt/skill-state）的轻量快照与单步原子恢复；持久化由 SandboxDO 负责。
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
export const FILE_LIMIT = 10 * 1024 * 1024;
const WORKSPACE_LIMIT = 50 * 1024 * 1024, FILE_COUNT_LIMIT = 20000;
export const CACHE_DIR_NAMES = new Set([
  ".git", "node_modules", ".wrangler", "__pycache__", ".pytest_cache",
  ".mypy_cache", ".ruff_cache", ".cache", ".npm", ".uv-cache", ".venv",
]);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function fail(code, issues) { throw Object.assign(new Error(code), { issues }); }
export function relativePath(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 1024 || raw.includes("\\") || raw.includes("\0") || raw.startsWith("/") || raw.split("/").some(part => !part || part === "." || part === "..")) fail("path_denied");
  return raw;
}
export async function setTreeOwner(dir, own) {
  await own(dir);
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) await setTreeOwner(absolute, own);
    else await own(absolute);
  }
}
export async function isBareGitDir(dirPath) {
  const head = await fs.lstat(path.join(dirPath, "HEAD")).catch(() => null);
  if (!head?.isFile()) return false;
  const config = await fs.lstat(path.join(dirPath, "config")).catch(() => null);
  if (!config?.isFile()) return false;
  const objects = await fs.lstat(path.join(dirPath, "objects")).catch(() => null);
  return Boolean(objects?.isDirectory());
}
async function moveEntry(src, dst) {
  try {
    await fs.rename(src, dst);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    await fs.cp(src, dst, { recursive: true, verbatimSymlinks: true });
    await fs.rm(src, { recursive: true, force: true });
  }
}
function validateManifest(manifest) {
  if (!manifest || !Array.isArray(manifest.files) || !Array.isArray(manifest.directories) || manifest.files.length > FILE_COUNT_LIMIT || manifest.directories.length > FILE_COUNT_LIMIT) fail("invalid_request");
  const paths = new Set();
  let size = 0;
  for (const file of manifest.files) {
    relativePath(file.path);
    if (paths.has(file.path) || !Number.isInteger(file.bytes) || file.bytes < 0 || file.bytes > FILE_LIMIT || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777) fail("invalid_request");
    paths.add(file.path); size += file.bytes;
  }
  for (const dir of manifest.directories) { relativePath(dir); if (paths.has(dir)) fail("invalid_request"); paths.add(dir); }
  if (size > WORKSPACE_LIMIT) fail("workspace_quota", [{ path: ".", code: "workspace_too_large", bytes: size }]);
}

function within(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
async function readStagedFile(stageReal, relative) {
  const parts = relative.split("/");
  let current = stageReal;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]);
    const dirStat = await fs.lstat(current).catch(err => (err.code === "ENOENT" ? fail("not_found") : Promise.reject(err)));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) fail("path_denied");
  }
  const source = path.join(stageReal, relative);
  const handle = await fs.open(source, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch(err => {
    if (err.code === "ELOOP") fail("path_denied");
    if (err.code === "ENOENT") fail("not_found");
    throw err;
  });
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) fail("path_denied");
    if (!within(stageReal, await fs.realpath(source))) fail("path_denied");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
export function workspaceControl({ root, own }) {
  async function scan() {
    const files = [], directories = [], issues = [];
    const cacheName = relative => relative.split("/").some(part => CACHE_DIR_NAMES.has(part));
    let totalBytes = 0;
    async function walk(dir, prefix = "") {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
        const relative = prefix + entry.name, absolute = path.join(dir, entry.name);
        if (cacheName(relative)) continue;
        const stat = await fs.lstat(absolute, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) { issues.push({ path: relative, code: "unsupported_link_or_special" }); continue; }
        if (stat.isDirectory() && await isBareGitDir(absolute)) continue;
        try { relativePath(relative); } catch { issues.push({ path: relative, code: "path_denied" }); continue; }
        if (stat.isDirectory()) { directories.push(relative); await walk(absolute, relative + "/"); continue; }
        const size = Number(stat.size);
        totalBytes += size;
        if (size > FILE_LIMIT) { issues.push({ path: relative, code: "file_too_large", bytes: size }); continue; }
        if (files.length >= FILE_COUNT_LIMIT) { issues.push({ path: relative, code: "too_many_files", bytes: size }); continue; }
        const bytes = await fs.readFile(absolute);
        if (bytes.length !== size) { issues.push({ path: relative, code: "file_changed_during_snapshot" }); continue; }
        files.push({ path: relative, bytes: size, sha256: digest(bytes), mode: Number(stat.mode & 0o777n) });
      }
    }
    await walk(root);
    if (totalBytes > WORKSPACE_LIMIT) issues.push({ path: ".", code: "workspace_too_large", bytes: totalBytes });
    if (directories.length > FILE_COUNT_LIMIT) issues.push({ path: ".", code: "too_many_directories" });
    if (issues.length) fail("workspace_quota", issues);
    return { files, directories, totalBytes };
  }
  async function restoreFromDir(stageDir, manifest) {
    validateManifest(manifest);
    const stageStat = await fs.lstat(stageDir).catch(err => (err.code === "ENOENT" ? fail("not_found") : Promise.reject(err)));
    if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) fail("path_denied");
    const stageReal = await fs.realpath(stageDir);
    const tmpStage = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-restore-"));
    try {
      for (const dir of manifest.directories) await fs.mkdir(path.join(tmpStage, dir), { recursive: true });
      for (const file of manifest.files) {
        const relative = relativePath(file.path);
        const bytes = await readStagedFile(stageReal, relative);
        if (bytes.length !== file.bytes || digest(bytes) !== file.sha256) fail("blob_corrupt");
        const absolute = path.join(tmpStage, relative);
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, bytes, { mode: file.mode });
      }
      for (const entry of await fs.readdir(root)) await fs.rm(path.join(root, entry), { recursive: true, force: true });
      for (const entry of await fs.readdir(tmpStage)) await moveEntry(path.join(tmpStage, entry), path.join(root, entry));
      await setTreeOwner(root, own);
      return { restored: true };
    } finally {
      await fs.rm(tmpStage, { recursive: true, force: true });
    }
  }
  return { scan, restoreFromDir };
}
