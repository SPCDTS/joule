import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { codexCatalogModel, resolveProfile } from "./local-codex.mjs";
import { capabilityLabels, harnessCapabilities, planCases } from "./capabilities.ts";
import { recoveryContract, recoveryPrompt } from "./recovery.ts";
import { cases } from "./cases.ts";
import { grade, graderVersion } from "./grade.mjs";
import { render } from "./report.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2), command = args[0]?.startsWith("--") ? "run" : args.shift() ?? "run";
const { values: v } = parseArgs({
  args,
  options: Object.fromEntries(
    [
      "out",
      "run",
      "case",
      "repeat",
      "baseline-dir",
      "harness",
      "baseline-harness",
      "candidate-dir",
      "baseline-profile",
      "profile",
      "model",
      "baseline-model",
      "max-calls",
      "batch-calls",
    ].map((k) => [k, { type: "string" }]),
  ),
});
const integer = (s, min, max) => {
  const n = Number(s);
  if (!Number.isInteger(n) || n < min || n > max) throw Error("参数必须是 " + min + " 到 " + max + " 的整数");
  return n;
};
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
async function atomic(path, data) {
  const tmp = path + "." + randomUUID() + ".tmp";
  await writeFile(tmp, data);
  await rename(tmp, path);
}
const file = (dir, t) => join(dir, "trial-" + t.index + ".json");
const profiles = ["scripted", "wrong-amount", "wrong-channel", "projection-timeout", "live", "codex"];
async function report(dir, m) {
  const results = [];
  for (const t of m.trials) {
    let snapshot;
    try {
      snapshot = await json(file(dir, t));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (
      snapshot &&
      (snapshot.caseId !== t.caseId || snapshot.caseVersion !== t.caseVersion ||
        snapshot.profile !== m.variants[t.variant].profile ||
        (snapshot.harness ?? "joule") !== (m.variants[t.variant].harness ?? "joule") ||
        (snapshot.contract ?? null) !== (m.contract ?? null))
    ) {
      throw Error("试验证据与清单不匹配");
    }
    const scores = snapshot ? grade(snapshot) : { verdict: "unknown", checks: [], graderVersion };
    results.push({ ...t, ...scores, snapshot });
  }
  await atomic(join(dir, "grades.json"), JSON.stringify(results.map(({ snapshot, ...t }) => t), null, 2));
  await atomic(join(dir, "report.html"), await render(m, results));
  console.log(join(dir, "report.html"));
  return results;
}

function processTrial(dir, environment, timeoutMs) {
  return new Promise((ok, reject) => {
    const child = spawn(process.execPath, [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--config",
      "evals/vitest.config.mts",
    ], {
      cwd: join(dir, "workers"),
      env: environment,
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
    });
    let reason = "", timeout = false;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (/Cannot find (module|package)/.test(chunk)) reason = "缺少运行时模块";
      else if (/Failed to load config|failed to load config/.test(chunk)) reason = "配置加载失败";
    });
    const timer = setTimeout(() => {
      timeout = true;
      if (process.platform === "win32") child.kill();
      else {try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}}
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      ok(timeout ? "运行时进程超时" : code === 0 ? "" : "运行时进程退出，状态 " + code + " " + reason);
    });
  });
}
function revision(dir) {
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return git("rev-parse", "HEAD").trim() + (git("status", "--porcelain").trim() ? "+dirty" : "");
}
async function run() {
  const repeat = integer(v.repeat ?? "1", 1, 30), maxCalls = integer(v["max-calls"] ?? "12", 1, 50);
  const harnesses = { candidate: v.harness ?? "joule" };
  const compare = ["baseline-harness", "baseline-profile", "baseline-model", "baseline-dir"].some((key) =>
    v[key] !== undefined
  );
  if (compare) harnesses.baseline = v["baseline-harness"] ?? "joule";
  if (Object.values(harnesses).some((h) => !Object.hasOwn(harnessCapabilities, h))) throw Error("未知 harness");
  const portable = Object.values(harnesses).includes("codex-cli");
  const ids = v.case?.split(",") ?? cases.map((t) => t.id);
  if (new Set(ids).size !== ids.length) throw Error("案例 ID 重复");
  const participants = {}, dirs = {};
  for (const [name, harness] of Object.entries(harnesses)) {
    const dir = resolve(v[name + "-dir"] ?? repo);
    dirs[name] = dir;
    const supported = dir === repo
      ? harnessCapabilities
      : (await import(pathToFileURL(join(dir, "workers/evals/capabilities.ts")).href)).harnessCapabilities;
    if (!Object.hasOwn(supported, harness)) throw Error("对照版本不支持 harness " + harness);
    participants[name] = supported[harness];
  }
  const selected = planCases(
    ids.map((id) => {
      const task = cases.find((t) => t.id === id);
      if (!task) throw Error("未知案例 " + id);
      return task;
    }),
    participants,
  );
  const subset = selected.filter((row) => row.runnable).map((row) => row.task);
  const variants = {}, prepared = new Set(), suite = await readFile(new URL("./cases.ts", import.meta.url));
  const cleanEnv = Object.fromEntries(
    ["PATH", "HOME", "TMPDIR", "SystemRoot", "LANG"].flatMap((k) => process.env[k] ? [[k, process.env[k]]] : []),
  );
  const catalogs = new Map();
  for (const name of ["baseline", "candidate"]) {
    if (!harnesses[name]) continue;
    const dir = dirs[name];
    const harness = harnesses[name];
    const explicit = (name === "baseline" ? v["baseline-profile"] : v.profile) ??
      (harness === "codex-cli" ? "codex" : undefined);
    if (harness === "codex-cli" && explicit !== "codex") throw Error("原生 Codex CLI 需要 codex 订阅配置");
    const requested = name === "baseline" ? v["baseline-model"] ?? v.model : v.model;
    if (!suite.equals(await readFile(join(dir, "workers/evals/cases.ts")))) throw Error("对照版本的案例集不同");
    if (!subset.length) {
      variants[name] = {
        harness,
        capabilities: participants[name],
        profile: explicit,
        model: requested,
        revision: revision(dir),
      };
      continue;
    }
    const profile = await resolveProfile({
      profile: explicit,
      model: requested,
      ci: process.env.CI,
      deepseekKey: !!process.env.EVAL_DEEPSEEK_KEY,
    });
    if (!profiles.includes(profile)) throw Error("未知配置 " + profile);
    if (profile === "live" && !process.env.EVAL_DEEPSEEK_KEY) throw Error("live 需要显式提供 EVAL_DEEPSEEK_KEY");
    const model = profile === "codex"
      ? requested ?? "gpt-6.2-astra"
      : profile === "live"
      ? requested ?? "deepseek-flash"
      : "test";
    if (profile === "codex" && harness === "joule") {
      // 旧驱动会把未知 profile 当成脚本模型，必须在创建批次前识别。
      try {
        await access(join(dir, "workers/evals/codex-fixture.ts"));
      } catch {
        throw Error("对照 worktree 缺少 Codex 订阅评测驱动");
      }
      if (!catalogs.has(model)) catalogs.set(model, await codexCatalogModel(model));
    }
    if (portable) {
      const fixture = await readFile(join(dir, "workers/evals/recovery.ts"));
      if (!fixture.equals(await readFile(new URL("./recovery.ts", import.meta.url)))) {
        throw Error("对照版本的文件恢复夹具不同");
      }
    }
    if (harness === "joule" && !prepared.has(dir)) {
      execFileSync(process.execPath, ["scripts/build-admin.mjs"], {
        cwd: join(dir, "workers"),
        env: cleanEnv,
        stdio: "inherit",
      });
      prepared.add(dir);
    }
    console.log(name === "candidate" ? "候选" : "基线", harness, profile, model);
    variants[name] = {
      capabilities: participants[name],
      profile,
      model,
      harness,
      revision: revision(dir),
      ...(harness === "codex-cli"
        ? { cliVersion: execFileSync("codex", ["--version"], { encoding: "utf8" }).trim() }
        : {}),
    };
  }
  const batchCalls = integer(v["batch-calls"] ?? "120", 1, 10000);
  const dir = resolve(
    v.out ??
      join(repo, ".scratch", "evals", new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 6)),
  );
  await mkdir(dirname(dir), { recursive: true });
  await mkdir(dir);
  const trials = [];
  for (let n = 1; n <= repeat; n++) {
    for (const task of subset) {
      const order = Object.keys(variants);
      if (n % 2 === 0) order.reverse();
      for (const variant of order) {
        trials.push({ index: trials.length + 1, variant, repeat: n, caseId: task.id, caseVersion: task.version });
      }
    }
  }
  const m = {
    schema: 1,
    created: new Date().toISOString(),
    suite: createHash("sha256").update(suite).digest("hex"),
    variants,
    ...(portable ? { contract: recoveryContract } : {}),
    maxCalls,
    batchCalls,
    capabilityLabels,
    cases: selected.map(({ task, missing, runnable }) => ({
      id: task.id,
      title: task.title,
      family: task.family,
      prompt: portable && runnable ? recoveryPrompt(task) : task.prompt,
      version: task.version,
      requires: task.requires,
      runnable,
      missing,
    })),
    trials,
  };
  console.log("能力匹配：" + subset.length + "/" + selected.length + " 道可运行");
  await atomic(join(dir, "run.json"), JSON.stringify(m, null, 2));
  let remaining = batchCalls;
  for (const t of trials) {
    const target = variants[t.variant],
      codex = target.profile === "codex",
      live = codex || target.profile === "live",
      limit = live ? Math.min(remaining, maxCalls) : maxCalls;
    const path = file(dir, t);
    const fallback = (execution, diagnostic) => ({
      schema: 1,
      caseId: t.caseId,
      caseVersion: t.caseVersion,
      profile: target.profile,
      harness: target.harness,
      ...(portable ? { contract: recoveryContract } : {}),
      execution,
      diagnostic,
      traces: [],
    });
    if (!limit) {
      await atomic(path, JSON.stringify(fallback("unrun", "批次模型请求额度已用尽")));
      continue;
    }
    let error = "";
    if (target.harness === "codex-cli") {
      const { nativeTrial } = await import(pathToFileURL(join(dirs[t.variant], "workers/evals/native-codex.mjs")).href);
      const task = subset.find((c) => c.id === t.caseId);
      const snapshot = await nativeTrial({ task, model: target.model, maxCalls: limit, env: cleanEnv });
      await atomic(path, JSON.stringify(snapshot, null, 2));
    } else {
      error = await processTrial(dirs[t.variant], {
        ...cleanEnv,
        EVAL_CONTRACT: portable ? recoveryContract : "",
        EVAL_PROFILE: target.profile,
        EVAL_CASE: t.caseId,
        EVAL_RAW: path,
        EVAL_MODEL: target.model,
        EVAL_MAX_CALLS: String(limit),
        ...(target.profile === "live" ? { EVAL_DEEPSEEK_KEY: process.env.EVAL_DEEPSEEK_KEY } : {}),
        ...(codex
          ? {
            EVAL_CODEX_MODEL: JSON.stringify(catalogs.get(target.model)),
            ...(process.env.CODEX_HOME ? { CODEX_HOME: resolve(process.env.CODEX_HOME) } : {}),
          }
          : {}),
      }, codex ? 205_000 : live ? 110_000 : 35_000);
    }
    let snapshot;
    try {
      snapshot = await json(path);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      snapshot = fallback("environment", error || "缺少运行时快照");
      await atomic(path, JSON.stringify(snapshot));
    }
    // 环境异常时真实调用数可能未知，保守消耗整份预留。
    if (live) remaining -= Number.isInteger(snapshot.gatewayCalls) ? snapshot.gatewayCalls : limit;
    if (error && snapshot.execution === "complete") {
      snapshot = { ...snapshot, execution: "environment", diagnostic: error };
      await atomic(path, JSON.stringify(snapshot));
    }
    console.log(t.variant, t.caseId, "#" + t.repeat, snapshot.execution, grade(snapshot).verdict);
  }
  const results = await report(dir, m);
  if (results.some((t) => t.verdict !== "pass")) process.exitCode = 1;
}
if (command === "list") { for (const t of cases) console.log(t.id, t.title); }
else if (command === "report") {
  if (!v.run) throw Error("report 需要 --run 目录");
  const dir = resolve(v.run), m = await json(join(dir, "run.json"));
  if (m.schema !== 1) throw Error("未知清单版本");
  await report(dir, m);
} else if (command === "run") await run();
else throw Error("支持 run、list、report");
