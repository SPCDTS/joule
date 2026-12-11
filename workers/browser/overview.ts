import { api, readApi } from "./api";
import { $, clear, el, inp, pill, sel } from "./dom";
import { cs, paginateChildren, runtimeHooks, state } from "./state";
import { G, isRec, isStr, type HealthReport, type Overview, type SubagentItem } from "./types";
import { bytes, fail, notice, SUBAGENT_STATUS, time } from "./utils";

const LOGIN_TEXT: Record<string, [string, string]> = { ok: ["已登录", "ok"], needed: ["需要登录", "warn"], error: ["凭据错误", "bad"], unconfigured: ["未配置", "neutral"] };
const CRED_TEXT: Record<string, string> = { oauth: "OAuth（CIMD）", static: "静态凭据", none: "无凭据" };
const COMP_LABELS: Record<keyof HealthReport["components"], string> = { worker: "Worker", bridge: "QQ Bridge", model: "模型", requests: "账本 DO", r2: "R2 存储", events: "事件源", schedule: "定时任务", sandbox: "沙箱", mcp: "MCP" };
const HEALTH_TEXT: Record<HealthReport["overall"], [string, string]> = { ready: ["系统正常", "ok"], degraded: ["部分降级", "warn"], unavailable: ["服务不可用", "bad"] };
const COMP_STATE: Record<HealthReport["components"]["bridge"], [string, string]> = { unconfigured: ["未配置", "neutral"], ready: ["正常", "ok"], degraded: ["降级", "warn"], unavailable: ["不可用", "bad"] };
const SANDBOX_TEXT: Record<string, string> = { running: "运行中", stopped: "已停", unavailable: "不可用" };

export async function loadHealth() {
  const epoch = cs.epoch, report = await readApi(G.health, "GET", "/admin/health"); if (epoch !== cs.epoch) return;
  state.health = report;
  const [ot, otTone] = HEALTH_TEXT[report.overall]; $("health").textContent = ot; $("health").className = "pill " + otTone;
  const [qt, qtTone] = COMP_STATE[report.components.bridge]; $("health-qq").textContent = report.components.bridge === "ready" ? "QQ 已连接" : "QQ " + qt; $("health-qq").className = "pill " + (report.components.bridge === "ready" ? "ok" : qtTone);
  const [mt, mtTone] = COMP_STATE[report.components.model]; $("health-model").textContent = report.components.model === "ready" ? "模型可用" : "模型" + mt; $("health-model").className = "pill " + mtTone;
  const ab = $("health-alerts");
  if (report.alerts && report.alerts.active > 0) { ab.textContent = report.alerts.unacked > 0 ? `${report.alerts.unacked} 条未确认告警` : `${report.alerts.active} 条活跃告警`; ab.className = "pill " + (report.alerts.unacked > 0 ? "bad" : "warn") + " health-pill-btn"; ab.hidden = false; } else ab.hidden = true;
  const cw = $("health-components"), bad = (["requests", "r2", "events", "schedule", "sandbox", "mcp"] as const).filter(k => report.components[k] !== "ready");
  cw.replaceChildren(...bad.map(k => el("button", { type: "button", className: "pill " + COMP_STATE[report.components[k]][1] + " health-pill-btn", text: `${COMP_LABELS[k]} ${COMP_STATE[report.components[k]][0]}`, onclick: () => runtimeHooks.consoleView?.("access", "access-diag-tab") }))); cw.hidden = !bad.length;
  $("diag-health-meta").textContent = "检测于 " + time(report.sampledAt) + " · commit " + report.commit.slice(0, 7);
  $("diag-health-grid").replaceChildren(...(Object.keys(COMP_LABELS) as (keyof HealthReport["components"])[]).map(k => {
    const [label, tone] = COMP_STATE[report.components[k]]; let note = "";
    if (k === "requests" && report.requests) note = `详情 ${(report.requests.detailUtilization * 100).toFixed(1)}% · 1h 报错 ${report.requests.recentErrors1h} · ${report.requests.latencyMs}ms`;
    else if (k === "worker" && report.alerts) note = `活跃告警 ${report.alerts.active}（未确认 ${report.alerts.unacked}）`;
    else if (k === "mcp" && Array.isArray(report.mcp)) { const en = report.mcp.filter(i => i.enabled), iss = en.filter(i => i.issue).map(i => `${i.server}: ${i.issue === "auth_error" ? "鉴权失败" : i.issue}`); note = iss.length ? iss.slice(0, 2).join(" · ") + (iss.length > 2 ? ` 等 ${iss.length} 项` : "") : en.length ? `已启用 ${en.length} 个服务` : ""; }
    return el("div", { className: "cua-kpi" }, [el("span", { className: "muted small", text: COMP_LABELS[k] }), el("div", { className: "row" }, [pill(label, tone)]), note ? el("span", { className: "muted small mono", text: note }) : null]);
  }));
}

function fillSelect(select: HTMLSelectElement, keys: string[], current: string) {
  clear(select); for (const key of new Set(["owner", current, ...keys])) select.append(el("option", { value: key, text: key })); select.value = current;
}

export async function loadOverview() {
  const o = await readApi(G.overview, "GET", "/admin/overview"); state.overview = o;
  $("commit").textContent = location.host + " · " + o.commit;
  const model = o.model, healthy = !("unavailable" in model);
  const qqUnconfigured = !o.bridge.connected && !o.configured.NAPCAT_TOKEN && !o.configured.QQ_OWNER;
  const qqLabel = o.bridge.connected ? "已连接" : qqUnconfigured ? "未配置" : "未连接";
  if (!state.health) {
    $("health").textContent = "Worker 在线"; $("health").className = "pill ok";
    $("health-qq").textContent = "QQ " + qqLabel; $("health-qq").className = "pill " + (o.bridge.connected ? "ok" : qqUnconfigured ? "neutral" : "bad");
    $("health-model").textContent = healthy ? "模型可用" : "模型不可用"; $("health-model").className = "pill " + (healthy ? "ok" : "bad");
  }
  $("card-napcat").textContent = qqLabel; $("card-napcat-sub").textContent = "反向 WebSocket" + (o.bridge.selfId ? " · 机器人 " + o.bridge.selfId : "") + " · 忽略 " + o.bridge.ignored;
  $("card-model").textContent = healthy ? model.id : "不可用"; $("card-model-sub").textContent = healthy ? "provider " + model.provider + (model.reasoningEffort ? " · 推理 " + model.reasoningEffort : "") : model.unavailable;
  const totals = { queued: 0, done: 0, failed: 0 }; for (const t of o.threads) if (!t.stats.error && t.stats.inbound) for (const k of ["queued", "done", "failed"] as const) totals[k] += t.stats.inbound[k];
  $("card-threads").textContent = o.threads.length + " 个线程"; $("card-threads-sub").textContent = `处理中 ${totals.queued} · 完成 ${totals.done} · 失败 ${totals.failed}`;
  const sched = "error" in o.schedule ? "定时 不可用" : `定时 ${o.schedule.active} 个${o.schedule.paused ? "（暂停 " + o.schedule.paused + "）" : ""}`;
  $("card-threads-extra").textContent = sched + " · 事件积压 " + ("error" in o.events ? "不可用" : o.events.held);
  $("card-rules").textContent = o.sendRules.length ? o.sendRules.length + " 个熔断" : "无熔断";
  const rList = $("card-rules-list"); clear(rList);
  if (!o.sendRules.length) rList.append(el("span", { className: "muted", text: "每会话 6 条/分 · 60 条/时，全局 30 条/分" }));
  else for (const r of o.sendRules) rList.append(el("div", { className: "row" }, [el("span", { className: "mono", text: (r.scope === "global" ? "全部会话" : r.scope) + " · 至 " + time(r.until) }), el("button", { className: "btn compact", type: "button", text: "解除", onclick: () => void api("POST", "/admin/send-rules/release", { scope: r.scope }).then(() => { notice("已解除 " + r.scope + " 的熔断"); runtimeHooks.refresh?.(); }, fail) })]));
  paginateChildren(rList); renderThreads(o.threads);
  const mList = $("mcp-list"); clear(mList);
  for (const s of o.mcp) {
    const oauth = s.credential === "oauth", lg = LOGIN_TEXT[s.login] || [s.login, "neutral"];
    const status = !oauth && s.login === "ok" ? (s.credential === "none" ? "已启用" : "凭据已配置") : !oauth && s.login === "needed" ? "缺少凭据" : lg[0];
    mList.append(el("div", { className: "row" }, [
      el("div", { className: "grow", style: "min-width:160px" }, [el("div", { style: "font-weight:600", text: s.server }), el("div", { className: "muted small", text: CRED_TEXT[s.credential] || s.credential })]),
      s.enabled ? pill(status, lg[1]) : pill("已停用", "neutral"), el("span", { className: "mono muted", text: s.tools === null ? "工具数待同步" : s.tools + " 个工具" }),
      s.enabled ? el("button", { className: "btn", type: "button", text: "刷新目录", onclick: () => void api("POST", "/admin/mcp/" + encodeURIComponent(s.server) + "/refresh").then(r => { if (isRec(r) && Array.isArray(r.results)) notice("已刷新工具目录"); runtimeHooks.refresh?.(); }, fail) }) : null,
      s.enabled && oauth && s.login !== "ok" ? el("button", { className: "btn primary", type: "button", text: "生成登录链接", onclick: () => void api("POST", "/admin/mcp/" + encodeURIComponent(s.server) + "/login-link").then(r => { if (isRec(r) && isStr(r.url)) { inp("mcp-link-url").value = r.url; $("mcp-link").hidden = false; notice("已生成一次性登录链接"); } }, fail) }) : null,
      s.enabled && oauth && (s.login === "ok" || s.login === "error") ? el("button", { className: "btn danger", type: "button", text: "登出", onclick: () => void api("POST", "/admin/mcp/" + encodeURIComponent(s.server) + "/logout").then(() => { notice(s.server + " 已登出"); runtimeHooks.refresh?.(); }, fail) }) : null,
    ]));
  }
  if (!o.mcp.length) mList.append(el("div", { className: "muted", text: "尚未接入 MCP 服务" }));
  paginateChildren(mList);
  $("s-secrets").replaceChildren(el("div", { text: "owner 只来自 secret QQ_OWNER，面板不能修改。secrets（只显示是否已配置）：" }), el("div", { className: "row", style: "margin-top:6px;gap:6px" }, Object.entries(o.configured).map(([n, set]) => pill(n + (set ? " 已配置" : " 未配置"), set ? "ok" : "neutral"))));
  fillSelect(sel("ev-thread"), o.threads.map(t => t.key), state.eventThread);
  runtimeHooks.renderConsoleThreads?.();
  if (cs.view === "memory") await Promise.all(Object.keys(state.subagents).map(loadSubagents));
}

function renderThreads(threads: Overview["threads"]) {
  const body = $("threads"); clear(body);
  if (!threads.length) { body.append(el("tr", {}, [el("td", { colspan: 8, className: "muted", text: "还没有会话" })])); paginateChildren(body, { attachedRows: true }); return; }
  for (const t of threads) {
    const s = t.stats, broken = !!s.error || !s.inbound, busy = !broken && s.inbound!.queued > 0;
    body.append(el("tr", {}, [
      el("td", {}, [el("span", { className: "mono", text: t.key }), t.name ? el("div", { className: "muted small", text: t.name }) : null]),
      el("td", {}, [broken ? pill("不可用", "bad") : busy ? pill("处理中", "warn") : pill("空闲", "ok"), t.sandbox ? el("div", { className: "muted small", text: "沙箱：" + (SANDBOX_TEXT[t.sandbox] || t.sandbox) }) : null]),
      el("td", { className: "mono", text: broken ? "-" : `${s.inbound!.queued} / ${s.inbound!.done} / ${s.inbound!.failed}` }),
      el("td", { className: "mono", text: broken ? "-" : s.outbox }),
      el("td", { className: "mono", text: broken || !s.memory ? "-" : `${s.memory.active} 条 · 画像 ${bytes(s.memory.profileBytes)}` }),
      el("td", {}, broken || !s.subagents ? ["-"] : [el("button", { className: "btn compact", type: "button", text: s.subagents.running + " 个运行中" + (state.subagents[t.key] ? " ▲" : " ▼"), onclick: () => { if (state.subagents[t.key]) delete state.subagents[t.key]; else { state.subagents[t.key] = { list: null }; void loadSubagents(t.key).catch(fail); } if (state.overview) renderThreads(state.overview.threads); } })]),
      el("td", { className: "mono", text: broken ? "-" : time(s.lastSentAt) }),
      el("td", {}, [el("div", { className: "row" }, [
        el("button", { className: "btn compact", type: "button", text: "事件", onclick: () => { state.eventThread = t.key; sel("ev-thread").value = t.key; state.before = undefined; state.history = []; runtimeHooks.consoleView?.("operations", "ops-events"); } }),
        el("button", { className: "btn compact", type: "button", text: "归档历史", onclick: () => runtimeHooks.openHistory?.(t.key) }),
        el("button", { className: "btn compact danger", type: "button", text: "归档重置", onclick: e => void runtimeHooks.resetThread?.(t.key, e.currentTarget as HTMLButtonElement) }),
        busy ? el("button", { className: "btn compact danger", type: "button", text: "停止", onclick: () => void api("POST", "/admin/threads/" + encodeURIComponent(t.key) + "/stop").then(() => { notice("已停止 " + t.key); runtimeHooks.refresh?.(); }, fail) }) : null,
        t.sandbox === "running" ? el("button", { className: "btn compact danger", type: "button", text: "重置沙箱", onclick: () => { if (confirm("停止当前会话 " + t.key + " 的沙箱容器？")) void api("POST", "/admin/threads/" + encodeURIComponent(t.key) + "/workspace/reset-runtime", {}).then(() => { notice("已停止沙箱"); runtimeHooks.refresh?.(); }, fail); } }) : null,
      ])]),
    ]));
    if (state.subagents[t.key]) body.append(el("tr", {}, [el("td", { colspan: 8 }, [renderSubagents(t.key, state.subagents[t.key]!.list)])]));
  }
  paginateChildren(body, { attachedRows: true });
}

export function renderSubagents(key: string, list: SubagentItem[] | null) {
  if (!list) return el("span", { className: "muted", text: "加载中…" });
  if (!list.length) return el("span", { className: "muted", text: "这个会话没有派出过子 agent" });
  const tbody = el("tbody", {}, list.map(sub => {
    const st = SUBAGENT_STATUS[sub.status] || [sub.status, "neutral"], m = sub.model ? sub.model.provider + "/" + sub.model.id + (sub.model.reasoningEffort ? " · " + sub.model.reasoningEffort : "") : "-";
    return el("tr", {}, [
      el("td", { className: "mono", text: sub.id.slice(0, 8) }), el("td", { text: sub.task }), el("td", {}, [pill(st[0], st[1])]), el("td", { className: "mono small", text: m }),
      el("td", { className: "mono", text: time(sub.createdAt) }), el("td", { className: "mono", text: sub.status === "running" ? (sub.deadline ? "限时至 " + time(sub.deadline) : "不设自动超时") : time(sub.endedAt) }),
      el("td", { className: "mono", text: time(sub.lastActiveAt) }), el("td", { className: "muted small", text: sub.spawner || "无法确证" }),
      el("td", {}, [el("button", { className: "btn compact", type: "button", text: "查看会话", onclick: () => runtimeHooks.chooseSubagent?.(key, sub.id, sub.summary) }), sub.status === "running" ? el("button", { className: "btn compact danger", type: "button", text: "取消", onclick: () => void api("POST", "/admin/subagents/" + encodeURIComponent(sub.id) + "/cancel?thread=" + encodeURIComponent(key)).then(() => { notice("已取消"); runtimeHooks.refresh?.(); }, fail) }) : null]),
    ]);
  }));
  const box = el("div", {}, [el("table", { className: "wide" }, [el("thead", {}, [el("tr", {}, ["id", "任务", "状态", "模型", "派出", "结束", "最近活动", "派出者", ""].map(text => el("th", { text })))]), tbody])]);
  paginateChildren(tbody, { key: "subagents:" + key }); return box;
}

async function loadSubagents(key: string) {
  const list = await readApi(G.subagents, "GET", "/admin/threads/" + encodeURIComponent(key) + "/subagents");
  if (state.subagents[key]) state.subagents[key].list = list;
  if (state.overview) renderThreads(state.overview.threads);
}

export function initOverview() {
  $("health-alerts").addEventListener("click", () => runtimeHooks.consoleView?.("access", "access-logs-tab"));
  $("diag-health-refresh").addEventListener("click", () => void loadHealth().catch(fail));
}

Object.assign(runtimeHooks, { loadHealth, loadOverview });
