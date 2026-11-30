"use strict";
const { manifest: m, trials, changes } = JSON.parse(document.getElementById("data").textContent);
const by = (id) => document.getElementById(id);
function el(tag, txt, cls) {
  const n = document.createElement(tag);
  if (txt != null) n.textContent = txt;
  if (cls) n.className = cls;
  return n;
}
function option(value, label) {
  const n = el("option", label);
  n.value = value;
  return n;
}
const label = {
  pass: "通过",
  fail: "失败",
  unknown: "证据不足",
  inapplicable: "不适用",
  stable: "持平",
  improved: "改进",
  regressed: "退步",
  unpaired: "单版本",
  baseline: "基线",
  candidate: "候选",
  complete: "正常结算",
  failed: "执行失败",
  environment: "环境故障",
  budget: "超出预算",
  timeout: "执行超时",
  unrun: "未运行",
};
const names = Object.keys(m.variants), all = (id) => trials.filter((t) => t.caseId === id);
const percent = (r) => r == null ? "—" : (r * 100).toFixed(1) + "%";
const money = (v) => v == null ? "—" : "$" + v.toFixed(5);
const tag = (v) => el("span", label[v] ?? v, "tag " + v);
const selection = {
  id: m.cases.find((c) => changes[c.id] === "regressed")?.id ?? m.cases.find((c) => c.runnable !== false)?.id ??
    m.cases[0].id,
  variant: "candidate",
  repeat: 1,
};
const byVersion = (fn) => names.map((name) => fn(trials.filter((t) => t.variant === name))).join(" → ");
const completed = (t) => t.snapshot && t.snapshot.execution !== "unrun";
const decided = (t) => ["pass", "fail"].includes(t.verdict);
const median = (arr) => {
  if (!arr.length) return null;
  const a = arr.sort((x, y) => x - y), i = Math.floor(a.length / 2);
  return a.length % 2 ? a[i] : (a[i - 1] + a[i]) / 2;
};
function metric(title, value, note) {
  const d = el("article", null, "metric");
  d.append(el("b", title), el("div", value, "big"), el("small", note));
  by("metrics").append(d);
}
by("meta").textContent = new Date(m.created).toLocaleString("zh-CN") + " · " + m.cases.length + " 道案例 · 计划 " +
  trials.length + " 次，实际运行 " + trials.filter(completed).length + " 次" +
  (m.capabilityLabels ? " · 能力匹配 " + m.cases.filter((c) => c.runnable).length + "/" + m.cases.length + " 题" : "");
for (const name of names) {
  const v = m.variants[name];
  const chip = el(
    "span",
    label[name] + " · " + (v.harness ?? "joule") + (v.cliVersion ? " (" + v.cliVersion + ")" : "") +
      (v.model ? " · " + v.model : "") + (v.profile ? " / " + v.profile : "") + " · " + v.revision.slice(0, 8) +
      (v.revision.endsWith("+dirty") ? "（有本地改动）" : ""),
    "pill",
  );
  chip.title = v.revision;
  by("versions").append(chip);
}
metric(
  "任务通过率",
  byVersion((ts) => {
    const d = ts.filter(decided);
    return percent(d.length ? d.filter((t) => t.verdict === "pass").length / d.length : null);
  }),
  byVersion((ts) => ts.filter((t) => t.verdict === "pass").length + "/" + ts.filter(decided).length + " 可判定"),
);
metric(
  "退步案例",
  names.length === 2 ? Object.values(changes).filter((v) => v === "regressed").length : "—",
  "按同题、同序号的可判定试验配对",
);
const latencies = (ts) =>
  ts.filter((t) => t.snapshot?.started > 0 && t.snapshot?.web?.length).map((t) =>
    Math.max(0, t.snapshot.web.at(-1).at - t.snapshot.started)
  );
metric(
  "网页交付 P50",
  byVersion((ts) => {
    const n = median(latencies(ts));
    return n == null ? "—" : (n / 1000).toFixed(2) + "s";
  }),
  byVersion((ts) => latencies(ts).length + " 次有网页回复"),
);
metric(
  "每通过任务成本",
  byVersion((ts) => {
    const g = usage(ts.flatMap((t) => t.calls)), p = ts.filter((t) => t.verdict === "pass").length;
    return money(
      p && g.priced === g.count && g.count && ts.every((t) => t.snapshot?.execution === "complete") ? g.cost / p : null,
    );
  }),
  byVersion((ts) => {
    const g = usage(ts.flatMap((t) => t.calls));
    return g.priced + "/" + g.count + " 次可计价";
  }),
);
const filter = by("filter");
for (
  const [k, v] of Object.entries({
    all: "全部案例",
    inapplicable: "能力不适用",
    regressed: "退步",
    improved: "改进",
    fail: "含失败",
    unknown: "证据不足",
  })
) filter.append(option(k, v));
function choose(id) {
  selection.id = id;
  const options = all(id).filter((t) => t.variant === selection.variant);
  selection.repeat = (options.find((t) => t.verdict === "fail") ?? options[0])?.repeat ?? 1;
}
function drawList() {
  const list = by("matrix");
  list.replaceChildren();
  const visible = m.cases.filter((c) =>
    filter.value === "all" || changes[c.id] === filter.value || all(c.id).some((t) => t.verdict === filter.value)
  );
  if (!visible.length) {
    list.append(el("p", "没有符合条件的案例", "empty"));
    by("detail").replaceChildren(el("p", "选择其他筛选条件以查看试验。", "empty"));
    return;
  }
  if (!visible.some((c) => c.id === selection.id)) choose(visible[0].id);
  for (const c of visible) {
    const button = el("button", null, "case" + (c.id === selection.id ? " selected" : ""));
    button.setAttribute("aria-pressed", String(c.id === selection.id));
    const title = el("div");
    title.append(el("strong", c.title), el("small", c.id + " @" + c.version));
    for (const [role, caps] of Object.entries(c.missing ?? {})) {
      title.append(el("small", m.variants[role].harness + " 缺少" + caps.map((x) => m.capabilityLabels[x]).join("、")));
    }
    button.append(title);
    for (const name of ["baseline", "candidate"]) {
      const bits = el("span", null, "bits"),
        ts = all(c.id).filter((t) => t.variant === name).sort((a, b) => a.repeat - b.repeat);
      for (const t of ts) {
        const bit = el("i", ({ pass: "✓", fail: "×", unknown: "?" })[t.verdict], "bit " + t.verdict);
        bit.title = label[name] + " #" + t.repeat + " " + label[t.verdict];
        bits.append(bit);
      }
      if (!ts.length) bits.textContent = "—";
      button.append(bits);
    }
    button.append(tag(changes[c.id]));
    button.onclick = () => {
      choose(c.id);
      drawList();
    };
    list.append(button);
  }
  drawDetail();
}
function details(parent, title, cls, record) {
  const d = el("details", null, cls), sum = el("summary", title);
  d.append(sum);
  if (record !== undefined) d.append(el("pre", JSON.stringify(record, null, 2)));
  parent.append(d);
  return d;
}
function drawDetail() {
  const panel = by("detail");
  panel.replaceChildren();
  const c = m.cases.find((c) => c.id === selection.id),
    options = all(c.id).filter((t) => t.variant === selection.variant);
  const t = options.find((t) => t.repeat === selection.repeat) ?? options[0];
  panel.append(el("h2", c.title), el("p", c.prompt, "prompt"));
  if (c.runnable === false) {
    panel.append(tag("inapplicable"));
    for (const name of names) {
      const caps = c.missing[name];
      panel.append(el(
        "p",
        label[name] + " · " + m.variants[name].harness + "　" +
          (caps ? "缺少" + caps.map((x) => m.capabilityLabels[x]).join("、") : "具备本题所需能力，本次未配对执行"),
      ));
    }
    return;
  }
  const controls = el("div", null, "switch");
  for (const name of names) {
    const b = el("button", label[name]);
    b.setAttribute("aria-pressed", String(name === selection.variant));
    b.onclick = () => {
      selection.variant = name;
      drawDetail();
    };
    controls.append(b);
  }
  const repeat = el("select");
  repeat.setAttribute("aria-label", "试验序号");
  for (const o of options) repeat.append(option(o.repeat, "第 " + o.repeat + " 次 · " + label[o.verdict]));
  repeat.value = t.repeat;
  repeat.onchange = () => {
    selection.repeat = Number(repeat.value);
    drawDetail();
  };
  controls.append(repeat, tag(t.verdict));
  panel.append(controls);
  if (m.contract && names.length > 1) {
    const table = el("table"), header = el("tr");
    for (const title of ["Harness", "判定", "最终回复", "模型请求", "实际读取"]) header.append(el("th", title));
    table.append(header);
    for (const peer of all(c.id).filter((p) => p.repeat === t.repeat)) {
      const row = el("tr"), s = peer.snapshot;
      const reads = s?.operations?.filter((o) => o.op === "read").map((o) => o.path + " (" + o.status + ")");
      for (
        const value of [
          m.variants[peer.variant].harness,
          label[peer.verdict],
          s?.answer ?? "—",
          s?.gatewayCalls ?? "—",
          reads?.join(" → ") || "—",
        ]
      ) row.append(el("td", value));
      table.append(row);
    }
    const scroll = el("div", null, "scroll");
    scroll.append(table);
    panel.append(scroll);
  }
  const s = t.snapshot;
  if (!s) {
    panel.append(el("p", "该次试验尚未封存。", "empty"));
    return;
  }
  panel.append(
    el(
      "p",
      (label[s.execution] ?? s.execution) + " · 评分器 v" + t.graderVersion + " · " +
        (s.gatewayCalls ?? t.calls.length) + " 次模型调用",
      "muted",
    ),
  );
  if (s.contract) panel.append(el("p", "最终回复　" + (s.answer ?? "—")));
  if (s.turnUsage) {
    panel.append(
      el(
        "p",
        "CLI 回合 token　输入 " + s.turnUsage.input + " · 已缓存 " + s.turnUsage.cached + " · 输出 " +
          s.turnUsage.output,
        "muted",
      ),
    );
  }
  const targets = new Map();
  function focus(key) {
    const d = targets.get(key);
    if (!d) return;
    panel.querySelector(".mark")?.classList.remove("mark");
    d.classList.add("mark");
    for (let n = d; n && n !== panel; n = n.parentElement) if (n.tagName === "DETAILS") n.open = true;
    d.querySelector("summary")?.focus({ preventScroll: true });
    d.scrollIntoView({ block: "nearest" });
  }
  panel.append(el("h3", "评分断言"));
  for (const ck of t.checks) {
    const d = details(panel, label[ck.verdict] + " · " + ck.label, "check");
    d.open = ck.verdict !== "pass";
    d.append(el("p", "期望　" + ck.expected), el("p", "实际　" + ck.actual));
    for (const key of ck.refs) {
      const b = el("button", "查看 " + (evidenceNames[key] ?? "调用节点"));
      b.onclick = () => focus(key);
      d.append(b);
    }
  }
  panel.append(el("h3", "Agent 调用树"));
  if (!s.traces?.length) panel.append(el("p", "没有关联的调用记录", "muted"));
  for (const trace of s.traces ?? []) {
    const root = details(panel, trace.thread + " / " + trace.root, "node");
    root.open = true;
    const obs = new Map(trace.observations.map((r) => [r.id, r])),
      allNodes = new Set(trace.nodes.map((n) => n.id)),
      groups = new Map();
    for (const node of trace.nodes) {
      const p = allNodes.has(node.parent) ? node.parent : null;
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(node);
    }
    const seen = new Set();
    function branch(parent, id) {
      for (const n of groups.get(id) ?? []) {
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        const r = obs.get(n.observationId), d = details(parent, n.title, "node tree");
        targets.set(n.id, d);
        d.querySelector("summary").append(
          el(
            "small",
            (n.kind === "agent" ? "" : r?.status ?? "") + " · " + (n.end == null ? "—" : (n.end - n.start) + " ms"),
          ),
        );
        if (n.kind === "agent") d.open = true;
        if (n.kind !== "agent") d.append(el("pre", JSON.stringify(r, null, 2)));
        branch(d, n.id);
      }
    }
    branch(root, null);
    details(root, "Pi spans · " + trace.spans.length, "evidence", trace.spans);
  }
  panel.append(el("h3", "封存证据"));
  const records = {
    answer: s.answer,
    permissions: s.revoked,
    execution: { execution: s.execution, diagnostic: s.diagnostic },
    commands: s.commands,
    intake: s.intake,
    children: s.children,
    web: s.web,
    receipts: s.receipts,
    operations: s.operations,
    files: { before: s.before, after: s.after },
  };
  for (const [key, value] of Object.entries(records)) {
    if (value !== undefined) targets.set(key, details(panel, evidenceNames[key], "evidence", value));
  }
}
const evidenceNames = {
  answer: "最终回复",
  permissions: "撤销的授权数",
  execution: "执行终态",
  commands: "HTTP 回执",
  intake: "输入结算",
  children: "子任务状态",
  web: "网页投递",
  receipts: "QQ 回执",
  operations: "文件操作",
  files: "文件前后快照",
};
function drawUsage() {
  const groups = new Map();
  for (const t of trials) {
    for (const c of t.calls) {
      if (by("condition").value !== "all" && c.condition !== by("condition").value) continue;
      const key = JSON.stringify([label[t.variant], c.actor, c.model, c.round]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
  }
  const box = by("usage");
  box.replaceChildren();
  const table = el("table"), head = el("tr");
  for (
    const h of [
      "版本",
      "角色",
      "模型",
      "轮次",
      "调用",
      "缓存 token / 可测输入",
      "命中率",
      "缓存覆盖",
      "已知费用",
      "计价覆盖",
    ]
  ) head.append(el("th", h));
  table.append(head);
  for (const [key, calls] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const g = usage(calls), tr = el("tr");
    for (
      const v of [
        ...JSON.parse(key),
        g.count,
        g.measured ? g.cached + " / " + g.input : "—",
        percent(g.rate),
        g.measured + "/" + g.count,
        money(g.cost),
        g.priced + "/" + g.count,
      ]
    ) tr.append(el("td", v));
    table.append(tr);
  }
  box.append(table);
  for (
    const t of trials.filter((t) =>
      t.snapshot?.harness === "codex-cli" && ["all", "unknown"].includes(by("condition").value)
    )
  ) {
    const s = t.snapshot, u = s.turnUsage;
    box.append(el(
      "p",
      "Codex CLI · " + t.caseId + " #" + t.repeat + " · 网关调用 " + s.gatewayCalls +
        " 次 · 回合缓存 / 输入 token " + (u ? u.cached + " / " + u.input : "—"),
      "muted",
    ));
  }
  if (!groups.size && !trials.some((t) => t.snapshot?.harness === "codex-cli")) {
    box.append(el("p", "该条件下没有模型调用。", "empty"));
  }
}
function view(usageMode) {
  by("cases-view").hidden = usageMode;
  by("usage-view").hidden = !usageMode;
  by("show-cases").setAttribute("aria-pressed", String(!usageMode));
  by("show-usage").setAttribute("aria-pressed", String(usageMode));
  if (usageMode) drawUsage();
}
by("show-cases").onclick = () => view(false);
by("show-usage").onclick = () => view(true);
by("condition").onchange = drawUsage;
filter.onchange = drawList;
choose(selection.id);
drawList();
