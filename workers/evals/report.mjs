import { readFile } from "node:fs/promises";
import { change, modelCalls, usage } from "./grade.mjs";

export async function render(manifest, results) {
  const trials = results.map((t) => ({ ...t, calls: modelCalls(t.snapshot ?? {}) }));
  const changes = Object.fromEntries(manifest.cases.map((c) => {
    if (c.runnable === false) return [c.id, "inapplicable"];
    const paired = trials.filter((t) => t.caseId === c.id);
    return [
      c.id,
      change(paired.filter((t) => t.variant === "baseline"), paired.filter((t) => t.variant === "candidate")),
    ];
  }));
  const data = JSON.stringify({ manifest, trials, changes }).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  const [page, script] = await Promise.all(
    ["report.html", "report-ui.js"].map((name) => readFile(new URL(name, import.meta.url), "utf8")),
  );
  return page.replace("<!--DATA-->", () => '<script type="application/json" id="data">' + data + "</script>").replace(
    "<!--UI-->",
    () => "<script>" + usage.toString() + "\n" + script + "</script>",
  );
}
