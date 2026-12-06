import { api, readApi, readToken } from "./api";
import { $, btn, el, frm, inp, pill } from "./dom";
import { cs } from "./state";
import { G, isCuaBridgeToken, isCuaDeviceId, isNum, isRec, isStr, type CuaDevice, type CuaDirectory } from "./types";
import { bjTime, fail, show } from "./utils";

type PendingCard = { id: string; platform: "mac" | "windows"; ticket: string; expires: number; origin: string; baseline: Set<string>; preScopes: string[]; expired: boolean; timer?: ReturnType<typeof setTimeout> };
type AndroidDraft = { mode: "create" | "edit"; expectedRevision: string; id: string; name: string; url: string; auth: "token" | "oauth"; token: string; scope: string; enabled: boolean };

let dir: CuaDirectory | undefined, seq = 0, pendSeq = 0, filter: "all" | "online" | "offline" | "pending" = "all", query = "";
let setupTimer: ReturnType<typeof setTimeout> | undefined, androidDraft: AndroidDraft | null = null, boundDoc: Document | undefined;
const pendingCards: PendingCard[] = [], drafts = new Map<string, Set<string>>(), capDrafts = new Map<string, Set<string>>();
const renaming = new Set<string>(), busySpaces = new Set<string>(), deleting = new Set<string>();
const testReports = new Map<string, string>(), oauthUrls = new Map<string, string>();
const joinCmd = (p: "mac" | "windows", o: string, t: string) => p === "windows"
  ? `$p = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + '.ps1'); try { Invoke-WebRequest -ErrorAction Stop -UseBasicParsing '${o}/cua/join/windows.ps1' -OutFile $p; & $p '${o}' '${t}' } finally { Remove-Item -LiteralPath $p -ErrorAction SilentlyContinue }`
  : `(p=$(mktemp) || exit 1; trap 'rm -f "$p"' EXIT; curl -fsS '${o}/cua/join/mac.sh' -o "$p" && /bin/bash "$p" '${o}' '${t}')`;

const deviceOnline = (v: CuaDirectory | undefined, d: CuaDevice) => d.id.startsWith("android:") ? !d.missing && d.status === "ready" : Boolean(v?.enabled && v.online && v.available && !d.missing && d.status !== "offline" && d.status !== "disconnected");
function statusPill(v: CuaDirectory | undefined, d: CuaDevice) {
  if (d.id.startsWith("android:")) return d.missing ? pill("已移除", "neutral") : d.status === "disabled" ? pill("已停用", "warn") : d.status === "auth_required" ? pill(d.arc?.auth === "oauth" ? "待 OAuth 授权" : "缺少凭据", "warn") : pill("ARC 直连 · 已就绪", "ok");
  if (!v?.configured) return pill("未配置", "neutral"); if (!v.enabled) return pill("服务停用", "warn"); if (!v.online) return pill("Relay 离线", "bad"); if (d.missing) return pill("目录暂不可用", "neutral");
  return d.status === "offline" || d.status === "disconnected" ? pill("设备离线", "warn") : pill(d.status ? `在线 · ${d.status}` : "在线", "ok");
}
function mergedDevices(v: CuaDirectory | undefined): CuaDevice[] {
  if (!v) return [];
  const valid = v.devices.filter(d => isCuaDeviceId(d.id)).map(d => ({ ...d, defaultName: d.defaultName ?? d.name, missing: false }));
  const known = new Set(valid.map(d => d.id)), missing = new Map<string, string[]>();
  for (const g of v.grants) for (const id of g.spaces) if (!known.has(id)) missing.set(id, [...(missing.get(id) ?? []), g.scope]);
  return [...valid, ...[...missing].map(([id, scopes]) => ({ id, name: id, defaultName: id, os: "", status: "offline", scopes, missing: true }))];
}
function scopeList(selected: Set<string>, saved: Set<string>, allowNew: boolean, isPending: boolean, onChange: (next: Set<string>) => void) {
  const scopes = dir?.threads ?? [];
  return el("div", { className: "cua-session-list" }, scopes.length ? scopes.map(s => {
    const checked = selected.has(s.key), locked = !isPending && !allowNew && !saved.has(s.key);
    const cb = el("input", { type: "checkbox", value: s.key, disabled: locked }) as HTMLInputElement; cb.checked = checked;
    cb.addEventListener("change", () => { const next = new Set(selected); if (cb.checked) next.add(s.key); else next.delete(s.key); onChange(next); });
    return el("label", { className: `cua-session-row${checked ? " is-checked" : ""}${locked ? " is-disabled" : ""}` }, [
      el("div", { className: "cua-session-main" }, [cb, pill(s.key.startsWith("private:") ? "私聊" : "群聊", "neutral"), el("div", { className: "cua-session-text" }, [el("span", { text: s.name || s.key }), el("small", { className: "muted mono", text: s.key })])]),
      isPending ? pill(checked ? "上线后生效" : "未预选", checked ? "ok" : "neutral") : saved.has(s.key) !== checked ? pill(checked ? "待新增" : "待撤销", checked ? "warn" : "bad") : checked ? pill("已保存", "ok") : null,
    ]);
  }) : [el("div", { className: "muted small", text: "暂无可分配的群聊或私聊。" })]);
}
function renderAndroidPanel() {
  const box = $("cua-android-panel"), d = androidDraft;
  if (!d) { box.replaceChildren(); box.hidden = true; return; }
  box.hidden = false;
  const txt = (val: string, ph: string, cb: (v: string) => void, type = "text", ro = false) => el("input", { type, value: val, placeholder: ph, readonly: ro, ...(type === "password" ? { autocomplete: "new-password" } : {}), oninput: (e: Event) => cb((e.target as HTMLInputElement).value) });
  const tokRow = el("div", { className: "row", hidden: d.auth !== "token" }, [el("label", { text: "Bearer Token" }), txt(d.token, d.mode === "edit" ? "留空保留原 Token" : "ARC Bearer Token", v => { d.token = v; }, "password")]);
  const scRow = el("div", { className: "row", hidden: d.auth !== "oauth" }, [el("label", { text: "OAuth Scope" }), txt(d.scope, "OAuth Scope（可留空）", v => { d.scope = v; })]);
  const authSel = el("select", { onchange: () => { d.auth = authSel.value === "oauth" ? "oauth" : "token"; tokRow.hidden = d.auth !== "token"; scRow.hidden = d.auth !== "oauth"; } }, [el("option", { value: "token", text: "Bearer Token" }), el("option", { value: "oauth", text: "OAuth 2.1（CIMD）" })]) as HTMLSelectElement; authSel.value = d.auth;
  const enIn = el("input", { type: "checkbox", checked: d.enabled, onchange: () => { d.enabled = enIn.checked; } }) as HTMLInputElement;
  const form = el("form", { className: "stack" }, [
    el("strong", { text: d.mode === "edit" ? `编辑 Android 设备（${d.id}）` : "添加 Android 设备（原版 ARC）" }),
    el("div", { className: "row" }, [el("label", { text: "设备 ID" }), txt(d.id, "phone-1", v => { d.id = v; }, "text", d.mode === "edit"), el("label", { text: "显示名称" }), txt(d.name, "显示名称（可选）", v => { d.name = v; })]),
    el("div", { className: "row" }, [el("label", { text: "MCP 地址" }), txt(d.url, "https://phone1.example.com/mcp", v => { d.url = v; }, "url"), el("label", { text: "认证方式" }), authSel]),
    tokRow, scRow,
    el("div", { className: "row" }, [el("label", {}, [enIn, el("span", { text: "启用此设备" })]), el("div", { className: "grow" }), el("button", { type: "button", className: "btn compact", text: "取消", onclick: () => { androidDraft = null; renderAll(); } }), el("button", { type: "submit", className: "btn compact primary", text: "保存设备" })]),
  ]);
  form.addEventListener("submit", async e => {
    e.preventDefault(); const id = d.id.trim().toLowerCase(), url = d.url.trim();
    if (!/^(?:android:)?[a-z0-9][a-z0-9-]{0,47}$/.test(id) || !url) { show("请填写有效的设备 ID 与 ARC MCP 地址。", "error"); return; }
    try { await api("PUT", "/admin/cua/android/devices", { id, ...(d.name.trim() ? { name: d.name.trim() } : {}), url, auth: d.auth, ...(d.auth === "token" && d.token.trim() ? { token: d.token.trim() } : {}), ...(d.auth === "oauth" && d.scope.trim() ? { scope: d.scope.trim() } : {}), enabled: d.enabled, expectedRevision: d.expectedRevision }); androidDraft = null; show("Android 设备已保存。", "info"); await loadCuaGrants(); } catch (err) { fail(err); }
  });
  box.replaceChildren(form);
}
function renderDeviceCard(v: CuaDirectory, d: CuaDevice): HTMLElement {
  const saved = new Set(d.scopes), draft = drafts.get(d.id) ?? new Set(saved), allowNew = d.id.startsWith("android:") ? !d.missing && d.status === "ready" : Boolean(v.enabled && v.online && v.available && !d.missing);
  const busy = busySpaces.has(d.id), canRename = !d.missing && (d.id.startsWith("android:") ? !!d.arc?.enabled : v.online && v.available), dirty = [...draft].some(s => !saved.has(s)) || [...saved].some(s => !draft.has(s));
  const renameIn = el("input", { type: "text", value: d.alias ?? "", placeholder: `默认名称 · ${d.defaultName || d.name}`, "data-rename-input": d.id }) as HTMLInputElement;
  const renameRow = renaming.has(d.id) ? el("div", { className: "cua-rename-row" }, [renameIn, el("button", { type: "button", className: "btn compact primary", text: "保存名称", onclick: async () => { try { await api("PUT", "/admin/cua/name", { space: d.id, name: renameIn.value.trim(), expectedName: d.alias ?? "", expectedRevision: v.revision }); renaming.delete(d.id); show("设备名称已更新。", "info"); await loadCuaGrants(); } catch (e) { fail(e); } } }), el("button", { type: "button", className: "btn compact", text: "取消", onclick: () => { renaming.delete(d.id); renderAll(); } })]) : null;
  const arc = d.arc ? el("div", { className: "stack flat-stack" }, [
    el("div", { className: "row" }, [el("span", { className: "muted small mono", text: d.arc.url }), pill(d.arc.auth === "oauth" ? (d.arc.ready ? "OAuth 已授权" : "OAuth 待登录") : (d.arc.credentialSet ? "Bearer Token" : "无 Token"), d.arc.ready ? "ok" : "warn")]),
    el("div", { className: "row" }, [
      el("button", { type: "button", className: "btn compact", text: "测试连接", disabled: busy || !d.arc.ready, onclick: async () => { busySpaces.add(d.id); renderAll(); try { const r = await readApi(G.anyRec, "POST", `/admin/cua/android/devices/${encodeURIComponent(d.id)}/test`); const msg = r.ok && isRec(r.byCap) ? `测试通过：共 ${r.totalTools} 工具（读屏 ${r.byCap.screen} · 交互 ${r.byCap.interaction} · 敏感 ${r.byCap.sensitive}）` : `连接失败：${r.code}`; testReports.set(d.id, msg); show(msg, r.ok ? "info" : "error"); } catch (e) { fail(e); } finally { busySpaces.delete(d.id); renderAll(); } } }),
      d.arc.auth === "oauth" ? el("button", { type: "button", className: "btn compact primary", text: d.arc.ready ? "重新授权 OAuth" : "OAuth 授权", disabled: busy || !d.arc.enabled, onclick: async () => { try { const r = await readApi(G.anyRec, "POST", `/admin/cua/android/devices/${encodeURIComponent(d.id)}/oauth/start`); if (isStr(r.url)) { oauthUrls.set(d.id, r.url); window.open?.(r.url, "_blank", "noopener,noreferrer"); renderAll(); } } catch (e) { fail(e); } } }) : null,
      oauthUrls.get(d.id) ? el("a", { className: "btn compact primary", href: oauthUrls.get(d.id), target: "_blank", rel: "noopener noreferrer", text: "打开 OAuth 授权页" }) : null,
      el("button", { type: "button", className: "btn compact", text: "编辑", onclick: () => { androidDraft = { mode: "edit", expectedRevision: d.arc!.revision, id: d.id, name: d.defaultName || d.name, url: d.arc!.url, auth: d.arc!.auth, token: "", scope: d.arc!.scope ?? "", enabled: d.arc!.enabled }; renderAll(); } }),
      deleting.has(d.id) ? el("button", { type: "button", className: "btn compact danger", text: "确认删除", onclick: async () => { deleting.delete(d.id); try { await api("DELETE", `/admin/cua/android/devices/${encodeURIComponent(d.id)}`, { expectedRevision: d.arc!.revision }); show("已删除 Android 设备", "info"); await loadCuaGrants(); } catch (e) { fail(e); } } }) : el("button", { type: "button", className: "btn compact", text: "删除", onclick: () => { deleting.add(d.id); renderAll(); } }),
    ]),
    testReports.get(d.id) ? el("small", { className: "muted", text: testReports.get(d.id) }) : null,
  ]) : null;
  const capRows = d.id.startsWith("android:") ? [...saved].map(scope => {
    const key = `${d.id}\0${scope}`, prior = v.grants.find(g => g.scope === scope)?.capabilities?.[d.id] ?? [], capSet = capDrafts.get(key) ?? new Set(prior); capDrafts.set(key, capSet);
    const saveBtn = el("button", { type: "button", className: "btn compact primary", text: "保存能力", disabled: busy || (capSet.size === prior.length && prior.every(c => capSet.has(c))), onclick: async () => { busySpaces.add(d.id); renderAll(); try { await readApi(G.cuaGrants, "PUT", "/admin/cua/capabilities", { space: d.id, scope, caps: [...capSet], expectedRevision: v.revision }); capDrafts.delete(key); show("会话能力已更新。", "info"); await loadCuaGrants(); } catch (e) { fail(e); } finally { busySpaces.delete(d.id); renderAll(); } } }) as HTMLButtonElement;
    return el("div", { className: "row", "data-native-scope": scope }, [el("span", { className: "small mono", text: scope }), ...(["screen", "interaction", "sensitive"] as const).map((cap, i) => {
      const cb = el("input", { type: "checkbox", checked: capSet.has(cap), onchange: () => { if (cb.checked) capSet.add(cap); else capSet.delete(cap); saveBtn.disabled = capSet.size === prior.length && prior.every(c => capSet.has(c)); } }) as HTMLInputElement;
      return el("label", {}, [cb, el("span", { text: ["读屏", "常规交互", "敏感操作"][i] })]);
    }), saveBtn]);
  }) : [];
  return el("article", { className: "cua-card", "data-space": d.id }, [
    el("div", { className: "cua-card-head" }, [el("div", { className: "cua-card-title" }, [el("div", { className: "cua-card-meta" }, [d.os ? pill(d.os, "neutral") : null, statusPill(v, d)]), el("div", { className: "cua-card-name" }, [el("strong", { text: d.name })])]), canRename ? el("button", { type: "button", className: "btn compact", text: renaming.has(d.id) ? "收起" : "改名", onclick: () => { if (renaming.has(d.id)) renaming.delete(d.id); else renaming.add(d.id); renderAll(); } }) : null]),
    renameRow,
    el("div", { className: "cua-card-meta" }, [el("span", { className: "muted small mono", text: `Space ID: ${d.id}` }), el("button", { type: "button", className: "btn compact", text: "复制 ID", onclick: () => void navigator.clipboard.writeText(d.id).then(() => show("已复制 ID", "info")) })]),
    arc, scopeList(draft, saved, allowNew, false, next => { if (next.size === saved.size && [...saved].every(k => next.has(k))) drafts.delete(d.id); else drafts.set(d.id, next); renderAll(); }), ...capRows,
    el("div", { className: "cua-card-foot" }, [el("span", { className: "muted small", text: dirty ? "有未保存修改" : "已同步" }), el("div", { className: "row" }, [
      el("button", { type: "button", className: "btn compact", text: "撤销改动", disabled: !dirty || busy, onclick: () => { drafts.delete(d.id); renderAll(); } }),
      el("button", { type: "button", className: "btn compact primary", text: "保存授权", "data-save-device": d.id, disabled: !dirty || busy, onclick: async () => { busySpaces.add(d.id); renderAll(); try { await readApi(G.cuaGrants, "PUT", "/admin/cua/device-grants", { space: d.id, scopes: [...draft], expectedRevision: v.revision }); drafts.delete(d.id); show("设备分配已保存。", "info"); await loadCuaGrants(); } catch (e) { fail(e); } finally { busySpaces.delete(d.id); renderAll(); } } }),
    ])]),
  ]);
}
function renderPending(c: PendingCard): HTMLElement {
  const pSel = el("select", { onchange: () => { c.platform = pSel.value === "windows" ? "windows" : "mac"; renderAll(); } }, [el("option", { value: "mac", text: "macOS" }), el("option", { value: "windows", text: "Windows x64" })]) as HTMLSelectElement; pSel.value = c.platform;
  const area = el("textarea", { className: "cua-cmd-area", readonly: true, rows: 3 }) as HTMLTextAreaElement; area.value = c.expired ? "" : joinCmd(c.platform, c.origin, c.ticket);
  return el("article", { className: "cua-card is-pending", "data-pending-card": c.id }, [
    el("div", { className: "cua-card-head" }, [el("div", { className: "cua-card-title" }, [el("div", { className: "cua-card-meta" }, [pill("等待设备接入", "warn")]), el("strong", { text: "待接入新设备" })]), el("button", { type: "button", className: "btn danger compact", text: "移除", onclick: () => { clearTimeout(c.timer); pendingCards.splice(pendingCards.indexOf(c), 1); renderAll(); } })]),
    el("div", { className: "row" }, [pSel, el("button", { type: "button", className: "btn compact", text: "复制命令", disabled: c.expired, onclick: () => void navigator.clipboard.writeText(area.value).then(() => show("已复制接入命令", "info")) })]),
    el("small", { className: "muted", text: c.expired ? "命令已过期" : `有效至北京时间 ${bjTime(c.expires)}` }), area,
    scopeList(new Set(c.preScopes), new Set(), true, true, next => { c.preScopes = [...next]; renderAll(); }),
    el("div", { className: "cua-card-foot" }, [el("span", { className: "muted small", text: "运行后点击刷新上线" }), el("button", { type: "button", className: "btn primary compact", text: "刷新检测上线", onclick: () => void loadCuaGrants() })]),
  ]);
}
function renderAll() {
  const v = dir, devices = mergedDevices(v), rp = $("cua-relay-pill"), onlineCount = devices.filter(d => deviceOnline(v, d)).length, q = query.trim().toLowerCase();
  renderAndroidPanel();
  rp.className = "pill " + (!v ? "neutral" : !v.configured || v.setup === "new" ? (v.devices.some(d => d.id.startsWith("android:")) ? "ok" : "neutral") : v.setup === "pending" ? "warn" : !v.enabled ? "warn" : !v.online ? "bad" : "ok");
  rp.textContent = !v ? "未加载设备目录" : !v.configured || v.setup === "new" ? (v.devices.some(d => d.id.startsWith("android:")) ? "Android ARC 已接入" : "未配置 VPS Relay") : v.setup === "pending" ? "等待 VPS Relay 连接" : !v.enabled ? "Cua 服务已停用" : !v.online ? "VPS Relay 离线" : "VPS Relay 已连接";
  $("cua-bridge-url").hidden = !v?.bridgeUrl; $("cua-bridge-url").textContent = v?.bridgeUrl ? `VPS 桥接地址：${v.bridgeUrl}` : ""; $("cua-bridge-copy").hidden = !v?.bridgeUrl;
  $("cua-relay-tools").hidden = !(v?.tools?.length); $("cua-relay-tools").replaceChildren(...(v?.tools ?? []).map(t => pill(t, "neutral")));
  $("cua-stat-online").textContent = `${onlineCount} / ${devices.length}`; $("cua-stat-pending").textContent = String(pendingCards.length);
  $("cua-stat-grants").textContent = String(v?.grants.reduce((s, g) => s + g.spaces.length, 0) ?? 0); $("cua-stat-threads").textContent = String(v?.threads.length ?? 0);
  btn("cua-pair-add").disabled = !v?.enabled || !v.online; btn("cua-android-add").disabled = !readToken();
  $("cua-filter-tabs").replaceChildren(...([["all", "全部", devices.length + pendingCards.length], ["online", "在线", onlineCount], ["offline", "离线", devices.length - onlineCount], ["pending", "待接入", pendingCards.length]] as const).map(([id, label, count]) => el("button", { type: "button", className: `chip${filter === id ? " on" : ""}`, text: `${label} ${count}`, onclick: () => { filter = id; renderAll(); } })));
  const cards: HTMLElement[] = [...(filter === "all" || filter === "pending" ? pendingCards.map(renderPending) : []), ...(v && filter !== "pending" ? devices.filter(d => (filter === "all" || (filter === "online") === deviceOnline(v, d)) && (!q || [d.name, d.id, d.os, ...d.scopes].some(s => s.toLowerCase().includes(q)))).map(d => renderDeviceCard(v, d)) : [])];
  if (!cards.length && v) cards.push(el("div", { className: "cua-empty", text: "暂无匹配设备。点击右上角可添加桌面或 Android 设备。" }));
  $("cua-grant-devices").replaceChildren(...cards);
}
export async function loadCuaGrants() {
  clearTimeout(setupTimer);
  const v = ++seq, epoch = cs.epoch, token = readToken(), isCur = () => v === seq && epoch === cs.epoch && readToken() === token;
  if (!token) { dir = undefined; renderAll(); return; }
  $("cua-grant-status").textContent = "正在读取设备目录和会话分配…";
  try {
    const data = await readApi(G.cuaDir, "GET", "/admin/cua/devices", undefined, isCur);
    if (!data.enabled || !data.online) { for (const c of pendingCards) clearTimeout(c.timer); pendingCards.length = 0; }
    else if (pendingCards.length === 1) {
      const p = pendingCards[0]!, joined = data.devices.filter(d => !d.id.startsWith("android:") && !p.baseline.has(d.id));
      if (joined.length === 1) { if (p.preScopes.length) drafts.set(joined[0]!.id, new Set([...joined[0]!.scopes, ...p.preScopes])); clearTimeout(p.timer); pendingCards.length = 0; show(`新设备「${joined[0]!.name}」已上线`, "info"); }
    }
    dir = data; frm("cua-setup-form").hidden = data.setup !== "new";
    if (data.setup === "pending") setupTimer = setTimeout(() => { if (isCur() && !$("cua-grants-section").closest("[hidden]")) void loadCuaGrants(); }, 5000);
    $("cua-grant-status").textContent = data.setup === "pending" ? "等待 VPS Relay 连接…" : !data.configured && !data.devices.length ? "尚未配置桌面反向 Cua 或 Android（ARC）设备。" : "";
    renderAll();
  } catch (e) { if (isCur()) { $("cua-grant-status").textContent = "读取失败，请刷新重试。"; renderAll(); fail(e); } }
}
export function initCuaGrants() {
  if (boundDoc === document) return; boundDoc = document;
  $("cua-android-add").addEventListener("click", () => { androidDraft = { mode: "create", expectedRevision: "absent", id: "", name: "", url: "", auth: "token", token: "", scope: "", enabled: true }; renderAll(); });
  $("cua-pair-add").addEventListener("click", async () => {
    if (!dir?.enabled || !dir.online) return;
    try { const r = await readApi(G.anyRec, "POST", "/admin/cua/pair"); if (!isStr(r.ticket) || !isNum(r.expires) || !isStr(r.origin)) return; const card: PendingCard = { id: `pending-${++pendSeq}`, platform: "mac", ticket: r.ticket, expires: r.expires, origin: r.origin, baseline: new Set(dir.devices.map(d => d.id)), preScopes: [], expired: false }; card.timer = setTimeout(() => { card.expired = true; renderAll(); }, Math.max(0, r.expires - Date.now())); pendingCards.unshift(card); renderAll(); } catch (e) { fail(e); }
  });
  $("cua-bridge-copy").addEventListener("click", () => { if (dir?.bridgeUrl) void navigator.clipboard.writeText(dir.bridgeUrl).then(() => show("桥接地址已复制", "info")); });
  $("cua-search").addEventListener("input", e => { query = (e.target as HTMLInputElement).value; renderAll(); });
  $("cua-setup-form").addEventListener("submit", async e => { e.preventDefault(); const token = inp("cua-setup-token").value.trim(); if (!isCuaBridgeToken(token)) { show("桥令牌需为 32~256 位合法字符。", "error"); return; } inp("cua-setup-token").value = ""; try { await api("PUT", "/admin/cua/setup", { token }); await loadCuaGrants(); } catch (err) { fail(err); } });
  $("cua-grant-reload").addEventListener("click", () => void loadCuaGrants());
  document.addEventListener("joule-logout", () => { clearTimeout(setupTimer); for (const c of pendingCards) clearTimeout(c.timer); pendingCards.length = 0; androidDraft = null; dir = undefined; drafts.clear(); capDrafts.clear(); renaming.clear(); busySpaces.clear(); deleting.clear(); testReports.clear(); oauthUrls.clear(); renderAll(); });
}
