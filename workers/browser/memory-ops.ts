import { beijingUtcMsToLunar, formatLunarRuleZh, MAX_LUNAR_YEAR, MIN_LUNAR_YEAR, nextLunarFireAt, validateLunarRule, type LunarRule } from "../src/shared/lunar";
import { ADMIN_PAGE_SIZE } from "../src/shared/page-size";
import { adminDownload, api, ApiError, readApi, readToken } from "./api";
import { $, area, btn, clear, det, dlg, el, frm, inp, pill, sel } from "./dom";
import { buildRruleFromPreset, EVENT_KIND_LABEL, formatRelativeTime, formatRruleZh, formatScheduleRuleZh, formatUtcToBeijingInput, GITHUB_OUTCOME_LABEL, GITHUB_OUTCOME_TONE, GITHUB_STATE_LABEL, parseBeijingInputToUtc, parseRruleToPreset, SOURCE_PAUSE_LABEL, type SchedulePresetMode, type WeekdayCode } from "./ops-format";
import { cs, paginatedBlock, paginateChildren, runtimeHooks, state } from "./state";
import { G, GITHUB_CHOICES, isStr, validGitHubRule, type GitHubRule, type GitHubView, type MailDetail, type MailSummary, type MindConsolidateResult, type MindMemoryRow, type Schedule, type Sources } from "./types";
import { bjTime, bytes, describe, fail, notice, show, time } from "./utils";

const MEM_DOMAINS: Record<MindMemoryRow["domain"], string> = { self: "自我", owner: "主人", person: "联系人", world: "世界", project: "项目", commitment: "承诺" };
const MEM_VISIBILITIES: Record<MindMemoryRow["visibility"], string> = { owner_private: "仅主人", shared_with_person: "共享联系人", public_self: "公开自我" };
const MEM_STATUSES: Record<MindMemoryRow["status"], string> = { active: "活跃", done: "已完成", forgotten: "已遗忘" };
const CONSOLIDATE_MSG: Record<string, string> = { synthesized: "已自动合并更新画像", below_threshold: "有效条目不足，未更新画像", unchanged: "依据未变化，无需更新画像", timeout: "模型超时", model_error: "模型调用失败", skipped: "没有需要整理的记忆", ok: "整理已完成" };
const SEMANTIC_ERR_MSG: Record<string, string> = { timeout: "语义整理超时（已跳过）", model_error: "语义整理模型失败（已跳过）", invalid_json: "语义整理输出无效（已跳过）", store_error: "语义整理写入失败（已跳过）" };
function formatConsolidateNotice(r: MindConsolidateResult): string {
  const parts: string[] = [];
  if (typeof r.dedup === "number" && r.dedup > 0) parts.push(`精确去重 ${r.dedup} 条`);
  if (r.semantic) {
    if (r.semantic.forgotten > 0) parts.push(`语义整理遗忘 ${r.semantic.forgotten} 条（重复 ${r.semantic.merged}、替代 ${r.semantic.superseded}）`);
    else if (SEMANTIC_ERR_MSG[r.semantic.status]) parts.push(SEMANTIC_ERR_MSG[r.semantic.status]!);
  }
  const base = CONSOLIDATE_MSG[String(r.profile ?? r.status)] ?? "整理已完成";
  return parts.length ? `${parts.join("；")}；${base}` : base;
}
const SCHED_ST: Record<string, [string, string]> = { active: ["启用", "ok"], paused: ["已暂停", "warn"], completed: ["已结束", "neutral"] };
const RUN_ST: Record<string, [string, string]> = { queued: ["排队", "warn"], running: ["执行中", "warn"], sent: ["已发送", "ok"], silent: ["没发消息", "neutral"], failed: ["失败", "bad"], skipped: ["跳过", "neutral"] };
const SOURCE_RUN: Record<string, [string, string]> = { queued: ["处理中", "warn"], sent: ["已发送", "ok"], silent: ["未打扰", "neutral"], failed: ["失败", "bad"] };
const EVENT_KINDS = ["", "mcp_call", "mcp_catalog", "mcp_management", "memory_extract", "memory_write"];
const MORE_KINDS = ["memory_consolidate", "cloudflare_management", "cua_pairing", "web_search", "generate_image", "reply_guard", "coding_exec", "coding_read", "coding_write", "coding_edit"];
const MAIL_ST: Record<string, string> = { received: "收件", sent: "已提交发送", preparing: "正在归档", unknown: "待核实", rejected: "被拒绝" };

const mm = { page: 1, key: "", total: 0, version: 0, loadVersion: 0 };
let memSession = 0, srSeq = 0, mailNext: number | null = null, mailReply: { id: string; to: string } | undefined, mailPend: { key: string; sig: string } | undefined, boundDoc: Document | undefined;

export function resetMemory() {
  memSession++; mm.loadVersion++; mm.version++; mm.key = ""; dlg("memory-detail").close();
}
async function actMemRow(method: string, path: string, data: unknown, done: string) { try { await api(method, path, data); notice(done); await loadMemory(); } catch (e) { fail(e); } }

export async function loadMemory() {
  const p = new URLSearchParams({ q: state.memoryQuery, status: sel("mem-status").value });
  if (sel("mem-domain").value) p.set("domain", sel("mem-domain").value);
  if (sel("mem-visibility").value) p.set("visibility", sel("mem-visibility").value);
  const key = p.toString(); if (key !== mm.key) { mm.page = 1; mm.key = key; }
  const page = mm.page, version = ++mm.loadVersion, session = memSession; p.set("page", String(page)); p.set("limit", String(ADMIN_PAGE_SIZE));
  $("mem-title").textContent = "统一大脑记忆"; $("mem-meta").textContent = "正在载入…"; $("memories").replaceChildren();
  btn("mem-prev").disabled = true; btn("mem-next").disabled = true;
  try {
    const list = await readApi(G.mindMemoryList, "GET", "/admin/mind/memories?" + p); if (version !== mm.loadVersion || session !== memSession) return;
    mm.total = list.total; $("mem-meta").textContent = "共 " + list.total + " 条"; $("mem-page").textContent = `第 ${page} 页 · 共 ${list.total} 条`;
    btn("mem-prev").disabled = page <= 1; btn("mem-next").disabled = page * ADMIN_PAGE_SIZE >= list.total;
    if (!list.items.length) { $("memories").append(el("tr", {}, [el("td", { colspan: 4, text: "没有匹配的记忆。", className: "muted" })])); return; }
    $("memories").replaceChildren(...list.items.map(row => el("tr", {}, [
      el("td", {}, [pill(MEM_DOMAINS[row.domain] || row.domain, "neutral"), el("div", { className: "small muted", text: MEM_VISIBILITIES[row.visibility] || row.visibility })]),
      el("td", { className: "cell-text" }, [el("div", { text: row.text }), el("div", { className: "muted small", text: [row.kind, row.subjectPersonId ? "对象：" + row.subjectPersonId : ""].filter(Boolean).join(" · ") })]),
      el("td", {}, [el("div", { text: row.author === "extractor" ? "自动抽取" : row.author === "dashboard" ? "管理台录入" : row.author || "显式记录" }), el("div", { className: "small muted", text: MEM_STATUSES[row.status] || row.status }), el("div", { className: "small muted", text: row.updatedAt ? time(row.updatedAt) : "未设置" })]),
      el("td", {}, [el("div", { className: "row-actions" }, row.status !== "forgotten" ? [
        el("button", { className: "btn compact", text: "编辑", onclick: () => memoryEditor(row) }),
        el("button", { className: "btn compact danger", text: "遗忘", onclick: () => { if (confirm("遗忘这条记忆？")) void actMemRow("DELETE", "/admin/mind/memories/" + encodeURIComponent(row.id), undefined, "已遗忘记忆"); } }),
      ] : [el("button", { className: "btn compact", text: "恢复", onclick: () => void actMemRow("POST", "/admin/mind/memories/" + encodeURIComponent(row.id) + "/restore", {}, "记忆已恢复") })])]),
    ])));
  } catch (e) { if (version === mm.loadVersion) { $("mem-meta").textContent = "载入失败"; fail(e); } }
}
function memoryEditor(row?: MindMemoryRow) {
  const version = ++mm.version, form = el("form", { className: "memory-edit-grid" }), fields = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
  const addF = (n: string, l: string, node: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, full = false) => { fields.set(n, node); node.setAttribute("aria-label", l); form.append(el("label", { className: "field" + (full ? " full" : "") }, [el("span", { text: l }), node])); };
  const text = el("textarea", { maxlength: 2000, required: true }); text.value = row?.text ?? ""; addF("text", "记忆内容", text, true);
  const domain = el("select", {}, Object.entries(MEM_DOMAINS).map(([k, l]) => el("option", { value: k, text: l }))); domain.value = row?.domain ?? "owner"; addF("domain", "领域", domain);
  const visibility = el("select", {}, Object.entries(MEM_VISIBILITIES).map(([k, l]) => el("option", { value: k, text: l }))); visibility.value = row?.visibility ?? "owner_private"; addF("visibility", "可见性", visibility);
  addF("kind", "类型标签", el("input", { type: "text", maxlength: 40, value: row?.kind ?? "fact", placeholder: "fact / preference / rule" }));
  addF("subjectPersonId", "关联联系人 ID", el("input", { type: "text", maxlength: 64, value: row?.subjectPersonId ?? "", placeholder: "可选" }));
  const result = el("p", { className: "full muted small", role: "status", text: "统一存入 MindDO 主脑记忆库。" }), save = el("button", { type: "submit", className: "btn primary", text: "保存记忆" });
  form.append(result, save);
  form.addEventListener("submit", async e => {
    e.preventDefault(); if (save.disabled) return;
    try {
      const txt = text.value.trim(); if (!txt || txt.length > 2000) throw new Error("请填写记忆内容（1~2000字）。");
      const kindVal = fields.get("kind")!.value.trim(), subjectVal = fields.get("subjectPersonId")!.value.trim();
      const entry: Record<string, unknown> = { text: txt, domain: domain.value, visibility: visibility.value, ...(kindVal ? { kind: kindVal } : {}), subjectPersonId: subjectVal || null };
      save.disabled = true; await api(row ? "PUT" : "POST", row ? "/admin/mind/memories/" + encodeURIComponent(row.id) : "/admin/mind/memories", entry);
      notice("记忆已保存"); if (version === mm.version) dlg("memory-detail").close(); await loadMemory();
    } catch (err) { result.textContent = err instanceof ApiError ? describe(err) : err instanceof Error ? err.message : "保存失败。"; save.disabled = false; }
  });
  $("memory-detail-title").textContent = row ? "编辑大脑记忆" : "新增大脑记忆";
  $("memory-detail-body").replaceChildren(form); if (!dlg("memory-detail").open) dlg("memory-detail").showModal();
}

export async function loadSkills() {
  const skills = (await readApi(G.skills, "GET", "/admin/skills")).skills; state.skills = skills; const body = $("skills"); clear(body);
  if (!skills.length) { body.append(el("tr", {}, [el("td", { colspan: 5, className: "muted", text: "还没有技能" })])); paginateChildren(body); return; }
  for (const s of skills) {
    const armed = state.armedSkill === s.name;
    body.append(el("tr", {}, [
      el("td", { className: "mono nowrap", text: s.name }), el("td", { className: "cell-text", text: s.description }),
      el("td", { className: "mono nowrap", text: s.files.length ? s.files.length + " 个" : "-" }), el("td", { className: "nowrap" }, [s.enabled ? pill("启用", "ok") : pill("停用", "neutral")]),
      el("td", {}, [el("div", { className: "row-actions" }, [
        el("button", { className: "btn compact", type: "button", text: s.enabled ? "停用" : "启用", onclick: () => void api("POST", `/admin/skills/${encodeURIComponent(s.name)}/${s.enabled ? "disable" : "enable"}`).then(() => { notice("已更新"); void loadSkills(); }, fail) }),
        el("button", { className: "btn compact", type: "button", text: "编辑", onclick: async () => { try { const sk = await readApi(G.skill, "GET", `/admin/skills/${encodeURIComponent(s.name)}`); area("skill-md").value = sk.body; $("skill-meta").textContent = "正在编辑 " + s.name; det("skill-editor").open = true; area("skill-md").focus(); } catch (e) { fail(e); } } }),
        el("button", { className: "btn compact danger", type: "button", text: armed ? "确认删除" : "删除", onclick: () => { if (armed) { state.armedSkill = null; void api("DELETE", `/admin/skills/${encodeURIComponent(s.name)}`).then(() => { notice("已删除 " + s.name); void loadSkills(); }, fail); } else { state.armedSkill = s.name; void loadSkills(); } } }),
      ])]),
    ]));
  }
  paginateChildren(body);
}
export async function loadSkillRuntime() {
  if (!readToken()) return; const v = ++srSeq;
  try {
    const data = await readApi(G.skillRuntime, "GET", "/admin/skill-runtime"); if (v !== srSeq) return;
    const box = $("skill-runtime-list"); box.replaceChildren();
    if (!data.skills.length) { box.append(el("div", { className: "muted", text: "暂无已创建的技能。" })); return; }
    for (const item of data.skills) {
      const hasState = !("error" in item.state) && item.state.fileCount > 0;
      const clearBtn = !("error" in item.state) ? el("button", { type: "button", className: "btn danger compact", text: "清空登录态", disabled: !hasState, onclick: async () => { if (!clearBtn) return; if (clearBtn.dataset.ok !== "1") { clearBtn.dataset.ok = "1"; clearBtn.textContent = "确认清空？"; return; } try { await api("POST", `/admin/skill-runtime/${encodeURIComponent(item.skill)}/state/clear`); show("已清空登录态", "info"); await loadSkillRuntime(); } catch (e) { fail(e); } } }) : null;
      const bodyNodes = [
        el("div", { className: "muted small", text: item.description }),
        "error" in item.state ? el("div", { className: "muted small", text: "加密登录态：不可用" }) : el("div", { className: "row" }, [el("span", { className: "small", text: `加密登录态：${item.state.fileCount} 文件 · ${bytes(item.state.totalBytes)}` }), el("div", { className: "grow" }), clearBtn]),
      ];
      box.append(el("article", { className: "source stack" }, [el("div", { className: "row" }, [el("strong", { text: item.skill }), pill(item.enabled ? "已启用" : "已停用", item.enabled ? "ok" : "neutral")]), ...bodyNodes]));
    }
  } catch (e) { fail(e); }
}

function renderOpsSummary() {
  const list = state.schedules, active = list.filter(s => s.status === "active").length, paused = list.filter(s => s.status === "paused").length;
  $("ops-stat-schedules").textContent = list.length ? `${active} 启用 · ${paused} 暂停` : "暂无任务";
  const nextAt = list.filter(s => s.status === "active" && typeof s.next_fire_at === "number").map(s => s.next_fire_at!).sort((a, b) => a - b)[0];
  $("ops-stat-next").textContent = nextAt ? (formatRelativeTime(nextAt) || bjTime(nextAt)) : "暂无排期";
  const srcs = state.sources?.sources ?? [];
  $("ops-stat-sources").textContent = srcs.length ? `${srcs.filter(s => !s.paused && !s.degraded).length} 正常 · ${srcs.filter(s => s.paused).length} 暂停` : "-";
  $("ops-stat-held").textContent = srcs.length ? String(srcs.reduce((sum, s) => sum + s.held, 0)) : "-";
}
const isLunarMode = (mode: SchedulePresetMode): mode is "lunar_yearly" | "lunar_monthly" | "lunar_once" =>
  mode === "lunar_yearly" || mode === "lunar_monthly" || mode === "lunar_once";
const pad2 = (n: number) => String(n).padStart(2, "0");

function readLunarRuleFromDialog(mode: "lunar_yearly" | "lunar_monthly" | "lunar_once"): LunarRule | null {
  const m = /^(\d{2}):(\d{2})$/.exec(inp("sched-time").value.trim());
  if (!m) return null;
  const hour = Number(m[1]), minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  const month = Number(sel("sched-lunar-month").value), day = Number(sel("sched-lunar-day").value);
  if (mode === "lunar_monthly") {
    const leapVal = sel("sched-lunar-leap").value;
    return { kind: "lunar", freq: "monthly", day, hour, minute, leap: leapVal === "skip" ? "skip" : "include" };
  }
  if (mode === "lunar_once") {
    const year = Math.trunc(Number(inp("sched-lunar-year").value));
    if (!Number.isFinite(year)) return null;
    return { kind: "lunar", freq: "once", year, month, day, ...(inp("sched-lunar-isleap").checked ? { is_leap: true } : {}), hour, minute };
  }
  const leapVal = sel("sched-lunar-leap").value;
  return { kind: "lunar", freq: "yearly", month, day, hour, minute, leap: leapVal === "include" || leapVal === "only" ? leapVal : "skip" };
}

function syncScheduleDialogRule() {
  const mode = sel("sched-kind").value as SchedulePresetMode, lunar = isLunarMode(mode);
  $("sched-time-wrap").hidden = mode !== "daily" && mode !== "weekly" && mode !== "monthly" && !lunar;
  $("sched-weekdays-wrap").hidden = mode !== "weekly";
  $("sched-monthday-wrap").hidden = mode !== "monthly"; $("sched-interval-wrap").hidden = mode !== "interval"; $("sched-at-wrap").hidden = mode !== "at"; $("sched-rrule-wrap").hidden = mode !== "custom";
  $("sched-lunar-year-wrap").hidden = mode !== "lunar_once";
  $("sched-lunar-month-wrap").hidden = mode !== "lunar_yearly" && mode !== "lunar_once";
  $("sched-lunar-day-wrap").hidden = !lunar;
  $("sched-lunar-leap-wrap").hidden = mode !== "lunar_yearly" && mode !== "lunar_monthly";
  $("sched-lunar-isleap-wrap").hidden = mode !== "lunar_once";
  const leapSelect = sel("sched-lunar-leap"), onlyOpt = leapSelect.querySelector<HTMLOptionElement>('option[value="only"]');
  if (onlyOpt) onlyOpt.hidden = mode === "lunar_monthly";
  if (mode === "lunar_monthly" && leapSelect.value === "only") leapSelect.value = "include";

  if (mode === "at") { const ms = parseBeijingInputToUtc(inp("sched-at").value); $("sched-preview").textContent = ms ? "预览：一次性 · " + bjTime(ms) : "请填写北京时间"; return; }
  if (lunar) {
    const rule = readLunarRuleFromDialog(mode);
    if (!rule) { $("sched-preview").textContent = "触发规则无效"; return; }
    try {
      validateLunarRule(rule);
      const next = nextLunarFireAt(rule, Date.now());
      $("sched-preview").textContent = next === null
        ? (rule.freq === "yearly" && rule.leap === "only" ? "未来年份范围内没有对应的闰月" : "该农历时间已过，请选择未来日期")
        : `预览：${formatLunarRuleZh(rule)} · 下次 ${bjTime(next)}`;
    } catch (e) { $("sched-preview").textContent = e instanceof Error ? e.message : "农历规则无效"; }
    return;
  }
  const days = [...$("sched-weekdays").querySelectorAll<HTMLInputElement>("input:checked")].map(b => b.value as WeekdayCode);
  const rr = buildRruleFromPreset({ mode, time: inp("sched-time").value, days, monthDay: Number(inp("sched-monthday").value), intervalMinutes: Number(inp("sched-interval").value), custom: inp("sched-rrule").value });
  $("sched-preview").textContent = rr ? `预览：${formatRruleZh(rr)} [${rr}]` : "触发规则无效";
}
function openScheduleDialog(s?: Schedule, clone = false) {
  const edit = Boolean(s && !clone); state.editingScheduleId = edit ? s!.id : null; $("sched-error").hidden = true;
  $("schedule-dialog-title").textContent = clone ? "复用新建定时任务" : edit ? "编辑定时任务" : "新建定时任务"; btn("sched-submit").textContent = edit ? "保存修改" : "创建定时任务";
  const conv = sel("sched-conv"); clear(conv); for (const k of new Set(["owner", ...(s ? [s.conversation] : [])])) conv.append(el("option", { value: k, text: k }));
  conv.value = s?.conversation || "owner"; conv.disabled = edit; inp("sched-name").value = s?.name ?? ""; area("sched-prompt").value = s?.prompt ?? "";
  inp("sched-time").value = "08:00"; inp("sched-monthday").value = "1"; inp("sched-interval").value = "30"; inp("sched-at").value = formatUtcToBeijingInput(Date.now() + 3600_000); inp("sched-rrule").value = "";
  const curLunarYear = beijingUtcMsToLunar(Date.now())?.year ?? 2026;
  inp("sched-lunar-year").value = String(Math.min(MAX_LUNAR_YEAR, Math.max(MIN_LUNAR_YEAR, curLunarYear)));
  sel("sched-lunar-month").value = "1"; sel("sched-lunar-day").value = "1"; sel("sched-lunar-leap").value = "skip"; inp("sched-lunar-isleap").checked = false;
  const wbs = [...$("sched-weekdays").querySelectorAll<HTMLInputElement>("input")]; for (const b of wbs) b.checked = ["MO", "TU", "WE", "TH", "FR"].includes(b.value);
  if (!s) sel("sched-kind").value = "daily";
  else if (s.rule.kind === "at") { sel("sched-kind").value = "at"; inp("sched-at").value = formatUtcToBeijingInput(clone && s.rule.at <= Date.now() ? Date.now() + 3600_000 : s.rule.at); }
  else if (s.rule.kind === "lunar") {
    inp("sched-time").value = `${pad2(s.rule.hour)}:${pad2(s.rule.minute)}`;
    sel("sched-lunar-day").value = String(s.rule.day);
    if (s.rule.freq === "yearly") {
      sel("sched-kind").value = "lunar_yearly";
      sel("sched-lunar-month").value = String(s.rule.month);
      sel("sched-lunar-leap").value = s.rule.leap ?? "skip";
    } else if (s.rule.freq === "monthly") {
      sel("sched-kind").value = "lunar_monthly";
      sel("sched-lunar-leap").value = s.rule.leap ?? "include";
    } else {
      sel("sched-kind").value = "lunar_once";
      let year = s.rule.year, isLeap = Boolean(s.rule.is_leap);
      if (clone && nextLunarFireAt(s.rule, Date.now()) === null) {
        year = Math.max(year, curLunarYear);
        if (nextLunarFireAt({ ...s.rule, year, is_leap: isLeap }, Date.now()) === null && year < MAX_LUNAR_YEAR) { year++; isLeap = false; }
      }
      inp("sched-lunar-year").value = String(year);
      sel("sched-lunar-month").value = String(s.rule.month);
      inp("sched-lunar-isleap").checked = isLeap;
    }
  } else { const p = parseRruleToPreset(s.rule.rrule); sel("sched-kind").value = p.mode || "custom"; if (p.time) inp("sched-time").value = p.time; if (p.days) for (const b of wbs) b.checked = p.days.includes(b.value as WeekdayCode); if (p.monthDay !== undefined) inp("sched-monthday").value = String(p.monthDay); if (p.intervalMinutes !== undefined) inp("sched-interval").value = String(p.intervalMinutes); if (p.custom) inp("sched-rrule").value = p.custom; }
  syncScheduleDialogRule(); dlg("schedule-dialog").showModal();
}
export async function loadSchedules() { renderSchedules(await readApi(G.schedules, "GET", "/admin/schedules")); }
export function renderSchedules(list: Schedule[]) {
  state.schedules = list; renderOpsSummary();
  $("schedule-filters").replaceChildren(...[["all", "全部"], ["active", "启用"], ["paused", "已暂停"], ["failures", "有失败"], ["completed", "已结束"]].map(([k, l]) => el("button", { type: "button", className: "chip" + (state.scheduleFilter === k ? " on" : ""), text: l, onclick: () => { state.scheduleFilter = k; renderSchedules(state.schedules); } })));
  const body = $("schedules"); clear(body); const q = state.scheduleQuery.trim().toLowerCase();
  const rows = list.filter(s => (state.scheduleFilter === "all" || (state.scheduleFilter === "failures" ? s.failures > 0 : s.status === state.scheduleFilter)) && (!q || s.name.toLowerCase().includes(q) || s.conversation.toLowerCase().includes(q) || (s.prompt ?? "").toLowerCase().includes(q)));
  if (!rows.length) { body.append(el("tr", {}, [el("td", { colspan: 6, className: "muted", text: "没有匹配的定时任务" })])); paginateChildren(body, { attachedRows: true }); return; }
  for (const s of rows) {
    const st = SCHED_ST[s.status] || [s.status, "neutral"], last = s.runs.at(-1), run = last && (RUN_ST[last.status] || [last.status, "neutral"]), exp = state.expandedSchedules.has(s.id);
    const toggle = () => { if (exp) state.expandedSchedules.delete(s.id); else state.expandedSchedules.add(s.id); renderSchedules(state.schedules); };
    const act = (a: string, txt: string) => el("button", { className: "btn compact", type: "button", text: txt, onclick: () => void api("POST", `/admin/schedules/${encodeURIComponent(s.id)}/${a}`).then(() => { notice("已执行 " + txt); void loadSchedules(); }, fail) });
    body.append(el("tr", {}, [
      el("td", {}, [el("button", { className: "cell-title-btn", type: "button", text: s.name, onclick: toggle }), el("div", { className: "muted small mono", text: s.conversation })]),
      el("td", { className: "cell-rule", text: formatScheduleRuleZh(s.rule, bjTime) }),
      el("td", {}, [pill(st[0], st[1]), s.failures > 0 ? pill(`失败 ${s.failures}/3`, "bad") : null]),
      el("td", { className: "mono small", text: s.next_fire_at ? bjTime(s.next_fire_at) : "-" }),
      el("td", {}, last && run ? [pill(run[0], run[1]), el("div", { className: "muted small mono", text: bjTime(last.ended_at || last.fire_at) })] : ["-"]),
      el("td", {}, [el("div", { className: "row" }, [
        el("button", { className: "btn compact", type: "button", text: exp ? "收起" : "详情", onclick: toggle }),
        s.status === "completed" ? el("button", { className: "btn compact", type: "button", text: "复用新建", onclick: () => openScheduleDialog(s, true) }) : el("button", { className: "btn compact", type: "button", text: "编辑", onclick: () => openScheduleDialog(s) }),
        s.status === "active" ? act("pause", "暂停") : s.status === "paused" ? act("resume", "恢复") : null, act("run-now", "立即运行"),
        el("button", { className: "btn compact danger", type: "button", text: state.armedSchedule === s.id ? "确认删除" : "删除", onclick: () => { if (state.armedSchedule === s.id) { state.armedSchedule = null; void act("delete", "删除").click(); } else { state.armedSchedule = s.id; renderSchedules(state.schedules); } } }),
      ])]),
    ]));
    if (exp) body.append(el("tr", { className: "ops-detail-row" }, [el("td", { colspan: 6 }, [el("div", { className: "ops-detail-box" }, [el("pre", { className: "ops-prompt", text: s.prompt || "（无指令）" }), ...s.runs.slice(-5).reverse().map(r => el("div", { className: "ops-run-item" }, [el("span", { className: "mono", text: bjTime(r.fire_at) }), pill((RUN_ST[r.status] || [r.status])[0], (RUN_ST[r.status] || ["", "neutral"])[1]), r.note ? el("span", { className: "muted", text: r.note }) : null]))])])]));
  }
  paginateChildren(body, { attachedRows: true });
}
function renderGitHub(source: Sources["sources"][number], gh: GitHubView) {
  const c = gh.connections, value = gh.value, settings = value.settings;
  const repoBoxes = c.installations.flatMap(b => b.repositories.map(r => ({ iid: b.installationId, rid: r.id, box: el("input", { type: "checkbox", checked: value.repositoryIds.some(v => v.installationId === b.installationId && v.repositoryId === r.id) }) as HTMLInputElement, name: `${b.user.login} / #${b.installationId} / ${r.name}` })));
  const selBoxes = [...new Set([...GITHUB_CHOICES, ...value.selections])].map(name => ({ name, box: el("input", { type: "checkbox", checked: value.selections.includes(name) }) as HTMLInputElement }));
  const pausedIn = el("input", { type: "checkbox", checked: value.paused }) as HTMLInputElement, exSelf = el("input", { type: "checkbox", checked: value.commentFilters?.excludeConnectedUser ?? false }) as HTMLInputElement, ignBots = el("input", { type: "checkbox", checked: value.commentFilters?.ignoreBots ?? false }) as HTMLInputElement, mergeIn = el("input", { type: "number", min: 0, max: 600, value: settings.mergeWindowS }) as HTMLInputElement, budgetIn = el("input", { type: "number", min: 1, max: 100, value: settings.budgetPerHour }) as HTMLInputElement;
  const rulesList = el("div", { className: "github-rules" }), ruleRows: { node: HTMLElement; ev: HTMLInputElement; act: HTMLInputElement; sub: HTMLSelectElement }[] = [];
  const addRule = (r?: GitHubRule) => {
    const ev = el("input", { type: "text", value: r?.event ?? "", placeholder: "event" }) as HTMLInputElement, act = el("input", { type: "text", value: r ? (r.actions === "*" ? "*" : r.actions.join(",")) : "", placeholder: "* 或 created" }) as HTMLInputElement;
    const sub = el("select", {}, ["any", "issue", "pull_request"].map(v => el("option", { value: v, text: v, selected: v === (r?.subject ?? "any") }))) as HTMLSelectElement;
    const node = el("div", { className: "row github-rule-row" }, [ev, act, sub, el("button", { type: "button", className: "btn compact danger", text: "删除", onclick: () => { ruleRows.splice(ruleRows.findIndex(x => x.node === node), 1); node.remove(); } })]);
    ruleRows.push({ node, ev, act, sub }); rulesList.append(node);
  };
  for (const r of value.rules ?? []) addRule(r);
  const ghAct = (text: string, run: () => Promise<unknown>, danger = false, msg?: string) => el("button", { type: "button", className: "btn compact" + (danger ? " danger" : ""), text, onclick: async () => { if (msg && !confirm(msg)) return; try { await run(); await loadSources(); } catch (e) { fail(e); } } });
  let ghOauthRaw: string | null = null; try { ghOauthRaw = sessionStorage.getItem("github-oauth-result"); } catch {}
  const card = el("div", { className: "source" }, [
    el("div", { className: "source-head" }, [el("strong", { text: "GitHub App" }), pill(source.paused ? "已暂停" : "运行中", source.paused ? "warn" : "ok"), pill(gh.configured ? "Secret 已配置" : "Secret 未配置", gh.configured ? "ok" : "bad"), el("div", { className: "grow" }), el("button", { type: "button", className: "btn compact", text: source.paused ? "恢复" : "暂停", onclick: () => void api("PUT", "/admin/github/config", { expectedRevision: gh.revision, value: { ...value, paused: !source.paused } }).then(() => loadSources(), fail) })]),
    el("div", { className: "row" }, [
      el("a", { href: `https://github.com/apps/${encodeURIComponent(c.slug)}/installations/new`, rel: "noreferrer", text: "安装 / 调整仓库授权" }),
      el("button", { type: "button", className: "btn", text: "连接 GitHub 身份", onclick: async () => { try { const browser = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join(""), s = await readApi(G.ghStart, "POST", "/admin/github/connect/start", { browser }), u = new URL(s.url); if (u.origin !== "https://github.com" || u.pathname !== "/login/oauth/authorize") throw new Error("invalid_oauth_url"); sessionStorage.setItem("github-browser", browser); location.assign(u.href); } catch (e) { fail(e); } } }),
      ghOauthRaw ? ghAct("确认连接刚授权的 GitHub 身份", async () => { const raw = ghOauthRaw!; let parsed: unknown; try { parsed = JSON.parse(raw); } catch { throw new Error("invalid_callback"); } if (!G.ghResult(parsed)) throw new Error("invalid_callback"); const browser = sessionStorage.getItem("github-browser") ?? ""; try { await api("POST", "/admin/github/connect/complete", { ...parsed, browser }); notice("GitHub 身份已连接"); } finally { sessionStorage.removeItem("github-oauth-result"); sessionStorage.removeItem("github-browser"); } }) : null,
      ...c.identities.flatMap(u => [ghAct(`同步 ${u.login}`, () => api("POST", "/admin/github/connect/sync", { userId: u.id })), ghAct(`撤销 ${u.login}`, () => api("POST", "/admin/github/connect/disconnect", { kind: "user", id: u.id }), true, `确认撤销 GitHub 身份 ${u.login}？`)]),
      ...c.installations.map(b => ghAct(`断开安装 #${b.installationId}`, () => api("POST", "/admin/github/connect/disconnect", { kind: "installation", id: b.installationId }), true, `确认断开安装 #${b.installationId}？断开后不再接收该安装的事件。`)),
      ghAct("刷新能力", () => api("POST", "/admin/github/capabilities/refresh", {}).then(() => notice("GitHub 能力已刷新"))),
    ]),
    el("details", {}, [el("summary", { text: "GitHub 仓库与规则设置" }), paginatedBlock("github-repos", repoBoxes.map(r => el("label", { className: "github-check" }, [r.box, el("span", { text: r.name })]))), el("div", { className: "row" }, selBoxes.map(s => el("label", { className: "github-check" }, [s.box, el("span", { text: s.name })]))), rulesList, el("button", { type: "button", className: "btn compact", text: "新增规则", onclick: () => addRule() }),
      el("div", { className: "row" }, [el("label", {}, [exSelf, " 排除己方评论"]), el("label", {}, [ignBots, " 忽略 Bot 评论"])]),
      el("div", { className: "row" }, [el("label", {}, [pausedIn, " 暂停"]), el("label", {}, ["合并秒数 ", mergeIn]), el("label", {}, ["每小时预算 ", budgetIn]), el("button", { type: "button", className: "btn primary", text: "保存 GitHub 设置", onclick: async () => { try { const rules = ruleRows.map(r => ({ event: r.ev.value.trim(), actions: r.act.value.trim() === "*" ? "*" as const : r.act.value.split(",").map(a => a.trim() === "<none>" ? "" : a.trim()), ...(r.ev.value.trim() === "issue_comment" ? { subject: r.sub.value as "any" | "issue" | "pull_request" } : {}) })); if (rules.some(r => !validGitHubRule(r))) { show("事件规则格式无效", "error"); return; } await api("PUT", "/admin/github/config", { expectedRevision: gh.revision, value: { repositoryIds: repoBoxes.filter(r => r.box.checked).map(r => ({ installationId: r.iid, repositoryId: r.rid })), selections: selBoxes.filter(s => s.box.checked).map(s => s.name), rules, commentFilters: { excludeConnectedUser: exSelf.checked, ignoreBots: ignBots.checked }, paused: pausedIn.checked, settings: { ...settings, mergeWindowS: Number(mergeIn.value), budgetPerHour: Number(budgetIn.value) } } }); notice("已保存 GitHub 设置"); await loadSources(); } catch (e) { fail(e); } } })])]),
    el("div", { className: "scroll" }, [el("table", {}, [el("thead", {}, [el("tr", {}, ["时间", "Delivery", "仓库 / 事件", "收件状态", "结果"].map(t => el("th", { text: t })))]), el("tbody", {}, gh.receipts.map(r => el("tr", {}, [
      el("td", { className: "mono", text: bjTime(r.received_at) }),
      el("td", {}, [el("button", { type: "button", className: "link-btn mono", text: r.delivery_id.slice(0, 8), onclick: async () => { try { const d = await api("GET", `/admin/github/receipts/${encodeURIComponent(r.delivery_id)}`); $("ops-detail-title").textContent = "GitHub 收件详情"; $("ops-detail-id").textContent = r.delivery_id; $("ops-detail-body").replaceChildren(el("pre", { className: "ops-json", text: JSON.stringify(d, null, 2) })); dlg("ops-detail").showModal(); } catch (e) { fail(e); } } })]),
      el("td", { text: `${r.repository} ${r.event}${r.action ? "." + r.action : ""}` }),
      el("td", {}, [pill((GITHUB_STATE_LABEL[r.state] || [r.state, "neutral"])[0], (GITHUB_STATE_LABEL[r.state] || ["", "neutral"])[1])]),
      el("td", {}, [pill(r.outcome ? (GITHUB_OUTCOME_LABEL[r.outcome] || r.outcome) : "未结算", r.outcome ? (GITHUB_OUTCOME_TONE[r.outcome] || "neutral") : "neutral")]),
    ])))])]),
  ]);
  paginateChildren(card.querySelector("tbody")!, { key: "github-receipts" });
  return card;
}
export async function loadSources() {
  const view = await readApi(G.sources, "GET", "/admin/event-sources"); state.sources = view; renderOpsSummary(); const box = $("sources"); clear(box);
  if (!view.sources.length) { box.append(el("div", { className: "muted", text: "没有事件来源" })); paginateChildren(box); return; }
  for (const src of view.sources) {
    if (src.id === "github") { box.append(renderGitHub(src, view.github)); continue; }
    const s = src.settings, q = s.quietHours || { start: "", end: "" }, comma = (v: string) => [...new Set(v.split(/[,，]/).map(x => x.trim()).filter(Boolean))];
    const runs = view.runs.filter(r => r.source === src.id);
    const problems = [src.paused ? SOURCE_PAUSE_LABEL[src.pauseReason || ""] || src.pauseReason : null, src.failures ? "连续拉取失败 " + src.failures + " 次" : null, src.lastErrorCode ? "最近错误 " + src.lastErrorCode : null].filter(Boolean);
    const f = { intervalS: el("input", { type: "number", value: s.intervalS }) as HTMLInputElement, mergeWindowS: el("input", { type: "number", value: s.mergeWindowS }) as HTMLInputElement, budgetPerHour: el("input", { type: "number", value: s.budgetPerHour }) as HTMLInputElement, requireLabels: el("input", { type: "text", value: s.filters.requireLabels.join(", ") }) as HTMLInputElement, excludeLabels: el("input", { type: "text", value: s.filters.excludeLabels.join(", ") }) as HTMLInputElement, excludeSenders: el("input", { type: "text", value: s.filters.excludeSenders.join(", ") }) as HTMLInputElement, quietStart: el("input", { type: "time", value: q.start }) as HTMLInputElement, quietEnd: el("input", { type: "time", value: q.end }) as HTMLInputElement };
    const card = el("div", { className: "source" }, [
      el("div", { className: "source-head" }, [el("strong", { text: src.id === "outlook" ? "Outlook" : src.id === "gmail" ? "Gmail" : src.id === "mailbox" ? "Joule 邮箱" : src.id }), pill(src.paused ? "已暂停" : src.degraded ? "降级" : "正常", src.paused ? "warn" : src.degraded ? "bad" : "ok"), pill(src.configured ? "凭据已配置" : "未配置凭据", src.configured ? "ok" : "neutral"), el("div", { className: "grow" }), el("button", { className: "btn compact", type: "button", text: src.paused ? "恢复" : "暂停", onclick: () => void api("POST", `/admin/event-sources/${encodeURIComponent(src.id)}/${src.paused ? "resume" : "pause"}`).then(() => { notice("已更新"); void loadSources(); }, fail) })]),
      el("div", { className: "source-kpis" }, [
        el("div", { className: "source-kpi" }, [el("span", { className: "muted small", text: "本小时预算" }), el("strong", { text: `${src.budget.used} / ${src.budget.perHour}` })]),
        el("div", { className: "source-kpi" }, [el("span", { className: "muted small", text: "当前积压" }), el("strong", { text: src.held })]),
        el("div", { className: "source-kpi" }, [el("span", { className: "muted small", text: "上次轮询 / 游标" }), el("strong", { text: `${bjTime(src.lastPollAt)} · ${src.cursor ? "游标已建立" : "无游标"}` })]),
        ...(src.id === "gmail" ? [el("div", { className: "source-kpi" }, [el("span", { className: "muted small", text: "Pub/Sub Watch" }), el("strong", { text: !view.watch.topic ? "未配置" : view.watch.expiration ? "到期 " + bjTime(view.watch.expiration) : "未建立" })])] : []),
      ]),
      src.id === "outlook" ? el("div", { className: "row" }, [el("button", { type: "button", className: "btn", text: view.outlook?.address ? "重新授权 Outlook" : "连接 Outlook", onclick: async () => { try { const link = await readApi(G.anyRec, "POST", "/admin/outlook/start"); if (!isStr(link.url)) return; const u = new URL(link.url), st = u.searchParams.get("state"); if (u.origin !== "https://login.microsoftonline.com" || !st) throw new Error("outlook_state"); sessionStorage.setItem("joule-outlook-state", st); location.assign(link.url); } catch (e) { fail(e); } } }), el("span", { className: "muted small", text: view.outlook?.reauth ? "授权已失效" : view.outlook?.address ? "发件地址 " + view.outlook.address : "未连接" })]) : null,
      problems.length ? el("div", { className: "source-alert", text: problems.join(" · ") }) : null,
      el("details", {}, [el("summary", { text: "过滤与拉取设置" }), el("div", { className: "stack flat-stack", style: "padding-top:10px" }, [el("div", { className: "source-form-grid" }, [f.intervalS, f.mergeWindowS, f.budgetPerHour].map((n, i) => el("label", { className: "field" }, [el("span", { text: ["轮询秒", "合并秒", "小时预算"][i] }), n]))), el("div", { className: "source-form-grid" }, [f.requireLabels, f.excludeLabels, f.excludeSenders].map((n, i) => el("label", { className: "field" }, [el("span", { text: ["必含标签", "排除标签", "排除发件人"][i] }), n]))), el("div", { className: "source-form-grid" }, [f.quietStart, f.quietEnd].map((n, i) => el("label", { className: "field" }, [el("span", { text: ["安静开始", "安静结束"][i] }), n]))), el("button", { className: "btn primary", type: "button", text: "保存设置", onclick: () => void api("PUT", `/admin/event-sources/${encodeURIComponent(src.id)}/settings`, { intervalS: Number(f.intervalS.value), mergeWindowS: Number(f.mergeWindowS.value), budgetPerHour: Number(f.budgetPerHour.value), filters: { requireLabels: comma(f.requireLabels.value), excludeLabels: comma(f.excludeLabels.value), excludeSenders: comma(f.excludeSenders.value) }, ...(f.quietStart.value || f.quietEnd.value ? { quietHours: { start: f.quietStart.value, end: f.quietEnd.value } } : {}) }).then(() => { notice("已保存"); void loadSources(); }, fail) })])]),
      runs.length ? el("div", { className: "scroll" }, [el("table", {}, [
        el("thead", {}, [el("tr", {}, ["投递时间", "事件数", "状态", "结束"].map(text => el("th", { text })))]),
        el("tbody", {}, runs.map(run => {
          const tone = SOURCE_RUN[run.status] || [run.status, "neutral"];
          return el("tr", {}, [el("td", { className: "mono", text: bjTime(run.deliveredAt) }), el("td", { className: "mono", text: run.events }), el("td", {}, [pill(tone[0], tone[1])]), el("td", { className: "mono", text: bjTime(run.endedAt) })]);
        })),
      ])]) : el("div", { className: "muted small", text: "还没有投递记录" }),
    ]);
    const body = card.querySelector("tbody"); if (body) paginateChildren(body, { key: "source-runs:" + src.id });
    box.append(card);
  }
  paginateChildren(box);
}
export function takeOutlookCallback() {
  const q = new URLSearchParams(location.hash.slice(1)); if (!q.has("state") || (!q.has("code") && !q.has("error"))) return;
  history.replaceState(null, "", location.pathname); let expected: string | null = null; try { expected = sessionStorage.getItem("joule-outlook-state"); sessionStorage.removeItem("joule-outlook-state"); } catch {}
  return async () => { if (!readToken() || !expected || q.get("state") !== expected || q.has("error") || !q.get("code")) { show("Outlook 授权未完成。", "error"); return; } const res = await readApi(G.anyRec, "POST", "/admin/outlook/complete", { state: expected, code: q.get("code") }); runtimeHooks.consoleView?.("operations", "ops-sources"); await loadSources(); notice("Outlook 已连接：" + res.address); };
}

export async function loadEvents() {
  const version = ++state.eventsVersion, epoch = cs.epoch, p = new URLSearchParams({ limit: String(ADMIN_PAGE_SIZE), thread: state.eventThread });
  if (state.eventKind) p.set("kind", state.eventKind); if (state.eventResult) p.set("result", state.eventResult); if (state.before !== undefined) p.set("before", String(state.before));
  state.expandedEvents.clear(); $("events").replaceChildren(el("tr", {}, [el("td", { colspan: 4, className: "muted", text: "正在载入…" })]));
  const page = await readApi(G.events, "GET", "/admin/events?" + p); if (version !== state.eventsVersion || epoch !== cs.epoch) return;
  state.next = page.next;
  const draw = () => {
    const body = $("events"); clear(body);
    if (!page.events.length) { body.append(el("tr", {}, [el("td", { colspan: 4, className: "muted", text: "没有符合条件的事件" })])); return; }
    page.events.forEach((ev, idx) => {
      const key = ev.id !== undefined ? String(ev.id) : `${idx}:${ev.at}:${ev.kind}`, exp = state.expandedEvents.has(key);
      body.append(el("tr", {}, [el("td", { className: "mono", text: time(ev.at) }), el("td", {}, [el("span", { className: "pill neutral", text: EVENT_KIND_LABEL[ev.kind] || ev.kind })]), el("td", { className: "mono cell-text", text: JSON.stringify(ev.detail).slice(0, 140) }), el("td", {}, [el("button", { className: "link-btn small", type: "button", text: exp ? "收起" : "详情", onclick: () => { if (exp) state.expandedEvents.delete(key); else state.expandedEvents.add(key); draw(); } })])]));
      if (exp) body.append(el("tr", { className: "ops-detail-row" }, [el("td", { colspan: 4 }, [el("pre", { className: "ops-json", text: JSON.stringify(ev.detail, null, 2) })])]));
    });
  };
  draw(); btn("ev-prev").disabled = state.history.length === 0; btn("ev-next").disabled = page.next === undefined;
  $("events-meta").textContent = `第 ${state.history.length + 1} 页 · 每页 ${ADMIN_PAGE_SIZE} 条`;
}
function renderKinds() {
  const box = $("event-kinds"); clear(box);
  for (const k of EVENT_KINDS) box.append(el("button", { className: "chip" + (k === state.eventKind ? " on" : ""), type: "button", text: k ? (EVENT_KIND_LABEL[k] || k) : "全部", onclick: () => { state.eventKind = k; renderKinds(); state.before = undefined; state.history = []; void loadEvents().catch(fail); } }));
  const more = el("select", { "aria-label": "更多类型", onchange: () => { state.eventKind = more.value; renderKinds(); state.before = undefined; state.history = []; void loadEvents().catch(fail); } }, [el("option", { value: "", text: "更多类型…" }), ...MORE_KINDS.map(k => el("option", { value: k, text: EVENT_KIND_LABEL[k] || k }))]) as HTMLSelectElement;
  more.value = MORE_KINDS.includes(state.eventKind) ? state.eventKind : ""; box.append(more);
}

const resetMailDraft = () => { mailReply = undefined; mailPend = undefined; frm("mail-send").reset(); det("mail-compose").open = false; };
async function listMail(older = false) {
  const addr = sel("mail-address").value; if (!older) { $("mail-list").replaceChildren(); $("mail-detail").replaceChildren(); $("mail-more").hidden = true; mailNext = null; }
  if (!addr) return;
  const q = new URLSearchParams({ mailbox: addr }); if (older && mailNext) q.set("before", String(mailNext));
  const page = await readApi(G.mailPage, "GET", "/admin/mail/messages?" + q);
  if (!older && !page.messages.length) $("mail-list").textContent = "暂无邮件";
  for (const m of page.messages) $("mail-list").append(el("button", { type: "button", className: "btn", text: [bjTime(m.at), MAIL_ST[m.status] || m.status, m.status === "received" ? m.sender : m.recipient, m.subject || "（无主题）"].join(" · "), onclick: async () => { try {
    const d: MailDetail = await readApi(G.mailDetail, "GET", "/admin/mail/messages/" + m.id);
    const acts = [el("button", { type: "button", className: "btn", text: "下载邮件原件（.eml）", onclick: () => void adminDownload(`/admin/mail/messages/${m.id}/raw`, m.id + ".eml").catch(fail) })];
    if (d.message.status === "received" && d.message.replyTo) acts.push(el("button", { type: "button", className: "btn", text: "回复来信", onclick: () => { mailReply = { id: m.id, to: d.message.replyTo }; inp("mail-to").value = d.message.replyTo; inp("mail-subject").value = "Re: " + d.message.subject; det("mail-compose").open = true; area("mail-text").focus(); } }));
    $("mail-detail").replaceChildren(el("h3", { text: d.message.subject || "（无主题）" }), el("p", { text: `${d.message.sender} → ${d.message.recipient}` }), ...(d.attachments.length ? [el("div", { className: "row" }, [el("span", { className: "muted small", text: "附件：" }), ...d.attachments.map(a => el("span", { className: "pill neutral mono", text: a }))])] : []), el("pre", { className: "profile-text", text: d.text }), el("div", { className: "row" }, acts));
  } catch (e) { fail(e); } } }));
  mailNext = page.next; $("mail-more").hidden = !mailNext;
}
export async function loadMail(select?: string) {
  const data = await readApi(G.mailSettings, "GET", "/admin/mailboxes");
  $("mail-domain").textContent = data.domain ? "@" + data.domain : ""; btn("mail-create-button").disabled = !data.configured; $("mail-state").textContent = data.configured ? "" : "请先配置邮件域名与路由令牌。";
  const old = sel("mail-address").value; sel("mail-address").replaceChildren(...data.addresses.map(a => el("option", { value: a, text: a })));
  if (data.addresses.includes(select ?? old)) sel("mail-address").value = select ?? old;
  if (sel("mail-address").value !== old) resetMailDraft();
  $("mail-inbox").hidden = !data.addresses.length; det("mail-create-disclosure").open = !data.addresses.length; await listMail();
}
export function initMemoryOps() {
  if (boundDoc === document) return; boundDoc = document;
  for (const id of ["mem-status", "mem-domain", "mem-visibility"]) $(id).addEventListener("change", () => { mm.page = 1; void loadMemory(); });
  $("mem-prev").addEventListener("click", () => { mm.page = Math.max(1, mm.page - 1); void loadMemory(); }); $("mem-next").addEventListener("click", () => { mm.page++; void loadMemory(); });
  $("mem-consolidate").addEventListener("click", async () => { try { const r = await readApi(G.mindConsolidate, "POST", "/admin/mind/consolidate", {}); notice(formatConsolidateNotice(r)); await loadMemory(); } catch (e) { fail(e); } });
  $("mem-refresh").addEventListener("click", () => void loadMemory()); $("mem-add").addEventListener("click", () => memoryEditor());
  for (const ev of ["click", "cancel", "close"] as const) (ev === "click" ? $("memory-detail-close") : $("memory-detail")).addEventListener(ev, () => { if (ev === "click") dlg("memory-detail").close(); mm.version++; });
  $("mem-q").addEventListener("keydown", e => { if (e.key === "Enter") { state.memoryQuery = inp("mem-q").value.trim(); void loadMemory(); } });
  $("skill-save").addEventListener("click", async () => { const md = area("skill-md").value, front = /^---\r?\n([\s\S]*?)^---/m.exec(md), name = front && front.index === 0 ? /^name:\s*["']?([^"'\r\n]*?)["']?\s*$/m.exec(front[1]!)?.[1] : ""; if (!name) { show("SKILL.md 开头需要 name", "error"); return; } try { await api("PUT", "/admin/skills/" + encodeURIComponent(name), { markdown: md }); notice("技能已保存"); void loadSkills(); } catch (e) { fail(e); } });
  $("skill-new").addEventListener("click", () => { area("skill-md").value = ""; $("skill-meta").textContent = ""; det("skill-editor").open = true; area("skill-md").focus(); });
  $("skill-runtime-refresh").addEventListener("click", () => void loadSkillRuntime());
  $("ev-thread").addEventListener("change", () => { state.eventThread = sel("ev-thread").value; state.before = undefined; state.history = []; void loadEvents().catch(fail); });
  $("ev-result").addEventListener("change", () => { state.eventResult = sel("ev-result").value; state.before = undefined; state.history = []; void loadEvents().catch(fail); });
  $("ev-refresh").addEventListener("click", () => void loadEvents().catch(fail)); $("ev-prev").addEventListener("click", () => { state.before = state.history.pop(); void loadEvents().catch(fail); });
  $("ev-next").addEventListener("click", () => { if (state.next !== undefined) { state.history.push(state.before); state.before = state.next; void loadEvents().catch(fail); } });
  $("ops-refresh").addEventListener("click", () => void Promise.all([loadSchedules(), loadSources(), loadEvents()]).catch(fail));
  $("schedule-new").addEventListener("click", () => openScheduleDialog());
  $("schedule-search").addEventListener("input", () => { state.scheduleQuery = inp("schedule-search").value; renderSchedules(state.schedules); });
  $("schedule-dialog-close").addEventListener("click", () => dlg("schedule-dialog").close()); $("sched-cancel").addEventListener("click", () => dlg("schedule-dialog").close()); $("ops-detail-close").addEventListener("click", () => dlg("ops-detail").close());
  for (const id of ["sched-kind", "sched-time", "sched-monthday", "sched-interval", "sched-at", "sched-rrule", "sched-lunar-year", "sched-lunar-month", "sched-lunar-day", "sched-lunar-leap", "sched-lunar-isleap"]) { $(id).addEventListener("input", syncScheduleDialogRule); $(id).addEventListener("change", syncScheduleDialogRule); }
  $("sched-weekdays").addEventListener("change", syncScheduleDialogRule);
  $("schedule-form").addEventListener("submit", async e => {
    e.preventDefault(); const name = inp("sched-name").value.trim(), prompt = area("sched-prompt").value.trim(), conversation = sel("sched-conv").value || "owner", mode = sel("sched-kind").value as SchedulePresetMode; let rule: Schedule["rule"];
    if (mode === "at") { const at = parseBeijingInputToUtc(inp("sched-at").value); if (at === null) { $("sched-error").textContent = "时间无效"; $("sched-error").hidden = false; return; } rule = { kind: "at", at }; }
    else if (isLunarMode(mode)) {
      const parsed = readLunarRuleFromDialog(mode);
      if (!parsed) { $("sched-error").textContent = "规则无效"; $("sched-error").hidden = false; return; }
      try { validateLunarRule(parsed); if (nextLunarFireAt(parsed, Date.now()) === null) throw new Error("规则必须包含未来的触发时刻"); }
      catch (err) { $("sched-error").textContent = err instanceof Error ? err.message : "农历规则无效"; $("sched-error").hidden = false; return; }
      rule = parsed;
    } else { const rrule = buildRruleFromPreset({ mode, time: inp("sched-time").value, days: [...$("sched-weekdays").querySelectorAll<HTMLInputElement>("input:checked")].map(b => b.value as WeekdayCode), monthDay: Number(inp("sched-monthday").value), intervalMinutes: Number(inp("sched-interval").value), custom: inp("sched-rrule").value }); if (!rrule) { $("sched-error").textContent = "规则无效"; $("sched-error").hidden = false; return; } rule = { kind: "rrule", rrule, dtstart: Date.now() }; }
    try { if (state.editingScheduleId) await api("PUT", "/admin/schedules/" + encodeURIComponent(state.editingScheduleId), { name, prompt, rule }); else await api("POST", "/admin/schedules", { name, prompt, conversation, rule }); dlg("schedule-dialog").close(); notice("定时任务已保存"); await loadSchedules(); }
    catch (err) { $("sched-error").textContent = describe(err); $("sched-error").hidden = false; }
  });
  $("mail-create").addEventListener("submit", async e => { e.preventDefault(); try { const r = await readApi(G.anyRec, "POST", "/admin/mailboxes", { local: inp("mail-local").value.trim().toLowerCase() }); if (isStr(r.address)) { await loadMail(r.address); $("mail-state").textContent = "邮箱已就绪 · " + r.address; } } catch (err) { fail(err); } });
  $("mail-send").addEventListener("submit", async e => { e.preventDefault(); const draft = { from: sel("mail-address").value, to: inp("mail-to").value.trim(), subject: inp("mail-subject").value, text: area("mail-text").value, replyToId: mailReply?.to.toLowerCase() === inp("mail-to").value.trim().toLowerCase() ? mailReply.id : undefined }, sig = JSON.stringify(draft); if (mailPend?.sig !== sig) mailPend = { key: crypto.randomUUID(), sig }; try { const sent: MailSummary = await readApi(G.mailSummary, "POST", "/admin/mail/send", { ...draft, idempotencyKey: mailPend.key }); if (sent.status === "sent") resetMailDraft(); await listMail(); $("mail-state").textContent = MAIL_ST[sent.status] || sent.status; } catch (err) { fail(err); } });
  $("mail-address").addEventListener("change", () => { resetMailDraft(); void listMail().catch(fail); }); $("mail-refresh").addEventListener("click", () => void loadMail().catch(fail)); $("mail-more").addEventListener("click", () => void listMail(true).catch(fail));
  renderKinds();
}
Object.assign(runtimeHooks, { loadSkills, loadEvents, loadSchedules, loadSources, resetMemory });
