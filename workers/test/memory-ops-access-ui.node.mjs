import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

test("memory-ops 视图覆盖记忆乱序保护、画像冲突、Skill 运行时授权及 GitHub/Outlook/Mail/Events", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  globalThis.confirm = () => true;
  window.confirm = () => true;

  const calls = [];
  let waits = [], holdOwnerMemory = false, profileConflict = true;
  const memRow = (text, id = 1) => ({ id, text, kind: "preference", status: "active", subject: "self", since: null, until: null, due_at: null, done_at: null, source_scope: "private:100", source_message_id: "1", author: "dashboard", updated_at: 100 });
  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (url.startsWith("/admin/memory/list")) {
      const ns = new URL(url, "http://test").searchParams.get("ns");
      const respond = () => Response.json({ items: [memRow(ns === "owner" ? "主人偏好" : "群聊偏好")], total: 1, profile: { text: "画像旧内容", revision: "rev1" } });
      if (holdOwnerMemory && ns === "owner") return new Promise(r => waits.push(() => r(respond())));
      return respond();
    }
    if (url.startsWith("/admin/memory/profile")) {
      if (profileConflict) { profileConflict = false; return Response.json({ error: "conflict", current: { text: "别人修改的画像", revision: "rev2" } }, { status: 409 }); }
      return Response.json({ profile: { text: body.text, revision: "rev3" } });
    }
    if (url.startsWith("/admin/memory/1") && method === "DELETE") return Response.json({ status: "forgotten" });
    if (url === "/admin/skill-runtime") {
      return Response.json({
        skills: [{ skill: "shop", description: "购物助手", enabled: true, grants: [{ group: "group:200", revision: "r1", updatedAt: 100 }], state: { fileCount: 1, totalBytes: 120 } }],
        groups: [{ key: "group:200", name: "测试群" }],
      });
    }
    if (url === "/admin/skill-runtime/shop/state/clear") return Response.json({ skill: "shop", cleared: true });
    if (url === "/admin/event-sources") {
      const now = Date.now();
      const receipts = Array.from({ length: 12 }, (_, i) => ({
        delivery_id: `del-${String(i + 1).padStart(2, "0")}-abcdef`,
        received_at: now - i * 60_000,
        repository: "SPCDTS/cs_agent",
        event: "push",
        action: "",
        state: "done",
        reason: null,
        outcome: "silent",
      }));
      const runs = Array.from({ length: 12 }, (_, i) => ({
        source: "outlook",
        status: "silent",
        deliveredAt: now - i * 60_000,
        events: 1,
        endedAt: now - i * 60_000 + 5000,
      }));
      return Response.json({
        sources: [
          { id: "gmail", paused: false, degraded: false, configured: true, cursor: "100", lastPollAt: now, budget: { used: 1, perHour: 20 }, held: 0, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: { requireLabels: ["INBOX"], excludeLabels: [], excludeSenders: [] } } },
          { id: "outlook", paused: false, degraded: false, configured: true, cursor: true, lastPollAt: now, budget: { used: 0, perHour: 20 }, held: 0, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] } } },
          { id: "github", paused: false, degraded: false, configured: true, cursor: null, lastPollAt: null, budget: { used: 0, perHour: 20 }, held: 0, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] } } },
        ],
        watch: { topic: "projects/p/topics/t", expiration: now + 3600_000 },
        outlook: { address: "me@example.test", reauth: false },
        github: { configured: true, revision: "1", value: { repositoryIds: [{ installationId: 456, repositoryId: 42 }], selections: ["issues"], rules: [], commentFilters: { excludeConnectedUser: true, ignoreBots: false }, paused: false, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20 } }, connections: { slug: "test-app", installations: [{ installationId: 456, user: { id: 7, login: "owner" }, repositories: [{ id: 42, name: "SPCDTS/cs_agent" }] }], identities: [{ id: 7, login: "owner" }] }, receipts },
        runs,
      });
    }
    if (url === "/admin/mailboxes") return Response.json({ domain: "mail.example.test", configured: true, addresses: ["bot@mail.example.test"] });
    if (url.startsWith("/admin/mail/messages?")) return Response.json({ messages: [{ id: "a".repeat(64), at: Date.now(), status: "received", sender: "alice@example.test", recipient: "bot@mail.example.test", subject: "测试邮件" }], next: null });
    if (url === `/admin/mail/messages/${"a".repeat(64)}`) return Response.json({ message: { id: "a".repeat(64), at: Date.now(), status: "received", sender: "alice@example.test", recipient: "bot@mail.example.test", replyTo: "alice@example.test", subject: "测试邮件" }, text: "正文", attachments: ["spec.pdf"] });
    if (url.startsWith("/admin/memory/consolidate")) return Response.json({ error: "unavailable" }, { status: 500 });
    if (["/admin/github/connect/complete", "/admin/github/connect/sync", "/admin/github/connect/disconnect", "/admin/github/config", "/admin/github/capabilities/refresh"].includes(url)) return Response.json({ ok: true });
    throw new Error("unexpected " + method + " " + url);
  };

  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const { state, mo } = await bundleModule({ contents: 'export { state } from "./browser/state"; export * as mo from "./browser/memory-ops";' });
    document.getElementById("mem-ns").innerHTML = '<option value="owner">主人</option><option value="group:200">测试群</option>';
    mo.initMemoryOps();

  holdOwnerMemory = true;
  const old = mo.loadMemory();
  await settle();
  state.memoryNs = "group:200";
  await mo.loadMemory();
  for (const r of waits) r();
  await old;
  assert.match(document.getElementById("memories").textContent, /群聊偏好/);
  assert.doesNotMatch(document.getElementById("memories").textContent, /主人偏好/);

  await click(document.getElementById("profile-toggle"));
  document.getElementById("profile-edit").value = "我的草稿";
  await click(document.getElementById("profile-save"));
  assert.equal(document.getElementById("profile-edit").value, "我的草稿");
  await click(document.getElementById("profile-save"));
  assert.equal(calls.filter(c => c.url.startsWith("/admin/memory/profile")).at(-1).body.expected, "rev1");

  await mo.loadSkillRuntime();
  await settle();
  const clearBtn = [...document.querySelectorAll("#skill-runtime-list button")].find(b => b.textContent === "清空登录态");
  await click(clearBtn);
  assert.equal(clearBtn.textContent, "确认清空？");
  await click(clearBtn);
  assert.ok(calls.some(c => c.url === "/admin/skill-runtime/shop/state/clear"));

  window.sessionStorage.setItem("github-oauth-result", JSON.stringify({ state: "st-gh", code: "cd-gh" }));
  window.sessionStorage.setItem("github-browser", "a".repeat(64));
  await mo.loadSources();
  await mo.loadMail();
  await settle();
  assert.match(document.getElementById("sources").textContent, /GitHub App/);
  assert.match(document.getElementById("sources").textContent, /me@example\.test/);
  assert.match(document.getElementById("sources").textContent, /游标已建立/);
  assert.match(document.getElementById("sources").textContent, /未打扰/);
  assert.match(document.getElementById("sources").textContent, /第 1 页 · 每页 10 条 · 共 12 条/);
  assert.match(document.getElementById("mail-list").textContent, /测试邮件/);

  const sourceCards = [...document.querySelectorAll("#sources .source")];
  const outlookCard = sourceCards.find(c => c.querySelector(".source-head strong")?.textContent === "Outlook");
  const githubCard = sourceCards.find(c => c.querySelector(".source-head strong")?.textContent === "GitHub App");
  assert.equal(outlookCard.querySelectorAll("tbody tr").length, 10);
  assert.equal(githubCard.querySelectorAll("tbody tr").length, 10);
  const outlookPager = outlookCard.querySelector('.scroll + [data-list-pager="true"]');
  const githubPager = githubCard.querySelector('.scroll + [data-list-pager="true"]');
  await click([...outlookPager.querySelectorAll("button")].find(b => b.textContent === "下一页"));
  await click([...githubPager.querySelectorAll("button")].find(b => b.textContent === "下一页"));
  assert.equal(outlookCard.querySelectorAll("tbody tr").length, 2);
  assert.equal(githubCard.querySelectorAll("tbody tr").length, 2);
  assert.match(outlookPager.textContent, /第 2 页/);
  assert.match(githubPager.textContent, /第 2 页/);

  const ghBtn = text => [...document.querySelectorAll("#sources button")].find(b => b.textContent === text);
  await click(ghBtn("确认连接刚授权的 GitHub 身份"));
  await click(ghBtn("同步 owner"));
  await click(ghBtn("撤销 owner"));
  await click(ghBtn("刷新能力"));
  await click(ghBtn("保存 GitHub 设置"));
  const ghCfg = calls.find(c => c.url === "/admin/github/config" && c.method === "PUT");
  assert.deepEqual(ghCfg.body.value.commentFilters, { excludeConnectedUser: true, ignoreBots: false });
  assert.ok(calls.some(c => c.url === "/admin/github/capabilities/refresh" && c.method === "POST"));

  await click(document.querySelector("#mail-list button"));
  await settle();
  assert.match(document.getElementById("mail-detail").textContent, /spec\.pdf/);

  // Async error handlers fail cleanly into #status without unhandledRejection
  await click(document.getElementById("mem-consolidate"));
  await settle();
  assert.match(document.getElementById("status").textContent, /服务暂不可用/);
  assert.equal(unhandled, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("access 视图覆盖授权、权限诊断、诊断日志筛选与工作区管理", async () => {
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path);
    calls.push({ method, url });
    if (url === "/admin/grants") return Response.json({ grants: [{ user: "qq:10000003", caps: ["workspace"], targets: [], scopes: ["private:10000003"], expires_at: null, expired: false }] });
    if (url.startsWith("/admin/permissions?")) return Response.json({ user: "qq:10000003", scope: "group:200", isOwner: false, caps: ["send"], targets: ["qq:private:10000003"], devices: [{ id: "android:phone-1", caps: ["screen"] }], skills: ["shop"], mcp: [{ server: "notion", status: "granted", tools: ["notion-search"] }] });
    if (url.startsWith("/admin/logs?")) return Response.json({ logs: [{ seq: 1, at: Date.now(), level: "error", subsystem: "events", event: "gmail_poll_failed", code: "upstream_503", fingerprint: "deadbeef", thread: "owner", actor: "thread" }] });
    if (url === "/admin/threads/owner/workspace") return Response.json({ container: "running", scratch: { hasBackup: true, sizeBytes: 512 }, objects: { files: [{ key: "reports/a.txt", bytes: 12 }], totalBytes: 12 } });
    throw new Error("unexpected " + method + " " + url);
  };

  const access = await bundleModule("browser/access.ts");
  access.initAccess();
  await access.loadAccessGrants();
  await access.loadDiagLogs(true);
  await access.loadWorkspace();
  await settle();

  assert.match(document.getElementById("access-grants").textContent, /qq:10000003/);
  assert.match(document.getElementById("diag-logs").textContent, /gmail_poll_failed/);
  assert.match(document.getElementById("workspace-files").textContent, /r2:\/\/reports\/a\.txt/);

  document.getElementById("permission-user").value = "10000003";
  document.getElementById("permission-group").value = "200";
  document.getElementById("permission-query").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.match(document.getElementById("permission-result").textContent, /android:phone-1/);
  assert.ok(calls.some(c => c.url.startsWith("/admin/permissions?")));
});
