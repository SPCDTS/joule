// 原生 Container.exec 调用的固定本地助手；不监听端口，也不接收宿主命令。
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { CACHE_DIR_NAMES, FILE_LIMIT, isBareGitDir, relativePath, setTreeOwner, workspaceControl } from "./workspace.mjs";

export const OUTPUT_CAP = 64 * 1024;
const SCRATCH_MAX_BYTES = 32 * 1024 * 1024, SCRATCH_MAX_FILES = 5000, MAX_TIMEOUT_MS = 120000;
const SKILL_OUT_MAX_FILES = 5, SKILL_OUT_MAX_BYTES = 8 * 1024 * 1024, SANDBOX_OUT_MAX_FILES = 10, SANDBOX_OUT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const SKILL_PKG_MAX_FILES = 128, SKILL_PKG_MAX_MARKDOWN_BYTES = 256 * 1024, SKILL_PKG_MAX_FILE_BYTES = 256 * 1024, SKILL_PKG_MAX_FILES_BYTES = 512 * 1024;
const fail = code => { throw new Error(code); };
const within = (root, file) => { const rel = path.relative(root, file); return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)); };

async function realpathLoose(file, depth = 0) {
  if (depth > 40) fail("path_denied");
  try { return await fs.realpath(file); } catch (e) { if (e.code !== "ENOENT") throw e; }
  const stat = await fs.lstat(file).catch(e => { if (e.code === "ENOENT") return; throw e; });
  if (stat?.isSymbolicLink()) return realpathLoose(path.resolve(path.dirname(file), await fs.readlink(file)), depth + 1);
  const parent = path.dirname(file);
  if (parent === file) fail("path_denied");
  return path.join(await realpathLoose(parent, depth + 1), path.basename(file));
}
export const resolveInside = (root, raw) => resolveInsideAny([root], raw, root);
async function resolveInsideAny(roots, raw, defaultRoot = roots[0]) {
  if (typeof raw !== "string" || !raw || raw.includes("\0")) fail("invalid_request");
  const abs = path.resolve(defaultRoot, raw), matched = roots.find(r => within(r, abs));
  if (!matched) fail("path_denied");
  const real = await realpathLoose(abs);
  if (!within(await fs.realpath(matched), real)) fail("path_denied");
  return real;
}
export function tailCollector(cap = OUTPUT_CAP) {
  const chunks = [];
  let kept = 0, dropped = 0;
  return {
    push(chunk) { chunks.push(chunk); kept += chunk.length; while (chunks.length > 1 && kept - chunks[0].length >= cap) { const f = chunks.shift(); kept -= f.length; dropped += f.length; } },
    result() {
      let bytes = Buffer.concat(chunks), skipped = dropped, start = 0;
      if (bytes.length > cap) { skipped += bytes.length - cap; bytes = bytes.subarray(bytes.length - cap); }
      if (skipped) while (start < bytes.length && start < 3 && (bytes[start] & 0xc0) === 0x80) start++;
      return { text: skipped ? `[前 ${skipped + start} 字节已省略]\n${bytes.subarray(start).toString("utf8")}` : bytes.toString("utf8"), truncated: skipped > 0 };
    },
  };
}
async function setTreeReadOnly(dir) {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  async function walk(target) {
    for (const e of await fs.readdir(target, { withFileTypes: true })) {
      const full = path.join(target, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { await walk(full); await fs.chmod(full, 0o555); }
      else if (e.isFile()) await fs.chmod(full, ((await fs.stat(full)).mode & 0o111) ? 0o555 : 0o444);
      if (isRoot) await fs.chown(full, 0, 0);
    }
  }
  await walk(dir); await fs.chmod(dir, 0o555); if (isRoot) await fs.chown(dir, 0, 0);
}
async function removeTree(dir) {
  if (!await fs.lstat(dir).catch(e => e.code === "ENOENT" ? null : Promise.reject(e))) return;
  async function makeWritable(target) {
    const st = await fs.lstat(target);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) { await fs.chmod(target, 0o755); for (const e of await fs.readdir(target)) await makeWritable(path.join(target, e)); }
    else await fs.chmod(target, 0o644);
  }
  await makeWritable(dir); await fs.rm(dir, { recursive: true, force: true });
}
async function replaceTree(stage, dest) {
  await removeTree(dest); await fs.mkdir(path.dirname(dest), { recursive: true });
  try { await fs.rename(stage, dest); } catch (e) { if (e.code !== "EXDEV") throw e; await fs.cp(stage, dest, { recursive: true, verbatimSymlinks: true }); await removeTree(stage); }
  await setTreeReadOnly(dest);
}

async function defaultReadOomKillCount() {
  const events = await fs.readFile("/sys/fs/cgroup/memory.events", "utf8").catch(() => "");
  const match = /^oom_kill\s+(\d+)$/m.exec(events);
  return match ? Number(match[1]) : null;
}

// 新版通过安装目录内的 bundle 定位 daemon，旧版显式登记可执行文件。
export function layerfsLaunch(bundled) {
  return bundled
    ? { identity: { LAYERFS_CALLER: "agent" }, setup: null }
    : { identity: { LAYERFS_AUTHOR: "agent" }, setup: ["machine", "update", "linux-host", "--daemon", "/usr/local/bin/layerfs-daemon", "--json"] };
}

// 每次启动都在全新的容器内。只在挂载期间让 CLI 和 daemon 向同一个临时文件追加固定标签和微秒数。
const PROBE_PATH = "/run/joule-layerfs-timing";
const PROBE_LINE = /^(probe|health|discover|r2|open|catalog|lease|daemon|bind|fuse) ([0-9]{1,9})$/;
export function parseLayerfsSpans(text) {
  return text.split("\n").flatMap(line => {
    const match = PROBE_LINE.exec(line);
    return match ? [{ name: match[1], us: Number(match[2]) }] : [];
  }).slice(0, 24);
}

export async function timedLayerfsMount(mount, run, own, probePath = PROBE_PATH) {
  const start = performance.now(), steps = [];
  // 独占创建，目录归 root 所有。诊断不可用时仍执行原挂载，绝不读取原有文件。
  const file = await fs.open(probePath, "wx+", 0o600).catch(() => null);
  try {
    if (file) await own(probePath).catch(() => {});
    const result = await mount(async (name, ...args) => {
      const before = performance.now();
      const value = await run(...args);
      const ms = performance.now() - before;
      const buf = Buffer.alloc(4096);
      const bytes = file ? await file.read(buf).then(r => r.bytesRead, () => 0) : 0;
      steps.push({ name, ms, spans: parseLayerfsSpans(buf.toString("ascii", 0, bytes)) });
      return value;
    });
    return { ...result, timing: { ms: performance.now() - start, steps } };
  } finally {
    if (file) {
      await file.close().catch(() => {});
      await fs.unlink(probePath).catch(() => {});
    }
  }
}


export function createSandboxRuntime({
  scratchRoot = "/scratch", exportOutRoot = "/out", stateRoot = "/opt/skill-state", skillOutRoot = "/opt/skill-out",
  scratchMaxBytes = SCRATCH_MAX_BYTES, scratchMaxFiles = SCRATCH_MAX_FILES, shell = "/bin/bash", user, env = {},
  skillCodeRoot = "/opt/skill", skillDepsRoot = "/opt/skill-deps", cacheRoot = "/tmp/skill-cache", layerfsRoot = "/var/lib/layerfs",
  layerfs = scratchRoot === "/workspace", readOomKillCount = defaultReadOomKillCount,
} = {}) {
  const stripLayerfsEnv = record => Object.fromEntries(Object.entries(record).filter(([k]) => !k.startsWith("LAYERFS_")));
  const isLayerfs = Boolean(layerfs);
  const launch = layerfsLaunch(isLayerfs && existsSync("/usr/local/bundle/linux-x86_64/layerfs-daemon"));
  const baseEnv = stripLayerfsEnv({ PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", TERM: "dumb", USER: "sandbox", ...env });
  const commandEnv = { ...baseEnv, HOME: "/home/sandbox", UV_CACHE_DIR: isLayerfs ? path.join(scratchRoot, ".uv-cache") : "/tmp/uv-cache" };
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const own = async file => { if (user && isRoot) await fs.chown(file, user.uid, user.gid); };
  const stateWorkspace = workspaceControl({ root: stateRoot, own }), sandboxRoots = [scratchRoot, exportOutRoot];
  const resetOwnedDir = async dir => { await fs.rm(dir, { recursive: true, force: true }); await fs.mkdir(dir, { recursive: true }); await own(dir); return { cleared: true }; };
  const ensureSandboxDirs = async () => {
    for (const dir of sandboxRoots) {
      const st = await fs.stat(dir).catch(() => null);
      if (st?.isDirectory()) {
        if (isRoot && !(isLayerfs && dir === scratchRoot)) await own(dir);
        continue;
      }
      await fs.mkdir(dir, { recursive: true });
      await own(dir);
    }
  };

  async function runProcess({ command, args, cwd, processEnv, timeoutMs, shellMode = false, stdinText, killGroupOnExit = true, trackOom = false }) {
    const oomBefore = trackOom ? await Promise.resolve(readOomKillCount()).catch(() => null) : null;
    const raw = await new Promise((resolve, reject) => {
      const hasStdin = stdinText !== undefined;
      const child = spawn(shellMode ? shell : command, shellMode ? ["-c", command] : args, {
        cwd, env: processEnv, shell: false, detached: process.platform !== "win32", stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"], ...(user && isRoot ? { uid: user.uid, gid: user.gid } : {}),
      });
      if (hasStdin && child.stdin) child.stdin.end(stdinText);
      const stdout = tailCollector(), stderr = tailCollector();
      let timedOut = false, settled = false;
      const kill = () => { if (!child.pid) return; try { if (process.platform === "win32") child.kill("SIGKILL"); else process.kill(-child.pid, "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; } };
      const timer = setTimeout(() => { timedOut = true; try { kill(); } catch (e) { reject(e); } }, timeoutMs);
      const finish = (code, _signal) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (timedOut || killGroupOnExit) { try { kill(); } catch (e) { reject(e); return; } }
        const out = stdout.result(), err = stderr.result();
        resolve({ stdout: out.text, stderr: err.text, code: timedOut ? null : code, timedOut, truncated: out.truncated || err.truncated });
      };
      child.stdout.on("data", c => stdout.push(c)); child.stderr.on("data", c => stderr.push(c));
      child.once("error", e => { stderr.push(Buffer.from(e.message)); finish(127, null); });
      child.once("close", finish);
      child.once("exit", () => { if (timedOut || killGroupOnExit) { try { kill(); } catch (e) { reject(e); } } setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(child.exitCode, child.signalCode); }, 1000).unref(); });
    });
    if (!trackOom || raw.timedOut || oomBefore === null) return raw;
    const oomAfter = await Promise.resolve(readOomKillCount()).catch(() => null);
    return oomAfter !== null && oomAfter > oomBefore ? { ...raw, oomKilled: true } : raw;
  }

  async function scanOutDir(dir, maxFiles, maxFileBytes, maxTotalBytes) {
    if (!await fs.stat(dir).then(s => s.isDirectory(), () => false)) return [];
    const outputs = [];
    let totalBytes = 0;
    async function walk(current, prefix = "") {
      for (const entry of (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = prefix + entry.name, full = path.join(current, entry.name), st = await fs.lstat(full);
        if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail("path_denied");
        relativePath(rel);
        if (st.isDirectory()) { await walk(full, rel + "/"); continue; }
        if (outputs.length >= maxFiles) fail("output_limit");
        totalBytes += st.size;
        if (st.size > maxFileBytes || totalBytes > maxTotalBytes) fail("output_limit");
        const bytes = await fs.readFile(full);
        outputs.push({ path: rel, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    }
    await walk(dir);
    return outputs;
  }
  const scanSkillOut = () => scanOutDir(skillOutRoot, SKILL_OUT_MAX_FILES, SKILL_OUT_MAX_BYTES, SKILL_OUT_MAX_BYTES);
  const scanOut = () => scanOutDir(exportOutRoot, SANDBOX_OUT_MAX_FILES, FILE_LIMIT, SANDBOX_OUT_MAX_TOTAL_BYTES);

  async function scratchFingerprint() {
    if (!await fs.stat(scratchRoot).then(s => s.isDirectory(), () => false)) await fs.mkdir(scratchRoot, { recursive: true }); await own(scratchRoot);
    const entries = [];
    let totalBytes = 0, fileCount = 0, overLimit = false;
    async function walk(dir, prefix = "") {
      if (overLimit) return;
      for (const item of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (overLimit) return;
        const rel = prefix + item.name, full = path.join(dir, item.name);
        if (CACHE_DIR_NAMES.has(item.name)) continue;
        const st = await fs.lstat(full, { bigint: true });
        if (st.isSymbolicLink()) { if (++fileCount > scratchMaxFiles || entries.length >= scratchMaxFiles) { overLimit = true; return; } entries.push(`L:${rel}:${await fs.readlink(full).catch(() => "")}`); }
        else if (st.isDirectory()) { if (await isBareGitDir(full)) continue; if (entries.length >= scratchMaxFiles) { overLimit = true; return; } entries.push(`D:${rel}`); await walk(full, rel + "/"); }
        else if (st.isFile()) {
          const size = Number(st.size); fileCount++; totalBytes += size;
          if (totalBytes > scratchMaxBytes || fileCount > scratchMaxFiles || entries.length >= scratchMaxFiles) { overLimit = true; return; }
          entries.push(`F:${rel}:${st.size}:${st.mtimeNs}:${st.mode & 0o777n}`);
        }
      }
    }
    await walk(scratchRoot);
    return { empty: entries.length === 0 && !overLimit, signature: createHash("sha256").update(entries.join("\n")).digest("hex"), totalBytes, fileCount, overLimit };
  }

  async function exec({ command, cwd, timeoutMs = 60000 }) {
    if (typeof command !== "string" || !command.trim() || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) fail("invalid_request");
    await ensureSandboxDirs();
    const dir = await resolveInsideAny(sandboxRoots, cwd ?? scratchRoot, scratchRoot);
    if (!(await fs.stat(dir)).isDirectory()) fail("not_a_directory");
    const res = await runProcess({ command, cwd: dir, processEnv: commandEnv, timeoutMs, shellMode: true, trackOom: true });
    if (res.timedOut || res.code === null) return res;
    let outFiles, outError;
    try { const s = await scanOut(); if (s.length) outFiles = s; } catch (e) { outError = e?.message || "output_limit"; }
    return { ...res, ...(outFiles ? { outFiles } : {}), ...(outError ? { outError } : {}), ...(isLayerfs ? {} : { scratch: await scratchFingerprint() }) };
  }

  async function materializeSkill({ files, revision, installNpmDeps = false, depsHash = "" }) {
    if (!files || typeof files !== "object" || typeof revision !== "string" || !revision) fail("invalid_request");
    if (installNpmDeps && await fs.readFile(path.join(skillDepsRoot, ".cs-deps-revision"), "utf8").catch(() => "") !== depsHash) {
      if (typeof files["package.json"] !== "string" || typeof files["package-lock.json"] !== "string") fail("invalid_request");
      const depsParent = path.dirname(skillDepsRoot);
      await fs.mkdir(depsParent, { recursive: true });
      const stage = await fs.mkdtemp(path.join(depsParent, ".cs-deps-stage-")), npmCache = await fs.mkdtemp(path.join(os.tmpdir(), "cs-npm-cache-"));
      try {
        await fs.writeFile(path.join(stage, "package.json"), files["package.json"]);
        await fs.writeFile(path.join(stage, "package-lock.json"), files["package-lock.json"]);
        await fs.chmod(stage, 0o755); await setTreeOwner(stage, own);
        await fs.chmod(npmCache, 0o755); await setTreeOwner(npmCache, own);
        const res = await runProcess({ command: "npm", args: ["ci", "--no-audit", "--no-fund", "--ignore-scripts", "--omit=dev", "--maxsockets=4"], cwd: stage, processEnv: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: npmCache, npm_config_cache: npmCache, ...env }, timeoutMs: 90_000 });
        if (res.timedOut || res.code !== 0) fail("skill_deps_install_failed");
        await fs.writeFile(path.join(stage, ".cs-deps-revision"), depsHash, { mode: 0o444 });
        await replaceTree(stage, skillDepsRoot);
      } catch (e) { await removeTree(stage).catch(() => {}); throw e; } finally { await removeTree(npmCache).catch(() => {}); }
    }
    const curRev = await fs.readFile(path.join(skillCodeRoot, ".cs-skill-revision"), "utf8").catch(() => "");
    const hasLinked = !installNpmDeps || Object.keys(files).some(k => k === "node_modules" || k.startsWith("node_modules/")) || await fs.lstat(path.join(skillCodeRoot, "node_modules")).then(() => true, () => false);
    if (curRev !== revision || !hasLinked) {
      const codeParent = path.dirname(skillCodeRoot);
      await fs.mkdir(codeParent, { recursive: true });
      const stage = await fs.mkdtemp(path.join(codeParent, ".cs-skill-stage-"));
      try {
        for (const [rawPath, text] of Object.entries(files)) {
          const rel = relativePath(rawPath);
          if (typeof text !== "string") fail("invalid_request");
          const target = path.join(stage, rel);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, text, { mode: rel.endsWith(".sh") || text.startsWith("#!") ? 0o555 : 0o444 });
        }
        if (installNpmDeps && !Object.keys(files).some(k => k === "node_modules" || k.startsWith("node_modules/"))) await fs.symlink(path.join(skillDepsRoot, "node_modules"), path.join(stage, "node_modules"));
        await fs.writeFile(path.join(stage, ".cs-skill-revision"), revision, { mode: 0o444 });
        await replaceTree(stage, skillCodeRoot);
      } catch (e) { await removeTree(stage).catch(() => {}); throw e; }
    }
    return { ready: true };
  }

  async function execSkillBash({ command, timeoutMs = 60000 }) {
    if (typeof command !== "string" || !command.trim() || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) fail("invalid_request");
    for (const dir of [stateRoot, path.join(stateRoot, "home"), path.join(stateRoot, ".config"), path.join(stateRoot, ".local"), path.join(stateRoot, ".local", "share")]) { await fs.mkdir(dir, { recursive: true }); await own(dir); }
    await resetOwnedDir(skillOutRoot); await resetOwnedDir(cacheRoot);
    const depsModules = path.join(skillDepsRoot, "node_modules"), hasDeps = await fs.stat(depsModules).then(s => s.isDirectory()).catch(() => false);
    const skillEnv = { ...baseEnv, HOME: path.join(stateRoot, "home"), XDG_CONFIG_HOME: path.join(stateRoot, ".config"), XDG_DATA_HOME: path.join(stateRoot, ".local", "share"), XDG_CACHE_HOME: cacheRoot, SKILL_STATE_DIR: stateRoot, SKILL_OUT_DIR: skillOutRoot, SKILL_DIR: skillCodeRoot, PYTHONNOUSERSITE: "1", ...(hasDeps ? { NODE_PATH: depsModules } : {}) };
    const res = await runProcess({ command, cwd: skillCodeRoot, processEnv: skillEnv, timeoutMs, shellMode: true, trackOom: true });
    return { ...res, outputs: !res.timedOut && res.code !== null ? await scanSkillOut() : [] };
  }

  async function readSkillDir({ path: dirPath }) {
    if (typeof dirPath !== "string" || !dirPath.trim()) fail("invalid_request");
    if (!await fs.stat(scratchRoot).then(s => s.isDirectory(), () => false)) await fs.mkdir(scratchRoot, { recursive: true });
    const dir = await resolveInside(scratchRoot, dirPath), dirStat = await fs.lstat(dir).catch(() => null);
    if (!dirStat) fail("not_found");
    if (!dirStat.isDirectory()) fail("not_a_directory");
    const rawEntries = [];
    async function walk(current, prefix = "") {
      for (const item of (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (CACHE_DIR_NAMES.has(item.name)) continue;
        const rel = prefix + item.name, full = path.join(current, item.name), st = await fs.lstat(full);
        if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) fail("path_denied");
        relativePath(rel);
        if (st.isDirectory()) { if (!await isBareGitDir(full)) await walk(full, rel + "/"); continue; }
        if (rawEntries.length >= SKILL_PKG_MAX_FILES) fail("skill_too_many_files");
        rawEntries.push({ path: rel, full, bytes: Number(st.size) });
      }
    }
    await walk(dir);
    if (!rawEntries.some(e => e.path === "SKILL.md")) fail("skill_markdown_missing");
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }), files = [];
    let attachmentBytes = 0;
    for (const entry of rawEntries) {
      if (entry.path === "SKILL.md") { if (entry.bytes > SKILL_PKG_MAX_MARKDOWN_BYTES) fail("skill_too_large"); }
      else { if (entry.bytes > SKILL_PKG_MAX_FILE_BYTES) fail("file_too_large"); attachmentBytes += entry.bytes; if (attachmentBytes > SKILL_PKG_MAX_FILES_BYTES) fail("files_too_large"); }
      const data = await fs.readFile(entry.full);
      let text;
      try { text = decoder.decode(data); } catch { fail("skill_binary_file"); }
      if (text.includes("\0")) fail("skill_binary_file");
      files.push({ path: entry.path, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"), text });
    }
    return { files, packageHash: createHash("sha256").update(JSON.stringify(files.map(f => [f.path, f.sha256]))).digest("hex") };
  }

  async function runLayerfs(args, { stdinText, timeoutMs = 60_000, allowFail = false } = {}) {
    await fs.mkdir(layerfsRoot, { recursive: true });
    if (user) { await fs.chmod(layerfsRoot, 0o700); await own(layerfsRoot); }
    const lfsEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/sandbox", USER: "sandbox", LAYERFS_ROOT: layerfsRoot, ...launch.identity };
    const res = await runProcess({ command: "/usr/local/bin/layerfs", args, cwd: layerfsRoot, processEnv: lfsEnv, timeoutMs, stdinText, killGroupOnExit: false });
    if (res.timedOut) fail("sandbox_unavailable");
    if (res.code !== 0 && !allowFail) fail("persistence_failed");
    try { return { ok: res.code === 0, data: JSON.parse(res.stdout.trim() || "{}"), stderr: res.stderr }; }
    catch { if (!allowFail) fail("persistence_failed"); return { ok: res.code === 0, data: {}, stderr: res.stderr }; }
  }

  async function isWorkspaceMounted() {
    const mounts = await fs.readFile("/proc/mounts", "utf8").catch(() => "");
    return mounts.split("\n").some(line => line.split(" ")[1] === "/workspace" && line.split(" ")[2]?.startsWith("fuse"));
  }

  async function layerfsMount(input) {
    const mount = run => mountWorkspace(input, run);
    if (input.timing === true) return timedLayerfsMount(mount, runLayerfs, own);
    return mount((_name, ...args) => runLayerfs(...args));
  }

  async function mountWorkspace({ storeBaseUrl, storeKey, r2Endpoint, r2Bucket, r2Prefix, storeToken, r2AccessKey, r2SecretKey, project = "workspace", branch = "work" }, step) {
    if (!storeBaseUrl || !storeKey || !r2Endpoint || !r2Bucket || !r2Prefix || !storeToken || !r2AccessKey || !r2SecretKey || branch === "main") fail("invalid_request");
    if (await isWorkspaceMounted()) return { mounted: true, path: "/workspace" };
    await fs.mkdir("/workspace", { recursive: true });
    await fs.chmod("/workspace", 0o755);
    await own("/workspace");
    await step("home", ["home", "init", "--json"], { allowFail: true });
    if (launch.setup) await step("machine", launch.setup);
    const parsedStore = new URL(storeBaseUrl);
    const cfScheme = parsedStore.protocol === "http:" ? "cloudflare+http:" : "cloudflare+https:";
    const basePath = parsedStore.pathname.replace(/\/+$/, "");
    const connectUrl = `${cfScheme}//${parsedStore.host}${basePath}/stores/${encodeURIComponent(storeKey)}?r2=${encodeURIComponent(r2Endpoint)}&bucket=${encodeURIComponent(r2Bucket)}&prefix=${encodeURIComponent(r2Prefix)}`;
    const connected = await step("connect", ["store", "connect", "ws", connectUrl, "--user", r2AccessKey, "--password-stdin", "--json"], { stdinText: `${storeToken}\n${r2SecretKey}\n` });
    await step("attach", ["store", "attach", "ws", "--machine", "linux-host", "--json"]);
    const projects = Array.isArray(connected.data?.projects) ? connected.data.projects : [];
    if (!projects.includes(project)) {
      const seedDir = `/tmp/layerfs-seed-${randomUUID()}`;
      await fs.mkdir(seedDir, { recursive: true });
      await own(seedDir);
      try { await step("project", ["project", "init", `ws/${project}`, seedDir, "--json"]); }
      finally { await fs.rm(seedDir, { recursive: true, force: true }).catch(() => {}); }
    }
    const forkRes = await step("branch", ["branch", "fork", `ws/${project}`, branch, "main", "--json"], { allowFail: true });
    if (!forkRes.ok) {
      const detail = `${JSON.stringify(forkRes.data)} ${forkRes.stderr}`.toLowerCase();
      if (!detail.includes("exist")) fail("persistence_failed");
    }
    await step("mount", ["workspace", "mount", `ws/${project}`, branch, "--host", "--name", "ws", "--path", "/workspace", "--json"]);
    return { mounted: true, path: "/workspace" };
  }

  async function layerfsCommit({ message = "workspace commit" } = {}) {
    const res = await runLayerfs(["workspace", "commit", "host:ws", "-m", String(message || "workspace commit"), "--json"], { allowFail: true });
    if (res.ok) return { committed: true, commit: typeof res.data?.commit === "string" ? res.data.commit : null };
    const detail = `${JSON.stringify(res.data)} ${res.stderr}`.toLowerCase();
    if (detail.includes("no changes") || detail.includes("nothing to commit") || detail.includes("clean")) return { committed: false, commit: null };
    fail("persistence_failed");
  }

  async function layerfsUnmount() {
    await runLayerfs(["workspace", "unmount", "host:ws", "--json"], { allowFail: true });
    return { unmounted: true };
  }

  return {
    resolve: async (raw, scope = "sandbox") => scope === "skill-state" ? resolveInside(stateRoot, raw) : scope === "skill-out" ? resolveInside(skillOutRoot, raw) : (await ensureSandboxDirs(), resolveInsideAny(sandboxRoots, raw, scratchRoot)),
    exec, scratchFingerprint, clearOut: () => resetOwnedDir(exportOutRoot), readSkillDir, materializeSkill, execSkillBash,
    layerfsMount, layerfsCommit, layerfsUnmount,
    skillStateSnapshot: async () => { await fs.mkdir(stateRoot, { recursive: true }); await own(stateRoot); return stateWorkspace.scan(); },
    skillStateRestore: async ({ stage, snapshot }) => {
      if (typeof stage !== "string" || !/^\/tmp\/sandbox-import-[a-f0-9-]{36}$/.test(stage) || await fs.realpath(stage) !== stage) fail("path_denied");
      await fs.mkdir(stateRoot, { recursive: true }); await own(stateRoot); return stateWorkspace.restoreFromDir(stage, snapshot);
    },
    clearSkillOut: () => resetOwnedDir(skillOutRoot),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scratchRoot = process.env.SANDBOX_WORKSPACE_ROOT === "/workspace" ? "/workspace" : "/scratch";
  const runtime = createSandboxRuntime({ scratchRoot, exportOutRoot: "/out", stateRoot: "/opt/skill-state", skillOutRoot: "/opt/skill-out", user: { uid: 1000, gid: 1000 }, env: process.env });
  try {
    const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8")), action = process.argv[2];
    const handlers = {
      resolve: () => runtime.resolve(input.path, input.scope), exec: () => runtime.exec(input), scratchFingerprint: () => runtime.scratchFingerprint(),
      clearOut: () => runtime.clearOut(), readSkillDir: () => runtime.readSkillDir(input), materializeSkill: () => runtime.materializeSkill(input),
      execSkillBash: () => runtime.execSkillBash(input), skillStateSnapshot: () => runtime.skillStateSnapshot(),
      skillStateRestore: () => runtime.skillStateRestore(input), clearSkillOut: () => runtime.clearSkillOut(),
      layerfsMount: () => runtime.layerfsMount(input), layerfsCommit: () => runtime.layerfsCommit(input), layerfsUnmount: () => runtime.layerfsUnmount(),
    };
    if (!Object.hasOwn(handlers, action)) fail("invalid_request");
    process.stdout.write(JSON.stringify(await handlers[action]()));
  } catch (error) {
    const codes = { ENOENT: "not_found", EISDIR: "is_directory", ENOTDIR: "not_a_directory", EACCES: "permission_denied", EPERM: "permission_denied" };
    process.stdout.write(JSON.stringify({ error: codes[error.code] ?? error.message, ...(error.issues ? { issues: error.issues } : {}) }));
    process.exitCode = 1;
  }
}
