import { change, modelCalls, usage } from "./grade.mjs";

const esc = (v) => String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export async function render(manifest, results) {
  const trials = results.map((t) => ({ ...t, calls: modelCalls(t.snapshot ?? {}) }));
  const changes = Object.fromEntries(manifest.cases.map((c) => {
    const p = trials.filter((t) => t.caseId === c.id);
    return [c.id, change(p.filter((t) => t.variant === "baseline"), p.filter((t) => t.variant === "candidate"))];
  }));
  const data = JSON.stringify({ manifest, trials, changes }).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  const rows = trials.map((t) => {
    const u = usage(t.calls);
    return `<tr><td>${esc(t.caseId)}</td><td>${esc(t.variant)}</td><td>#${esc(t.repeat)}</td><td>${esc(t.verdict)}</td><td>${esc(changes[t.caseId] ?? "unpaired")}</td><td>${u.count}</td><td>${u.rate == null ? "—" : (u.rate * 100).toFixed(1) + "%"}</td><td>${u.cost == null ? "—" : "$" + u.cost.toFixed(5)}</td></tr>`;
  }).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Joule Eval</title><style>body{font:14px/1.5 sans-serif;margin:24px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #d5ded6;padding:6px 10px;text-align:left}</style></head><body><h1>Joule · Agent 评测报告</h1><p>${esc(manifest.created ?? "")} · ${manifest.cases.length} 案例 · ${trials.length} 试验</p><table><thead><tr><th>案例</th><th>版本</th><th>轮次</th><th>结论</th><th>对比</th><th>模型调用</th><th>缓存率</th><th>成本</th></tr></thead><tbody>${rows}</tbody></table><script type="application/json" id="data">${data}</script></body></html>`;
}
