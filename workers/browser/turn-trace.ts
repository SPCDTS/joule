import { readApi } from "./api";
import { $, btn, dlg, el } from "./dom";
import { cs, runtimeHooks } from "./state";
import { G, type TraceObservation, type TurnTrace } from "./types";
import { cacheRate, formatUsd, lazyBlock, messageContent, percent, structuredPart, textPart, toolPayload } from "./usage";
import { bjTime, duration, fail, nf, pill, statuses, threadLabel } from "./utils";

export type TraceNode = {
  id: string; parent?: string; title: string; kind: "agent" | "model" | "tool" | "turn";
  start: number; end: number | null; row?: TraceObservation; children?: TraceObservation[];
};

const ABNORMAL = new Set(["error", "failed", "aborted", "interrupted"]), DOUBLE_ATTRS = new Set(["joule.cost_usd", "cost.total"]);

const SUBAGENT_REPORT_RE = /^subagent-report:([0-9a-f-]{36}):(.+)$/;

function reportKeyOf(r: TraceObservation): string {
  return r.dispatch.startsWith("subagent-report:") ? r.dispatch : r.inputId;
}

function agentNodeTitle(r: TraceObservation): string {
  if (r.actor !== "thread") return "子 agent · " + r.actor.slice(0, 8);
  if (!r.dispatch) return "主 agent";
  const suffix = SUBAGENT_REPORT_RE.exec(reportKeyOf(r))?.[2] ?? "";
  if (suffix.startsWith("timeout@")) return "主 agent · 报告回合（超时）";
  if (suffix.startsWith("watch-progress@")) return "主 agent · 报告回合（进度巡检）";
  if (suffix.startsWith("watch-stall@")) return "主 agent · 报告回合（停滞告警）";
  if (suffix.startsWith("watch-sync@")) return "主 agent · 报告回合（状态同步）";
  return "主 agent · 报告回合";
}

export function buildTraceNodes(rows: readonly TraceObservation[]): Map<string, TraceNode> {
  const nodes = new Map<string, TraceNode>(), calls = new Map<string, string>();
  const group = (r: TraceObservation) => r.actor === "thread" && r.dispatch ? JSON.stringify([r.actor, r.turn, r.dispatch]) : JSON.stringify([r.actor, r.turn]);
  const callKey = (r: TraceObservation, id: string) => JSON.stringify([r.actor, r.turn, id]);
  const inputs = new Map<string, string>(), childGroups = new Map<string, { id: string; start: number }[]>(), dispatchTools = new Map<string, string>();
  for (const r of rows) {
    if (r.kind === "tool" && r.callId) calls.set(callKey(r, r.callId), "tool/" + r.id);
    if (r.kind === "model") for (const id of r.calls) calls.set("model/" + callKey(r, id), "model/" + r.id);
    if (r.kind === "tool" && r.dispatchActor) dispatchTools.set(r.dispatchActor, "tool/" + r.id);
    if (r.actor !== "thread") {
      const g = group(r);
      inputs.set("subagent-report:" + r.actor + ":" + r.inputId, g);
      const list = childGroups.get(r.actor) ?? [];
      const existing = list.find(x => x.id === g);
      if (existing) existing.start = Math.min(existing.start, r.started);
      else list.push({ id: g, start: r.started });
      childGroups.set(r.actor, list);
    }
  }
  const matchChildGroup = (actor: string, started: number): string | undefined => {
    const list = childGroups.get(actor);
    if (!list?.length) return undefined;
    let best: { id: string; start: number } | undefined;
    for (const item of list) if (item.start <= started && (!best || item.start > best.start)) best = item;
    return (best ?? list[0]!).id;
  };
  for (const r of rows) {
    const g = group(r), exists = nodes.get(g);
    let parent: string | undefined;
    if (r.dispatch) {
      if (r.actor === "thread") {
        const key = reportKeyOf(r), parsed = SUBAGENT_REPORT_RE.exec(key);
        parent = inputs.get(key) ?? (parsed ? matchChildGroup(parsed[1]!, r.started) ?? dispatchTools.get(parsed[1]!) : undefined);
      } else {
        parent = "tool/" + r.dispatch;
      }
      if (parent === g) parent = undefined;
    }
    if (exists) {
      exists.start = Math.min(exists.start, r.started);
      exists.end = exists.end === null || r.ended === null ? null : Math.max(exists.end, r.ended);
      if (parent) exists.parent = parent;
      exists.children!.push(r);
    } else {
      nodes.set(g, {
        id: g, parent, kind: "agent", start: r.started, end: r.ended, row: r, children: [r],
        title: agentNodeTitle(r),
      });
    }
    const nodeParent = r.kind === "tool" ? ((r.parentCall ? calls.get(callKey(r, r.parentCall)) : undefined) ?? (r.callId ? calls.get("model/" + callKey(r, r.callId)) : undefined)) : undefined;
    const id = r.kind + "/" + r.id;
    nodes.set(id, { id, parent: nodeParent ?? g, title: r.kind === "turn" ? "回合结算 · " + r.label : r.label, kind: r.kind, start: r.started, end: r.ended, row: r });
  }
  return nodes;
}

const issueLabel = (r: Pick<TraceObservation, "kind" | "status">) =>
  r.status === "interrupted" ? "采集未完成" : r.status === "aborted" ? "已取消" : r.status === "error" || r.status === "failed" ? (r.kind === "turn" ? "结算失败" : "调用失败") : "";

async function hexId(parts: string[], bytes: number) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(hash).slice(0, bytes), b => b.toString(16).padStart(2, "0")).join("");
}

function otlpAttrs(values: Record<string, string | number | boolean | null | undefined>) {
  return Object.entries(values).flatMap(([key, v]) => v == null ? [] : [{
    key,
    value: typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v }
      : !DOUBLE_ATTRS.has(key) && Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v },
  }]);
}

export async function exportTurnOtlp(trace: TurnTrace) {
  const nodes = buildTraceNodes(trace.observations), traceId = await hexId([trace.thread, trace.turnId], 16), rootId = await hexId([traceId, "root"], 8);
  const ids = new Map<string, string>(); for (const n of nodes.values()) ids.set(n.id, await hexId([traceId, n.id], 8));
  const ns = (ms: number) => String(BigInt(Math.trunc(ms)) * 1000000n), endMs = trace.last || trace.started || Date.now();
  const spans = [...nodes.values()].map(n => {
    const r = n.row!, isModel = n.kind === "model", op = n.kind === "agent" ? "invoke_agent" : isModel ? "chat" : n.kind === "tool" ? "execute_tool" : undefined;
    const sep = r.label.indexOf("/"), groupRows = n.kind === "agent" ? (n.children ?? [r]) : [r];
    const failed = groupRows.find(c => ABNORMAL.has(c.status)), open = groupRows.some(c => c.ended === null);
    const st = n.kind === "agent" ? (failed ? { code: 2, ...(failed.error ? { message: failed.error } : { message: failed.status }) } : open || n.end === null ? { code: 0 } : { code: 1 })
      : n.end === null ? { code: 0 } : ABNORMAL.has(r.status) ? { code: 2, message: r.error || r.status } : { code: 1 };
    return {
      traceId, spanId: ids.get(n.id)!, parentSpanId: n.parent && ids.has(n.parent) ? ids.get(n.parent)! : rootId,
      name: op ? `${op} ${n.title}` : n.title, kind: isModel ? 3 : 1,
      startTimeUnixNano: ns(n.start), endTimeUnixNano: ns(n.end ?? endMs), status: st,
      attributes: otlpAttrs({
        "gen_ai.operation.name": op,
        "gen_ai.agent.id": r.actor === "thread" ? trace.thread : `${trace.thread}/${r.actor}`,
        "gen_ai.provider.name": isModel && sep > 0 ? r.label.slice(0, sep) : undefined,
        "gen_ai.request.model": isModel ? (sep > 0 ? r.label.slice(sep + 1) : r.label) : undefined,
        "gen_ai.tool.name": n.kind === "tool" ? r.label : undefined,
        "gen_ai.tool.call.id": n.kind === "tool" ? r.callId : undefined,
        "gen_ai.usage.input_tokens": isModel ? r.input : undefined,
        "gen_ai.usage.output_tokens": isModel ? r.output : undefined,
        "gen_ai.usage.cache_read.input_tokens": isModel ? r.cached : undefined,
        "joule.cost_usd": isModel ? r.cost : undefined,
        "joule.status": r.status,
      }),
    };
  });
  return {
    resourceSpans: [{
      resource: { attributes: otlpAttrs({ "service.name": "joule", "gen_ai.conversation.id": trace.thread, "joule.turn.id": trace.turnId }) },
      scopeSpans: [{
        scope: { name: "joule.requests" },
        spans: [{
          traceId, spanId: rootId, name: "turn " + trace.turnId, kind: 2,
          startTimeUnixNano: ns(trace.started || endMs), endTimeUnixNano: ns(endMs),
          status: trace.failures ? { code: 2, message: `${trace.failures} failed` } : trace.running ? { code: 0 } : { code: 1 },
          attributes: otlpAttrs({ "joule.requests": trace.requests, "joule.tools": trace.tools, "joule.children": trace.children }),
        }, ...spans],
      }],
    }],
  };
}

let traceVersion = 0, inspectVersion = 0, onlyIssues = false, activeTrace: TurnTrace | null = null, activeParams: { thread: string; turnId: string; focusId?: string } | null = null;
const kpi = (label: string, value: string) => el("span", { className: "muted small" }, [label + " ", el("strong", { className: "mono", style: "color:var(--ink)", text: value })]);

function renderSummary(trace: TurnTrace) {
  const statusPill = trace.failures ? pill(`${trace.failures} 项异常`, "bad") : trace.running ? pill(`${trace.running} 进行中`, "warn") : pill("完成", "ok");
  const totalMs = trace.started && trace.last >= trace.started ? duration(trace.last - trace.started) : "—";
  const cacheStr = trace.cacheInput ? percent(trace.cached! / trace.cacheInput) : "—";
  const parts: (Node | string)[] = [
    statusPill, kpi("总耗时", totalMs), kpi("模型", `${trace.requests} 次`), kpi("工具", `${trace.tools} 次`),
    kpi("子 agent", `${trace.children}`), kpi("Token", `${nf(trace.input)} / ${nf(trace.output)}`), kpi("缓存命中", cacheStr),
  ];
  if ((trace.cost ?? 0) > 0) parts.push(kpi("费用", formatUsd(trace.cost!)));
  if (trace.truncated) parts.push(el("span", { className: "muted small", text: `（仅展示前 ${trace.observations.length} 个节点）` }));
  $("trace-summary").replaceChildren(...parts);
}

function appendThreadTurnActions(host: HTMLElement, thread: string, turn: string) {
  if (!turn.startsWith("turn:")) return;
  const actions: HTMLElement[] = [
    el("button", {
      type: "button", className: "btn compact", text: "定位到对话回合",
      onclick: () => {
        dlg("turn-trace-dialog").close();
        runtimeHooks.chooseChat?.(thread, turn);
        if (cs.view !== "chat") runtimeHooks.consoleView?.("chat");
      },
    }),
  ];
  if (activeTrace && turn !== activeTrace.turnId) {
    actions.push(el("button", {
      type: "button", className: "btn compact", text: "查看该回合轨迹",
      onclick: () => { void openTurnTrace(thread, turn); },
    }));
  }
  host.append(el("div", { className: "row" }, actions));
}

async function inspectNode(node: TraceNode, thread: string) {
  const ver = ++inspectVersion, epoch = cs.epoch, host = $("trace-inspect"), r = node.row!;
  const header = el("div", { className: "stack flat-stack" }, [
    el("div", { className: "row" }, [
      pill(issueLabel(r) || statuses[r.status] || r.status, ABNORMAL.has(r.status) ? "bad" : r.status === "running" ? "warn" : "ok"),
      el("span", { className: "mono small muted", text: [node.kind === "agent" ? r.turn : node.title, r.actor === "thread" ? "主会话" : "子 agent " + r.actor.slice(0, 6), bjTime(r.started)].join(" · ") }),
    ]),
  ]);
  if (node.kind === "agent") {
    const rows = node.children ?? [r], reqs = rows.filter(x => x.kind === "model").length, tools = rows.filter(x => x.kind === "tool").length;
    header.append(el("div", { className: "detail-stats" }, [
      ["模型请求", `${reqs} 次`], ["工具调用", `${tools} 次`], ["总耗时", node.end === null ? "进行中" : duration(Math.max(0, node.end - node.start))], ["输入 ID", r.inputId || "—"],
    ].map(([k, v]) => el("div", { className: "metric-label" }, [k, el("strong", { text: v })]))));
    if (r.actor !== "thread") {
      header.append(el("div", { className: "row" }, [
        el("button", { type: "button", className: "btn compact", text: "查看子 agent 对话", onclick: () => { dlg("turn-trace-dialog").close(); runtimeHooks.chooseSubagent?.(thread, r.actor, ""); } }),
        el("button", { type: "button", className: "btn compact", text: "按此子 agent 筛选请求", onclick: () => { dlg("turn-trace-dialog").close(); runtimeHooks.openUsage?.({ thread, purpose: "subagent", actor: r.actor, label: "子 agent " + r.actor.slice(0, 6) }); } }),
      ]));
    } else {
      appendThreadTurnActions(header, thread, r.turn);
    }
    host.replaceChildren(header); return;
  }
  if (node.kind === "turn") {
    const t = r.timing;
    header.append(t ? el("div", { className: "detail-stats" }, [
      ["总耗时", node.end === null ? "进行中" : duration(Math.max(0, node.end - node.start))],
      ["排队等待", duration(t.queue)], ["首条可见", duration(t.firstVisible)], ["出站投递", duration(t.delivery)],
    ].map(([k, v]) => el("div", { className: "metric-label" }, [k, el("strong", { text: v })]))) : el("p", { className: "muted small", text: "无详细排队耗时" }));
    if (r.actor === "thread") appendThreadTurnActions(header, thread, r.turn);
    host.replaceChildren(header); return;
  }
  if (node.kind === "tool") {
    header.append(el("p", { className: "mono small muted", text: `调用 ID：${r.callId || r.id} · 耗时 ${r.ended === null ? "进行中" : duration(Math.max(0, r.ended - r.started))}` }));
    const body = el("div", { className: "stack flat-stack" }, [el("p", { className: "muted small", text: "正在读取工具详情…" })]);
    host.replaceChildren(header, body);
    try {
      const tool = await readApi(G.toolDetail, "GET", "/admin/tools/" + encodeURIComponent(r.id));
      if (ver !== inspectVersion || epoch !== cs.epoch) return;
      body.replaceChildren(toolPayload(tool));
    } catch { if (ver === inspectVersion) body.replaceChildren(el("p", { className: "context-note", text: "工具详情读取失败或已过期清理。" })); }
    return;
  }
  header.append(el("div", { className: "detail-stats" }, [
    ["输入 / 输出", `${nf(r.input)} / ${nf(r.output)}`], ["缓存读 / 命中", `${nf(r.cached)} (${percent(cacheRate({ cacheRead: r.cached, inputTokens: r.input }))})`],
    ["首事件 / 调度等待", `${duration(r.firstEvent)} / ${duration(r.alarmWait)}`], ["模型耗时", r.ended === null ? "进行中" : duration(Math.max(0, r.ended - r.started))],
  ].map(([k, v]) => el("div", { className: "metric-label" }, [k, el("strong", { text: v })]))));
  if (r.error) header.append(el("pre", { className: "context-note", text: r.error }));
  const body = el("div", { className: "stack flat-stack" }, [el("p", { className: "muted small", text: "正在读取模型上下文与输出…" })]);
  host.replaceChildren(header, body);
  try {
    const d = await readApi(G.requestDetail, "GET", "/admin/requests/" + encodeURIComponent(r.id));
    if (ver !== inspectVersion || epoch !== cs.epoch) return;
    const detailNodes: Node[] = [
      d.response ? lazyBlock("模型输出正文（" + nf(d.response.chars ?? d.response.text.length) + " 字符）", () => messageContent(d.response!), true)
        : el("p", { className: "context-note", text: r.status === "running" ? "模型仍在生成中。" : "本次模型输出未保留。" }),
    ];
    if (d.detailAvailable && d.context) {
      const paired = new Map(d.context.messages.filter(m => m.toolCallId).map(m => [m.toolCallId!, m]));
      detailNodes.push(
        el("p", { className: "muted small", text: `上下文：系统 ${nf(d.context.chars.system)} 字 · 消息 ${d.context.messageCount} 条 (${nf(d.context.chars.messages)} 字) · 工具 ${d.context.toolCount} 个` }),
        lazyBlock("系统提示 (System Prompt)", () => textPart(d.context!.system)),
        lazyBlock(`上下文消息 (${d.context.messages.length} 条)`, () => el("div", { className: "stack flat-stack" }, d.context!.messages.map((m, idx) => lazyBlock(`${idx + 1}. ${m.toolName || m.role}`, () => messageContent(m, paired))))),
        lazyBlock(`工具定义 (${d.context.tools.length} 个)`, () => el("div", { className: "stack flat-stack" }, d.context!.tools.map(t => lazyBlock(t.name, () => structuredPart(t))))),
      );
    } else detailNodes.push(el("p", { className: "context-note", text: "上下文快照已清理，请求元数据与工具记录仍可查看。" }));
    detailNodes.push(lazyBlock("原始请求快照 (JSON)", () => el("pre", { text: JSON.stringify(d, null, 2) })));
    body.replaceChildren(...detailNodes);
  } catch { if (ver === inspectVersion) body.replaceChildren(el("p", { className: "context-note", text: "请求详情读取失败或已过期清理。" })); }
}

function renderTraceTree(trace: TurnTrace, focusId?: string) {
  const treeEl = $("trace-tree"), inspectEl = $("trace-inspect"), nodes = buildTraceNodes(trace.observations);
  $("trace-tree-heading").textContent = onlyIssues ? "异常调用链" : "调用树";
  treeEl.replaceChildren(); inspectEl.replaceChildren();
  if (!trace.observations.length) {
    $("trace-scale").textContent = "";
    treeEl.append(el("div", { className: "empty-state", text: "该回合暂无模型或工具追踪记录（可能已过期或尚未触发模型）" }));
    return;
  }
  const keep = onlyIssues ? new Set<string>() : null;
  if (keep) {
    for (const n of nodes.values()) if (n.kind !== "agent" && n.row && issueLabel(n.row)) {
      let cur: TraceNode | undefined = n;
      while (cur && !keep.has(cur.id)) { keep.add(cur.id); cur = cur.parent ? nodes.get(cur.parent) : undefined; }
    }
    if (!keep.size) { $("trace-scale").textContent = ""; treeEl.append(el("div", { className: "empty-state", text: "该回合没有异常记录" })); return; }
  }
  const children = new Map<string, TraceNode[]>();
  for (const n of nodes.values()) {
    if (keep && !keep.has(n.id)) continue;
    const p = n.parent && nodes.has(n.parent) && (!keep || keep.has(n.parent)) ? n.parent : "";
    const list = children.get(p) ?? []; list.push(n); children.set(p, list);
  }
  const earliest = trace.started, latest = Math.max(earliest + 1, trace.last, ...trace.observations.map(o => o.ended ?? o.started)), spanWidth = Math.max(1, latest - earliest);
  $("trace-scale").textContent = "0 ───── " + duration(latest - earliest);

  const buttons: { btn: HTMLButtonElement; node: TraceNode }[] = [], seen = new Set<string>();
  const select = (rowBtn: HTMLButtonElement, node: TraceNode) => {
    treeEl.querySelector('[aria-current="true"]')?.removeAttribute("aria-current");
    rowBtn.setAttribute("aria-current", "true");
    void inspectNode(node, trace.thread);
  };
  const draw = (node: TraceNode, depth: number) => {
    if (seen.has(node.id)) return; seen.add(node.id);
    const bar = el("span", { className: "execution-bar" });
    bar.style.marginLeft = Math.min(99, (100 * (node.start - earliest)) / spanWidth) + "%";
    bar.style.width = Math.max(0.8, (100 * ((node.end ?? latest) - node.start)) / spanWidth) + "%";
    const obs = node.kind !== "agent" ? node.row : undefined, issue = obs ? issueLabel(obs) : "";
    const label = el("span", { className: "execution-node-label" }, [
      el("span", { className: "execution-node-title", text: node.title }),
      issue ? el("span", { className: "execution-issue", text: issue }) : null,
    ]);
    label.style.paddingInlineStart = `min(${Math.min(7, depth) * 12}px, 15%)`;
    const rowBtn = el("button", {
      type: "button", className: "execution-node " + node.kind, title: node.title,
      ...(obs ? { "data-obs": obs.id } : {}), ...(issue && obs ? { "data-issue": obs.status } : {}),
    }, [label, el("span", { className: "execution-track" }, [bar]), el("small", { text: node.end === null ? "进行中" : duration(Math.max(0, node.end - node.start)) })]);
    rowBtn.onclick = () => select(rowBtn, node);
    buttons.push({ btn: rowBtn, node }); treeEl.append(rowBtn);
    for (const child of children.get(node.id) ?? []) draw(child, depth + 1);
  };
  for (const n of children.get("") ?? []) draw(n, 0);
  for (const n of nodes.values()) if (!keep || keep.has(n.id)) draw(n, 0);

  const initial = (focusId ? buttons.find(x => x.node.row?.id === focusId) : undefined)
    ?? buttons.find(x => x.node.kind !== "agent" && x.node.row && issueLabel(x.node.row))
    ?? buttons.find(x => x.node.kind === "model") ?? buttons[0];
  if (initial) select(initial.btn, initial.node);
}

export async function openTurnTrace(thread: string, turnId: string, focusId?: string) {
  const version = ++traceVersion, epoch = cs.epoch;
  inspectVersion++;
  activeParams = { thread, turnId, focusId }; activeTrace = null;
  onlyIssues = false; $("trace-issues-only").setAttribute("aria-pressed", "false");
  btn("trace-export").disabled = true;
  $("trace-title").textContent = "执行轨迹 · " + threadLabel(thread);
  $("trace-meta").textContent = turnId;
  $("trace-summary").replaceChildren(el("span", { className: "muted small", text: "正在加载执行轨迹…" }));
  $("trace-tree").replaceChildren(); $("trace-inspect").replaceChildren(); $("trace-scale").textContent = "";
  const dialog = dlg("turn-trace-dialog"); if (!dialog.open) dialog.showModal();
  try {
    const trace = await readApi(G.turnTrace, "GET", "/admin/threads/" + encodeURIComponent(thread) + "/trace?turn=" + encodeURIComponent(turnId));
    if (version !== traceVersion || epoch !== cs.epoch || !dialog.open) return;
    activeTrace = trace; btn("trace-export").disabled = !trace.observations.length;
    renderSummary(trace); renderTraceTree(trace, focusId);
  } catch (error) {
    if (version !== traceVersion) return;
    $("trace-summary").replaceChildren(el("span", { className: "muted small", text: "执行轨迹加载失败，请点击刷新重试。" }));
    fail(error);
  }
}

export function initTurnTrace() {
  const dialog = dlg("turn-trace-dialog");
  $("trace-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { traceVersion++; inspectVersion++; activeTrace = null; });
  $("trace-refresh").addEventListener("click", () => { if (activeParams) void openTurnTrace(activeParams.thread, activeParams.turnId, activeParams.focusId); });
  $("trace-issues-only").addEventListener("click", () => {
    onlyIssues = !onlyIssues;
    $("trace-issues-only").setAttribute("aria-pressed", String(onlyIssues));
    if (activeTrace) renderTraceTree(activeTrace);
  });
  $("trace-tree").addEventListener("keydown", e => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...$("trace-tree").querySelectorAll<HTMLButtonElement>(".execution-node")], cur = document.activeElement instanceof HTMLButtonElement ? rows.indexOf(document.activeElement) : -1;
    if (cur < 0) return;
    const next = rows[cur + (e.key === "ArrowDown" ? 1 : -1)];
    if (next) { e.preventDefault(); next.focus(); next.click(); }
  });
  $("trace-export").addEventListener("click", async () => {
    if (!activeTrace) return;
    const exportBtn = btn("trace-export"); exportBtn.disabled = true; exportBtn.textContent = "正在导出…";
    try {
      const packet = await exportTurnOtlp(activeTrace), url = URL.createObjectURL(new Blob([JSON.stringify(packet, null, 2)], { type: "application/json" }));
      const a = document.createElement("a"); a.href = url; a.download = "turn-trace-" + activeTrace.turnId.replace(/[^A-Za-z0-9_-]+/g, "-").slice(-16) + ".json";
      a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { fail(error); }
    finally { exportBtn.disabled = !activeTrace?.observations.length; exportBtn.textContent = "导出 OTLP JSON"; }
  });
}

Object.assign(runtimeHooks, { openTurnTrace });
