import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createRegistry } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { ThreadMcp, type McpAuthority } from "../src/mcp";
import { connectionDigest, digest } from "../src/mcp/names";
import { MCP_CATALOG_SCHEMA } from "../src/mcp/catalog";
import worker from "../src/index";
import { RegistryDO } from "../src/registry";
import { McpConnection } from "../src/mcp/connection";
import { MCP_CONFIG } from "../src/mcp/config";
import { manageMcp } from "../src/mcp/manage";

afterEach(reset);
const id = "fixture-node", bearer = "Bearer " + "a".repeat(43);
const upgrade = (auth = "", suffix = "", serverId = id) => worker.fetch(new Request(env.PUBLIC_ORIGIN + "/mcp/reverse/" + serverId + suffix,
  { headers: { Upgrade: "websocket", ...(auth ? { Authorization: auth } : {}) } }), env);
const limits = { ...MCP_CONFIG.limits, connectMs: 2000, callMs: 2000 };
async function node(label: string, beforeReply?: (s: WebSocket, args?: Record<string, unknown>) => void | Promise<void>, serverId = id, names = ["hello"]) {
  const socket = (await upgrade(bearer, "", serverId)).webSocket!;
  const sessions = new Map<string, Transport>();
  async function receive(e: MessageEvent) {
    const frame = JSON.parse(String(e.data)) as { session: string; message: JSONRPCMessage; close?: true };
    let transport = sessions.get(frame.session);
    if (frame.close) { await transport?.close(); sessions.delete(frame.session); return; }
    if (!transport) {
      const sdk = new Server({ name: label, version: "1" }, { capabilities: { tools: {} } });
      sdk.setRequestHandler(ListToolsRequestSchema, () => ({ tools: names.map(name => ({ name, inputSchema: { type: "object" as const } })) }));
      sdk.setRequestHandler(CallToolRequestSchema, async req => { await beforeReply?.(socket,req.params.arguments); return { content: [{ type: "text", text: label }] }; });
      transport = { async start() {}, async send(message) { socket.send(JSON.stringify({ session: frame.session, message })); },
        async close() { this.onclose?.(); } };
      sessions.set(frame.session, transport);
      await sdk.connect(transport);
    }
    transport.onmessage?.(frame.message);
  }
  socket.addEventListener("message", e => { void receive(e); });
  socket.accept();
  return socket;
}

it("authenticates registration, probes a real SDK server and isolates replaced/disconnected sessions", async () => {
  const registry = env.REGISTRY.getByName("main");
  let record = await registry.mcpServerPut({ id, transport: "reverse-websocket" }, "absent");
  expect((await upgrade(bearer)).status).toBe(401);
  record = await registry.mcpCredentialPut(id, record.revision, { Authorization: bearer });
  expect((await upgrade()).status).toBe(401);
  expect((await upgrade("Bearer " + "b".repeat(43))).status).toBe(401);
  expect((await upgrade("", "?access_token=fixture")).status).toBe(401);
  const probe = () => manageMcp(env, { action: "probe", id, expectedRevision: record.revision });
  expect(await probe()).toMatchObject({ status: "unavailable", code: "reverse_offline" });
  const original = await node("one");
  expect(await probe()).toMatchObject({
    status: "ready",
    discovered: [{
      name: "hello",
      declaration: expect.stringContaining("declare const tools: { hello("),
      inputSchema: expect.stringContaining('"type": "object"'),
    }],
  });
  record = await registry.mcpServerGet(id);
  const open = () => McpConnection.open(record.server, env, limits, AbortSignal.timeout(3000), () => {});
  const call = (c: McpConnection) => c.callTool("hello", {}, { scope: "owner" }, AbortSignal.timeout(3000));
  const a = await open();
  expect((await call(a)).content).toEqual([{ type: "text", text: "one" }]);
  const replacement = await node("two");
  await expect(call(a)).rejects.toThrow();
  const b = await open();
  // 模拟旧物理连接已不在活动列表，但其 close 事件在替换后才送达。
  await runInDurableObject(env.BRIDGE.getByName("mcp-reverse:" + connectionDigest(record.server)), (relay, state) => {
    const late = new WebSocketPair();
    state.acceptWebSocket(late[1], ["device"]);
    late[1].serializeAttachment({ session: "device", generation: crypto.randomUUID(), active: true });
    relay.webSocketClose(late[1], 1000);
    late[0].accept(); late[0].close(1000);
  });
  expect((await call(b)).content).toEqual([{ type: "text", text: "two" }]);
  replacement.close(1000);
  await expect(call(b)).rejects.toThrow();
  expect(await probe()).toMatchObject({ status: "unavailable", code: "reverse_offline" });
  const reconnected = await node("three"), c = await open();
  expect((await call(c)).content).toEqual([{ type: "text", text: "three" }]);
  await Promise.all([a.close(), b.close(), c.close()]);
  reconnected.close(1000); original.close(1000);
});

it("reports registration to admins and carries large replies, heartbeat and independent session close", async () => {
  const registry = env.REGISTRY.getByName("main");
  const draft = await registry.mcpServerPut({ id, transport: "reverse-websocket" }, "absent");
  const { server } = await registry.mcpCredentialPut(id, draft.revision, { Authorization: bearer });
  const relay = env.BRIDGE.getByName("mcp-reverse:" + connectionDigest(server));
  async function adminOnline() {
    const res = await worker.fetch(new Request(env.PUBLIC_ORIGIN + "/admin/mcp/servers",
      { headers: { Authorization: "Bearer synthetic-admin" } }), { ...env, ADMIN_TOKEN: "synthetic-admin" });
    expect(res.status).toBe(200);
    const { servers } = await res.json<{ servers: { server: { id: string }; online?: boolean }[] }>();
    return servers.find(row => row.server.id === id)?.online;
  }
  async function openSession() {
    const response = await relay.fetch("https://relay/session", { headers: { Upgrade: "websocket" } });
    expect(response.status).toBe(101);
    response.webSocket!.accept();
    return response.webSocket!;
  }
  function nextMessage(socket: WebSocket) {
    return new Promise<string>(resolve => socket.addEventListener("message", e => resolve(String(e.data)), { once: true }));
  }
  function nextClose(socket: WebSocket) {
    return new Promise<void>(resolve => socket.addEventListener("close", () => resolve(), { once: true }));
  }
  expect(await adminOnline()).toBe(false);
  const device = (await upgrade(bearer)).webSocket!;
  device.accept();
  const first = await openSession(), second = await openSession();
  try {
    expect(await adminOnline()).toBe(true);
    const heartbeat = nextMessage(device);
    device.send("ping");
    expect(await heartbeat).toBe("pong");

    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    async function identify(socket: WebSocket) {
      const received = nextMessage(device);
      socket.send(JSON.stringify(ping));
      const frame = JSON.parse(await received);
      expect(frame.message).toEqual(ping);
      return frame.session as string;
    }
    const firstId = await identify(first), secondId = await identify(second);
    expect(firstId).not.toBe(secondId);
    const large = { jsonrpc: "2.0", id: 1, result: { text: "x".repeat(1024 * 1024 + 1) } };
    const received = nextMessage(first);
    device.send(JSON.stringify({ session: firstId, message: large }));
    expect(await received).toBe(JSON.stringify(large));

    const closed = nextClose(first);
    device.send(JSON.stringify({ session: firstId, close: true }));
    await closed;
    expect(await adminOnline()).toBe(true);
    const remaining = nextMessage(second);
    const reply = { jsonrpc: "2.0", id: 1, result: {} };
    device.send(JSON.stringify({ message: reply, session: secondId }));
    expect(JSON.parse(await remaining)).toEqual(reply);

    const disconnected = nextClose(second);
    device.close(1000);
    await disconnected;
    expect(await adminOnline()).toBe(false);
  } finally {
    first.close(1000); second.close(1000); device.close(1000);
  }
});

it("requires the normal approval and preserves unknown outcome when an approved write loses its reply", async () => {
  const registry = env.REGISTRY.getByName("main");
  let record = await registry.mcpServerPut({ id, transport: "reverse-websocket" }, "absent");
  record = await registry.mcpCredentialPut(id, record.revision, { Authorization: bearer });
  const scope = "group:200000001", actor: McpAuthority = { kind: "agent", scope, actor: "agent:" + scope, owner: false, generation: 2, replyChannel: "qq" };
  const owner: McpAuthority = { kind: "message", scope: "owner", actor: "admin:web", owner: true, generation: 1, replyChannel: "web" };
  await runInDurableObject(env.THREAD.getByName(scope), async (_instance, state) => {
    const registry = env.REGISTRY.getByName("main");
    let calls = 0;
    await node("first", socket => { calls++; socket.close(1000); });
    expect(await manageMcp(env, { action: "probe", id, expectedRevision: record.revision })).toMatchObject({ status: "ready" });
    const activated = await registry.mcpServerActivate(id, (await registry.mcpServerGet(id)).revision, { allow: ["hello"] });
    if ("error" in activated) throw new Error("activation_failed");
    const db = new DurableObjectSqliteDatabase(state.storage);
    await db.exec(MCP_CATALOG_SCHEMA + "CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)");
    const mcp = new ThreadMcp(db, env, createRegistry(), async () => actor, { ...MCP_CONFIG, servers: [activated.server], limits }, { scope });
    try {
      await mcp.restore();
      await mcp.setAccess(scope, id, { tools: ["hello"], actors: [actor.actor], resourceAllow: [], expiresAt: null }, "none", owner);
      await mcp.refreshAll();
      const snapshot = await mcp.captureCapabilities(actor), call = { name: snapshot.tools[0]!, args: {}, operationId: "one-write", snapshot };
      expect(JSON.stringify(await mcp.invoke(call, async () => actor))).toContain("pending");
      expect(calls).toBe(0);
      const approval = (await db.all<{ id: string }>("SELECT id FROM mcp_approvals WHERE scope=? ORDER BY created_at DESC LIMIT 100", scope))[0]!;
      expect(JSON.stringify(await mcp.reviewApproval(scope, approval.id, "approve", owner, async () => actor))).toContain("outcome_unknown");
      const replacement = await node("replacement", () => { calls++; });
      expect(JSON.stringify(await mcp.invoke(call, async () => actor))).toContain("outcome_unknown");
      expect(calls).toBe(1);
      replacement.close(1000);
    } finally { await mcp.close(); }
  });
});

it("enforces cua_identity on reverse-websocket handshake and idempotently purges legacy android rows", async () => {
  const registry = env.REGISTRY.getByName("main");
  const draft = await registry.mcpServerPut({ id, transport: "reverse-websocket" }, "absent");
  const record = await registry.mcpCredentialPut(id, draft.revision, { Authorization: bearer });
  const spoofedCua = await node("cua-spaces");
  try {
    await expect(McpConnection.open(record.server, env, limits, AbortSignal.timeout(3000), () => {})).rejects.toMatchObject({ code: "cua_identity" });
  } finally {
    spoofedCua.close(1000);
  }

  const cuaDraft = await registry.mcpServerPut({ id: "cua", transport: "reverse-websocket" }, "absent");
  const cuaRecord = await registry.mcpCredentialPut("cua", cuaDraft.revision, { Authorization: bearer });
  const wrongCua = await node("not-cua-spaces", undefined, "cua");
  try {
    await expect(McpConnection.open(cuaRecord.server, env, limits, AbortSignal.timeout(3000), () => {})).rejects.toMatchObject({ code: "cua_identity" });
  } finally {
    wrongCua.close(1000);
  }

  // 模拟存量 RegistryDO 中遗留的旧 id='android' 行、旧 schema 字段（secretHeaders/eventAllow）与 external-account 服务端行：
  // 已配置环境变量的 external-account 原地加密升级为 managed 并保留启用状态与工具/资源/已探测目录；缺失环境变量的保留配置并转为未配置凭据 + disabled。
  await runInDurableObject(registry, async (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("DELETE FROM mcp_server_meta WHERE key IN ('legacy_android_purged','legacy_mcp_schema_cleaned')");
    sql.exec("INSERT INTO mcp_servers(id,config,revision,secret) SELECT 'android',json_set(config,'$.id','android','$.enabled',json('true')),'old',secret FROM mcp_servers WHERE id=?", id);
    sql.exec("INSERT INTO mcp_servers(id,config,revision,discovered,secret) VALUES('legacy-ext',?,'old-ext',?,NULL)", JSON.stringify({
      id: "legacy-ext", enabled: true, transport: { kind: "streamable-http", url: "https://ext.example/mcp", headers: {}, secretHeaders: { Authorization: "CS2_WORKSHOP_AUTHORIZATION" } },
      resourceAllow: ["workshop://"],
      credential: { kind: "external-account", accountId: "owner-ext", revision: "1" }, access: { kind: "owner-private", revision: "acc-1" },
      tools: { allow: ["a", "b"], readOnly: ["a"], eventAllow: ["a"] }, replay: "unsafe",
    }), JSON.stringify({ tools: [{ name: "a", inputSchema: { type: "object" } }, { name: "b", inputSchema: { type: "object" } }] }));
    sql.exec("INSERT INTO mcp_servers(id,config,revision,discovered,secret) VALUES('legacy-missing',?,'old-missing',?,NULL)", JSON.stringify({
      id: "legacy-missing", enabled: true, transport: { kind: "streamable-http", url: "https://missing.example/mcp", secretHeaders: { Authorization: "MISSING_LEGACY_SECRET" } },
      resourceAllow: ["missing://"],
      credential: { kind: "external-account", accountId: "owner-missing", revision: "1" }, access: { kind: "owner-private" },
      tools: { allow: ["m1"], eventAllow: ["m1"] }, replay: "unsafe",
    }), JSON.stringify({ tools: [{ name: "m1", inputSchema: { type: "object" } }] }));
    sql.exec("UPDATE mcp_servers SET config=json_set(config,'$.transport.secretHeaders',json('{\"X-Old\":\"V\"}'),'$.tools.eventAllow',json('[\"a\"]')) WHERE id=?", id);
    sql.exec("INSERT INTO mcp_oauth_tokens(server_id,account_id,revision,issuer,access_token,updated_at) VALUES('android','acct','old','https://issuer.test','enc',1)");
    sql.exec("INSERT INTO mcp_oauth_logins(state,server_id,verifier,nonce_hash,created_at,expires_at) VALUES('st-android','android','v','nh',1,2)");
    sql.exec("INSERT INTO cua_android_devices(space_id,name,url,auth,enabled,revision,secret,updated_at) VALUES('android:pixel','Pixel','https://arc.example.com/mcp','token',1,'r1','sec',1)");
    const restarted = new RegistryDO(state, { ...env, CS2_WORKSHOP_AUTHORIZATION: "Bearer live-workshop-secret" } as typeof env);
    await (restarted as unknown as { mcpMigration: Promise<void> }).mcpMigration;
    const servers = restarted.mcpConfig().servers;
    expect(servers.some(server => server.id === "android")).toBe(false);
    const migrated = servers.find(server => server.id === "legacy-ext")!;
    expect(migrated).toMatchObject({
      id: "legacy-ext",
      enabled: true,
      credential: { kind: "managed", accountId: "owner-ext" },
      tools: { allow: ["a", "b"], readOnly: ["a"] },
      resourceAllow: ["workshop://"],
    });
    expect("secretHeaders" in migrated.transport).toBe(false);
    expect("eventAllow" in migrated.tools).toBe(false);
    expect(restarted.mcpServerGet("legacy-ext")).toMatchObject({
      credentialSet: true,
      discovered: [{ name: "a" }, { name: "b" }],
    });
    expect(await restarted.mcpCredentialHeaders("legacy-ext", connectionDigest(migrated))).toEqual({
      Authorization: "Bearer live-workshop-secret",
    });
    const statuses = await restarted.status();
    expect(statuses.find(s => s.server === "legacy-ext")).toMatchObject({ enabled: true, credential: "static", login: "ok" });

    const missing = servers.find(server => server.id === "legacy-missing")!;
    expect(missing).toMatchObject({
      id: "legacy-missing",
      enabled: false,
      credential: { kind: "managed", accountId: "owner-missing" },
      tools: { allow: ["m1"] },
      resourceAllow: ["missing://"],
    });
    expect("secretHeaders" in missing.transport).toBe(false);
    expect("eventAllow" in missing.tools).toBe(false);
    expect(restarted.mcpServerGet("legacy-missing")).toMatchObject({
      credentialSet: false,
      discovered: [{ name: "m1" }],
    });
    expect(statuses.find(s => s.server === "legacy-missing")).toMatchObject({ enabled: false, credential: "static", login: "needed" });

    const cleaned = JSON.parse(sql.exec<{ config: string }>("SELECT config FROM mcp_servers WHERE id=?", id).one().config);
    expect(cleaned.transport.secretHeaders).toBeUndefined();
    expect(cleaned.tools.eventAllow).toBeUndefined();
    expect(sql.exec("SELECT 1 FROM mcp_servers WHERE id='android'").toArray()).toHaveLength(0);
    expect(sql.exec("SELECT 1 FROM mcp_oauth_tokens WHERE server_id='android'").toArray()).toHaveLength(0);
    expect(sql.exec("SELECT 1 FROM mcp_oauth_logins WHERE server_id='android'").toArray()).toHaveLength(0);
    expect(sql.exec("SELECT 1 FROM cua_android_devices WHERE space_id='android:pixel'").toArray()).toHaveLength(1);
    expect((restarted as any).mcpServers.initialize()).toEqual({ purgedLegacyAndroid: false });
    await (restarted as any).mcpServers.migrateLegacyExternalAccounts({ ...env, CS2_WORKSHOP_AUTHORIZATION: "Bearer live-workshop-secret" });
  });
});

it("evicts orphaned BridgeDO connections when reverse-websocket digest changes on rotation, removal, or legacy migration", async () => {
  const waitClose = (socket: WebSocket) => new Promise<void>(resolve => {
    if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) { resolve(); return; }
    socket.addEventListener("close", () => resolve(), { once: true });
  });
  const registry = env.REGISTRY.getByName("main");
  const draft = await registry.mcpServerPut({ id: "cua", transport: "reverse-websocket" }, "absent");
  const first = await registry.mcpCredentialPut("cua", draft.revision, { Authorization: bearer });
  const firstDigest = connectionDigest(first.server);
  const firstSocket = (await upgrade(bearer, "", "cua")).webSocket!;
  firstSocket.accept();
  const secondBearer = "Bearer " + "z".repeat(43);
  let secondSocket: WebSocket | undefined;
  let legacySocket: WebSocket | undefined;
  try {
    expect(await env.BRIDGE.getByName("mcp-reverse:" + firstDigest).reverseOnline()).toBe(true);

    // 1. 凭据轮换改变 connectionDigest：旧 BridgeDO 主动关闭旧设备连接，不再继续维持 ping/pong 假在线。
    const firstClosed = waitClose(firstSocket);
    const rotated = await registry.mcpCredentialPut("cua", first.revision, { Authorization: secondBearer });
    const secondDigest = connectionDigest(rotated.server);
    expect(secondDigest).not.toBe(firstDigest);
    await firstClosed;
    await vi.waitFor(async () => expect(await env.BRIDGE.getByName("mcp-reverse:" + firstDigest).reverseOnline()).toBe(false));

    // 2. 删除服务：当前 BridgeDO 主动关闭连接。
    secondSocket = (await upgrade(secondBearer, "", "cua")).webSocket!;
    secondSocket.accept();
    expect(await env.BRIDGE.getByName("mcp-reverse:" + secondDigest).reverseOnline()).toBe(true);
    const secondClosed = waitClose(secondSocket);
    await registry.mcpServerRemove("cua", rotated.revision);
    await secondClosed;
    await vi.waitFor(async () => expect(await env.BRIDGE.getByName("mcp-reverse:" + secondDigest).reverseOnline()).toBe(false));

    // 3. 存量旧字段迁移移除 secretHeaders 导致 connectionDigest 变更：主动逐出迁出前的旧 BridgeDO。
    const recreated = await registry.mcpServerPut({ id: "cua", transport: "reverse-websocket" }, "absent");
    const recreatedCred = await registry.mcpCredentialPut("cua", recreated.revision, { Authorization: bearer });
    const legacyTransport = { ...recreatedCred.server.transport, secretHeaders: {} };
    const legacyDigest = digest(["cua", legacyTransport, recreatedCred.server.credential]);
    expect(legacyDigest).not.toBe(connectionDigest(recreatedCred.server));

    const legacyBridge = env.BRIDGE.getByName("mcp-reverse:" + legacyDigest);
    const regResp = await legacyBridge.fetch("https://relay/register", { headers: { Upgrade: "websocket" } });
    expect(regResp.status).toBe(101);
    legacySocket = regResp.webSocket!;
    legacySocket.accept();
    expect(await legacyBridge.reverseOnline()).toBe(true);
    const legacyClosed = waitClose(legacySocket);

    await runInDurableObject(registry, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM mcp_server_meta WHERE key='legacy_mcp_schema_cleaned'");
      sql.exec("UPDATE mcp_servers SET config=json_set(config,'$.transport.secretHeaders',json('{}')) WHERE id='cua'");
      const restarted = new RegistryDO(state, env);
      await (restarted as unknown as { mcpMigration: Promise<void> }).mcpMigration;
    });
    await legacyClosed;
    await vi.waitFor(async () => expect(await legacyBridge.reverseOnline()).toBe(false));
  } finally {
    firstSocket.close(1000);
    secondSocket?.close(1000);
    legacySocket?.close(1000);
  }
});
