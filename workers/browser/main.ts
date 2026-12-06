import { readToken } from "./api";
import { initApp } from "./app";
import { consoleView, initConsole } from "./console";
import { cs } from "./state";
import { ensureModels, ensureOperations } from "./lazy";
import { initLive } from "./live";
import { initManagement, selectManagementSubtab } from "./management";
import { parseNavHash } from "./nav-state";

const hashQuery = new URLSearchParams(location.hash.slice(1));
const hasOutlookCallback = hashQuery.has("state") && (hashQuery.has("code") || hashQuery.has("error"));
const hasCloudflareCallback = location.hash.startsWith("#cloudflare?");
const hasMcpHash = /^#mcp-server=[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(location.hash);
let hasGithubCallback = false;
try {
  hasGithubCallback = !!sessionStorage.getItem("github-oauth-result");
} catch {}

const outlookPromise = hasOutlookCallback ? import("./outlook").then(m => m.takeOutlookCallback()) : undefined;
const modelsPromise = hasCloudflareCallback || hasMcpHash ? ensureModels() : undefined;
if (hasGithubCallback) void ensureOperations();

initConsole();
initLive();
initManagement();
if (hasCloudflareCallback || hasMcpHash) {
  cs.view = "models";
  selectManagementSubtab("models", "models-mcp");
} else if (!hasOutlookCallback) {
  const initialNav = parseNavHash(location.hash);
  if (initialNav) {
    cs.view = initialNav.view;
    if (initialNav.subtab) selectManagementSubtab(initialNav.view, initialNav.subtab);
  }
}

void initApp().then(async () => {
  if (outlookPromise) {
    await ensureOperations();
    const completeOutlook = await outlookPromise;
    if (completeOutlook) {
      await completeOutlook();
      return;
    }
  }
  if (modelsPromise) {
    await modelsPromise;
    if (hasCloudflareCallback) {
      const { completeCloudflareLogin } = await import("./cloudflare");
      await completeCloudflareLogin();
    } else if (hasMcpHash && readToken() && cs.view !== "models") {
      consoleView("models", "models-mcp");
    }
  }
});
