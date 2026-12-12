import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

/**
 * 构造本地 `npm run check` 两阶段执行计划：
 * Phase 1 仅构建一次管理台与 runner 产物；
 * Phase 2 并发执行互不写盘的检查、测试与 dry-run 构建。
 */
export function buildCheckPlan({
  rootDir = DEFAULT_ROOT,
  nodeTestFiles = [],
  vitestReporter = process.env.CI ? "default" : "dot",
} = {}) {
  const workersDir = join(rootDir, "workers");
  const npm = npmCommand();
  const tscBin = join("node_modules", "typescript", "bin", "tsc");
  const vitestBin = join("node_modules", "vitest", "vitest.mjs");

  const phase1 = [
    {
      id: "workers:build-admin",
      label: "workers build:admin",
      steps: [{ command: process.execPath, args: ["scripts/build-admin.mjs"], cwd: workersDir }],
    },
    {
      id: "runner:build",
      label: "runner build",
      steps: [{ command: npm, args: ["--prefix", "runner", "run", "build"], cwd: rootDir }],
    },
  ];

  // 长耗时任务（vitest、runner test）排在队首，确保关键路径第一时间启动。
  const phase2 = [
    {
      id: "workers:vitest",
      label: "workers vitest",
      steps: [{ command: process.execPath, args: [vitestBin, "run", `--reporter=${vitestReporter}`], cwd: workersDir }],
    },
    {
      id: "runner:test",
      label: "runner test",
      steps: [{ command: npm, args: ["--prefix", "runner", "test"], cwd: rootDir }],
    },
    {
      id: "workers:build",
      label: "workers build (dry-run)",
      steps: [{ command: npm, args: ["--prefix", "workers", "run", "build"], cwd: rootDir }],
    },
    {
      id: "workers:tsc-browser",
      label: "workers tsc (browser)",
      steps: [{ command: process.execPath, args: [tscBin, "-p", "tsconfig.browser.json", "--noEmit"], cwd: workersDir }],
    },
    {
      id: "workers:tsc-worker",
      label: "workers tsc (worker)",
      steps: [{ command: process.execPath, args: [tscBin, "-p", "tsconfig.json", "--noEmit"], cwd: workersDir }],
    },
    {
      id: "runner:typecheck",
      label: "runner typecheck",
      steps: [{ command: npm, args: ["--prefix", "runner", "run", "typecheck"], cwd: rootDir }],
    },
    {
      id: "test:ci",
      label: "repo test:ci",
      steps: [{ command: npm, args: ["run", "test:ci"], cwd: rootDir }],
    },
    {
      id: "workers:test-node",
      label: "workers test:node",
      steps: [{
        command: process.execPath,
        args: ["--test", ...nodeTestFiles.map(file => `test/${file}`)],
        cwd: workersDir,
      }],
    },
  ];

  return { phase1, phase2 };
}

/**
 * 以有界并发执行任务队列；任一任务失败后跳过尚未启动的后续任务，
 * 保留首个非零退出码并返回按原顺序排列的结果。
 */
export async function runPool(tasks, {
  concurrency = 4,
  runTask,
  onStart,
  onDone,
  stopOnError = true,
  now = () => performance.now(),
} = {}) {
  const limit = Math.max(1, Math.min(concurrency, tasks.length || 1));
  const results = new Array(tasks.length);
  let nextIndex = 0;
  let firstFailureCode = 0;

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= tasks.length) return;
      const task = tasks[idx];
      if (stopOnError && firstFailureCode !== 0) {
        results[idx] = { id: task.id, label: task.label, code: 0, durationMs: 0, output: "", skipped: true };
        onDone?.(results[idx]);
        continue;
      }
      onStart?.(task);
      const started = now();
      let res;
      try {
        res = await runTask(task);
      } catch (error) {
        const message = error instanceof Error ? (error.stack || error.message) : String(error);
        res = { code: 1, output: message };
      }
      const code = typeof res?.code === "number" && res.code !== 0 ? res.code : (res?.code === 0 ? 0 : 1);
      if (code !== 0 && firstFailureCode === 0) firstFailureCode = code;
      results[idx] = {
        id: task.id,
        label: task.label,
        code,
        durationMs: Math.max(0, now() - started),
        output: res?.output ?? "",
        skipped: false,
      };
      onDone?.(results[idx]);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return { exitCode: firstFailureCode, results };
}

export function formatSummary(results, totalMs) {
  const lines = ["", "=== check summary ==="];
  for (const r of results) {
    const tag = r.skipped ? "SKIP" : r.code === 0 ? "PASS" : `FAIL(${r.code})`;
    const secs = (r.durationMs / 1000).toFixed(2).padStart(6);
    lines.push(`  ${tag.padEnd(8)} ${secs}s  ${r.label}`);
  }
  lines.push(`  TOTAL    ${(totalMs / 1000).toFixed(2).padStart(6)}s`);
  return lines.join("\n");
}

function spawnStep({ command, args, cwd }) {
  return new Promise((resolvePromise) => {
    const chunks = [];
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      shell: process.platform === "win32" && command.endsWith(".cmd"),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", chunk => chunks.push(chunk));
    child.stderr?.on("data", chunk => chunks.push(chunk));
    child.once("error", err => {
      chunks.push(Buffer.from(String(err.stack || err.message || err) + "\n"));
      resolvePromise({ code: 1, output: Buffer.concat(chunks).toString("utf8") });
    });
    child.once("close", (code, signal) => {
      if (signal) chunks.push(Buffer.from(`\nProcess terminated by signal ${signal}\n`));
      resolvePromise({ code: code ?? 1, output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

async function runTaskSteps(task) {
  const outputs = [];
  for (const step of task.steps) {
    const res = await spawnStep(step);
    if (res.output) outputs.push(res.output);
    if (res.code !== 0) return { code: res.code, output: outputs.join("") };
  }
  return { code: 0, output: outputs.join("") };
}

function defaultPhase2Concurrency() {
  const envValue = Number(process.env.JOULE_CHECK_CONCURRENCY);
  if (Number.isInteger(envValue) && envValue > 0) return envValue;
  return Math.min(4, Math.max(2, Math.floor(availableParallelism() * 0.5)));
}

async function main() {
  const startAll = performance.now();
  const nodeTestFiles = readdirSync(join(DEFAULT_ROOT, "workers", "test"))
    .filter(name => name.endsWith(".node.mjs"))
    .sort();
  if (nodeTestFiles.length === 0) {
    throw new Error("No workers/test/*.node.mjs files found");
  }

  const { phase1, phase2 } = buildCheckPlan({ rootDir: DEFAULT_ROOT, nodeTestFiles });
  const allResults = [];
  const reportResult = (res) => {
    const secs = (res.durationMs / 1000).toFixed(2);
    if (res.skipped) {
      console.log(`[SKIP] ${res.label}`);
      return;
    }
    if (res.code === 0) {
      console.log(`[PASS] ${res.label} (${secs}s)`);
      return;
    }
    console.error(`[FAIL] ${res.label} (${secs}s, exit=${res.code})`);
    if (res.output.trim()) {
      console.error(`--- output: ${res.label} ---\n${res.output.trimEnd()}\n--- end: ${res.label} ---`);
    }
  };

  console.log("Phase 1: building admin bundle & runner...");
  const p1 = await runPool(phase1, {
    concurrency: phase1.length,
    stopOnError: false,
    runTask: runTaskSteps,
    onStart: t => console.log(`[RUN ] ${t.label}`),
    onDone: reportResult,
  });
  allResults.push(...p1.results);

  if (p1.exitCode !== 0) {
    console.log(formatSummary(allResults, performance.now() - startAll));
    process.exit(p1.exitCode);
  }

  const concurrency = defaultPhase2Concurrency();
  console.log(`Phase 2: running checks & tests (concurrency=${concurrency})...`);
  const p2 = await runPool(phase2, {
    concurrency,
    stopOnError: true,
    runTask: runTaskSteps,
    onStart: t => console.log(`[RUN ] ${t.label}`),
    onDone: reportResult,
  });
  allResults.push(...p2.results);

  console.log(formatSummary(allResults, performance.now() - startAll));
  process.exit(p2.exitCode);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
