import { adminDownload, api, readApi, readToken } from "./api";
import { $, area, btn, el, frm, inp, pill, sel } from "./dom";
import { cs, listPager, paginateChildren, renderListPager, runtimeHooks } from "./state";
import { G, isRec, type MaintenanceOverride, type OpsSnapshot, type Persona, type WorkspaceObject, type WorkspaceSummary } from "./types";
import { accessCell, accessEmpty, accessRun, bjTime, bytes, describe, fail, parseList, show, time } from "./utils";

type PageState = { cursor: string | undefined; history: (string | undefined)[]; version: number };
export const accessState = {
  persona: null as Persona | null, ops: null as OpsSnapshot | null, overrides: {} as Record<string, MaintenanceOverride>,
  alerts: { cursor: undefined, history: [], version: 0 } as PageState,
  deliveries: { cursor: undefined, history: [], version: 0 } as PageState,
  diag: { before: undefined as number | undefined, history: [] as (number | undefined)[], version: 0, expanded: new Set<string>() },
};
const LIMIT_NAMES: (keyof OpsSnapshot["value"]["sendLimits"])[] = ["perChatMinute", "perChatHour", "chatBreakerMinutes", "globalMinute", "globalBreakerMinutes"];
const RET_NAMES: Exclude<keyof MaintenanceOverride, "consolidate">[] = ["rawDays", "rawHardMaxDays", "summaryDays", "eventsDays"];
const RET_LABELS = { rawDays: "原文", rawHardMaxDays: "原文上限", summaryDays: "摘要", eventsDays: "事件" };
const ACCESS_ST: Record<string, string> = { queued: "等待发送", sending: "等待回执", sent: "已确认", unknown: "结果不明", failed: "失败", rejected: "已拒绝", panel: "仅面板", pending: "待通知", acked: "已确认", resolved: "已恢复" };
const CAP_LABELS: Record<string, string> = { send: "主动发送", schedule: "定时任务", workspace: "本人私聊工作区" };

export async function loadAccessPersona() {
  const value = await readApi(G.persona, "GET", "/admin/persona"); accessState.persona = value;
  area("access-persona").value = value.text; $("access-persona-revision").textContent = "修订 " + value.revision.slice(0, 8); btn("access-persona-save").disabled = false;
}
function renderOverrides() {
  const body = $("access-overrides"); body.replaceChildren();
  for (const [thread, val] of Object.entries(accessState.overrides)) {
    const parts = RET_NAMES.filter(n => val[n] !== undefined).map(n => RET_LABELS[n] + " " + val[n] + " 天");
    if (val.consolidate !== undefined) parts.push("整理" + (val.consolidate ? "开启" : "关闭"));
    body.append(el("tr", {}, [accessCell(thread), accessCell(parts.join("，") || "沿用全局"), el("td", {}, [el("button", { type: "button", className: "btn compact", text: "移除", onclick: () => { delete accessState.overrides[thread]; renderOverrides(); } })])]));
  }
  if (!Object.keys(accessState.overrides).length) accessEmpty("access-overrides", 3, "全部会话沿用全局默认");
  paginateChildren(body);
}
export async function loadAccessOps() {
  const snap = await readApi(G.ops, "GET", "/admin/ops-settings"), v = snap.value; accessState.ops = snap; accessState.overrides = structuredClone(v.threads);
  for (const n of LIMIT_NAMES) inp("access-limit-" + n).value = String(v.sendLimits[n]);
  for (const n of RET_NAMES) inp("access-default-" + n).value = String(v.defaults[n]);
  inp("access-default-consolidate").checked = v.defaults.consolidate; inp("access-alert-owner").checked = v.alertOwner;
  inp("access-alert-throttle").value = String(v.alertThrottleMinutes); inp("access-owner-throttle").value = String(v.ownerAlertThrottleMinutes);
  $("access-ops-revision").textContent = "修订 " + snap.revision.slice(0, 8); btn("access-ops-save").disabled = false; renderOverrides();
}
async function accessPage<T extends { next?: string }>(kind: "alerts" | "deliveries", load: (path: string) => Promise<T>, render: (d: T) => void, reset = false) {
  const st = accessState[kind], version = ++st.version, epoch = cs.epoch;
  for (const b of listPager($(`access-${kind}`)).querySelectorAll("button")) b.disabled = true;
  if (reset) { st.cursor = undefined; st.history = []; }
  const data = await load("/admin/" + kind + (st.cursor ? "?cursor=" + encodeURIComponent(st.cursor) : ""));
  if (version !== st.version || epoch !== cs.epoch) return;
  render(data);
  renderListPager($(`access-${kind}`), st.history.length + 1, !!data.next, () => { st.cursor = st.history.pop(); void accessPage(kind, load, render).catch(fail); }, () => { st.history.push(st.cursor); st.cursor = data.next; void accessPage(kind, load, render).catch(fail); });
}
export function loadAccessAlerts(reset = false) {
  return accessPage("alerts", p => readApi(G.alerts, "GET", p), data => {
    const body = $("access-alerts"); body.replaceChildren();
    for (const a of data.alerts) {
      const at = a.lastSeenAt ?? a.updatedAt, rec = a.status.startsWith("notice_") || a.message.startsWith("[恢复通知]");
      const label = rec ? "恢复通知" : (ACCESS_ST[a.status] || a.status) + (a.closedAt && a.status !== "resolved" ? " · 已恢复" : ""), tone = rec || a.closedAt ? "ok" : a.ackedAt ? "warn" : "bad";
      const act = el("td");
      if (!a.closedAt && a.id) {
        const id = a.id, row = el("div", { className: "row" });
        if (!a.ackedAt) row.append(el("button", { type: "button", className: "btn compact", text: "确认", onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => { await api("POST", `/admin/alerts/${encodeURIComponent(id)}/ack`); await loadAccessAlerts(); void runtimeHooks.loadHealth?.(); show("告警已确认", "info"); }) }));
        row.append(el("button", { type: "button", className: "btn compact", text: "关闭", onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => { await api("POST", `/admin/alerts/${encodeURIComponent(id)}/resolve`); await loadAccessAlerts(); void runtimeHooks.loadHealth?.(); show("告警已关闭", "info"); }) }));
        act.append(row);
      } else act.textContent = "-";
      body.append(el("tr", {}, [el("td", { className: "mono", text: bjTime(at) + " / " + a.scope }), accessCell(a.origin === "web" ? "网页" : "QQ"), accessCell(a.message), el("td", {}, [pill(label, tone)]), act]));
    }
    if (!data.alerts.length) accessEmpty("access-alerts", 5);
  }, reset);
}
export function loadAccessDeliveries(reset = false) {
  return accessPage("deliveries", p => readApi(G.deliveries, "GET", p), data => {
    const body = $("access-deliveries"); body.replaceChildren();
    for (const d of data.deliveries) {
      const act = el("td");
      if (d.state === "unknown" && d.error !== "delivery_evidence_expired") act.append(el("button", { type: "button", className: "btn compact", text: "读取历史查证", onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => { const r = await readApi(G.anyRec, "POST", `/admin/deliveries/${encodeURIComponent(d.id)}/reconcile`); await loadAccessDeliveries(); show(r.state === "sent" ? "已确认发送" : "尚无可靠证据", "info"); }) }));
      body.append(el("tr", {}, [accessCell(time(d.createdAt) + " / " + d.id), accessCell(ACCESS_ST[d.state] || d.state), accessCell(d.messageId || d.error || "-"), act]));
    }
    if (!data.deliveries.length) accessEmpty("access-deliveries", 4);
  }, reset);
}
export async function loadDiagLogs(reset = false) {
  const d = accessState.diag, version = ++d.version, epoch = cs.epoch;
  if (reset) { d.before = undefined; d.history = []; d.expanded.clear(); }
  const p = new URLSearchParams({ limit: "50" });
  for (const [k, val] of [["level", sel("diag-level").value], ["subsystem", sel("diag-subsystem").value], ["thread", inp("diag-thread").value.trim()], ["code", inp("diag-code").value.trim()], ["event", inp("diag-event").value.trim()], ["fingerprint", inp("diag-fingerprint").value.trim()]] as const) if (val) p.set(k, val);
  if (d.before !== undefined) p.set("before", String(d.before));
  const body = $("diag-logs"); body.replaceChildren(el("tr", {}, [el("td", { colspan: 5, className: "muted", text: "正在载入…" })]));
  const page = await readApi(G.diagLogs, "GET", "/admin/logs?" + p);
  if (version !== d.version || epoch !== cs.epoch) return;
  const renderRows = () => {
    body.replaceChildren();
    if (!page.logs.length) { accessEmpty("diag-logs", 5, "当前筛选条件下没有诊断日志"); return; }
    for (const log of page.logs) {
      const key = String(log.seq ?? `${log.at}:${log.event}:${log.fingerprint ?? ""}`), exp = d.expanded.has(key);
      body.append(el("tr", {}, [
        el("td", { className: "mono", text: bjTime(log.at) }),
        el("td", {}, [el("div", { className: "row" }, [pill(log.level, log.level === "error" ? "bad" : "warn"), log.subsystem ? el("span", { className: "pill neutral", text: log.subsystem }) : null])]),
        el("td", {}, [el("div", { className: "mono", text: log.event }), el("div", { className: "diag-site-line" }, [log.code ? el("span", { className: "mono", text: "code=" + log.code }) : null, log.site ? el("span", { className: "mono", text: log.site }) : null, log.fingerprint ? el("button", { type: "button", className: "diag-fp-chip", text: log.fingerprint, onclick: () => { inp("diag-fingerprint").value = log.fingerprint!; void loadDiagLogs(true).catch(fail); } }) : null])]),
        el("td", { className: "mono small", text: [log.thread, log.actor && log.actor !== "thread" ? log.actor : ""].filter(Boolean).join(" / ") || "-" }),
        el("td", {}, [el("button", { type: "button", className: "link-btn small", text: exp ? "收起" : "详情", onclick: () => { if (exp) d.expanded.delete(key); else d.expanded.add(key); renderRows(); } })]),
      ]));
      if (exp) body.append(el("tr", { className: "ops-detail-row" }, [el("td", { colspan: 5 }, [el("div", { className: "ops-detail-box" }, [el("pre", { className: "ops-json", text: JSON.stringify(log, null, 2) })])])]));
    }
  };
  renderRows();
  btn("diag-prev").disabled = d.history.length === 0; btn("diag-next").disabled = page.next === undefined;
  btn("diag-prev").onclick = () => { d.before = d.history.pop(); void loadDiagLogs(false).catch(fail); };
  btn("diag-next").onclick = () => { if (page.next !== undefined) { d.history.push(d.before); d.before = page.next; void loadDiagLogs(false).catch(fail); } };
  $("diag-meta").textContent = `第 ${d.history.length + 1} 页 · 本页 ${page.logs.length} 条`;
}
let refreshInspect: (() => Promise<void>) | undefined;
export async function loadAccessGrants() {
  const data = await readApi(G.grants, "GET", "/admin/grants"), body = $("access-grants"); body.replaceChildren();
  for (const g of data.grants) body.append(el("tr", {}, [
    accessCell(g.user), accessCell(g.caps.map(c => CAP_LABELS[c] ?? c).join("、")),
    accessCell((g.targets.length ? g.targets.join("、") : "无主动发送目标") + " / " + (g.scopes === undefined ? "任意来源" : g.scopes.length ? g.scopes.join("、") : "无允许来源")),
    accessCell((g.expired ? "已过期 · " : "") + (g.expires_at ? time(g.expires_at) : "长期")),
    el("td", {}, [el("button", { type: "button", className: "btn danger compact", text: "撤销", onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => { await api("POST", "/admin/grants/revoke", { user: g.user }); await loadAccessGrants(); show("授权已撤销", "info"); }) })]),
  ]));
  if (!data.grants.length) accessEmpty("access-grants", 5);
  paginateChildren(body); await refreshInspect?.();
}
const wsBase = (t: string) => "/admin/threads/" + encodeURIComponent(t) + "/workspace";
const wsStatus = (msg: string, bad = false) => { $("workspace-state").textContent = msg; $("workspace-state").style.color = bad ? "var(--bad-fg)" : "var(--ok-fg)"; };
function renderWorkspace(t: string, s: WorkspaceSummary) {
  btn("workspace-stop").disabled = s.container !== "running";
  $("workspace-current").textContent = `${t} · 容器${s.container === "running" ? "运行中" : s.container === "stopped" ? "已停止" : "不可用"} · ${s.scratch.hasBackup ? "/scratch " + bytes(s.scratch.sizeBytes) : "/scratch 无备份"} · 持久对象 ${s.objects.files.length} 个 (${bytes(s.objects.totalBytes)})`;
  const box = $("workspace-files"); box.replaceChildren();
  if (!s.objects.files.length) { box.append(el("div", { className: "workspace-empty", text: "暂无持久对象（r2://）。" })); return; }
  const tbody = el("tbody", {}, s.objects.files.map((f: WorkspaceObject) => el("tr", {}, [
    el("td", { className: "workspace-path", text: "r2://" + f.key }), el("td", { text: bytes(f.bytes) }),
    el("td", { className: "row" }, [
      el("button", { className: "btn compact", text: "下载", onclick: () => void adminDownload(wsBase(t) + "/file?" + new URLSearchParams({ key: f.key }), f.key.split("/").pop() ?? "download").catch(e => wsStatus(describe(e), true)) }),
      el("button", { className: "btn compact danger", text: "删除", onclick: async () => { if (!confirm("确认删除 r2://" + f.key + "？")) return; try { await api("DELETE", wsBase(t) + "/file?" + new URLSearchParams({ key: f.key })); renderWorkspace(t, await readApi(G.workspace, "GET", wsBase(t))); wsStatus("已删除 r2://" + f.key); } catch (e) { wsStatus(describe(e), true); } } }),
    ]),
  ])));
  box.append(el("table", {}, [tbody])); paginateChildren(tbody, { key: "workspace-files:" + t });
}
export async function loadWorkspace() {
  const t = inp("workspace-thread").value.trim() || "owner"; inp("workspace-thread").value = t;
  await accessRun(btn("workspace-load"), async () => { renderWorkspace(t, await readApi(G.workspace, "GET", wsBase(t))); wsStatus("已加载工作区状态。"); });
}
let boundDoc: Document | undefined;
export function initAccess() {
  if (boundDoc === document) return; boundDoc = document;
  $("access-alerts-refresh").addEventListener("click", () => void accessRun(btn("access-alerts-refresh"), () => loadAccessAlerts(true)));
  $("access-deliveries-refresh").addEventListener("click", () => void accessRun(btn("access-deliveries-refresh"), () => loadAccessDeliveries(true)));
  $("diag-refresh").addEventListener("click", () => void accessRun(btn("diag-refresh"), () => loadDiagLogs(true)));
  $("diag-filters").addEventListener("submit", e => { e.preventDefault(); void accessRun(btn("diag-query"), () => loadDiagLogs(true)); });
  $("access-persona-form").addEventListener("submit", e => { e.preventDefault(); const p = accessState.persona; if (p) void accessRun(btn("access-persona-save"), async () => { const r = await readApi(G.anyRec, "PUT", "/admin/persona", { text: area("access-persona").value, expected: p.revision }); if (isRec(r.value) && G.persona(r.value)) { accessState.persona = r.value; $("access-persona-revision").textContent = "修订 " + r.value.revision.slice(0, 8); show("人格已保存，下一回合生效", "info"); } }); });
  $("access-override-add").addEventListener("click", () => {
    const t = inp("access-override-thread").value.trim(); if (!/^(owner|(group|private):[1-9][0-9]{4,15})$/.test(t)) { show("会话必须是 owner、group:群号或 private:QQ号", "error"); return; }
    const val: MaintenanceOverride = {}; for (const n of RET_NAMES) { const f = inp("access-override-" + n); if (f.value.trim()) val[n] = Number(f.value); }
    const c = sel("access-override-consolidate").value; if (c) val.consolidate = c === "true"; accessState.overrides[t] = val; renderOverrides();
  });
  $("access-ops-form").addEventListener("submit", e => { e.preventDefault(); const ops = accessState.ops; if (ops) void accessRun(btn("access-ops-save"), async () => {
    const value = structuredClone(ops.value);
    for (const n of LIMIT_NAMES) value.sendLimits[n] = Number(inp("access-limit-" + n).value);
    for (const n of RET_NAMES) value.defaults[n] = Number(inp("access-default-" + n).value);
    value.defaults.consolidate = inp("access-default-consolidate").checked; value.alertOwner = inp("access-alert-owner").checked;
    value.alertThrottleMinutes = Number(inp("access-alert-throttle").value); value.ownerAlertThrottleMinutes = Number(inp("access-owner-throttle").value);
    value.threads = structuredClone(accessState.overrides);
    const r = await readApi(G.anyRec, "PUT", "/admin/ops-settings", { value, expected: ops.revision });
    if (G.ops(r.current)) { accessState.ops = r.current; $("access-ops-revision").textContent = "修订 " + r.current.revision.slice(0, 8); show("运维设置已保存", "info"); }
  }); });
  let permVer = 0; const clearPerm = () => { permVer++; refreshInspect = undefined; $("permission-result").replaceChildren(); };
  $("permission-query").addEventListener("input", clearPerm);
  document.addEventListener("joule-logout", () => { clearPerm(); inp("permission-user").value = ""; inp("permission-group").value = ""; });
  const inspect = async () => {
    const v = ++permVer, q = new URLSearchParams({ user: "qq:" + inp("permission-user").value.trim() }), grp = inp("permission-group").value.trim(); if (grp) q.set("scope", "group:" + grp);
    try {
      const view = await readApi(G.permissions, "GET", "/admin/permissions?" + q, undefined, () => v === permVer && !!readToken()), res = $("permission-result");
      res.replaceChildren(el("strong", { text: view.user + " · " + view.scope }));
      if (view.isOwner) res.append(el("p", { text: "此账号属于 owner。" }));
      const row = (l: string, items: string[]) => res.append(el("div", {}, [el("strong", { text: l + "　" }), el("span", { text: items.join("、") || "无" })]));
      row("用户能力", view.caps.map(c => CAP_LABELS[c] ?? c)); if (view.caps.includes("send")) row("发送目标", view.targets);
      row("设备", view.devices.map(d => d.id + (d.caps.length ? "（" + d.caps.join("、") + "）" : ""))); row("可执行技能", view.skills);
      if (!view.mcp.length) row("MCP 服务", []); for (const g of view.mcp) row("MCP · " + g.server, [g.status, ...g.tools]);
    } catch (e) { if (v === permVer) fail(e); }
  };
  $("permission-query").addEventListener("submit", e => { e.preventDefault(); refreshInspect = inspect; void inspect(); });
  $("access-grant-restrict").addEventListener("change", () => { area("access-grant-scopes").disabled = !inp("access-grant-restrict").checked; });
  $("access-grant-form").addEventListener("submit", e => {
    e.preventDefault(); void accessRun(frm("access-grant-form").querySelector("button[type=submit]"), async () => {
      const user = inp("access-grant-user").value.trim(), caps: string[] = [];
      if (inp("access-grant-send").checked) caps.push("send"); if (inp("access-grant-schedule").checked) caps.push("schedule"); if (inp("access-grant-workspace").checked) caps.push("workspace");
      if (!caps.length) { show("至少选择一项授权能力", "error"); return; }
      const body: Record<string, unknown> = { user: user.startsWith("qq:") ? user : "qq:" + user, caps, targets: parseList(area("access-grant-targets").value) };
      if (inp("access-grant-restrict").checked) body.scopes = parseList(area("access-grant-scopes").value);
      if (inp("access-grant-hours").value.trim()) body.expires_in_hours = Number(inp("access-grant-hours").value);
      await api("POST", "/admin/grants", body); await loadAccessGrants(); show("授权已保存", "info");
    });
  });
  $("workspace-load").onclick = () => void loadWorkspace();
  $("workspace-stop").onclick = () => { const t = inp("workspace-thread").value.trim() || "owner"; if (confirm("确认停止当前会话 " + t + " 的沙箱容器？")) void accessRun(btn("workspace-stop"), async () => { await api("POST", wsBase(t) + "/reset-runtime", {}); renderWorkspace(t, await readApi(G.workspace, "GET", wsBase(t))); wsStatus("容器已停止。"); }); };
}
