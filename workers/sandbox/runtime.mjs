// 原生 Container.exec 调用的固定本地助手；不监听端口，也不接收宿主命令。
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { CACHE_DIR_NAMES, FILE_LIMIT, isBareGitDir, relativePath, setTreeOwner, workspaceControl } from "./workspace.mjs";

export const OUTPUT_CAP = 64 * 1024;
export const SCRATCH_MAX_BYTES = 32 * 1024 * 1024;
export const SCRATCH_MAX_FILES = 5000;
const MAX_TIMEOUT_MS = 120000;
const SKILL_OUT_MAX_FILES = 5;
const SKILL_OUT_MAX_BYTES = 8 * 1024 * 1024;
const SANDBOX_OUT_MAX_FILES = 10;
const SANDBOX_OUT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const SKILL_PKG_MAX_FILES = 128;
const SKILL_PKG_MAX_MARKDOWN_BYTES = 256 * 1024;
const SKILL_PKG_MAX_FILE_BYTES = 256 * 1024;
const SKILL_PKG_MAX_FILES_BYTES = 512 * 1024;
export const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
};
function fail(code) { throw new Error(code); }
async function realpathLoose(file, depth = 0) {
  if (depth > 40) fail("path_denied");
  try { return await fs.realpath(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const stat = await fs.lstat(file).catch(error => { if (error.code === "ENOENT") return; throw error; });
  if (stat?.isSymbolicLink()) return realpathLoose(path.resolve(path.dirname(file), await fs.readlink(file)), depth + 1);
  const parent = path.dirname(file);
  if (parent === file) fail("path_denied");
  return path.join(await realpathLoose(parent, depth + 1), path.basename(file));
}
export async function resolveInside(root, raw) {
  return resolveInsideAny([root], raw, root);
}
export async function resolveInsideAny(roots, raw, defaultRoot = roots[0]) {
  if (typeof raw !== "string" || !raw || raw.includes("\0")) fail("invalid_request");
  const absolute = path.resolve(defaultRoot, raw);
  const matched = roots.find(r => within(r, absolute));
  if (!matched) fail("path_denied");
  const real = await realpathLoose(absolute);
  if (!within(await fs.realpath(matched), real)) fail("path_denied");
  return real;
}
export function tailCollector(cap = OUTPUT_CAP) {
  const chunks = [];
  let kept = 0, dropped = 0;
  return {
    push(chunk) {
      chunks.push(chunk); kept += chunk.length;
      while (chunks.length > 1 && kept - chunks[0].length >= cap) { const first = chunks.shift(); kept -= first.length; dropped += first.length; }
    },
    result() {
      let bytes = Buffer.concat(chunks), skipped = dropped;
      if (bytes.length > cap) { skipped += bytes.length - cap; bytes = bytes.subarray(bytes.length - cap); }
      let start = 0;
      if (skipped) while (start < bytes.length && start < 3 && (bytes[start] & 0xc0) === 0x80) start++;
      return { text: skipped ? `[前 ${skipped + start} 字节已省略]\n${bytes.subarray(start).toString("utf8")}` : bytes.toString("utf8"), truncated: skipped > 0 };
    },
  };
}
async function setTreeReadOnly(dir) {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  async function walk(target) {
    const entries = await fs.readdir(target, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(target, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(full);
        await fs.chmod(full, 0o555);
      } else if (entry.isFile()) {
        const stat = await fs.stat(full);
        await fs.chmod(full, (stat.mode & 0o111) ? 0o555 : 0o444);
      }
      if (isRoot) await fs.chown(full, 0, 0);
    }
  }
  await walk(dir);
  await fs.chmod(dir, 0o555);
  if (isRoot) await fs.chown(dir, 0, 0);
}
async function removeTree(dir) {
  const exists = await fs.lstat(dir).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!exists) return;
  async function makeWritable(target) {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      await fs.chmod(target, 0o755);
      for (const entry of await fs.readdir(target)) await makeWritable(path.join(target, entry));
    } else {
      await fs.chmod(target, 0o644);
    }
  }
  await makeWritable(dir);
  await fs.rm(dir, { recursive: true, force: true });
}
async function replaceTree(stage, destination) {
  await removeTree(destination);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fs.rename(stage, destination);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    await fs.cp(stage, destination, { recursive: true, verbatimSymlinks: true });
    await removeTree(stage);
  }
  await setTreeReadOnly(destination);
}
export function createSandboxRuntime({
  scratchRoot = "/scratch",
  exportOutRoot = "/out",
  stateRoot = "/opt/skill-state",
  skillOutRoot = "/opt/skill-out",
  scratchMaxBytes = SCRATCH_MAX_BYTES,
  scratchMaxFiles = SCRATCH_MAX_FILES,
  shell = "/bin/bash",
  user,
  env = {},
  skillCodeRoot = "/opt/skill",
  skillDepsRoot = "/opt/skill-deps",
  cacheRoot = "/tmp/skill-cache",
} = {}) {
  const resolvedScratchRoot = scratchRoot;
  const resolvedExportOutRoot = exportOutRoot;
  const resolvedStateRoot = stateRoot;
  const resolvedSkillOutRoot = skillOutRoot;
  const commandEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", TERM: "dumb", HOME: "/home/sandbox", USER: "sandbox", UV_CACHE_DIR: "/tmp/uv-cache", ...env };
  const own = async file => { if (user) await fs.chown(file, user.uid, user.gid); };
  const stateWorkspace = workspaceControl({ root: resolvedStateRoot, own });
  const sandboxRoots = [resolvedScratchRoot, resolvedExportOutRoot];

  function runProcess({ command, args, cwd, processEnv, timeoutMs, stdinText, shellMode = false }) {
    return new Promise((resolve, reject) => {
      const stdio = stdinText === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"];
      const child = shellMode
        ? spawn(shell, ["-c", command], { cwd, env: processEnv, detached: process.platform !== "win32", stdio, ...(user ? { uid: user.uid, gid: user.gid } : {}) })
        : spawn(command, args, { cwd, env: processEnv, shell: false, detached: process.platform !== "win32", stdio, ...(user ? { uid: user.uid, gid: user.gid } : {}) });
      const stdout = tailCollector(), stderr = tailCollector();
      let timedOut = false, settled = false;
      // Linux 上整个进程组一起终止，后台进程不能在快照后继续修改工作区。
      const kill = () => {
        try { if (process.platform === "win32") child.kill("SIGKILL"); else process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      };
      const timer = setTimeout(() => { timedOut = true; try { kill(); } catch (error) { reject(error); } }, timeoutMs);
      const finish = code => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        try { kill(); } catch (error) { reject(error); return; }
        const out = stdout.result(), err = stderr.result();
        resolve({ stdout: out.text, stderr: err.text, code: timedOut ? null : code, timedOut, truncated: out.truncated || err.truncated });
      };
      if (child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(stdinText);
      }
      child.stdout.on("data", chunk => stdout.push(chunk)); child.stderr.on("data", chunk => stderr.push(chunk));
      child.once("error", error => { stderr.push(Buffer.from(error.message)); finish(127); });
      child.once("close", finish);
      child.once("exit", () => {
        try { kill(); } catch (error) { reject(error); }
        setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(child.exitCode); }, 1000).unref();
      });
    });
  }

  async function ensureSandboxDirs() {
    for (const dir of sandboxRoots) {
      await fs.mkdir(dir, { recursive: true });
      await own(dir);
    }
  }

  async function exec({ command, cwd, timeoutMs = 60000 }) {
    if (typeof command !== "string" || !command.trim() || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) fail("invalid_request");
    await ensureSandboxDirs();
    const directory = await resolveInsideAny(sandboxRoots, cwd ?? resolvedScratchRoot, resolvedScratchRoot);
    if (!(await fs.stat(directory)).isDirectory()) fail("not_a_directory");
    const res = await runProcess({ command, cwd: directory, processEnv: commandEnv, timeoutMs, shellMode: true });
    if (res.timedOut || res.code === null) return res;
    let outFiles, outError;
    try {
      const scanned = await scanOut();
      if (scanned.length) outFiles = scanned;
    } catch (error) {
      outError = error?.message || "output_limit";
    }
    const scratch = await scratchFingerprint();
    return { ...res, ...(outFiles ? { outFiles } : {}), ...(outError ? { outError } : {}), scratch };
  }

  async function prepareSkillDirs() {
    for (const dir of [resolvedStateRoot, path.join(resolvedStateRoot, "home"), path.join(resolvedStateRoot, ".config"), path.join(resolvedStateRoot, ".local"), path.join(resolvedStateRoot, ".local", "share")]) {
      await fs.mkdir(dir, { recursive: true });
      await own(dir);
    }
    await fs.rm(resolvedSkillOutRoot, { recursive: true, force: true });
    await fs.mkdir(resolvedSkillOutRoot, { recursive: true });
    await own(resolvedSkillOutRoot);
    await fs.rm(cacheRoot, { recursive: true, force: true });
    await fs.mkdir(cacheRoot, { recursive: true });
    await own(cacheRoot);
    const depsModules = path.join(skillDepsRoot, "node_modules");
    const hasDeps = await fs.stat(depsModules).then(s => s.isDirectory()).catch(() => false);
    return {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      TERM: "dumb",
      USER: "sandbox",
      HOME: path.join(resolvedStateRoot, "home"),
      XDG_CONFIG_HOME: path.join(resolvedStateRoot, ".config"),
      XDG_DATA_HOME: path.join(resolvedStateRoot, ".local", "share"),
      XDG_CACHE_HOME: cacheRoot,
      SKILL_STATE_DIR: resolvedStateRoot,
      SKILL_OUT_DIR: resolvedSkillOutRoot,
      SKILL_DIR: skillCodeRoot,
      PYTHONNOUSERSITE: "1",
      ...(hasDeps ? { NODE_PATH: depsModules } : {}),
      ...env,
    };
  }

  async function scanOutDir(dir, maxFiles, maxFileBytes, maxTotalBytes) {
    const exists = await fs.stat(dir).then(s => s.isDirectory(), () => false);
    if (!exists) return [];
    const outputs = [];
    let totalBytes = 0;
    async function walk(current, prefix = "") {
      const entries = await fs.readdir(current, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const relative = prefix + entry.name;
        const full = path.join(current, entry.name);
        const stat = await fs.lstat(full);
        if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) fail("path_denied");
        relativePath(relative);
        if (stat.isDirectory()) { await walk(full, relative + "/"); continue; }
        if (outputs.length >= maxFiles) fail("output_limit");
        totalBytes += stat.size;
        if (stat.size > maxFileBytes || totalBytes > maxTotalBytes) fail("output_limit");
        const bytes = await fs.readFile(full);
        outputs.push({ path: relative, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    }
    await walk(dir);
    return outputs;
  }

  const scanSkillOut = () => scanOutDir(resolvedSkillOutRoot, SKILL_OUT_MAX_FILES, SKILL_OUT_MAX_BYTES, SKILL_OUT_MAX_BYTES);
  const scanOut = () => scanOutDir(resolvedExportOutRoot, SANDBOX_OUT_MAX_FILES, FILE_LIMIT, SANDBOX_OUT_MAX_TOTAL_BYTES);

  async function scratchFingerprint() {
    await fs.mkdir(resolvedScratchRoot, { recursive: true });
    await own(resolvedScratchRoot);
    const entries = [];
    let totalBytes = 0;
    let fileCount = 0;
    let overLimit = false;
    async function walk(dir, prefix = "") {
      if (overLimit) return;
      const items = await fs.readdir(dir, { withFileTypes: true });
      for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
        if (overLimit) return;
        const rel = prefix + item.name, full = path.join(dir, item.name);
        if (CACHE_DIR_NAMES.has(item.name)) continue;
        const stat = await fs.lstat(full, { bigint: true });
        if (stat.isSymbolicLink()) {
          fileCount += 1;
          if (fileCount > scratchMaxFiles || entries.length >= scratchMaxFiles) { overLimit = true; return; }
          entries.push(`L:${rel}:${await fs.readlink(full).catch(() => "")}`);
          continue;
        }
        if (stat.isDirectory()) {
          if (await isBareGitDir(full)) continue;
          if (entries.length >= scratchMaxFiles) { overLimit = true; return; }
          entries.push(`D:${rel}`);
          await walk(full, rel + "/");
          if (overLimit) return;
          continue;
        }
        if (stat.isFile()) {
          const size = Number(stat.size);
          fileCount += 1;
          totalBytes += size;
          if (totalBytes > scratchMaxBytes || fileCount > scratchMaxFiles || entries.length >= scratchMaxFiles) {
            overLimit = true;
            return;
          }
          entries.push(`F:${rel}:${stat.size}:${stat.mtimeNs}:${stat.mode & 0o777n}`);
        }
      }
    }
    await walk(resolvedScratchRoot);
    return {
      empty: entries.length === 0 && !overLimit,
      signature: createHash("sha256").update(entries.join("\n")).digest("hex"),
      totalBytes,
      fileCount,
      overLimit,
    };
  }

  async function materializeSkill({ files, revision, installNpmDeps = false, depsHash = "" }) {
    if (!files || typeof files !== "object" || typeof revision !== "string" || !revision) fail("invalid_request");
    if (installNpmDeps) {
      const currentDeps = await fs.readFile(path.join(skillDepsRoot, ".cs-deps-revision"), "utf8").catch(() => "");
      if (currentDeps !== depsHash) {
        if (typeof files["package.json"] !== "string" || typeof files["package-lock.json"] !== "string") fail("invalid_request");
        const depsParent = path.dirname(skillDepsRoot);
        await fs.mkdir(depsParent, { recursive: true });
        const stage = await fs.mkdtemp(path.join(depsParent, ".cs-deps-stage-"));
        const npmCache = await fs.mkdtemp(path.join(os.tmpdir(), "cs-npm-cache-"));
        try {
          await fs.writeFile(path.join(stage, "package.json"), files["package.json"]);
          await fs.writeFile(path.join(stage, "package-lock.json"), files["package-lock.json"]);
          await fs.chmod(stage, 0o755);
          await setTreeOwner(stage, own);
          await fs.chmod(npmCache, 0o755);
          await setTreeOwner(npmCache, own);
          const npmEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: npmCache, npm_config_cache: npmCache, ...env };
          const installed = await runProcess({
            command: "npm",
            args: ["ci", "--no-audit", "--no-fund", "--ignore-scripts", "--omit=dev", "--maxsockets=4"],
            cwd: stage,
            processEnv: npmEnv,
            timeoutMs: 90_000,
          });
          if (installed.timedOut || installed.code !== 0) fail("skill_deps_install_failed");
          await fs.writeFile(path.join(stage, ".cs-deps-revision"), depsHash, { mode: 0o444 });
          await replaceTree(stage, skillDepsRoot);
        } catch (error) {
          await removeTree(stage).catch(() => {});
          throw error;
        } finally {
          await removeTree(npmCache).catch(() => {});
        }
      }
    }
    const currentRev = await fs.readFile(path.join(skillCodeRoot, ".cs-skill-revision"), "utf8").catch(() => "");
    const hasLinkedModules = !installNpmDeps
      || Object.keys(files).some(key => key === "node_modules" || key.startsWith("node_modules/"))
      || await fs.lstat(path.join(skillCodeRoot, "node_modules")).then(() => true, () => false);
    if (currentRev !== revision || !hasLinkedModules) {
      const codeParent = path.dirname(skillCodeRoot);
      await fs.mkdir(codeParent, { recursive: true });
      const stage = await fs.mkdtemp(path.join(codeParent, ".cs-skill-stage-"));
      try {
        for (const [rawPath, text] of Object.entries(files)) {
          const rel = relativePath(rawPath);
          if (typeof text !== "string") fail("invalid_request");
          const target = path.join(stage, rel);
          await fs.mkdir(path.dirname(target), { recursive: true });
          const executable = rel.endsWith(".sh") || text.startsWith("#!");
          await fs.writeFile(target, text, { mode: executable ? 0o555 : 0o444 });
        }
        if (installNpmDeps && !Object.keys(files).some(key => key === "node_modules" || key.startsWith("node_modules/"))) {
          await fs.symlink(path.join(skillDepsRoot, "node_modules"), path.join(stage, "node_modules"));
        }
        await fs.writeFile(path.join(stage, ".cs-skill-revision"), revision, { mode: 0o444 });
        await replaceTree(stage, skillCodeRoot);
      } catch (error) {
        await removeTree(stage).catch(() => {});
        throw error;
      }
    }
    return { ready: true };
  }

  async function execSkillBash({ command, timeoutMs = 60000 }) {
    if (typeof command !== "string" || !command.trim() || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) fail("invalid_request");
    const skillEnv = await prepareSkillDirs();
    const res = await runProcess({ command, cwd: skillCodeRoot, processEnv: skillEnv, timeoutMs, shellMode: true });
    const outputs = !res.timedOut && res.code !== null ? await scanSkillOut() : [];
    return { ...res, outputs };
  }

  async function skillStateSnapshot() {
    await fs.mkdir(resolvedStateRoot, { recursive: true });
    await own(resolvedStateRoot);
    return stateWorkspace.scan();
  }

  async function skillStateRestore({ stage, snapshot }) {
    if (typeof stage !== "string" || !/^\/tmp\/sandbox-import-[a-f0-9-]{36}$/.test(stage)) fail("path_denied");
    if ((await fs.realpath(stage)) !== stage) fail("path_denied");
    await fs.mkdir(resolvedStateRoot, { recursive: true });
    await own(resolvedStateRoot);
    const { id } = await stateWorkspace.start(snapshot);
    for (const file of snapshot.files) {
      const source = await resolveInside(stage, file.path);
      await stateWorkspace.put(id, file.path, await fs.readFile(source));
    }
    return stateWorkspace.commit(id);
  }

  async function resetOwnedDir(dir) {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    await own(dir);
    return { cleared: true };
  }

  const clearSkillOut = () => resetOwnedDir(resolvedSkillOutRoot);
  const clearOut = () => resetOwnedDir(resolvedExportOutRoot);

  async function readSkillDir({ path: dirPath }) {
    if (typeof dirPath !== "string" || !dirPath.trim()) fail("invalid_request");
    await fs.mkdir(resolvedScratchRoot, { recursive: true });
    const dir = await resolveInside(resolvedScratchRoot, dirPath);
    const dirStat = await fs.lstat(dir).catch(() => null);
    if (!dirStat) fail("not_found");
    if (!dirStat.isDirectory()) fail("not_a_directory");

    const rawEntries = [];
    async function walk(current, prefix = "") {
      const items = await fs.readdir(current, { withFileTypes: true });
      for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
        if (CACHE_DIR_NAMES.has(item.name)) continue;
        const rel = prefix + item.name;
        const full = path.join(current, item.name);
        const st = await fs.lstat(full);
        if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail("path_denied");
        relativePath(rel);
        if (st.isDirectory()) {
          if (await isBareGitDir(full)) continue;
          await walk(full, rel + "/");
          continue;
        }
        if (rawEntries.length >= SKILL_PKG_MAX_FILES) fail("skill_too_many_files");
        rawEntries.push({ path: rel, full, bytes: Number(st.size) });
      }
    }
    await walk(dir);
    if (!rawEntries.some(entry => entry.path === "SKILL.md")) fail("skill_markdown_missing");

    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    let attachmentBytes = 0;
    const files = [];
    for (const entry of rawEntries) {
      if (entry.path === "SKILL.md") {
        if (entry.bytes > SKILL_PKG_MAX_MARKDOWN_BYTES) fail("skill_too_large");
      } else {
        if (entry.bytes > SKILL_PKG_MAX_FILE_BYTES) fail("file_too_large");
        attachmentBytes += entry.bytes;
        if (attachmentBytes > SKILL_PKG_MAX_FILES_BYTES) fail("files_too_large");
      }
      const data = await fs.readFile(entry.full);
      let text;
      try { text = decoder.decode(data); } catch { fail("skill_binary_file"); }
      if (text.includes("\0")) fail("skill_binary_file");
      const sha256 = createHash("sha256").update(data).digest("hex");
      files.push({ path: entry.path, bytes: data.length, sha256, text });
    }
    const packageHash = createHash("sha256").update(JSON.stringify(files.map(f => [f.path, f.sha256]))).digest("hex");
    return { files, packageHash };
  }

  async function resolvePath(raw, scope = "sandbox") {
    if (scope === "skill-state") return resolveInside(resolvedStateRoot, raw);
    if (scope === "skill-out") return resolveInside(resolvedSkillOutRoot, raw);
    await ensureSandboxDirs();
    return resolveInsideAny(sandboxRoots, raw, resolvedScratchRoot);
  }

  return {
    resolve: resolvePath, exec,
    scratchFingerprint, clearOut, readSkillDir,
    materializeSkill, execSkillBash, skillStateSnapshot, skillStateRestore, clearSkillOut,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runtime = createSandboxRuntime({
    scratchRoot: "/scratch",
    exportOutRoot: "/out",
    stateRoot: "/opt/skill-state",
    skillOutRoot: "/opt/skill-out",
    user: { uid: 1000, gid: 1000 },
  });
  try {
    const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const action = process.argv[2];
    let result;
    switch (action) {
      case "resolve": result = await runtime.resolve(input.path, input.scope); break;
      case "exec": result = await runtime.exec(input); break;
      case "scratchFingerprint": result = await runtime.scratchFingerprint(); break;
      case "clearOut": result = await runtime.clearOut(); break;
      case "readSkillDir": result = await runtime.readSkillDir(input); break;
      case "materializeSkill": result = await runtime.materializeSkill(input); break;
      case "execSkillBash": result = await runtime.execSkillBash(input); break;
      case "skillStateSnapshot": result = await runtime.skillStateSnapshot(); break;
      case "skillStateRestore": result = await runtime.skillStateRestore(input); break;
      case "clearSkillOut": result = await runtime.clearSkillOut(); break;
      default: fail("invalid_request");
    }
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const codes = { ENOENT: "not_found", EISDIR: "is_directory", ENOTDIR: "not_a_directory", EACCES: "permission_denied", EPERM: "permission_denied" };
    process.stdout.write(JSON.stringify({ error: codes[error.code] ?? error.message, ...(error.issues ? { issues: error.issues } : {}) }));
    process.exitCode = 1;
  }
}
