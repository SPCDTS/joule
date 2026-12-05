import * as C from "./app-contracts";
import { Check } from "typebox/value";
import type { Static } from "typebox";
import type { RefreshDiagnostic } from "./api";
import { $, input, el, clear, pill } from "./dom";
export { $, input, el, clear, pill } from "./dom";
import { api, readApi, ApiError, loginSession, logoutSession, readToken, restoreSession, seedCookieSessionHint } from "./api";
export { adminFetch, api, ApiError, readToken, writeToken } from "./api";
import { chooseSubagent, consoleView, cs, renderConsoleThreads, resetConsole, startConsole } from "./console";
import { loadManagement } from "./management";
import { paginateChildren } from "./pagination";

export async function loadMemory(): Promise<void> {
  return (await import("./memory")).loadMemory();
}

let cachedRenderGitHub: ((source: C.Sources["sources"][number], github: C.Sources["github"]) => HTMLElement) | undefined;
let cachedOutlookPanel: ((status: C.Sources["outlook"]) => HTMLElement) | undefined;
import { ADMIN_PAGE_SIZE } from "../src/admin/pagination";
import {
  EVENT_KIND_LABEL,
  SOURCE_PAUSE_LABEL,
  buildRruleFromPreset,
  formatRelativeTime,
  formatRruleZh,
  formatUtcToBeijingInput,
  parseBeijingInputToUtc,
  parseRruleToPreset,
  type SchedulePresetMode,
  type WeekdayCode,
} from "./ops-format";

export const EVENT_KINDS = ["", "mcp_call", "mcp_catalog", "mcp_management", "memory_extract", "memory_write"];
export const MORE_KINDS = ["cloudflare_management", "cua_pairing", "web_search", "generate_image", "reply_guard", "coding_exec", "coding_read", "coding_write", "coding_edit"];
export const LOGIN: Record<string, [string, string]> = { ok: ["已登录", "ok"], needed: ["需要登录", "warn"], error: ["凭据错误", "bad"], unconfigured: ["未配置", "neutral"] };
export const CREDENTIAL: Record<string, string> = { oauth: "OAuth（CIMD）", static: "静态凭据", none: "无凭据" };
export const ERRORS: Record<string, string> = {
  cua_directory_unavailable: "暂时无法读取 Cua 设备目录，请检查节点连接后刷新。",
  unknown_space: "设备已不在当前目录中，请刷新设备列表。",
  pairing_full: "VPS 的设备配对名额已用完。",
  pairing_unavailable: "VPS 配对服务暂不可用，请核对桥连接和设备接入配置。",
  device_unavailable: "目标设备当前未就绪或已离线，请确认设备在线后重试。",
  unassigned_space: "请先为该会话分配目标设备，再保存设备能力。",
  token_required: "Token 认证必须填写 Bearer Token（修改 URL 或新建设备时不可留空）。",
  oauth_not_supported: "目标 ARC 地址未提供受支持的 OAuth（CIMD）元数据，可检查地址或改用 Bearer Token。",
  device_limit: "Android 设备数量已达上限（32 台），请删除不再使用的设备后重试。",
  invalid_url: "ARC MCP 地址必须是公网可达的 https:// 地址（不能是 localhost、.local 或 IP）。",
  auth_required: "需要先完成 OAuth 授权或填写有效凭据。",
  auth_failed: "目标设备拒绝了当前凭据，请核对 Bearer Token 或重新进行 OAuth 授权。",
  outlook_account: "请选择最初绑定的 Outlook 账号，避免用其他地址发送。",
  outlook_permissions: "请在微软授权页同意读取个人资料、读取邮件、发送邮件和离线访问。",
  outlook_exchange: "微软授权未完成，请核对应用密钥、重定向地址和组织授权策略后重新连接。",
  outlook_profile: "未取得此账户的 Outlook 邮箱地址。",
  outlook_tenant: "请核对 OUTLOOK_TENANT_ID 与微软应用支持的账号类型。",
  outlook_state: "授权已过期，请在此标签页重新连接 Outlook。",
  outlook_reauthorize: "Outlook 授权已失效，请重新连接。",
  device_oauth_state: "授权请求已过期，请从当前标签页重新授权。",
  device_oauth_zone: "没有找到匹配的活动域名。请核对授权账户、部署域名或 DEVICE_TUNNEL_DOMAIN。",
  device_oauth_refresh_missing: "Cloudflare 未授予离线续期权限，请重新授权。",
  device_oauth_scope: "Cloudflare 所需权限不完整，请重新授权。",
  device_oauth_exchange: "Cloudflare 换取令牌失败，请重新授权。",
  device_oauth_reauthorize: "Cloudflare 授权已失效，请重新授权。",
  device_cloudflare_denied: "Cloudflare 未授权此操作，请核对本次同意的可选权限。",
  device_cloudflare_rejected: "Cloudflare 拒绝了这组参数，请核对资源和当前状态。",
  device_cloudflare_review_expired: "申请已处理或已过期，请刷新。",
  device_cloudflare_unknown: "操作结果暂时无法确认，请先查询 Cloudflare 的实际状态。",
  view_pending: "展示数据尚未同步，请稍后刷新。升级后的历史数据将在维护任务中补齐。",
  busy: "会话正在运行或压缩，请先停止或等待完成后重试",
  invalid_cursor: "历史分页标记已失效，请重新打开历史",
  conflict: "数据已被别处修改，请确认最新值后再保存",
  invalid_request: "请求格式不正确",
  invalid_json: "请求格式不正确",
  invalid_namespace: "命名空间只能是 owner 或 group:群号",
  invalid_query: "查询参数不正确",
  not_found: "目标不存在",
  unavailable: "服务暂不可用",
  unconfigured: "未配置 OAUTH_STORE_KEY，不能登录",
  server_unavailable: "该服务未启用或不支持此操作",
  internal: "服务内部错误",
  invalid_model: "该模型当前不可用",
  invalid_state: "登录已过期或与本次授权不匹配，请重新开始登录",
  missing_code: "回调地址里没有 code，请粘贴浏览器地址栏里的完整地址",
  authorization_denied: "ChatGPT 授权被拒绝",
  invalid_callback: "回调地址格式不正确",
  token_exchange: "刷新或换取凭据失败，请查看诊断信息",
  invalid_identity: "账号身份校验失败，请重新授权所选账号",
  catalog_failed: "读取账号模型列表失败，授权已保留，请查看诊断后重试",
  invalid_name: "技能名只能用小写字母、数字和连字符，以字母或数字开头，最长 64 位",
  missing_frontmatter: "SKILL.md 开头缺少以 --- 包围的 frontmatter",
  name_mismatch: "frontmatter 的 name 与技能名不一致",
  missing_description: "frontmatter 缺少 description",
  description_too_long: "description 超过 500 字",
  skill_too_large: "SKILL.md 超过 256 KiB",
  invalid_path: "附件路径不合法",
  invalid_file: "附件只能是文本",
  file_too_large: "单个附件超过 64 KiB",
  files_too_large: "附件合计超过 512 KiB",
  invalid_settings: "设置不合法：轮询间隔 30～3600 秒、合并窗口 0～600 秒、预算每小时 1～100 次，均为整数；标签不能重复；安静时段写 HH:MM，起止都填或都留空",
};
export const CODEX_STATUS: Record<string, string> = { catalog_pending: "已授权，目录待恢复", logged_out: "未登录", ready: "凭据有效", refresh_due: "到期待刷新", refresh_failed: "刷新失败", reauth_required: "需要重新授权" };
export function refreshDiagnostic(failure: RefreshDiagnostic | null | undefined) {
  if (!failure) return "";
  return [failure.kind, failure.status ? "HTTP " + failure.status : "", failure.oauthCode,
    failure.challenge ? "Cloudflare challenge" : "", failure.format, failure.requestId ? "request " + failure.requestId : "",
    failure.cfRay ? "ray " + failure.cfRay : ""].filter(Boolean).join(" · ");
}
export const MODEL_REASONS: Record<string, string> = { missing_key: "缺 DEEPSEEK_API_KEY", missing_gemini_key: "缺 GEMINI_API_KEY", login_required: "未登录 ChatGPT", unconfigured: "未配置 OAUTH_STORE_KEY",
  unknown_provider: "provider 未注册", unknown_model: "目录里没有这个模型", unavailable: "不可用" };
export type SourceFields = Record<"intervalS" | "mergeWindowS" | "budgetPerHour" | "requireLabels" | "excludeLabels" | "excludeSenders" | "quietStart" | "quietEnd", HTMLInputElement>;
export interface AppState {
  overview: C.Overview | null; health: C.HealthReport | null; settings: C.Settings | null; model: C.ModelView | null;
  eventKind: string; eventResult: string; eventThread: string; before: number | undefined; history: (number | undefined)[]; next: number | undefined;
  eventsVersion: number;
  expandedEvents: Set<string>;
  memoryNs: string; memoryQuery: string; memoryView: C.MemoryView | null; profile: C.Profile | null;
  armedDelete: number | null; skills: C.Skills; armedSkill: string | null; timer: number | undefined; healthTimer: number | undefined; noticeTimer: number | undefined;
  subagents: Record<string, { list: C.Subagents | null }>; schedules: C.Schedule[]; armedSchedule: string | null;
  scheduleFilter: string; scheduleQuery: string; expandedSchedules: Set<string>; editingScheduleId: string | null;
  sources: C.Sources | null; editingSource: string | null; sourceForms: Record<string, HTMLDetailsElement>;
}
export const state: AppState = { overview: null, health: null, settings: null, model: null, eventKind: "", eventResult: "", eventThread: "owner", before: undefined, history: [], next: undefined,
  eventsVersion: 0,
  expandedEvents: new Set(),
  memoryNs: "owner", memoryQuery: "", memoryView: null, profile: null, armedDelete: null, skills: [], armedSkill: null, timer: undefined, healthTimer: undefined, noticeTimer: undefined,
  subagents: {}, schedules: [], armedSchedule: null, scheduleFilter: "active", scheduleQuery: "", expandedSchedules: new Set(), editingScheduleId: null,
  sources: null, editingSource: null, sourceForms: {} };

export const pad = (n: number) => String(n).padStart(2, "0");
export const BEIJING_SEC = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
export function bjParts(ms: number) {
  const p: Record<string, string> = {};
  for (const part of BEIJING_SEC.formatToParts(ms)) p[part.type] = part.value;
  return p;
}
export function time(ms: number | null | undefined) {
  if (!ms) return "-";
  const p = bjParts(ms), n = bjParts(Date.now());
  const clock = p.hour + ":" + p.minute + ":" + p.second;
  return p.year === n.year && p.month === n.month && p.day === n.day ? clock : p.month + "-" + p.day + " " + p.hour + ":" + p.minute;
}
export const bytes = (n: unknown) => typeof n !== "number" ? "-" : n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KB";
export const BEIJING = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function bjTime(ms: number | null | undefined) {
  if (!ms) return "-";
  const p: Record<string, string> = {};
  for (const part of BEIJING.formatToParts(ms)) p[part.type] = part.value;
  return p.month + "-" + p.day + " " + p.hour + ":" + p.minute;
}
export const duration = (ms: unknown) => typeof ms !== "number" ? "-" : ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";

export function describe(error: unknown) {
  if (error instanceof ApiError) {
    const code = error.body && error.body.error;
    const reason = error.body && error.body.reason;
    const diagnostic = refreshDiagnostic(error.body && error.body.diagnostic);
    return (ERRORS[code || ""] || ("请求失败（" + error.status + (code ? " " + code : "") + "）")) + (reason ? "：" + (MODEL_REASONS[reason] || reason) : "") + (diagnostic ? "：" + diagnostic : "");
  }
  if ((error instanceof DOMException || error instanceof Error) && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "请求超时，请稍后重试";
  }
  if (error instanceof Error && error.message.startsWith("invalid_admin_response")) {
    return "返回数据格式校验失败，请刷新页面重试";
  }
  return "网络错误，请稍后再试";
}
export function show(message: string, tone: "info" | "error") {
  const line = $("status");
  line.textContent = message;
  line.className = "status-line " + tone;
  line.hidden = false;
  clearTimeout(state.noticeTimer);
  if (tone === "info") state.noticeTimer = setTimeout(() => { line.hidden = true; }, 6000);
}
export const fail = (error: unknown) => { if (!(error instanceof ApiError && error.status === 401)) show(describe(error), "error"); };
export const notice = (message: string) => show(message, "info");
export function showLogin(message: string) {
  resetConsole();
  state.health = null;
  clearInterval(state.timer);
  state.timer = undefined;
  clearInterval(state.healthTimer);
  state.healthTimer = undefined;
  clearTimeout(state.noticeTimer);
  state.noticeTimer = undefined;
  $("schedule-dialog").close();
  $("ops-detail").close();
  $("app").hidden = true;
  $("login").hidden = false;
  $("login-message").textContent = message;
  $("cua-setup-token").value = "";
  $("cua-grant-devices").replaceChildren();
  document.dispatchEvent(new Event("joule-logout"));
  $("login-token").value = "";
  $("login-token").focus();
}
export function start() {
  $("login").hidden = true;
  $("app").hidden = false;
  $("status").hidden = true;
  startConsole();
  loadOverview().catch(fail);
  void loadHealth().catch(() => {});
  clearInterval(state.timer);
  state.timer = undefined;
  clearInterval(state.healthTimer);
  const healthTimer = setInterval(() => {
    if (!document.hidden && readToken()) void loadHealth().catch(() => {});
  }, 60_000);
  if (healthTimer && typeof (healthTimer as unknown as { unref?: () => void }).unref === "function") {
    (healthTimer as unknown as { unref: () => void }).unref();
  }
  state.healthTimer = healthTimer as unknown as number;
}
export function refresh() {
  return Promise.all([loadOverview(), loadHealth().catch(() => {}), loadManagement(cs.view)]).then(() => {
    $("refreshed").textContent = "刷新于 " + time(Date.now());
  }).catch(fail);
}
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
export async function loadHealth() {
  const epoch = cs.epoch;
  const report = await readApi(C.HealthReport, "GET", "/admin/health");
  if (epoch !== cs.epoch) return;
  state.health = report;
  renderHealth(report);
}
export function renderHealth(report: C.HealthReport) {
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
        onclick: () => consoleView("access", "access-diag-tab"),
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
  renderConsoleThreads();
  if(cs.view==="memory")await Promise.all(Object.keys(state.subagents).map(loadSubagents));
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
  $("card-threads-sub").textContent = (o.threads.some(t=>"error" in t.stats)?"部分会话待同步 · 已同步：":"") + "处理中 " + totals.queued + " · 完成 " + totals.done + " · 失败 " + totals.failed;
  const schedule = "error" in o.schedule ? "定时 不可用" : "定时 " + o.schedule.active + " 个" + (o.schedule.paused ? "（暂停 " + o.schedule.paused + "）" : "");
  $("card-threads-extra").textContent = schedule + " · 事件积压 " + ("error" in o.events ? "不可用" : o.events.held);
  renderRules(o.sendRules);
  renderThreads(o.threads);
  renderMcp(o.mcp);
  renderSecrets(o.configured);
  fillSelect($("ev-thread"), o.threads.map(t => t.key), state.eventThread);
  fillSelect($("mem-ns"), o.threads.map(t => t.key), state.memoryNs);
}
export function fillSelect(select: HTMLSelectElement, keys: string[], current: string) {
  const options = Array.from(new Set(["owner", current].concat(keys)));
  clear(select);
  for (const key of options) select.append(el("option", { value: key, text: key }));
  select.value = current;
}
export function renderRules(rules: C.Overview["sendRules"]) {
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
export const SANDBOX_TEXT: Record<string, string> = { running: "运行中", stopped: "已停", unavailable: "不可用" };
export function renderThreads(threads: C.Overview["threads"]) {
  const body = $("threads");
  clear(body);
  if (!threads.length) { body.append(el("tr", {}, [el("td", { colspan: 8, className: "muted", text: "还没有会话" })])); paginateChildren(body,{attachedRows:true}); return; }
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
        el("button", { className: "btn compact", type: "button", text: "事件", onclick: () => { state.eventThread=thread.key;$("ev-thread").value=thread.key;state.before=undefined;state.history=[];consoleView("operations","ops-events");$("events-section").scrollIntoView(); } }),
        el("button", { className: "btn compact", type: "button", text: "归档历史", onclick: () => { void import("./sessions").then(m => { m.initSessions(); m.openHistory(thread.key); }).catch(fail); } }),
        el("button", { className: "btn compact danger", type: "button", text: "归档重置", onclick: e => { const btn = e.currentTarget instanceof HTMLButtonElement ? e.currentTarget : undefined; void import("./sessions").then(m => { m.initSessions(); return m.resetThread(thread.key, btn); }).catch(fail); } }),
        busy ? el("button", { className: "btn compact danger", type: "button", text: "停止", onclick: () => stop(thread.key) }) : null,
        thread.sandbox === "running" ? el("button", { className: "btn compact danger", type: "button", text: "重置沙箱", onclick: () => resetSandbox(thread.key) }) : null,
      ])]),
    ]));
    const open = state.subagents[thread.key];
    if (open) body.append(el("tr", {}, [el("td", { colspan: 8 }, [renderSubagents(thread.key, open.list)])]));
  }
  paginateChildren(body,{attachedRows:true});
}
export const SUBAGENT_STATUS: Record<string, [string, string]> = { running: ["运行中", "warn"], done: ["已完成", "ok"], failed: ["失败", "bad"], cancelled: ["已取消", "neutral"], timeout: ["已超时", "bad"] };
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
      el("td", {}, [el("button", { className: "btn compact", type: "button", text: "查看会话", onclick: () => chooseSubagent(key,sub.id,sub.summary) }), sub.status === "running" ? el("button", { className: "btn compact danger", type: "button", text: "取消", onclick: () => cancelSubagent(key, sub.id) }) : null]),
    ]);
  });
  const tbody = el("tbody", {}, rows);
  const table=el("table", { className: "wide" }, [
    el("thead", {}, [el("tr", {}, ["id", "任务", "状态", "模型", "派出", "结束", "最近活动", "派出者", ""].map(text => el("th", { text })))]),
    tbody,
  ]);
  const box=el("div",{},[table]);paginateChildren(tbody,{key:"subagents:"+key});return box;
}
export async function loadSubagents(key: string) {
  const list = await readApi(C.Subagents, "GET", "/admin/threads/" + encodeURIComponent(key) + "/subagents");
  if (state.subagents[key]) state.subagents[key].list = list;
  if (state.overview) renderThreads(state.overview.threads);
}
export function toggleSubagents(key: string) {
  if (state.subagents[key]) delete state.subagents[key];
  else { state.subagents[key] = { list: null }; loadSubagents(key).catch(fail); }
  if (state.overview) renderThreads(state.overview.threads);
}
export async function cancelSubagent(key: string, id: string) {
  try {
    const result = await readApi(C.StatusResult, "POST", "/admin/subagents/" + encodeURIComponent(id) + "/cancel?thread=" + encodeURIComponent(key));
    notice("子 agent " + id.slice(0, 8) + "：" + (SUBAGENT_STATUS[result.status] || [result.status])[0]);
  } catch (error) { fail(error); }
  refresh();
}
export const EVENT_FORMAT: Record<string, (detail: C.EventDetail) => { parts: unknown[]; result: unknown }> = {
  cloudflare_management: d => ({ parts: [d.tool, d.action], result: d.result }),
  cua_pairing: d => ({ parts: [d.platform], result: d.result }),
  mcp_management: d => ({ parts: [d.server, d.action, d.source], result: "ok" }),
  mcp_call: d => ({ parts: [d.server, d.tool, duration(d.ms), "入 " + bytes(d.inputBytes) + " / 出 " + bytes(d.outputBytes)], result: d.result }),
  mcp_catalog: d => ({ parts: [d.server, typeof d.tools === "number" ? d.tools + " 个工具" : null, typeof d.rejected === "number" ? "拒绝 " + d.rejected : null,
    typeof d.digest === "string" ? "摘要 " + d.digest.slice(0, 8) : null, d.code], result: d.status }),
  web_search: d => ({ parts: [d.provider, typeof d.calls === "number" ? d.calls + " 次调用" : null,
    typeof d.results === "number" ? d.results + " 条结果" : null, duration(d.ms)], result: d.result }),
  generate_image: d => ({ parts: [duration(d.ms)], result: d.result }),
  coding_exec: d => ({ parts: ["命令 " + d.commandLength + " 字", d.code === undefined || d.code === null ? null : "退出码 " + d.code, duration(d.ms)], result: d.result }),
  coding_read: d => ({ parts: [duration(d.ms)], result: d.result }),
  coding_write: d => ({ parts: [duration(d.ms)], result: d.result }),
  coding_edit: d => ({ parts: [duration(d.ms)], result: d.result }),
  memory_extract: d => ({ parts: ["候选 " + d.candidates, "写入 " + d.written, d.reason, d.usage && d.usage.totalTokens ? "用量 " + d.usage.totalTokens + " tok" : null, duration(d.ms)], result: d.status }),
};
export const RESULT_TONE: Record<string, string> = { ok: "ok", skipped: "neutral" };
export function renderOpsSummary() {
  const list = state.schedules;
  const active = list.filter(s => s.status === "active").length;
  const paused = list.filter(s => s.status === "paused").length;
  const failed = list.filter(s => s.failures > 0).length;
  $("ops-stat-schedules").textContent = list.length
    ? active + " 启用 · " + paused + " 暂停" + (failed ? " · " + failed + " 含失败" : "")
    : "暂无任务";
  const nextAt = list
    .filter(s => s.status === "active" && typeof s.next_fire_at === "number")
    .map(s => s.next_fire_at!)
    .sort((a, b) => a - b)[0];
  const rel = nextAt ? formatRelativeTime(nextAt) : "";
  $("ops-stat-next").textContent = nextAt ? (rel ? rel + " (" + bjTime(nextAt).slice(-5) + ")" : bjTime(nextAt)) : "暂无排期";

  const srcs = state.sources?.sources ?? [];
  const srcNormal = srcs.filter(s => !s.paused && !s.degraded).length;
  const srcPaused = srcs.filter(s => s.paused).length;
  const srcDegraded = srcs.filter(s => !s.paused && s.degraded).length;
  $("ops-stat-sources").textContent = srcs.length
    ? srcNormal + " 正常" + (srcPaused ? " · " + srcPaused + " 暂停" : "") + (srcDegraded ? " · " + srcDegraded + " 降级" : "")
    : "-";
  $("ops-stat-held").textContent = srcs.length ? String(srcs.reduce((sum, s) => sum + s.held, 0)) : "-";
}
export function renderEvents(events: Static<typeof C.Events>["events"]) {
  const body = $("events");
  clear(body);
  if (!events.length) { body.append(el("tr", {}, [el("td", { colspan: 4, className: "muted", text: "没有符合条件的事件" })])); return; }
  events.forEach((event, index) => {
    const key = event.id !== undefined ? String(event.id) : index + ":" + event.at + ":" + event.kind;
    const expanded = state.expandedEvents.has(key);
    const detail = Check(C.EventDetail, event.detail) ? event.detail : {};
    const format = EVENT_FORMAT[event.kind];
    const view = format ? format(detail) : { parts: [JSON.stringify(event.detail).slice(0, 160)], result: "" };
    const parts = view.parts.filter(part => part !== null && part !== undefined && part !== "").map(String);
    const result = typeof view.result === "string" ? view.result : "";
    const kindLabel = EVENT_KIND_LABEL[event.kind] || event.kind;
    const toggle = () => {
      if (state.expandedEvents.has(key)) state.expandedEvents.delete(key);
      else state.expandedEvents.add(key);
      renderEvents(events);
    };
    body.append(el("tr", {}, [
      el("td", { className: "mono", text: time(event.at) }),
      el("td", {}, [el("span", { className: "pill neutral", title: event.kind, text: kindLabel })]),
      el("td", { className: "mono cell-text", text: parts.join(" · ") }),
      el("td", {}, [el("div", { className: "row" }, [
        result ? pill(result, RESULT_TONE[result] || "bad") : null,
        el("button", { className: "link-btn small", type: "button", text: expanded ? "收起" : "详情", onclick: toggle }),
      ])]),
    ]));
    if (expanded) {
      body.append(el("tr", { className: "ops-detail-row" }, [
        el("td", { colspan: 4 }, [
          el("div", { className: "ops-detail-box" }, [
            el("div", { className: "ops-detail-head muted small" }, [
              el("span", { text: "事件原始载荷 · " + state.eventThread + " · " + event.kind }),
              el("span", { className: "mono", text: bjTime(event.at) }),
            ]),
            el("pre", { className: "ops-json", text: JSON.stringify(event.detail, null, 2) }),
          ]),
        ]),
      ]));
    }
  });
}
export async function loadEvents() {
  const version = ++state.eventsVersion, epoch = cs.epoch;
  let path = "/admin/events?limit=" + ADMIN_PAGE_SIZE + "&thread=" + encodeURIComponent(state.eventThread);
  if (state.eventKind) path += "&kind=" + encodeURIComponent(state.eventKind);
  if (state.eventResult) path += "&result=" + encodeURIComponent(state.eventResult);
  if (state.before !== undefined) path += "&before=" + state.before;
  state.expandedEvents.clear();
  $("events").replaceChildren(el("tr", {}, [el("td", { colspan: 4, className: "muted", text: "正在载入…" })]));
  const page = await readApi(C.Events, "GET", path);
  if (version !== state.eventsVersion || epoch !== cs.epoch) return;
  state.next = page.next;
  renderEvents(page.events);
  $("ev-prev").disabled = state.history.length === 0;
  $("ev-next").disabled = page.next === undefined;
  $("events-meta").textContent = "第 " + (state.history.length + 1) + " 页 · 每页 " + ADMIN_PAGE_SIZE + " 条";
}
export function resetEvents() { state.before = undefined; state.history = []; return loadEvents().catch(fail); }
export function selectThread(key: string) { state.eventThread = key; $("ev-thread").value = key; resetEvents(); }
export function renderKinds() {
  const box = $("event-kinds");
  clear(box);
  for (const kind of EVENT_KINDS) {
    box.append(el("button", {
      className: "chip" + (kind === state.eventKind ? " on" : ""),
      type: "button",
      title: kind || "全部",
      text: kind ? (EVENT_KIND_LABEL[kind] || kind) : "全部",
      onclick: () => { state.eventKind = kind; renderKinds(); resetEvents(); },
    }));
  }
  const more = el("select", { "aria-label": "更多类型", onchange: () => { state.eventKind = more.value; renderKinds(); resetEvents(); } },
    [el("option", { value: "", text: "更多类型…" })].concat(MORE_KINDS.map(kind => el("option", { value: kind, text: (EVENT_KIND_LABEL[kind] || kind) + " (" + kind + ")" }))));
  more.value = MORE_KINDS.includes(state.eventKind) ? state.eventKind : "";
  box.append(more);
}
export const SCHEDULE_STATUS: Record<string, [string, string]> = { active: ["启用", "ok"], paused: ["已暂停", "warn"], completed: ["已结束", "neutral"] };
export const PAUSE_REASON: Record<string, string> = { manual: "手动暂停", failures: "连续失败自动暂停", error: "规则出错", authorization_revoked: "授权已失效" };
export const RUN_STATUS: Record<string, [string, string]> = { queued: ["排队", "warn"], running: ["执行中", "warn"], sent: ["已发送", "ok"], silent: ["没发消息", "neutral"], failed: ["失败", "bad"], skipped: ["跳过", "neutral"] };
export const RUN_REASON: Record<string, string> = { stale: "错过触发", overlap: "上一轮未完", interrupted: "输入丢失", backend_failed: "投递失败", timeout: "超时", paused: "任务已暂停" };
export async function loadSchedules() {
  renderSchedules(await readApi(C.Schedules, "GET", "/admin/schedules"));
}
const SCHEDULE_FILTERS: ReadonlyArray<readonly [string, string]> = [
  ["all", "全部"],
  ["active", "启用"],
  ["paused", "已暂停"],
  ["failures", "有失败"],
  ["completed", "已结束"],
];
let scheduleFilterAutoFallback = true;
export function renderScheduleFilters() {
  const box = $("schedule-filters");
  clear(box);
  const counts: Record<string, number> = {
    all: state.schedules.length,
    active: state.schedules.filter(s => s.status === "active").length,
    paused: state.schedules.filter(s => s.status === "paused").length,
    failures: state.schedules.filter(s => s.failures > 0).length,
    completed: state.schedules.filter(s => s.status === "completed").length,
  };
  for (const [key, label] of SCHEDULE_FILTERS) {
    const n = counts[key] ?? 0;
    box.append(el("button", {
      type: "button",
      className: "chip" + (state.scheduleFilter === key ? " on" : ""),
      text: state.schedules.length ? `${label} (${n})` : label,
      onclick: () => { scheduleFilterAutoFallback = false; state.scheduleFilter = key; renderScheduleFilters(); renderSchedules(state.schedules); },
    }));
  }
}
export function syncScheduleDialogRule() {
  const mode = input("sched-kind").value as SchedulePresetMode;
  $("sched-time-wrap").hidden = mode !== "daily" && mode !== "weekly" && mode !== "monthly";
  $("sched-weekdays-wrap").hidden = mode !== "weekly";
  $("sched-monthday-wrap").hidden = mode !== "monthly";
  $("sched-interval-wrap").hidden = mode !== "interval";
  $("sched-at-wrap").hidden = mode !== "at";
  $("sched-rrule-wrap").hidden = mode !== "custom";

  const preview = $("sched-preview");
  if (mode === "at") {
    const ms = parseBeijingInputToUtc($("sched-at").value);
    preview.textContent = ms ? "预览：一次性触发 · " + bjTime(ms) + (formatRelativeTime(ms) ? "（" + formatRelativeTime(ms) + "）" : "（须晚于当前时间）") : "请填写北京时间触发时间";
    return;
  }
  const days = [...$("sched-weekdays").querySelectorAll<HTMLInputElement>("input[type=checkbox]")].filter(b => b.checked).map(b => b.value as WeekdayCode);
  const rrule = buildRruleFromPreset({
    mode,
    time: $("sched-time").value,
    days,
    monthDay: Number($("sched-monthday").value),
    intervalMinutes: Number($("sched-interval").value),
    custom: $("sched-rrule").value,
  });
  preview.textContent = rrule ? "预览：" + formatRruleZh(rrule) + "  [" + rrule + "]" : "触发规则无效，请检查时间和参数";
}
function scheduleError(message = "") {
  const box = $("sched-error");
  box.textContent = message;
  box.hidden = !message;
}
export function openScheduleDialog(schedule?: C.Schedule, asClone = false) {
  const isEdit = Boolean(schedule && !asClone);
  state.editingScheduleId = isEdit ? schedule!.id : null;
  scheduleError("");
  $("schedule-dialog-title").textContent = asClone ? "复用新建定时任务" : isEdit ? "编辑定时任务" : "新建定时任务";
  $("sched-submit").textContent = isEdit ? "保存修改" : "创建定时任务";

  const threads = state.overview?.threads ?? [];
  const keys = Array.from(new Set(["owner", ...(schedule ? [schedule.conversation] : []), ...threads.map(t => t.key)]));
  const convSelect = $("sched-conv");
  clear(convSelect);
  for (const k of keys) {
    const label = threads.find(t => t.key === k)?.name;
    convSelect.append(el("option", { value: k, text: label ? label + " (" + k + ")" : k }));
  }
  convSelect.value = schedule?.conversation || "owner";
  convSelect.disabled = isEdit;

  $("sched-name").value = schedule?.name ?? "";
  $("sched-prompt").value = schedule?.prompt ?? "";
  const defaultAt = Date.now() + 3600_000;
  $("sched-time").value = "08:00";
  $("sched-monthday").value = "1";
  $("sched-interval").value = "30";
  $("sched-at").value = formatUtcToBeijingInput(defaultAt);
  $("sched-rrule").value = "";
  const weekdayBoxes = [...$("sched-weekdays").querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  for (const box of weekdayBoxes) box.checked = ["MO", "TU", "WE", "TH", "FR"].includes(box.value);

  if (!schedule) {
    $("sched-kind").value = "daily";
  } else if (schedule.rule.kind === "at") {
    $("sched-kind").value = "at";
    $("sched-at").value = formatUtcToBeijingInput(asClone && schedule.rule.at <= Date.now() ? defaultAt : schedule.rule.at);
  } else {
    const preset = parseRruleToPreset(schedule.rule.rrule);
    $("sched-kind").value = preset.mode || "custom";
    if (preset.time) $("sched-time").value = preset.time;
    if (preset.days) for (const box of weekdayBoxes) box.checked = preset.days.includes(box.value as WeekdayCode);
    if (preset.monthDay !== undefined) $("sched-monthday").value = String(preset.monthDay);
    if (preset.intervalMinutes !== undefined) $("sched-interval").value = String(preset.intervalMinutes);
    if (preset.custom) $("sched-rrule").value = preset.custom;
  }
  syncScheduleDialogRule();
  $("schedule-dialog").showModal();
  $("sched-name").focus();
}
export async function submitScheduleForm(event: Event) {
  event.preventDefault();
  scheduleError("");
  const name = $("sched-name").value.trim();
  const promptText = $("sched-prompt").value.trim();
  const conversation = $("sched-conv").value || "owner";
  if (!name || !promptText) { scheduleError("任务名称和指令不能为空"); return; }
  const mode = input("sched-kind").value as SchedulePresetMode;
  let rule: { kind: "at"; at: number } | { kind: "rrule"; rrule: string; dtstart: number };
  if (mode === "at") {
    const at = parseBeijingInputToUtc($("sched-at").value);
    if (at === null) { scheduleError("请填写有效的北京时间触发时刻"); return; }
    rule = { kind: "at", at };
  } else {
    const days = [...$("sched-weekdays").querySelectorAll<HTMLInputElement>("input[type=checkbox]")].filter(b => b.checked).map(b => b.value as WeekdayCode);
    const rrule = buildRruleFromPreset({
      mode,
      time: $("sched-time").value,
      days,
      monthDay: Number($("sched-monthday").value),
      intervalMinutes: Number($("sched-interval").value),
      custom: $("sched-rrule").value,
    });
    if (!rrule) { scheduleError("触发规则不合法（间隔最少 5 分钟）"); return; }
    rule = { kind: "rrule", rrule, dtstart: Date.now() };
  }
  const submitBtn = $("sched-submit");
  submitBtn.disabled = true;
  try {
    const editingId = state.editingScheduleId;
    if (editingId) {
      const existing = state.schedules.find(s => s.id === editingId);
      const ruleUnchanged = Boolean(existing && (
        (existing.rule.kind === "rrule" && rule.kind === "rrule" && existing.rule.rrule === rule.rrule) ||
        (existing.rule.kind === "at" && rule.kind === "at" && existing.rule.at === rule.at)
      ));
      await api("PUT", "/admin/schedules/" + encodeURIComponent(editingId), {
        name,
        prompt: promptText,
        ...(ruleUnchanged ? {} : { rule }),
      });
      notice("已保存定时任务「" + name + "」");
    } else {
      await api("POST", "/admin/schedules", { name, prompt: promptText, conversation, rule });
      notice("已创建定时任务「" + name + "」");
    }
    $("schedule-dialog").close();
    await loadSchedules();
    void loadOverview().catch(() => {});
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) scheduleError(describe(error));
  } finally {
    submitBtn.disabled = false;
  }
}
export function renderSchedules(list: C.Schedule[]) {
  state.schedules = list;
  if (scheduleFilterAutoFallback && state.scheduleFilter === "active" && list.length > 0 && !list.some(s => s.status === "active")) {
    state.scheduleFilter = "all";
  }
  renderScheduleFilters();
  renderOpsSummary();
  const body = $("schedules");
  clear(body);
  const query = state.scheduleQuery.trim().toLowerCase();
  const filtered = list.filter(s => {
    if (state.scheduleFilter === "failures" && s.failures === 0) return false;
    if (state.scheduleFilter === "active" || state.scheduleFilter === "paused" || state.scheduleFilter === "completed") {
      if (s.status !== state.scheduleFilter) return false;
    }
    if (!query) return true;
    return s.name.toLowerCase().includes(query) || s.conversation.toLowerCase().includes(query) || (s.prompt ?? "").toLowerCase().includes(query);
  });
  if (!filtered.length) {
    body.append(el("tr", {}, [el("td", { colspan: 6, className: "muted", text: list.length ? "没有匹配的定时任务" : "还没有定时任务，可点击右上角「+ 新建定时任务」或直接在聊天中交代创建" })]));
    paginateChildren(body, { attachedRows: true });
    return;
  }
  for (const s of filtered) {
    const status = SCHEDULE_STATUS[s.status] || [s.status, "neutral"];
    const last = s.runs[s.runs.length - 1], run = last && (RUN_STATUS[last.status] || [last.status, "neutral"]);
    const armed = state.armedSchedule === s.id;
    const expanded = state.expandedSchedules.has(s.id);
    const toggleExpand = () => {
      if (state.expandedSchedules.has(s.id)) state.expandedSchedules.delete(s.id);
      else state.expandedSchedules.add(s.id);
      renderSchedules(state.schedules);
    };
    const act = (action: string, text: string) => el("button", { className: "btn compact", type: "button", text,
      onclick: event => { if (event.currentTarget instanceof HTMLButtonElement) event.currentTarget.disabled = true; scheduleAction(s.id, action); } });
    const ruleText = s.rule.kind === "rrule" ? formatRruleZh(s.rule.rrule) : "一次性 · " + bjTime(s.rule.at);
    const relNext = s.next_fire_at ? formatRelativeTime(s.next_fire_at) : "";
    body.append(el("tr", {}, [
      el("td", {}, [
        el("button", { className: "cell-title-btn", type: "button", text: s.name, onclick: toggleExpand }),
        el("div", { className: "muted small mono", text: s.conversation }),
      ]),
      el("td", { className: "cell-rule", title: s.rule.kind === "rrule" ? s.rule.rrule : "at=" + s.rule.at, text: ruleText }),
      el("td", {}, [
        el("div", { className: "row" }, [
          pill(status[0], status[1]),
          s.failures > 0 ? pill("失败 " + s.failures + "/3", "bad") : null,
        ]),
        s.pause_reason ? el("div", { className: "muted small", text: PAUSE_REASON[s.pause_reason] || s.pause_reason }) : null,
      ]),
      el("td", {}, s.next_fire_at ? [
        relNext ? el("div", { text: relNext }) : null,
        el("div", { className: "muted small mono", text: bjTime(s.next_fire_at) }),
      ] : ["-"]),
      el("td", {}, last && run ? [
        pill(run[0], run[1]),
        el("div", { className: "muted small mono", text: bjTime(last.ended_at || last.started_at || last.fire_at) + (last.reason ? " · " + (RUN_REASON[last.reason] || last.reason) : "") }),
        s.runs.length > 1 ? el("div", { className: "muted small", text: "共 " + s.runs.length + " 条记录" }) : null,
      ] : ["-"]),
      el("td", {}, [el("div", { className: "row" }, [
        el("button", { className: "btn compact", type: "button", text: expanded ? "收起" : "详情", onclick: toggleExpand }),
        s.status === "completed"
          ? el("button", { className: "btn compact", type: "button", text: "复用新建", onclick: () => openScheduleDialog(s, true) })
          : el("button", { className: "btn compact", type: "button", text: "编辑", onclick: () => openScheduleDialog(s) }),
        s.status === "active" ? act("pause", "暂停") : s.status === "paused" ? act("resume", "恢复") : null,
        act("run-now", "立即运行"),
        el("button", { className: "btn compact danger", type: "button", text: armed ? "确认删除" : "删除", onclick: () => armed ? scheduleAction(s.id, "delete") : armSchedule(s.id) }),
      ])]),
    ]));
    if (expanded) {
      const runs = [...s.runs].reverse();
      body.append(el("tr", { className: "ops-detail-row" }, [
        el("td", { colspan: 6 }, [
          el("div", { className: "ops-detail-box" }, [
            el("div", { className: "ops-detail-head" }, [
              el("span", { className: "muted small mono", text: (s.rule.kind === "rrule" ? "RRULE: " + s.rule.rrule : "一次性: " + bjTime(s.rule.at)) + (s.created_by ? " · 创建者 " + s.created_by : "") }),
              el("button", {
                className: "link-btn small",
                type: "button",
                text: "前往会话 →",
                onclick: () => document.dispatchEvent(new CustomEvent("joule-open-thread", { detail: s.conversation })),
              }),
            ]),
            el("pre", { className: "ops-prompt", text: s.prompt || "（无指令内容）" }),
            runs.length ? el("div", { className: "ops-runs-list" }, runs.map(r => {
              const tone = RUN_STATUS[r.status] || [r.status, "neutral"];
              const elapsed = r.started_at && r.ended_at ? duration(r.ended_at - r.started_at) : null;
              const extras = [
                elapsed ? "耗时 " + elapsed : null,
                r.reason ? (RUN_REASON[r.reason] || r.reason) : null,
                r.skipped_count ? "跳过 " + r.skipped_count + " 次" : null,
                r.note || null,
              ].filter(Boolean);
              return el("div", { className: "ops-run-item" }, [
                el("span", { className: "mono", text: bjTime(r.fire_at) }),
                pill(tone[0], tone[1]),
                extras.length ? el("span", { className: "muted", text: extras.join(" · ") }) : null,
              ]);
            })) : el("div", { className: "muted small", text: "暂无运行记录" }),
          ]),
        ]),
      ]));
    }
  }
  paginateChildren(body, { attachedRows: true });
}
export function armSchedule(id: string) {
  state.armedSchedule = id;
  renderSchedules(state.schedules);
  setTimeout(() => { if (state.armedSchedule === id) { state.armedSchedule = null; renderSchedules(state.schedules); } }, 5000);
}
export async function scheduleAction(id: string, action: string) {
  state.armedSchedule = null;
  try {
    const result = await readApi(C.ScheduleResult, "POST", "/admin/schedules/" + encodeURIComponent(id) + "/" + action);
    notice(action === "delete" ? "已删除定时任务" : action === "run-now" ? "已触发一次：" + (RUN_STATUS[result.status || ""] || [result.status])[0]
      : action === "pause" ? "已暂停「" + result.name + "」" : "已恢复「" + result.name + "」，下次 " + bjTime(result.next_fire_at));
  } catch (error) { fail(error); }
  loadSchedules().catch(fail);
  loadOverview().catch(() => {});
}
export const SOURCE_PAUSE = SOURCE_PAUSE_LABEL;
export const SOURCE_RUN: Record<string, [string, string]> = { queued: ["处理中", "warn"], sent: ["已发送", "ok"], silent: ["未打扰", "neutral"], failed: ["失败", "bad"] };
export async function loadSources() {
  const [view, githubMod, outlookMod] = await Promise.all([
    readApi(C.Sources, "GET", "/admin/event-sources"),
    import("./github"),
    import("./outlook"),
  ]);
  cachedRenderGitHub = githubMod.renderGitHub;
  cachedOutlookPanel = outlookMod.outlookPanel;
  renderSources(view);
}
export function renderSources(view: C.Sources) {
  state.sources = view;
  renderOpsSummary();
  const box = $("sources");
  clear(box);
  if (!view.sources.length) { box.append(el("div", { className: "muted", text: "没有事件来源" })); paginateChildren(box); return; }
  for (const source of view.sources) {
    if (source.id === "github") {
      if (cachedRenderGitHub) {
        box.append(cachedRenderGitHub(source, view.github));
      } else {
        box.append(el("div", { className: "card muted small", text: "正在加载 GitHub 模块..." }));
        void import("./github").then(m => {
          cachedRenderGitHub = m.renderGitHub;
          if (state.sources === view) renderSources(view);
        }).catch(fail);
      }
    } else {
      box.append(renderSource(source, view));
    }
  }
  paginateChildren(box);
}
export function renderSource(source: C.Sources["sources"][number], view: C.Sources) {
  const status = source.paused ? ["已暂停", "warn"] : source.degraded ? ["降级", "bad"] : ["正常", "ok"];
  const budgetPct = source.budget.perHour > 0 ? Math.min(100, Math.round(source.budget.used / source.budget.perHour * 100)) : 0;
  const problems = [source.paused ? SOURCE_PAUSE[source.pauseReason || ""] || source.pauseReason : null, source.failures ? "连续拉取失败 " + source.failures + " 次" : null,
    source.lastErrorCode ? "最近错误 " + source.lastErrorCode : null].filter(Boolean);
  // 刷新只重画状态；正在编辑的设置表单原样搬回，不覆盖没保存的输入。
  const editing = state.editingSource === source.id && state.sourceForms[source.id];
  const form = editing || (state.sourceForms[source.id] = sourceForm(source));
  const runs = view.runs.filter(run => run.source === source.id);
  const title = source.id === "outlook" ? "Outlook" : source.id === "gmail" ? "Gmail" : source.id === "mailbox" ? "Joule 邮箱" : source.id;
  const card = el("div", { className: "source" }, [
    el("div", { className: "source-head" }, [
      el("strong", { text: title }),
      pill(status[0], status[1]),
      pill(source.configured ? "凭据已配置" : "未配置凭据", source.configured ? "ok" : "neutral"),
      el("div", { className: "grow" }),
      el("button", { className: "btn compact", type: "button", text: source.paused ? "恢复" : "暂停", onclick: () => setSourcePaused(source.id, !source.paused) }),
    ]),
    el("div", { className: "source-kpis" }, [
      el("div", { className: "source-kpi" }, [
        el("span", { className: "muted small", text: "本小时预算" }),
        el("strong", { text: source.budget.used + " / " + source.budget.perHour }),
        el("div", { className: "source-meter" }, [el("span", { style: "width:" + budgetPct + "%" })]),
      ]),
      el("div", { className: "source-kpi" }, [
        el("span", { className: "muted small", text: "当前积压" }),
        el("strong", { text: source.held }),
      ]),
      el("div", { className: "source-kpi" }, [
        el("span", { className: "muted small", text: "上次轮询 / 游标" }),
        el("strong", { text: bjTime(source.lastPollAt) + " · " + (source.cursor ? "游标已建立" : "无游标") }),
      ]),
      ...(source.id === "gmail" ? [el("div", { className: "source-kpi" }, [
        el("span", { className: "muted small", text: "Pub/Sub Watch" }),
        el("strong", { text: !view.watch.topic ? "未配置推送" : view.watch.expiration ? "到期 " + bjTime(view.watch.expiration) : "未建立" }),
      ])] : []),
    ]),
    source.id === "outlook"
      ? (cachedOutlookPanel
          ? cachedOutlookPanel(view.outlook)
          : (() => {
              const holder = el("div", { className: "muted small", text: "正在加载 Outlook 模块..." });
              void import("./outlook").then(m => {
                cachedOutlookPanel = m.outlookPanel;
                if (holder.isConnected && state.sources) holder.replaceWith(cachedOutlookPanel(state.sources.outlook));
              }).catch(fail);
              return holder;
            })())
      : null,
    problems.length ? el("div", { className: "source-alert", text: problems.join(" · ") }) : null,
    form,
    runs.length ? el("div", { className: "scroll" }, [el("table", {}, [
      el("thead", {}, [el("tr", {}, ["投递时间", "事件数", "状态", "结束"].map(text => el("th", { text })))]),
      el("tbody", {}, runs.map(run => {
        const tone = SOURCE_RUN[run.status] || [run.status, "neutral"];
        return el("tr", {}, [el("td", { className: "mono", text: bjTime(run.deliveredAt) }), el("td", { className: "mono", text: run.events }),
          el("td", {}, [pill(tone[0], tone[1])]), el("td", { className: "mono", text: bjTime(run.endedAt) })]);
      })),
    ])]) : el("div", { className: "muted small", text: "还没有投递记录" }),
  ]);
  const body = card.querySelector("tbody"); if (body) paginateChildren(body, { key: "source-runs:" + source.id }); return card;
}
export function sourceForm(source: C.Sources["sources"][number]) {
  const s = source.settings, quiet = s.quietHours || { start: "", end: "" };
  const input = (type: string, value: string | number) => el("input", { type, value, inputmode: type === "number" ? "numeric" : undefined });
  const fields = {
    intervalS: input("number", s.intervalS), mergeWindowS: input("number", s.mergeWindowS), budgetPerHour: input("number", s.budgetPerHour),
    requireLabels: input("text", s.filters.requireLabels.join(", ")), excludeLabels: input("text", s.filters.excludeLabels.join(", ")),
    excludeSenders: input("text", s.filters.excludeSenders.join(", ")), quietStart: input("time", quiet.start), quietEnd: input("time", quiet.end),
  };
  const field = (text: string, node: HTMLInputElement) => el("label", { className: "field" }, [el("span", { text }), node]);
  const details = el("details", { ontoggle: () => {
    if (details.open) state.editingSource = source.id;
    else if (state.editingSource === source.id) state.editingSource = null;
  } }, [
    el("summary", { text: "过滤与拉取设置" }),
    el("div", { className: "stack flat-stack", style: "padding:10px 0 0" }, [
      el("div", { className: "source-form-grid" }, [field("轮询间隔（秒）", fields.intervalS), field("合并窗口（秒）", fields.mergeWindowS), field("每小时预算（次）", fields.budgetPerHour)]),
      el("div", { className: "source-form-grid" }, [field("必须带的标签（逗号分隔）", fields.requireLabels), field("排除的标签（逗号分隔）", fields.excludeLabels), field("排除发件人（包含即排除）", fields.excludeSenders)]),
      el("div", { className: "source-form-grid" }, [field("安静时段开始（北京时间）", fields.quietStart), field("安静时段结束（都空=关闭）", fields.quietEnd)]),
      el("div", { className: "row" }, [el("button", { className: "btn primary", type: "button", text: "保存设置", onclick: () => saveSource(source.id, fields) })]),
    ]),
  ]);
  return details;
}
export const commaList = (value: string) => Array.from(new Set(value.split(/[,，]/).map(item => item.trim()).filter(Boolean)));
export async function saveSource(id: string, fields: SourceFields) {
  const settings: Static<typeof C.SourceSettings> = { intervalS: Number(fields.intervalS.value), mergeWindowS: Number(fields.mergeWindowS.value), budgetPerHour: Number(fields.budgetPerHour.value),
    filters: { requireLabels: commaList(fields.requireLabels.value), excludeLabels: commaList(fields.excludeLabels.value), excludeSenders: commaList(fields.excludeSenders.value) } };
  const start = fields.quietStart.value.trim(), end = fields.quietEnd.value.trim();
  if (start || end) settings.quietHours = { start, end };
  try {
    await api("PUT", "/admin/event-sources/" + encodeURIComponent(id) + "/settings", settings);
    state.editingSource = null;
    notice("已保存 " + id + " 的设置");
  } catch (error) { fail(error); return; }
  loadSources().catch(fail);
}
export async function setSourcePaused(id: string, paused: boolean) {
  try {
    await api("POST", "/admin/event-sources/" + encodeURIComponent(id) + "/" + (paused ? "pause" : "resume"));
    notice(id + (paused ? " 已暂停" : " 已恢复"));
  } catch (error) { fail(error); }
  refresh();
}
export function renderMcp(servers: C.Overview["mcp"]) {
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
export function renderSecrets(configured: C.Overview["configured"]) {
  const box = $("s-secrets");
  clear(box);
  box.append(el("div", { text: "owner 只来自 secret QQ_OWNER，面板不能修改。secrets（只显示是否已配置）：" }));
  const row = el("div", { className: "row", style: "margin-top:6px;gap:6px" });
  for (const [name, set] of Object.entries(configured)) row.append(pill(name + (set ? " 已配置" : " 未配置"), set ? "ok" : "neutral"));
  box.append(row);
}
export async function loadSettings() {
  const snapshot = await readApi(C.Settings, "GET", "/admin/settings");
  renderSettings(snapshot);
}
export const listText = (values: string[]) => values.join(", ");
export const parseList = (value: string) => value.split(/[\s,，]+/).filter(Boolean);
export function renderSettings(snapshot: C.Settings) {
  state.settings = snapshot;
  const value = snapshot.value;
  $("s-trigger").value = value.groupTrigger;
  $("s-reply-guard").value = value.replyGuard === false ? "off" : "on";
  $("s-groups").value = listText(value.allowGroups);
  $("s-users").value = listText(value.allowUsers);
  $("s-extract").value = listText(value.extractNamespaces);
  $("s-meta").textContent = snapshot.overrides ? "上次保存 " + time(snapshot.updatedAt) : "当前沿用 secrets/vars 默认值";
  const d = snapshot.defaults;
  $("s-defaults").textContent = "默认值：群 " + (listText(d.allowGroups) || "无") + "；私聊 " + (listText(d.allowUsers) || "无") + "；抽取 " + (listText(d.extractNamespaces) || "关闭")
    + "；防漏发 " + (d.replyGuard === false ? "关闭" : "开启") + "；模型 " + d.model.provider + "/" + d.model.id;
}
export async function saveSettings() {
  if (!state.settings) return;
  // 模型由模型卡片切换，这里原样带回当前值；两张卡片共用一个 revision。
  const value = {
    groupTrigger: $("s-trigger").value, allowGroups: parseList($("s-groups").value),
    allowUsers: parseList($("s-users").value), extractNamespaces: parseList($("s-extract").value),
    replyGuard: $("s-reply-guard").value !== "off",
    model: state.settings.value.model,
    ...(state.settings.value.subagentModel ? { subagentModel: state.settings.value.subagentModel } : {}),
    ...(state.settings.value.backgroundModel ? { backgroundModel: state.settings.value.backgroundModel } : {}),
  };
  try {
    const saved = await readApi(C.Settings, "PUT", "/admin/settings", { value, expectedRevision: state.settings.revision });
    renderSettings(saved);
    notice(saved.applied ? "设置已保存并推送到 Bridge" : "设置已保存，Bridge 暂未确认，最迟在它重启后生效");
    loadModel().catch(fail);
    refresh();
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && Check(C.Settings, error.body?.current)) renderSettings(error.body.current);
    if (error instanceof ApiError && error.status === 400) { show("设置格式不正确：群号与 QQ 号须为 5～16 位数字，命名空间只能是 owner、group:群号 或 private:QQ号", "error"); return; }
    fail(error);
  }
}
export async function loadModel() {
  renderModel(await readApi(C.ModelView, "GET", "/admin/model"));
}
export function renderModel(view: C.ModelView) {
  state.model = view;
  const current = view.current, key = current.provider + "/" + current.id;
  const sub = view.subagent, subKey = sub ? sub.provider + "/" + sub.id : "";
  const bg = view.background, bgKey = bg ? bg.provider + "/" + bg.id : "";
  $("m-current").textContent = key + (current.reasoningEffort ? " · 推理 " + current.reasoningEffort : "")
    + (sub ? `（子任务默认：${subKey}${sub.reasoningEffort ? " · " + sub.reasoningEffort : ""}）` : "（子任务跟随主模型）")
    + (bg ? `（后台模型：${bgKey}${bg.reasoningEffort ? " · " + bg.reasoningEffort : ""}）` : "");
  const select = $("m-model"), subSelect = $("m-sub-model"), bgSelect = $("m-bg-model");
  clear(select); clear(subSelect); clear(bgSelect);
  subSelect.append(el("option", { value: "", text: "跟随主模型" }));
  bgSelect.append(el("option", { value: "", text: "跟随子任务 / 主模型" }));
  for (const provider of view.providers) {
    const label = provider.name + (provider.available ? "" : "（" + (MODEL_REASONS[provider.reason || ""] || provider.reason) + "）");
    const group = el("optgroup", { label }), subGroup = el("optgroup", { label }), bgGroup = el("optgroup", { label });
    for (const model of provider.models) {
      const value = provider.id + "/" + model.id, text = model.name + " · " + model.id;
      group.append(el("option", { value, text, disabled: !provider.available && value !== key }));
      subGroup.append(el("option", { value, text, disabled: !provider.available && value !== subKey }));
      bgGroup.append(el("option", { value, text, disabled: !provider.available && value !== bgKey }));
    }
    select.append(group);
    subSelect.append(subGroup);
    bgSelect.append(bgGroup);
  }
  if (!Array.from(select.options).some(option => option.value === key)) select.append(el("option", { value: key, text: key + "（当前不可用）" }));
  select.value = key;
  $("m-effort").value = current.reasoningEffort || "";
  if (subKey && !Array.from(subSelect.options).some(option => option.value === subKey)) subSelect.append(el("option", { value: subKey, text: subKey + "（当前不可用）" }));
  subSelect.value = subKey;
  $("m-sub-effort").value = sub?.reasoningEffort || "";
  $("m-sub-effort").disabled = !subKey;
  $("m-sub-reset").hidden = !sub;
  if (bgKey && !Array.from(bgSelect.options).some(option => option.value === bgKey)) bgSelect.append(el("option", { value: bgKey, text: bgKey + "（当前不可用）" }));
  bgSelect.value = bgKey;
  $("m-bg-effort").value = bg?.reasoningEffort || "";
  $("m-bg-effort").disabled = !bgKey;
  $("m-bg-reset").hidden = !bg;
  const codex = view.codex, status = $("codex-status");
  status.textContent = CODEX_STATUS[codex.status] || "状态未知";
  status.className = "pill " + (codex.loggedIn ? "ok" : codex.status === "refresh_failed" || codex.needsReauth ? "bad" : "neutral");
  $("codex-account").textContent = [codex.email,
    codex.imageGeneration ? "Codex 订阅生图已接入" : "", codex.expiresAt ? "凭据到期 " + time(codex.expiresAt) : "",
    codex.status === "refresh_due" ? "下次请求将尝试刷新；也可点击刷新模型列表验证" : "",
    codex.refreshFailure ? time(codex.refreshFailure.at) + " · " + refreshDiagnostic(codex.refreshFailure) : "",
    codex.catalogFailure ? "模型目录：" + refreshDiagnostic(codex.catalogFailure) : "",
    ...codex.accounts.filter(account => account.status === "catalog_pending").map(account => account.label + "：授权已保存，选择该账号并点击「使用所选账号」重试目录（无需重新登录）。" + refreshDiagnostic(account.catalogFailure)),
    !codex.hasCredential && !codex.accounts.some(account => account.status === "catalog_pending") ? "请选择账号授权后使用 GPT" : ""].filter(Boolean).join(" · ");
  const accounts = $("codex-accounts"); clear(accounts);
  accounts.append(el("option", { value: "", text: "添加 ChatGPT 账号" }));
  for (const account of codex.accounts) accounts.append(el("option", { value: account.id,
    text: account.label + (account.id === codex.activeId ? "（当前）" : "") + " · " + (CODEX_STATUS[account.status] || "状态未知") }));
  accounts.value = codex.activeId || "";
  $("codex-logout").hidden = !codex.hasCredential;
}
function parseSelection(value: string, effort: string): Static<typeof C.ModelSelection> {
  const slash = value.indexOf("/");
  const selection: Static<typeof C.ModelSelection> = { provider: value.slice(0, slash), id: value.slice(slash + 1) };
  if (effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh") selection.reasoningEffort = effort;
  return selection;
}
export async function saveModel() {
  if (!state.model) return;
  const model = parseSelection($("m-model").value, $("m-effort").value);
  const subValue = $("m-sub-model").value;
  const subagentModel = subValue ? parseSelection(subValue, $("m-sub-effort").value) : null;
  const bgValue = $("m-bg-model").value;
  const backgroundPatch = bgValue
    ? { backgroundModel: parseSelection(bgValue, $("m-bg-effort").value) }
    : state.model.background ? { backgroundModel: null } : {};
  try {
    renderModel(await readApi(C.ModelView, "PUT", "/admin/model", { model, subagentModel, ...backgroundPatch, expectedRevision: state.model.revision }));
    notice("模型已保存，各会话下一回合生效");
    loadSettings().catch(fail);
    refresh();
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) loadModel().catch(fail);
    fail(error);
  }
}
export async function resetSubagentModel() {
  if (!state.model) return;
  try {
    renderModel(await readApi(C.ModelView, "PUT", "/admin/model", { model: state.model.current, subagentModel: null, expectedRevision: state.model.revision }));
    notice("子任务已恢复跟随主模型");
    loadSettings().catch(fail);
    refresh();
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) loadModel().catch(fail);
    fail(error);
  }
}
export async function resetBackgroundModel() {
  if (!state.model) return;
  try {
    renderModel(await readApi(C.ModelView, "PUT", "/admin/model", { model: state.model.current, backgroundModel: null, expectedRevision: state.model.revision }));
    notice("后台模型已恢复跟随默认模型");
    loadSettings().catch(fail);
    refresh();
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) loadModel().catch(fail);
    fail(error);
  }
}
export async function codexStart() {
  try {
    const accountId = $("codex-accounts").value;
    const result = await readApi(C.TicketResult, "POST", "/admin/model/oauth/codex/start", accountId ? { accountId } : {});
    $("codex-ticket").value = result.ticket;
    $("codex-command").value = "node ./chatgpt-login.mjs " + location.origin;
    $("codex-pending").hidden = false;
    notice("配对码已生成，请运行本机授权助手");
  } catch (error) { fail(error); }
}
export async function codexRefresh() {
  try {
    await loadModel();
    if (state.model?.codex.loggedIn) { $("codex-pending").hidden = true; $("codex-ticket").value = ""; }
    notice(CODEX_STATUS[state.model?.codex.status || ""] || "状态未知");
  } catch (error) { fail(error); }
}
export async function codexSelect() {
  const accountId = $("codex-accounts").value;
  if (!accountId) return notice("请先为新账号完成授权");
  try { renderModel(await readApi(C.ModelView, "POST", "/admin/model/oauth/codex/select", { accountId })); notice("账号已切换，下一回合生效"); } catch (error) { fail(error); }
}
export async function codexCatalog() {
  try { renderModel(await readApi(C.ModelView, "POST", "/admin/model/oauth/codex/catalog")); notice("模型列表已刷新"); } catch (error) { fail(error); } finally { await loadModel().catch(fail); }
}
export async function codexLogout() {
  if (!window.confirm("确认登出当前 ChatGPT / Codex 账号？登出后依赖 Codex 的模型会立即不可用。")) return;
  try {
    const result = await readApi(C.RevokedResult, "POST", "/admin/model/oauth/codex/logout");
    notice(result.revoked ? "ChatGPT 已登出" : "已在本应用登出，但未确认远端撤销，请到 ChatGPT 设置中断开授权");
  } catch (error) { fail(error); }
  loadModel().catch(fail);
  refresh();
}
export async function loadSkills() {
  renderSkills((await readApi(C.Skills, "GET", "/admin/skills")).skills);
}
export function renderSkills(skills: C.Skills) {
  state.skills = skills;
  const body = $("skills");
  clear(body);
  if (!skills.length) { body.append(el("tr", {}, [el("td", { colspan: 5, className: "muted", text: "还没有技能" })])); paginateChildren(body); return; }
  for (const skill of skills) {
    const armed = state.armedSkill === skill.name;
    body.append(el("tr", {}, [
      el("td", { className: "mono nowrap", text: skill.name }),
      el("td", { className: "cell-text", text: skill.description }),
      el("td", { className: "mono nowrap", text: skill.files.length ? skill.files.length + " 个" : "-" }),
      el("td", { className: "nowrap" }, [skill.enabled ? pill("启用", "ok") : pill("停用", "neutral")]),
      el("td", {}, [el("div", { className: "row-actions" }, [
        el("button", { className: "btn compact", type: "button", text: skill.enabled ? "停用" : "启用", onclick: () => toggleSkill(skill.name, !skill.enabled) }),
        el("button", { className: "btn compact", type: "button", text: "编辑", onclick: () => editSkill(skill.name) }),
        el("button", { className: "btn compact danger", type: "button", text: armed ? "确认删除" : "删除", onclick: () => armed ? deleteSkill(skill.name) : armSkill(skill.name) }),
      ])]),
    ]));
  }
  paginateChildren(body);
}
export function skillName(markdown: string) {
  const front = /^---\r?\n([\s\S]*?)^---/m.exec(markdown);
  const name = front && front.index === 0 ? /^name:\s*["']?([^"'\r\n]*?)["']?\s*$/m.exec(front[1]) : null;
  return name ? name[1] : "";
}
export async function saveSkill() {
  const markdown = $("skill-md").value, name = skillName(markdown);
  if (!name) { show("SKILL.md 开头的 frontmatter 里需要 name", "error"); return; }
  try {
    await api("PUT", "/admin/skills/" + encodeURIComponent(name), { markdown });
    $("skill-meta").textContent = "正在编辑 " + name;
    notice("技能 " + name + " 已保存，各会话最迟 60 秒后看到");
  } catch (error) { fail(error); }
  loadSkills().catch(fail);
}
export async function editSkill(name: string) {
  try {
    const skill = await readApi(C.Skill, "GET", "/admin/skills/" + encodeURIComponent(name));
    $("skill-md").value = skill.body;
    $("skill-meta").textContent = "正在编辑 " + name + (Object.keys(skill.files).length ? " · 附件保留不变" : "");
    $("skill-editor").open = true;
    $("skill-md").focus();
  } catch (error) { fail(error); }
}
export async function toggleSkill(name: string, enabled: boolean) {
  try {
    await api("POST", "/admin/skills/" + encodeURIComponent(name) + "/" + (enabled ? "enable" : "disable"));
    notice("技能 " + name + (enabled ? " 已启用" : " 已停用"));
  } catch (error) { fail(error); }
  loadSkills().catch(fail);
}
export function armSkill(name: string) {
  state.armedSkill = name;
  renderSkills(state.skills);
  setTimeout(() => { if (state.armedSkill === name) { state.armedSkill = null; renderSkills(state.skills); } }, 5000);
}
export async function deleteSkill(name: string) {
  state.armedSkill = null;
  try {
    await api("DELETE", "/admin/skills/" + encodeURIComponent(name));
    notice("已删除技能 " + name);
  } catch (error) { fail(error); }
  loadSkills().catch(fail);
}
export async function release(scope: string) {
  try { await api("POST", "/admin/send-rules/release", { scope }); notice("已解除 " + scope + " 的熔断"); } catch (error) { fail(error); }
  refresh();
}
export async function stop(key: string) {
  try {
    const result = await readApi(C.StopResult, "POST", "/admin/threads/" + encodeURIComponent(key) + "/stop");
    notice(result.stopped ? "已停止 " + key + " 的当前回合" : key + " 没有进行中的回合");
  } catch (error) { fail(error); }
  refresh();
}
export async function resetSandbox(key: string) {
  if (!confirm("重置会销毁 " + key + " 的沙箱容器，/work 里的文件都会丢失。继续？")) return;
  try {
    const result = await readApi(C.ResetResult, "POST", "/admin/threads/" + encodeURIComponent(key) + "/sandbox/reset");
    notice(result.reset ? "已重置 " + key + " 的沙箱" : key + " 的沙箱没有在运行");
  } catch (error) { fail(error); }
  refresh();
}
export async function mcpLink(server: string) {
  try {
    const result = await readApi(C.UrlResult, "POST", "/admin/mcp/" + encodeURIComponent(server) + "/login-link");
    $("mcp-link-url").value = result.url;
    $("mcp-link").hidden = false;
    notice("已生成 " + server + " 的一次性登录链接，旧链接已失效");
  } catch (error) { fail(error); }
}
export async function mcpLogout(server: string) {
  try { await api("POST", "/admin/mcp/" + encodeURIComponent(server) + "/logout"); notice(server + " 已登出"); } catch (error) { fail(error); }
  refresh();
}
export async function mcpRefresh(server: string) {
  try {
    const result = await readApi(C.RefreshResult, "POST", "/admin/mcp/" + encodeURIComponent(server) + "/refresh");
    notice(result.results.map(r => r.server + "：" + r.status + "，" + r.tools + " 个工具").join("；") || "没有可刷新的服务");
  } catch (error) { fail(error); }
  refresh();
}

export function initApp(): Promise<void> {
  $("login-form").addEventListener("submit", async event => {
    event.preventDefault();
    const value = $("login-token").value.trim();
    $("login-token").value = "";
    if (!value) return;
    const submitBtn = $("login-form").querySelector<HTMLButtonElement>("button[type='submit']");
    if (submitBtn) submitBtn.disabled = true;
    try {
      if (await loginSession(value)) start();
      else showLogin("口令无效或已失效，请重新输入");
    } catch (error) {
      showLogin(describe(error));
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
  $("logout").addEventListener("click", () => { void logoutSession(); showLogin("已登出"); });
  $("health-alerts").addEventListener("click", () => consoleView("access", "access-logs-tab"));
  $("diag-health-refresh").addEventListener("click", () => { loadHealth().catch(fail); });
  $("ev-thread").addEventListener("change", () => selectThread($("ev-thread").value));
  $("ev-result").addEventListener("change", () => { state.eventResult = $("ev-result").value; resetEvents(); });
  $("ev-refresh").addEventListener("click", () => { loadEvents().catch(fail); });
  $("ops-refresh").addEventListener("click", () => { void Promise.all([loadSchedules(), loadSources(), loadEvents()]).catch(fail); });
  $("schedule-new").addEventListener("click", () => openScheduleDialog());
  $("schedule-search").addEventListener("input", () => { state.scheduleQuery = $("schedule-search").value; renderSchedules(state.schedules); });
  $("schedule-dialog-close").addEventListener("click", () => $("schedule-dialog").close());
  $("sched-cancel").addEventListener("click", () => $("schedule-dialog").close());
  $("schedule-form").addEventListener("submit", submitScheduleForm);
  for (const id of ["sched-kind", "sched-time", "sched-monthday", "sched-interval", "sched-at", "sched-rrule"] as const) {
    $(id).addEventListener("input", syncScheduleDialogRule);
    $(id).addEventListener("change", syncScheduleDialogRule);
  }
  $("sched-weekdays").addEventListener("change", syncScheduleDialogRule);
  $("ops-detail-close").addEventListener("click", () => $("ops-detail").close());
  $("ev-prev").addEventListener("click", () => { state.before = state.history.pop(); loadEvents().catch(fail); });
  $("ev-next").addEventListener("click", () => {
    if (state.next === undefined) return;
    state.history.push(state.before);
    state.before = state.next;
    loadEvents().catch(fail);
  });
  $("s-save").addEventListener("click", saveSettings);
  $("m-save").addEventListener("click", saveModel);
  $("m-sub-reset").addEventListener("click", resetSubagentModel);
  $("m-sub-model").addEventListener("change", () => { $("m-sub-effort").disabled = !$("m-sub-model").value; });
  $("m-bg-reset").addEventListener("click", resetBackgroundModel);
  $("m-bg-model").addEventListener("change", () => { $("m-bg-effort").disabled = !$("m-bg-model").value; });
  $("codex-start").addEventListener("click", codexStart);
  $("codex-refresh").addEventListener("click", codexRefresh);
  $("codex-select").addEventListener("click", codexSelect);
  $("codex-catalog").addEventListener("click", codexCatalog);
  $("codex-logout").addEventListener("click", codexLogout);
  $("codex-copy").addEventListener("click", () => { navigator.clipboard.writeText($("codex-ticket").value).then(() => notice("已复制"), () => show("复制失败，请手动选择链接", "error")); });
  $("skill-save").addEventListener("click", saveSkill);
  $("skill-new").addEventListener("click", () => { $("skill-md").value = ""; $("skill-meta").textContent = ""; $("skill-editor").open = true; $("skill-md").focus(); });
  $("mcp-link-copy").addEventListener("click", () => { navigator.clipboard.writeText($("mcp-link-url").value).then(() => notice("已复制"), () => show("复制失败，请手动选择链接", "error")); });
  const themeBtn = $("admin-theme-toggle");
  const syncThemeLabel = () => { themeBtn.textContent = document.body.classList.contains("dark") ? "LIGHT" : "DARK"; };
  syncThemeLabel();
  themeBtn.addEventListener("click", () => { document.body.classList.toggle("dark"); syncThemeLabel(); });
  $("status").addEventListener("click", () => { $("status").hidden = true; });
  renderScheduleFilters();
  renderKinds();
  if (readToken()) { start(); return Promise.resolve(); }
  if (document.body.dataset.sessionHint === "1") {
    seedCookieSessionHint();
    start();
    void restoreSession(true).then(ok => {
      if (!ok && !readToken()) showLogin("会话已过期，请重新登录");
    });
    return Promise.resolve();
  }
  return restoreSession().then(ok => { if (ok) start(); else showLogin(""); });
}
