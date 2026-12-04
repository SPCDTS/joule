import { test } from "node:test";
import assert from "node:assert/strict";
import { bundleModule, mountDom } from "./browser-harness.mjs";

test("owner connects Outlook from the source card and only redeems a callback from the initiating tab", async () => {
  const { document, click } = mountDom(undefined, { token: "synthetic-admin" });
  const csrf = "a".repeat(43), url = "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?state=" + csrf;
  const requests = [];
  globalThis.fetch = async (path, init) => {
    requests.push({ path, init });
    return Response.json(path.endsWith("/start") ? {url} : {address:"owner@example.test"});
  };
  let destination, cleared = false;
  globalThis.location = { hash:"", pathname:"/admin/", assign: value => { destination = value; } };
  globalThis.history = { replaceState: () => { cleared = true; } };
  const { outlookPanel, takeOutlookCallback } = await bundleModule("browser/outlook.ts", {
    "./app": "export const showLogin=()=>{},fail=e=>{throw e},notice=()=>{},show=()=>{},loadSources=async()=>{};",
    "./console": "export const consoleView=()=>{};",
  });
  const button = outlookPanel({address:null,reauth:false}).querySelector("button");
  document.body.append(button);
  assert.equal(button.textContent, "连接 Outlook");
  await click(button, 8);
  assert.equal(destination, url);
  globalThis.location.hash = "#code=opaque&state=" + csrf;
  const finish = takeOutlookCallback();
  assert.ok(cleared);
  await finish();
  assert.equal(requests[1].path, "/admin/outlook/complete");
  assert.deepEqual(JSON.parse(requests[1].init.body), {state:csrf,code:"opaque"});
  await takeOutlookCallback()();
  assert.equal(requests.length, 2);
  assert.match(outlookPanel({address:"owner@example.test",reauth:false}).textContent, /发件地址 owner@example.test/);
});
