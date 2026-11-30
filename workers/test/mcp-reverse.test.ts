import { env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createRegistry } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { ThreadMcp, type McpAuthority } from "../src/mcp";
import { connectionDigest, serverDigest } from "../src/mcp/names";
import { MCP_CATALOG_SCHEMA } from "../src/mcp/catalog";
import worker from "../src/index";
import { McpConnection } from "../src/mcp/connection";
import { MCP_CONFIG } from "../src/mcp/config";
import { manageMcp } from "../src/mcp/manage";

afterEach(reset);
const id = "fixture-node", bearer = "Bearer " + "a".repeat(43);
const upgrade = (auth = "", suffix = "", serverId = id) => worker.fetch(new Request(env.PUBLIC_ORIGIN + "/mcp/reverse/" + serverId + suffix,
  { headers: { Upgrade: "websocket", ...(auth ? { Authorization: auth } : {}) } }), env);
const limits = { ...MCP_CONFIG.limits, connectMs: 2000, callMs: 2000 };
async function node(label: string, beforeReply?: (s: WebSocket) => void | Promise<void>, serverId = id, names = ["hello"]) {
  const socket = (await upgrade(bearer, "", serverId)).webSocket!;
  const sessions = new Map<string, Transport>();
  async function receive(e: MessageEvent) {
    const frame = JSON.parse(String(e.data)) as { session: string; message: JSONRPCMessage; close?: true };
    let transport = sessions.get(frame.session);
    if (frame.close) { await transport?.close(); sessions.delete(frame.session); return; }
    if (!transport) {
      const sdk = new Server({ name: label, version: "1" }, { capabilities: { tools: {} } });
      sdk.setRequestHandler(ListToolsRequestSchema, () => ({ tools: names.map(name => ({ name, inputSchema: { type: "object" as const } })) }));
      sdk.setRequestHandler(CallToolRequestSchema, async () => { await beforeReply?.(socket); return { content: [{ type: "text", text: serverId === "android" ? "private-fixture-reply" : label }] }; });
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
      const approval = (await mcp.policy.list(scope))[0]!;
      expect(JSON.stringify(await mcp.reviewApproval(scope, approval.id, "approve", owner, async () => actor))).toContain("outcome_unknown");
      const replacement = await node("replacement", () => { calls++; });
      expect(JSON.stringify(await mcp.invoke(call, async () => actor))).toContain("outcome_unknown");
      expect(calls).toBe(1);
      replacement.close(1000);
    } finally { await mcp.close(); }
  });
});

it("gates Android replies and records only a redacted receipt through ThreadMcp", async () => {
  const serverId = "android", names = ["list_devices", "list_tools", "call_tool"];
  const owner: McpAuthority = { kind: "message", scope: "owner", actor: "fixture-owner", owner: true, generation: 1, replyChannel: "web" };
  const scope = "group:200000001";
  const actor: McpAuthority = { ...owner, kind: "subagent", scope, owner: false, actor: "10000003", subagentId: "selected" };
  const registry = env.REGISTRY.getByName("main");
  const draft = await registry.mcpServerPut({ id: serverId, transport: "reverse-websocket" }, "absent");
  await registry.mcpCredentialPut(serverId, draft.revision, { Authorization: bearer });
  for (const who of [owner, actor]) await runInDurableObject(env.THREAD.getByName(who.scope), async (_instance, state) => {
  const registry = env.REGISTRY.getByName("main");
  let calls = 0, onDispatch: (() => Promise<void>) | undefined;
  const socket = await node("android", async () => { calls++; await onDispatch?.(); }, serverId, names);
  try {
    expect(await manageMcp(env, { action: "probe", id: serverId, expectedRevision: (await registry.mcpServerGet(serverId)).revision })).toMatchObject({ status: "ready" });
    const active = await registry.mcpServerActivate(serverId, (await registry.mcpServerGet(serverId)).revision, { allow: names, readOnly: names.slice(0, 2) });
    if ("error" in active) throw new Error("activation_failed");
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + "CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)");
      const mcp = new ThreadMcp(db, env, createRegistry(), async () => who, { ...MCP_CONFIG, servers: [active.server], limits }, { scope: who.scope });
      try {
        await mcp.restore();
        let version = "none";
        const grant = async (tools: string[], required = true, actors = [actor.actor]) => {
          version = (await mcp.setAccess(scope, serverId, { tools, actors, resourceAllow: [], toolApproval: required ? "required" : "none", expiresAt: null }, version, owner)).revision;
        };
        if (!who.owner) await grant(names, false);
        await mcp.refreshAll();
        const snapshotFor = (selected: string[]) => mcp.captureCapabilities(who, [{ server: serverId, tools: selected }]);
        const snapshot = await snapshotFor(["call_tool"]), empty = await snapshotFor([]);
        const write = { name: snapshot.tools[0]!, args: {}, operationId: "approved-once", snapshot };
        if (!who.owner) {
          const direct = await mcp.invoke({ ...write, operationId: "child-direct" }, async () => who);
          expect(JSON.stringify(direct.output)).toContain("private-fixture-reply");
          await grant(names);
        }
        const before = calls;
        expect((await mcp.invoke({ ...write, snapshot: empty }, async () => ({ ...who, kind: "subagent", subagentId: "unselected" }))).isError).toBe(true);
        expect(calls).toBe(before);
        const invoke = () => mcp.invoke(write, async () => who);
        const first = await invoke();
        if (who.owner) expect(JSON.stringify(first.output)).toContain("private-fixture-reply");
        else {
          expect(JSON.stringify(first)).toContain("pending");
          expect(calls).toBe(before);
          const pending = (await mcp.policy.list(scope))[0]!;
          const receipt = JSON.stringify(await mcp.reviewApproval(scope, pending.id, "approve", owner, async () => who));
          expect(receipt).toContain("already_dispatched");
          expect(receipt).not.toContain("private-fixture-reply");
          expect((await mcp.policy.approval(pending.id, scope))?.status).toBe("succeeded");
        }
        expect(JSON.stringify(await invoke())).toContain("already_dispatched");
        expect(calls).toBe(before + 1);
        for (const table of ["mcp_approvals", "mcp_invocations"])
          expect(JSON.stringify(state.storage.sql.exec("SELECT result_json FROM " + table).toArray())).not.toContain("private-fixture-reply");
        if (who.owner) {
          // A service disable -> identical activation is not the same publication generation.
          const old = serverDigest(active.server);
          const disabled = await registry.mcpServerDisable(serverId, active.revision);
          const again = await registry.mcpServerActivate(serverId, disabled.revision, { allow: names, readOnly: names.slice(0, 2) });
          if ("error" in again) throw new Error("activation_failed");
          expect(connectionDigest(again.server)).toBe(connectionDigest(active.server));
          expect(await registry.mcpServerCurrent(serverId, old)).toBe(false);
          expect(await registry.mcpServerCurrent(serverId, serverDigest(again.server))).toBe(true);
          return;
        }
        for (const raw of names) {
          const snap = await snapshotFor([raw]), call = { name: snap.tools[0]!, args: {}, operationId: "revoke-" + raw, snapshot: snap };
          const prior = calls;
          const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
          onDispatch = async () => { entered.resolve(); await release.promise; };
          const initial = mcp.invoke(call, async () => who);
          let flight: Promise<unknown> = initial;
          if (raw === "call_tool") {
            expect(JSON.stringify(await initial)).toContain("pending");
            expect(calls).toBe(prior);
            const pending = (await mcp.policy.list(scope)).find(p => p.operation_id === call.operationId)!;
            flight = mcp.reviewApproval(scope, pending.id, "approve", owner, async () => who);
          }
          try { await entered.promise; await grant([]); } finally { release.resolve(); }
          const reply = await flight;
          expect(JSON.stringify(reply)).toContain(raw === "call_tool" ? "outcome_unknown" : "denied");
          expect(JSON.stringify(reply)).not.toContain("private-fixture-reply");
          expect(calls).toBe(prior + 1);
          expect((await mcp.invoke(call, async () => who)).isError).toBe(true);
          expect(calls).toBe(prior + 1);
          onDispatch = undefined;
          await grant(names);
        }
        await grant(names, false);
        for (const raw of names) {
          const snap = await snapshotFor([raw]);
          const call = { name: snap.tools[0]!, args: {}, operationId: "old-" + raw, snapshot: snap };
          const prior = calls, entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
          onDispatch = async () => { entered.resolve(); await release.promise; };
          const flight = mcp.invoke(call, async () => who);
          try {
            await entered.promise;
            // Same actor, tool, expiry, approval mode and scope after re-grant. New edge generation.
            await grant(names.filter(n => n !== raw), false);
            await grant(names, false);
          } finally { release.resolve(); }
          const old = await flight;
          expect(old.isError).toBe(true);
          expect(JSON.stringify(old)).not.toContain("private-fixture-reply");
          expect(JSON.stringify(old)).toContain(raw === "call_tool" ? "outcome_unknown" : "denied");
          onDispatch = undefined;
          expect((await mcp.invoke(call, async () => who)).isError).toBe(true);
          expect(calls).toBe(prior + 1);
          expect(JSON.stringify(await mcp.invoke({ ...call, operationId: "new-" + raw }, async () => who))).toContain("private-fixture-reply");
          expect(calls).toBe(prior + 2);
        }
        // Changing an unrelated actor/tool must not invalidate a surviving relationship.
        const snap = await snapshotFor(["list_tools"]);
        const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        onDispatch = async () => { entered.resolve(); await release.promise; };
        const flight = mcp.invoke({name:snap.tools[0]!,args:{},operationId:"unrelated",snapshot:snap}, async () => who);
        try { await entered.promise; await grant(["list_tools"], false, [actor.actor,"10000004"]); }
        finally { release.resolve(); }
        expect(JSON.stringify(await flight)).toContain("private-fixture-reply");
      } finally { onDispatch = undefined; await mcp.close(); }
  } finally { socket.close(1000); }
  });
});
