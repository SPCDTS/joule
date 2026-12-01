import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

test("展开、重试和查看旧子任务只读取子列表，轮询复用未变化的会话行", async () => {
  const { document, click, settle } = mountDom(ADMIN_PAGE_HTML, { token: "synthetic-admin-test" });
  const { state, cs, renderChatNavigation, refreshChatChildren } = await bundleModule({ contents: `
    export {state} from "./browser/app";
    export {cs} from "./browser/console";
    export {renderChatNavigation,refreshChatChildren} from "./browser/chat-navigation";
  ` });
  state.overview = { threads: [{ key: "owner", name: "主人会话" }, { key: "group:test", name: "测试群" }] };
  cs.view = "chat";
  const requests = [];
  let respond;
  globalThis.fetch = (path, options) => {
    requests.push([options.method, path]);
    return new Promise(resolve => { respond = resolve; });
  };
  const item = value => document.querySelector(`ui-tree-item[value="${value}"]`);
  renderChatNavigation();
  await settle();
  const owner = item("owner");
  const tree = document.querySelector("ui-tree");
  const indicator = () => item("group:test").querySelector("ui-tree-item-indicator");

  await click(indicator());
  refreshChatChildren();
  await click(indicator());
  await click(indicator());
  assert.deepEqual(requests, [["GET", "/admin/threads/group%3Atest/subagents"]]);
  assert.equal(tree.value, "owner");

  respond(Response.json({}, { status: 503 }));
  await settle();
  await click(item("retry:group:test").querySelector("ui-tree-item-label"));
  assert.equal(requests.length, 2);
  respond(Response.json([{ id: "old", task: "早期任务", summary: "", createdAt: 1, lastActiveAt: 2, status: "done" }]));
  await settle();
  const more = () => item("more:group:test").querySelector("ui-tree-item-label");
  assert.equal(item("subagent:group:test/old"), null);
  await click(more());
  assert.equal(more().textContent, "收起");
  const child = item("subagent:group:test/old");
  assert.match(child.textContent, /早期任务/);

  renderChatNavigation();
  assert.equal(item("owner"), owner);
  assert.equal(item("subagent:group:test/old"), child);
  await click(more());
  assert.equal(item("subagent:group:test/old"), null);
  assert.equal(tree.value, "owner");
  assert.equal(cs.chatVersion, 0);
  assert.deepEqual(requests, Array(2).fill(["GET", "/admin/threads/group%3Atest/subagents"]));
});
