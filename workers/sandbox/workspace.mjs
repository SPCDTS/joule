// /work 的二进制快照与两阶段/就地恢复；持久化与权限仍由 SandboxDO 负责。
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
export const FILE_LIMIT = 10 * 1024 * 1024, WORKSPACE_LIMIT = 50 * 1024 * 1024, FILE_COUNT_LIMIT = 20000;
export const CACHE_DIR_NAMES = new Set([
  ".git", "node_modules", ".wrangler", "__pycache__", ".pytest_cache",
  ".mypy_cache", ".ruff_cache", ".cache", ".npm", ".uv-cache", ".venv",
]);
export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function fail(code, issues) { throw Object.assign(new Error(code), { workspaceFailure: true, status: 400, issues }); }
export function relativePath(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 1024 || raw.includes("\\") || raw.includes("\0") || raw.startsWith("/") || raw.split("/").some(part => !part || part === "." || part === "..")) fail("path_denied");
  return raw;
}
export function detectImage(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (/^GIF8[79]a/.test(bytes.subarray(0,6).toString("latin1"))) return "image/gif";
  if (bytes.subarray(0,4).toString("latin1") === "RIFF" && bytes.subarray(8,12).toString("latin1") === "WEBP") return "image/webp";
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
function within(base, target) {
  const relative = path.relative(base, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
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
function statStamp(stat) {
  return { size: Number(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), ino: String(stat.ino), mode: Number(stat.mode & 0o777n) };
}
function sameStat(cached, stamp) {
  return Boolean(cached && typeof cached === "object"
    && cached.size === stamp.size && cached.mtimeNs === stamp.mtimeNs
    && cached.ctimeNs === stamp.ctimeNs && cached.ino === stamp.ino
    && cached.mode === stamp.mode && typeof cached.sha256 === "string"
    && /^[a-f0-9]{64}$/.test(cached.sha256) && typeof cached.mime === "string");
}

export function workspaceControl({ root, own, statCachePath = null }) {
  let restore;
  async function loadStatCache() {
    if (!statCachePath) return {};
    try {
      const parsed = JSON.parse(await fs.readFile(statCachePath, "utf8"));
      return parsed && typeof parsed.entries === "object" && parsed.entries ? parsed.entries : {};
    } catch { return {}; }
  }
  async function saveStatCache(entries) {
    if (!statCachePath) return;
    const tmp = `${statCachePath}.${randomUUID()}`;
    try {
      await fs.mkdir(path.dirname(statCachePath), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({ entries }), { mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await moveEntry(tmp, statCachePath);
    } catch {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }
  async function refreshStatCacheFromFiles(files) {
    if (!statCachePath) return;
    const next = {};
    for (const file of files) {
      const stat = await fs.lstat(path.join(root, file.path), { bigint: true }).catch(() => null);
      if (stat?.isFile()) next[file.path] = { ...statStamp(stat), sha256: file.sha256, mime: file.mime };
    }
    await saveStatCache(next);
  }
  async function scan(retainedPaths = []) {
    const files = [], directories = [], issues = [];
    const retained = new Set(retainedPaths), traversed = new Set();
    for (const retainedPath of retainedPaths) {
      const parts = retainedPath.split("/");
      for (let end = 1; end < parts.length; end++) traversed.add(parts.slice(0, end).join("/"));
    }
    const cacheName = relative => relative.split("/").some(part => CACHE_DIR_NAMES.has(part));
    const statCache = await loadStatCache(), nextCache = {};
    let totalBytes = 0;
    async function walk(dir, prefix = "") {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
        const relative = prefix + entry.name, absolute = path.join(dir, entry.name);
        const untracked = !retained.has(relative) && !traversed.has(relative);
        // 新缓存与裸 git 目录不进 R2；旧 manifest 已追踪的条目继续保存，避免升级后静默丢失。
        if (cacheName(relative) && untracked) continue;
        const stat = await fs.lstat(absolute, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) { issues.push({ path: relative, code: "unsupported_link_or_special" }); continue; }
        if (stat.isDirectory() && untracked && await isBareGitDir(absolute)) continue;
        try { relativePath(relative); } catch { issues.push({ path: relative, code: "path_denied" }); continue; }
        if (stat.isDirectory()) { directories.push(relative); await walk(absolute, relative + "/"); continue; }
        const size = Number(stat.size);
        totalBytes += size;
        if (size > FILE_LIMIT) { issues.push({ path: relative, code: "file_too_large", bytes: size }); continue; }
        if (files.length >= FILE_COUNT_LIMIT) { issues.push({ path: relative, code: "too_many_files", bytes: size }); continue; }
        const stamp = statStamp(stat), cached = statCache[relative];
        let hash, mime;
        if (sameStat(cached, stamp)) {
          hash = cached.sha256;
          mime = cached.mime;
        } else {
          const bytes = await fs.readFile(absolute);
          if (bytes.length !== size) { issues.push({ path: relative, code: "file_changed_during_snapshot" }); continue; }
          hash = digest(bytes);
          mime = detectImage(bytes) ?? "application/octet-stream";
        }
        nextCache[relative] = { ...stamp, sha256: hash, mime };
        files.push({ path: relative, bytes: size, sha256: hash, mime, mode: stamp.mode });
      }
    }
    await walk(root);
    if (totalBytes > WORKSPACE_LIMIT) issues.push({ path: ".", code: "workspace_too_large", bytes: totalBytes });
    if (directories.length > FILE_COUNT_LIMIT) issues.push({ path: ".", code: "too_many_directories" });
    if (issues.length) fail("workspace_quota", issues);
    await saveStatCache(nextCache);
    return { files, directories, totalBytes };
  }
  async function start(manifest) {
    validateManifest(manifest);
    if (restore) await fs.rm(restore.stage, { recursive: true, force: true });
    const stage = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-restore-"));
    restore = { id: randomUUID(), stage, manifest, received: new Set() };
    for (const dir of manifest.directories) await fs.mkdir(path.join(stage, dir), { recursive: true });
    return { id: restore.id };
  }
  function current(id) { if (!restore || restore.id !== id) fail("invalid_request"); return restore; }
  async function put(id, raw, bytes) {
    const state = current(id), relative = relativePath(raw), file = state.manifest.files.find(file => file.path === relative);
    if (!file || bytes.length !== file.bytes || digest(bytes) !== file.sha256) fail("blob_corrupt");
    const absolute = path.join(state.stage, relative);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, bytes, { mode: file.mode });
    state.received.add(relative);
    return { bytes: bytes.length };
  }
  async function commit(id) {
    const state = current(id);
    if (state.received.size !== state.manifest.files.length) fail("restore_incomplete");
    // 先完成所有校验与写入，再替换临时物化视图。中断后由 DO 从同一已提交 manifest 重试恢复。
    for (const entry of await fs.readdir(root)) await fs.rm(path.join(root, entry), { recursive: true, force: true });
    for (const entry of await fs.readdir(state.stage)) await moveEntry(path.join(state.stage, entry), path.join(root, entry));
    await setTreeOwner(root, own);
    await fs.rm(state.stage, { recursive: true, force: true });
    restore = undefined;
    await refreshStatCacheFromFiles(state.manifest.files);
    return { restored: true };
  }
  /** 仅覆盖差量文件并清理多余项；任一复用文件校验证伪则退回全量恢复。 */
  async function patchInPlace(manifest, stage, reuseSet) {
    validateManifest(manifest);
    const rootReal = await fs.realpath(root).catch(() => null);
    if (!rootReal) return false;
    const fileMap = new Map(manifest.files.map(file => [file.path, file]));
    for (const rel of reuseSet) {
      const file = fileMap.get(rel);
      if (!file) return false;
      const parts = rel.split("/");
      let cur = root;
      for (let i = 0; i < parts.length; i++) {
        cur = path.join(cur, parts[i]);
        const st = await fs.lstat(cur).catch(() => null);
        if (!st || st.isSymbolicLink()) return false;
        if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) return false;
      }
      const real = await fs.realpath(cur).catch(() => null);
      if (!real || real !== path.join(rootReal, rel) || !within(rootReal, real)) return false;
      const bytes = await fs.readFile(real).catch(() => null);
      if (!bytes || bytes.length !== file.bytes || digest(bytes) !== file.sha256) return false;
    }
    const deltaFiles = manifest.files.filter(file => !reuseSet.has(file.path));
    for (const file of deltaFiles) {
      const src = path.join(stage, file.path);
      const stat = await fs.lstat(src).catch(() => null);
      if (!stat) fail("restore_incomplete");
      if (!stat.isFile()) fail("blob_corrupt");
      const bytes = await fs.readFile(src);
      if (bytes.length !== file.bytes || digest(bytes) !== file.sha256) fail("blob_corrupt");
    }
    const targetDirs = new Set(manifest.directories);
    for (const item of [...fileMap.keys(), ...manifest.directories]) {
      const parts = item.split("/");
      for (let end = 1; end < parts.length; end++) targetDirs.add(parts.slice(0, end).join("/"));
    }
    async function prune(dir, prefix = "") {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const rel = prefix + entry.name, abs = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) { await fs.rm(abs, { force: true }); continue; }
        if (entry.isDirectory()) {
          if (!targetDirs.has(rel)) await fs.rm(abs, { recursive: true, force: true });
          else await prune(abs, rel + "/");
        } else if (!fileMap.has(rel)) {
          await fs.rm(abs, { force: true });
        }
      }
    }
    await prune(root);
    for (const dir of targetDirs) {
      const dst = path.join(root, dir);
      const stat = await fs.lstat(dst).catch(() => null);
      if (stat && !stat.isDirectory()) await fs.rm(dst, { recursive: true, force: true });
      await fs.mkdir(dst, { recursive: true });
    }
    for (const file of manifest.files) {
      const dst = path.join(root, file.path);
      if (reuseSet.has(file.path)) {
        await fs.chmod(dst, file.mode);
      } else {
        await fs.mkdir(path.dirname(dst), { recursive: true });
        await moveEntry(path.join(stage, file.path), dst);
        await fs.chmod(dst, file.mode);
      }
    }
    await setTreeOwner(root, own);
    await refreshStatCacheFromFiles(manifest.files);
    return true;
  }
  return { scan, start, put, commit, patchInPlace };
}
