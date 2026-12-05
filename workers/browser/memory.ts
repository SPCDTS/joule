import { runtimeHooks } from "./console-hooks";
import { $, el, fail, notice, state, time } from "./app";
import { input, pill } from "./dom";
import { api, ApiError, readApi } from "./api";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import * as C from "./app-contracts";
import { MemoryEditorSchema } from "../src/memory/types";
import { parseMemoryTime, formatBeijingTime } from "../src/memory/time";
import { ADMIN_PAGE_SIZE } from "../src/admin/pagination";

type Row = Static<typeof C.MemoryRow>;
const kinds: Record<string, string> = { fact: "事实", preference: "偏好", rule: "要求", commitment: "承诺 / 待办", episode: "经历" };
const statuses: Record<string, string> = { active: "活跃", superseded: "已替代", retired: "已归档", orphaned: "来源已撤回", forgotten: "已遗忘" };
const outcomes: Record<string, string> = { synthesized: "已自动合并更新画像", below_threshold: "有效条目不足，未更新画像", unchanged: "依据未变化，无需更新画像", timeout: "模型超时，请稍后重试", model_error: "模型调用失败，请稍后重试", invalid_json: "模型返回格式无效，未应用修改", oversize: "画像超过长度限制，未应用修改", secret: "内容未通过凭据检查，未应用修改", changed: "生成期间画像发生变化，请重试", skipped: "没有需要整理的记忆", ok: "整理已完成" };
const ConsolidateResult = Type.Object({ status: Type.String(), profile: Type.Optional(Type.String()) });
export const mm = { page: 1, key: "", total: 0, version: 0, loadVersion: 0 };
const drafts = new Map<string, { text: string; revision: string }>();
let sessionVersion = 0, editing: { ns: string; revision: string } | null = null;
const query = (ns: string) => "?ns=" + encodeURIComponent(ns), humanScope = (ns: string) => state.overview?.threads.find(t => t.key === ns)?.name || (ns === "owner" ? "主人会话" : ns), dateText = (v: number | null | undefined) => v == null ? "未设置" : time(v * 1000);
function validity(row: Row) {
  if (row.status !== "active") return statuses[row.status] || row.status;
  if (row.kind === "commitment" && row.done_at != null) return "已完成";
  const now = Date.now() / 1000;
  return row.kind !== "episode" && row.until != null && row.until <= now ? "已过期" : row.since != null && row.since > now ? "尚未生效" : row.kind === "commitment" && row.due_at != null && row.due_at < now ? "承诺已逾期" : "当前有效";
}
function keepDraft() { if (editing) drafts.set(editing.ns, { text: $("profile-edit").value, revision: editing.revision }); }
function profileEdit(enabled: boolean) {
  if (!enabled) keepDraft();
  editing = enabled && state.profile ? { ns: state.memoryNs, revision: drafts.get(state.memoryNs)?.revision ?? state.profile.revision } : null;
  if (editing) $("profile-disclosure").open = true;
  $("profile-edit").hidden = !editing; $("profile-save").hidden = !editing; $("profile-text").hidden = !!editing;
  $("profile-toggle").textContent = editing ? "收起草稿" : "编辑画像";
  if (editing) $("profile-edit").value = drafts.get(editing.ns)?.text ?? state.profile?.text ?? "";
}
export function resetMemory() {
  sessionVersion++; profileEdit(false); mm.loadVersion++; mm.version++; mm.key = ""; drafts.clear();
  $("profile-edit").value = ""; $("profile-text").textContent = ""; $("profile-preview").textContent = ""; $("profile-disclosure").open = false; $("memory-detail").close(); state.memoryView = null; state.profile = null;
}
async function actRow(ns: string, method: string, path: string, data: unknown, done: string) {
  try { await api(method, path + query(ns), data); notice(done); if (ns === state.memoryNs) await loadMemory(); } catch (e) { fail(e); }
}
export async function loadMemory() {
  const ns = state.memoryNs, p = new URLSearchParams({ ns, q: state.memoryQuery, status: $("mem-status").value });
  if (input("mem-kind").value) p.set("kind", input("mem-kind").value);
  const key = p.toString(); if (key !== mm.key) { mm.page = 1; mm.key = key; }
  const page = mm.page, version = ++mm.loadVersion; p.set("page", String(page)); p.set("limit", String(ADMIN_PAGE_SIZE));
  $("mem-title").textContent = "记忆 · " + humanScope(ns); $("mem-meta").textContent = "正在载入…"; $("memories").replaceChildren();
  $("mem-prev").disabled = true; $("mem-next").disabled = true; $("profile-toggle").disabled = true;
  try {
    const list = await readApi(C.MemoryList, "GET", "/admin/memory/list?" + p);
    if (version !== mm.loadVersion || ns !== state.memoryNs) return;
    mm.total = list.total; state.memoryView = { profile: list.profile, memories: list.items }; state.profile = list.profile;
    $("mem-meta").textContent = "共 " + list.total + " 条"; $("mem-page").textContent = "第 " + page + " 页 · 共 " + list.total + " 条";
    $("mem-prev").disabled = page <= 1; $("mem-next").disabled = page * ADMIN_PAGE_SIZE >= list.total; $("profile-toggle").disabled = false;
    $("profile-meta").textContent = list.profile.text ? "每轮使用 · " + new TextEncoder().encode(list.profile.text).byteLength + " / 4096 字节" : "未创建";
    $("profile-preview").textContent = list.profile.text ? list.profile.text.replace(/\s+/g, " ").trim().slice(0, 80) : "暂无画像，点击展开或编辑";
    $("profile-text").textContent = list.profile.text || "保存长期偏好与要求，或点击「整理与合成画像」自动生成。";
    if (!list.items.length) { $("memories").append(el("tr", {}, [el("td", { colspan: 5, text: "没有匹配的记忆。可调整筛选，或新增一条记忆。", className: "muted" })])); return; }
    $("memories").replaceChildren(...list.items.map(row => el("tr", {}, [
      el("td", { text: "#" + row.id }), el("td", {}, [pill(kinds[row.kind] || row.kind, "neutral")]),
      el("td", { className: "cell-text" }, [el("div", { text: row.text }), el("div", { className: "muted small", text: row.subject ? "对象：" + row.subject : "未指定对象" })]),
      el("td", {}, [el("div", { text: row.author === "extractor" ? "自动抽取" : "显式记录" }), el("div", { className: "small muted", text: validity(row) }), el("div", { className: "small muted", text: dateText(row.updated_at) })]),
      el("td", {}, [el("div", { className: "row-actions" }, row.status === "active" ? [
        el("button", { className: "btn compact", text: "编辑", onclick: () => memoryEditor(ns, row) }),
        ...(row.kind === "commitment" && row.done_at == null ? [el("button", { className: "btn compact", text: "完成", onclick: () => void actRow(ns, "PUT", "/admin/memory/" + row.id, { text: row.text, kind: row.kind, done_at: Math.floor(Date.now() / 1000) }, "承诺已完成") })] : []),
        el("button", { className: "btn compact danger", text: "遗忘", onclick: () => { if (confirm("遗忘这条记忆？")) void actRow(ns, "DELETE", "/admin/memory/" + row.id, undefined, "已遗忘记忆 #" + row.id); } }),
      ] : row.status === "forgotten" ? [el("button", { className: "btn compact", text: "恢复", onclick: () => void actRow(ns, "POST", "/admin/memory/" + row.id + "/restore", {}, "记忆已恢复") })] : [])]),
    ])));
  } catch (error) { if (version === mm.loadVersion) { $("mem-meta").textContent = "载入失败，请刷新重试"; fail(error); } }
}
export function memoryEditor(ns: string, row?: Row) {
  const version = ++mm.version, form = el("form", { className: "memory-edit-grid" }), fields = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();
  const field = (n: string, l: string, node: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, full = false) => { fields.set(n, node); node.setAttribute("aria-label", l); form.append(el("label", { className: "field" + (full ? " full" : "") }, [el("span", { text: l }), node])); };
  const text = el("textarea", { maxlength: 500, required: true }); text.value = row?.text ?? ""; field("text", "记忆内容", text, true);
  const allowedKinds = Object.entries(kinds).filter(([k]) => k !== "commitment" || row?.kind === "commitment");
  const kind = el("select", {}, allowedKinds.map(([k, l]) => el("option", { value: k, text: l }))); kind.value = row?.kind ?? "fact"; field("kind", "类型", kind);
  field("subject", "对象", el("input", { type: "text", maxlength: 40, value: row?.subject ?? "", placeholder: "self、qq:账号或对象名称" }));
  for (const [n, l] of [["since", "生效 / 发生时间"], ["until", "失效时间"], ["due_at", "承诺截止时间"], ["done_at", "承诺完成时间"]] as const) {
    field(n, l, el("input", { type: "text", placeholder: "YYYY-MM-DD HH:mm（北京时间）", value: row?.[n] == null ? "" : formatBeijingTime(row[n] * 1000) }));
  }
  const syncDates = () => { for (const n of ["due_at", "done_at"]) fields.get(n)!.disabled = kind.value !== "commitment"; }; kind.addEventListener("change", syncDates); syncDates();
  const result = el("p", { className: "full muted small", role: "status", text: "所有时间均为北京时间。" }), save = el("button", { type: "submit", className: "btn primary", text: "保存记忆" });
  form.append(result, save);
  form.addEventListener("submit", async e => {
    e.preventDefault(); if (save.disabled) return;
    try {
      const entry: Record<string, unknown> = { text: text.value.trim(), kind: kind.value, subject: fields.get("subject")!.value.trim() || null };
      for (const n of ["since", "until", "due_at", "done_at"]) { const f = fields.get(n)!; entry[n] = f.disabled || !f.value.trim() ? null : parseMemoryTime(f.value.trim()); }
      if (!Check(MemoryEditorSchema, entry)) throw new Error("请检查记忆内容、类型和日期。");
      save.disabled = true; await api(row ? "PUT" : "POST", (row ? "/admin/memory/" + row.id : "/admin/memory/entries") + query(ns), entry);
      notice("记忆已保存"); if (version === mm.version) $("memory-detail").close(); if (ns === state.memoryNs) await loadMemory();
    } catch (error) { result.textContent = error instanceof Error && !(error instanceof ApiError) ? error.message : "保存失败，请检查输入后重试。"; save.disabled = false; }
  });
  $("memory-detail-title").textContent = (row ? "编辑记忆 #" + row.id : "新增记忆") + " · " + humanScope(ns);
  $("memory-detail-body").replaceChildren(form); if (!$("memory-detail").open) $("memory-detail").showModal();
}
async function saveProfile() {
  if (!editing) return;
  const session = sessionVersion, draft = { ...editing, text: $("profile-edit").value }; keepDraft(); $("profile-save").disabled = true;
  try {
    await api("PUT", "/admin/memory/profile", { ns: draft.ns, text: draft.text, expected: draft.revision });
    if (session !== sessionVersion) return;
    drafts.delete(draft.ns); if (editing?.ns === draft.ns) { editing = null; profileEdit(false); } notice("画像已保存"); if (draft.ns === state.memoryNs) await loadMemory();
  } catch (error) {
    if (session !== sessionVersion) return;
    if (error instanceof ApiError && error.status === 409 && Check(C.Profile, error.body?.current)) {
      const cur = error.body.current; drafts.set(draft.ns, { text: draft.text, revision: cur.revision });
      if (draft.ns !== state.memoryNs) return;
      state.profile = cur; $("profile-disclosure").open = true; $("profile-text").hidden = false; $("profile-text").textContent = "当前已保存版本：\n" + cur.text;
      if (editing?.ns === draft.ns) editing.revision = cur.revision; notice("画像已被修改。草稿已保留，请比较当前版本，合并后再保存。");
    } else fail(error);
  } finally { $("profile-save").disabled = false; }
}
export function initMemory() {
  for (const id of ["mem-status", "mem-kind"]) $(id).addEventListener("change", () => { mm.page = 1; void loadMemory(); });
  $("mem-prev").addEventListener("click", () => { mm.page = Math.max(1, mm.page - 1); void loadMemory(); });
  $("mem-next").addEventListener("click", () => { mm.page++; void loadMemory(); });
  $("mem-consolidate").addEventListener("click", async () => {
    const ns = state.memoryNs, btn = $("mem-consolidate"); btn.disabled = true;
    try { const r = await api("POST", "/admin/memory/consolidate" + query(ns), {}); notice(Check(ConsolidateResult, r) ? outcomes[r.profile ?? r.status] ?? "整理已完成" : "整理已完成"); if (ns === state.memoryNs) await loadMemory(); }
    catch (e) { fail(e); } finally { btn.disabled = false; }
  });
  $("mem-refresh").addEventListener("click", () => void loadMemory()); $("mem-add").addEventListener("click", () => memoryEditor(state.memoryNs));
  for (const ev of ["click", "cancel", "close"] as const) (ev === "click" ? $("memory-detail-close") : $("memory-detail")).addEventListener(ev, () => { if (ev === "click") $("memory-detail").close(); mm.version++; });
  $("mem-ns").addEventListener("change", () => { profileEdit(false); mm.version++; $("memory-detail").close(); state.memoryNs = $("mem-ns").value; state.profile = null; $("profile-text").textContent = ""; $("profile-preview").textContent = ""; void loadMemory(); });
  const search = () => { state.memoryQuery = $("mem-q").value.trim(); void loadMemory(); };
  $("mem-q").addEventListener("keydown", e => { if (e.key === "Enter") search(); }); $("mem-q").addEventListener("search", search);
  $("profile-toggle").addEventListener("click", event => { event.preventDefault(); event.stopPropagation(); profileEdit(!editing); });
  $("profile-save").addEventListener("click", event => { event.preventDefault(); event.stopPropagation(); void saveProfile(); });
  $("profile-edit").addEventListener("input", keepDraft);
}
Object.assign(runtimeHooks, { loadMemory, resetMemory });
