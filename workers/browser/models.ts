import { api, ApiError, readApi, readToken } from "./api";
import { $, btn, clear, det, el, inp, pill, sel } from "./dom";
import { cs, listInputs, paginateChildren, runtimeHooks, state } from "./state";
import { G, isEnvironmentTool, isRec, isStr, type HealthReport, type McpApproval, type McpGrant, type McpServerRecord, type ModelSelection, type ModelView, type Overview, type Settings, type SubagentItem } from "./types";
import { bytes, fail, MODEL_REASONS, notice, parseList, refreshDiagnostic, show, SUBAGENT_STATUS, time } from "./utils";
import { lazyBlock, structuredPart } from "./usage";

const LOGIN_TEXT: Record<string, [string, string]> = { ok: ["已登录", "ok"], needed: ["需要登录", "warn"], error: ["凭据错误", "bad"], unconfigured: ["未配置", "neutral"] };
const CRED_TEXT: Record<string, string> = { oauth: "OAuth（CIMD）", static: "静态凭据", none: "无凭据" };
const COMP_LABELS: Record<keyof HealthReport["components"], string> = { worker: "Worker", bridge: "QQ Bridge", model: "模型", requests: "账本 DO", r2: "R2 存储", events: "事件源", schedule: "定时任务", sandbox: "沙箱", mcp: "MCP" };
const HEALTH_TEXT: Record<HealthReport["overall"], [string, string]> = { ready: ["系统正常", "ok"], degraded: ["部分降级", "warn"], unavailable: ["服务不可用", "bad"] };
const COMP_STATE: Record<HealthReport["overall"], [string, string]> = { ready: ["正常", "ok"], degraded: ["降级", "warn"], unavailable: ["不可用", "bad"] };
const SANDBOX_TEXT: Record<string, string> = { running: "运行中", stopped: "已停", unavailable: "不可用" };
const CODEX_STATUS: Record<string, string> = { catalog_pending: "已授权，目录待恢复", logged_out: "未登录", ready: "凭据有效", refresh_due: "到期待刷新", refresh_failed: "刷新失败", reauth_required: "需要重新授权" };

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
  if (!state.health) {
    $("health").textContent = "Worker 在线"; $("health").className = "pill ok";
    $("health-qq").textContent = o.bridge.connected ? "QQ 已连接" : "QQ 未连接"; $("health-qq").className = "pill " + (o.bridge.connected ? "ok" : "bad");
    $("health-model").textContent = healthy ? "模型可用" : "模型不可用"; $("health-model").className = "pill " + (healthy ? "ok" : "bad");
  }
  $("card-napcat").textContent = o.bridge.connected ? "已连接" : "未连接"; $("card-napcat-sub").textContent = "反向 WebSocket" + (o.bridge.selfId ? " · 机器人 " + o.bridge.selfId : "") + " · 忽略 " + o.bridge.ignored;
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
  fillSelect(sel("ev-thread"), o.threads.map(t => t.key), state.eventThread); fillSelect(sel("mem-ns"), o.threads.map(t => t.key), state.memoryNs);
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

export async function loadSettings() { renderSettings(await readApi(G.settings, "GET", "/admin/settings")); }
export function renderSettings(s: Settings) {
  state.settings = s; const v = s.value, d = s.defaults;
  sel("s-trigger").value = v.groupTrigger; sel("s-reply-guard").value = v.replyGuard === false ? "off" : "on";
  inp("s-groups").value = v.allowGroups.join(", "); inp("s-users").value = v.allowUsers.join(", "); inp("s-extract").value = v.extractNamespaces.join(", ");
  $("s-meta").textContent = s.overrides ? "上次保存 " + time(s.updatedAt) : "当前沿用 secrets/vars 默认值";
  $("s-defaults").textContent = `默认值：群 ${d.allowGroups.join(", ") || "无"}；私聊 ${d.allowUsers.join(", ") || "无"}；抽取 ${d.extractNamespaces.join(", ") || "关闭"}；防漏发 ${d.replyGuard === false ? "关闭" : "开启"}；模型 ${d.model.provider}/${d.model.id}`;
}
export async function saveSettings() {
  if (!state.settings) return;
  const value = { groupTrigger: sel("s-trigger").value, allowGroups: parseList(inp("s-groups").value), allowUsers: parseList(inp("s-users").value), extractNamespaces: parseList(inp("s-extract").value), replyGuard: sel("s-reply-guard").value !== "off", model: state.settings.value.model, ...(state.settings.value.subagentModel ? { subagentModel: state.settings.value.subagentModel } : {}), ...(state.settings.value.backgroundModel ? { backgroundModel: state.settings.value.backgroundModel } : {}) };
  try { const saved = await readApi(G.settings, "PUT", "/admin/settings", { value, expectedRevision: state.settings.revision }); renderSettings(saved); notice(saved.applied ? "设置已保存并推送到 Bridge" : "设置已保存，Bridge 暂未确认"); void loadModel().catch(fail); runtimeHooks.refresh?.(); }
  catch (e) { if (e instanceof ApiError && e.status === 409 && G.settings(e.body?.current)) renderSettings(e.body.current); if (e instanceof ApiError && e.status === 400) { show("设置格式不正确：群号与 QQ 号须为 5～16 位数字，命名空间只能是 owner、group:群号 或 private:QQ号", "error"); return; } fail(e); }
}
export async function loadModel() { renderModel(await readApi(G.modelView, "GET", "/admin/model")); }
export function renderModel(view: ModelView) {
  state.model = view;
  const cur = view.current, key = cur.provider + "/" + cur.id, sub = view.subagent, subKey = sub ? sub.provider + "/" + sub.id : "", bg = view.background, bgKey = bg ? bg.provider + "/" + bg.id : "";
  $("m-current").textContent = key + (cur.reasoningEffort ? " · 推理 " + cur.reasoningEffort : "") + (sub ? `（子任务：${subKey}）` : "（子任务跟随主模型）") + (bg ? `（后台：${bgKey}）` : "");
  const mSel = sel("m-model"), sSel = sel("m-sub-model"), bSel = sel("m-bg-model");
  clear(mSel); clear(sSel); clear(bSel); sSel.append(el("option", { value: "", text: "跟随主模型" })); bSel.append(el("option", { value: "", text: "跟随子任务 / 主模型" }));
  for (const p of view.providers) {
    const label = p.name + (p.available ? "" : "（" + (MODEL_REASONS[p.reason || ""] || p.reason) + "）"), g1 = el("optgroup", { label }), g2 = el("optgroup", { label }), g3 = el("optgroup", { label });
    for (const m of p.models) { const v = p.id + "/" + m.id, t = m.name + " · " + m.id; g1.append(el("option", { value: v, text: t, disabled: !p.available && v !== key })); g2.append(el("option", { value: v, text: t, disabled: !p.available && v !== subKey })); g3.append(el("option", { value: v, text: t, disabled: !p.available && v !== bgKey })); }
    mSel.append(g1); sSel.append(g2); bSel.append(g3);
  }
  if (![...mSel.options].some(o => o.value === key)) mSel.append(el("option", { value: key, text: key + "（当前不可用）" }));
  mSel.value = key; sel("m-effort").value = cur.reasoningEffort || "";
  if (subKey && ![...sSel.options].some(o => o.value === subKey)) sSel.append(el("option", { value: subKey, text: subKey }));
  sSel.value = subKey; sel("m-sub-effort").value = sub?.reasoningEffort || ""; sel("m-sub-effort").disabled = !subKey; $("m-sub-reset").hidden = !sub;
  if (bgKey && ![...bSel.options].some(o => o.value === bgKey)) bSel.append(el("option", { value: bgKey, text: bgKey }));
  bSel.value = bgKey; sel("m-bg-effort").value = bg?.reasoningEffort || ""; sel("m-bg-effort").disabled = !bgKey; $("m-bg-reset").hidden = !bg;
  const cx = view.codex, st = $("codex-status");
  st.textContent = CODEX_STATUS[cx.status] || "状态未知"; st.className = "pill " + (cx.loggedIn ? "ok" : cx.status === "refresh_failed" || cx.needsReauth ? "bad" : "neutral");
  $("codex-account").textContent = [cx.email, cx.imageGeneration ? "Codex 订阅生图已接入" : "", cx.expiresAt ? "到期 " + time(cx.expiresAt) : "", cx.refreshFailure ? time(cx.refreshFailure.at) + " · " + refreshDiagnostic(cx.refreshFailure) : "", cx.catalogFailure ? "模型目录：" + refreshDiagnostic(cx.catalogFailure) : ""].filter(Boolean).join(" · ");
  const accts = sel("codex-accounts"); clear(accts); accts.append(el("option", { value: "", text: "添加 ChatGPT 账号" }));
  for (const a of cx.accounts) accts.append(el("option", { value: a.id, text: a.label + (a.id === cx.activeId ? "（当前）" : "") + " · " + (CODEX_STATUS[a.status] || "状态未知") }));
  accts.value = cx.activeId || ""; $("codex-logout").hidden = !cx.hasCredential;
}
const parseSel = (v: string, e: string): ModelSelection => ({ provider: v.slice(0, v.indexOf("/")), id: v.slice(v.indexOf("/") + 1), ...(e ? { reasoningEffort: e } : {}) });
async function putModel(patch: Record<string, unknown>, msg: string) {
  if (!state.model) return;
  try { renderModel(await readApi(G.modelView, "PUT", "/admin/model", { ...patch, expectedRevision: state.model.revision })); notice(msg); void loadSettings().catch(fail); runtimeHooks.refresh?.(); }
  catch (e) { if (e instanceof ApiError && e.status === 409) void loadModel().catch(fail); fail(e); }
}

let mcpRows: McpServerRecord[] = [], mcpSelected = "", mcpRev = "absent", mcpLoadSeq = 0, cfSeq = 0;
let mcpUiServers: { id: string; tools: string[]; readOnly: string[]; revision?: string }[] = [];
const mcpUi = { revision: "none", approvals: [] as McpApproval[], version: 0, loaded: false };
const lines = (v: string) => [...new Set(v.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
const syncAuthFields = () => { const a = sel("mcp-server-auth").value; $("mcp-server-url-field").hidden = a === "reverse-websocket"; $("mcp-server-scope-field").hidden = a !== "oauth"; btn("mcp-server-login").hidden = a !== "oauth"; };

export function mcpServerRender(id: string) {
  const rec = mcpRows.find(r => r.server.id === id), srv = rec?.server; mcpSelected = id; mcpRev = rec?.revision || "absent";
  sel("mcp-server-select").value = srv ? id : ""; inp("mcp-server-id").value = srv?.id || ""; inp("mcp-server-id").disabled = !!srv;
  inp("mcp-server-url").value = srv?.transport.url || ""; sel("mcp-server-auth").value = srv?.transport.kind === "reverse-websocket" ? "reverse-websocket" : srv?.credential.kind === "oauth" ? "oauth" : srv && srv.credential.kind !== "none" ? "token" : "none";
  inp("mcp-server-scope").value = srv?.credential.scope || ""; inp("mcp-secret-value").value = ""; ($("mcp-server-resources") as HTMLTextAreaElement).value = (srv?.resourceAllow || []).join("\n");
  $("mcp-server-credential").hidden = srv?.credential.kind !== "managed"; $("mcp-server-resave-hint").hidden = !rec;
  for (const a of ["login", "probe", "disable", "remove"]) btn("mcp-server-" + a).disabled = !rec;
  btn("mcp-server-save").classList.toggle("primary", !rec); btn("mcp-server-enable").disabled = !rec?.discovered; btn("mcp-server-enable").classList.toggle("primary", Boolean(rec?.discovered));
  syncAuthFields();
  $("mcp-server-state").textContent = (srv ? (srv.enabled ? "已启用" : "尚未启用") + (srv.credential.kind === "managed" ? (rec?.credentialSet ? " · 已保存凭据" : " · 等待凭据") : "") : "填写新服务的地址与认证方式。")
    + (srv?.transport.kind === "reverse-websocket" && rec?.credentialSet ? (rec.online === undefined ? " · 节点状态未知" : rec.online ? " · 节点在线" : " · 节点离线") : "");
  const list = $("mcp-server-tools"); list.replaceChildren();
  if (srv) for (const tool of rec?.discovered || []) {
    const en = el("input", { type: "checkbox", "data-tool": tool.name }) as HTMLInputElement; en.checked = srv.tools.allow.includes(tool.name);
    const ro = el("input", { type: "checkbox", "data-readonly": tool.name }) as HTMLInputElement; ro.checked = (srv.tools.readOnly ?? []).includes(tool.name);
    if (srv.id === "cua" && (tool.name === "list_spaces" || tool.name === "list_tools")) { ro.checked = true; ro.disabled = true; }
    if (srv.id === "cua" && (tool.name === "space_bash" || tool.name === "space_write")) { ro.checked = false; ro.disabled = true; }
    const schema = (tool.declaration || tool.inputSchema || tool.outputSchema) ? lazyBlock("查看参数与返回 Schema", () => el("div", { className: "codemode-schema-body" }, [tool.declaration ? el("pre", { className: "tool-source", text: tool.declaration }) : null, tool.inputSchema ? structuredPart({ text: tool.inputSchema, truncated: tool.schemaTruncated }) : null, tool.outputSchema ? lazyBlock("返回结构 Schema", () => structuredPart({ text: tool.outputSchema!, truncated: tool.schemaTruncated })) : null])) : null;
    list.append(el("div", { className: "source" }, [el("div", { className: "row" }, [el("label", { className: "row" }, [en, el("strong", { text: tool.name })]), el("label", { className: "row" }, [ro, el("span", { text: "只读" })])]), el("div", { className: "muted small", text: tool.description }), schema]));
  }
  paginateChildren(list, { key: "mcp-server-tools:" + id });
}
export async function loadMcpServers(selected = mcpSelected) {
  if (!readToken()) return; const v = ++mcpLoadSeq, epoch = cs.epoch;
  const data = await readApi(G.mcpServers, "GET", "/admin/mcp/servers"); if (v !== mcpLoadSeq || epoch !== cs.epoch) return;
  mcpRows = data.servers; sel("mcp-server-select").replaceChildren(el("option", { value: "", text: "新增服务" }), ...data.servers.map(r => el("option", { value: r.server.id, text: r.server.id }))); mcpServerRender(selected);
}
async function mcpAction(action: "put" | "login" | "probe" | "activate" | "disable" | "remove") {
  const id = inp("mcp-server-id").value.trim(), expectedRevision = mcpRev;
  if (action === "remove" && !confirm("确认移除远程 MCP 服务 " + id + "？")) return;
  const allow = listInputs($("mcp-server-tools"), "input[data-tool]:checked").map(n => n.dataset.tool!).filter(Boolean);
  const body = action === "put" ? { action, expectedRevision, server: sel("mcp-server-auth").value === "reverse-websocket" ? { id, transport: "reverse-websocket" } : { id, url: inp("mcp-server-url").value.trim(), auth: sel("mcp-server-auth").value, headers: mcpRows.find(r => r.server.id === id)?.server.transport.headers || {}, ...(inp("mcp-server-scope").value.trim() ? { scope: inp("mcp-server-scope").value.trim() } : {}) } }
    : action === "login" ? { action, id }
    : action === "activate" ? { action, id, expectedRevision, selection: { allow, readOnly: listInputs($("mcp-server-tools"), "input[data-readonly]:checked").map(n => n.dataset.readonly!).filter(n => allow.includes(n)), resourceAllow: lines(($("mcp-server-resources") as HTMLTextAreaElement).value) } }
    : { action, id, expectedRevision };
  $("mcp-server-state").textContent = "处理中…";
  try {
    const res = await readApi(G.anyRec, "POST", "/admin/mcp/manage", body);
    if (isStr(res.url)) { inp("mcp-link-url").value = res.url; $("mcp-link").hidden = false; }
    await loadMcpServers(action === "remove" ? "" : id);
    $("mcp-server-state").textContent = res.status === "unavailable" || res.status === "oauth_not_supported" ? String(res.message || res.code || "") : action === "probe" ? "连接正常，请选择工具。" : action === "activate" ? "已启用。" : "";
    await loadOverview();
  } catch (e) { if (e instanceof ApiError && e.body?.rejectedTools) { const m = "启用失败：" + e.body.rejectedTools.map(t => t.name + "（" + t.reason + "）").join("；"); show(m, "error"); $("mcp-server-state").textContent = m; } else { fail(e); $("mcp-server-state").textContent = "操作失败，请重试。"; } }
}
export async function mcpUiLoad() {
  if (!readToken()) return; const version = ++mcpUi.version, scope = sel("mcp-access-thread").value, server = sel("mcp-access-server").value;
  mcpUi.loaded = false; mcpUi.approvals = [];
  const data = await readApi(G.mcpServers, "GET", "/admin/mcp/servers"); if (version !== mcpUi.version) return;
  mcpUiServers = data.servers.filter(r => r.server.enabled && r.server.id !== "cua").map(({ server: s }) => ({ id: s.id, tools: s.tools.allow, readOnly: s.tools.readOnly ?? [], revision: s.access.revision }));
  sel("mcp-access-server").replaceChildren(...mcpUiServers.map(s => el("option", { value: s.id, text: s.id })));
  if (mcpUiServers.some(s => s.id === server)) sel("mcp-access-server").value = server;
  const curSrv = sel("mcp-access-server").value;
  const [access, review] = await Promise.all([curSrv ? readApi(G.mcpAccess, "GET", "/admin/mcp/access?scope=" + encodeURIComponent(scope) + "&server=" + encodeURIComponent(curSrv)) : Promise.resolve(null), readApi(G.mcpApprovals, "GET", "/admin/mcp/approvals?scope=" + encodeURIComponent(scope))]);
  if (version !== mcpUi.version) return;
  const grant: McpGrant | null = access?.grant ?? null; mcpUi.revision = grant ? grant.revision : "none"; mcpUi.loaded = !!curSrv; mcpUi.approvals = review.approvals;
  $("mcp-access-editor").hidden = scope === "owner" || !curSrv;
  $("mcp-access-note").textContent = !curSrv ? "此处仅查看审批；Cua 设备授权请在设备页管理。" : grant ? "已加载当前授权。" : scope === "owner" ? "owner 私聊默认可使用所有已启用 MCP 服务。" : "当前会话尚未配置该服务授权。";
  ($("mcp-access-actors") as HTMLTextAreaElement).value = grant ? grant.actors.join("\n") : scope.startsWith("private:") ? scope.slice(8) : "";
  ($("mcp-access-resources") as HTMLTextAreaElement).value = grant ? grant.resourceAllow.join("\n") : "";
  ($("mcp-access-environments") as HTMLTextAreaElement).value = grant?.environments?.join("\n") ?? "";
  sel("mcp-access-tool-approval").value = grant?.toolApproval ?? "none"; sel("mcp-access-environment-approval").value = grant?.environmentApproval ?? "none";
  $("mcp-access-revision").textContent = "revision=" + mcpUi.revision; btn("mcp-access-revoke").disabled = !grant;
  const exp = grant?.expiresAt ? new Date(grant.expiresAt) : null;
  inp("mcp-access-expires").value = exp ? new Date(exp.getTime() - exp.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
  const srvDef = mcpUiServers.find(s => s.id === curSrv); $("mcp-access-environment-fields").hidden = !srvDef?.tools.some(isEnvironmentTool);
  const tList = $("mcp-access-tools"); tList.replaceChildren();
  for (const name of srvDef?.tools ?? []) { const cb = el("input", { type: "checkbox", value: name }) as HTMLInputElement; cb.checked = !!grant && grant.tools.includes(name); tList.append(el("label", { className: "row", style: "gap:5px" }, [cb, el("span", { className: "mono", text: name }), el("span", { className: "small muted", text: (srvDef?.readOnly ?? []).includes(name) ? "只读" : "非只读" })])); }
  paginateChildren(tList, { key: "mcp-access-tools:" + scope + ":" + curSrv }); renderApprovals();
}
function renderApprovals() {
  const list = $("mcp-approvals-list"); list.replaceChildren();
  const rows = mcpUi.approvals.filter(r => !inp("mcp-approvals-pending").checked || r.status === "pending");
  for (const row of rows) list.append(el("article", { className: "source" }, [
    el("div", { className: "row" }, [el("strong", { text: row.server_id + " · " + row.tool_name }), pill(row.status, "neutral")]),
    el("div", { className: "muted small", text: `申请人 ${row.actor} · ${row.scope} · 创建 ${time(row.created_at)}` }),
    el("details", {}, [el("summary", { text: "查看固定参数" }), el("pre", { className: "profile-text mono", text: row.args_json })]),
    row.status === "pending" ? el("div", { className: "row" }, [el("button", { className: "btn primary", type: "button", text: "批准并执行一次", onclick: () => void decideApproval(row, "approve") }), el("button", { className: "btn danger", type: "button", text: "拒绝", onclick: () => void decideApproval(row, "reject") })]) : null,
  ]));
  if (!rows.length) list.append(el("div", { className: "muted", text: inp("mcp-approvals-pending").checked ? "当前没有待审批调用。" : "当前没有调用审批记录。" }));
  paginateChildren(list, { key: "mcp-approvals:" + inp("mcp-approvals-pending").checked });
}
async function decideApproval(row: McpApproval, decision: "approve" | "reject") {
  try { const res = await readApi(G.anyRec, "POST", `/admin/mcp/approvals/${encodeURIComponent(row.id)}/${decision}?scope=${encodeURIComponent(row.scope)}`); const t = $("mcp-approval-result"); t.hidden = false; t.replaceChildren(el("strong", { text: decision === "approve" ? "审批执行结果" : "已拒绝调用" }), el("pre", { className: "profile-text mono", text: JSON.stringify(res.result ?? res, null, 2) })); await mcpUiLoad(); } catch (e) { fail(e); }
}
export async function mcpUiThreads() {
  if (!readToken()) return; const o = await readApi(G.overview, "GET", "/admin/overview"), select = sel("mcp-access-thread"), cur = select.value;
  select.replaceChildren(el("option", { value: "owner", text: "owner（默认私聊策略）" }), ...o.threads.filter(t => /^(?:group|private):[1-9][0-9]{0,19}$/.test(t.key)).map(t => el("option", { value: t.key, text: (t.name ? t.name + " · " : "") + t.key })));
  if ([...select.options].some(op => op.value === cur)) select.value = cur; await mcpUiLoad();
}
async function loadCloudflare() {
  if (!readToken()) return; const v = ++cfSeq, epoch = cs.epoch, g = await readApi(G.cfStatus, "GET", "/admin/cloudflare"); if (v !== cfSeq || epoch !== cs.epoch) return;
  $("cloudflare-login").hidden = !g.available; $("cloudflare-login").textContent = g.domain ? "重新授权 Cloudflare" : "授权 Cloudflare";
  $("cloudflare-state").textContent = g.reauth ? "授权已失效，请重新授权。" : g.domain ? "已授权 " + g.domain : "";
  const sum = $("cloudflare-editor").querySelector("summary"); if (sum) sum.textContent = "Cloudflare 账户管理 · " + (g.reauth ? "授权已失效" : g.domain ? `已授权 (${g.domain})` : "未授权");
  const ch = $("cloudflare-changes"); ch.replaceChildren(); ch.hidden = true; if (!g.domain) return;
  const rows = await readApi(G.cfChanges, "GET", "/admin/cloudflare/changes"); if (v !== cfSeq || epoch !== cs.epoch) return;
  for (const row of rows) {
    const item = el("div", { className: "source" }, [el("strong", { text: String(row.change.action || "变更") }), el("p", { className: "muted small", text: row.domain + " · " + row.status })]);
    if (row.status === "pending") for (const [dec, txt] of [["approve", "批准并执行"], ["reject", "拒绝"]] as const) item.append(el("button", { type: "button", className: "btn", text: txt, onclick: () => void api("POST", `/admin/cloudflare/changes/${row.id}/${dec}`).then(() => loadCloudflare(), fail) }));
    ch.append(item);
  }
  ch.hidden = rows.length === 0;
}
export async function completeCloudflareLogin() {
  if (!location.hash.startsWith("#cloudflare?")) return;
  const q = new URLSearchParams(location.hash.slice(12)); history.replaceState(null, "", location.pathname); runtimeHooks.consoleView?.("models", "models-mcp"); det("cloudflare-editor").open = true;
  let expected: string | null = null; try { expected = sessionStorage.getItem("joule-cloudflare-state"); sessionStorage.removeItem("joule-cloudflare-state"); } catch {}
  if (!readToken()) { runtimeHooks.showLogin?.("授权未完成，请登录后重新授权。"); return; }
  const st = q.get("state"), code = q.get("code"); if (!code || !expected || st !== expected) { show("授权未完成，请从本页重新发起。", "error"); return; }
  try { const g = await readApi(G.cfStatus, "POST", "/admin/cloudflare/complete", { state: st, code }); await loadCloudflare(); notice("Cloudflare 已授权：" + g.domain); } catch (e) { fail(e); }
}
export function initModels() {
  $("health-alerts").addEventListener("click", () => runtimeHooks.consoleView?.("access", "access-logs-tab"));
  $("diag-health-refresh").addEventListener("click", () => void loadHealth().catch(fail));
  $("mcp-link-copy").addEventListener("click", () => void navigator.clipboard.writeText(inp("mcp-link-url").value).then(() => notice("已复制"), () => show("复制失败", "error")));
  $("s-save").addEventListener("click", () => void saveSettings());
  $("m-save").addEventListener("click", () => { const sub = sel("m-sub-model").value, bg = sel("m-bg-model").value; void putModel({ model: parseSel(sel("m-model").value, sel("m-effort").value), subagentModel: sub ? parseSel(sub, sel("m-sub-effort").value) : null, ...(bg ? { backgroundModel: parseSel(bg, sel("m-bg-effort").value) } : state.model?.background ? { backgroundModel: null } : {}) }, "模型已保存，各会话下一回合生效"); });
  $("m-sub-reset").addEventListener("click", () => { if (state.model) void putModel({ model: state.model.current, subagentModel: null }, "子任务已恢复跟随主模型"); });
  $("m-bg-reset").addEventListener("click", () => { if (state.model) void putModel({ model: state.model.current, backgroundModel: null }, "后台模型已恢复跟随默认"); });
  $("m-sub-model").addEventListener("change", () => { sel("m-sub-effort").disabled = !sel("m-sub-model").value; });
  $("m-bg-model").addEventListener("change", () => { sel("m-bg-effort").disabled = !sel("m-bg-model").value; });
  $("codex-start").addEventListener("click", async () => { try { const aid = sel("codex-accounts").value, r = await readApi(G.anyRec, "POST", "/admin/model/oauth/codex/start", aid ? { accountId: aid } : {}); if (isStr(r.ticket)) { inp("codex-ticket").value = r.ticket; inp("codex-command").value = "node ./chatgpt-login.mjs " + location.origin; $("codex-pending").hidden = false; notice("配对码已生成"); } } catch (e) { fail(e); } });
  $("codex-refresh").addEventListener("click", async () => { try { await loadModel(); if (state.model?.codex.loggedIn) $("codex-pending").hidden = true; notice(CODEX_STATUS[state.model?.codex.status || ""] || "状态未知"); } catch (e) { fail(e); } });
  $("codex-select").addEventListener("click", async () => { const id = sel("codex-accounts").value; if (!id) return notice("请先选择账号"); try { renderModel(await readApi(G.modelView, "POST", "/admin/model/oauth/codex/select", { accountId: id })); notice("账号已切换"); } catch (e) { fail(e); } });
  $("codex-catalog").addEventListener("click", async () => { try { renderModel(await readApi(G.modelView, "POST", "/admin/model/oauth/codex/catalog")); notice("模型列表已刷新"); } catch (e) { fail(e); } });
  $("codex-logout").addEventListener("click", async () => { if (confirm("确认登出当前 ChatGPT / Codex 账号？")) try { await api("POST", "/admin/model/oauth/codex/logout"); notice("已登出"); void loadModel().catch(fail); } catch (e) { fail(e); } });
  $("codex-copy").addEventListener("click", () => void navigator.clipboard.writeText(inp("codex-ticket").value).then(() => notice("已复制"), () => show("复制失败", "error")));
  $("mcp-secret-save").addEventListener("click", async () => { const key = inp("mcp-secret-header").value.trim(), val = inp("mcp-secret-value").value.trim(); if (!mcpSelected || !key || !val) return; inp("mcp-secret-value").value = ""; btn("mcp-secret-save").disabled = true; try { await api("PUT", `/admin/mcp/servers/${encodeURIComponent(mcpSelected)}/credentials`, { expectedRevision: mcpRev, headers: { [key]: key.toLowerCase() === "authorization" && !/^[a-z]+\s/i.test(val) ? "Bearer " + val : val } }); await loadMcpServers(mcpSelected); await mcpAction("probe"); } catch (e) { fail(e); } finally { btn("mcp-secret-save").disabled = false; } });
  $("mcp-server-auth").addEventListener("change", syncAuthFields); $("mcp-server-select").addEventListener("change", () => mcpServerRender(sel("mcp-server-select").value)); $("mcp-server-reload").addEventListener("click", () => void loadMcpServers().catch(fail));
  for (const [b, a] of [["save", "put"], ["login", "login"], ["probe", "probe"], ["enable", "activate"], ["disable", "disable"], ["remove", "remove"]] as const) $("mcp-server-" + b).addEventListener("click", () => void mcpAction(a));
  $("mcp-access-threads").addEventListener("click", () => void mcpUiThreads()); $("mcp-access-refresh").addEventListener("click", () => void mcpUiLoad()); $("mcp-access-thread").addEventListener("change", () => void mcpUiLoad()); $("mcp-access-server").addEventListener("change", () => void mcpUiLoad()); $("mcp-approvals-pending").addEventListener("change", renderApprovals);
  for (const revoke of [false, true]) $(revoke ? "mcp-access-revoke" : "mcp-access-save").addEventListener("click", async () => {
    const scope = sel("mcp-access-thread").value, server = sel("mcp-access-server").value; if (scope === "owner" || !mcpUi.loaded) return;
    const actors = lines(($("mcp-access-actors") as HTMLTextAreaElement).value); if (!revoke && !actors.length) { show("请填写允许成员；* 表示全部", "error"); return; }
    const rawExp = inp("mcp-access-expires").value, expiresAt = rawExp ? new Date(rawExp).getTime() : null;
    const input = { ...($("mcp-access-environment-fields").hidden ? {} : { environments: revoke ? [] : lines(($("mcp-access-environments") as HTMLTextAreaElement).value), environmentApproval: sel("mcp-access-environment-approval").value }), ...(revoke ? {} : { toolApproval: sel("mcp-access-tool-approval").value }), tools: revoke ? [] : listInputs($("mcp-access-tools"), "input:checked").map(n => n.value), resourceAllow: revoke ? [] : lines(($("mcp-access-resources") as HTMLTextAreaElement).value), actors: actors.length ? actors : ["*"], expiresAt: revoke ? null : expiresAt };
    try { await api("PUT", `/admin/mcp/access?scope=${encodeURIComponent(scope)}&server=${encodeURIComponent(server)}`, { server, expected: mcpUi.revision, input }); show(revoke ? "已撤销授权" : "已保存授权", "info"); await mcpUiLoad(); } catch (e) { fail(e); }
  });
  $("cloudflare-login").addEventListener("click", async () => { try { const l = await readApi(G.anyRec, "POST", "/admin/cloudflare/start"); if (!isStr(l.url)) return; const u = new URL(l.url), st = u.searchParams.get("state"); if (u.origin !== "https://dash.cloudflare.com" || !st) throw new Error("device_oauth_state"); sessionStorage.setItem("joule-cloudflare-state", st); location.assign(u.href); } catch (e) { fail(e); } });
  $("cloudflare-editor").addEventListener("toggle", () => { if (det("cloudflare-editor").open) void loadCloudflare().catch(fail); }); $("cloudflare-reload").addEventListener("click", () => void loadCloudflare().catch(fail));
  if (/^#mcp-server=[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(location.hash)) { mcpSelected = location.hash.slice(12); det("mcp-server-editor").open = true; }
}
Object.assign(runtimeHooks, { loadHealth, loadOverview, loadModel, loadSettings });
