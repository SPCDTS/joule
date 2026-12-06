import * as C from "./app-contracts";
import { Check } from "typebox/value";
import type { Static } from "typebox";
import { api, ApiError, readApi } from "./api";
import { runtimeHooks } from "./console-hooks";
import { $, clear, el, pill } from "./dom";
import { paginateChildren } from "./pagination";
import { state } from "./state";
import { MODEL_REASONS, fail, notice, parseList, refreshDiagnostic, show, time } from "./ui-utils";

const CODEX_STATUS: Record<string, string> = {
  catalog_pending: "已授权，目录待恢复",
  logged_out: "未登录",
  ready: "凭据有效",
  refresh_due: "到期待刷新",
  refresh_failed: "刷新失败",
  reauth_required: "需要重新授权",
};
const listText = (values: string[]) => values.join(", ");

export async function loadSettings() {
  const snapshot = await readApi(C.Settings, "GET", "/admin/settings");
  renderSettings(snapshot);
}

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
    runtimeHooks.refresh?.();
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
    runtimeHooks.refresh?.();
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
    runtimeHooks.refresh?.();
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
    runtimeHooks.refresh?.();
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) loadModel().catch(fail);
    fail(error);
  }
}

async function codexStart() {
  try {
    const accountId = $("codex-accounts").value;
    const result = await readApi(C.TicketResult, "POST", "/admin/model/oauth/codex/start", accountId ? { accountId } : {});
    $("codex-ticket").value = result.ticket;
    $("codex-command").value = "node ./chatgpt-login.mjs " + location.origin;
    $("codex-pending").hidden = false;
    notice("配对码已生成，请运行本机授权助手");
  } catch (error) { fail(error); }
}

async function codexRefresh() {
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

async function codexLogout() {
  if (!window.confirm("确认登出当前 ChatGPT / Codex 账号？登出后依赖 Codex 的模型会立即不可用。")) return;
  try {
    const result = await readApi(C.RevokedResult, "POST", "/admin/model/oauth/codex/logout");
    notice(result.revoked ? "ChatGPT 已登出" : "已在本应用登出，但未确认远端撤销，请到 ChatGPT 设置中断开授权");
  } catch (error) { fail(error); }
  loadModel().catch(fail);
  runtimeHooks.refresh?.();
}

export async function loadSkills() {
  renderSkills((await readApi(C.Skills, "GET", "/admin/skills")).skills);
}

function renderSkills(skills: C.Skills) {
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

function skillName(markdown: string) {
  const front = /^---\r?\n([\s\S]*?)^---/m.exec(markdown);
  const name = front && front.index === 0 ? /^name:\s*["']?([^"'\r\n]*?)["']?\s*$/m.exec(front[1]) : null;
  return name ? name[1] : "";
}

async function saveSkill() {
  const markdown = $("skill-md").value, name = skillName(markdown);
  if (!name) { show("SKILL.md 开头的 frontmatter 里需要 name", "error"); return; }
  try {
    await api("PUT", "/admin/skills/" + encodeURIComponent(name), { markdown });
    $("skill-meta").textContent = "正在编辑 " + name;
    notice("技能 " + name + " 已保存，各会话最迟 60 秒后看到");
  } catch (error) { fail(error); }
  loadSkills().catch(fail);
}

async function editSkill(name: string) {
  try {
    const skill = await readApi(C.Skill, "GET", "/admin/skills/" + encodeURIComponent(name));
    $("skill-md").value = skill.body;
    $("skill-meta").textContent = "正在编辑 " + name + (Object.keys(skill.files).length ? " · 附件保留不变" : "");
    $("skill-editor").open = true;
    $("skill-md").focus();
  } catch (error) { fail(error); }
}

async function toggleSkill(name: string, enabled: boolean) {
  try {
    await api("POST", "/admin/skills/" + encodeURIComponent(name) + "/" + (enabled ? "enable" : "disable"));
    notice("技能 " + name + (enabled ? " 已启用" : " 已停用"));
  } catch (error) { fail(error); }
  loadSkills().catch(fail);
}

function armSkill(name: string) {
  state.armedSkill = name;
  renderSkills(state.skills);
  setTimeout(() => { if (state.armedSkill === name) { state.armedSkill = null; renderSkills(state.skills); } }, 5000);
}

async function deleteSkill(name: string) {
  state.armedSkill = null;
  try {
    await api("DELETE", "/admin/skills/" + encodeURIComponent(name));
    notice("已删除技能 " + name);
  } catch (error) { fail(error); }
  loadSkills().catch(fail);
}

export function bindSettingsModel(): void {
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
  $("codex-copy").addEventListener("click", () => {
    navigator.clipboard.writeText($("codex-ticket").value).then(() => notice("已复制"), () => show("复制失败，请手动选择链接", "error"));
  });
  $("skill-save").addEventListener("click", saveSkill);
  $("skill-new").addEventListener("click", () => { $("skill-md").value = ""; $("skill-meta").textContent = ""; $("skill-editor").open = true; $("skill-md").focus(); });
}

Object.assign(runtimeHooks, { loadSettings, loadModel, loadSkills });
