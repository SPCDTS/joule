import { Type } from "typebox";
import { readApi, readToken } from "./api";
import { runtimeHooks } from "./console-hooks";
import { fail, notice, show } from "./ui-utils";

import { el } from "./dom";
import type { Sources } from "./app-contracts";

export function outlookPanel(status: Sources["outlook"]) {
  const label = status?.reauth ? "授权已失效，请重新授权。" : status?.address ? "发件地址 " + status.address : "连接后可读取收件箱，并用你的地址发信。";
  return el("div", { className: "row" }, [
    el("button", { type: "button", className: "btn", text: status?.address ? "重新授权 Outlook" : "连接 Outlook", onclick: connectOutlook }),
    el("span", { className: "muted small", text: label }),
  ]);
}
const key = "joule-outlook-state";
async function connectOutlook() {
  try {
    const link = await readApi(Type.Object({ url: Type.String() }), "POST", "/admin/outlook/start");
    const url = new URL(link.url), state = url.searchParams.get("state");
    if (url.origin !== "https://login.microsoftonline.com" || !/^\/(common|consumers|organizations|[0-9a-f-]{36})\/oauth2\/v2\.0\/authorize$/i.test(url.pathname) || !state) throw new Error("outlook_state");
    sessionStorage.setItem(key, state);
    location.assign(link.url);
  } catch (error) { fail(error); }
}

// 在管理台启动时移除 URL 中的短时授权码，等管理员会话恢复后再兑换。
export function takeOutlookCallback() {
  const query = new URLSearchParams(location.hash.slice(1));
  if (!query.has("state") || (!query.has("code") && !query.has("error"))) return;
  history.replaceState(null, "", location.pathname);
  let expected: string | null = null;
  try { expected = sessionStorage.getItem(key); sessionStorage.removeItem(key); } catch {}
  return async () => {
    if (!readToken() || !expected || query.get("state") !== expected || query.has("error") || !query.get("code")) {
      show("Outlook 授权未完成，请登录管理台后从事件来源重新连接。", "error"); return;
    }
    try {
      const { address } = await readApi(Type.Object({ address: Type.String() }), "POST", "/admin/outlook/complete", { state: expected, code: query.get("code") });
      runtimeHooks.consoleView?.("operations", "ops-sources");
      await runtimeHooks.loadSources?.();
      notice("Outlook 已连接，发件地址为 " + address);
    } catch (error) { fail(error); }
  };
}
