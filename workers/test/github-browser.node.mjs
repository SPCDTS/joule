import { test } from "node:test";
import assert from "node:assert/strict";
import { bundleModule, mountDom } from "./browser-harness.mjs";

const { window, document, storage: saved, click: dispatchClick } = mountDom(undefined, { token: "synthetic-admin" });
let assigned = "", errors = [], loads = 0, calls = [], conflict = false;
globalThis.location = { assign: url => { assigned = url; } };
globalThis.__githubState = { editingSource: null, sourceForms: {} };
globalThis.__githubFail = e => errors.push(e);
globalThis.__githubLoad = () => { loads++; };
const { renderGitHub } = await bundleModule("browser/github.ts", {
  "./state": 'export const state = globalThis.__githubState;',
  "./ui-utils": 'export const bjTime = String, notice = () => {}, fail = e => globalThis.__githubFail(e);',
  "./console-hooks": 'export const runtimeHooks = { loadSources: async () => globalThis.__githubLoad(), showLogin: () => {} };',
});
const settings = { intervalS: 300, mergeWindowS: 0, budgetPerHour: 10, filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] } };
const view = () => ({
  configured: true, revision: "1", count: 0, capacity: 5000, pendingCapacity: 200, receipts: [],
  value: { repositoryIds: [], selections: [], paused: false, settings },
  connections: {
    configured: true, slug: "test-app", identities: [{ id: 7, login: "owner" }],
    installations: [{
      installationId: 456, user: { id: 7, login: "owner" }, status: "active", until: Date.now() + 600000,
      repositories: Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: "owner/repo" + i })),
    }],
  },
});
const button = (root, text) => [...root.querySelectorAll("button")].find(b => b.textContent === text);
const click = async b => { assert.ok(b); await dispatchClick(b, 8); };
function reset() { document.body.replaceChildren(); globalThis.__githubState.editingSource = null; globalThis.__githubState.sourceForms = {}; errors = []; calls = []; conflict = false; loads = 0; }
globalThis.fetch = async (path, init) => {
  const body = JSON.parse(init.body); calls.push({ path, body, headers: init.headers });
  if (path.endsWith("/start")) return Response.json({ url: "https://github.com/login/oauth/authorize?state=test&code_challenge_method=S256", installationUrl: "https://github.com/apps/test-app/installations/new" });
  return Response.json(conflict ? { error: "conflict" } : { ok: true }, { status: conflict ? 409 : 200 });
};

test("real GitHub form paginates ten, keeps detached choices and drafts, and preserves CAS conflicts and empty IDs", async () => {
  reset(); const snapshot = view(), card = renderGitHub({ paused: false }, snapshot); document.body.append(card);
  const form = card.querySelector("details"); form.open = true; form.dispatchEvent(new window.Event("toggle"));
  assert.equal(form.querySelector("textarea"), null);
  const label = [...form.querySelectorAll("label")].find(l => l.textContent.includes("owner/repo0 "));
  const target = label.parentElement, pager = target.nextElementSibling;
  assert.equal(target.children.length, 10); label.querySelector("input").checked = true;
  await click(button(pager, "下一页")); assert.equal(target.children.length, 2); target.firstElementChild.querySelector("input").checked = true;
  assert.equal(renderGitHub({ paused: false }, snapshot).querySelector("details"), form);
  conflict = true; await click(button(form, "保存仓库选择与设置"));
  assert.equal(errors.length, 1); assert.equal(globalThis.__githubState.editingSource, "github");
  assert.deepEqual(calls.at(-1).body.value.repositoryIds, [{ installationId: 456, repositoryId: 1 }, { installationId: 456, repositoryId: 11 }]);
  assert.equal(calls.at(-1).body.expectedRevision, "1");
  assert.equal("repositories" in calls.at(-1).body.value, false);
  const all = [...form.querySelectorAll("label")].find(l => l.textContent.includes("全选 / 清空可见仓库")).querySelector("input");
  all.checked = true; all.dispatchEvent(new window.Event("change"));
  await click(button(form, "保存仓库选择与设置")); assert.equal(calls.at(-1).body.value.repositoryIds.length, 12);
  all.checked = false; all.dispatchEvent(new window.Event("change"));

  conflict = false; await click(button(form, "保存仓库选择与设置")); assert.equal(globalThis.__githubState.editingSource, null);
  reset(); const empty = renderGitHub({ paused: false }, view()); document.body.append(empty);
  await click(button(empty, "保存仓库选择与设置")); assert.deepEqual(calls.at(-1).body.value.repositoryIds, []);
});

test("real connection UI uses browser-bound authenticated POST and explicit confirmation, never puts admin token in redirect", async () => {
  reset(); let card = renderGitHub({ paused: false }, view()); document.body.append(card);
  await click(button(card, "连接 / 添加 GitHub 身份"));
  assert.match(saved.get("github-browser"), /^[a-f0-9]{64}$/); assert.equal(calls.at(-1).body.browser, saved.get("github-browser"));
  assert.equal(calls.at(-1).headers.Authorization, "Bearer synthetic-admin"); assert.ok(!assigned.includes("synthetic-admin"));
  saved.set("github-oauth-result", JSON.stringify({ state: "test", code: "synthetic-code" }));
  card = renderGitHub({ paused: false }, view()); document.body.replaceChildren(card);
  await click(button(card, "确认连接刚授权的 GitHub 身份"));
  assert.equal(calls.at(-1).path, "/admin/github/connect/complete"); assert.equal(calls.at(-1).body.code, "synthetic-code");
  assert.equal(saved.has("github-oauth-result"), false); assert.equal(saved.has("github-browser"), false);
});

test("custom rules roundtrip, discovered candidates never auto-enable, all OR rules remain visible", async () => {
  reset(); const v = view(); v.value.selections = ["future_old.done"]; v.value.rules = [{ event: "issue_comment", actions: ["created"], subject: "pull_request" }, { event: "future_notice", actions: [""] }];
  v.value.commentFilters = { excludeConnectedUser: true, ignoreBots: false };
  const read = { status: "fresh", fetchedAt: 123, lastAttemptAt: 123, expiresAt: Date.now() + 300000, retryAt: 0, error: null, data: { events: ["future_discovered"], permissions: { issues: "read" } } };
  v.capabilities = { app: read, installations: [{ installationId: 456, read }] };
  const card = renderGitHub({ paused: false }, v); document.body.append(card);
  assert.ok(card.textContent.includes("取消上方预设不会删除这里"));
  assert.ok(card.querySelector('datalist option[value="future_discovered"]'));
  assert.equal([...card.querySelectorAll(".github-check")].every(l => l.children[0].tagName === "INPUT" && l.children[1].tagName === "SPAN"), true);
  await click(button(card, "保存仓库选择与设置"));
  assert.deepEqual(calls.at(-1).body.value.rules, v.value.rules);
  assert.deepEqual(calls.at(-1).body.value.selections, ["future_old.done"]);
  assert.deepEqual(calls.at(-1).body.value.commentFilters, v.value.commentFilters);
  await click(button(card, "新增自定义规则"));
  await click(button(card, "保存仓库选择与设置")); assert.equal(errors.length, 1);
  const rows = card.querySelectorAll(".github-rules>.row"), last = rows[rows.length - 1], inputs = last.querySelectorAll("input");
  inputs[0].value = "future_discovered"; inputs[1].value = "created,edited";
  await click(button(card, "保存仓库选择与设置"));
  assert.deepEqual(calls.at(-1).body.value.rules.at(-1), { event: "future_discovered", actions: ["created", "edited"] });
  await click(button(card, "删除此规则"));
  await click(button(card, "保存仓库选择与设置")); assert.equal(calls.at(-1).body.value.rules.length, 2);
});

test("GitHub 卡片展示 turn_failures 熔断原因，点击顶部恢复按钮提交 PUT /admin/github/config", async () => {
  reset();
  const v = view();
  v.value.paused = true;
  const card = renderGitHub({ paused: true, pauseReason: "turn_failures", failures: 0 }, v);
  document.body.append(card);
  assert.ok(card.textContent.includes("连续 3 次事件回合失败"));
  await click(button(card, "恢复"));
  assert.equal(calls.at(-1).path, "/admin/github/config");
  assert.equal(calls.at(-1).body.expectedRevision, v.revision);
  assert.equal(calls.at(-1).body.value.paused, false);
  assert.equal(loads, 1);
  assert.equal(errors.length, 0);
});
