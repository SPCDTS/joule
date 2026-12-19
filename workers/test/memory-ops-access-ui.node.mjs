import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

const d7Bundle = await bundleModule({
  contents: [
    'export * from "./browser/d7-state";',
    'export * from "./browser/d7-sync";',
    'export { renderMemory } from "./browser/modules/memory";',
    'export { renderEvents } from "./browser/modules/events";',
    'export { renderCron } from "./browser/modules/cron";',
    'export { renderSandbox } from "./browser/modules/sandbox";',
    'export { renderDiag } from "./browser/modules/diag";',
    'export { renderProposal } from "./browser/modules/proposals";',
  ].join("\n"),
});

function setupStage(document, renderFn, modId) {
  const stage = document.getElementById("module-stage");
  const state = d7Bundle.createInitialState();
  const toasts = [];
  let currentMod = modId;
  const ctx = {
    replies: {},
    sync: null,
    refresh: () => renderFn(stage, state, ctx),
    rehydrate: () => {},
    refreshIfActive: (id) => { if (id === currentMod) renderFn(stage, state, ctx); },
    isModuleActive: (id) => id === currentMod,
    setSubtab: (id, sub) => {
      if (id === "memory") state.memory.subtab = sub;
      else if (id === "events") state.events.subtab = sub;
      else if (id === "proposals") state.proposals.subtab = sub;
      else if (id === "diag") state.diag.subtab = sub;
      renderFn(stage, state, ctx);
    },
    navigate: () => {},
    sendOwnerMessage: () => {},
    setQQHealth: () => {},
    syncHub: () => {},
    pulseCore: () => {},
    burst: () => {},
    toast: (msg, isErr) => { toasts.push({ msg, isErr: Boolean(isErr) }); },
    springNum: (el, v, fmt) => { if (el) el.textContent = fmt ? fmt(v) : String(v); },
  };
  const sync = d7Bundle.createD7Sync(state, {
    renderOpenModule: (id) => { if (!id || id === currentMod) renderFn(stage, state, ctx); },
    syncAuthUI: () => {},
    syncHudAndTopology: () => {},
    showToast: (msg, isErr) => { toasts.push({ msg, isErr: Boolean(isErr) }); },
    pulseEdge: () => {},
    popEventChip: () => {},
    setLiveState: () => {},
    setEnvSimAvailable: () => {},
    flashCore: () => {},
  });
  ctx.sync = sync;
  return { stage, state, sync, ctx, toasts, render: () => renderFn(stage, state, ctx) };
}

test("memory 模块覆盖 409 冲突提示、遗忘恢复、整理、承诺创建/完成及技能运行态清理", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  let memStatusView = "active";
  let consolidateFail = true;
  let commitStatus = "active";
  let extraCommit = null;
  const peopleList = [
    { id: "p1", displayName: "张三", relationship: "朋友", notes: "原画像备注", identities: [{ channel: "qq", externalId: "u-1" }] },
  ];
  const memRow = (text, id = "m-1", domain = "owner", status = "active") => ({
    id, domain, visibility: "owner_private", trust: "owner_direct", kind: "fact", text,
    subjectPersonId: null, sourceThread: "owner", author: "dashboard", dueAt: null, doneAt: null, status, createdAt: 1000, updatedAt: 1000,
  });

  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (url.startsWith("/admin/mind/memories?") || url === "/admin/mind/memories") {
      const sp = new URL(url, "http://test").searchParams;
      const domain = sp.get("domain") || "", status = sp.get("status") || memStatusView;
      const page = Number(sp.get("page") || "1"), limit = Number(sp.get("limit") || "10");
      if (domain === "" && status === "active" && limit === 10 && page === 2) {
        return Response.json({
          items: [memRow("第2页记忆", "m-page2", "owner", "active")],
          total: 25, page: 2, limit: 10,
        });
      }
      return Response.json({
        items: [memRow(status === "forgotten" ? "已遗忘旧记忆" : domain === "world" ? "世界知识条目" : "全部记忆", status === "forgotten" ? "m-old" : domain === "world" ? "m-world" : "m-all", domain || "owner", status)],
        total: status === "active" && !domain ? 25 : 1, page, limit,
      });
    }
    if (url.startsWith("/admin/mind/memories/") && method === "PUT") return Response.json({ error: "mind_memory_conflict" }, { status: 409 });
    if (url.endsWith("/restore") && method === "POST") return Response.json({ error: "mind_memory_conflict" }, { status: 409 });
    if (url === "/admin/mind/overview") {
      return Response.json({
        self: { name: "Joule", persona: "独立个人助手", boundaries: "信息墙", style: "简洁", updatedAt: 1 },
        owner: { summary: "全栈工程师", preferences: "先结论后细节", updatedAt: 1 },
        counts: { people: 1, memories: 1, commitmentsActive: 1, inboxUnread: 0, proposalsPending: 0, conversations: 1 },
      });
    }
    if (url === "/admin/mind/people" && method === "GET") return Response.json({ people: peopleList });
    if (url === "/admin/mind/people" && method === "POST") {
      if (body.id) {
        const target = peopleList.find(p => p.id === body.id);
        if (target) {
          target.displayName = body.displayName;
          if ("relationship" in body) target.relationship = body.relationship;
          if ("notes" in body) target.notes = body.notes;
          if (body.channel && body.externalId) target.identities.push({ channel: body.channel, externalId: body.externalId });
          return Response.json(target);
        }
      }
      const created = {
        id: "p2",
        displayName: body.displayName,
        relationship: body.relationship || "",
        notes: body.notes || "",
        identities: body.channel && body.externalId ? [{ channel: body.channel, externalId: body.externalId }] : [],
      };
      peopleList.push(created);
      return Response.json(created, { status: 201 });
    }
    if (url === "/admin/mind/commitments" && method === "GET") {
      const list = [{ id: "c1111111-1111-4111-8111-111111111111", title: "跟进验收", detail: "发版前确认", status: commitStatus, dueAt: Date.UTC(2026, 11, 2, 10, 0), thread: "owner", personId: null, firedAt: null, createdAt: 1, updatedAt: 1 }];
      if (extraCommit) list.push(extraCommit);
      return Response.json({ commitments: list });
    }
    if (url === "/admin/mind/commitments" && method === "POST") {
      extraCommit = { id: "c2222222-2222-4222-8222-222222222222", title: body.title, detail: body.detail || "", status: "active", dueAt: body.dueAt ?? null, thread: "owner", personId: null, firedAt: null, createdAt: 2, updatedAt: 2 };
      return Response.json(extraCommit, { status: 201 });
    }
    if (url === "/admin/mind/commitments/c1111111-1111-4111-8111-111111111111/complete" && method === "POST") {
      commitStatus = "done";
      return Response.json({ id: "c1111111-1111-4111-8111-111111111111", status: "done" });
    }
    if (url === "/admin/skills") return Response.json({ skills: [{ name: "shop", description: "购物助手", enabled: true, files: 1 }] });
    if (url === "/admin/skills/shop") return Response.json({ name: "shop", body: "---\nname: shop\ndescription: 购物助手\n---\n", files: {} });
    if (url === "/admin/skill-runtime") return Response.json({ skills: [{ skill: "shop", description: "购物助手", enabled: true, state: { fileCount: 1, totalBytes: 120, files: [{ path: "auth.json", bytes: 120 }] } }] });
    if (url === "/admin/skill-runtime/shop/state/clear") return Response.json({ skill: "shop", cleared: true });
    if (url === "/admin/persona") return Response.json({ text: "", revision: "r1" });
    if (url === "/admin/mind/consolidate") {
      return consolidateFail
        ? Response.json({ error: "unavailable" }, { status: 500 })
        : Response.json({ kind: "consolidate", status: "ok", dedup: 1, semantic: { status: "consolidated", clusters: 1, candidates: 2, merged: 1, superseded: 1, forgotten: 2 }, profile: "synthesized", ms: 20 });
    }
    throw new Error("unexpected " + method + " " + url);
  };

  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const { stage, state, sync, toasts, render } = setupStage(document, d7Bundle.renderMemory, "memory");
    await sync.loadModuleData("memory");
    render();
    await settle();

    // 409 conflict on memory edit surfaces error without unhandledRejection
    stage.querySelector("#mem-edit-txt").value = "重复的记忆";
    await click(stage.querySelector("#mem-edit-save"));
    await settle();
    assert.match(stage.querySelector('[role="status"]').textContent, /已存在相同内容的有效记忆/);

    // 409 conflict on memory restore
    memStatusView = "forgotten";
    const statusSel = stage.querySelector("#mem-st");
    statusSel.value = "forgotten";
    statusSel.dispatchEvent(new window.Event("change", { bubbles: true }));
    await settle();
    await click(stage.querySelector('[data-mem-tog="m-old"]'));
    await settle();
    assert.ok(toasts.some(t => t.isErr && /已存在相同内容的有效记忆/.test(t.msg)));
    memStatusView = "active";

    // Consolidate error & success
    await click(stage.querySelector("#mem-consolidate"));
    await settle();
    assert.ok(toasts.some(t => t.isErr));
    consolidateFail = false;
    await click(stage.querySelector("#mem-consolidate"));
    await settle();
    assert.ok(toasts.some(t => /精确去重 1 条；语义整理遗忘 2 条（重复 1、替代 1）；已自动合并更新画像/.test(t.msg)));

    // Commitments create + complete
    state.memory.subtab = "commitments";
    render();
    await settle();
    stage.querySelector("#com-add-in").value = "下月季度汇报";
    stage.querySelector("#com-detail-in").value = "核对指标";
    stage.querySelector("#com-add-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle();
    assert.ok(toasts.some(t => t.msg === "承诺已创建"));
    assert.match(stage.querySelector("#mind-commitments-list").textContent, /下月季度汇报/);

    await click(stage.querySelector('[data-com-act="done:c1111111-1111-4111-8111-111111111111"]'));
    await settle();
    assert.ok(toasts.some(t => t.msg === "承诺已标记完成"));
    assert.match(stage.querySelector('[data-commitment-id="c1111111-1111-4111-8111-111111111111"]').textContent, /已完成/);

    // Contacts inline edit & create (mind subtab)
    state.memory.subtab = "mind";
    render();
    await settle();
    assert.match(stage.querySelector('[data-person-id="p1"]').textContent, /原画像备注/);
    await click(stage.querySelector('[data-person-edit="p1"]'));
    await settle();
    assert.equal(stage.querySelector("#mp-name").value, "张三");
    assert.equal(stage.querySelector("#mp-rel").value, "朋友");
    assert.equal(stage.querySelector("#mp-notes").value, "原画像备注");
    stage.querySelector("#mp-rel").value = "同事";
    stage.querySelector("#mp-notes").value = "更新后的画像：偏好直接结论";
    stage.querySelector("#mind-people-add").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle();
    const editCall = calls.find(c => c.url === "/admin/mind/people" && c.method === "POST" && c.body?.id === "p1");
    assert.ok(editCall);
    assert.equal(editCall.body.relationship, "同事");
    assert.equal(editCall.body.notes, "更新后的画像：偏好直接结论");
    assert.match(stage.querySelector('[data-person-id="p1"]').textContent, /更新后的画像：偏好直接结论/);
    assert.equal(stage.querySelector("#mp-cancel"), null);

    // Create mode omits blank relationship/notes so identity matching does not wipe existing fields
    stage.querySelector("#mp-name").value = "李四";
    stage.querySelector("#mp-ext").value = "qq:u-2";
    stage.querySelector("#mind-people-add").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle();
    const createCall = calls.find(c => c.url === "/admin/mind/people" && c.method === "POST" && !c.body?.id);
    assert.ok(createCall);
    assert.equal(createCall.body.displayName, "李四");
    assert.equal(createCall.body.channel, "qq");
    assert.equal(createCall.body.externalId, "u-2");
    assert.equal("relationship" in createCall.body, false);
    assert.equal("notes" in createCall.body, false);

    // Skill runtime clear
    state.memory.subtab = "skills";
    render();
    await settle();
    await click(stage.querySelector('[data-sk-clr="shop"]'));
    await settle();
    assert.ok(calls.some(c => c.url === "/admin/skill-runtime/shop/state/clear" && c.method === "POST"));
    assert.equal(unhandled, 0);

    // 验证记忆服务端分页：首次传 limit=10 保留 total=25，切回 active 后点下一页拉取 page=2
    assert.ok(calls.some(c => c.url.includes("/admin/mind/memories?") && c.url.includes("limit=10")));
    await click(stage.querySelector('[data-mtab="entries"]'));
    await settle();
    const statusSel2 = stage.querySelector("#mem-st");
    statusSel2.value = "active";
    statusSel2.dispatchEvent(new window.Event("change", { bubbles: true }));
    await settle();
    await click(stage.querySelector("#mem-pg-next"));
    await settle();
    assert.ok(calls.some(c => c.url.includes("/admin/mind/memories?") && c.url.includes("page=2") && c.url.includes("limit=10")));
    assert.match(stage.textContent, /第2页记忆/);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("events 模块覆盖 GitHub App、事件源设置与 Joule 邮箱收发", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  let createdBox = "";
  const ghSource = {
    id: "github", configured: true, paused: false, cursor: null, lastPollAt: null,
    held: 0, budget: { used: 25, perHour: 60 }, degraded: false, failures: 0, lastErrorCode: null,
    settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 60, filters: { requireLabels: ["bug"], excludeLabels: ["wontfix"], excludeSenders: ["renovate"] } },
  };

  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (url === "/admin/event-sources") {
      const now = Date.now();
      return Response.json({
        sources: [
          { id: "gmail", paused: false, degraded: false, configured: true, cursor: "100", lastPollAt: now, budget: { used: 1, perHour: 20 }, held: 0, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: { requireLabels: ["INBOX"], excludeLabels: [], excludeSenders: [] } } },
          { id: "outlook", paused: false, degraded: false, configured: true, cursor: true, lastPollAt: now, budget: { used: 0, perHour: 20 }, held: 0, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] } } },
          ghSource,
        ],
        watch: { topic: "projects/p/topics/t", expiration: now + 3600_000 },
        outlook: { address: "me@example.test", reauth: false },
        github: {
          configured: true, revision: "1", count: 2052, capacity: 5000, pendingCapacity: 200,
          value: { repositoryIds: [{ installationId: 456, repositoryId: 42 }], selections: ["issues"], rules: [{ event: "push", actions: "*" }], commentFilters: { excludeConnectedUser: true, ignoreBots: false }, paused: false, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: { requireLabels: ["bug"], excludeLabels: ["wontfix"], excludeSenders: ["renovate"] } } },
          connections: { slug: "test-app", installations: [{ installationId: 456, user: { id: 7, login: "owner" }, repositories: [{ id: 42, name: "SPCDTS/cs_agent" }] }], identities: [{ id: 7, login: "owner" }] },
          receipts: [{ delivery_id: "del-01", received_at: now, repository: "SPCDTS/cs_agent", event: "push", action: "", state: "done", reason: null, outcome: "silent" }],
        },
        runs: [{ source: "outlook", status: "silent", deliveredAt: now, events: 1, endedAt: now + 1000 }],
      });
    }
    if (url === "/admin/mailboxes" && method === "GET") return Response.json({ domain: "mail.example.test", configured: true, addresses: createdBox ? [createdBox] : ["bot@mail.example.test"] });
    if (url === "/admin/mailboxes" && method === "POST") { createdBox = body.local + "@mail.example.test"; return Response.json({ address: createdBox }); }
    if (url.startsWith("/admin/mail/messages?")) return Response.json({ messages: [{ id: "a".repeat(64), at: Date.now(), status: "received", sender: "alice@example.test", recipient: "bot@mail.example.test", subject: "测试邮件" }], next: null });
    if (url === `/admin/mail/messages/${"a".repeat(64)}`) return Response.json({ message: { id: "a".repeat(64), at: Date.now(), status: "received", sender: "alice@example.test", recipient: "bot@mail.example.test", replyTo: "alice@example.test", subject: "测试邮件" }, text: "正文", attachments: ["spec.pdf"] });
    if (url === "/admin/mail/send") return Response.json({ id: "b".repeat(64), status: "sent" });
    if (url.startsWith("/admin/events?")) return Response.json({ events: [] });
    if (url === "/admin/github/capabilities/refresh") return Response.json({ ok: true });
    if (url === "/admin/github/config" && method === "PUT") return Response.json({ ok: true });
    if (url === "/admin/event-sources/gmail/settings" && method === "PUT") return Response.json({ ok: true });
    if (url === "/admin/outlook/start" && method === "POST") return Response.json({ url: "https://login.microsoftonline.com/auth" });
    throw new Error("unexpected " + method + " " + url);
  };

  const { stage, state, sync, render } = setupStage(document, d7Bundle.renderEvents, "events");
  await sync.loadModuleData("events");
  render();
  await settle();

  assert.match(stage.textContent, /GitHub App/);
  assert.match(stage.textContent, /me@example\.test/);

  const ghCard = () => stage.querySelector('[data-es-sel="gh"]');
  const summary = () => [...stage.querySelectorAll(".hd-spec-v")].find(el => el.textContent.includes("暂存"));
  await click(ghCard());
  assert.ok(ghCard().classList.contains("is-on"));
  assert.equal(stage.querySelector('[data-es-sel="github"]'), null);
  assert.match(ghCard().textContent, /25 \/ 60/);
  assert.doesNotMatch(ghCard().textContent, /2052 \/ 5000/);
  assert.equal(ghCard().querySelector(".hw-chip").textContent, "合并队列 0");
  assert.equal(ghCard().querySelector(".hw-chip").classList.contains("is-warn"), false);
  assert.equal(summary().textContent, "0 暂存 · 0 失败");
  assert.equal(summary().matches(".amber, .err"), false);

  ghSource.held = 2;
  await sync.loadEvents();
  assert.equal(ghCard().querySelector(".hw-chip.is-warn").textContent, "合并队列 2");
  assert.equal(summary().textContent, "2 暂存 · 0 失败");
  assert.ok(summary().classList.contains("amber"));

  Object.assign(ghSource, { degraded: true, failures: 3, lastErrorCode: "github_rate_limited" });
  await sync.loadEvents();
  assert.equal(ghCard().querySelector(".hw-sub-pill").textContent, "降级");
  assert.match(ghCard().textContent, /失败 3/);
  assert.match(ghCard().textContent, /github_rate_limited/);

  await click(stage.querySelector("#ev-gh-cap-refresh"));
  await click(stage.querySelector('[data-gh-rule="issues"]'));
  await settle();
  stage.querySelector("#ev-gh-cfg-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/github/capabilities/refresh" && c.method === "POST"));
  const ghRulePut = calls.find(c => c.url === "/admin/github/config" && c.method === "PUT" && c.body?.value?.rules?.some(r => r.event === "issues"));
  assert.ok(ghRulePut);
  assert.ok(ghRulePut.body.value.rules.some(r => r.event === "push"));
  const ghCfgPut = calls.filter(c => c.url === "/admin/github/config" && c.method === "PUT").at(-1);
  assert.deepEqual(ghCfgPut.body.value.settings.filters, { requireLabels: ["bug"], excludeLabels: ["wontfix"], excludeSenders: ["renovate"] });

  await click(stage.querySelector('[data-es-sel="gmail"]'));
  stage.querySelector("#ev-src-settings-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/event-sources/gmail/settings" && c.method === "PUT"));

  await click(stage.querySelector('[data-es-sel="outlook"]'));
  await click(stage.querySelector("#ev-outlook-auth"));
  assert.ok(calls.some(c => c.url === "/admin/outlook/start" && c.method === "POST"));

  // Mail subtab
  state.events.subtab = "mail";
  render();
  await settle();
  stage.querySelector("#mail-new-local").value = "joule";
  stage.querySelector("#mail-mb-create").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/mailboxes" && c.method === "POST" && c.body?.local === "joule"));
  assert.match(stage.textContent, /spec\.pdf/);
  await click(stage.querySelector("#mail-reply-btn"));
  stage.querySelector("#mail-to").value = "alice@example.test";
  stage.querySelector("#mail-body").value = "收到";
  stage.querySelector("#mail-send-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/mail/send" && c.method === "POST" && c.body?.replyToId === "a".repeat(64)));
});

test("cron 模块覆盖农历任务渲染、编辑预填、实时预览与新建", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (url === "/admin/ops-settings") return Response.json({ revision: "r1", value: { sendLimits: {}, defaults: { consolidate: false }, threads: {} } });
    if (url === "/admin/schedules" && method === "GET") {
      return Response.json([
        { id: "11111111-1111-4111-8111-111111111111", name: "农历中秋", prompt: "祝节日快乐", conversation: "owner", status: "active", rule: { kind: "lunar", freq: "yearly", month: 8, day: 15, hour: 9, minute: 0, leap: "skip" }, runs: [], failures: 0, next_fire_at: Date.UTC(2030, 8, 12, 1, 0) },
      ]);
    }
    if (url === "/admin/schedules" && method === "POST") {
      return Response.json({ id: "22222222-2222-4222-8222-222222222222", ...body, status: "active", runs: [], failures: 0, next_fire_at: Date.UTC(2050, 0, 23, 1, 0) }, { status: 201 });
    }
    throw new Error("unexpected " + method + " " + url);
  };

  const { stage, sync, render } = setupStage(document, d7Bundle.renderCron, "cron");
  await sync.loadModuleData("cron");
  render();
  await settle();

  assert.match(stage.textContent, /夜间记忆整理 \(关闭\)/);
  assert.match(stage.textContent, /每年农历八月十五 09:00/);
  await click(stage.querySelector('[data-cron-edit="11111111-1111-4111-8111-111111111111"]'));
  await settle();
  assert.equal(stage.querySelector("#cron-new-kind").value, "lunar_yearly");
  assert.equal(stage.querySelector("#cron-lunar-month").value, "8");
  assert.equal(stage.querySelector("#cron-lunar-day").value, "15");
  await click(stage.querySelector("#cron-cancel-edit"));
  await settle();

  const kindSel = stage.querySelector("#cron-new-kind");
  kindSel.value = "lunar_once";
  kindSel.dispatchEvent(new window.Event("change", { bubbles: true }));
  const setIn = (sel, val, ev = "input") => {
    const el = stage.querySelector(sel);
    el.value = val;
    el.dispatchEvent(new window.Event(ev, { bubbles: true }));
  };
  setIn("#cron-new-name", "测试农历一次");
  setIn("#cron-new-prompt", "新年提醒");
  setIn("#cron-lunar-year", "2050");
  setIn("#cron-lunar-month", "1", "change");
  setIn("#cron-lunar-day", "1", "change");
  setIn("#cron-new-time", "09:00");
  assert.match(stage.querySelector("#cron-preview").textContent, /一次性农历 · 2050年正月初一 09:00/);

  stage.querySelector("#cron-add-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  const postCall = calls.find(c => c.url === "/admin/schedules" && c.method === "POST");
  assert.ok(postCall);
  assert.equal(postCall.body.rule.kind, "lunar");
  assert.equal(postCall.body.rule.freq, "once");
  assert.equal(postCall.body.rule.year, 2050);
});

test("sandbox、diag 与 proposals 模块覆盖存储模式切换/GC、文件编辑、工具策略及提案审批", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const prevLoc = globalThis.location;
  globalThis.history = { replaceState() {}, pushState() {} };
  const wsDefaultId = "sbx:" + "1".repeat(64);
  let fileContent = "初始正文";
  let storageMode = "scratch";
  let layerfsBorrowed = false;
  let layerfsStoreEpoch = 0;
  let proposalStatus = "pending";
  let inboxStatus = "unread";
  const calls = [];

  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body && typeof opts.body === "string" && opts.body.startsWith("{") ? JSON.parse(opts.body) : opts?.body;
    calls.push({ method, url, body });
    if (url === "/admin/threads/owner/workspace/resources") {
      return Response.json({
        assignedSandboxId: wsDefaultId, capacity: 256,
        resources: [{ id: wsDefaultId, owner: "owner", createdAt: 0, kind: "cloudflare", providerId: "cloudflare", name: "owner", isDefault: true, runningSubagents: 0, storage: storageMode }],
      });
    }
    if (url.startsWith("/admin/threads/owner/workspace/storage") && method === "PUT") {
      storageMode = body.storage;
      return Response.json({ storage: storageMode });
    }
    if (url.startsWith("/admin/threads/owner/workspace/gc") && method === "POST") {
      return Response.json({ deleted: 1, freedBytes: 128 });
    }
    if (url.startsWith("/admin/threads/owner/workspace/reset-layerfs") && method === "POST") {
      layerfsStoreEpoch += 1;
      return Response.json({
        reset: true,
        previousStoreKey: "a".repeat(32),
        storeKey: "b".repeat(32),
        storeEpoch: layerfsStoreEpoch,
        deletedObjects: 1,
      });
    }
    if (url.startsWith("/admin/threads/owner/workspace/file") && method === "GET") {
      return new Response(fileContent, { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    if (url.startsWith("/admin/threads/owner/workspace/file") && method === "PUT") {
      if (url.includes("fail-rename.txt")) {
        return Response.json({ error: "unavailable" }, { status: 500 });
      }
      fileContent = String(body ?? "");
      return Response.json({ key: "reports/a.txt", bytes: fileContent.length });
    }
    if (url.startsWith("/admin/threads/owner/workspace/file") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    if (url.startsWith("/admin/threads/owner/workspace")) {
      return Response.json({
        container: "running", storage: storageMode,
        scratch: { hasBackup: true, sizeBytes: 512, updatedAt: 1, expiresAt: 2 },
        layerfs: {
          configured: true, storeKey: layerfsStoreEpoch > 0 ? "b".repeat(32) : "a".repeat(32), storeEpoch: layerfsStoreEpoch, ...(layerfsBorrowed ? { borrowed: true } : {}), objects: layerfsStoreEpoch > 0 ? 0 : 1, bytes: layerfsStoreEpoch > 0 ? 0 : 256, maxBytes: 1024 * 1024,
          lastColdStart: {
            startedAt: 1700000000000,
            operation: "exec",
            totalMs: 420,
            phases: { reset: 12, credentials: 8, mount: 310, execute: 50, commit: 40 },
            mountLockWaitMs: 125, mountLockHoldMs: 185,
            helper: { ms: 152, steps: [{ name: "connect", ms: 82, spans: [] }] },
            commitStatus: "committed",
            committed: true,
          },
          warm: {
            updatedAt: 1700000001000,
            windowSize: 128,
            totalOps: 5,
            coldStarts: 1,
            commitCounts: { committed: 1, unchanged: 2, skipped: 1, failed: 0, unknown: 1 },
            coldCommitCounts: { committed: 1, unchanged: 0, skipped: 0, failed: 0, unknown: 0 },
            byOperation: {
              read: {
                count: 1, windowCount: 1, failedCount: 0,
                commitCounts: { committed: 0, unchanged: 0, skipped: 1, failed: 0, unknown: 0 },
                totalMs: { count: 1, windowCount: 1, p50: 8, p95: 8, min: 8, max: 8, avg: 8 },
                breakdown: {},
              },
              exec: {
                count: 4, windowCount: 4, failedCount: 0,
                commitCounts: { committed: 1, unchanged: 2, skipped: 0, failed: 0, unknown: 1 },
                totalMs: { count: 4, windowCount: 4, p50: 35, p95: 60, min: 20, max: 60, avg: 38 },
                commitMs: { count: 4, windowCount: 4, p50: 15, p95: 25, min: 10, max: 25, avg: 16 },
                breakdown: { daemonMs: { count: 4, windowCount: 4, p50: 4, p95: 7, min: 3, max: 7, avg: 4.5 } },
              },
            },
            byCommitStatus: {
              unchanged: {
                count: 2, windowCount: 2, failedCount: 0,
                commitCounts: { committed: 0, unchanged: 2, skipped: 0, failed: 0, unknown: 0 },
                totalMs: { count: 2, windowCount: 2, p50: 25, p95: 30, min: 20, max: 30, avg: 25 },
                breakdown: {},
              },
            },
            samplingOverheadMs: { count: 6, windowCount: 6, p50: 0.4, p95: 0.9, min: 0.2, max: 0.9, avg: 0.5 },
          },
        },
        objects: { files: [{ key: "reports/a.txt", bytes: fileContent.length, uploadedAt: Date.now() }], totalBytes: fileContent.length, truncated: false },
        lifecycle: {
          phase: "running_keepalive",
          keepaliveActive: true,
          keepaliveArmed: true,
          prewarmedPending: false,
          idleTimeoutMs: 600_000,
          baseExpiresAt: 1000,
          idleExpiresAt: 2000,
          recentActiveOps: 3,
          workspaceOpCount: 4,
          coldStartCount: 1,
          coldStartRatio: 0.25,
          warmHitCount: 3,
          workspaceErrorCount: 0,
          workspaceErrorRate: 0,
          keepaliveArmedCount: 1,
          keepaliveHitCount: 1,
          keepaliveCappedCount: 0,
          keepaliveExtraSec: 45,
          prewarmAttempts: 1,
          prewarmCoalesced: 0,
          prewarmHits: 1,
          prewarmWasted: 0,
          prewarmFailures: 0,
          prewarmErrorRate: 0,
          prewarmHitRate: 1,
          prewarmExtraSec: 0,
          extraContainerSeconds: 45,
          firstOpCount: 1,
          lastFirstOpMs: 380,
          firstOpP50Ms: 380,
          firstOpP95Ms: 380,
        },
      });
    }
    if (url === "/admin/health") return Response.json({ overall: "ready", sampledAt: 1, commit: "a".repeat(40), components: { worker: "ready", bridge: "ready", model: "ready", requests: "ready", r2: "ready", events: "ready", schedule: "ready", sandbox: "ready", mcp: "ready" }, alerts: null, requests: null, r2: null });
    if (url.startsWith("/admin/logs?")) return Response.json({ logs: [{ seq: 1, at: Date.now(), level: "error", subsystem: "events", event: "gmail_poll_failed", code: "upstream_503", fingerprint: "deadbeef", thread: "owner", actor: "thread" }] });
    if (url.startsWith("/admin/alerts")) return Response.json({ alerts: [] });
    if (url === "/admin/ops-settings" && method === "GET") return Response.json({ revision: "r1", value: { sendLimits: { perChatMinute: 6, perChatHour: 60, chatBreakerMinutes: 10, globalMinute: 30, globalBreakerMinutes: 5 }, alertOwner: true, alertThrottleMinutes: 10, ownerAlertThrottleMinutes: 10, defaults: { rawDays: 7, rawHardMaxDays: 30, summaryDays: 30, eventsDays: 7, consolidate: true }, threads: {} } });
    if (url === "/admin/ops-settings" && method === "PUT") return Response.json({ ok: true });
    if (url === "/admin/tool-policy" && method === "GET") {
      return Response.json({
        revision: "pol-r1", updatedAt: null,
        value: { owner: ["send_message", "subagent"], autonomous: ["send_message"], external: ["send_message"] },
        defaults: { owner: ["send_message", "subagent"], autonomous: ["send_message"], external: ["send_message"] },
        domains: [{ id: "owner", label: "主人" }, { id: "autonomous", label: "自主" }, { id: "external", label: "外部" }],
        categories: [{ id: "orchestration", label: "编排" }],
        catalog: [{ id: "subagent", category: "orchestration", label: "子任务", defaultOwner: true, defaultAutonomous: true, defaultExternal: true, ownerLocked: true }],
      });
    }
    if (url === "/admin/tool-policy" && method === "PUT") return Response.json({ ok: true });
    if (url.startsWith("/admin/proposals") && method === "GET") {
      return Response.json({ proposals: [{ id: "p1111111-1111-4111-8111-111111111111", tier: 2, action: "mail_send", summary: "发周报邮件", payloadJson: "{}", sourceThread: "owner", status: proposalStatus, resultJson: null, createdAt: Date.now(), decidedAt: null }] });
    }
    if (url === "/admin/proposals/p1111111-1111-4111-8111-111111111111/approve") { proposalStatus = "approved"; return Response.json({ id: "p1111111-1111-4111-8111-111111111111", status: "approved" }); }
    if (url === "/admin/mind/inbox") {
      return Response.json({ items: [{ id: "i1111111-1111-4111-8111-111111111111", channel: "email", sourceThread: "owner", senderId: "alice@example.test", senderLabel: "Alice", summary: "周报确认", rawExcerpt: "请确认", status: inboxStatus, createdAt: Date.now(), updatedAt: Date.now() }] });
    }
    if (url === "/admin/mind/inbox/i1111111-1111-4111-8111-111111111111/ack") { inboxStatus = "acked"; return Response.json({ id: "i1111111-1111-4111-8111-111111111111", status: "acked" }); }
    throw new Error("unexpected " + method + " " + url);
  };

  try {
    globalThis.location = { hostname: "127.0.0.1", protocol: "http:", host: "127.0.0.1", origin: "http://127.0.0.1", pathname: "/admin/", search: "", hash: "", href: "http://127.0.0.1/admin/", assign() {} };

    // 1. Sandbox: file preview/edit/save + storage switch + LayerFS GC
    const sb = setupStage(document, d7Bundle.renderSandbox, "sandbox");
    await sb.sync.loadModuleData("sandbox");
    sb.render();
    await settle();
    assert.match(sb.stage.textContent, /保温中/);
    assert.match(sb.stage.textContent, /冷启 25%/);
    assert.match(sb.stage.textContent, /P50 380ms/);
    assert.match(sb.stage.textContent, /\+45s/);
    assert.equal(sb.stage.querySelector("#sb-editor").value, "初始正文");
    sb.stage.querySelector("#sb-editor").value = "更新后的正文";
    sb.stage.querySelector("#sb-editor").dispatchEvent(new window.Event("input", { bubbles: true }));
    await click(sb.stage.querySelector("#sb-save-file"));
    await settle();
    assert.ok(calls.some(c => c.method === "PUT" && c.url.includes("/workspace/file") && c.body === "更新后的正文"));

    await click(sb.stage.querySelector('[data-sb-mode="layerfs"]'));
    await settle();
    assert.ok(calls.some(c => c.method === "PUT" && c.url.includes("/workspace/storage") && c.body?.storage === "layerfs"));
    const diagPanel = sb.stage.querySelector(".sb-layerfs-diag");
    assert.ok(diagPanel, "expected LayerFS diagnostics panel when switched to layerfs");
    assert.ok(diagPanel.textContent.includes("实际提交 2"));
    assert.ok(diagPanel.textContent.includes("无变更 2"));
    assert.ok(diagPanel.textContent.includes("未调用 1"));
    assert.ok(diagPanel.textContent.includes("提交失败 0"));
    assert.ok(diagPanel.textContent.includes("结果未知 1"));
    assert.ok(diagPanel.textContent.includes("P50 35 ms"));
    assert.ok(diagPanel.textContent.includes("P95 60 ms"));
    assert.ok(diagPanel.textContent.includes("等锁 125 ms · 持锁 185 ms · 助手 152 ms · connect 82 ms"));
    await click(sb.stage.querySelector("#sb-gc"));
    await click(sb.stage.querySelector("#sb-gc"));
    await settle();
    assert.ok(calls.some(c => c.method === "POST" && c.url.includes("/workspace/gc")));

    // LayerFS reset button opens explicit confirmation copy, supports cancel, and invokes POST /reset-layerfs on confirm
    const resetBtn = sb.stage.querySelector("#sb-reset-layerfs");
    assert.ok(resetBtn, "expected LayerFS reset button for non-borrowed layerfs workspace");
    await click(resetBtn);
    await settle();
    const confirmCard = sb.stage.querySelector(".sb-reset-confirm");
    assert.ok(confirmCard, "expected LayerFS reset confirmation dialog");
    assert.match(confirmCard.textContent, /清空当前工作区 LayerFS 提交历史/);
    assert.match(confirmCard.textContent, /r2:\/\/ 持久文件/);
    await click(sb.stage.querySelector("#sb-reset-layerfs-cancel"));
    await settle();
    assert.equal(sb.stage.querySelector(".sb-reset-confirm"), null);
    assert.equal(calls.some(c => c.method === "POST" && c.url.includes("/workspace/reset-layerfs")), false);

    await click(sb.stage.querySelector("#sb-reset-layerfs"));
    await settle();
    await click(sb.stage.querySelector("#sb-reset-layerfs-confirm"));
    await settle();
    assert.ok(calls.some(c => c.method === "POST" && c.url.includes("/workspace/reset-layerfs")));
    assert.equal(sb.stage.querySelector(".sb-reset-confirm"), null);

    // Borrowed child sandbox must hide LayerFS reset button
    layerfsBorrowed = true;
    await sb.sync.loadWorkspace(wsDefaultId);
    await settle();
    assert.equal(sb.stage.querySelector("#sb-reset-layerfs"), null);
    layerfsBorrowed = false;

    // Rename failure must NOT delete original file
    await click(sb.stage.querySelector("#sb-rename-file"));
    await settle();
    sb.stage.querySelector("#sb-rename-input").value = "reports/fail-rename.txt";
    sb.stage.querySelector("#sb-rename-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(calls.some(c => c.method === "DELETE" && c.url.includes("/workspace/file")), false);

    // 2. Diag: logs + tool-policy PUT
    const dg = setupStage(document, d7Bundle.renderDiag, "diag");
    await dg.sync.loadModuleData("diag");
    dg.render();
    await settle();
    assert.match(dg.stage.textContent, /gmail_poll_failed/);
    dg.state.diag.subtab = "policy";
    dg.render();
    await settle();
    await click(dg.stage.querySelector('[data-pol="auto:subagent"]'));
    await click(dg.stage.querySelector("#pol-save"));
    await settle();
    assert.ok(calls.some(c => c.method === "PUT" && c.url === "/admin/tool-policy" && c.body?.value?.autonomous?.includes("subagent")));

    dg.state.diag.subtab = "ops";
    dg.render();
    await settle();
    await click(dg.stage.querySelector("#ops-ka-tog"));
    await click(dg.stage.querySelector("#ops-pw-tog"));
    await click(dg.stage.querySelector("#ops-inline-commit-tog"));
    dg.stage.querySelector("#ops-ka-idle").value = "12";
    dg.stage.querySelector("#ops-scratch-inst").value = "basic";
    dg.stage.querySelector("#ops-set-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle();
    const opsPut = calls.find(c => c.method === "PUT" && c.url === "/admin/ops-settings");
    assert.equal(opsPut?.body?.value?.sandbox?.keepalive?.enabled, true);
    assert.equal(opsPut?.body?.value?.sandbox?.keepalive?.idleMs, 12 * 60_000);
    assert.equal(opsPut?.body?.value?.sandbox?.prewarm?.enabled, true);
    assert.equal(opsPut?.body?.value?.sandbox?.inlineCommit, false);
    assert.equal(opsPut?.body?.value?.sandbox?.scratchInstance, "basic");

    // 3. Proposals & external inbox
    const pr = setupStage(document, d7Bundle.renderProposal, "proposals");
    await pr.sync.loadModuleData("proposals");
    pr.render();
    await settle();
    assert.match(pr.stage.textContent, /发周报邮件/);
    await click(pr.stage.querySelector('[data-p-act="approve:p1111111-1111-4111-8111-111111111111"]'));
    await settle();
    assert.match(pr.stage.textContent, /已批准/);

    pr.state.proposals.subtab = "inbox";
    pr.render();
    await settle();
    await click(pr.stage.querySelector('[data-ex-act="ack:i1111111-1111-4111-8111-111111111111"]'));
    await settle();
    assert.ok(calls.some(c => c.url === "/admin/mind/inbox/i1111111-1111-4111-8111-111111111111/ack" && c.method === "POST"));
  } finally {
    globalThis.location = prevLoc;
  }
});
