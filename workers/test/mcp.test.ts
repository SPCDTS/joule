import { abortAllDurableObjects, env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Harness, ToolResultEntry, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase, openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installCodemode } from "../src/codemode";
import { ThreadMcp, manageMcp, type McpAuthority } from "../src/mcp";
import { AgentPeerStore } from "../src/mcp/peers";
import { MCP_CONFIG, connectionDigest, toolNames } from "../src/mcp/config";
import { McpConnection } from "../src/mcp/transport";
import { createSubagentCapabilityHost, installDelegatedCapabilities, type SubagentCapabilityHost } from "../src/mcp/delegated";
import { MCP_CATALOG_SCHEMA, compileMcpSchema, convertMcpResult, makeCatalog, mcpCodemodeResult, mcpCodemodeSchema } from "../src/mcp/schema";
import { CuaGrants } from "../src/cua/grants";
import { buildPairingPayload, issuePairingTicket } from "../src/cua/pairing";
import { createCuaPairingExtension } from "../src/tools/cua-pairing";
import { subagentName } from "../src/subagent/model";
import { SandboxDO } from "../src/sandbox/do";
import { MediaRepository } from "../src/media/repository";
import worker from "../src/index";
import { ACCESS, adminEnv, callback, child, ensureNotionServer, fakeRemote, idOf, input, login, reports, sampleTools, scriptedModel, spawn, threadWithBindings, twoModels } from "./helpers";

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

    const adminServersRes = await worker.fetch(new Request("https://test/admin/mcp/servers", {
      headers: { Authorization: "Bearer synthetic-admin" },
    }), adminEnv());
    expect(adminServersRes.status).toBe(200);
    const adminServersJson = await adminServersRes.json() as {
      servers: Array<{ server: { id: string }; discovered: Array<Record<string, unknown>> | null }>;
    };
    const projHttpView = adminServersJson.servers.find(s => s.server.id === "proj");
    expect(projHttpView?.discovered).toEqual([{ name: "lookup" }, { name: "unsupported" }]);
    for (const srv of adminServersJson.servers) {
      for (const tool of srv.discovered ?? []) {
        expect(Object.keys(tool)).toEqual(["name"]);
        expect(tool.inputSchema).toBeUndefined();
        expect(tool.description).toBeUndefined();
      }
    }
    const internalProj = (await registry().mcpServersList()).find(s => s.server.id === "proj");
    expect(internalProj?.discovered?.[0]?.inputSchema).toBeDefined();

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
      expect(events).toHaveLength(1);
      for (const secret of [ACCESS, "private-query", "service-result"]) expect(JSON.stringify(events)).not.toContain(secret);
    });
    expect(remote.state.calls).toBe(1);
    expect(seen.outputs.parent.join("\n")).toContain("external_turn_denied");
    const offered = seen.seen.parent.flatMap(s => s.tools);
    expect(offered).toContain("codemode");
    expect(offered.filter(n => n.startsWith("mcp_"))).toEqual([]);

    // Owner web without QQ_OWNER still allows cloudflare_inventory via codemode
    const cfSeen = scriptedModel([{ name: "codemode", args: { code: 'try { text(JSON.stringify(await tools.cloudflare_inventory({ resource: "dns" }))); } catch (e) { text(String(e)); }' } }]);
    await runInDurableObject(env.THREAD.getByName("owner"), async (inst, state) => {
      await threadWithBindings(inst, state, { ...env, QQ_OWNER: "", MEMORY_EXTRACT_NAMESPACES: "" }).submitWeb("owner", crypto.randomUUID(), "查 DNS");
    });
    await expect.poll(() => cfSeen.outputs.join("\n"), { timeout: 6_000 }).toContain("device_cloudflare_denied");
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
    const reviewer: McpAuthority = { trust: "trusted", scope: "owner", actor: "10000001", generation: 1, replyChannel: "web" };

    await env.THREAD.getByName("owner").stats();
    await runInDurableObject(env.THREAD.getByName("owner"), async (_i, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage); await db.exec(MCP_CATALOG_SCHEMA);
      const mcp = new ThreadMcp(db, env, createRegistry(), async () => reviewer, cfg, { scope: "owner" });
      await mcp.restore(); await mcp.refreshAll();
      const cat = makeCatalog(server, remote.state.tools, MCP_CONFIG.limits).revision;
      const toolName = toolNames(cat, cat.tools[0]!).nativeName;
      expect((await mcp.invoke({ name: toolName, args: { title: "未授权" }, operationId: "op-0" }, async () => undefined)).isError).toBe(true);
      expect((await mcp.invoke({ name: "mcp_resources_read", args: { server: server.id, uri: "notion://docs/start" }, operationId: "res-denied" }, async () => undefined)).isError).toBe(true);

      // Owner executes allowed tool & reads allowed resource prefix without pending approval
      const ownerRes = await mcp.invoke({ name: toolName, args: { title: "主人创建" }, operationId: "op-1" }, async () => reviewer);
      expect(ownerRes.isError).not.toBe(true);
      expect(remote.state.calls).toBe(1);
      const okRes = await mcp.invoke({ name: "mcp_resources_read", args: { server: server.id, uri: "notion://docs/start" }, operationId: "res-1" }, async () => reviewer);
      expect(JSON.stringify(okRes.output)).toContain("合成文档正文");
      const deniedRes = await mcp.invoke({ name: "mcp_resources_read", args: { server: server.id, uri: "notion://private/hidden" }, operationId: "res-2" }, async () => reviewer);
      expect(deniedRes.isError).toBe(true);

      // Fail-closed idempotency when upstream drops mid-dispatch
      remote.state.beforeCall = async () => { throw new Error("upstream_drop"); };
      const opDrop = await mcp.invoke({ name: toolName, args: { title: "中断写操作" }, operationId: "op-drop" }, async () => reviewer);
      expect(opDrop.isError).toBe(true);
      const callsBeforeReplay = remote.state.calls;
      expect(JSON.stringify((await mcp.invoke({ name: toolName, args: { title: "中断写操作" }, operationId: "op-drop" }, async () => reviewer)).output)).toContain("outcome_unknown");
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

  it("manages agent peers via admin API and serves bidirectional /mcp/peer with domain isolation and redaction", async () => {
    const aEnv = adminEnv();
    const adminHeaders = { Authorization: `Bearer ${aEnv.ADMIN_TOKEN}`, "Content-Type": "application/json" };
    const callAdmin = (path: string, method = "GET", payload?: unknown) =>
      worker.fetch(new Request(`${aEnv.PUBLIC_ORIGIN}${path}`, {
        method,
        headers: adminHeaders,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      }), aEnv);

    const mcpRpc = (token: string | undefined, body: unknown, method = "POST") =>
      worker.fetch(new Request(`${aEnv.PUBLIC_ORIGIN}/mcp/peer`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      }), aEnv);

    expect((await mcpRpc(undefined, { jsonrpc: "2.0", id: 1, method: "initialize" })).status).toBe(401);

    const createdAuto = await callAdmin("/admin/agent-peers", "POST", { id: "claude-code", name: "Claude Code", trust: "trusted" });
    expect(createdAuto.status).toBe(201);
    const autoData = await createdAuto.json() as { peer: { id: string; revision: string; tokenPrefix: string }; token: string; config: string; endpoint: string };
    expect(autoData.token.startsWith("jp_")).toBe(true);
    expect(autoData.endpoint).toBe(`${aEnv.PUBLIC_ORIGIN}/mcp/peer`);
    expect(autoData.config).toContain(autoData.token);

    const dup = await callAdmin("/admin/agent-peers", "POST", { id: "claude-code", name: "Dup", trust: "sandboxed" });
    expect(dup.status).toBe(409);

    const listed = await (await callAdmin("/admin/agent-peers")).json() as { peers: Array<{ id: string; token?: string; tokenPrefix: string }> };
    expect(listed.peers).toHaveLength(1);
    expect(listed.peers[0]!.token).toBeUndefined();
    expect(listed.peers[0]!.tokenPrefix).toBe(autoData.token.slice(0, 10));

    expect((await mcpRpc(autoData.token, undefined, "GET")).status).toBe(405);

    const initRes = await mcpRpc(autoData.token, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-peer", version: "1.0.0" } },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("Cache-Control")).toBe("no-store");
    const initJson = await initRes.json() as { result?: { serverInfo?: { name: string } } };
    expect(initJson.result?.serverInfo?.name).toBe("joule");

    const toolsRes = await mcpRpc(autoData.token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const toolsJson = await toolsRes.json() as { result?: { tools?: Array<{ name: string }> } };
    expect(toolsJson.result?.tools?.map(t => t.name)).toEqual(["ask_joule", "poll_joule"]);

    const peerSecret = autoData.token;
    const model = scriptedModel([
      { name: "sendIM", args: { text: `第一轮收到，令牌=${peerSecret}`, final: true } },
      { name: "sendIM", args: { text: "第二轮已核对历史暗号", final: true } },
      { name: "sendIM", args: { text: "external-ok", final: true } },
      { name: "subagent", args: { action: "spawn", task: "子任务检查" } },
      { name: "", args: {} },
      { name: "", args: {} },
      { name: "sendIM", args: { text: "child-done-autonomous", final: true } },
      { name: "subagent", args: { action: "spawn", task: "外部隔离子任务" } },
      { name: "", args: {} },
      { name: "", args: {} },
      { name: "sendIM", args: { text: "child-done-external", final: true } },
      { name: "", args: {} },
      { name: "", args: {} },
    ]);

    const ask1Res = await mcpRpc(autoData.token, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "ask_joule", arguments: { message: "记住暗号 ALPHA-42", wait_seconds: 10 } },
    });
    const ask1Json = await ask1Res.json() as { result: { content: Array<{ text: string }> } };
    const turn1 = JSON.parse(ask1Json.result.content[0]!.text) as { ok: boolean; turnId: string; status: string; replies: string[] };
    expect(turn1.ok).toBe(true);
    expect(turn1.status).toBe("completed");
    expect(turn1.replies[0]).toContain("[令牌已隐藏]");
    expect(turn1.replies[0]).not.toContain(peerSecret);
    expect(model.requests[0]?.user).toContain("Claude Code");
    expect(model.requests[0]?.user).toContain("trust: trusted");

    const ask2Res = await mcpRpc(autoData.token, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "ask_joule", arguments: { message: "刚才暗号是什么？", wait_seconds: 10 } },
    });
    const ask2Json = await ask2Res.json() as { result: { content: Array<{ text: string }> } };
    const turn2 = JSON.parse(ask2Json.result.content[0]!.text) as { ok: boolean; status: string; replies: string[] };
    expect(turn2.status).toBe("completed");
    expect(turn2.replies[0]).toContain("第二轮已核对历史暗号");
    expect(model.requests[1]?.rawMessages).toContain("ALPHA-42");

    const extCreated = await (await callAdmin("/admin/agent-peers", "POST", { id: "ext-peer", name: "Ext Peer", trust: "sandboxed" })).json() as { peer: { id: string; revision: string }; token: string };
    const crossPollRes = await mcpRpc(extCreated.token, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "poll_joule", arguments: { turn_id: turn1.turnId, wait_seconds: 0 } },
    });
    const crossPollJson = await crossPollRes.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(crossPollJson.result.isError).toBe(true);
    expect(JSON.parse(crossPollJson.result.content[0]!.text)).toEqual({ ok: false, error: "not_found" });

    const extAskRes = await mcpRpc(extCreated.token, {
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "ask_joule", arguments: { message: "external hello", wait_seconds: 10 } },
    });
    const extAskJson = await extAskRes.json() as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(extAskJson.result.content[0]!.text).status).toBe("completed");
    expect(model.requests[2]?.user).toContain('<untrusted-external-message channel="peer"');
    expect(model.requests[2]?.user).toContain("外部隔离 Agent");
    expect(model.requests[2]?.user).not.toContain("external_action(note/relay)");

    const chatRows = await env.THREAD.getByName("owner").chatView("owner");
    expect(chatRows.messages.filter(m => m.id === turn1.turnId)).toHaveLength(1);
    expect(chatRows.messages.find(m => m.id === turn1.turnId)?.source).toBe("peer");

    const autoSubRes = await mcpRpc(autoData.token, {
      jsonrpc: "2.0", id: 10, method: "tools/call",
      params: { name: "ask_joule", arguments: { message: "派子任务处理", wait_seconds: 10 } },
    });
    const autoSubJson = await autoSubRes.json() as { result: { content: Array<{ text: string }> } };
    const autoSubTurn = JSON.parse(autoSubJson.result.content[0]!.text) as { ok: boolean; turnId: string; status: string; replies: string[] };
    expect(autoSubTurn.ok).toBe(true);
    expect(autoSubTurn.status).toBe("completed");
    expect(autoSubTurn.replies.join("\n")).toContain("child-done-autonomous");

    const pollAutoSub = await mcpRpc(autoData.token, {
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "poll_joule", arguments: { turn_id: autoSubTurn.turnId, wait_seconds: 0 } },
    });
    const pollAutoSubJson = await pollAutoSub.json() as { result: { content: Array<{ text: string }> } };
    const polledAuto = JSON.parse(pollAutoSubJson.result.content[0]!.text) as { ok: boolean; status: string; replies: string[] };
    expect(polledAuto.ok).toBe(true);
    expect(polledAuto.status).toBe("completed");
    expect(polledAuto.replies.join("\n")).toContain("child-done-autonomous");

    const extSubRes = await mcpRpc(extCreated.token, {
      jsonrpc: "2.0", id: 12, method: "tools/call",
      params: { name: "ask_joule", arguments: { message: "外部派子任务", wait_seconds: 10 } },
    });
    const extSubJson = await extSubRes.json() as { result: { content: Array<{ text: string }> } };
    const extSubTurn = JSON.parse(extSubJson.result.content[0]!.text) as { status: string; replies: string[] };
    expect(extSubTurn.status).toBe("completed");
    expect(extSubTurn.replies.join("\n")).toContain("child-done-external");

    const extNoSendRes = await mcpRpc(extCreated.token, {
      jsonrpc: "2.0", id: 11, method: "tools/call",
      params: { name: "ask_joule", arguments: { message: "不调 sendIM 的外部消息", wait_seconds: 10 } },
    });
    const extNoSendJson = await extNoSendRes.json() as { result: { content: Array<{ text: string }> } };
    const extNoSendTurn = JSON.parse(extNoSendJson.result.content[0]!.text) as { status: string; replies: string[] };
    expect(extNoSendTurn.status).toBe("completed");
    expect(extNoSendTurn.replies).toEqual([]);

    const conflict = await callAdmin("/admin/agent-peers/claude-code", "PATCH", { expectedRevision: "stale", enabled: false });
    expect(conflict.status).toBe(409);

    const rotatedRes = await callAdmin("/admin/agent-peers/claude-code", "PATCH", { expectedRevision: autoData.peer.revision, rotateToken: true });
    expect(rotatedRes.status).toBe(200);
    const rotated = await rotatedRes.json() as { peer: { revision: string }; token: string };
    expect(rotated.token).not.toBe(autoData.token);
    expect((await mcpRpc(autoData.token, { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} })).status).toBe(401);
    expect((await mcpRpc(rotated.token, { jsonrpc: "2.0", id: 8, method: "tools/list", params: {} })).status).toBe(200);

    const disabled = await callAdmin("/admin/agent-peers/claude-code", "PATCH", { expectedRevision: rotated.peer.revision, enabled: false });
    expect(disabled.status).toBe(200);
    expect((await mcpRpc(rotated.token, { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} })).status).toBe(401);

    expect((await callAdmin("/admin/agent-peers/claude-code", "DELETE")).status).toBe(200);
    expect((await callAdmin("/admin/agent-peers/claude-code", "DELETE")).status).toBe(404);
    expect((await callAdmin("/admin/agent-peers/ext-peer", "DELETE")).status).toBe(200);
  });

  it("strips nested image base64 and warns when codemode scripts omit image()", async () => {
    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    await runInDurableObject(env.THREAD.getByName("codemode-image-guard-fixture"), async (_i, state) => {
      const reg = createRegistry();
      reg.install(defineExtension({
        name: "test.mock-screen",
        tools: [defineTool({
          name: "mock_screen",
          description: "Returns a mock MCP screenshot payload.",
          parameters: Type.Object({}, { additionalProperties: false }),
          structuredOutputSchema: mcpCodemodeSchema(),
          callers: ["tools"],
          replay: "safe",
          execute: async () => mcpCodemodeResult({
            output: [
              { type: "text", text: "visible-marker" },
              { type: "image", data: tinyPng, mimeType: "image/png" },
            ],
            structuredOutput: { imagePath: "r2://.tmp/cua/test.png" },
          }),
        })],
      }));
      const codemode = installCodemode(reg, { allowed: async () => true });
      const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("codemode", { code: "return await tools.mock_screen({});" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("first-done"),
        fauxAssistantMessage(fauxToolCall("codemode", { code: 'const r = await tools.mock_screen({}); image(r.content.find(b => b.type === "image")); return r;' }), { stopReason: "toolUse" }),
        fauxAssistantMessage("second-done"),
      ]);
      const mods = createModels();
      mods.setProvider(faux.provider);
      const harness = await Harness.open(await openDurableObjectSqliteStorage(state.storage, { prefix: "ig_" }), { models: mods, registry: reg }, BACKGROUND_CONTEXT);
      try {
        const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: faux.provider.id, modelId: "test" } } });
        harness.resume();
        await (await root.submit({ type: "input", content: "first" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
        await (await root.submit({ type: "input", content: "second" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);

        const page = await root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT);
        const toolResults = page.items.flatMap((entry) => {
          if (!ToolResultEntry.is(entry)) return [];
          const msg = entry.model?.[0];
          return msg?.role === "toolResult" ? [msg] : [];
        });
        expect(toolResults).toHaveLength(2);

        const firstContent = toolResults[0]!.content;
        const firstText = firstContent.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        expect(firstText).toContain("visible-marker");
        expect(firstText).toContain("r2://.tmp/cua/test.png");
        expect(firstText).toContain("image base64 omitted");
        expect(firstText).toContain("Note: nested tool (mock_screen) returned 1 image");
        expect(firstText).not.toContain(tinyPng);
        expect(firstContent.some((part) => part.type === "image")).toBe(false);

        const secondContent = toolResults[1]!.content;
        const secondText = secondContent.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        expect(secondText).toContain("visible-marker");
        expect(secondText).toContain("r2://.tmp/cua/test.png");
        expect(secondText).toContain("image base64 omitted");
        expect(secondText).not.toContain(tinyPng);
        expect(secondText).not.toContain("Note: nested tool");
        expect(secondContent.some((part) => part.type === "image")).toBe(true);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
        await codemode.close();
      }
    });
  });

  it("migrates legacy agent_peers domain column atomically to trust", async () => {
    await runInDurableObject(env.REGISTRY.getByName("main"), async (_i, state) => {
      state.storage.sql.exec("DROP TABLE IF EXISTS agent_peers");
      state.storage.sql.exec(`
        CREATE TABLE agent_peers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          domain TEXT NOT NULL CHECK (domain IN ('autonomous', 'external')),
          enabled INTEGER NOT NULL DEFAULT 1,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          revision TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO agent_peers VALUES('legacy-a','Legacy A','autonomous',1,'hash-a','jp_a','rev-a',10,10);
        INSERT INTO agent_peers VALUES('legacy-e','Legacy E','external',1,'hash-e','jp_e','rev-e',20,20);
      `);
      const store = new AgentPeerStore(state.storage);
      store.initialize();
      const rows = store.list();
      expect(rows.find(r => r.id === "legacy-a")?.trust).toBe("trusted");
      expect(rows.find(r => r.id === "legacy-e")?.trust).toBe("sandboxed");
      store.initialize();
      expect(store.list()).toHaveLength(2);
    });
  });

  it("delivers outbound peer messages via mailbox and /peer/watch, enforces trust and redaction, and disconnects on revoke", async () => {
    const aEnv = adminEnv();
    const callAdmin = (path: string, method = "GET", body?: unknown) =>
      worker.fetch(new Request(`${aEnv.PUBLIC_ORIGIN}${path}`, {
        method,
        headers: { Authorization: `Bearer ${aEnv.ADMIN_TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }), aEnv);
    const peerHttp = (path: string, token?: string, method = "GET", extraHeaders?: Record<string, string>) =>
      worker.fetch(new Request(`${aEnv.PUBLIC_ORIGIN}${path}`, {
        method,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extraHeaders },
      }), aEnv);

    expect((await peerHttp("/peer/inbox")).status).toBe(401);
    expect((await peerHttp("/peer/watch", undefined, "GET", { Upgrade: "websocket" })).status).toBe(401);

    const trusted = await (await callAdmin("/admin/agent-peers", "POST", { id: "antigravity", name: "Antigravity", trust: "trusted" })).json() as { peer: { id: string; revision: string }; token: string };
    const otherTrusted = await (await callAdmin("/admin/agent-peers", "POST", { id: "other-trusted", name: "Other Trusted", trust: "trusted" })).json() as { peer: { id: string; revision: string }; token: string };
    const sandboxed = await (await callAdmin("/admin/agent-peers", "POST", { id: "ext-watch", name: "Ext Watch", trust: "sandboxed" })).json() as { peer: { id: string; revision: string }; token: string };
    expect((await peerHttp("/peer/inbox", trusted.token, "POST")).status).toBe(405);
    expect((await peerHttp("/peer/watch", trusted.token, "GET")).status).toBe(426);
    expect((await peerHttp("/peer/inbox", sandboxed.token)).status).toBe(403);
    expect((await peerHttp("/peer/watch", sandboxed.token, "GET", { Upgrade: "websocket" })).status).toBe(403);
    expect(await (await peerHttp("/peer/inbox", trusted.token)).json()).toEqual({ peerId: "antigravity", messages: [], pendingCount: 0 });

    const seen = scriptedModel([
      {
        name: "codemode",
        args: {
          code: `
            const list = await tools.peer_list({});
            const ok = await tools.peer_send({ peer_id: "antigravity", message: "离线任务 token=${trusted.token}" });
            const bad = await tools.peer_send({ peer_id: "ext-watch", message: "禁止发往外部" }).catch(e => ({ caught: String(e) }));
            return { list, ok, bad };
          `,
        },
      },
      { name: "sendIM", args: { text: "已处理", final: true } },
    ]);
    await env.THREAD.getByName("owner").submit(input(701, "派活给 antigravity", 10000001));
    const codemodeOut = seen.outputs.join("\n");
    expect(codemodeOut).toContain("antigravity");
    expect(codemodeOut).toContain("untrusted");

    const inboxData = await (await peerHttp("/peer/inbox?limit=10", trusted.token)).json() as { peerId: string; messages: Array<{ id: string; body: string; status: string }>; pendingCount: number };
    expect(inboxData.pendingCount).toBe(1);
    expect(inboxData.messages).toHaveLength(1);
    const offlineMsg = inboxData.messages[0]!;
    expect(offlineMsg.body).toContain("[令牌已隐藏]");
    expect(offlineMsg.body).not.toContain(trusted.token);

    expect((await peerHttp(`/peer/inbox/${offlineMsg.id}/ack`, sandboxed.token, "POST")).status).toBe(403);
    expect((await peerHttp(`/peer/inbox/${offlineMsg.id}/ack`, otherTrusted.token, "POST")).status).toBe(404);

    const watchRes = await peerHttp("/peer/watch", trusted.token, "GET", { Upgrade: "websocket" });
    expect(watchRes.status).toBe(101);
    const ws = watchRes.webSocket!;
    sockets.push(ws);
    const frames: string[] = [];
    const waitFrame = (pred: (s: string) => boolean) => new Promise<string>((resolve, reject) => {
      const hit = frames.find(pred);
      if (hit) return resolve(hit);
      const timer = setTimeout(() => reject(new Error("ws_frame_timeout:" + JSON.stringify(frames))), 5_000);
      const onMsg = (ev: MessageEvent) => {
        const s = typeof ev.data === "string" ? ev.data : "";
        if (pred(s)) { clearTimeout(timer); ws.removeEventListener("message", onMsg); resolve(s); }
      };
      ws.addEventListener("message", onMsg);
    });
    ws.addEventListener("message", ev => { if (typeof ev.data === "string") frames.push(ev.data); });
    const closed = new Promise<number>(resolve => ws.addEventListener("close", ev => resolve(ev.code), { once: true }));
    ws.accept();

    expect(JSON.parse(await waitFrame(s => s.includes('"type":"ready"')))).toMatchObject({ type: "ready", peerId: "antigravity", pendingCount: 1 });
    expect(JSON.parse(await waitFrame(s => s.includes(offlineMsg.id)))).toMatchObject({ type: "message", message: { id: offlineMsg.id } });

    ws.send("ping");
    expect(await waitFrame(s => s === "pong")).toBe("pong");

    const liveAdminList = await (await callAdmin("/admin/agent-peers")).json() as { peers: Array<{ id: string; online: boolean; pendingCount: number }> };
    expect(liveAdminList.peers.find(p => p.id === "antigravity")).toMatchObject({ online: true, pendingCount: 1 });

    const ack1 = await (await peerHttp(`/peer/inbox/${offlineMsg.id}/ack`, trusted.token, "POST")).json() as { ok: boolean; alreadyAcked: boolean };
    expect(ack1).toEqual({ ok: true, id: offlineMsg.id, alreadyAcked: false });
    const ack2 = await (await peerHttp(`/peer/inbox/${offlineMsg.id}/ack`, trusted.token, "POST")).json() as { ok: boolean; alreadyAcked: boolean };
    expect(ack2).toEqual({ ok: true, id: offlineMsg.id, alreadyAcked: true });
    expect(await (await peerHttp("/peer/inbox", trusted.token)).json()).toEqual({ peerId: "antigravity", messages: [], pendingCount: 0 });

    const livePush = await registry().agentPeerSend("antigravity", "实时推送测试");
    expect(livePush.delivered).toBe(true);
    expect(JSON.parse(await waitFrame(s => s.includes(livePush.id)))).toMatchObject({ type: "message", message: { id: livePush.id, body: "实时推送测试" } });

    const staleAuth = await registry().agentPeerAuthenticateWatch(trusted.token);
    expect(staleAuth).toBeDefined();
    expect((await registry().agentPeerWatchCheck("antigravity", staleAuth!.watchKey, 1)).ok).toBe(true);

    await callAdmin("/admin/agent-peers/antigravity", "PATCH", { expectedRevision: trusted.peer.revision, rotateToken: true });
    expect(await closed).toBe(1000);
    expect((await registry().agentPeerWatchCheck("antigravity", staleAuth!.watchKey, 1)).ok).toBe(false);
    expect((await env.BRIDGE.getByName("peer-watch:antigravity").fetch(
      `https://peer-watch/connect?peerId=antigravity&watchKey=${staleAuth!.watchKey}`,
      { headers: { Upgrade: "websocket" } },
    )).status).toBe(403);
    await expect(registry().agentPeerSend("antigravity", "停用检查")).resolves.toMatchObject({ ok: true, delivered: false });

    const disabledPeer = await (await callAdmin("/admin/agent-peers")).json() as { peers: Array<{ id: string; revision: string }> };
    const curRev = disabledPeer.peers.find(p => p.id === "antigravity")!.revision;
    await callAdmin("/admin/agent-peers/antigravity", "PATCH", { expectedRevision: curRev, enabled: false });
    const expectPeerReject = async (fn: () => Promise<unknown>, pattern: RegExp) => {
      let caught: unknown;
      try { await fn(); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(pattern);
    };
    await expectPeerReject(() => registry().agentPeerSend("antigravity", "should fail"), /agent_peer:disabled/);
    await expectPeerReject(() => registry().agentPeerSend("ext-watch", "should fail"), /agent_peer:untrusted/);

    expect((await callAdmin("/admin/agent-peers/antigravity", "DELETE")).status).toBe(200);
    expect((await callAdmin("/admin/agent-peers/other-trusted", "DELETE")).status).toBe(200);
    expect((await callAdmin("/admin/agent-peers/ext-watch", "DELETE")).status).toBe(200);
  });

  it("records daytime codemode usage without <codemode> prompt churn and promotes hot tools on nightly maintain", async () => {
    fakeRemote();
    await ensureNotionServer();
    await login();
    const owner = env.THREAD.getByName("owner");
    const webInput = (id: string, text: string) => ({
      messageId: id,
      selfId: "",
      userId: "owner",
      nickname: "主人",
      target: { kind: "private" as const, userId: "owner" },
      text,
      routeText: text,
      time: Math.floor(Date.now() / 1000),
      mentionedSelf: false,
      replyToId: null,
      imageCount: 0,
      kind: "message" as const,
      replyChannel: "web" as const,
    });

    const seen = twoModels([
      {
        tool: "codemode",
        args: {
          code: `
            await tools.mcp_refresh_tools({});
            const searchName = ALL_TOOLS.find(t => t.name.startsWith("mcp_notion_notion_search_")).name;
            await tools[searchName]({ query: "day1" });
            await tools.write({ path: "r2://home/rank-note.txt", content: "v1" });
            await tools.edit({ path: "r2://home/rank-note.txt", edits: [{ oldText: "v1", newText: "v2" }] });
            return await tools.r2_list({ prefix: "home/" });
          `,
        },
      },
      { tool: "sendIM", args: { text: "turn1-ok", final: true } },
      {
        tool: "codemode",
        args: {
          code: `
            const searchName = ALL_TOOLS.find(t => t.name.startsWith("mcp_notion_notion_search_")).name;
            await tools[searchName]({ query: "day1-b" });
            await tools.edit({ path: "r2://home/rank-note.txt", edits: [{ oldText: "v2", newText: "v3" }] });
            return await tools.r2_list({ prefix: "home/" });
          `,
        },
      },
      { tool: "sendIM", args: { text: "turn2-ok", final: true } },
      { tool: "sendIM", args: { text: "turn3-ok", final: true } },
      { tool: "sendIM", args: { text: "turn4-after-settle", final: true } },
      { tool: "sendIM", args: { text: "turn5-after-evict", final: true } },
    ], []);

    expect(await owner.submit(webInput("web-cm-1", "第一轮日间工具调用"))).toEqual({ status: "done" });
    expect(await owner.submit(webInput("web-cm-2", "第二轮日间工具调用"))).toEqual({ status: "done" });

    const daytimeInspection = await runInDurableObject(owner, async (_inst, state) => {
      const usageRows = state.storage.sql
        .exec<{ tool_key: string; score: number; pending_calls: number }>(
          "SELECT tool_key, score, pending_calls FROM codemode_tool_usage ORDER BY tool_key",
        )
        .toArray();
      const snapshots = state.storage.sql
        .exec<{ id: number; weights_json: string; settled_at: number }>(
          "SELECT id, weights_json, settled_at FROM codemode_rank_snapshot",
        )
        .toArray();
      const codemodeRevisions = state.storage.sql
        .exec<{ cm: string | null }>(
          "SELECT json_extract(record, '$.model[0].sections.codemode') AS cm FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.system'",
        )
        .toArray()
        .map((r) => r.cm)
        .filter((cm): cm is string => typeof cm === "string");
      return { usageRows, snapshots, codemodeRevisions };
    });

    expect(daytimeInspection.snapshots).toEqual([]);
    const byKey = new Map(daytimeInspection.usageRows.map((r) => [r.tool_key, r]));
    expect(byKey.get("r2_list")).toMatchObject({ score: 0, pending_calls: 2 });
    expect(byKey.get("edit")).toMatchObject({ score: 0, pending_calls: 2 });
    expect(byKey.get("write")).toMatchObject({ score: 0, pending_calls: 1 });
    expect(byKey.get("mcp_notion_notion_search")).toMatchObject({ score: 0, pending_calls: 2 });

    expect(seen.seen.parent).toHaveLength(4);
    expect(daytimeInspection.codemodeRevisions).toHaveLength(2);
    const afterRefreshCodemode = daytimeInspection.codemodeRevisions[1]!;
    expect(afterRefreshCodemode).not.toContain("### `edit`");
    expect(seen.seen.parent[1]?.sections.codemode).toBe(afterRefreshCodemode);
    expect(seen.seen.parent[2]?.sections.codemode).toBe(afterRefreshCodemode);
    expect(seen.seen.parent[3]?.sections.codemode).toBe(afterRefreshCodemode);

    expect(await owner.submit(webInput("web-cm-3", "第三轮日间无目录变更调用"))).toEqual({ status: "done" });
    expect(seen.seen.parent).toHaveLength(5);
    expect(seen.seen.parent[4]?.sections.codemode).toBe(afterRefreshCodemode);
    const afterTurn3Daytime = await runInDurableObject(owner, async (_inst, state) =>
      state.storage.sql
        .exec<{ cm: string | null }>(
          "SELECT json_extract(record, '$.model[0].sections.codemode') AS cm FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.system'",
        )
        .toArray()
        .map((r) => r.cm)
        .filter((cm): cm is string => typeof cm === "string"),
    );
    expect(afterTurn3Daytime).toHaveLength(2);

    const settledAt = 1_760_500_000_000;
    const report = await owner.maintain({ kind: "codemode_rank", now: settledAt });
    expect(report).toEqual({
      kind: "codemode_rank",
      ranked: daytimeInspection.usageRows.length,
      settledAt,
    });

    expect(await owner.submit(webInput("web-cm-4", "次日早上新回合"))).toEqual({ status: "done" });
    expect(seen.seen.parent).toHaveLength(6);

    const settledInspection = await runInDurableObject(owner, async (_inst, state) => {
      const usageRows = state.storage.sql
        .exec<{ tool_key: string; score: number; pending_calls: number }>(
          "SELECT tool_key, score, pending_calls FROM codemode_tool_usage ORDER BY tool_key",
        )
        .toArray();
      const snapshot = state.storage.sql
        .exec<{ id: number; weights_json: string; settled_at: number }>(
          "SELECT id, weights_json, settled_at FROM codemode_rank_snapshot WHERE id = 1",
        )
        .toArray()[0];
      const codemodeRevisions = state.storage.sql
        .exec<{ cm: string | null }>(
          "SELECT json_extract(record, '$.model[0].sections.codemode') AS cm FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.system'",
        )
        .toArray()
        .map((r) => r.cm)
        .filter((cm): cm is string => typeof cm === "string");
      return { usageRows, snapshot, codemodeRevisions };
    });

    expect(settledInspection.snapshot?.settled_at).toBe(settledAt);
    const weights = JSON.parse(settledInspection.snapshot!.weights_json) as Record<string, number>;
    expect(weights.edit).toBe(2);
    expect(weights.r2_list).toBe(2);
    expect(weights.mcp_notion_notion_search).toBe(2);
    expect(settledInspection.usageRows.every((r) => r.pending_calls === 0 && r.score > 0)).toBe(true);

    expect(settledInspection.codemodeRevisions).toHaveLength(3);
    const promotedSection = settledInspection.codemodeRevisions[2]!;
    expect(seen.seen.parent[5]?.sections.codemode).toBe(promotedSection);
    expect(promotedSection).toContain("### `edit`");
    expect(promotedSection).toContain("### `r2_list`");
    expect(promotedSection).toContain("### `write`");
    expect(promotedSection).toContain("### `mcp_notion_notion_search_");
    const blocks = promotedSection.match(/### `[^`]+`(?:\s+\(`[^`]+`\))?\n[\s\S]*?```ts\n[\s\S]*?\n```/g) ?? [];
    const totalTokens = blocks.reduce((sum, b) => sum + Math.ceil(b.length / 4), 0);
    expect(totalTokens).toBeLessThanOrEqual(3000);

    await runInDurableObject(owner, async (_inst, state) => {
      const preserved = state.storage.sql
        .exec<{ tool_key: string; score: number; pending_calls: number; last_used_at: number; updated_at: number }>(
          "SELECT tool_key, score, pending_calls, last_used_at, updated_at FROM codemode_tool_usage ORDER BY tool_key",
        )
        .toArray();
      state.storage.sql.exec("DROP TABLE codemode_tool_usage");
      state.storage.sql.exec(`CREATE TABLE codemode_tool_usage (
        tool_key TEXT PRIMARY KEY,
        score REAL NOT NULL DEFAULT 0,
        pending_calls INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      )`);
      for (const row of preserved) {
        state.storage.sql.exec(
          "INSERT INTO codemode_tool_usage (tool_key, score, pending_calls, last_used_at, updated_at) VALUES (?, ?, ?, ?, ?)",
          row.tool_key,
          row.score,
          row.pending_calls,
          row.last_used_at,
          row.updated_at,
        );
      }
    });
    await evictDurableObject(owner);
    expect(await owner.submit(webInput("web-cm-5", "DO 重建后复核快照恢复与旧表升级"))).toEqual({ status: "done" });
    expect(seen.seen.parent).toHaveLength(7);
    expect(seen.seen.parent[6]?.sections.codemode).toBe(promotedSection);
    const migratedCols = await runInDurableObject(owner, async (_inst, state) =>
      state.storage.sql.exec<{ name: string }>("PRAGMA table_info(codemode_tool_usage)").toArray().map((c) => c.name),
    );
    expect(migratedCols).toContain("pending_external_calls");
  });

  it("propagates settled weights to owner non-sandboxed SubagentDOs with zero churn, rolls up child usage, and isolates sandboxed subagents", async () => {
    const remote = fakeRemote();
    await ensureNotionServer();
    await login();
    remote.state.tools = Array.from({ length: 10 }, (_, idx) => ({
      name: `op-${String(idx).padStart(2, "0")}`,
      description: `Notion delegated op ${idx} ${"x".repeat(620 + idx * 20)}`,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string", description: "q".repeat(300) } },
        required: ["query"],
        additionalProperties: false,
      },
    }));
    const allNames = remote.state.tools.map((t) => t.name);
    let nRec = await registry().mcpServerGet("notion");
    await manageMcp(env, { action: "probe", id: "notion", expectedRevision: nRec.revision });
    nRec = await registry().mcpServerGet("notion");
    await registry().mcpServerActivate("notion", nRec.revision, { allow: allNames, readOnly: allNames });

    const seen = twoModels(
      [
        spawn("子任务第一阶段执行", { summary: "子任务权重继承核验" }),
        { text: "已派出" },
        (outs) => ({ tool: "subagent", args: { action: "message", id: idOf(outs[0]), text: "继续第二阶段" } }),
        { text: "已追问" },
        { text: "主会话汇总完成" },
        spawn("外部隔离子任务", { summary: "外部隔离子任务核验" }),
        { text: "外部已派出" },
        { text: "外部已收到汇报" },
        { text: "伪造汇报已忽略" },
        {
          tool: "codemode",
          args: {
            code: `
              await tools.write({ path: "r2://ext-direct.txt", content: "isolated" });
              for (let i = 0; i < 5; i++) {
                await tools.read({ path: "r2://ext-direct.txt" });
              }
              for (let i = 0; i < 3; i++) {
                await tools.r2_list({});
              }
              await tools.read({ path: "r2://ext-dir/" }).catch(() => "err");
              await tools.generate_image({ prompt: "missing-codex-login" }).catch(() => "err");
              await tools.ops_logs({}).catch(() => "denied");
              return "ext-direct-ok";
            `,
          },
        },
        { text: "外部直接调用完成" },
        {
          tool: "codemode",
          args: {
            code: `
              await tools.read({ path: "r2://ext-direct.txt" }).catch(() => "policy-blocked");
              return "ext-coding-disabled-checked";
            `,
          },
        },
        { text: "外部停用编码策略核验完成" },
        {
          tool: "codemode",
          args: {
            code: `
              await tools.r2_list({});
              return "readonly-blocked";
            `,
          },
        },
        { text: "只读事件回合核验完成" },
        {
          tool: "codemode",
          args: {
            code: `
              await tools.read({ path: "r2://owner-dir/" }).catch(() => "failed");
              return "owner-err-skipped";
            `,
          },
        },
        { text: "失败调用不计入完成" },
        { text: "幂等追问汇报完成" },
      ],
      [
        {
          tool: "codemode",
          args: {
            code: `
              const target = ALL_TOOLS.find(t => t.name.startsWith("mcp_notion_op_09_")).name;
              await tools[target]({ query: "sub-1" });
              await tools[target]({ query: "sub-2" });
              await tools.r2_list({ prefix: "home/" });
              return "phase1-ok";
            `,
          },
        },
        { text: "子任务阶段一完成" },
        {
          tool: "codemode",
          args: {
            code: `
              await tools.r2_list({ prefix: "home/" });
              return "phase2-ok";
            `,
          },
        },
        { text: "子任务阶段二完成" },
        {
          tool: "codemode",
          args: {
            code: `
              await tools.r2_list({});
              await tools.r2_list({});
              await tools.r2_list({});
              return "ext-ok";
            `,
          },
        },
        { text: "外部子任务完成" },
        { text: "幂等重试回复" },
      ],
    );

    const owner = env.THREAD.getByName("owner");
    await owner.refreshMcp();

    const settledAt = 1_760_600_000_000;
    await runInDurableObject(owner, async (_inst, state) => {
      state.storage.sql.exec(
        "INSERT INTO codemode_tool_usage (tool_key, score, pending_calls, last_used_at, updated_at) VALUES ('mcp_notion_op_09', 0, 6, ?, ?), ('r2_list', 0, 6, ?, ?)",
        settledAt - 1000,
        settledAt - 1000,
        settledAt - 1000,
        settledAt - 1000,
      );
    });
    expect(await owner.maintain({ kind: "codemode_rank", now: settledAt })).toEqual({
      kind: "codemode_rank",
      ranked: 2,
      settledAt,
    });

    expect(await owner.submit(input(901, "派出可信子任务", 10000001))).toEqual({ status: "done" });
    await reports("owner", 2);
    const ownerChildId = idOf(seen.outputs.parent[0]);
    expect(ownerChildId).toMatch(/^[0-9a-f-]{36}$/);
    await expect.poll(
      async () =>
        await runInDurableObject(owner, (_i, s) =>
          s.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM inbound WHERE kind='subagent' AND status='done'")
            .one().n,
        ),
      { timeout: 8_000 },
    ).toBe(2);

    const ownerChildInspection = await runInDurableObject(child("owner", ownerChildId), async (_inst, state) => {
      const weightsRow = state.storage.sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'codemode_weights'")
        .toArray()[0];
      const bufferRows = state.storage.sql
        .exec<{ tool_key: string; calls: number }>("SELECT tool_key, calls FROM codemode_usage_buffer")
        .toArray();
      const codemodeRevisions = state.storage.sql
        .exec<{ cm: string | null }>(
          "SELECT json_extract(record, '$.model[0].sections.codemode') AS cm FROM pi_entries WHERE json_extract(record, '$.kind') = 'pi.system'",
        )
        .toArray()
        .map((r) => r.cm)
        .filter((cm): cm is string => typeof cm === "string");
      return { weightsRow, bufferRows, codemodeRevisions };
    });

    expect(JSON.parse(ownerChildInspection.weightsRow!.value)).toEqual({
      mcp_notion_op_09: 6,
      r2_list: 6,
    });
    expect(ownerChildInspection.bufferRows).toEqual([]);
    expect(ownerChildInspection.codemodeRevisions).toHaveLength(1);
    const childCodemode = ownerChildInspection.codemodeRevisions[0]!;
    expect(childCodemode).toContain("### `mcp_notion_op_09_");
    expect(childCodemode).toContain("### `r2_list`");
    const childBlocks = childCodemode.match(/### `[^`]+`(?:\s+\(`[^`]+`\))?\n[\s\S]*?```ts\n[\s\S]*?\n```/g) ?? [];
    const childTokens = childBlocks.reduce((sum, b) => sum + Math.ceil(b.length / 4), 0);
    expect(childTokens).toBeLessThanOrEqual(3000);

    const ownerAfterTrustedChild = await runInDurableObject(owner, async (_inst, state) =>
      state.storage.sql
        .exec<{ tool_key: string; score: number; pending_calls: number }>(
          "SELECT tool_key, score, pending_calls FROM codemode_tool_usage ORDER BY tool_key",
        )
        .toArray(),
    );
    expect(ownerAfterTrustedChild).toEqual([
      { tool_key: "mcp_notion_op_09", score: 6, pending_calls: 2 },
      { tool_key: "r2_list", score: 6, pending_calls: 2 },
    ]);

    const curPolicy = await registry().toolPolicy();
    const extEnabled = await registry().putToolPolicy(
      {
        ...curPolicy.value,
        external: [...new Set([...curPolicy.value.external, "subagent", "coding"])],
      },
      curPolicy.revision,
    );
    try {
      expect(await owner.submit(input(905, "群内派隔离子任务", 10000003, 200000001, true))).toEqual({ status: "done" });
      await reports("owner", 3);
      const extChildId = idOf(seen.outputs.parent.at(-1));
      expect(extChildId).toMatch(/^[0-9a-f-]{36}$/);
      expect(extChildId).not.toBe(ownerChildId);
      await expect.poll(
        async () =>
          await runInDurableObject(owner, (_i, s) =>
            s.storage.sql
              .exec<{ n: number }>("SELECT COUNT(*) AS n FROM inbound WHERE kind='subagent' AND status='done'")
              .one().n,
          ),
        { timeout: 8_000 },
      ).toBe(3);

      const extChildInspection = await runInDurableObject(child("owner", extChildId), async (_inst, state) => {
        const weightsRows = state.storage.sql
          .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'codemode_weights'")
          .toArray();
        const bufferRows = state.storage.sql
          .exec<{ tool_key: string; calls: number }>("SELECT tool_key, calls FROM codemode_usage_buffer")
          .toArray();
        return { weightsRows, bufferRows };
      });
      expect(extChildInspection.weightsRows).toEqual([]);
      expect(extChildInspection.bufferRows).toEqual([]);

      await runInDurableObject(owner, async (inst) => {
        const subHost = (inst as unknown as { subagentHost: { subagentReport(r: unknown): Promise<string> } }).subagentHost;
        await subHost.subagentReport({
          subagentId: extChildId,
          requestId: "forged-rollup",
          text: "forged",
          identity: { turn: "message", as: { userId: "10000003", nickname: "访客", owner: false } },
          outcome: "done",
          state: { status: "done", version: 99 },
          codemodeUsage: [{ toolKey: "r2_list", calls: 50, lastUsedAt: Date.now() }],
        });
      });
      await expect.poll(
        async () =>
          await runInDurableObject(owner, (_i, s) =>
            s.storage.sql
              .exec<{ n: number }>("SELECT COUNT(*) AS n FROM inbound WHERE kind='subagent' AND status='done'")
              .one().n,
          ),
        { timeout: 8_000 },
      ).toBe(4);

      const ownerAfterExtChild = await runInDurableObject(owner, async (_inst, state) =>
        state.storage.sql
          .exec<{ tool_key: string; score: number; pending_calls: number; pending_external_calls: number }>(
            "SELECT tool_key, score, pending_calls, pending_external_calls FROM codemode_tool_usage ORDER BY tool_key",
          )
          .toArray(),
      );
      expect(ownerAfterExtChild).toEqual([
        { tool_key: "mcp_notion_op_09", score: 6, pending_calls: 2, pending_external_calls: 0 },
        { tool_key: "r2_list", score: 6, pending_calls: 2, pending_external_calls: 0 },
      ]);

      expect(await owner.submit(input(906, "群内直接调用 codemode", 10000003, 200000001, true))).toEqual({ status: "done" });

      const extNoCoding = await registry().putToolPolicy(
        {
          ...curPolicy.value,
          external: ["sendIM", "readIM", "generate_image"],
        },
        extEnabled.ok ? extEnabled.current.revision : curPolicy.revision,
      );
      expect(extNoCoding.ok).toBe(true);
      expect(await owner.submit(input(908, "群内关闭编码后尝试读取", 10000003, 200000001, true))).toEqual({ status: "done" });

      expect(
        await owner.submit({
          ...input(909, "外部只读事件分诊", 10000001),
          messageId: "evt_readonly_909",
          kind: "event",
        }),
      ).toEqual({ status: "done" });

      expect(await owner.submit(input(907, "主人调用失败工具不污染计数", 10000001))).toEqual({ status: "done" });

      const ownerAfterExtDirectAndErr = await runInDurableObject(owner, async (_inst, state) =>
        state.storage.sql
          .exec<{ tool_key: string; score: number; pending_calls: number; pending_external_calls: number }>(
            "SELECT tool_key, score, pending_calls, pending_external_calls FROM codemode_tool_usage ORDER BY tool_key",
          )
          .toArray(),
      );
      expect(ownerAfterExtDirectAndErr).toEqual([
        { tool_key: "mcp_notion_op_09", score: 6, pending_calls: 2, pending_external_calls: 0 },
        { tool_key: "r2_list", score: 6, pending_calls: 2, pending_external_calls: 3 },
        { tool_key: "read", score: 0, pending_calls: 0, pending_external_calls: 5 },
        { tool_key: "write", score: 0, pending_calls: 0, pending_external_calls: 1 },
      ]);

      const ownerCallerIdentity = { turn: "message" as const, as: { userId: "10000001", nickname: "主人", owner: true } };
      const toChild = subagentName("owner", ownerChildId);
      const firstSend = await runInDurableObject(owner, async (inst) => {
        const subHost = (inst as unknown as {
          subagentHost: { sendAgentMessage(a: unknown, seed: string, i: undefined, c: unknown): Promise<{ messageId: string; status: string }> };
        }).subagentHost;
        return subHost.sendAgentMessage({ to: toChild, text: "跨结算幂等重试检查" }, "retry-across-settle", undefined, ownerCallerIdentity);
      });
      expect(firstSend.status).toBe("accepted");

      const nextDaySettledAt = settledAt + 86_400_000;
      const nextDayReport = await owner.maintain({ kind: "codemode_rank", now: nextDaySettledAt });
      expect(nextDayReport).toEqual({ kind: "codemode_rank", ranked: 4, settledAt: nextDaySettledAt });

      const settledAfterExt = await runInDurableObject(owner, async (_inst, state) => {
        const usageRows = state.storage.sql
          .exec<{ tool_key: string; score: number; pending_calls: number; pending_external_calls: number }>(
            "SELECT tool_key, score, pending_calls, pending_external_calls FROM codemode_tool_usage ORDER BY tool_key",
          )
          .toArray();
        const snap = state.storage.sql
          .exec<{ weights_json: string }>("SELECT weights_json FROM codemode_rank_snapshot WHERE id = 1")
          .one();
        return { usageRows, weights: JSON.parse(snap.weights_json) as Record<string, number> };
      });
      expect(settledAfterExt.weights).toEqual({
        mcp_notion_op_09: 7.1,
        r2_list: 9.1,
        read: 2,
        write: 1,
      });
      expect(
        settledAfterExt.usageRows.every((r) => r.pending_calls === 0 && r.pending_external_calls === 0),
      ).toBe(true);

      const retryAfterWeightChange = await runInDurableObject(owner, async (inst) => {
        const subHost = (inst as unknown as {
          subagentHost: { sendAgentMessage(a: unknown, seed: string, i: undefined, c: unknown): Promise<{ messageId: string; status: string }> };
        }).subagentHost;
        return subHost.sendAgentMessage({ to: toChild, text: "跨结算幂等重试检查" }, "retry-across-settle", undefined, ownerCallerIdentity);
      });
      expect(retryAfterWeightChange).toMatchObject({ messageId: firstSend.messageId, status: "duplicate" });

      const childGen = await child("owner", ownerChildId).agentGeneration();
      const retryWithoutWeights = await child("owner", ownerChildId).agentReceive({
        id: firstSend.messageId,
        from: "owner",
        to: toChild,
        text: "跨结算幂等重试检查",
        files: [],
        targetGeneration: childGen,
      });
      expect(retryWithoutWeights).toMatchObject({ messageId: firstSend.messageId, status: "duplicate" });

      await reports("owner", 5);
    } finally {
      const latestPolicy = await registry().toolPolicy();
      await registry().putToolPolicy(curPolicy.defaults, latestPolicy.revision);
    }
  });

  it("runs durable tools.sleep inside ThreadDO codemode without waking SandboxDO and blocks readonly turns", async () => {
    const execSpy = vi.spyOn(SandboxDO.prototype, "exec");
    const owner = env.THREAD.getByName("owner");
    const { outputs } = twoModels([
      { tool: "codemode", args: { code: "const r = await tools.sleep({ ms: 25 }); text(JSON.stringify(r));" } },
      { text: "ok1" },
      { tool: "codemode", args: { code: "const r = await tools.sleep({ ms: 25 }); text(JSON.stringify(r));" } },
      { text: "ok2" },
    ], []);

    expect(await owner.submit(input(91, "测试持久休眠", 10000001))).toEqual({ status: "done" });
    const sleepLine = outputs.parent.find((out) => out.includes("sleptMs"));
    expect(sleepLine).toBeDefined();
    const match = /\{[^{}]*"sleptMs"[^{}]*\}/.exec(sleepLine ?? "");
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![0]!) as { sleptMs: number; until: number };
    expect(parsed.sleptMs).toBeGreaterThanOrEqual(15);
    expect(parsed.sleptMs).toBeLessThan(5_000);
    expect(parsed.until).toBeGreaterThan(0);
    expect(execSpy).not.toHaveBeenCalled();

    expect(await owner.submit({ ...input(92, "只读事件不能休眠", 10000001), kind: "event" })).toEqual({ status: "done" });
    expect(outputs.parent.some((out) => out.includes("event_turn_readonly"))).toBe(true);
    expect(execSpy).not.toHaveBeenCalled();
  });
});
