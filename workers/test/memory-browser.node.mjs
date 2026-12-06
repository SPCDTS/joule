import { test } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

const { window, document, settle, click: dispatchClick } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic" });
globalThis.confirm = () => true;
window.confirm = () => true;
let notices = [], errors = [], calls = [], handler;
const state = globalThis.__memoryState = { memoryNs: "owner", memoryQuery: "", profile: null, overview: { threads: [{ key: "owner", name: "主人" }, { key: "group:200", name: "测试群" }] } };
globalThis.__memoryNotice = s => notices.push(s);
globalThis.__memoryFail = e => errors.push(e);
const ui = await bundleModule("browser/memory.ts", {
  "./state": 'export const state = globalThis.__memoryState;',
  "./ui-utils": 'export const notice = s => globalThis.__memoryNotice(s), fail = e => globalThis.__memoryFail(e), time = x => String(x), threadLabel = k => (globalThis.__memoryState.overview?.threads.find(t => t.key === k)?.name || (k === "owner" ? "主人会话" : k));',
  "./console-hooks": 'export const runtimeHooks = { showLogin: () => {} };',
});
const $ = id => document.querySelector("#" + id);
$("mem-ns").innerHTML = '<option value="owner">主人</option><option value="group:200">测试群</option>';
ui.initMemory();
const row = (text = "主人偏好", id = 1) => ({ id, text, kind: "preference", status: "active", subject: "self", since: null, until: null, due_at: null, done_at: null, source_scope: "private:100", source_message_id: "123", author: "dashboard", updated_at: 100 });
const profile = { text: "画像旧内容", revision: "rev1" };
function defaults(url, init) {
  if (url.pathname === "/admin/memory/list") return Response.json({ items: [row(url.searchParams.get("ns") === "owner" ? "主人偏好" : "群聊偏好")], total: 1, profile });
  if (url.pathname === "/admin/memory/consolidate") return Response.json({ status: "ok", profile: "timeout" });
  if (url.pathname === "/admin/memory/1" && init.method === "DELETE") return Response.json({ status: "forgotten" });
  if (url.pathname === "/admin/memory/1" && init.method === "PUT") return Response.json(row("修正内容"));
  throw new Error("unexpected " + url);
}
globalThis.fetch = async (path, init) => { const url = new URL(path, "http://test"); calls.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : null }); return handler ? handler(url, init) : defaults(url, init); };
const click = async node => { assert.ok(node); await dispatchClick(node, 12); };
const button = text => [...document.querySelectorAll("button")].find(b => b.textContent === text);
function reset() { ui.resetMemory(); state.memoryNs = "owner"; state.memoryQuery = ""; notices = []; errors = []; calls = []; handler = null; $("mem-status").value = "active"; $("mem-ns").value = "owner"; }

test("乱序响应不覆盖当前会话，支持行内编辑与遗忘", async () => {
  reset(); const waits = [];
  handler = (url, init) => url.searchParams.get("ns") === "owner" ? new Promise(r => waits.push(() => r(defaults(url, init)))) : defaults(url, init);
  const old = ui.loadMemory(); await settle(); state.memoryNs = "group:200"; await ui.loadMemory();
  for (const release of waits) release(); await old;
  assert.match($("memories").textContent, /群聊偏好/); assert.doesNotMatch($("memories").textContent, /主人偏好/);
  handler = null;
  await click(button("编辑"));
  const form = $("memory-detail-body").querySelector("form"); form.querySelector("textarea").value = "修正内容";
  form.dispatchEvent(new window.Event("submit", { cancelable: true })); await settle();
  const put = calls.find(c => c.method === "PUT"); assert.equal(put.body.text, "修正内容");
  await click($("mem-add"));
  const kindOptions = [...$("memory-detail-body").querySelector("select").options].map(o => o.value);
  assert.ok(!kindOptions.includes("commitment"));
  await click($("memory-detail-close"));
  await click(button("遗忘"));
  assert.equal(calls.find(c => c.method === "DELETE").path, "/admin/memory/1?ns=group%3A200");
  assert.equal(errors.length, 0);
});

test("画像冲突保留草稿并展示当前版本，登出清空草稿，整理超时明确提示", async () => {
  reset(); await ui.loadMemory(); await click($("profile-toggle")); $("profile-edit").value = "我的草稿";
  handler = (url, init) => url.pathname === "/admin/memory/profile" ? Response.json({ error: "conflict", current: { text: "别人修改的画像", revision: "rev2" } }, { status: 409 }) : defaults(url, init);
  await click($("profile-save"));
  assert.equal($("profile-edit").value, "我的草稿"); assert.match($("profile-text").textContent, /别人修改的画像/);
  handler = (url, init) => url.pathname === "/admin/memory/profile" ? Response.json({ profile: { text: "我的草稿", revision: "rev3" } }) : defaults(url, init);
  await click($("profile-save"));
  assert.equal(calls.filter(c => c.path === "/admin/memory/profile").at(-1).body.expected, "rev2");

  await click($("mem-consolidate"));
  assert.ok(notices.some(n => n.includes("模型超时")));

  await click($("profile-toggle")); $("profile-edit").value = "未保存草稿";
  let release;
  handler = () => new Promise(r => { release = () => r(Response.json({ error: "conflict", current: { text: "旧登录画像", revision: "late" } }, { status: 409 })); });
  $("profile-save").dispatchEvent(new window.Event("click")); await settle();
  ui.resetMemory(); release(); await settle();
  assert.equal($("profile-edit").value, ""); assert.equal(state.profile, null); assert.equal(errors.length, 0);
});
