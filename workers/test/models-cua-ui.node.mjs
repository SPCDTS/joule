import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

test("models 视图支持主/子/后台模型保存与清空、Codex 状态、设置保存及 MCP 授权与审批", async () => {
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const puts = [];
  let subModel = { provider: "openai-codex", id: "gpt-6-astra", reasoningEffort: "high" };
  let bgModel;

  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    if (method === "GET" && url === "/admin/model") {
      return Response.json({
        revision: "0123456789abcdef", current: { provider: "deepseek", id: "deepseek-chat" },
        ...(subModel ? { subagent: subModel } : {}), ...(bgModel ? { background: bgModel } : {}),
        providers: [
          { id: "deepseek", name: "DeepSeek", available: true, models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }, { id: "deepseek-reasoner", name: "DeepSeek Reasoner" }] },
          { id: "openai-codex", name: "ChatGPT 订阅", available: false, reason: "reauth_required", models: [] },
        ],
        codex: { status: "reauth_required", loggedIn: false, needsReauth: true, hasCredential: true, accounts: [] },
      });
    }
    if (method === "PUT" && url === "/admin/model") {
      puts.push(body);
      if ("subagentModel" in body) subModel = body.subagentModel ?? undefined;
      if ("backgroundModel" in body) bgModel = body.backgroundModel ?? undefined;
      return Response.json({
        revision: "fedcba9876543210", current: body.model,
        ...(subModel ? { subagent: subModel } : {}), ...(bgModel ? { background: bgModel } : {}),
        providers: [{ id: "deepseek", name: "DeepSeek", available: true, models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }, { id: "deepseek-reasoner", name: "DeepSeek Reasoner" }] }],
        codex: { status: "logged_out", loggedIn: false, needsReauth: false, hasCredential: false, accounts: [] },
      });
    }
    if (method === "GET" && url === "/admin/settings") {
      return Response.json({
        revision: "0123456789abcdef",
        value: { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: [], model: { provider: "deepseek", id: "deepseek-chat" } },
        defaults: { groupTrigger: "mention_or_reply", allowGroups: [], allowUsers: [], extractNamespaces: [], model: { provider: "deepseek", id: "deepseek-chat" } },
        overrides: null,
      });
    }
    if (method === "PUT" && url === "/admin/settings") {
      puts.push(body);
      return Response.json({ revision: "1122334455667788", value: body.value, defaults: body.value, overrides: body.value, applied: true });
    }
    if (url === "/admin/overview") {
      return Response.json({ commit: "abc", bridge: { connected: true, selfId: "1", ignored: 0 }, model: { provider: "deepseek", id: "deepseek-chat" }, sendRules: [], threads: [{ key: "owner", name: "主人", kind: "owner", stats: {} }, { key: "group:200000001", name: "测试群", kind: "group", stats: {} }], schedule: { active: 0, paused: 0 }, events: { held: 0 }, mcp: [], configured: {} });
    }
    if (url === "/admin/mcp/servers") {
      return Response.json({ servers: [{ server: { id: "notion", enabled: true, transport: { kind: "streamable-http", url: "https://mcp.notion.com/mcp", headers: {} }, credential: { kind: "oauth", accountId: "a", revision: "1", clientMetadataUrl: "https://a.test/c" }, access: { kind: "owner-private", revision: "r1" }, tools: { allow: ["notion-search"], readOnly: ["notion-search"] }, replay: "unsafe", resourceAllow: ["notion://docs/"] }, revision: "r1", credentialSet: true }] });
    }
    if (url.startsWith("/admin/mcp/access")) return Response.json({ grant: null });
    if (url.startsWith("/admin/mcp/approvals")) return Response.json({ approvals: [] });
    throw new Error("unexpected " + method + " " + url);
  };

  const m = await bundleModule("browser/models.ts");
  m.initModels();
  await m.loadModel();
  await m.loadSettings();
  await m.mcpUiThreads();
  await settle();

  assert.equal(document.getElementById("m-sub-model").value, "openai-codex/gpt-6-astra");
  await click(document.getElementById("m-sub-reset"));
  assert.equal(puts[0].subagentModel, null);

  document.getElementById("m-sub-model").value = "deepseek/deepseek-reasoner";
  document.getElementById("m-sub-effort").value = "medium";
  await click(document.getElementById("m-save"));
  assert.deepEqual(puts[1].subagentModel, { provider: "deepseek", id: "deepseek-reasoner", reasoningEffort: "medium" });

  document.getElementById("s-reply-guard").value = "off";
  await click(document.getElementById("s-save"));
  assert.equal(puts.at(-1).value.replyGuard, false);
  assert.equal(document.getElementById("mcp-access-server").value, "notion");
});

test("cua 视图渲染桌面与 Android ARC 设备、支持配对、改名、作用域与能力开关保存", async () => {
  const { window, document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const calls = [];
  globalThis.fetch = async (path, opts) => {
    const method = opts?.method ?? "GET", url = String(path), body = opts?.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url, body });
    if (method === "GET" && url === "/admin/cua/devices") {
      return Response.json({
        setup: "configured", bridgeUrl: "wss://agent.example/mcp/reverse/cua", configured: true, enabled: true, online: true, available: true, revision: "rev-1",
        tools: ["list_spaces", "list_tools", "call_tool"],
        grants: [{ scope: "group:200000001", spaces: ["android:phone-1"], capabilities: { "android:phone-1": ["screen"] } }],
        devices: [
          { id: "relay:desktop1234", name: "MacBook", defaultName: "MacBook", os: "macos", status: "online", scopes: [] },
          { id: "android:phone-1", name: "Pixel", defaultName: "Pixel", os: "android", status: "ready", scopes: ["group:200000001"], arc: { url: "https://phone.example.test/mcp", auth: "token", enabled: true, revision: "arc-1", credentialSet: true, ready: true } },
        ],
        threads: [{ key: "group:200000001", name: "测试群" }, { key: "private:10000003", name: "成员" }],
      });
    }
    if (method === "POST" && url === "/admin/cua/pair") return Response.json({ ticket: "pair-ticket", expires: Date.now() + 150, origin: "https://agent.example" });
    if (method === "PUT" && url === "/admin/cua/device-grants") return Response.json({ revision: "rev-2", grants: [] });
    if (method === "PUT" && url === "/admin/cua/capabilities") return Response.json({ revision: "rev-3", grants: [] });
    if (method === "PUT" && url === "/admin/cua/name") return Response.json({ name: body.name });
    if (method === "PUT" && url === "/admin/cua/android/devices") return Response.json({ device: { space: "android:" + body.id.replace(/^android:/, "") } });
    throw new Error("unexpected " + method + " " + url);
  };

  const cua = await bundleModule("browser/cua.ts");
  cua.initCuaGrants();
  await cua.loadCuaGrants();
  await settle();

  assert.equal(document.getElementById("cua-stat-online").textContent, "2 / 2");
  await click(document.getElementById("cua-pair-add"));
  assert.ok(document.querySelector('[data-pending-card]'));

  const macCb = document.querySelector('[data-space="relay:desktop1234"] input[type="checkbox"][value="group:200000001"]');
  macCb.checked = true;
  macCb.dispatchEvent(new window.Event("change", { bubbles: true }));
  await settle();
  await click(document.querySelector('[data-save-device="relay:desktop1234"]'));
  assert.deepEqual(calls.find(c => c.url === "/admin/cua/device-grants").body.scopes, ["group:200000001"]);

  const androidCard = document.querySelector('[data-space="android:phone-1"]');
  const capRow = androidCard.querySelector('[data-native-scope="group:200000001"]');
  const boxes = [...capRow.querySelectorAll('input[type="checkbox"]')];
  boxes[1].checked = true;
  boxes[1].dispatchEvent(new window.Event("change", { bubbles: true }));
  await click([...capRow.querySelectorAll("button")].find(b => b.textContent === "保存能力"));
  assert.deepEqual(calls.find(c => c.url === "/admin/cua/capabilities").body.caps, ["screen", "interaction"]);

  // el({ oninput }) updates androidDraft on input for both create and edit modes
  const typeIn = (ph, val) => {
    const inp = [...document.querySelectorAll("#cua-android-panel input")].find(n => n.placeholder === ph);
    inp.value = val;
    inp.dispatchEvent(new window.Event("input", { bubbles: true }));
  };
  await click(document.getElementById("cua-android-add"));
  typeIn("phone-1", "pixel-9");
  typeIn("https://phone1.example.com/mcp", "https://pixel9.example.test/mcp");
  typeIn("ARC Bearer Token", "tok-9");
  document.querySelector("#cua-android-panel form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.deepEqual(calls.find(c => c.url === "/admin/cua/android/devices").body, {
    id: "pixel-9", url: "https://pixel9.example.test/mcp", auth: "token", token: "tok-9", enabled: true, expectedRevision: "absent",
  });

  await click([...document.querySelectorAll('[data-space="android:phone-1"] button')].find(b => b.textContent === "编辑"));
  typeIn("显示名称（可选）", "新像素");
  document.querySelector("#cua-android-panel form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();
  assert.equal(calls.filter(c => c.url === "/admin/cua/android/devices").at(-1).body.name, "新像素");

  // Logout clears pending cards, androidDraft, and dir state
  await click([...document.querySelectorAll('[data-space="android:phone-1"] button')].find(b => b.textContent === "编辑"));
  await click(document.getElementById("cua-pair-add"));
  assert.ok(document.querySelector("[data-pending-card]"));
  assert.equal(document.getElementById("cua-android-panel").hidden, false);
  document.dispatchEvent(new window.CustomEvent("joule-logout"));
  await settle();
  assert.equal(document.querySelector("[data-pending-card]"), null);
  assert.equal(document.getElementById("cua-android-panel").hidden, true);
  assert.equal(document.getElementById("cua-stat-online").textContent, "0 / 0");
});
