import { runtimeHooks } from "./console-hooks";
import { contextInspector } from "./context-detail";
import { $, el } from "./dom";
import * as C from "./request-contracts";
import { readApi } from "./api";
import { cs } from "./state";
import { bjTime, duration, fail, nf, purposes, requestPill } from "./ui-utils";
import { cacheRate, percent } from "./request-format";
export { lazyBlock, messageContent, percent, structuredPart, toolPayload } from "./request-format";

const detailCache = new Map<string, C.RequestDetail>();
function renderRequest(d: C.RequestDetail) {
  const r = d.request, body = $("detail-body"); $("detail-id").textContent = r.model + " · " + r.id + " · " + bjTime(r.startedAt);
  body.replaceChildren();
  body.append(el("div", { className: "row" }, [requestPill(r.status), el("span", { className: "muted small", text: r.thread + " / " + (purposes[r.purpose] || r.purpose) }), el("button", { className: "request-link", type: "button", text: "定位到对话", onclick: () => { $("request-detail").close(); if (r.actor === "thread") { runtimeHooks.chooseChat?.(r.thread); runtimeHooks.consoleView?.("chat"); cs.locateTurn = r.binding?.turnId; } else runtimeHooks.chooseSubagent?.(r.thread, r.actor, ""); } })]),
    el("div", { className: "detail-stats" }, [["输入 token", nf(r.inputTokens)], ["输出 token", nf(r.outputTokens)], ["缓存命中率", percent(cacheRate(r))], ["模型耗时", duration(r.durationMs)]].map(([name, value]) => el("div", { className: "metric-label" }, [name, el("strong", { text: value })]))));
  body.append(el("button", { className: "request-link", type: "button", text: "在链路中定位本次调用", onclick: () => {
    $("request-detail").close();
    void (runtimeHooks.ensureExecutions?.() ?? Promise.resolve()).then(() => runtimeHooks.openExecutions?.({ thread: r.thread, record: r.id })).catch(fail);
  } }));
  if (r.error) body.append(el("pre", { className: "context-note", text: r.error }));
  body.append(contextInspector(d));
}
export async function openRequest(id: string) {
  const version = ++cs.detailVersion, epoch = cs.epoch;
  $("detail-id").textContent = id; $("detail-body").replaceChildren(el("p", { className: "muted", text: "正在读取请求详情…" }));
  if (!$("request-detail").open) $("request-detail").showModal();
  try {
    const d = detailCache.get(id) || await readApi(C.RequestDetail, "GET", "/admin/requests/" + encodeURIComponent(id) + "?summary=1");
    if (version !== cs.detailVersion || epoch !== cs.epoch) return;
    if (d.request.status !== "running") detailCache.set(id, d);
    renderRequest(d);
  } catch (error) { if (version === cs.detailVersion) $("detail-body").replaceChildren(el("p", { text: "详情读取失败，请关闭后重试。" })); fail(error); }
}
Object.assign(runtimeHooks, { openRequest, clearRequestDetail: () => { detailCache.clear(); } });
