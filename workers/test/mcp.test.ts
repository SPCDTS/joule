import { abortAllDurableObjects, env, reset, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase, openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadMcp, manageMcp, type McpAuthority } from "../src/mcp";
import { MCP_CONFIG, connectionDigest, toolNames } from "../src/mcp/config";
import { McpConnection } from "../src/mcp/transport";
import { createSubagentCapabilityHost, installDelegatedCapabilities, type SubagentCapabilityHost } from "../src/mcp/delegated";
import type { McpApproval } from "../src/mcp/policy";
import { MCP_CATALOG_SCHEMA, compileMcpSchema, convertMcpResult, makeCatalog, mcpCodemodeResult, mcpCodemodeSchema } from "../src/mcp/schema";
import { CuaGrants } from "../src/cua/grants";
import { buildPairingPayload, issuePairingTicket } from "../src/cua/pairing";
import { createCuaPairingExtension } from "../src/tools/cua-pairing";
import { MediaRepository } from "../src/media/repository";
import worker from "../src/index";
import { ACCESS, adminEnv, callback, ensureNotionServer, fakeRemote, input, login, sampleTools, scriptedModel, threadWithBindings, twoModels } from "./helpers";

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) try { s.close(); } catch {}
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const registry = () => env.REGISTRY.getByName("main");
const endpoint = "https://mcp.integration.test/mcp";

async function startReverseNode(serverId: string, bearer: string, label: string) {
  const res = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/mcp/reverse/${serverId}`, {
    headers: { Upgrade: "websocket", Authorization: bearer },
  }), env);
  expect(res.status).toBe(101);
  const socket = res.webSocket!;
  const sessions = new Map<string, Transport>();
  socket.addEventListener("message", e => {
    void (async () => {
      const frame = JSON.parse(String(e.data)) as { session: string; message: JSONRPCMessage; close?: true };
      let tr = sessions.get(frame.session);
      if (frame.close) { await tr?.close(); sessions.delete(frame.session); return; }
      if (!tr) {
        const sdk = new Server({ name: label, version: "1" }, { capabilities: { tools: {} } });
        sdk.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: "hello", inputSchema: { type: "object" as const } }] }));
        sdk.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: "text", text: label }] }));
        tr = { async start() {}, async send(msg) { socket.send(JSON.stringify({ session: frame.session, message: msg })); }, async close() { this.onclose?.(); } };
        sessions.set(frame.session, tr);
        await sdk.connect(tr);
      }
      tr.onmessage?.(frame.message);
    })();
  });
  socket.accept();
  sockets.push(socket);
  return socket;
}

describe("MCP onboarding, Reverse WS, OAuth, CodeMode, approvals and delegation", () => {
  it("manages dynamic servers via admin API, rejects dangerous/unsupported tools, and refreshes OAuth tokens", async () => {
    const cua = await registry().mcpServerPut({ id: "cua", transport: "reverse-websocket" }, "absent");
    const cred = await registry().mcpCredentialPut("cua", cua.revision, { Authorization: "Bearer " + "f".repeat(40) });
    const probed = await registry().mcpServerProbe("cua", cred.revision, { tools: ["list_spaces", "create_space"].map(name => ({ name, inputSchema: { type: "object" } })) });
    const active = await registry().mcpServerActivate("cua", probed.revision, { allow: ["list_spaces"] });
    if ("error" in active) throw new Error("cua_activate_failed");

    const badCua = await worker.fetch(new Request("https://test/admin/mcp/manage", {
      method: "POST", headers: { Authorization: "Bearer synthetic-admin", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "activate", id: "cua", expectedRevision: active.revision, selection: { allow: ["list_spaces", "create_space"] } }),
    }), adminEnv());
    expect(badCua.status).toBe(400);

    // HTTP server OAuth onboarding + rejection details + refresh
    const remote = fakeRemote(endpoint);
    remote.state.tools = [
      { name: "lookup", description: "查询", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
      { name: "unsupported", inputSchema: { type: "object", properties: { value: { type: "string", unknownKeyword: true } } } },
    ];
    await registry().mcpServerPut({ id: "proj", url: endpoint, auth: "oauth" }, "absent");
    const link = await manageMcp(env, { action: "login", id: "proj" });
    if (!("url" in link) || typeof link.url !== "string") throw new Error("missing_login_link");
    const authUrl = new URL(await registry().startLogin(new URL(link.url).searchParams.get("nonce") ?? ""));
    expect((await worker.fetch(new Request(`${callback}?code=synthetic-code&state=${authUrl.searchParams.get("state")}`), env)).status).toBe(200);
    expect(await registry().accessToken("proj")).toBe(ACCESS);

    const pRev = (await registry().mcpServerGet("proj")).revision;
    expect(await manageMcp(env, { action: "probe", id: "proj", expectedRevision: pRev })).toMatchObject({ status: "ready" });
    const aRes = await registry().mcpServerActivate("proj", (await registry().mcpServerGet("proj")).revision, { allow: ["lookup"], readOnly: ["lookup"] });
    if ("error" in aRes) throw new Error("proj_activate_failed");

    const badTool = await worker.fetch(new Request("https://test/admin/mcp/manage", {
      method: "POST", headers: { Authorization: "Bearer synthetic-admin", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "activate", id: "proj", expectedRevision: aRes.revision, selection: { allow: ["lookup", "unsupported"] } }),
    }), adminEnv());
    expect(badTool.status).toBe(400);
    expect(await badTool.json()).toMatchObject({ error: "tools_rejected", rejectedTools: [{ name: "unsupported", reason: "unknown_keyword" }] });

    await runInDurableObject(registry(), (_i, s) => { s.storage.sql.exec("UPDATE mcp_oauth_tokens SET expires_at=? WHERE server_id=?", Date.now() - 1, "proj"); });
    expect(await registry().accessToken("proj")).toBe(`${ACCESS}-refreshed`);
    expect(remote.state.refreshes).toBe(1);
  });

  it("authenticates Reverse WS MCP nodes, isolates replaced/disconnected sessions, and restores on reconnect", async () => {
    const id = "rev-node", bearer = "Bearer " + "a".repeat(43);
    const put = await registry().mcpServerPut({ id, transport: "reverse-websocket" }, "absent");
    expect((await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/mcp/reverse/${id}`, { headers: { Upgrade: "websocket", Authorization: bearer } }), env)).status).toBe(401);
    const cred = await registry().mcpCredentialPut(id, put.revision, { Authorization: bearer });
    expect((await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/mcp/reverse/${id}?access_token=bad`, { headers: { Upgrade: "websocket" } }), env)).status).toBe(401);
    expect(await manageMcp(env, { action: "probe", id, expectedRevision: cred.revision })).toMatchObject({ status: "unavailable", code: "reverse_offline" });

    const s1 = await startReverseNode(id, bearer, "one");
    expect(await manageMcp(env, { action: "probe", id, expectedRevision: cred.revision })).toMatchObject({ status: "ready" });
    const rec = await registry().mcpServerGet(id);
    const limits = { ...MCP_CONFIG.limits, connectMs: 2000, callMs: 2000 };
    const c1 = await McpConnection.open(rec.server, env, limits, AbortSignal.timeout(3000), () => {});
    expect((await c1.callTool("hello", {}, { scope: "owner" }, AbortSignal.timeout(3000))).content).toEqual([{ type: "text", text: "one" }]);

    const s2 = await startReverseNode(id, bearer, "two");
    await expect(c1.callTool("hello", {}, { scope: "owner" }, AbortSignal.timeout(3000))).rejects.toThrow();
    const c2 = await McpConnection.open(rec.server, env, limits, AbortSignal.timeout(3000), () => {});
    expect((await c2.callTool("hello", {}, { scope: "owner" }, AbortSignal.timeout(3000))).content).toEqual([{ type: "text", text: "two" }]);
    const oldDigest = connectionDigest(rec.server);
    expect(oldDigest.length).toBeGreaterThan(0);

    // Changing reverse credential rotates connectionDigest and evicts orphan BridgeDO relay
    const newBearer = "Bearer " + "b".repeat(43);
    await registry().mcpCredentialPut(id, rec.revision, { Authorization: newBearer });
    await expect.poll(() => env.BRIDGE.getByName("mcp-reverse:" + oldDigest).reverseOnline(), { timeout: 5_000 }).toBe(false);

    // Non-cua reverse node advertising serverInfo.name='cua-spaces' is rejected with cua_identity
    const impId = "not-cua", impBearer = "Bearer " + "c".repeat(43);
    const impPut = await registry().mcpServerPut({ id: impId, transport: "reverse-websocket" }, "absent");
    await registry().mcpCredentialPut(impId, impPut.revision, { Authorization: impBearer });
    const impWs = await startReverseNode(impId, impBearer, "cua-spaces");
    const impRec = await registry().mcpServerGet(impId);
    await expect(McpConnection.open(impRec.server, env, limits, AbortSignal.timeout(3000), () => {})).rejects.toMatchObject({ code: "cua_identity" });
    impWs.close(1000);
    await Promise.all([c1.close(), c2.close()]);
    s2.close(1000); s1.close(1000);
  });

  it("runs CodeMode MCP tools cleanly in ThreadDO, rechecks sender mid-call, and isolates non-owner scopes", async () => {
    const remote = fakeRemote(); await login();
    const server = (await registry().mcpServerGet("notion")).server;
    const candidate = makeCatalog(server, sampleTools, MCP_CONFIG.limits);
    const nativeName = toolNames(candidate.revision, candidate.revision.tools[1]!).nativeName;
    const searchCode = "const n=ALL_TOOLS.find(t=>t.name.startsWith('mcp_notion_notion_search_')).name; text(await tools[n]({query:'private-query'}));";
    const seen = twoModels([
      { tool: "codemode", args: { code: "text(await tools.mcp_refresh_tools({}));" } },
      { tool: "codemode", args: { code: searchCode + "\ntext(await tools[n]({query:'second'}));" } },
      { tool: nativeName, args: { query: "must-not-send" } },
    ], []);

    await runInDurableObject(env.THREAD.getByName("owner"), async (inst, state) => {
      const curEnv = { ...env, QQ_OWNER: "10000001", MEMORY_EXTRACT_NAMESPACES: "" };
      remote.state.beforeCall = async () => { curEnv.QQ_OWNER = "10000002"; };
      const t = threadWithBindings(inst, state, curEnv);
      expect(await t.submit(input(1, "调用两次", 10000001))).toEqual({ status: "done" });
      const events = state.storage.sql.exec<{ detail: string }>("SELECT detail FROM events WHERE kind='mcp_call'").toArray();
      expect(events.some(e => JSON.parse(e.detail).result === "denied")).toBe(true);
      for (const secret of [ACCESS, "private-query", "service-result"]) expect(JSON.stringify(events)).not.toContain(secret);
    });
    expect(remote.state.calls).toBe(1);
    const offered = seen.seen.parent.flatMap(s => s.tools);
    expect(offered).toContain("codemode");
    expect(offered.filter(n => n.startsWith("mcp_")).every(n => n === "mcp_manage")).toBe(true);

    // Owner web without QQ_OWNER still allows cloudflare_inventory
    const cfSeen = scriptedModel([{ name: "cloudflare_inventory", args: { resource: "dns" } }]);
    await runInDurableObject(env.THREAD.getByName("owner"), async (inst, state) => {
      await threadWithBindings(inst, state, { ...env, QQ_OWNER: "", MEMORY_EXTRACT_NAMESPACES: "" }).submitWeb("owner", crypto.randomUUID(), "查 DNS");
    });
    await expect.poll(() => cfSeen.outputs).toContain(JSON.stringify("device_cloudflare_denied"));
  });

  it("enforces exact-call approvals, resource prefix checks, schema compilation, and delegated subagent capabilities", async () => {
    const remote = fakeRemote(); await ensureNotionServer(); await login();
    remote.state.tools = [{ name: "notion-create-pages", description: "创建", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false } }];
    let nRec = await registry().mcpServerGet("notion");
    await manageMcp(env, { action: "probe", id: "notion", expectedRevision: nRec.revision });
    nRec = await registry().mcpServerGet("notion");
    await registry().mcpServerActivate("notion", nRec.revision, { allow: ["notion-create-pages"], readOnly: [], resourceAllow: ["notion://docs/"] });
    const server = (await registry().mcpServerGet("notion")).server;
    const cfg = await registry().mcpConfig();
    const caller: McpAuthority = { kind: "message", scope: "group:200000001", actor: "10000003", owner: false, generation: 2, replyChannel: "web" };
    const reviewer: McpAuthority = { kind: "message", scope: "owner", actor: "10000001", owner: true, generation: 1, replyChannel: "web" };

    await env.THREAD.getByName("group:200000001").stats();
    await runInDurableObject(env.THREAD.getByName("group:200000001"), async (_i, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage); await db.exec(MCP_CATALOG_SCHEMA);
      const mcp = new ThreadMcp(db, env, createRegistry(), async () => caller, cfg, { scope: "group:200000001" });
      await mcp.restore(); await mcp.refreshAll();
      const cat = makeCatalog(server, remote.state.tools, MCP_CONFIG.limits).revision;
      const toolName = toolNames(cat, cat.tools[0]!).nativeName;
      expect((await mcp.invoke({ name: toolName, args: { title: "未授权" }, operationId: "op-0" }, async () => caller)).isError).toBe(true);
      await mcp.setAccess("group:200000001", "notion", {
        tools: ["notion-create-pages"], environments: [], environmentApproval: "none", toolApproval: "required",
        resourceAllow: ["notion://docs/"], actors: [caller.actor], expiresAt: null,
      }, "none", reviewer);
      await mcp.refreshAll();
      const pendingRes = await mcp.invoke({ name: toolName, args: { title: "审批项" }, operationId: "op-1" }, async () => caller);
      expect(JSON.stringify(pendingRes.output)).toContain("pending");
      expect(remote.state.calls).toBe(0);
      const pending = (await db.all<McpApproval>("SELECT * FROM mcp_approvals WHERE scope=? ORDER BY created_at DESC", caller.scope))[0]!;
      expect(await mcp.reviewApproval(caller.scope, pending.id, "approve", reviewer, async () => caller)).toMatchObject({ status: "reviewed" });
      expect(remote.state.calls).toBe(1);
      const okRes = await mcp.invoke({ name: "mcp_resources_read", args: { server: server.id, uri: "notion://docs/start" }, operationId: "res-1" }, async () => caller);
      expect(JSON.stringify(okRes.output)).toContain("合成文档正文");
      const deniedRes = await mcp.invoke({ name: "mcp_resources_read", args: { server: server.id, uri: "notion://private/hidden" }, operationId: "res-2" }, async () => caller);
      expect(deniedRes.isError).toBe(true);

      // Pending-approval write failing/interrupted mid-dispatch settles as unknown and refuses replay
      remote.state.beforeCall = async () => { throw new Error("upstream_drop"); };
      const opDrop = await mcp.invoke({ name: toolName, args: { title: "中断写操作" }, operationId: "op-drop" }, async () => caller);
      expect(JSON.stringify(opDrop.output)).toContain("pending");
      const dropRow = (await db.all<McpApproval>("SELECT * FROM mcp_approvals WHERE operation_id='op-drop'"))[0]!;
      const dropReview = await mcp.reviewApproval(caller.scope, dropRow.id, "approve", reviewer, async () => caller);
      expect(JSON.stringify(dropReview)).toContain("outcome_unknown");
      expect((await db.all<{ status: string }>("SELECT status FROM mcp_approvals WHERE id=?", dropRow.id))[0]?.status).toBe("unknown");
      const callsBeforeReplay = remote.state.calls;
      expect(JSON.stringify((await mcp.invoke({ name: toolName, args: { title: "中断写操作" }, operationId: "op-drop" }, async () => caller)).output)).toContain("outcome_unknown");
      expect(remote.state.calls).toBe(callsBeforeReplay);
      await mcp.close();
    });

    // Delegated subagent coding + schema contract check
    const compiled = compileMcpSchema({ type: "object", $defs: { dim: { type: "integer" } }, properties: { w: { $ref: "#/$defs/dim" } }, required: ["w"] }, MCP_CONFIG.limits);
    expect(Check(mcpCodemodeSchema(compiled.schema), mcpCodemodeResult(convertMcpResult({ content: [], structuredContent: { w: 10 } }, compiled, MCP_CONFIG.limits)).structuredOutput)).toBe(true);
    expect(mcpCodemodeResult(convertMcpResult({ content: [], structuredContent: { w: "bad" } }, compiled, MCP_CONFIG.limits)).isError).toBe(true);

    await runInDurableObject(env.THREAD.getByName("coding-child-fixture"), async (_i, state) => {
      const coding = vi.fn(async () => ({ output: [{ type: "text" as const, text: "child-ok" }] }));
      const host: SubagentCapabilityHost = {
        validateSubagentAccess: async () => ({ authority: reviewer, capabilities: { coding: true } }),
        subagentCoding: coding, subagentMcp: async () => ({ output: [] }), subagentSkill: async () => ({ output: [] }),
        subagentSkillList: async () => ({ output: [] }), subagentSkillBash: async () => ({ output: [] }),
      };
      const reg = createRegistry(), del = installDelegatedCapabilities(reg, host, "child", { coding: true });
      const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
      faux.setResponses([fauxAssistantMessage(fauxToolCall("codemode", { code: 'text(await tools.bash({command:"echo hi"}));' }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
      const mods = createModels(); mods.setProvider(faux.provider);
      const harness = await Harness.open(await openDurableObjectSqliteStorage(state.storage, { prefix: "c_" }), { models: mods, registry: reg }, BACKGROUND_CONTEXT);
      try {
        const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: faux.provider.id, modelId: "test" } } });
        harness.resume();
        await (await root.submit({ type: "input", content: "run" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
        expect(coding).toHaveBeenCalledOnce();
      } finally { await harness.close(BACKGROUND_CONTEXT); await del.close(); }
    });
  });
});
