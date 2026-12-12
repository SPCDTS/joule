import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCheckPlan, formatSummary, runPool } from "./run-check.mjs";

test("runPool 以有界并发执行并保留首个失败退出码且跳过未启动任务", async () => {
  let active = 0;
  let maxActive = 0;
  const tasks = [
    { id: "a", label: "task-a" },
    { id: "b", label: "task-b" },
    { id: "c", label: "task-c" },
    { id: "d", label: "task-d" },
  ];

  const { exitCode, results } = await runPool(tasks, {
    concurrency: 2,
    stopOnError: true,
    runTask: async (task) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(r => setTimeout(r, task.id === "a" ? 5 : 25));
      active--;
      if (task.id === "a") return { code: 2, output: "boom-a" };
      return { code: 0, output: "ok" };
    },
  });

  assert.equal(maxActive, 2);
  assert.equal(exitCode, 2);
  assert.equal(results[0].code, 2);
  assert.equal(results[0].output, "boom-a");
  // task-b 已和 task-a 同批启动；task-c / task-d 在失败后被跳过。
  assert.equal(results[1].skipped, false);
  assert.equal(results[2].skipped, true);
  assert.equal(results[3].skipped, true);
  assert.match(formatSummary(results, 30), /FAIL\(2\).*task-a/);
  assert.match(formatSummary(results, 30), /SKIP.*task-d/);
});

test("buildCheckPlan 仅在 Phase 1 构建管理台，Phase 2 展开独立检查与 node 测试列表", () => {
  const plan = buildCheckPlan({
    rootDir: "/repo",
    nodeTestFiles: ["deployment.node.mjs", "sandbox.node.mjs"],
    vitestReporter: "dot",
  });
  assert.deepEqual(plan.phase1.map(t => t.id), ["workers:build-admin", "runner:build"]);
  assert.equal(plan.phase2[0].id, "workers:vitest");
  assert.ok(plan.phase2[0].steps[0].args.includes("--reporter=dot"));
  const nodeTask = plan.phase2.find(t => t.id === "workers:test-node");
  assert.deepEqual(nodeTask.steps[0].args, ["--test", "test/deployment.node.mjs", "test/sandbox.node.mjs"]);
});
