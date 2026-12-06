import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cases } from "./cases.ts";
import { grade } from "./grade.mjs";
import { render } from "./report.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../.."), args = process.argv.slice(2);
const command = args[0]?.startsWith("--") ? "run" : args.shift() ?? "run";
const opts = ["out", "run", "case", "repeat", "baseline-dir", "candidate-dir", "baseline-profile", "profile", "model", "baseline-model", "max-calls", "batch-calls"];
const { values: v } = parseArgs({ args, options: Object.fromEntries(opts.map((k) => [k, { type: "string" }])) });
const integer = (s, min, max) => { const n = Number(s); if (!Number.isInteger(n) || n < min || n > max) throw Error(`参数必须是 ${min} 到 ${max} 的整数`); return n; };
const json = async (p) => JSON.parse(await readFile(p, "utf8"));
const atomic = async (p, d) => { const t = p + "." + randomUUID() + ".tmp"; await writeFile(t, d); await rename(t, p); };
const file = (dir, t) => join(dir, "trial-" + t.index + ".json"), profiles = ["scripted", "wrong-amount", "wrong-channel", "live"];

async function report(dir, m) {
  const results = [];
  for (const t of m.trials) { let s; try { s = await json(file(dir, t)); } catch (e) { if (e.code !== "ENOENT") throw e; } if (s && (s.caseId !== t.caseId || s.caseVersion !== t.caseVersion || s.profile !== m.variants[t.variant].profile)) throw Error("试验证据与清单不匹配"); results.push({ ...t, ...(s ? grade(s) : { verdict: "unknown", checks: [], graderVersion: 1 }), snapshot: s }); }
  await atomic(join(dir, "grades.json"), JSON.stringify(results.map(({ snapshot: _, ...t }) => t), null, 2));
  await atomic(join(dir, "report.html"), await render(m, results));
  console.log(join(dir, "report.html")); return results;
}

const processTrial = (dir, env, live) => new Promise((ok, reject) => {
  const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "evals/vitest.config.mts"], { cwd: join(dir, "workers"), env, stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" });
  let reason = "", timeout = false; child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => { if (/Cannot find (module|package)/.test(c)) reason = "缺少运行时模块"; else if (/Failed to load config|failed to load config/.test(c)) reason = "配置加载失败"; });
  const timer = setTimeout(() => { timeout = true; if (process.platform === "win32") child.kill(); else { try { process.kill(-child.pid, "SIGKILL"); } catch {} } }, live ? 110_000 : 35_000);
  child.on("error", (e) => { clearTimeout(timer); reject(e); });
  child.on("close", (code) => { clearTimeout(timer); ok(timeout ? "运行时进程超时" : code === 0 ? "" : `运行时进程退出，状态 ${code} ${reason}`); });
});

async function run() {
  const repeat = integer(v.repeat ?? "1", 1, 30), maxCalls = integer(v["max-calls"] ?? "12", 1, 50), ids = v.case?.split(",") ?? cases.map((t) => t.id);
  const subset = ids.map((id) => cases.find((c) => c.id === id) ?? (() => { throw Error("未知案例 " + id); })());
  if (new Set(ids).size !== ids.length) throw Error("案例 ID 重复");
  const variants = {}, dirs = {}, prepared = new Set(), suite = await readFile(new URL("./cases.ts", import.meta.url));
  const cleanEnv = Object.fromEntries(["PATH", "HOME", "TMPDIR", "SystemRoot", "LANG"].flatMap((k) => process.env[k] ? [[k, process.env[k]]] : []));
  for (const name of ["baseline", "candidate"]) {
    if (name === "baseline" && !v["baseline-dir"] && !v["baseline-profile"] && !v["baseline-model"]) continue;
    const dir = resolve(v[name + "-dir"] ?? repo), profile = (name === "baseline" ? v["baseline-profile"] : v.profile) ?? "scripted";
    if (!profiles.includes(profile)) throw Error("未知配置 " + profile);
    if (profile === "live" && !process.env.EVAL_DEEPSEEK_KEY) throw Error("live 需要显式提供 EVAL_DEEPSEEK_KEY");
    const model = profile === "live" ? (name === "baseline" ? v["baseline-model"] ?? v.model : v.model) ?? "deepseek-flash" : "test";
    if (!suite.equals(await readFile(join(dir, "workers/evals/cases.ts")))) throw Error("对照版本的案例集不同");
    if (!prepared.has(dir)) { execFileSync(process.execPath, ["scripts/build-admin.mjs"], { cwd: join(dir, "workers"), env: cleanEnv, stdio: "inherit" }); prepared.add(dir); }
    const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" });
    dirs[name] = dir; variants[name] = { profile, model, revision: git("rev-parse", "HEAD").trim() + (git("status", "--porcelain").trim() ? "+dirty" : "") };
  }
  const batchCalls = integer(v["batch-calls"] ?? "120", 1, 10000);
  const dir = resolve(v.out ?? join(repo, ".scratch", "evals", new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 6)));
  await mkdir(dirname(dir), { recursive: true }); await mkdir(dir);
  const trials = [];
  for (let n = 1; n <= repeat; n++) for (const task of subset) { const order = Object.keys(variants); if (n % 2 === 0) order.reverse(); for (const variant of order) trials.push({ index: trials.length + 1, variant, repeat: n, caseId: task.id, caseVersion: task.version }); }
  const m = { schema: 1, created: new Date().toISOString(), suite: createHash("sha256").update(suite).digest("hex"), variants, maxCalls, batchCalls, cases: subset.map(({ id, title, family, prompt, version }) => ({ id, title, family, prompt, version })), trials };
  await atomic(join(dir, "run.json"), JSON.stringify(m, null, 2));
  let remaining = batchCalls;
  for (const t of trials) {
    const target = variants[t.variant], live = target.profile === "live", limit = live ? Math.min(remaining, maxCalls) : maxCalls, path = file(dir, t);
    const fallback = (execution, diagnostic) => ({ schema: 1, caseId: t.caseId, caseVersion: t.caseVersion, profile: target.profile, execution, diagnostic, traces: [] });
    if (!limit) { await atomic(path, JSON.stringify(fallback("unrun", "批次模型请求额度已用尽"))); continue; }
    const error = await processTrial(dirs[t.variant], { ...cleanEnv, EVAL_PROFILE: target.profile, EVAL_CASE: t.caseId, EVAL_RAW: path, EVAL_MODEL: target.model, EVAL_MAX_CALLS: String(limit), ...(live ? { EVAL_DEEPSEEK_KEY: process.env.EVAL_DEEPSEEK_KEY } : {}) }, live);
    let s; try { s = await json(path); } catch (e) { if (e.code !== "ENOENT") throw e; s = fallback("environment", error || "缺少运行时快照"); await atomic(path, JSON.stringify(s)); }
    if (live) remaining -= Number.isInteger(s.gatewayCalls) ? s.gatewayCalls : limit;
    if (error && s.execution === "complete") { s = { ...s, execution: "environment", diagnostic: error }; await atomic(path, JSON.stringify(s)); }
    console.log(t.variant, t.caseId, "#" + t.repeat, s.execution, grade(s).verdict);
  }
  if ((await report(dir, m)).some((t) => t.verdict !== "pass")) process.exitCode = 1;
}
if (command === "list") for (const t of cases) console.log(t.id, t.title);
else if (command === "report") { const dir = resolve(v.run ?? (() => { throw Error("report 需要 --run 目录"); })()); const m = await json(join(dir, "run.json")); if (m.schema !== 1) throw Error("未知清单版本"); await report(dir, m); }
else if (command === "run") await run(); else throw Error("支持 run、list、report");
