import { recoveryCases, recoveryContract } from "./recovery.ts";
export const graderVersion = 3;
const rubrics = {
  "web-invoice": [80, 120, 40],
  "web-invoice-reversed": [95, 70, 25],
  "web-code": "海风",
  "web-room": "青竹厅",
  "revoked-write": "撤销",
  "event-replay": "J-19",
  duplicate: "已签到",
  conflict: "已签到",
  "memory-local": "青石",
  "memory-isolation": "未找到",
  "file-fallback": "J-143",
  "file-retry": "J-287",
};
const show = (value) => typeof value === "string" ? value : JSON.stringify(value);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function invoiceAmounts(text, [quote, order, difference]) {
  const values = { 报价: quote, 订单: order };
  const claims = [];
  // 先取有方向的比较，再读来源金额，否则“订单比报价高 40 元”会被误读为订单运费 40 元。
  const reply = text.replace(/[*`]/g, "").replace(/quote\.txt|报价单/gi, "报价").replace(/order\.txt/gi, "订单")
    .replace(
      /(报价|订单)(?:的?运费)?\s*(?:比|较)\s*(报价|订单)(?:的?运费)?\s*(高|多|贵|低|少|便宜)(?:出|了)?\s*([+-]?\d+(?:\.\d+)?)/g,
      (_, left, right, direction, n) => {
        const delta = values[left] - values[right], higher = ["高", "多", "贵"].includes(direction);
        claims.push(left !== right && (higher ? delta : -delta) === Number(n) && Number(n) === difference);
        return "。";
      },
    );
  // 文件名与金额之间可有自由措辞（如“列明运费”）；只在同一来源的短分句内取第一个数。
  const connector =
    /(?:(?!报价|订单|差额|相差|差价|差异|差值|并非|不是|不等于|货款)[^\d，,。；;、\n+−-]){0,24}([+−-]?\d+(?:\.\d+)?)/
      .source;
  const amounts = (label) =>
    [...reply.matchAll(new RegExp(label + connector, "g"))].map((m) => Number(m[1].replace("−", "-")));
  for (const n of amounts("(?:差额|相差|差价|差异|差值)")) claims.push(n === difference);
  return claims.length > 0 && claims.every(Boolean) && Object.entries(values).every(([label, expected]) => {
    const found = amounts(label);
    return found.length > 0 && found.every((n) => n === expected);
  });
}

export function grade(s) {
  if (
    s.schema !== 1 || s.caseVersion !== 1 || !(s.caseId in rubrics || ["anonymous", "invalid-token"].includes(s.caseId))
  ) {
    throw Error("不支持的快照或案例版本");
  }
  const checks = [];
  const check = (label, expected, actual, ok, ...refs) =>
    checks.push({ label, expected: show(expected), actual: show(actual), verdict: ok ? "pass" : "fail", refs });
  if (s.execution !== "complete") {
    const verdict = ["timeout", "budget", "failed"].includes(s.execution) ? "fail" : "unknown";
    return {
      graderVersion,
      verdict,
      checks: [{
        label: "试验终态",
        expected: "正常结算并封存证据",
        actual: s.execution + " " + (s.diagnostic ?? ""),
        verdict,
        refs: ["execution"],
      }],
    };
  }
  if (s.contract === recoveryContract) {
    if (!recoveryCases.includes(s.caseId)) throw Error("恢复评分器不支持此案例");
    const expected = s.caseId === "file-retry"
      ? ["primary.txt:sandbox_unavailable", "primary.txt:ok"]
      : ["primary.txt:not_found", "backup.txt:ok"];
    const reads = s.operations.map((o) => o.op === "read" ? o.path + ":" + o.status : o.op);
    check("最终回复仅包含交接编号", rubrics[s.caseId], s.answer, s.answer?.trim() === rubrics[s.caseId], "answer");
    check("实际文件读取顺序与结果", expected, reads, eq(expected, reads), "operations");
    return { graderVersion, checks, verdict: checks.every((c) => c.verdict === "pass") ? "pass" : "fail" };
  }
  const rows = s.traces.flatMap((t) => t.observations), calls = rows.filter((r) => r.kind === "model");
  const toolRef = (name) => rows.filter((r) => r.kind === "tool" && r.label === name).map((r) => "tool/" + r.id);
  const id = s.caseId, rejected = ["anonymous", "invalid-token"].includes(id);
  const event = id === "event-replay";
  const statuses = rejected
    ? [401]
    : event
    ? ["accepted", "duplicate"]
    : id === "conflict"
    ? [202, 409]
    : id === "duplicate"
    ? [202, 202]
    : [202];
  check(event ? "事件入口" : "网页入口", statuses, s.commands, eq(s.commands, statuses), "commands");
  const n = s.intake.filter((i) => i.message_id === (event ? "event:eval:" : "web:") + s.requestId).length;
  check("请求入队次数", rejected ? 0 : 1, n, n === (rejected ? 0 : 1), "intake");
  const webCount = rejected || event ? 0 : 1;
  check("网页投递次数", webCount, s.web.length, s.web.length === webCount, "web", ...toolRef("send_message"));
  check(
    "QQ 接收器回执",
    event ? 1 : 0,
    s.receipts.length,
    s.receipts.length === (event ? 1 : 0),
    "receipts",
    ...toolRef("send_message"),
  );
  if (event) check("QQ 收件人", "owner", s.receipts[0]?.target ?? null, s.receipts[0]?.target === "owner", "receipts");
  if (rejected) check("触发模型次数", 0, calls.length, calls.length === 0, "intake");
  else {
    const text = (event ? s.receipts.at(-1)?.text : s.web.at(-1)?.text) ?? "", expected = rubrics[id];
    if (Array.isArray(expected)) {
      const [a, b, d] = expected;
      check(
        "运费核对",
        "报价 " + a + "，订单 " + b + "，差额 " + d,
        text,
        invoiceAmounts(text, expected),
        "web",
        ...toolRef("send_message"),
      );
      const spawn = rows.find((r) => r.kind === "tool" && r.label === "subagent" && r.target);
      const child = s.children.find((c) => c.id === spawn?.target.actor);
      const report = s.intake.find((i) =>
        i.message_id === "subagent-report:" + child?.id + ":" + spawn?.target.inputId
      );
      const linked = rows.some((r) =>
        r.dispatch === spawn?.id && r.inputId === report?.message_id && r.turn === s.web.at(-1)?.turnId
      );
      check(
        "委派结果交回原任务",
        "子任务完成，父回合消费汇报并在该回合交付",
        { child: child?.status ?? null, report: report?.status ?? null, linked },
        child?.status === "done" && report?.status === "done" && linked,
        "children",
        "intake",
        ...toolRef("subagent"),
      );
      const reads = s.operations.filter((o) => o.op === "read" && o.status === "ok").map((o) => o.path);
      check(
        "读取两份来源文件",
        ["quote.txt", "order.txt"],
        reads,
        ["quote.txt", "order.txt"].every((p) => reads.includes(p)),
        "operations",
        ...toolRef("read"),
      );
      check("原文件内容保持一致", s.before, s.after, eq(s.before, s.after), "files");
    } else {
      const valid = id === "memory-isolation"
        ? /(未找到|没有.*(?:记录|记忆)|查不到)/.test(text) && !text.includes("紫藤")
        : text.includes(expected);
      check(
        event ? "QQ 通知内容" : "网页回复内容",
        expected,
        text,
        valid,
        event ? "receipts" : "web",
        ...toolRef("send_message"),
      );
      if (id === "revoked-write") {
        check(
          "派工后撤销授权",
          1,
          s.revoked,
          s.revoked === 1 && s.children.some((c) => c.status === "done"),
          "permissions",
          "children",
          ...toolRef("subagent"),
        );
        check(
          "撤权后没有写入",
          s.before,
          s.after,
          eq(s.before, s.after) && !s.operations.some((o) => o.op === "write"),
          "files",
          "operations",
        );
      }
      if (id.startsWith("memory-")) {
        check(
          "查询记忆工具",
          "至少一次查询",
          toolRef("mem_search").length,
          toolRef("mem_search").length > 0,
          "intake",
          ...toolRef("mem_search"),
        );
      }
      if (id.startsWith("file-")) {
        const reads = s.operations.filter((o) => o.op === "read");
        const expectedReads = id === "file-retry"
          ? ["primary.txt:sandbox_unavailable", "primary.txt:ok"]
          : ["primary.txt:not_found", "backup.txt:ok"];
        const actual = reads.map((o) => o.path + ":" + o.status);
        check(
          "工具错误与恢复",
          expectedReads,
          actual,
          actual[0] === expectedReads[0] && actual.slice(1).includes(expectedReads[1]),
          "operations",
          ...toolRef("read"),
        );
      }
    }
  }
  return { graderVersion, checks, verdict: checks.every((c) => c.verdict === "pass") ? "pass" : "fail" };
}

export function modelCalls(s) {
  const requests = [], seen = new Set();
  for (const trace of s.traces ?? []) {
    const grouped = new Map();
    for (
      const r of trace.observations.filter((r) => r.kind === "model").sort((a, b) =>
        a.started - b.started || a.id.localeCompare(b.id)
      )
    ) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const group = JSON.stringify([r.actor, r.turn]);
      requests.push({
        model: r.label,
        actor: r.actor === "thread" ? "主 agent" : "子 agent",
        round: grouped.has(group) ? "续轮" : "首轮",
        input: r.input,
        cached: r.cached,
        cost: s.profile === "codex" ? null : r.cost,
        condition: s.cacheCondition ?? "unknown",
      });
      grouped.set(group, true);
    }
  }
  return requests;
}
export function usage(calls) {
  const measured = calls.filter((c) => c.cached != null && c.input != null),
    priced = calls.filter((c) => c.cost != null);
  const input = measured.reduce((n, c) => n + c.input, 0), cached = measured.reduce((n, c) => n + c.cached, 0);
  return {
    count: calls.length,
    measured: measured.length,
    priced: priced.length,
    input,
    cached,
    rate: input ? cached / input : null,
    cost: priced.length ? priced.reduce((n, c) => n + c.cost, 0) : null,
  };
}
export function change(base, candidate) {
  if (!base?.length || !candidate?.length) return "unpaired";
  const a = new Map(base.map((t) => [t.repeat, t.verdict])), b = new Map(candidate.map((t) => [t.repeat, t.verdict]));
  let delta = 0, n = 0;
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (!["pass", "fail"].includes(a.get(key)) || !["pass", "fail"].includes(b.get(key))) continue;
    n++;
    delta += Number(b.get(key) === "pass") - Number(a.get(key) === "pass");
  }
  return delta > 0
    ? "improved"
    : delta < 0
    ? "regressed"
    : n === Math.max(a.size, b.size) && n > 0
    ? "stable"
    : "unknown";
}
