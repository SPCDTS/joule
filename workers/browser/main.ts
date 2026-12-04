import "./ui-sdk-core";
import { initApp } from "./app";
import { initConsole } from "./console";
import { ensureModels, ensureOperations } from "./lazy";
import { initLive } from "./live";
import { initManagement } from "./management";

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
    const { completeCloudflareLogin } = await import("./cloudflare");
    await completeCloudflareLogin();
  }
});
