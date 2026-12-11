import { ADMIN_PAGE_SIZE } from "../src/shared/page-size";
import { readApi, readToken } from "./api";
import { $, btn, dlg, el, input, sel, svgEl } from "./dom";
import { isLiveConnected } from "./live";
import { countUp } from "./motion";
import { cs, runtimeHooks } from "./state";
import { G, type MessagePart, type RequestDetail, type RequestRecord, type TextPart, type ToolDetail, type Usage } from "./types";
import { bjTime, compact, duration, fail, nf, purposes, requestPill, statuses, threadLabel, time } from "./utils";

export const cacheRate = (r: Pick<RequestRecord, "cacheRead" | "inputTokens">) => typeof r.cacheRead === "number" && typeof r.inputTokens === "number" && r.inputTokens > 0 ? r.cacheRead / r.inputTokens : null;
export const percent = (n: number | null | undefined) => typeof n === "number" ? (n * 100).toFixed(1) + "%" : "—";
export const formatUsd = (cost: number) => "$" + cost.toLocaleString("en-US", cost >= 1 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { minimumFractionDigits: 2, maximumFractionDigits: 4 });

export function lazyBlock(label: string, build: () => Node, open = false, className = "") {
  const body = el("div", { className: "message-block-content" }), details = el("details", { className: "message-block " + className }, [el("summary", { text: label }), body]);
  let built = false;
  const fill = () => { if (details.open && !built) { built = true; body.append(build()); } };
  details.addEventListener("toggle", fill);
  if (open) { details.open = true; fill(); }
  return details;
}
export const textPart = (part: TextPart | undefined) => el("div", {}, [part?.truncated ? el("p", { className: "muted small", text: "内容已截断" }) : null, el("pre", { text: part?.text || "（未保留正文）" })]);
function jsonValue(value: unknown): HTMLElement {
  if (value === null || typeof value !== "object") return el("span", { text: value === null ? "null" : String(value) });
  return el("dl", { className: "json-fields" }, Object.entries(value).map(([k, v]) => el("div", {}, [el("dt", { text: k }), el("dd", {}, [v !== null && typeof v === "object" ? lazyBlock(Array.isArray(v) ? v.length + " 项" : "展开字段", () => jsonValue(v)) : jsonValue(v)])])));
}
export function structuredPart(part: TextPart | undefined) {
  if (!part) return textPart(part);
  const c = el("div"); let data: unknown; try { data = JSON.parse(part.text); } catch {}
  c.append(data !== undefined ? jsonValue(data) : el("p", { className: "message-text", text: part.text || "（空）" }));
  if (part.truncated) c.append(el("p", { className: "muted small", text: "内容已截断" }));
  return c;
}
export function toolPayload(tool: ToolDetail) {
  let args = structuredPart(tool.arguments);
  if (tool.name === "codemode" && tool.arguments && !tool.arguments.truncated) {
    try { const v = JSON.parse(tool.arguments.text) as Record<string, unknown> | null; if (v && typeof v.code === "string") args = el("div", {}, [el("pre", { className: "tool-source", text: v.code }), lazyBlock("完整调用参数", () => structuredPart(tool.arguments))]); } catch {}
  }
  return el("div", {}, [
    el("div", { className: "tool-pair" }, [
      el("div", {}, [el("h4", { text: "调用参数" }), args]),
      el("div", {}, [el("h4", { text: "返回结果 · " + (statuses[tool.status] || tool.status) }), tool.detailAvailable === false ? el("p", { text: "结果正文已清理，执行状态仍可查看。" }) : tool.result ? structuredPart(tool.result) : el("p", { className: "muted small", text: tool.status === "running" ? "工具执行中…" : "未采集到结果正文" })]),
    ]),
    tool.structuredResult ? el("section", {}, [el("h4", { text: "结构化结果 · 返回给脚本" }), structuredPart(tool.structuredResult)]) : null,
    lazyBlock("原始字段", () => el("pre", { text: JSON.stringify({ arguments: tool.arguments, result: tool.result, structuredResult: tool.structuredResult }, null, 2) })),
  ]);
}
export function messageContent(part: MessagePart, paired?: ReadonlyMap<string, MessagePart>): HTMLElement {
  if (!part.blocks?.length) return structuredPart(part);
  return el("div", {}, part.blocks.map(b => {
    const text = part.text.slice(b.start, b.end);
    if (b.kind === "image") return el("div", { className: "result-image", text: "图片内容已传给模型；快照不保存图片二进制。" });
    if (b.kind === "thinking") return el("p", { className: "muted small", text: "推理内容未保留" });
    if (b.kind !== "toolCall") return el("p", { className: "message-text", text });
    let call: Record<string, unknown> | null = null; try { const p = JSON.parse(text); if (p && typeof p === "object") call = p as Record<string, unknown>; } catch {}
    const res = b.id ? paired?.get(b.id) : undefined;
    return lazyBlock((b.name || "工具调用") + (res ? " · 调用与结果" : " · 调用参数"), () => el("div", {}, [el("div", { className: "tool-pair" }, [
      el("div", {}, [el("h4", { text: "assistant / tool call" }), call && "arguments" in call ? jsonValue(call.arguments) : textPart({ text })]),
      el("div", {}, [el("h4", { text: "tool / result" }), res ? messageContent(res) : el("p", { className: "muted small", text: "本次输入中尚无配对结果" })]),
    ])]), true);
  }));
}
export function choices(id: string, values: (string | { key: string; name?: string })[], first: string) {
  const node = sel(id), selected = node.value;
  node.replaceChildren(el("option", { value: "", text: first }), ...values.map(v => el("option", { value: typeof v === "string" ? v : v.key, text: typeof v === "string" ? v : v.name || v.key })));
  node.value = values.some(v => (typeof v === "string" ? v : v.key) === selected) ? selected : "";
}
export function scheduleUsagePoll() {
  clearTimeout(cs.timer); cs.timer = undefined;
  if (!document.hidden && readToken() && cs.view === "usage" && cs.requestActive) cs.timer = setTimeout(() => { cs.until = Date.now(); void loadUsage().catch(fail); }, isLiveConnected() ? 15_000 : 5_000);
}
function usageParams() {
  const p = new URLSearchParams({ since: String(cs.until - Number(sel("req-range").value) * 3600000), until: String(cs.until) });
  for (const [k, id] of [["thread", "req-thread"], ["model", "req-model"], ["status", "req-status"], ["purpose", "req-purpose"]] as const) if (input(id).value) p.set(k, input(id).value);
  if (reqActor) p.set("actor", reqActor);
  return p;
}
export function drawTokens(u: Usage, since: number, until: number, fx = false) {
  const svg = $("token-chart"); svg.replaceChildren(); svg.classList.toggle("fx-grow", fx); cs.chart = { u, since, until };
  const map = new Map(u.series.map(x => [x.at, x])), bins = [], step = u.bucket;
  for (let at = Math.floor((since + 28800000) / step) * step - 28800000; at <= until; at += step) bins.push(map.get(at) || { at, inputTokens: 0, outputTokens: 0 });
  const max = Math.max(3, ...bins.map(x => x.inputTokens + x.outputTokens)), left = 48, top = 12, width = Math.max(230, svg.clientWidth - 64), height = 160;
  svg.setAttribute("viewBox", "0 0 " + (width + 64) + " 210");
  for (let i = 0; i < 4; i++) {
    const y = top + height - height * i / 3;
    svg.append(svgEl("line", { x1: left, x2: left + width, y1: y, y2: y, stroke: "var(--border)" }), svgEl("text", { x: left - 9, y: y + 4, "text-anchor": "end" }, compact(Math.round(max * i / 3))));
  }
  const cell = width / bins.length, bw = Math.max(2, Math.min(23, cell * 0.65));
  bins.forEach((b, i) => {
    const x = left + i * cell + (cell - bw) / 2, ih = b.inputTokens / max * height, rawOh = b.outputTokens / max * height, oh = b.outputTokens > 0 ? Math.max(3, rawOh) : 0, oy = Math.max(top, top + height - ih - oh);
    svg.append(svgEl("g", { style: "--fx-i:" + i }, [svgEl("title", {}, bjTime(b.at) + " 输入 " + nf(b.inputTokens) + " / 输出 " + nf(b.outputTokens)), svgEl("rect", { x, y: top + height - ih, width: bw, height: ih, fill: "var(--chart-input)", rx: 2 }), svgEl("rect", { x, y: oy, width: bw, height: oh, fill: "var(--chart-output)", rx: 2 })]));
    if (i % Math.max(1, Math.ceil(bins.length / (width < 400 ? 3 : 6))) === 0) svg.append(svgEl("text", { x: x + bw / 2, y: 199, "text-anchor": "middle" }, step === 3600000 ? bjTime(b.at).slice(-5) : bjTime(b.at).slice(0, 5)));
  });
  if (!u.summary.measured) svg.append(svgEl("text", { x: left + width / 2, y: 85, "text-anchor": "middle" }, "暂无已返回的 token 用量"));
  $("chart-note").textContent = "北京时间 · " + (step === 3600000 ? "每小时" : "每天") + "汇总 · " + (u.summary.requests - u.summary.measured) + " 条请求未返回用量";
}

let modelsExpanded = false, reqCursor: number | undefined, reqHistory: (number | undefined)[] = [], reqActor = "", reqActorLabel = "";
const detailCache = new Map<string, RequestDetail>();
function syncActorScope() {
  $("req-actor-scope").hidden = !reqActor;
  $("req-actor-label").textContent = reqActor ? (reqActorLabel || "子 agent " + reqActor.slice(0, 6)) : "";
}
function syncRequestChrome() {
  const range = sel("req-range").value;
  for (const b of document.querySelectorAll<HTMLButtonElement>(".seg-btn[data-range]")) {
    b.setAttribute("aria-pressed", b.dataset.range === range ? "true" : "false");
  }
  const chips: HTMLElement[] = [];
  const selectFilters: readonly [string, string][] = [["req-thread", "会话"], ["req-model", "模型"], ["req-purpose", "用途"], ["req-status", "状态"]];
  for (const [id, label] of selectFilters) {
    const s = sel(id);
    if (!s.value) continue;
    const optText = s.selectedOptions?.[0]?.textContent || [...s.options].find(o => o.value === s.value)?.textContent || s.value;
    chips.push(el("button", {
      type: "button",
      className: "filter-chip",
      text: `${label}：${optText} ×`,
      "aria-label": `清除${label}筛选`,
      onclick: () => { s.value = ""; s.dispatchEvent(new Event("change")); },
    }));
  }
  if (reqActor) {
    chips.push(el("button", {
      type: "button",
      className: "filter-chip",
      text: `子任务：${reqActorLabel || reqActor.slice(0, 6)} ×`,
      "aria-label": "清除子任务筛选",
      onclick: () => { resetUsageFilter(); refreshUsage(); },
    }));
  }
  const badge = $("req-filter-count");
  badge.textContent = chips.length ? String(chips.length) : "";
  badge.hidden = chips.length === 0;
  const bar = $("req-active-filters");
  bar.replaceChildren(...chips);
  bar.hidden = chips.length === 0;
}
export function resetUsageFilter() { reqActor = ""; reqActorLabel = ""; syncActorScope(); }

export async function openTool(id: string) {
  const version = ++cs.detailVersion, epoch = cs.epoch;
  $("detail-id").textContent = "工具调用 · " + id; $("detail-body").replaceChildren(el("p", { className: "muted", text: "正在读取工具详情…" }));
  if (!dlg("request-detail").open) dlg("request-detail").showModal();
  try {
    const tool = await readApi(G.toolDetail, "GET", "/admin/tools/" + encodeURIComponent(id));
    if (version !== cs.detailVersion || epoch !== cs.epoch) return;
    $("detail-body").replaceChildren(el("div", { className: "row" }, [requestPill(tool.status), el("span", { className: "mono small", text: tool.name + " · " + bjTime(tool.startedAt) })]), toolPayload(tool));
  } catch (error) { if (version === cs.detailVersion) $("detail-body").replaceChildren(el("p", { text: "工具详情读取失败。" })); fail(error); }
}

export async function openRequest(id: string) {
  const version = ++cs.detailVersion, epoch = cs.epoch;
  $("detail-id").textContent = id; $("detail-body").replaceChildren(el("p", { className: "muted", text: "正在读取请求详情…" }));
  if (!dlg("request-detail").open) dlg("request-detail").showModal();
  try {
    const d = detailCache.get(id) || await readApi(G.requestDetail, "GET", "/admin/requests/" + encodeURIComponent(id));
    if (version !== cs.detailVersion || epoch !== cs.epoch) return;
    if (d.request.status !== "running") detailCache.set(id, d);
    const r = d.request; $("detail-id").textContent = r.model + " · " + r.id + " · " + bjTime(r.startedAt);
    const nodes: (Node | string)[] = [
      el("div", { className: "row" }, [
        requestPill(r.status), el("span", { className: "muted small", text: r.thread + " / " + (purposes[r.purpose] || r.purpose) }),
        el("button", { className: "request-link", type: "button", text: "定位到对话", onclick: () => { dlg("request-detail").close(); if (r.actor === "thread") { runtimeHooks.chooseChat?.(r.thread, r.binding?.turnId ?? null); runtimeHooks.consoleView?.("chat"); } else runtimeHooks.chooseSubagent?.(r.thread, r.actor, ""); } }),
        el("button", { className: "request-link", type: "button", text: "查看本轮轨迹", onclick: () => { dlg("request-detail").close(); runtimeHooks.openTurnTrace?.(r.thread, r.binding?.turnId ?? ("request:" + r.id), r.id); } }),
      ]),
      el("div", { className: "detail-stats" }, [["输入 token", nf(r.inputTokens)], ["输出 token", nf(r.outputTokens)], ["缓存命中率", percent(cacheRate(r))], ["模型耗时", duration(r.durationMs)]].map(([n, v]) => el("div", { className: "metric-label" }, [n, el("strong", { text: v })]))),
    ];
    if (r.error) nodes.push(el("pre", { className: "context-note", text: r.error }));
    const tools = d.tools ?? [], toolByCallId = new Map(tools.map(t => [t.callId, t])), callIds = new Set(r.toolCalls?.map(tc => tc.id));
    const renderToolBadge = (name: string, toolId?: string) => toolId
      ? el("button", { type: "button", className: "pill neutral mono", style: "border:1px solid var(--border-strong);cursor:pointer", text: name, onclick: () => void openTool(toolId) })
      : el("span", { className: "pill neutral mono", text: name });
    const toolBadges = [
      ...(r.toolCalls?.map(tc => renderToolBadge(tc.name, toolByCallId.get(tc.id)?.id)) ?? []),
      ...tools.filter(t => !callIds.has(t.callId)).map(t => renderToolBadge(t.name, t.id)),
    ];
    if (toolBadges.length) nodes.push(el("div", { className: "row", style: "margin:8px 0" }, [el("span", { className: "muted small", text: "工具调用：" }), ...toolBadges]));
    nodes.push(d.response ? lazyBlock("模型输出正文（" + nf(d.response.chars ?? d.response.text.length) + " 字符）", () => messageContent(d.response!), true) : el("p", { className: "context-note", text: r.status === "running" ? "模型仍在生成中。" : "本次模型输出未保留。" }));
    if (d.detailAvailable && d.context) {
      const paired = new Map(d.context.messages.filter(m => m.toolCallId).map(m => [m.toolCallId!, m]));
      nodes.push(el("div", { className: "stack flat-stack" }, [
        el("p", { className: "muted small", text: `上下文：系统 ${nf(d.context.chars.system)} 字 · 消息 ${d.context.messageCount} 条 (${nf(d.context.chars.messages)} 字) · 工具 ${d.context.toolCount} 个` }),
        lazyBlock("系统提示 (System Prompt)", () => textPart(d.context!.system)),
        lazyBlock(`上下文消息 (${d.context.messages.length} 条)`, () => el("div", { className: "stack flat-stack" }, d.context!.messages.map((m, idx) => lazyBlock(`${idx + 1}. ${m.toolName || m.role}`, () => messageContent(m, paired))))),
        lazyBlock(`工具定义 (${d.context.tools.length} 个)`, () => el("div", { className: "stack flat-stack" }, d.context!.tools.map(t => lazyBlock(t.name, () => structuredPart(t))))),
      ]));
    } else nodes.push(el("p", { className: "context-note", text: "上下文快照已清理或来自旧版快照分片，请求用量统计仍可查看。" }));
    nodes.push(lazyBlock("原始请求快照 (JSON)", () => el("pre", { text: JSON.stringify(d, null, 2) })));
    $("detail-body").replaceChildren(...nodes);
  } catch (error) { if (version === cs.detailVersion) $("detail-body").replaceChildren(el("p", { text: "详情读取失败，请关闭后重试。" })); fail(error); }
}

async function loadRequests(version: number, epoch: number, p: URLSearchParams) {
  const q = new URLSearchParams(p); q.set("limit", String(ADMIN_PAGE_SIZE)); if (reqCursor !== undefined) q.set("before", String(reqCursor));
  const data = await readApi(G.requestsPage, "GET", "/admin/requests?" + q);
  if (version !== cs.requestVersion || epoch !== cs.epoch) return;
  const body = $("requests-list");
  body.replaceChildren(...(data.requests.length ? data.requests.map(r => el("tr", {}, [
    el("td", { className: "mono nowrap", text: bjTime(r.startedAt) }), el("td", { text: r.thread + " · " + (purposes[r.purpose] || r.purpose) + (r.actor && r.actor !== "thread" ? ` (${r.actor.slice(0, 6)})` : "") }),
    el("td", { className: "mono cell-text", text: r.provider + "/" + r.model }), el("td", {}, [requestPill(r.status)]),
    el("td", { className: "mono nowrap", text: nf(r.inputTokens) + " / " + nf(r.outputTokens) }), el("td", { className: "mono nowrap", text: duration(r.durationMs) }),
    el("td", {}, [el("button", { type: "button", className: "btn compact", text: "详情", onclick: () => void openRequest(r.id) })]),
  ])) : [el("tr", {}, [el("td", { colspan: 7, className: "muted", text: "当前筛选条件下没有请求记录" })])]));
  btn("req-prev").disabled = reqHistory.length === 0; btn("req-next").disabled = data.next === undefined;
  $("req-page-meta").textContent = `第 ${reqHistory.length + 1} 页 · 本页 ${data.requests.length} 条`;
  btn("req-next").onclick = () => { if (data.next !== undefined) { reqHistory.push(reqCursor); reqCursor = data.next; void loadUsage().catch(fail); } };
  btn("req-prev").onclick = () => { reqCursor = reqHistory.pop(); void loadUsage().catch(fail); };
}

export async function loadUsage(fx = false) {
  syncActorScope(); syncRequestChrome();
  $("req-reset").hidden = !(reqActor || input("req-thread").value || input("req-model").value || input("req-purpose").value || input("req-status").value || sel("req-range").value !== "24");
  const version = ++cs.requestVersion, epoch = cs.epoch, p = usageParams(), reqSection = $("view-requests");
  $("request-state").textContent = "正在载入…"; if ($("metric-requests").textContent === "—") reqSection.dataset.loading = "1";
  try {
    const [u] = await Promise.all([readApi(G.usage, "GET", "/admin/usage?" + p), loadRequests(version, epoch, p).catch(() => {})]);
    if (version !== cs.requestVersion || epoch !== cs.epoch) return;
    const s = u.summary; cs.requestActive = s.running > 0;
    const setNum = (id: string, val: number) => {
      const node = $(id);
      if (fx) countUp(node, val, nf);
      else { delete node.dataset.fxGen; node.textContent = nf(val); node.dataset.fxValue = String(val); }
    };
    const clearNum = (id: string) => { const node = $(id); delete node.dataset.fxGen; node.textContent = "—"; delete node.dataset.fxValue; };
    setNum("metric-requests", s.requests); $("metric-failures").textContent = s.failed + " 条异常 · " + s.running + " 条进行中";
    if (s.measured) { setNum("metric-input", s.inputTokens); setNum("metric-output", s.outputTokens); }
    else { clearNum("metric-input"); clearNum("metric-output"); }
    const outNote = (s.reasoningTokens ?? 0) > 0 ? "其中推理 " + nf(s.reasoningTokens!) + " token" : "包含模型推理用量";
    $("metric-output-note").textContent = outNote; $("metric-output-note").title = outNote;
    $("metric-cache").textContent = s.cacheInputTokens ? percent(s.cacheRead / s.cacheInputTokens) : "—";
    const cacheNote = s.cacheMeasured + " / " + s.requests + " 条已上报缓存 · 按输入量加权";
    $("metric-cache-note").textContent = cacheNote; $("metric-cache-note").title = cacheNote;
    $("metric-cost").textContent = s.measured && (s.costUsd ?? 0) > 0 ? formatUsd(s.costUsd!) : (s.measured ? "$0.00" : "—");
    $("metric-duration").textContent = duration(s.avgDuration == null ? null : Math.round(s.avgDuration));
    const extras = [s.durationP50 != null && s.durationP95 != null ? `P50 ${duration(Math.round(s.durationP50))} / P95 ${duration(Math.round(s.durationP95))}` : "", s.avgFirstEvent != null ? `首事件 ${duration(Math.round(s.avgFirstEvent))}` : "", s.avgTtft != null && s.avgTtft !== s.avgFirstEvent ? `首字 ${duration(Math.round(s.avgTtft))}` : ""].filter(Boolean);
    const measuredText = (s.doneCount ?? s.measured) + " / " + s.requests + " 条已完成" + (extras.length ? " · " + extras.join(" · ") : "");
    $("metric-measured").textContent = measuredText; $("metric-measured").title = measuredText;
    $("request-state").textContent = "更新于 " + time(Date.now());
    choices("req-model", u.choices, "全部模型"); drawTokens(u, Number(p.get("since")), Number(p.get("until")), fx);
    const total = s.inputTokens + s.outputTokens;
    const renderModels = () => {
      const items: HTMLElement[] = (modelsExpanded ? u.models : u.models.slice(0, 5)).map(m => el("div", { className: "model-item" }, [
        el("div", { className: "model-name", text: m.model }),
        el("div", { className: "model-numbers" }, [el("strong", { text: compact(m.inputTokens + m.outputTokens) }), el("small", { className: "muted", text: m.requests + " 次调用" + (m.costUsd != null && m.costUsd > 0 ? " · " + formatUsd(m.costUsd) : "") })]),
        el("div", { className: "meter" }, [el("span", { style: "width:" + (total ? (m.inputTokens + m.outputTokens) / total * 100 : 0) + "%" })]),
      ]));
      if (u.models.length > 5) items.push(el("button", { type: "button", className: "btn compact model-more-btn", text: modelsExpanded ? "收起模型列表" : `+${u.models.length - 5} 个模型（点击展开）`, onclick: () => { modelsExpanded = !modelsExpanded; renderModels(); } }));
      if (!u.models.length) items.push(el("p", { className: "muted small", text: "有请求后，这里会显示各模型的用量占比。" }));
      const mb = $("model-breakdown");
      mb.classList.toggle("fx-grow", fx);
      mb.replaceChildren(...items);
    };
    renderModels();
    const maxMib = Math.round((u.retention?.maxDetailBytes ?? 128 * 1024 * 1024) / (1024 * 1024));
    $("request-retention").textContent = `元数据最多 ${u.retention?.metadataDays ?? 30} 天 / ${(u.retention?.maxRequests ?? 20000).toLocaleString("zh-CN")} 条，详情最多 ${u.retention?.detailsDays ?? 7} 天 / ${maxMib} MiB。` + (u.retainedSince ? "最早记录：" + bjTime(u.retainedSince) + "。" : "");
  } catch (error) { if (version === cs.requestVersion) { cs.requestActive = false; $("request-state").textContent = "数据载入失败，请刷新重试"; } throw error; }
  finally { if (version === cs.requestVersion) { delete reqSection.dataset.loading; scheduleUsagePoll(); } }
}

export const refreshUsage = () => { reqCursor = undefined; reqHistory = []; cs.until = Date.now(); void loadUsage(true).catch(fail); };
export const refreshUsageLive = () => { if (cs.view === "usage" && reqCursor === undefined) { cs.until = Date.now(); void loadUsage().catch(fail); } };

function setErrorsOnlyPressed(pressed: boolean) {
  const toggle = $("req-errors-only") as HTMLElement & { pressed?: boolean; api?: { setPressed(v: boolean): void } };
  if (toggle.api) {
    toggle.api.setPressed(pressed);
  } else {
    toggle.pressed = pressed;
    toggle.querySelector("button")?.setAttribute("aria-pressed", pressed ? "true" : "false");
  }
}

export function openUsage(criteria: { thread?: string; actor?: string; purpose?: string; range?: string; label?: string }) {
  const threadSel = sel("req-thread");
  if (criteria.thread && ![...threadSel.options].some(o => o.value === criteria.thread)) threadSel.append(el("option", { value: criteria.thread, text: threadLabel(criteria.thread) }));
  threadSel.value = criteria.thread ?? "";
  sel("req-model").value = "";
  sel("req-purpose").value = criteria.purpose ?? "";
  sel("req-status").value = "";
  sel("req-range").value = criteria.range ?? "24";
  setErrorsOnlyPressed(false);
  reqActor = criteria.actor ?? "";
  reqActorLabel = criteria.label ?? "";
  syncActorScope();
  reqCursor = undefined; reqHistory = []; cs.until = Date.now();
  if (cs.view !== "usage") {
    if (runtimeHooks.consoleView) { runtimeHooks.consoleView("usage"); return; }
    cs.view = "usage";
  }
  void loadUsage(true).catch(fail);
}

export function initUsage() {
  for (const id of ["req-range", "req-thread", "req-model", "req-purpose", "req-status"]) $(id).addEventListener("change", () => {
    if (id === "req-thread") { reqActor = ""; reqActorLabel = ""; }
    if (id === "req-purpose" && reqActor && reqActor !== "thread" && sel("req-purpose").value !== "" && sel("req-purpose").value !== "subagent") { reqActor = ""; reqActorLabel = ""; }
    if (id === "req-status") setErrorsOnlyPressed(sel("req-status").value === "error");
    refreshUsage();
  });
  const errToggle = $("req-errors-only");
  errToggle.addEventListener("pressedchange", e => { sel("req-status").value = (e as CustomEvent<{ value: boolean }>).detail.value ? "error" : (sel("req-status").value === "error" ? "" : sel("req-status").value); refreshUsage(); });
  errToggle.querySelector("button")?.addEventListener("click", () => {
    if ((errToggle as { api?: unknown }).api || (typeof customElements !== "undefined" && customElements.get("ui-toggle"))) return;
    const next = sel("req-status").value !== "error";
    sel("req-status").value = next ? "error" : "";
    setErrorsOnlyPressed(next);
    refreshUsage();
  });
  $("req-actor-clear").addEventListener("click", () => { resetUsageFilter(); refreshUsage(); });
  $("req-reset").addEventListener("click", () => { resetUsageFilter(); sel("req-range").value = "24"; for (const id of ["req-thread", "req-model", "req-purpose", "req-status"]) input(id).value = ""; setErrorsOnlyPressed(false); refreshUsage(); });
  for (const b of document.querySelectorAll<HTMLButtonElement>(".seg-btn[data-range]")) b.addEventListener("click", () => {
    const s = sel("req-range");
    if (s.value === b.dataset.range) return;
    s.value = b.dataset.range!;
    s.dispatchEvent(new Event("change"));
  });
  $("req-filter-toggle").addEventListener("click", () => {
    const panel = $("req-filter-panel");
    panel.hidden = !panel.hidden;
    $("req-filter-toggle").setAttribute("aria-expanded", panel.hidden ? "false" : "true");
  });
  $("req-refresh").addEventListener("click", refreshUsage);
  $("detail-close").addEventListener("click", () => { dlg("request-detail").close(); cs.detailVersion++; });
  window.addEventListener("resize", () => { clearTimeout(cs.resizeTimer); cs.resizeTimer = setTimeout(() => { if (cs.chart && cs.view === "usage") drawTokens(cs.chart.u, cs.chart.since, cs.chart.until); }, 100); });
}

Object.assign(runtimeHooks, { loadUsage, refreshUsage, refreshUsageLive, scheduleUsagePoll, openRequest, openUsage, resetUsageFilter, clearRequestDetail: () => { detailCache.clear(); } });
