import { loginSession, logoutSession, readToken, restoreSession, seedCookieSessionHint } from "./api";
import { resetConsole, startConsole } from "./console";
import { runtimeHooks } from "./console-hooks";
import { $ } from "./dom";
import { bindEventsSchedules } from "./events-schedules";
import { loadManagement } from "./management";
import { bindOverviewEvents, loadHealth, loadOverview } from "./overview";
import { bindSettingsModel } from "./settings-model";
import { cs, state } from "./state";
import { describe, fail, time } from "./ui-utils";

export function showLogin(message: string) {
  resetConsole();
  state.health = null;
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
  bindOverviewEvents();
  bindEventsSchedules();
  bindSettingsModel();
  const themeBtn = $("admin-theme-toggle");
  const syncThemeLabel = () => { themeBtn.textContent = document.body.classList.contains("dark") ? "LIGHT" : "DARK"; };
  syncThemeLabel();
  themeBtn.addEventListener("click", () => { document.body.classList.toggle("dark"); syncThemeLabel(); });
  $("status").addEventListener("click", () => { $("status").hidden = true; });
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

Object.assign(runtimeHooks, { showLogin, refresh });
