import * as C from "./app-contracts";
import { Check } from "typebox/value";
import type { Static } from "typebox";
import { ADMIN_PAGE_SIZE } from "../src/shared/pagination";
import { api, ApiError, readApi } from "./api";
import { runtimeHooks } from "./console-hooks";
import { $, clear, el, input, pill } from "./dom";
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
import { paginateChildren } from "./pagination";
import { cs, state, type SourceFields } from "./state";
import { bjTime, bytes, describe, duration, fail, notice, time } from "./ui-utils";

const EVENT_KINDS = ["", "mcp_call", "mcp_catalog", "mcp_management", "memory_extract", "memory_write"];
const MORE_KINDS = ["cloudflare_management", "cua_pairing", "web_search", "generate_image", "reply_guard", "coding_exec", "coding_read", "coding_write", "coding_edit"];
const EVENT_FORMAT: Record<string, (detail: C.EventDetail) => { parts: unknown[]; result: unknown }> = {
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
const RESULT_TONE: Record<string, string> = { ok: "ok", skipped: "neutral" };
const SCHEDULE_STATUS: Record<string, [string, string]> = { active: ["启用", "ok"], paused: ["已暂停", "warn"], completed: ["已结束", "neutral"] };
const PAUSE_REASON: Record<string, string> = { manual: "手动暂停", failures: "连续失败自动暂停", error: "规则出错", authorization_revoked: "授权已失效" };
const RUN_STATUS: Record<string, [string, string]> = { queued: ["排队", "warn"], running: ["执行中", "warn"], sent: ["已发送", "ok"], silent: ["没发消息", "neutral"], failed: ["失败", "bad"], skipped: ["跳过", "neutral"] };
const RUN_REASON: Record<string, string> = { stale: "错过触发", overlap: "上一轮未完", interrupted: "输入丢失", backend_failed: "投递失败", timeout: "超时", paused: "任务已暂停" };
const SCHEDULE_FILTERS: ReadonlyArray<readonly [string, string]> = [
  ["all", "全部"],
  ["active", "启用"],
  ["paused", "已暂停"],
  ["failures", "有失败"],
  ["completed", "已结束"],
];
const SOURCE_RUN: Record<string, [string, string]> = { queued: ["处理中", "warn"], sent: ["已发送", "ok"], silent: ["未打扰", "neutral"], failed: ["失败", "bad"] };

let cachedRenderGitHub: ((source: C.Sources["sources"][number], github: C.Sources["github"]) => HTMLElement) | undefined;
let cachedOutlookPanel: ((status: C.Sources["outlook"]) => HTMLElement) | undefined;
let scheduleFilterAutoFallback = true;

function renderOpsSummary() {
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

function resetEvents() { state.before = undefined; state.history = []; return loadEvents().catch(fail); }
function selectThread(key: string) { state.eventThread = key; $("ev-thread").value = key; resetEvents(); }

function renderKinds() {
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

export async function loadSchedules() {
  renderSchedules(await readApi(C.Schedules, "GET", "/admin/schedules"));
}

function renderScheduleFilters() {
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

function syncScheduleDialogRule() {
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

function openScheduleDialog(schedule?: C.Schedule, asClone = false) {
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

async function submitScheduleForm(event: Event) {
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
    void runtimeHooks.loadOverview?.().catch(() => {});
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

function armSchedule(id: string) {
  state.armedSchedule = id;
  renderSchedules(state.schedules);
  setTimeout(() => { if (state.armedSchedule === id) { state.armedSchedule = null; renderSchedules(state.schedules); } }, 5000);
}

async function scheduleAction(id: string, action: string) {
  state.armedSchedule = null;
  try {
    const result = await readApi(C.ScheduleResult, "POST", "/admin/schedules/" + encodeURIComponent(id) + "/" + action);
    notice(action === "delete" ? "已删除定时任务" : action === "run-now" ? "已触发一次：" + (RUN_STATUS[result.status || ""] || [result.status])[0]
      : action === "pause" ? "已暂停「" + result.name + "」" : "已恢复「" + result.name + "」，下次 " + bjTime(result.next_fire_at));
  } catch (error) { fail(error); }
  loadSchedules().catch(fail);
  void runtimeHooks.loadOverview?.().catch(() => {});
}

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

function renderSource(source: C.Sources["sources"][number], view: C.Sources) {
  const status = source.paused ? ["已暂停", "warn"] : source.degraded ? ["降级", "bad"] : ["正常", "ok"];
  const budgetPct = source.budget.perHour > 0 ? Math.min(100, Math.round(source.budget.used / source.budget.perHour * 100)) : 0;
  const problems = [source.paused ? SOURCE_PAUSE_LABEL[source.pauseReason || ""] || source.pauseReason : null, source.failures ? "连续拉取失败 " + source.failures + " 次" : null,
    source.lastErrorCode ? "最近错误 " + source.lastErrorCode : null].filter(Boolean);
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

function sourceForm(source: C.Sources["sources"][number]) {
  const s = source.settings, quiet = s.quietHours || { start: "", end: "" };
  const inputField = (type: string, value: string | number) => el("input", { type, value, inputmode: type === "number" ? "numeric" : undefined });
  const fields = {
    intervalS: inputField("number", s.intervalS), mergeWindowS: inputField("number", s.mergeWindowS), budgetPerHour: inputField("number", s.budgetPerHour),
    requireLabels: inputField("text", s.filters.requireLabels.join(", ")), excludeLabels: inputField("text", s.filters.excludeLabels.join(", ")),
    excludeSenders: inputField("text", s.filters.excludeSenders.join(", ")), quietStart: inputField("time", quiet.start), quietEnd: inputField("time", quiet.end),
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

const commaList = (value: string) => Array.from(new Set(value.split(/[,，]/).map(item => item.trim()).filter(Boolean)));
async function saveSource(id: string, fields: SourceFields) {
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

async function setSourcePaused(id: string, paused: boolean) {
  try {
    await api("POST", "/admin/event-sources/" + encodeURIComponent(id) + "/" + (paused ? "pause" : "resume"));
    notice(id + (paused ? " 已暂停" : " 已恢复"));
  } catch (error) { fail(error); }
  runtimeHooks.refresh?.();
}

export function bindEventsSchedules(): void {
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
  renderScheduleFilters();
  renderKinds();
}

Object.assign(runtimeHooks, { loadEvents, loadSchedules, loadSources });
