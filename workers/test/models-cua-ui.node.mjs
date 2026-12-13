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
  let phone1Alias = undefined;
  let pixel9Url = "https://pixel9.example.test/mcp";

  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (method === "GET" && url === "/admin/mcp/servers") {
      return Response.json({
        servers: [
          {
            server: {
              id: "notion", enabled: true,
              transport: { kind: "streamable-http", url: "https://mcp.notion.com/mcp", headers: {} },
              credential: { kind: "oauth", accountId: "a", revision: "1", clientMetadataUrl: "https://a.test/c" },
              access: { kind: "owner-private", revision: "r1" },
              tools: { allow: ["notion-search"], readOnly: ["notion-search"] },
              replay: "unsafe", resourceAllow: ["notion://docs/"],
            },
            revision: "r1", credentialSet: false,
          },
          {
            server: {
              id: "linear", enabled: true,
              transport: { kind: "streamable-http", url: "https://mcp.linear.app/mcp", headers: {} },
              credential: { kind: "oauth", accountId: "b", revision: "2", clientMetadataUrl: "https://b.test/c" },
              access: { kind: "owner-private", revision: "r2" },
              tools: { allow: ["linear-list"], readOnly: ["linear-list"] },
              replay: "unsafe", resourceAllow: [],
            },
            revision: "r2", credentialSet: true,
          },
        ],
      });
    }
    if (method === "POST" && /^\/admin\/mcp\/(notion|linear)\/login-link$/.test(url)) return Response.json({ url: "https://mcp.example.test/oauth" });
    if (method === "POST" && /^\/admin\/mcp\/(notion|linear)\/logout$/.test(url)) return Response.json({ ok: true });
    if (method === "POST" && /^\/admin\/mcp\/(notion|linear)\/refresh$/.test(url)) return Response.json({ results: [] });
    if (method === "POST" && url === "/admin/mcp/manage") return Response.json({ ok: true });
    if (method === "GET" && url === "/admin/cua/devices") {
      const devs = [
        { id: "relay:desktop1234", name: "MacBook", defaultName: "MacBook", os: "macos", status: "online" },
      ];
      if (!androidRemoved) {
        devs.push({
          id: "android:phone-1", name: phone1Alias ?? "Pixel", defaultName: "Pixel", ...(phone1Alias !== undefined ? { alias: phone1Alias } : {}), os: "android", status: "ready",
          arc: { url: "https://phone.example.test/mcp", auth: "token", enabled: true, revision: "arc-1", credentialSet: true, ready: true },
        });
      }
      if (androidCreated) {
        devs.push({
          id: "android:pixel-9", name: "pixel-9", defaultName: "pixel-9", os: "android", status: "ready",
          arc: { url: pixel9Url, auth: "oauth", scope: "device:read", enabled: true, revision: "arc-2", credentialSet: false, ready: false },
        });
      }
      return Response.json({
        setup: "new", bridgeUrl: "wss://agent.example/mcp/reverse/cua", configured: true, enabled: true, online: true, available: true, revision: "cua-dir-rev-1",
        tools: ["list_spaces", "list_tools", "call_tool"],
        devices: devs,
      });
    }
    if (method === "POST" && url === "/admin/cua/pair") return Response.json({ ticket: "pair-ticket", expires: Date.now() + 150, origin: "https://agent.example" });
    if (method === "PUT" && url === "/admin/cua/setup") return Response.json({ saved: true });
    if (method === "PUT" && url === "/admin/cua/name") {
      if (body.expectedRevision !== "cua-dir-rev-1" || body.expectedName !== (phone1Alias ?? "")) {
        return Response.json({ error: "conflict" }, { status: 409 });
      }
      phone1Alias = body.name ? body.name : undefined;
      return Response.json({ name: body.name });
    }
    if (method === "POST" && url.startsWith("/admin/cua/android/devices/") && url.endsWith("/oauth/start")) {
      return Response.json({ url: "https://arc.example.test/oauth" });
    }
    if (method === "PUT" && url === "/admin/cua/android/devices") {
      androidCreated = true;
      pixel9Url = body.url;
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

  // MCP OAuth 登录链接([data-mcp-oauth] -> login-link)、目录刷新([data-mcp-oauth-refresh])、登出([data-mcp-logout])及新增认证选项
  await click(stage.querySelector('[data-mcp-oauth="notion"]'));
  await click(stage.querySelector('[data-mcp-tog="notion"]'));
  await click(stage.querySelector('[data-mcp-open="linear"]'));
  await settle();
  await click(stage.querySelector('[data-mcp-oauth-refresh="linear"]'));
  await click(stage.querySelector('[data-mcp-logout="linear"]'));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/mcp/notion/login-link" && c.method === "POST"));
  assert.ok(calls.some(c => c.url === "/admin/mcp/linear/refresh" && c.method === "POST"));
  assert.ok(calls.some(c => c.url === "/admin/mcp/linear/logout" && c.method === "POST"));
  assert.ok(calls.some(c => c.url === "/admin/mcp/manage" && c.body?.action === "disable"));

  const setVal = (sel, val, evName = "input") => {
    const el = stage.querySelector(sel);
    el.value = val;
    el.dispatchEvent(new window.Event(evName, { bubbles: true }));
  };
  assert.ok(stage.querySelector('#mcp-new-auth option[value="none"]'));
  setVal("#mcp-new-id", "docs");
  setVal("#mcp-new-auth", "none", "change");
  setVal("#mcp-new-url", "https://docs.example.test/mcp");
  stage.querySelector("#mcp-add-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/mcp/manage" && c.body?.action === "put" && c.body?.server?.id === "docs" && c.body?.server?.auth === "none"));

  setVal("#mcp-new-id", "scoped-oauth");
  setVal("#mcp-new-auth", "oauth", "change");
  setVal("#mcp-new-url", "https://oauth.example.test/mcp");
  setVal("#mcp-new-scope", "read write");
  stage.querySelector("#mcp-add-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/mcp/manage" && c.body?.action === "put" && c.body?.server?.id === "scoped-oauth" && c.body?.server?.scope === "read write"));

  setVal("#mcp-new-id", "edge-ws");
  setVal("#mcp-new-auth", "reverse-websocket", "change");
  setVal("#mcp-new-url", "");
  stage.querySelector("#mcp-add-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  const revPut = calls.find(c => c.url === "/admin/mcp/manage" && c.body?.action === "put" && c.body?.server?.id === "edge-ws");
  assert.deepEqual(revPut?.body?.server, { id: "edge-ws", transport: "reverse-websocket" });

  // Switch to Cua subtab
  state.mcp.subtab = "cua";
  render();
  await settle();
  assert.match(stage.textContent, /MacBook/);
  assert.match(stage.textContent, /Pixel/);
  assert.equal(stage.querySelector("#cua-arc-add"), null);

  // Cua pairing & #cua-setup-form (Windows command passes -Origin & -Ticket)
  await click(stage.querySelector("#cua-pair-btn"));
  await settle();
  const platSel = stage.querySelector("[data-pc-plat]");
  assert.ok(platSel);
  platSel.value = "win";
  platSel.dispatchEvent(new window.Event("change", { bubbles: true }));
  await settle();
  assert.match(stage.querySelector(".mcp-cmd-box").textContent, /-Origin 'https:\/\/agent\.example' -Ticket 'pair-ticket'/);

  setVal("#cua-setup-token", "a".repeat(32));
  stage.querySelector("#cua-setup-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/cua/setup" && c.method === "PUT" && c.body?.token === "a".repeat(32)));

  // Add Android ARC device via #cua-arc-form (OAuth + scope) & trigger OAuth login
  setVal("#arc-in-id", "pixel-9");
  setVal("#arc-in-name", "Pixel 9");
  setVal("#arc-in-url", "https://pixel9.example.test/mcp");
  setVal("#arc-in-auth", "oauth", "change");
  setVal("#arc-in-scope", "device:read");
  stage.querySelector("#cua-arc-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  const putArc = calls.find(c => c.url === "/admin/cua/android/devices" && c.method === "PUT");
  assert.deepEqual(putArc.body, {
    id: "android:pixel-9", name: "Pixel 9", url: "https://pixel9.example.test/mcp", auth: "oauth", scope: "device:read", enabled: true, expectedRevision: "absent",
  });
  // Edit existing Android ARC device (sends expectedRevision: "arc-2")
  await click(stage.querySelector('[data-cua-sel="android:pixel-9"]'));
  await click(stage.querySelector('[data-cua-oauth="android:pixel-9"]'));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/cua/android/devices/android%3Apixel-9/oauth/start" && c.method === "POST"));
  await click(stage.querySelector('[data-cua-edit="android:pixel-9"]'));
  await settle();
  setVal("#arc-in-url", "https://pixel9-v2.example.test/mcp");
  stage.querySelector("#cua-arc-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  const editArc = calls.filter(c => c.url === "/admin/cua/android/devices" && c.method === "PUT").at(-1);
  assert.equal(editArc.body.expectedRevision, "arc-2");
  assert.equal(editArc.body.url, "https://pixel9-v2.example.test/mcp");

  // Select android:phone-1, rename device (uses directory revision & expectedName=""), then reset to ""
  await click(stage.querySelector('[data-cua-sel="android:phone-1"]'));
  await click(stage.querySelector('[data-ren-open="android:phone-1"]'));
  assert.equal(stage.querySelector('[data-ren-in="android:phone-1"]').value, "");
  setVal('[data-ren-in="android:phone-1"]', "新像素");
  await click(stage.querySelector('[data-ren-save="android:phone-1"]'));
  await settle();
  const renameSet = calls.find(c => c.url === "/admin/cua/name" && c.body?.name === "新像素");
  assert.deepEqual(renameSet.body, {
    space: "android:phone-1", name: "新像素", expectedName: "", expectedRevision: "cua-dir-rev-1",
  });

  await click(stage.querySelector('[data-ren-open="android:phone-1"]'));
  setVal('[data-ren-in="android:phone-1"]', "");
  await click(stage.querySelector('[data-ren-save="android:phone-1"]'));
  await settle();
  const renameClr = calls.filter(c => c.url === "/admin/cua/name").at(-1);
  assert.deepEqual(renameClr.body, {
    space: "android:phone-1", name: "", expectedName: "新像素", expectedRevision: "cua-dir-rev-1",
  });

  // Two-step delete Android ARC device
  await click(stage.querySelector('[data-cua-del="android:phone-1"]'));
  await click(stage.querySelector('[data-cua-del="android:phone-1"]'));
  await settle();
  assert.ok(calls.some(c => c.url === "/admin/cua/android/devices/android%3Aphone-1" && c.method === "DELETE"));
});
