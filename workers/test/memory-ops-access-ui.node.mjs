import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

test("memory-ops 视图覆盖 MindDO 记忆乱序保护、遗忘操作、Skill 运行时授权及 GitHub/Outlook/Mail/Events", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  globalThis.confirm = () => true;
  window.confirm = () => true;

  const calls = [];
  let waits = [], holdFirstMemory = false, memStatusView = "active", consolidateFail = true;
  const memRow = (text, id = "m-1", domain = "owner", status = "active") => ({ id, domain, visibility: "owner_private", trust: "owner_direct", kind: "fact", text, subjectPersonId: null, sourceThread: "owner", author: "dashboard", dueAt: null, doneAt: null, status, createdAt: 1000, updatedAt: 1000 });
  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (url.startsWith("/admin/mind/memories?") || url === "/admin/mind/memories") {
      const sp = new URL(url, "http://test").searchParams;
      const domain = sp.get("domain") || "", status = sp.get("status") || memStatusView;
      const respond = () => Response.json({ items: [memRow(status === "forgotten" ? "已遗忘旧记忆" : domain === "world" ? "世界知识条目" : "全部记忆", status === "forgotten" ? "m-old" : domain === "world" ? "m-world" : "m-all", domain || "owner", status)], total: 1, page: 1, limit: 25 });
      if (holdFirstMemory && domain === "") return new Promise(r => waits.push(() => r(respond())));
      return respond();
    }
    if (url.startsWith("/admin/mind/memories/") && method === "PUT") return Response.json({ error: "mind_memory_conflict" }, { status: 409 });
    if (url.endsWith("/restore") && url.startsWith("/admin/mind/memories/") && method === "POST") return Response.json({ error: "mind_memory_conflict" }, { status: 409 });
    if (url.startsWith("/admin/mind/memories/") && method === "DELETE") return Response.json({ status: "forgotten" });
    if (url === "/admin/skill-runtime") {
      return Response.json({
        skills: [{ skill: "shop", description: "购物助手", enabled: true, state: { fileCount: 1, totalBytes: 120 } }],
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
    if (url === "/admin/mind/consolidate") return consolidateFail
      ? Response.json({ error: "unavailable" }, { status: 500 })
      : Response.json({ kind: "consolidate", status: "ok", dedup: 1, semantic: { status: "consolidated", clusters: 1, candidates: 2, merged: 1, superseded: 1, forgotten: 2 }, profile: "synthesized", ms: 20 });
    if (url === "/admin/schedules" && method === "GET") {
      return Response.json([
        { id: "11111111-1111-4111-8111-111111111111", name: "农历中秋", prompt: "祝节日快乐", conversation: "owner", status: "active", rule: { kind: "lunar", freq: "yearly", month: 8, day: 15, hour: 9, minute: 0, leap: "skip" }, runs: [], failures: 0, next_fire_at: Date.UTC(2030, 8, 12, 1, 0) },
      ]);
    }
    if (url === "/admin/schedules" && method === "POST") {
      return Response.json({ id: "22222222-2222-4222-8222-222222222222", ...body, status: "active", runs: [], failures: 0, next_fire_at: Date.UTC(2050, 0, 23, 1, 0) }, { status: 201 });
    }
    if (["/admin/github/connect/complete", "/admin/github/connect/sync", "/admin/github/connect/disconnect", "/admin/github/config", "/admin/github/capabilities/refresh"].includes(url)) return Response.json({ ok: true });
    throw new Error("unexpected " + method + " " + url);
  };

  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const { mo } = await bundleModule({ contents: 'export * as mo from "./browser/memory-ops";' });
    mo.initMemoryOps();

  holdFirstMemory = true;
  const old = mo.loadMemory();
  await settle();
  document.getElementById("mem-domain").value = "world";
  await mo.loadMemory();
  for (const r of waits) r();
  await old;
  assert.match(document.getElementById("memories").textContent, /世界知识条目/);
  assert.doesNotMatch(document.getElementById("memories").textContent, /全部记忆/);

  // 409 conflict on memory edit displays clear error inside dialog without closing it
  const editBtn = [...document.querySelectorAll("#memories button")].find(b => b.textContent === "编辑");
  await click(editBtn);
  const editDlg = document.getElementById("memory-detail");
  assert.equal(editDlg.open, true);
  const editForm = editDlg.querySelector("form");
  editForm.querySelector("textarea").value = "重复的记忆";
  editForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  assert.equal(editDlg.open, true);
  assert.match(editForm.querySelector('[role="status"]').textContent, /已存在相同内容的有效记忆/);
  assert.equal(editForm.querySelector('button[type="submit"]').disabled, false);
  editDlg.close();

  // 409 conflict on memory restore surfaces clear error in #status
  memStatusView = "forgotten";
  document.getElementById("mem-status").value = "forgotten";
  await mo.loadMemory();
  await settle();
  const restoreBtn = [...document.querySelectorAll("#memories button")].find(b => b.textContent === "恢复");
  await click(restoreBtn);
  assert.match(document.getElementById("status").textContent, /已存在相同内容的有效记忆/);
  memStatusView = "active";
  document.getElementById("mem-status").value = "active";
  assert.equal(unhandled, 0);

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

  // Successful consolidation surfaces semantic + dedup + profile summary cleanly
  consolidateFail = false;
  await click(document.getElementById("mem-consolidate"));
  await settle();
  assert.match(document.getElementById("status").textContent, /精确去重 1 条；语义整理遗忘 2 条（重复 1、替代 1）；已自动合并更新画像/);

  // Lunar schedule rendering, edit prefill, preview, and creation
  await mo.loadSchedules();
  await settle();
  assert.match(document.getElementById("schedules").textContent, /每年农历八月十五 09:00/);
  await click([...document.querySelectorAll("#schedules button")].find(b => b.textContent === "编辑"));
  assert.equal(document.getElementById("sched-kind").value, "lunar_yearly");
  assert.equal(document.getElementById("sched-lunar-month").value, "8");
  assert.equal(document.getElementById("sched-lunar-day").value, "15");
  assert.match(document.getElementById("sched-preview").textContent, /预览：每年农历八月十五 09:00 · 下次 /);
  document.getElementById("schedule-dialog").close();

  await click(document.getElementById("schedule-new"));
  const kindSel = document.getElementById("sched-kind");
  kindSel.value = "lunar_once";
  kindSel.dispatchEvent(new window.Event("change", { bubbles: true }));
  document.getElementById("sched-name").value = "测试农历一次";
  document.getElementById("sched-prompt").value = "新年提醒";
  document.getElementById("sched-lunar-year").value = "2050";
  document.getElementById("sched-lunar-month").value = "1";
  document.getElementById("sched-lunar-day").value = "1";
  document.getElementById("sched-time").value = "09:00";
  kindSel.dispatchEvent(new window.Event("change", { bubbles: true }));
  assert.match(document.getElementById("sched-preview").textContent, /一次性农历 · 2050年正月初一 09:00 · 下次 /);
  document.getElementById("schedule-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/schedules" && c.method === "POST" && c.body?.rule?.kind === "lunar" && c.body?.rule?.freq === "once" && c.body?.rule?.year === 2050));
  assert.equal(unhandled, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("access 视图覆盖诊断日志筛选与工作区管理", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const wsDefaultId = "sbx:" + "1".repeat(64);
  let fileContent = "初始正文";
  const putBodies = [];
  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path);
    if (url.startsWith("/admin/logs?")) return Response.json({ logs: [{ seq: 1, at: Date.now(), level: "error", subsystem: "events", event: "gmail_poll_failed", code: "upstream_503", fingerprint: "deadbeef", thread: "owner", actor: "thread" }] });
    if (url === "/admin/threads/owner/workspace/resources") {
      return Response.json({
        assignedSandboxId: wsDefaultId, capacity: 256,
        resources: [{ id: wsDefaultId, owner: "owner", createdAt: 0, kind: "cloudflare", providerId: "cloudflare", name: "owner", isDefault: true, runningSubagents: 0 }],
      });
    }
    if (url === "/admin/threads/owner/workspace") {
      return Response.json({ container: "running", scratch: { hasBackup: true, sizeBytes: 512, updatedAt: 1, expiresAt: 2 }, objects: { files: [{ key: "reports/a.txt", bytes: fileContent.length, uploadedAt: Date.now() }], totalBytes: fileContent.length, truncated: false } });
    }
    if (url.startsWith("/admin/threads/owner/workspace/file") && method === "GET") {
      return new Response(fileContent, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    if (url.startsWith("/admin/threads/owner/workspace/file") && method === "PUT") {
      fileContent = String(opts?.body ?? "");
      putBodies.push(fileContent);
      return Response.json({ key: "reports/a.txt", bytes: fileContent.length });
    }
    throw new Error("unexpected " + method + " " + url);
  };

  const access = await bundleModule("browser/access.ts");
  access.initAccess();
  await access.loadDiagLogs(true);
  const workspace = await bundleModule("browser/workspace.ts");
  workspace.initWorkspace();
  await workspace.loadWorkspace();
  await settle();

  assert.match(document.getElementById("diag-logs").textContent, /gmail_poll_failed/);
  assert.match(document.getElementById("workspace-switcher").textContent, /主工作区/);
  assert.match(document.getElementById("workspace-current").textContent, /owner/);
  assert.match(document.getElementById("workspace-files").textContent, /reports\//);

  await click(document.querySelector(".ws-file-row"));
  await settle();
  assert.equal(document.getElementById("workspace-file-preview").textContent, "初始正文");

  await click(document.getElementById("workspace-file-mode"));
  const editor = document.getElementById("workspace-file-editor");
  editor.value = "更新后的正文";
  editor.dispatchEvent(new window.Event("input", { bubbles: true }));
  await click(document.getElementById("workspace-file-save"));
  await settle();
  assert.deepEqual(putBodies, ["更新后的正文"]);
  assert.equal(document.getElementById("workspace-file-preview").textContent, "更新后的正文");
});

test("mind 与 inbox 视图覆盖大脑总览、联系人、承诺、提案审批与外部收件箱", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  let proposalStatus = "pending";
  let inboxStatus = "unread";
  let commitStatus = "active";
  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (url === "/admin/mind/overview") {
      return Response.json({
        self: { name: "Joule", persona: "独立个人助手", boundaries: "信息墙", style: "简洁", updatedAt: 1 },
        owner: { summary: "全栈工程师", preferences: "先结论后细节", updatedAt: 1 },
        counts: { people: 1, memories: 3, commitmentsActive: commitStatus === "active" ? 1 : 0, inboxUnread: inboxStatus === "unread" ? 1 : 0, proposalsPending: proposalStatus === "pending" ? 1 : 0, conversations: 1 },
      });
    }
    if (url === "/admin/mind/people") return Response.json({ people: [{ id: "p1", displayName: "Alice", relationship: "同事", notes: "前端", updatedAt: 1, identities: [{ channel: "email", externalId: "alice@example.test" }] }] });
    if (url === "/admin/mind/commitments") return Response.json({ commitments: [{ id: "c1111111-1111-4111-8111-111111111111", title: "跟进验收", detail: "发版前确认", status: commitStatus, dueAt: Date.UTC(2026, 11, 2, 10, 0), thread: "owner", personId: null, firedAt: null, createdAt: 1, updatedAt: 1 }] });
    if (url === "/admin/mind/commitments/c1111111-1111-4111-8111-111111111111/complete") { commitStatus = "done"; return Response.json({ id: "c1111111-1111-4111-8111-111111111111", status: "done" }); }
    if (url === "/admin/proposals" || url.startsWith("/admin/proposals?")) return Response.json({ proposals: [{ id: "p1111111-1111-4111-8111-111111111111", tier: 2, action: "mail_send", summary: "发周报邮件", payloadJson: "{\"to\":\"alice@example.test\"}", sourceThread: "work:weekly", status: proposalStatus, resultJson: null, createdAt: Date.UTC(2026, 11, 1, 9, 0), decidedAt: null }] });
    if (url === "/admin/proposals/p1111111-1111-4111-8111-111111111111/approve") { proposalStatus = "approved"; return Response.json({ id: "p1111111-1111-4111-8111-111111111111", status: "approved" }); }
    if (url === "/admin/mind/inbox") return Response.json({ items: [{ id: "i1111111-1111-4111-8111-111111111111", channel: "email", sourceThread: "ext:mail:0123456789abcdef", senderId: "alice@example.test", senderLabel: "Alice", summary: "周报确认", rawExcerpt: "请确认明日安排", status: inboxStatus, createdAt: Date.UTC(2026, 11, 1, 9, 30), updatedAt: Date.UTC(2026, 11, 1, 9, 30) }] });
    if (url === "/admin/mind/inbox/i1111111-1111-4111-8111-111111111111/ack") { inboxStatus = "acked"; return Response.json({ id: "i1111111-1111-4111-8111-111111111111", status: "acked" }); }
    if (url === "/admin/mind/self" || url === "/admin/mind/owner" || url === "/admin/mind/people" || url === "/admin/mind/commitments") return Response.json({ ok: true });
    throw new Error("unexpected " + method + " " + url);
  };

  const submitters = [...document.querySelectorAll('ui-tabs-panel[value="memory-mind"] button[type="submit"]')];
  assert.equal(submitters.length, 4);
  assert.ok(submitters.every(button => button.disabled));
  const mind = await bundleModule("browser/mind.ts");
  mind.initMind();
  assert.ok(submitters.every(button => !button.disabled));
  await mind.loadMind();
  await mind.loadProposals();
  await mind.loadInbox();
  await settle();

  assert.equal(document.getElementById("mind-stat-people").textContent, "1");
  assert.match(document.getElementById("mind-people-list").textContent, /Alice/);
  assert.match(document.getElementById("mind-commitments-list").textContent, /跟进验收/);
  assert.match(document.getElementById("proposals-list").textContent, /mail_send/);
  assert.match(document.getElementById("proposals-list").textContent, /发周报邮件/);
  assert.match(document.getElementById("external-inbox-list").textContent, /周报确认/);
  assert.match(document.getElementById("external-inbox-list").textContent, /请确认明日安排/);

  await click([...document.querySelectorAll("#proposals-list button")].find(b => b.textContent === "批准"));
  await settle();
  assert.match(document.getElementById("proposals-list").textContent, /已批准/);

  await click([...document.querySelectorAll("#external-inbox-list button")].find(b => b.textContent === "确认已读"));
  await settle();
  assert.match(document.getElementById("external-inbox-list").textContent, /已确认/);

  await click([...document.querySelectorAll("#mind-commitments-list button")].find(b => b.textContent === "完成"));
  await settle();
  assert.match(document.getElementById("mind-commitments-list").textContent, /已完成/);

  assert.ok(calls.some(c => c.url === "/admin/proposals/p1111111-1111-4111-8111-111111111111/approve" && c.method === "POST"));
  assert.ok(calls.some(c => c.url === "/admin/mind/inbox/i1111111-1111-4111-8111-111111111111/ack" && c.method === "POST"));
  assert.ok(calls.some(c => c.url === "/admin/mind/commitments/c1111111-1111-4111-8111-111111111111/complete" && c.method === "POST"));

  document.getElementById("mind-commit-title").value = "下月季度汇报";
  document.getElementById("mind-commit-detail").value = "核对指标";
  document.getElementById("mind-commit-due").value = "2026-10-30T09:00";
  document.getElementById("mind-commitment-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/mind/commitments" && c.method === "POST" && c.body?.title === "下月季度汇报" && c.body?.dueAt === Date.UTC(2026, 9, 30, 1, 0)));
});
