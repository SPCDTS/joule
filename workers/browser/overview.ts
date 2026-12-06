import * as C from "./app-contracts";
import { api, readApi } from "./api";
import { runtimeHooks } from "./console-hooks";
import { $, clear, el, pill } from "./dom";
import { paginateChildren } from "./pagination";
import { cs, state } from "./state";
import { SUBAGENT_STATUS, bytes, fail, notice, show, time } from "./ui-utils";

const LOGIN: Record<string, [string, string]> = { ok: ["已登录", "ok"], needed: ["需要登录", "warn"], error: ["凭据错误", "bad"], unconfigured: ["未配置", "neutral"] };
const CREDENTIAL: Record<string, string> = { oauth: "OAuth（CIMD）", static: "静态凭据", none: "无凭据" };
const COMPONENT_LABELS: Record<keyof C.HealthReport["components"], string> = {
  worker: "Worker",
  bridge: "QQ Bridge",
  model: "模型",
  requests: "账本 DO",
  r2: "R2 存储",
  events: "事件源",
  schedule: "定时任务",
  sandbox: "沙箱",
  mcp: "MCP",
};
const HEALTH_TEXT: Record<C.HealthReport["overall"], [string, string]> = {
  ready: ["系统正常", "ok"],
  degraded: ["部分降级", "warn"],
  unavailable: ["服务不可用", "bad"],
};
const COMPONENT_STATE_TEXT: Record<C.HealthReport["overall"], [string, string]> = {
  ready: ["正常", "ok"],
  degraded: ["降级", "warn"],
  unavailable: ["不可用", "bad"],
};
const SANDBOX_TEXT: Record<string, string> = { running: "运行中", stopped: "已停", unavailable: "不可用" };

export async function loadHealth() {
  const epoch = cs.epoch;
  const report = await readApi(C.HealthReport, "GET", "/admin/health");
  if (epoch !== cs.epoch) return;
  state.health = report;
  renderHealth(report);
}

function renderHealth(report: C.HealthReport) {
  const [overallText, overallTone] = HEALTH_TEXT[report.overall];
  const health = $("health");
  health.textContent = overallText;
  health.className = "pill " + overallTone;

  const [qqText, qqTone] = COMPONENT_STATE_TEXT[report.components.bridge];
  $("health-qq").textContent = report.components.bridge === "ready" ? "QQ 已连接" : "QQ " + qqText;
  $("health-qq").className = "pill " + (report.components.bridge === "ready" ? "ok" : qqTone);

  const [modelText, modelTone] = COMPONENT_STATE_TEXT[report.components.model];
  $("health-model").textContent = report.components.model === "ready" ? "模型可用" : "模型" + modelText;
  $("health-model").className = "pill " + modelTone;

  const alertsBtn = $("health-alerts");
  if (report.alerts && report.alerts.active > 0) {
    alertsBtn.textContent = report.alerts.unacked > 0
      ? `${report.alerts.unacked} 条未确认告警`
      : `${report.alerts.active} 条活跃告警`;
    alertsBtn.className = "pill " + (report.alerts.unacked > 0 ? "bad" : "warn") + " health-pill-btn";
    alertsBtn.hidden = false;
  } else {
    alertsBtn.hidden = true;
  }

  const compsWrap = $("health-components");
  const badKeys = (["requests", "r2", "events", "schedule", "sandbox", "mcp"] as const).filter(k => report.components[k] !== "ready");
  if (badKeys.length) {
    compsWrap.replaceChildren(...badKeys.map(k => {
      const [label, tone] = COMPONENT_STATE_TEXT[report.components[k]];
      return el("button", {
        type: "button",
        className: "pill " + tone + " health-pill-btn",
        text: `${COMPONENT_LABELS[k]} ${label}`,
        onclick: () => runtimeHooks.consoleView?.("access", "access-diag-tab"),
      });
    }));
    compsWrap.hidden = false;
  } else {
    compsWrap.replaceChildren();
    compsWrap.hidden = true;
  }

  $("diag-health-meta").textContent = "检测于 " + time(report.sampledAt) + " · commit " + report.commit.slice(0, 7);
  const grid = $("diag-health-grid");
  const cards: HTMLElement[] = (Object.keys(COMPONENT_LABELS) as (keyof C.HealthReport["components"])[]).map(k => {
    const [label, tone] = COMPONENT_STATE_TEXT[report.components[k]];
    let note = "";
    if (k === "requests" && report.requests) {
      note = `详情 ${(report.requests.detailUtilization * 100).toFixed(1)}% · 1h 报错 ${report.requests.recentErrors1h} · ${report.requests.latencyMs}ms`;
    } else if (k === "worker" && report.alerts) {
      note = `活跃告警 ${report.alerts.active}（未确认 ${report.alerts.unacked}）`;
    } else if (k === "mcp" && Array.isArray(report.mcp)) {
      const enabled = report.mcp.filter(item => item.enabled);
      const issues = enabled
        .filter(item => item.issue)
        .map(item => `${item.server}: ${item.issue === "auth_error" ? "鉴权失败" : item.issue}`);
      if (issues.length) {
        const shown = issues.slice(0, 2).join(" · ");
        note = issues.length > 2 ? `${shown} 等 ${issues.length} 项` : shown;
      } else if (enabled.length) {
        note = `已启用 ${enabled.length} 个服务`;
      }
    }
    return el("div", { className: "cua-kpi" }, [
      el("span", { className: "muted small", text: COMPONENT_LABELS[k] }),
      el("div", { className: "row" }, [pill(label, tone)]),
      ...(note ? [el("span", { className: "muted small mono", text: note })] : []),
    ]);
  });
  grid.replaceChildren(...cards);
}

export async function loadOverview() {
  const overview = await readApi(C.Overview, "GET", "/admin/overview");
  state.overview = overview;
  renderOverview(overview);
  runtimeHooks.renderConsoleThreads?.();
  if (cs.view === "memory") await Promise.all(Object.keys(state.subagents).map(loadSubagents));
}

export function renderOverview(o: C.Overview) {
  $("commit").textContent = location.host + " · " + o.commit;
  const model = o.model, healthy = !("unavailable" in model);
  if (!state.health) {
    const health = $("health");
    health.textContent = "Worker 在线";
    health.className = "pill ok";
    $("health-qq").textContent = o.bridge.connected ? "QQ 已连接" : "QQ 未连接";
    $("health-qq").className = "pill " + (o.bridge.connected ? "ok" : "bad");
    $("health-model").textContent = healthy ? "模型可用" : "模型不可用";
    $("health-model").className = "pill " + (healthy ? "ok" : "bad");
  }

  $("card-napcat").textContent = o.bridge.connected ? "已连接" : "未连接";
  $("card-napcat-sub").textContent = "反向 WebSocket" + (o.bridge.selfId ? " · 机器人 " + o.bridge.selfId : "") + " · 忽略 " + o.bridge.ignored;
  $("card-model").textContent = healthy ? model.id : "不可用";
  $("card-model-sub").textContent = healthy ? "provider " + model.provider + (model.reasoningEffort ? " · 推理 " + model.reasoningEffort : "") : model.unavailable;
  const totals = { queued: 0, done: 0, failed: 0 };
  for (const thread of o.threads) if (!("error" in thread.stats)) for (const key of ["queued", "done", "failed"] as const) totals[key] += thread.stats.inbound[key];
  $("card-threads").textContent = o.threads.length + " 个线程";
  $("card-threads-sub").textContent = (o.threads.some(t => "error" in t.stats) ? "部分会话待同步 · 已同步：" : "") + "处理中 " + totals.queued + " · 完成 " + totals.done + " · 失败 " + totals.failed;
  const schedule = "error" in o.schedule ? "定时 不可用" : "定时 " + o.schedule.active + " 个" + (o.schedule.paused ? "（暂停 " + o.schedule.paused + "）" : "");
  $("card-threads-extra").textContent = schedule + " · 事件积压 " + ("error" in o.events ? "不可用" : o.events.held);
  renderRules(o.sendRules);
  renderThreads(o.threads);
  renderMcp(o.mcp);
  renderSecrets(o.configured);
  fillSelect($("ev-thread"), o.threads.map(t => t.key), state.eventThread);
  fillSelect($("mem-ns"), o.threads.map(t => t.key), state.memoryNs);
}

function fillSelect(select: HTMLSelectElement, keys: string[], current: string) {
  const options = Array.from(new Set(["owner", current].concat(keys)));
  clear(select);
  for (const key of options) select.append(el("option", { value: key, text: key }));
  select.value = current;
}

function renderRules(rules: C.Overview["sendRules"]) {
  $("card-rules").textContent = rules.length ? rules.length + " 个熔断" : "无熔断";
  const list = $("card-rules-list");
  clear(list);
  if (!rules.length) { list.append(el("span", { className: "muted", text: "每会话 6 条/分 · 60 条/时，全局 30 条/分" })); paginateChildren(list); return; }
  for (const rule of rules) {
    list.append(el("div", { className: "row" }, [
      el("span", { className: "mono", text: (rule.scope === "global" ? "全部会话" : rule.scope) + " · 至 " + time(rule.until) }),
      el("button", { className: "btn compact", type: "button", text: "解除", onclick: () => release(rule.scope) }),
    ]));
  }
  paginateChildren(list);
}

function renderThreads(threads: C.Overview["threads"]) {
  const body = $("threads");
  clear(body);
  if (!threads.length) { body.append(el("tr", {}, [el("td", { colspan: 8, className: "muted", text: "还没有会话" })])); paginateChildren(body, { attachedRows: true }); return; }
  for (const thread of threads) {
    const s = thread.stats, broken = "error" in s;
    const busy = !broken && s.inbound.queued > 0;
    body.append(el("tr", {}, [
      el("td", {}, [el("span", { className: "mono", text: thread.key }), thread.name ? el("div", { className: "muted small", text: thread.name }) : null]),
      el("td", {}, [broken ? pill(s.error === "view_pending" ? "待同步" : "不可用", s.error === "view_pending" ? "warn" : "bad") : busy ? pill("处理中", "warn") : pill("空闲", "ok"),
        thread.sandbox ? el("div", { className: "muted small", text: "沙箱：" + SANDBOX_TEXT[thread.sandbox] }) : null]),
      el("td", { className: "mono", text: broken ? "-" : s.inbound.queued + " / " + s.inbound.done + " / " + s.inbound.failed }),
      el("td", { className: "mono", text: broken ? "-" : s.outbox }),
      el("td", { className: "mono", text: broken ? "-" : s.memory.active + " 条 · 画像 " + bytes(s.memory.profileBytes) }),
      el("td", {}, broken || !s.subagents ? ["-"] : [
        el("button", { className: "btn compact", type: "button", text: s.subagents.running + " 个运行中" + (state.subagents[thread.key] ? " ▲" : " ▼"),
          onclick: () => toggleSubagents(thread.key) }),
      ]),
      el("td", { className: "mono", text: broken ? "-" : time(s.lastSentAt) }),
      el("td", {}, [el("div", { className: "row" }, [
        el("button", { className: "btn compact", type: "button", text: "事件", onclick: () => { state.eventThread = thread.key; $("ev-thread").value = thread.key; state.before = undefined; state.history = []; runtimeHooks.consoleView?.("operations", "ops-events"); $("events-section").scrollIntoView(); } }),
        el("button", { className: "btn compact", type: "button", text: "归档历史", onclick: () => { void import("./sessions").then(m => { m.initSessions(); m.openHistory(thread.key); }).catch(fail); } }),
        el("button", { className: "btn compact danger", type: "button", text: "归档重置", onclick: e => { const btn = e.currentTarget instanceof HTMLButtonElement ? e.currentTarget : undefined; void import("./sessions").then(m => { m.initSessions(); return m.resetThread(thread.key, btn); }).catch(fail); } }),
        busy ? el("button", { className: "btn compact danger", type: "button", text: "停止", onclick: () => stop(thread.key) }) : null,
        thread.sandbox === "running" ? el("button", { className: "btn compact danger", type: "button", text: "重置沙箱", onclick: () => resetSandbox(thread.key) }) : null,
      ])]),
    ]));
    const open = state.subagents[thread.key];
    if (open) body.append(el("tr", {}, [el("td", { colspan: 8 }, [renderSubagents(thread.key, open.list)])]));
  }
  paginateChildren(body, { attachedRows: true });
}

export function renderSubagents(key: string, list: C.Subagents | null) {
  if (!list) return el("span", { className: "muted", text: "加载中…" });
  if (!list.length) return el("span", { className: "muted", text: "这个会话没有派出过子 agent" });
  const rows = list.map(sub => {
    const status = SUBAGENT_STATUS[sub.status] || [sub.status, "neutral"];
    const modelText = sub.model ? sub.model.provider + "/" + sub.model.id + (sub.model.reasoningEffort ? " · " + sub.model.reasoningEffort : "") : "-";
    return el("tr", {}, [
      el("td", { className: "mono", text: sub.id.slice(0, 8) }),
      el("td", { text: sub.task }),
      el("td", {}, [pill(status[0], status[1])]),
      el("td", { className: "mono small", text: modelText }),
      el("td", { className: "mono", text: time(sub.createdAt) }),
      el("td", { className: "mono", text: sub.status === "running" ? (sub.deadline ? "限时至 " + time(sub.deadline) : "不设自动超时") : time(sub.endedAt) }),
      el("td", { className: "mono", text: time(sub.lastActiveAt) }),
      el("td", { className: "muted small", text: sub.spawner || "无法确证" }),
      el("td", {}, [el("button", { className: "btn compact", type: "button", text: "查看会话", onclick: () => runtimeHooks.chooseSubagent?.(key, sub.id, sub.summary) }), sub.status === "running" ? el("button", { className: "btn compact danger", type: "button", text: "取消", onclick: () => cancelSubagent(key, sub.id) }) : null]),
    ]);
  });
  const tbody = el("tbody", {}, rows);
  const table = el("table", { className: "wide" }, [
    el("thead", {}, [el("tr", {}, ["id", "任务", "状态", "模型", "派出", "结束", "最近活动", "派出者", ""].map(text => el("th", { text })))]),
    tbody,
  ]);
  const box = el("div", {}, [table]);
  paginateChildren(tbody, { key: "subagents:" + key });
  return box;
}

async function loadSubagents(key: string) {
  const list = await readApi(C.Subagents, "GET", "/admin/threads/" + encodeURIComponent(key) + "/subagents");
  if (state.subagents[key]) state.subagents[key].list = list;
  if (state.overview) renderThreads(state.overview.threads);
}

function toggleSubagents(key: string) {
  if (state.subagents[key]) delete state.subagents[key];
  else { state.subagents[key] = { list: null }; loadSubagents(key).catch(fail); }
  if (state.overview) renderThreads(state.overview.threads);
}

export async function cancelSubagent(key: string, id: string) {
  try {
    const result = await readApi(C.StatusResult, "POST", "/admin/subagents/" + encodeURIComponent(id) + "/cancel?thread=" + encodeURIComponent(key));
    notice("子 agent " + id.slice(0, 8) + "：" + (SUBAGENT_STATUS[result.status] || [result.status])[0]);
  } catch (error) { fail(error); }
  runtimeHooks.refresh?.();
}

function renderMcp(servers: C.Overview["mcp"]) {
  const list = $("mcp-list");
  clear(list);
  for (const server of servers) {
    const oauth = server.credential === "oauth";
    const login = LOGIN[server.login] || [server.login, "neutral"];
    let status = login[0];
    if (!oauth && server.login === "ok") status = server.credential === "none" ? "已启用" : "凭据已配置";
    if (!oauth && server.login === "needed") status = "缺少凭据";
    list.append(el("div", { className: "row" }, [
      el("div", { className: "grow", style: "min-width:160px" }, [
        el("div", { style: "font-weight:600", text: server.server, title: server.server }),
        el("div", { className: "muted small", text: CREDENTIAL[server.credential] || server.credential }),
      ]),
      server.enabled ? pill(status, login[1]) : pill("已停用", "neutral"),
      el("span", { className: "mono muted", text: server.tools === null ? "工具数待同步" : server.tools + " 个工具" }),
      server.enabled ? el("button", { className: "btn", type: "button", text: "刷新目录", onclick: () => mcpRefresh(server.server) }) : null,
      server.enabled && oauth && server.login !== "ok" ? el("button", { className: "btn primary", type: "button", text: "生成登录链接", onclick: () => mcpLink(server.server) }) : null,
      server.enabled && oauth && (server.login === "ok" || server.login === "error") ? el("button", { className: "btn danger", type: "button", text: "登出", onclick: () => mcpLogout(server.server) }) : null,
    ]));
  }
  if (!servers.length) list.append(el("div", { className: "muted", text: "尚未接入 MCP 服务" }));
  paginateChildren(list);
}

function renderSecrets(configured: C.Overview["configured"]) {
  const box = $("s-secrets");
  clear(box);
  box.append(el("div", { text: "owner 只来自 secret QQ_OWNER，面板不能修改。secrets（只显示是否已配置）：" }));
  const row = el("div", { className: "row", style: "margin-top:6px;gap:6px" });
  for (const [name, set] of Object.entries(configured)) row.append(pill(name + (set ? " 已配置" : " 未配置"), set ? "ok" : "neutral"));
  box.append(row);
}

export async function release(scope: string) {
  try { await api("POST", "/admin/send-rules/release", { scope }); notice("已解除 " + scope + " 的熔断"); } catch (error) { fail(error); }
  runtimeHooks.refresh?.();
}

export async function stop(key: string) {
  try {
    const result = await readApi(C.StopResult, "POST", "/admin/threads/" + encodeURIComponent(key) + "/stop");
    notice(result.stopped ? "已停止 " + key + " 的当前回合" : key + " 没有进行中的回合");
  } catch (error) { fail(error); }
  runtimeHooks.refresh?.();
}

async function resetSandbox(key: string) {
  if (!confirm("停止当前会话 " + key + " 的沙箱容器？运行中的进程会终止，R2 持久对象与有效 /scratch 备份会保留。")) return;
  try {
    const result = await readApi(C.ResetResult, "POST", "/admin/threads/" + encodeURIComponent(key) + "/workspace/reset-runtime", {});
    notice(result.reset ? "已停止 " + key + " 的沙箱" : key + " 的沙箱没有在运行");
  } catch (error) { fail(error); }
  runtimeHooks.refresh?.();
}

async function mcpLink(server: string) {
  try {
    const result = await readApi(C.UrlResult, "POST", "/admin/mcp/" + encodeURIComponent(server) + "/login-link");
    $("mcp-link-url").value = result.url;
    $("mcp-link").hidden = false;
    notice("已生成 " + server + " 的一次性登录链接，旧链接已失效");
  } catch (error) { fail(error); }
}

async function mcpLogout(server: string) {
  try { await api("POST", "/admin/mcp/" + encodeURIComponent(server) + "/logout"); notice(server + " 已登出"); } catch (error) { fail(error); }
  runtimeHooks.refresh?.();
}

async function mcpRefresh(server: string) {
  try {
    const result = await readApi(C.RefreshResult, "POST", "/admin/mcp/" + encodeURIComponent(server) + "/refresh");
    notice(result.results.map(r => r.server + "：" + r.status + "，" + r.tools + " 个工具").join("；") || "没有可刷新的服务");
  } catch (error) { fail(error); }
  runtimeHooks.refresh?.();
}

export function bindOverviewEvents(): void {
  $("health-alerts").addEventListener("click", () => runtimeHooks.consoleView?.("access", "access-logs-tab"));
  $("diag-health-refresh").addEventListener("click", () => { loadHealth().catch(fail); });
  $("mcp-link-copy").addEventListener("click", () => {
    navigator.clipboard.writeText($("mcp-link-url").value).then(() => notice("已复制"), () => show("复制失败，请手动选择链接", "error"));
  });
}

Object.assign(runtimeHooks, { loadHealth, loadOverview });
