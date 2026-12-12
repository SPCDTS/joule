import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

const d7Bundle = await bundleModule({
  contents: [
    'export * from "./browser/d7-state";',
    'export * from "./browser/d7-sync";',
    'export { renderModel } from "./browser/modules/model";',
    'export { renderMcp } from "./browser/modules/mcp";',
  ].join("\n"),
});

function setupStage(document, renderFn) {
  const stage = document.getElementById("module-stage");
  const state = d7Bundle.createInitialState();
  const toasts = [];
  let currentMod = "model";
  const ctx = {
    replies: {},
    sync: null,
    refresh: () => renderFn(stage, state, ctx),
    rehydrate: () => {},
    refreshIfActive: (id) => { if (id === currentMod) renderFn(stage, state, ctx); },
    isModuleActive: (id) => id === currentMod,
    setSubtab: (_id, sub) => { state.mcp.subtab = sub; renderFn(stage, state, ctx); },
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
  return {
    stage,
    state,
    sync,
    ctx,
    toasts,
    setCurrentMod: (m) => { currentMod = m; },
    render: () => renderFn(stage, state, ctx),
  };
}

test("model 模块支持主/子/后台模型保存与清空、replyGuard 切换及 Codex 账号管理", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const puts = [];
  const codexCalls = [];
  let subModel = { provider: "openai-codex", id: "gpt-6-astra", reasoningEffort: "high" };
  let bgModel;
  let replyGuard = true;

  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    if (method === "GET" && url === "/admin/model") {
      return Response.json({
        revision: "0123456789abcdef",
        current: { provider: "deepseek", id: "deepseek-chat" },
        ...(subModel ? { subagent: subModel } : {}),
        ...(bgModel ? { background: bgModel } : {}),
        providers: [
          { id: "deepseek", name: "DeepSeek", available: true, models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }, { id: "deepseek-reasoner", name: "DeepSeek Reasoner", efforts: ["low", "medium", "high"] }] },
          { id: "openai-codex", name: "ChatGPT 订阅", available: false, reason: "reauth_required", models: [] },
        ],
        codex: {
          status: "reauth_required", loggedIn: false, needsReauth: true, hasCredential: true,
          accounts: [{ accountId: "11111111-1111-4111-8111-111111111111", email: "owner@example.test", active: true }],
        },
      });
    }
    if (method === "PUT" && url === "/admin/model") {
      puts.push(body);
      if ("subagentModel" in body) subModel = body.subagentModel ?? undefined;
      if ("backgroundModel" in body) bgModel = body.backgroundModel ?? undefined;
      return Response.json({
        revision: "fedcba9876543210",
        current: body.model,
        ...(subModel ? { subagent: subModel } : {}),
        ...(bgModel ? { background: bgModel } : {}),
        providers: [{ id: "deepseek", name: "DeepSeek", available: true, models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }, { id: "deepseek-reasoner", name: "DeepSeek Reasoner", efforts: ["low", "medium", "high"] }] }],
        codex: { status: "logged_out", loggedIn: false, needsReauth: false, hasCredential: false, accounts: [] },
      });
    }
    if (method === "GET" && url === "/admin/settings") {
      return Response.json({
        revision: "0123456789abcdef",
        value: { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: [], replyGuard, model: { provider: "deepseek", id: "deepseek-chat" } },
        defaults: { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: [], replyGuard: true, model: { provider: "deepseek", id: "deepseek-chat" } },
      });
    }
    if (method === "PUT" && url === "/admin/settings") {
      puts.push(body);
      replyGuard = Boolean(body.value.replyGuard);
      return Response.json({ revision: "1122334455667788", value: body.value, defaults: body.value, applied: true });
    }
    if (method === "POST" && url.startsWith("/admin/model/oauth/codex/")) {
      codexCalls.push({ url, body });
      if (url.endsWith("/start")) return Response.json({ ticket: "b".repeat(43), expiresAt: Date.now() + 600_000 });
      return Response.json({
        revision: "2233445566778899",
        current: { provider: "deepseek", id: "deepseek-chat" },
        providers: [{ id: "deepseek", name: "DeepSeek", available: true, models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }] }],
        codex: { status: "ready", loggedIn: true, needsReauth: false, hasCredential: true, accounts: [] },
      });
    }
    throw new Error("unexpected " + method + " " + url);
  };

  const { stage, state, sync, render } = setupStage(document, d7Bundle.renderModel);
  await sync.loadModuleData("model");
  render();
  await settle();

  assert.equal(state.model.subagent.provider, "openai-codex");
  assert.equal(state.model.subagent.id, "gpt-6-astra");

  // 预设「全跟随主模型」清空子任务与后台模型并保存
  await click(stage.querySelector('[data-m-preset="follow"]'));
  await click(stage.querySelector("#m-save"));
  await settle();
  assert.equal(puts[0].subagentModel, null);
  assert.equal(puts[0].backgroundModel, null);

  // 选择子任务模型与推理强度并保存
  const subSel = stage.querySelector("#m-sub-sel");
  subSel.value = "deepseek/deepseek-reasoner";
  subSel.dispatchEvent(new window.Event("change", { bubbles: true }));
  const subEff = stage.querySelector("#m-sub-eff");
  subEff.value = "medium";
  subEff.dispatchEvent(new window.Event("change", { bubbles: true }));
  await click(stage.querySelector("#m-save"));
  await settle();
  assert.deepEqual(puts[1].subagentModel, { provider: "deepseek", id: "deepseek-reasoner", reasoningEffort: "medium" });

  // 切换 replyGuard
  await click(stage.querySelector("#m-reply-guard"));
  await settle();
  assert.equal(puts.at(-1).value.replyGuard, false);

  // Codex 目录刷新与配对开始
  await click(stage.querySelector("#m-codex-refresh"));
  await click(stage.querySelector("#m-codex-oauth"));
  await settle();
  assert.ok(codexCalls.some(c => c.url === "/admin/model/oauth/codex/catalog"));
  assert.ok(codexCalls.some(c => c.url === "/admin/model/oauth/codex/start"));
});

test("mcp 与 cua 模块覆盖 MCP 授权/启停、桌面配对、Cua 启用及 Android ARC 增删改", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  let androidCreated = false;
  let androidRemoved = false;

  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (method === "GET" && url === "/admin/mcp/servers") {
      return Response.json({
        servers: [{
          server: {
            id: "notion", enabled: true,
            transport: { kind: "streamable-http", url: "https://mcp.notion.com/mcp", headers: {} },
            credential: { kind: "oauth", accountId: "a", revision: "1", clientMetadataUrl: "https://a.test/c" },
            access: { kind: "owner-private", revision: "r1" },
            tools: { allow: ["notion-search"], readOnly: ["notion-search"] },
            replay: "unsafe", resourceAllow: ["notion://docs/"],
          },
          revision: "r1", credentialSet: false,
        }],
      });
    }
    if (method === "POST" && url === "/admin/mcp/notion/login-link") return Response.json({ url: "https://mcp.example.test/oauth" });
    if (method === "POST" && url === "/admin/mcp/notion/logout") return Response.json({ ok: true });
    if (method === "POST" && url === "/admin/mcp/notion/refresh") return Response.json({ results: [] });
    if (method === "POST" && url === "/admin/mcp/manage") return Response.json({ ok: true });
    if (method === "GET" && url === "/admin/cua/devices") {
      const devs = [
        { id: "relay:desktop1234", name: "MacBook", defaultName: "MacBook", os: "macos", status: "online" },
      ];
      if (!androidRemoved) {
        devs.push({
          id: "android:phone-1", name: "Pixel", defaultName: "Pixel", os: "android", status: "ready",
          arc: { url: "https://phone.example.test/mcp", auth: "token", enabled: true, revision: "arc-1", credentialSet: true, ready: true },
        });
      }
      if (androidCreated) {
        devs.push({
          id: "android:pixel-9", name: "pixel-9", defaultName: "pixel-9", os: "android", status: "ready",
          arc: { url: "https://pixel9.example.test/mcp", auth: "token", enabled: true, revision: "arc-2", credentialSet: true, ready: true },
        });
      }
      return Response.json({
        setup: "configured", bridgeUrl: "wss://agent.example/mcp/reverse/cua", configured: true, enabled: true, online: true, available: true, revision: "rev-1",
        tools: ["list_spaces", "list_tools", "call_tool"],
        devices: devs,
      });
    }
    if (method === "POST" && url === "/admin/cua/pair") return Response.json({ ticket: "pair-ticket", expires: Date.now() + 150, origin: "https://agent.example" });
    if (method === "PUT" && url === "/admin/cua/setup") return Response.json({ saved: true });
    if (method === "PUT" && url === "/admin/cua/name") return Response.json({ name: body.name });
    if (method === "PUT" && url === "/admin/cua/android/devices") {
      androidCreated = true;
      return Response.json({ device: { space: "android:" + body.id.replace(/^android:/, "") } });
    }
    if (method === "DELETE" && url === "/admin/cua/android/devices/android%3Aphone-1") {
      androidRemoved = true;
      return Response.json({ removed: true });
    }
    if (method === "GET" && url === "/admin/cloudflare") return Response.json({ available: true, domain: "example.test", scopes: ["workers:read"] });
    if (method === "GET" && url === "/admin/cloudflare/changes") return Response.json([]);
    throw new Error("unexpected " + method + " " + url);
  };

  const { stage, state, sync, render, setCurrentMod } = setupStage(document, d7Bundle.renderMcp);
  setCurrentMod("mcp");
  await sync.loadModuleData("mcp");
  render();
  await settle();

  // MCP OAuth 刷新、登录链接/登出及启停
  await click(stage.querySelector('[data-mcp-oauth="notion"]'));
  await click(stage.querySelector('[data-mcp-tog="notion"]'));
  assert.equal(await sync.loginMcpServer("notion"), "https://mcp.example.test/oauth");
  await sync.logoutMcpServer("notion");
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/mcp/notion/refresh" && c.method === "POST"));
  assert.ok(calls.some(c => c.url === "/admin/mcp/notion/login-link" && c.method === "POST"));
  assert.ok(calls.some(c => c.url === "/admin/mcp/notion/logout" && c.method === "POST"));
  assert.ok(calls.some(c => c.url === "/admin/mcp/manage" && c.body?.action === "disable"));

  // Switch to Cua subtab
  state.mcp.subtab = "cua";
  render();
  await settle();
  assert.match(stage.textContent, /MacBook/);
  assert.match(stage.textContent, /Pixel/);

  // Cua pairing & setup
  await click(stage.querySelector("#cua-pair-btn"));
  await settle();
  assert.ok(stage.querySelector("[data-pc-plat]"));
  assert.equal(await sync.cuaSetup("a".repeat(32)), true);
  assert.ok(calls.some(c => c.url === "/admin/cua/setup" && c.method === "PUT"));

  // Add Android ARC device via #cua-arc-form
  const setVal = (sel, val) => {
    const el = stage.querySelector(sel);
    el.value = val;
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  };
  setVal("#arc-in-id", "pixel-9");
  setVal("#arc-in-name", "Pixel 9");
  setVal("#arc-in-url", "https://pixel9.example.test/mcp");
  setVal("#arc-in-token", "tok-9");
  stage.querySelector("#cua-arc-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  const putArc = calls.find(c => c.url === "/admin/cua/android/devices" && c.method === "PUT");
  assert.deepEqual(putArc.body, {
    id: "android:pixel-9", name: "Pixel 9", url: "https://pixel9.example.test/mcp", auth: "token", token: "tok-9", enabled: true, expectedRevision: "absent",
  });

  // Select android:phone-1, rename device, and two-step delete
  await click(stage.querySelector('[data-cua-sel="android:phone-1"]'));
  await click(stage.querySelector('[data-ren-open="android:phone-1"]'));
  setVal('[data-ren-in="android:phone-1"]', "新像素");
  await click(stage.querySelector('[data-ren-save="android:phone-1"]'));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/cua/name" && c.body?.name === "新像素"));

  // Two-step delete Android ARC device
  await click(stage.querySelector('[data-cua-del="android:phone-1"]'));
  await click(stage.querySelector('[data-cua-del="android:phone-1"]'));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/cua/android/devices/android%3Aphone-1" && c.method === "DELETE"));
});
