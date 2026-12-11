import type { UiTabsElement } from "@ui-sdk/web";
import { loginSession, logoutSession, readToken, restoreSession, seedCookieSessionHint } from "./api";
import { $, dlg, el, inp } from "./dom";
import { initDisclosure, syncDisclosure } from "./disclosure";
import { initLive, startLive, stopLive } from "./live";
import { swapView, withViewTransition } from "./motion";
import { cs, isSpecialHash, listPages, parseNavHash, runtimeHooks, state, syncNavHash } from "./state";
import { describe, fail, threadLabel, time } from "./utils";

const lazy = <T>(load: () => Promise<T>, init?: (m: T) => void) => {
  let pending: Promise<T> | undefined, bound = false;
  return () => (pending ??= load().catch(e => { pending = undefined; throw e; })).then(m => { if (init && !bound) { bound = true; init(m); } return m; });
};

const ensureUiSdk = lazy(() => import("./ui-sdk"));
const ensureOverview = lazy(() => import("./overview"), m => m.initOverview());
const ensureUsage = lazy(() => import("./usage"), m => m.initUsage());
const ensureTurnTrace = lazy(() => import("./turn-trace"), m => m.initTurnTrace());
const ensureChat = lazy(() => Promise.all([import("./chat"), import("./chat-navigation"), ensureUiSdk()]), ([c]) => c.initChat());
const ensureModels = lazy(() => import("./models"), m => m.initModels());
const ensureCua = lazy(() => import("./cua"), m => m.initCuaGrants());
const ensureMemOps = lazy(() => import("./memory-ops"), m => m.initMemoryOps());
const ensureAccess = lazy(() => import("./access"), m => m.initAccess());
const ensurePolicy = lazy(() => import("./policy"), m => m.initToolPolicy());
const ensureWorkspace = lazy(() => import("./workspace"), m => m.initWorkspace());
const ensureMind = lazy(() => import("./mind"), m => m.initMind());
const ensurePalette = lazy(() => import("./palette"));
const openPalette = () => { if (readToken() && !$("app").hidden) void ensurePalette().then(p => p.openPalette()).catch(fail); };

const managementPages: Record<string, HTMLElement> = Object.create(null);
const pendingSubtabs: Record<string, string> = Object.create(null);
const loadingViews = new Set<string>();
const suppressedSubtabs: Record<string, string> = Object.create(null);

function currentSubtab(view: string): string | undefined {
  return pendingSubtabs[view] || (managementPages[view] as Partial<UiTabsElement> | undefined)?.value || undefined;
}
function applySubtabSilently(view: string, subtab: string): boolean {
  const c = managementPages[view] as Partial<UiTabsElement> | undefined;
  if (!c?.api) return false;
  if (c.value === subtab) return true;
  suppressedSubtabs[view] = subtab;
  const changed = c.api.select(subtab);
  if (!changed && suppressedSubtabs[view] === subtab) delete suppressedSubtabs[view];
  return changed;
}
export function selectManagementSubtab(view: string, subtab: string): boolean {
  const tabs = managementPages[view];
  if (!tabs || !tabs.querySelector(`ui-tabs-tab[value="${CSS.escape(subtab)}"]`)) return false;
  pendingSubtabs[view] = subtab;
  const c = tabs as Partial<UiTabsElement>;
  if (!c.api) {
    if (!tabs.hidden) void ensureUiSdk().then(() => { if (pendingSubtabs[view] === subtab && !tabs.hidden) selectManagementSubtab(view, subtab); });
    return false;
  }
  delete pendingSubtabs[view];
  if (tabs.hidden || loadingViews.has(view)) return applySubtabSilently(view, subtab);
  return c.value !== subtab && c.api.select(subtab);
}
function showManagement(view: string, subtab?: string) {
  const cur = managementPages[view]; $("view-manage").hidden = !cur;
  for (const p of Object.values(managementPages)) p.hidden = p !== cur;
  if (subtab && cur?.querySelector(`ui-tabs-tab[value="${CSS.escape(subtab)}"]`)) {
    pendingSubtabs[view] = subtab;
    if (applySubtabSilently(view, subtab)) delete pendingSubtabs[view];
  }
}

async function dispatchSubtab(view: string, tab: string): Promise<unknown> {
  if (view === "models") {
    const m = await ensureModels();
    if (tab === "models-mcp") return m.loadMcpServers();
    if (tab === "models-cua") return ensureCua().then(c => c.loadCuaGrants());
    if (tab === "models-qq") return m.loadSettings();
    return m.loadModel();
  }
  if (view === "inbox") {
    const m = await ensureMind();
    if (tab === "inbox-external") return m.loadInbox();
    return m.loadProposals();
  }
  if (view === "memory") {
    const mo = await ensureMemOps();
    if (tab === "memory-threads") return (await ensureOverview()).loadOverview();
    if (tab === "memory-skills") return Promise.all([mo.loadSkills(), mo.loadSkillRuntime()]);
    if (tab === "memory-persona") return (await ensureAccess()).loadAccessPersona();
    if (tab === "memory-mind") return (await ensureMind()).loadMind();
    return mo.loadMemory();
  }
  if (view === "operations") {
    const mo = await ensureMemOps();
    if (tab === "ops-sources") return mo.loadSources();
    if (tab === "ops-mail") return mo.loadMail();
    if (tab === "ops-events") return mo.loadEvents();
    return mo.loadSchedules();
  }
  if (view === "access") {
    const a = await ensureAccess();
    if (tab === "access-policy-tab") return (await ensurePolicy()).loadToolPolicy();
    if (tab === "access-logs-tab") return Promise.all([a.loadAccessAlerts(true), a.loadAccessDeliveries(true)]);
    if (tab === "access-diag-tab") return Promise.all([(await ensureOverview()).loadHealth(), a.loadDiagLogs(true)]);
    return a.loadAccessOps();
  }
  if (view === "workspace") return (await ensureWorkspace()).loadWorkspace();
}

async function loadSubtab(view: string, tab: string): Promise<unknown> {
  const result = await dispatchSubtab(view, tab);
  syncDisclosure(managementPages[view] ?? document);
  return result;
}

async function loadManagement(view: string) {
  loadingViews.add(view);
  try {
    await ensureUiSdk();
    if (cs.view !== view) return;
    const p = pendingSubtabs[view];
    if (p) { delete pendingSubtabs[view]; applySubtabSilently(view, p); }
  } finally { loadingViews.delete(view); }
  const c = managementPages[view] as (Partial<UiTabsElement> & { getAttribute?(n: string): string | null }) | undefined;
  const fallback: Record<string, string> = { inbox: "inbox-proposals", models: "models-core", memory: "memory-entries", operations: "ops-schedules", access: "access-ops-tab" };
  return loadSubtab(view, pendingSubtabs[view] || c?.value || c?.getAttribute?.("default-value") || fallback[view] || "");
}

function renderConsoleThreads() {
  const threads = state.overview?.threads || [{ key: "owner", name: "主人会话", kind: "owner", stats: {} }];
  const selEl = $("req-thread") as HTMLSelectElement, cur = selEl.value;
  selEl.replaceChildren(el("option", { value: "", text: "全部会话" }), ...threads.map(t => el("option", { value: t.key, text: t.name || threadLabel(t.key) })));
  selEl.value = threads.some(t => t.key === cur) ? cur : "";
  $("known-threads-list").replaceChildren(...threads.map(t => el("option", { value: t.key, text: t.name ? `${t.name} (${t.key})` : t.key })));
  if (cs.view === "chat") runtimeHooks.renderChatNavigation?.(threads);
}

export function consoleView(view: string, subtab?: string, options?: { fromHistory?: boolean }) {
  const changed = cs.view !== view, resolved = subtab ?? currentSubtab(view);
  if (!options?.fromHistory && readToken()) syncNavHash(view, resolved, changed);
  if (changed) {
    clearTimeout(cs.timer); runtimeHooks.clearRequestDetail?.(); cs.requestVersion++;
    if (cs.view === "chat") { ($("chat-actions") as HTMLElement & { api?: { close(): void } }).api?.close(); cs.chatVersion++; cs.chatLoading = false; }
  }
  if (cs.view !== "usage" && view === "usage") cs.until = Date.now();
  cs.view = view;
  const apply = () => {
    document.querySelectorAll<HTMLElement>("[data-view]").forEach(b => { if (b.dataset.view === view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); });
    $("view-requests").hidden = view !== "usage"; $("usage-summary").hidden = view !== "usage"; $("view-chat").hidden = view !== "chat";
    showManagement(view, subtab);
  };
  const after = () => {
    if (cs.view !== view) return;
    if (view === "usage") void ensureUsage().then(u => u.loadUsage(true)).catch(fail);
    if (view === "chat") {
      if (!$("chat-messages").childElementCount) $("chat-messages").replaceChildren(el("div", { className: "empty-state", text: "正在载入对话…" }));
      void ensureChat().then(([c, nav]) => {
        if (cs.view !== "chat") return;
        if (cs.chat.kind === "thread") c.restorePending();
        c.renderChatHeader();
        c.syncChatDisclosures();
        if (cs.chat.kind === "thread") nav.expandChatThread(cs.chat.thread);
        nav.renderChatNavigation();
        return c.loadChat();
      }).catch(fail);
    }
    if (managementPages[view]) void loadManagement(view).catch(fail);
  };
  if (changed) void swapView(apply).then(after).catch(fail);
  else { apply(); after(); }
}

export function showLogin(message: string) {
  stopLive(true);
  delete document.body.dataset.health;
  (document.getElementById("palette") as HTMLDialogElement | null)?.close();
  state.health = null; clearInterval(state.healthTimer); state.healthTimer = undefined; clearTimeout(state.noticeTimer);
  listPages.clear(); clearTimeout(cs.timer); cs.epoch++; cs.requestVersion++; cs.chatVersion++; cs.detailVersion++;
  runtimeHooks.resetMemory?.(); runtimeHooks.clearRequestDetail?.(); runtimeHooks.resetUsageFilter?.(); runtimeHooks.resetChatTrace?.();
  for (const id of ["schedule-dialog", "ops-detail", "request-detail", "turn-trace-dialog", "shortcuts-dialog", "session-history"]) (document.getElementById(id) as HTMLDialogElement | null)?.close();
  $("app").hidden = true; $("login").hidden = false; $("login-message").textContent = message;
  inp("cua-setup-token").value = ""; $("cua-grant-devices").replaceChildren();
  document.dispatchEvent(new Event("joule-logout"));
  inp("login-token").value = ""; inp("login-token").focus();
  void import("./login-art").then(m => m.mountLoginArt()).catch(() => {});
}

function prefetchView(view: string) {
  if (view === "usage") void ensureUsage();
  else if (view === "chat") void ensureChat();
  else if (managementPages[view]) {
    void ensureUiSdk();
    if (view === "inbox") void ensureMind();
    else if (view === "models") void ensureModels();
    else if (view === "memory" || view === "operations") void ensureMemOps();
    else void ensureAccess();
  }
}

function scheduleIdlePrefetch() {
  const run = () => { void ensureUiSdk(); };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 2500 });
  else {
    const t = setTimeout(run, 1500);
    if (typeof (t as unknown as { unref?: () => void }).unref === "function") (t as unknown as { unref: () => void }).unref();
  }
}

export function start() {
  $("login").hidden = true; $("app").hidden = false; $("status").hidden = true;
  startLive();
  renderConsoleThreads(); consoleView(cs.view);
  void ensureOverview().then(o => Promise.all([o.loadOverview(), o.loadHealth().catch(() => {})])).catch(fail);
  clearInterval(state.healthTimer);
  const t = setInterval(() => { if (!document.hidden && readToken()) void ensureOverview().then(o => o.loadHealth()).catch(() => {}); }, 60_000);
  if (typeof (t as unknown as { unref?: () => void }).unref === "function") (t as unknown as { unref: () => void }).unref();
  state.healthTimer = t as unknown as number;
  scheduleIdlePrefetch();
}

export function refresh() {
  return Promise.all([
    ensureOverview().then(o => Promise.all([o.loadOverview(), o.loadHealth().catch(() => {})])),
    managementPages[cs.view] ? loadManagement(cs.view) : Promise.resolve(),
  ]).then(() => { $("refreshed").textContent = "刷新于 " + time(Date.now()); }).catch(fail);
}

Object.assign(runtimeHooks, {
  showLogin, refresh, consoleView, selectManagementSubtab, renderConsoleThreads,
  refreshMindLive: () => {
    if (cs.view === "inbox") void ensureMind().then(m => Promise.all([m.loadProposals(), m.loadInbox()])).catch(fail);
    else if (cs.view === "memory" && currentSubtab("memory") === "memory-mind") void ensureMind().then(m => m.loadMind()).catch(fail);
  },
  openUsage: (criteria: Parameters<NonNullable<typeof runtimeHooks.openUsage>>[0]) => { void ensureUsage().then(u => u.openUsage(criteria)).catch(fail); },
  openTurnTrace: (thread: string, turnId: string, focusId?: string) => { void ensureTurnTrace().then(m => m.openTurnTrace(thread, turnId, focusId)).catch(fail); },
  chooseChat: (key: string, locateTurn?: string | null) => ensureChat().then(([c]) => c.chooseChat(key, locateTurn)).catch(fail),
  chooseSubagent: (thread: string, id: string, summary: string) => { void ensureChat().then(([c]) => c.chooseSubagent(thread, id, summary)).catch(fail); },
  openHistory: (thread: string) => { void ensureChat().then(([c]) => c.openHistory(thread)).catch(fail); },
  resetThread: (thread: string, trigger?: HTMLButtonElement) => ensureChat().then(([c]) => c.resetThread(thread, trigger)).catch(fail),
});

// === 初始化与路由启动 ===
initDisclosure();
for (const page of $("view-manage").querySelectorAll<HTMLElement>("[data-management]")) {
  const view = page.dataset.management!; managementPages[view] = page;
  if (page.localName === "ui-tabs") page.addEventListener("valuechange", e => {
    const next = (e as CustomEvent<{ value: string }>).detail.value;
    if (page.hidden) return;
    if (next && suppressedSubtabs[view] === next) { delete suppressedSubtabs[view]; return; }
    if (cs.view === view && next) syncNavHash(view, next, false);
    if (!loadingViews.has(view)) void loadSubtab(view, next).catch(fail);
  });
}
for (const b of document.querySelectorAll<HTMLButtonElement>(".nav-btn[data-view]")) {
  const v = b.dataset.view!;
  b.closest("ui-button")!.addEventListener("action", () => consoleView(v));
  b.addEventListener("click", () => { if (typeof customElements === "undefined" || !customElements.get("ui-button")) consoleView(v); });
  b.addEventListener("pointerenter", () => prefetchView(v), { passive: true });
  b.addEventListener("focusin", () => prefetchView(v), { passive: true });
}
$("palette-open").addEventListener("click", openPalette);
$("rail-mark").addEventListener("click", openPalette);
$("shortcuts-btn").addEventListener("click", () => { const d = dlg("shortcuts-dialog"); if (d.open) d.close(); else d.showModal(); });
$("shortcuts-close").addEventListener("click", () => dlg("shortcuts-dialog").close());
const VIEWS = ["chat", "inbox", "memory", "workspace", "models", "operations", "access", "usage"] as const;
document.addEventListener("keydown", e => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); }
});
document.addEventListener("keydown", e => {
  if (!readToken() || $("app").hidden || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  const tgt = e.target as HTMLElement | null;
  if (tgt && (tgt.isContentEditable || ["input", "textarea", "select"].includes(tgt.localName))) return;
  const modal = document.querySelector("dialog[open]");
  if (modal && modal !== $("shortcuts-dialog")) return;
  if (e.key === "?") { e.preventDefault(); const d = dlg("shortcuts-dialog"); if (d.open) d.close(); else d.showModal(); return; }
  if (dlg("shortcuts-dialog").open) return;
  if (e.key === "/") { e.preventDefault(); openPalette(); return; }
  if (e.key >= "1" && e.key <= "8") { e.preventDefault(); consoleView(VIEWS[Number(e.key) - 1]!); return; }
  if (e.key === "r") {
    e.preventDefault(); void refresh();
    if (cs.view === "usage") void ensureUsage().then(u => u.refreshUsage()).catch(fail);
    else if (cs.view === "chat") void ensureChat().then(([c]) => { if (cs.view !== "chat") return; cs.chatAfter = null; return c.loadChat(); }).catch(fail);
  }
});
const syncHash = () => {
  if (!readToken() || $("app").hidden || isSpecialHash(location.hash)) return;
  const nav = parseNavHash(location.hash);
  if (nav) consoleView(nav.view, nav.subtab, { fromHistory: true });
  else if (!location.hash && cs.view !== "usage") consoleView("usage", undefined, { fromHistory: true });
};
window.addEventListener("popstate", syncHash); window.addEventListener("hashchange", syncHash);

$("login-form").addEventListener("submit", async e => {
  e.preventDefault(); const val = inp("login-token").value.trim(); inp("login-token").value = ""; if (!val) return;
  const sb = $("login-form").querySelector<HTMLButtonElement>("button[type='submit']"); if (sb) sb.disabled = true;
  try { if (await loginSession(val)) start(); else showLogin("口令无效或已失效，请重新输入"); }
  catch (err) { showLogin(describe(err)); } finally { if (sb) sb.disabled = false; }
});
$("logout").addEventListener("click", () => { void logoutSession(); showLogin("已登出"); });
const syncTheme = () => { $("admin-theme-toggle").textContent = document.body.classList.contains("dark") ? "LIGHT" : "DARK"; };
syncTheme(); $("admin-theme-toggle").addEventListener("click", e => { withViewTransition(e.clientX, e.clientY, () => { document.body.classList.toggle("dark"); syncTheme(); }); });
$("status").addEventListener("click", () => { $("status").hidden = true; });

const hq = new URLSearchParams(location.hash.slice(1)), hasOutlook = hq.has("state") && (hq.has("code") || hq.has("error"));
const hasCf = location.hash.startsWith("#cloudflare?"), hasMcp = /^#mcp-server=[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(location.hash);
let hasGithub = false; try { hasGithub = !!sessionStorage.getItem("github-oauth-result"); } catch {}
if (hasCf || hasMcp) { cs.view = "models"; selectManagementSubtab("models", "models-mcp"); }
else if (hasGithub && !hasOutlook) { cs.view = "operations"; selectManagementSubtab("operations", "ops-sources"); }
else if (!hasOutlook) { const nav = parseNavHash(location.hash); if (nav) { cs.view = nav.view; if (nav.subtab) selectManagementSubtab(nav.view, nav.subtab); } }

initLive();
void (async () => {
  const outlookCb = hasOutlook ? (await ensureMemOps()).takeOutlookCallback() : undefined;
  if (readToken()) start();
  else if (document.body.dataset.sessionHint === "1") { seedCookieSessionHint(); start(); void restoreSession(true).then(ok => { if (!ok && !readToken()) showLogin("会话已过期，请重新登录"); }); }
  else if (await restoreSession()) start();
  else showLogin("");
  try { if (outlookCb) await outlookCb(); if (hasCf) await (await ensureModels()).completeCloudflareLogin(); } catch (e) { fail(e); }
})();
