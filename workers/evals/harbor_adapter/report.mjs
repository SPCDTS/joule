import { dirname, relative } from "node:path";

// 只看原生执行器自身返回的错误，工具执行中正常的非零退出码仍交给官方 verifier。
export function nativeExecutorUnavailable(trajectory) {
  const outputs = [];
  for (const step of trajectory?.steps ?? []) {
    const calls = new Set((step.tool_calls ?? []).filter(c => c.function_name === "exec").map(c => c.tool_call_id));
    for (const result of step.observation?.results ?? []) {
      if (calls.has(result.source_call_id)) outputs.push(result.content);
    }
  }
  const transport = /^(?:gRPC code-mode session closed$|gRPC code-mode execution failed:.*code-mode host transport failed|The exec runtime was replaced\. Stored values and running cells were lost\.)/s;
  return outputs.length > 0 && outputs.every(output => typeof output === "string" && transport.test(output));
}

export function renderComparison(batch, model, results) {
  const rows = new Map();
  function cell(row) {
    if (!row) return "待运行";
    const verdict = row.issue ? "执行异常 · " + row.issue : row.reward == null ? "缺少评分" : "奖励 " + row.reward;
    const elapsed = (Date.parse(row.ended) - Date.parse(row.started)) / 1000;
    const tokens = row.usage?.n_input_tokens;
    const evidence = row.resultPath && relative(batch, dirname(row.resultPath) + "/result.json");
    return [evidence ? "[" + verdict + "](<" + evidence + ">)" : verdict,
      Number.isFinite(elapsed) && elapsed >= 0 ? elapsed.toFixed(1) + " 秒" : "",
      tokens != null ? tokens.toLocaleString("en-US") + " 输入 token" : ""].filter(Boolean).join(" · ");
  }
  for (const row of results) {
    if (!rows.has(row.task)) rows.set(row.task, {});
    rows.get(row.task)[row.agent] = row;
  }
  const lines = ["# Harbor 逐题对比", "", "模型 `" + model + "`，推理强度 medium，每边每题一次。耗时取 Harbor 记录的 agent 执行阶段，输入 token 含缓存。",
    "", "| 题目 | Joule | 原生 Codex CLI |", "| --- | --- | --- |"];
  for (const [task, pair] of rows) lines.push("| " + task.replaceAll("|", "\\|") + " | " + cell(pair.joule) + " | " + cell(pair.codex) + " |");
  return lines.join("\n") + "\n";
}
