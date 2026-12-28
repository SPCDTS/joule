import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { abortAllDurableObjects, env, reset, runInDurableObject } from "cloudflare:test";
import { createRegistry } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CuaDirectory } from "../src/cua/contracts";
import { CuaGrants } from "../src/cua/grants";
import { buildPairingPayload, issuePairingTicket } from "../src/cua/pairing";
import { createCuaPairingExtension } from "../src/tools/cua-pairing";
import { MediaRepository } from "../src/media/repository";
import { ThreadMcp, type McpAuthority } from "../src/mcp";
import { MCP_CONFIG, toolNames } from "../src/mcp/config";
import { createSubagentCapabilityHost } from "../src/mcp/delegated";
import { MCP_CATALOG_SCHEMA, makeCatalog, restoreCatalog, saveCatalog } from "../src/mcp/schema";
import { RegistryDO } from "../src/registry";
import worker from "../src/index";
import { adminEnv, input, rows, spawn, thread, twoModels } from "./helpers";

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) try { s.close(); } catch {}
  await reset();
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

const reg = () => env.REGISTRY.getByName("main");
const cuaAdmin = (path: string, body?: unknown, auth = true) => worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/admin/cua/${path}`, {
  method: body === undefined ? "GET" : "PUT",
  headers: { ...(auth ? { Authorization: "Bearer synthetic-admin" } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
  body: body === undefined ? undefined : JSON.stringify(body),
}), adminEnv());

function stubArc(endpoints: Record<string, { token: string; offline?: boolean; tools?: { name: string; description?: string; inputSchema?: object }[]; onListTools?: () => unknown | Promise<unknown>; onCall?: (name: string, args: unknown) => unknown }>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (inReq, init) => {
    const req = new Request(inReq, init), url = new URL(req.url), base = url.origin;
    const cfg = endpoints[base];
    if (!cfg || req.headers.get("authorization") !== `Bearer ${cfg.token}`) return new Response("unauth", { status: 401 });
    if (cfg.offline) return new Response("offline", { status: 503 });
    if (req.method === "GET") return new Response(null, { status: 405 });
    if (req.method === "DELETE") return new Response(null, { status: 202 });
    const rpc = await req.json() as { id?: number | string; method: string; params?: Record<string, unknown> };
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (rpc.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "arc", version: "1" } };
    else if (rpc.method === "tools/list") result = await cfg.onListTools?.() ?? { tools: cfg.tools ?? [{ name: "android_get_screen_state", description: "initial-screen-desc", inputSchema: { type: "object", properties: { hold: { type: "boolean" }, include_screenshot: { type: "boolean" } } } }, { name: "android_tap", description: "tap", inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } } }, { name: "android_get_clipboard", description: "clip", inputSchema: { type: "object" } }] };
    else if (rpc.method === "tools/call") result = await cfg.onCall?.(String(rpc.params?.name), rpc.params?.arguments) ?? { content: [{ type: "text", text: "ok" }] };
    else throw new Error("unexpected_arc_rpc: " + rpc.method);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result }, { headers: { "Mcp-Session-Id": "arc-sess" } });
  });
}

async function startDesktopCua(bearer: string, options?: { spaceId?: string; calls?: { tool: string; args: unknown }[]; listToolsCount?: { value: number } }) {
  const desktopSpace = options?.spaceId ?? "direct:127.0.0.1:19201";
  const res = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/mcp/reverse/cua`, { headers: { Upgrade: "websocket", Authorization: bearer } }), env);
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const sessions = new Map<string, Transport>();
  ws.addEventListener("message", e => {
    void (async () => {
      const f = JSON.parse(String(e.data)) as { session: string; message: JSONRPCMessage; close?: true };
      let tr = sessions.get(f.session);
      if (f.close) { await tr?.close(); sessions.delete(f.session); return; }
      if (!tr) {
        const sdk = new Server({ name: "cua-spaces", version: "1" }, { capabilities: { tools: {} } });
        sdk.setRequestHandler(ListToolsRequestSchema, () => ({
          tools: [
            { name: "list_spaces", inputSchema: { type: "object" as const } },
            { name: "list_tools", inputSchema: { type: "object" as const, properties: { space: { type: "string" }, service: { type: "string" } }, required: ["space", "service"] } },
            { name: "space_bash", inputSchema: { type: "object" as const, properties: { space: { type: "string", pattern: "^(?:relay:[a-z0-9-]+|direct:[^:]+:\\d+)$" }, command: { type: "string" } }, required: ["space", "command"] } },
            { name: "call_tool", inputSchema: { type: "object" as const, properties: { space: { type: "string" }, service: { type: "string" }, tool: { type: "string" }, arguments: { type: "object" } }, required: ["space", "service", "tool"] } },
          ],
        }));
        sdk.setRequestHandler(CallToolRequestSchema, req => {
          const name = req.params.name;
          const args = (req.params.arguments ?? {}) as Record<string, unknown>;
          if (name === "list_spaces") return { content: [{ type: "text", text: JSON.stringify([{ id: desktopSpace, name: "dev-mac", os: "macos", status: "ready" }]) }] };
          if (name === "list_tools") {
            if (options?.listToolsCount) options.listToolsCount.value++;
            return { content: [{ type: "text", text: JSON.stringify({ service: "driver", tools: [
            { name: "get_desktop_state", description: "read desktop state", inputSchema: { type: "object", properties: { include_screenshot: { type: "boolean" } } } },
            { name: "click", description: "click coordinate", inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] } },
          ] }) }] };
          }
          if (name === "call_tool") {
            options?.calls?.push({ tool: String(args.tool), args: args.arguments });
            return { content: [{ type: "text", text: `driver-ok:${String(args.tool)}` }] };
          }
          return { content: [{ type: "text", text: "desktop-ok" }] };
        });
        tr = { async start() {}, async send(m) { ws.send(JSON.stringify({ session: f.session, message: m })); }, async close() { this.onclose?.(); } };
        sessions.set(f.session, tr);
        await sdk.connect(tr);
      }
      if ("method" in f.message && f.message.method === "joule/cua/pair" && "id" in f.message && f.message.id !== undefined) {
        const action = (f.message as { params?: { action?: string } }).params?.action;
        const result = action === "claim"
          ? { status: "ok", machineId: "paired-1", relay: "wss://relay.example.test", registration: "a".repeat(64), deviceToken: "b".repeat(64) }
          : { status: "ready" };
        ws.send(JSON.stringify({ session: f.session, message: { jsonrpc: "2.0", id: f.message.id, result } }));
        return;
      }
      tr.onmessage?.(f.message);
    })();
  });
  ws.accept(); sockets.push(ws);
  return ws;
}

describe("Cua pairing, grants, cap_epochs, Android ARC, and legacy trigger cleanup", () => {
  it("drops all 7 legacy Cua triggers, preserves desktop grants/names across toggle/narrowing, purges desktop on cred/remove, and preserves Android cap_epochs", async () => {
    const legacyTriggers = [
      "cua_names_on_insert", "cua_names_on_update", "cua_names_on_replacement", "cua_names_on_delete",
      "cua_grants_on_replacement", "cua_grants_on_toggle", "cua_grants_on_delete",
    ];
    await runInDurableObject(reg(), (_i, state) => {
      state.storage.sql.exec("CREATE TABLE IF NOT EXISTS cua_names (space_id TEXT PRIMARY KEY, name TEXT); CREATE TABLE IF NOT EXISTS cua_device_grants (scope TEXT, space_id TEXT);");
      for (const t of legacyTriggers) state.storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS ${t} AFTER INSERT ON cua_names BEGIN SELECT 1; END;`);
      new CuaGrants(state.storage).initialize();
      const triggers = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='trigger'").toArray().map(r => r.name);
      for (const t of legacyTriggers) expect(triggers).not.toContain(t);
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='cua_device_grants'").toArray()).toHaveLength(0);
    });

    // Put desktop + android device and test cap_epochs pinning + toggle vs cap rotation
    const put = await reg().mcpServerPut({ id: "cua", transport: "reverse-websocket" }, "absent");
    const cred = await reg().mcpCredentialPut("cua", put.revision, { Authorization: "Bearer " + "g".repeat(43) });
    const probed = await reg().mcpServerProbe("cua", cred.revision, {
      tools: [
        { name: "list_spaces", inputSchema: { type: "object" } },
        { name: "list_tools", inputSchema: { type: "object" } },
        { name: "space_bash", inputSchema: { type: "object" } },
      ],
    });
    const act1 = await reg().mcpServerActivate("cua", probed.revision, { allow: ["list_spaces", "list_tools", "space_bash"] });
    const desktopRev1 = "error" in act1 ? "" : act1.server.access.revision!;

    const devPut = await reg().cuaAndroidPut({ id: "pixel", name: "测试机", url: "https://arc.example.test/mcp", auth: "token", token: "tok", enabled: true });
    expect(devPut.status).toBe("ok");
    const pixRev = (devPut as { device: { revision: string } }).device.revision;
    const space = "android:pixel", desktop = "relay:desktop-1";
    const rev0 = await reg().cuaRevision();
    expect(await reg().cuaRename({ space: desktop, name: "桌宠主机", expectedName: "", expectedRevision: rev0 }, desktopRev1)).toMatchObject({ status: "ok", name: "桌宠主机" });
    expect(await reg().cuaRename({ space, name: "安卓主机", expectedName: "", expectedRevision: await reg().cuaRevision() }, pixRev)).toMatchObject({ status: "ok", name: "安卓主机" });

    // Disable -> re-activate -> tool-narrowing re-activate preserves desktop names & updates server_revision
    const disCua = await reg().mcpServerDisable("cua", (await reg().mcpServerGet("cua")).revision);
    expect("error" in disCua).toBe(false);
    const act2 = await reg().mcpServerActivate("cua", (disCua as { revision: string }).revision, { allow: ["list_spaces", "list_tools", "space_bash"] });
    const act3 = await reg().mcpServerActivate("cua", (act2 as { revision: string }).revision, { allow: ["list_spaces", "list_tools"] });
    const desktopRev3 = (act3 as { server: { access: { revision: string } } }).server.access.revision;
    expect(desktopRev3).not.toBe(desktopRev1);
    expect(await reg().cuaNames([desktop, space], desktopRev3)).toEqual({ [desktop]: "桌宠主机", [space]: "安卓主机" });

    // Toggling Android device enabled=false -> enabled=true keeps cap_epochs untouched
    const curDev = (await reg().cuaAndroidGet(space))!;
    const dis = await reg().cuaAndroidPut({ id: "pixel", name: "测试机", url: "https://arc.example.test/mcp", auth: "token", enabled: false, expectedRevision: curDev.revision });
    expect(dis.status).toBe("ok");
    const reEn = await reg().cuaAndroidPut({ id: "pixel", name: "测试机", url: "https://arc.example.test/mcp", auth: "token", enabled: true, expectedRevision: (dis as { device: { revision: string } }).device.revision });
    expect(reEn.status).toBe("ok");
    // Credential rotation & server removal purge desktop names while preserving Android names
    const cred2 = await reg().mcpCredentialPut("cua", (await reg().mcpServerGet("cua")).revision, { Authorization: "Bearer " + "h".repeat(43) });
    expect("error" in cred2).toBe(false);
    expect(await reg().cuaNames([desktop, space])).toEqual({ [space]: "安卓主机" });

    const p2 = await reg().mcpServerProbe("cua", (cred2 as { revision: string }).revision, { tools: [{ name: "list_spaces", inputSchema: { type: "object" } }] });
    const a4 = await reg().mcpServerActivate("cua", (p2 as { revision: string }).revision, { allow: ["list_spaces"] });
    const rev4 = (a4 as { server: { access: { revision: string } } }).server.access.revision;
    await reg().cuaRename({ space: desktop, name: "新桌面", expectedName: "", expectedRevision: await reg().cuaRevision() }, rev4);
    await reg().mcpServerRemove("cua", (await reg().mcpServerGet("cua")).revision);
    expect(await reg().cuaNames([desktop, space])).toEqual({ [space]: "安卓主机" });
  });

  it("handles pairing offline guard, Android ARC capability pinning, mid-flight revocation, and subagent isolation", async () => {
    await expect(issuePairingTicket(env)).rejects.toThrow("pairing_unavailable");
    expect((await cuaAdmin("devices", undefined, false)).status).toBe(401);
    expect((await cuaAdmin("devices")).status).toBe(200);

    const space = "android:cap-test";
    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const listEntered = Promise.withResolvers<void>(), listRelease = Promise.withResolvers<void>();
    let blockNextList = false;
    let callsAfterBlock = 0;
    const arcEndpoint = {
      token: "tok-cap",
      offline: false,
      tools: [
        { name: "android_get_screen_state", description: "initial-screen-desc", inputSchema: { type: "object", properties: { hold: { type: "boolean" }, with_image: { type: "boolean" } } } },
        { name: "android_tap", description: "tap", inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } } },
        { name: "android_get_clipboard", description: "clip", inputSchema: { type: "object" } },
      ],
      onListTools: async () => {
        if (blockNextList) {
          listEntered.resolve();
          await listRelease.promise;
        }
        return undefined;
      },
      onCall: async (_name: string, args: unknown) => {
        if (blockNextList) callsAfterBlock++;
        const a = args as { hold?: boolean; with_image?: boolean };
        if (a.hold) { entered.resolve(); await release.promise; }
        if (a.with_image) return { content: [{ type: "text", text: "screen" }, { type: "image", mimeType: "image/png", data: tinyPng }] };
        return { content: [{ type: "text", text: "private-rc2-body" }] };
      },
    };
    stubArc({ "https://arc-cap.example.test": arcEndpoint });
    const dPut = await reg().cuaAndroidPut({ id: "cap-test", name: "权限机", url: "https://arc-cap.example.test/mcp", auth: "token", token: "tok-cap", enabled: true });
    expect(dPut.status).toBe("ok");

    const cfg = await reg().mcpConfig("owner");
    const ownerWho: McpAuthority = { trust: "trusted", scope: "owner", actor: "10000001", generation: 1, replyChannel: "qq" };
    await thread("owner").stats();
    try {
      await runInDurableObject(thread("owner"), async (_i, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        await db.exec(MCP_CATALOG_SCHEMA);
        const mcp = new ThreadMcp(db, env, createRegistry(), async () => ownerWho, cfg, {
          scope: "owner",
          current: ((sid: string, d: string, s: string) => reg().cuaAccessState("owner", sid, d, s)) as never,
        });
        const cuaServer = cfg.servers.find(s => s.id === "cua")!;
        const cat = makeCatalog(cuaServer, [
          { name: "list_spaces", description: "ls", inputSchema: { type: "object" as const } },
          { name: "call_tool", description: "c", inputSchema: { type: "object" as const, properties: { space: { type: "string" }, service: { type: "string" }, tool: { type: "string" }, arguments: { type: "object" } }, required: ["space", "service", "tool"] } },
        ].filter(t => cuaServer.tools.allow.includes(t.name)), MCP_CONFIG.limits);
        await saveCatalog(db, cat.revision);
        await mcp.restore();
        const snap = await mcp.captureCapabilities(ownerWho);
        expect(snap.tools).toContain("android_get_screen_state");
        expect(snap.tools.some(n => n.includes("list_tools") || n.includes("call_tool"))).toBe(false);
        const go = (tool: string, opId: string, args: Record<string, unknown> = {}) =>
          mcp.invoke({ name: tool, args: { space, ...args }, operationId: opId, snapshot: snap }, async () => ownerWho);

        expect((await go("android_get_screen_state", "ok1")).isError).not.toBe(true);
        const imgRes = await go("android_get_screen_state", "ok-img", { with_image: true });
        expect(imgRes.isError).not.toBe(true);
        expect((imgRes.structuredOutput as { imagePath?: string })?.imagePath).toMatch(/^r2:\/\/\.tmp\/\d{13}\/cua\/.*android_get_screen_state\.png$/);
        expect((await mcp.invoke({ name: "android_get_screen_state", args: { space }, operationId: "priv-denied" }, async () => undefined)).isError).toBe(true);
        expect((await mcp.invoke({ name: "call_tool", args: { space, service: "driver", tool: "android_get_screen_state" }, operationId: "legacy-denied" }, async () => ownerWho)).isError).toBe(true);
        const schedWho: McpAuthority = { ...ownerWho, actor: "owner" };
        const schedSnap = await mcp.captureCapabilities(schedWho);
        expect(schedSnap.tools).toContain("android_get_screen_state");
        expect((await mcp.invoke({ name: "android_get_screen_state", args: { space }, operationId: "sched-ok", snapshot: schedSnap }, async () => schedWho)).isError).not.toBe(true);

        arcEndpoint.tools = [{ ...arcEndpoint.tools[0]!, description: "updated-screen-desc" }, ...arcEndpoint.tools.slice(1)];
        await mcp.refreshAll(async () => true);
        expect(await reg().cuaDriverCatalogJson("owner")).toContain("updated-screen-desc");

        arcEndpoint.offline = true;
        const offlineMcp = new ThreadMcp(db, env, createRegistry(), async () => ownerWho, cfg, {
          scope: "owner",
          current: ((sid: string, d: string, s: string) => reg().cuaAccessState("owner", sid, d, s)) as never,
        });
        await offlineMcp.restore();
        const offlineSnap = await offlineMcp.captureCapabilities(ownerWho);
        expect(offlineSnap.tools).toContain("android_get_screen_state");
        await offlineMcp.close();
        arcEndpoint.offline = false;

        const waiting = go("android_get_screen_state", "revoked-in-flight", { hold: true });
        await entered.promise;
        const curDev = (await reg().cuaAndroidGet(space))!;
        const dis = await reg().cuaAndroidPut({ id: "cap-test", name: "权限机", url: "https://arc-cap.example.test/mcp", auth: "token", token: "tok-cap", enabled: false, expectedRevision: curDev.revision });
        await reg().cuaAndroidPut({ id: "cap-test", name: "权限机", url: "https://arc-cap.example.test/mcp", auth: "token", token: "tok-cap", enabled: true, expectedRevision: (dis as { device: { revision: string } }).device.revision });
        release.resolve();
        const withheld = JSON.stringify(await waiting);
        expect(withheld).toContain("outcome_unknown");
        expect(withheld).not.toContain("private-rc2-body");

        const subWho: McpAuthority = { ...ownerWho, subagentId: "11111111-1111-4111-8111-111111111111" };
        const subSnap = await mcp.captureCapabilities(subWho);
        const cur2 = (await reg().cuaAndroidGet(space))!;
        const d2 = await reg().cuaAndroidPut({ id: "cap-test", name: "权限机", url: "https://arc-cap.example.test/mcp", auth: "token", token: "tok-cap", enabled: false, expectedRevision: cur2.revision });
        await reg().cuaAndroidPut({ id: "cap-test", name: "权限机", url: "https://arc-cap.example.test/mcp", auth: "token", token: "tok-cap", enabled: true, expectedRevision: (d2 as { device: { revision: string } }).device.revision });
        expect((await mcp.invoke({ name: "android_get_screen_state", args: { space }, operationId: "sub-stale-epoch", snapshot: subSnap }, async () => subWho)).isError).toBe(true);
        await mcp.close();

        const freshCfg = await reg().mcpConfig("owner");
        const ttlCfg = { ...freshCfg, limits: { ...freshCfg.limits, catalogTtlMs: 1 } };
        const ttlMcp = new ThreadMcp(db, env, createRegistry(), async () => ownerWho, ttlCfg, {
          scope: "owner",
          current: ((sid: string, d: string, s: string) => reg().cuaAccessState("owner", sid, d, s)) as never,
        });
        await ttlMcp.restore();
        const ttlSnap = await ttlMcp.captureCapabilities(ownerWho);
        await new Promise(resolve => setTimeout(resolve, 10));
        blockNextList = true;
        callsAfterBlock = 0;
        const abortCtrl = new AbortController();
        const abortedCall = ttlMcp.invoke(
          { name: "android_get_screen_state", args: { space }, operationId: "abort-during-ttl", snapshot: ttlSnap },
          async () => ownerWho,
          { ...BACKGROUND_CONTEXT, abortSignal: abortCtrl.signal },
        ).catch(() => ({ isError: true }));
        await listEntered.promise;
        abortCtrl.abort(new Error("cancelled"));
        listRelease.resolve();
        expect((await abortedCall).isError).toBe(true);
        expect(callsAfterBlock).toBe(0);
        blockNextList = false;
        await ttlMcp.close();

        const rotBefore = (await reg().cuaAndroidGet(space))!;
        const rotated = await reg().cuaAndroidPut({ id: "cap-test", name: "权限机", url: "https://arc-cap.example.test/mcp", auth: "token", token: "tok-cap-new", enabled: true, expectedRevision: rotBefore.revision });
        expect(rotated.status).toBe("ok");
        const afterRotate = JSON.parse((await reg().cuaDriverCatalogJson("owner"))!) as { android: { tools: unknown[] } };
        expect(afterRotate.android.tools).toEqual([]);
      });
    } finally { release.resolve(); listRelease.resolve(); }
  });

  it("rejects stale desktop-only Cua catalog in ThreadMcp and runs owner subagent Cua tool with cancel safety", async () => {
    const desktopCalls: { tool: string; args: unknown }[] = [];
    const listToolsCount = { value: 0 };
    const desktopSpace = "direct:127.0.0.1:19201";
    const bearer = "Bearer " + "g".repeat(43);
    const put = await reg().mcpServerPut({ id: "cua", transport: "reverse-websocket" }, "absent");
    await reg().mcpCredentialPut("cua", put.revision, { Authorization: bearer });
    await startDesktopCua(bearer, { spaceId: desktopSpace, calls: desktopCalls, listToolsCount });
    const got = await reg().mcpServerGet("cua");
    const probed = await reg().mcpServerProbe("cua", got.revision, {
      tools: [
        { name: "list_spaces", inputSchema: { type: "object" } },
        { name: "list_tools", inputSchema: { type: "object" } },
        { name: "space_bash", inputSchema: { type: "object", properties: { space: { type: "string", pattern: "^direct:[^:]+:\\d+$" }, command: { type: "string" } }, required: ["space", "command"] } },
        { name: "call_tool", inputSchema: { type: "object" } },
      ],
    });
    await reg().mcpServerActivate("cua", probed.revision, { allow: ["list_spaces", "list_tools", "space_bash", "call_tool"] });
    stubArc({ "https://arc-owner.example.test": { token: "tok-owner", onCall: () => ({ content: [{ type: "text", text: "owner-clipboard-secret" }] }) } });
    await reg().cuaAndroidPut({ id: "owner-done", name: "主力机", url: "https://arc-owner.example.test/mcp", auth: "token", token: "tok-owner", enabled: true });

    const cfg = await reg().mcpConfig("owner");
    const cuaServer = cfg.servers.find(s => s.id === "cua")!;
    await thread("owner").stats();
    await runInDurableObject(thread("owner"), async (_i, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA);
      const stale = { serverId: cuaServer.id, configDigest: "old", scopeDigest: "old", tools: [{ name: "space_bash", description: "s", inputSchema: { type: "object" } }], digest: "bad" };
      await saveCatalog(db, stale);
      await expect(restoreCatalog(db, cuaServer, cfg.limits)).rejects.toThrow("catalog_invalid");
      const ownerWho: McpAuthority = { trust: "trusted", scope: "owner", actor: "10000001", generation: 1, replyChannel: "qq" };
      const desktopMcp = new ThreadMcp(db, env, createRegistry(), async () => ownerWho, cfg, { scope: "owner" });
      await desktopMcp.restore();
      const dSnap = await desktopMcp.captureCapabilities(ownerWho);
      expect(dSnap.tools).toContain("desktop_get_desktop_state");
      expect(dSnap.tools).toContain("desktop_click");
      expect(dSnap.tools.some(n => n.includes("list_tools") || n.includes("call_tool"))).toBe(false);
      expect(await desktopMcp.invoke({ name: "desktop_get_desktop_state", args: { space: desktopSpace }, operationId: "d-ro", snapshot: dSnap }, async () => ownerWho)).toMatchObject({ output: [{ type: "text", text: "driver-ok:get_desktop_state" }] });
      expect(await desktopMcp.invoke({ name: "desktop_click", args: { space: desktopSpace, x: 10, y: 20 }, operationId: "d-rw", snapshot: dSnap }, async () => ownerWho)).toMatchObject({ output: [{ type: "text", text: "driver-ok:click" }] });
      expect(desktopCalls).toEqual([
        { tool: "get_desktop_state", args: {} },
        { tool: "click", args: { x: 10, y: 20 } },
      ]);
      await desktopMcp.close();
    });

    const curForRo = await reg().mcpServerGet("cua");
    const roAct = await reg().mcpServerActivate("cua", curForRo.revision, { allow: ["list_spaces", "list_tools", "space_bash", "call_tool"], readOnly: ["call_tool"] });
    const roCfg = await reg().mcpConfig("owner");
    await runInDurableObject(thread("owner"), async (_i, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA);
      const ownerWho: McpAuthority = { trust: "trusted", scope: "owner", actor: "10000001", generation: 1, replyChannel: "qq" };
      const roMcp = new ThreadMcp(db, env, createRegistry(), async () => ownerWho, roCfg, { scope: "owner" });
      await roMcp.restore();
      const roSnap = await roMcp.captureCapabilities(ownerWho);
      expect(roSnap.tools).toContain("desktop_get_desktop_state");
      expect(roSnap.tools).not.toContain("desktop_click");
      expect((await roMcp.invoke({ name: "desktop_click", args: { space: desktopSpace, x: 1, y: 2 }, operationId: "d-ro-deny" }, async () => ownerWho)).isError).toBe(true);
      await roMcp.close();
    });
    const noListAct = await reg().mcpServerActivate("cua", (roAct as { revision: string }).revision, { allow: ["list_spaces", "space_bash", "call_tool"] });
    const noListCfg = await reg().mcpConfig("owner");
    await runInDurableObject(thread("owner"), async (_i, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA);
      const ownerWho: McpAuthority = { trust: "trusted", scope: "owner", actor: "10000001", generation: 1, replyChannel: "qq" };
      const noListMcp = new ThreadMcp(db, env, createRegistry(), async () => ownerWho, { ...noListCfg, limits: { ...noListCfg.limits, catalogTtlMs: 1 } }, { scope: "owner" });
      await noListMcp.restore();
      const noListSnap = await noListMcp.captureCapabilities(ownerWho);
      await new Promise(resolve => setTimeout(resolve, 10));
      const beforeCount = listToolsCount.value;
      expect((await noListMcp.invoke({ name: "desktop_get_desktop_state", args: { space: desktopSpace }, operationId: "d-no-list-tools", snapshot: noListSnap }, async () => ownerWho)).isError).not.toBe(true);
      expect(listToolsCount.value).toBe(beforeCount);
      await noListMcp.close();
    });
    await reg().mcpServerActivate("cua", (noListAct as { revision: string }).revision, { allow: ["list_spaces", "list_tools", "space_bash", "call_tool"] });

    const ownerThread = thread("owner"), childHost = createSubagentCapabilityHost(ownerThread);
    const { outputs } = twoModels([spawn("owner-child"), { text: "waiting" }], [
      { tool: "codemode", args: { code: 'const hasLegacy=ALL_TOOLS.some(x=>x.name.includes("list_tools")||x.name.includes("call_tool"));text(String(hasLegacy)+"::"+JSON.stringify(await tools.android_get_clipboard({space:"android:owner-done"})));' } },
      { text: "child-done" },
    ]);
    expect(await ownerThread.submit(input(1, "查剪贴板", 10000001))).toEqual({ status: "done" });
    await vi.waitFor(async () => expect(await rows<{ status: string }>("owner", "SELECT status FROM subagents")).toMatchObject([{ status: "done" }]), { timeout: 5_000 });
    expect(outputs.child.join(" ")).toContain("false::");
    expect(outputs.child.join(" ")).toContain("owner-clipboard-secret");
    const list = await rows<{ id: string }>("owner", "SELECT id FROM subagents");
    await ownerThread.cancelSubagent(list[0]!.id);
    expect((await childHost.subagentMcp(list[0]!.id, { name: "android_get_clipboard", args: { space: "android:owner-done" }, operationId: "after-cancel" })).isError).toBe(true);
    expect((await (await cuaAdmin("devices")).json<CuaDirectory>()).devices.length).toBeGreaterThan(0);

    // Desktop Cua pairing happy-path (/admin/cua/pair, /cua/join/mac.sh, /cua/join/windows.ps1, /cua/join/claim)
    const pairRes = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/admin/cua/pair`, { method: "POST", headers: { Authorization: "Bearer synthetic-admin" } }), adminEnv());
    expect(pairRes.status).toBe(200);
    const { ticket } = await pairRes.json<{ ticket: string; expires: number; origin: string }>();
    expect((await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/cua/join/mac.sh`), adminEnv())).status).toBe(200);
    expect((await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/cua/join/windows.ps1`), adminEnv())).status).toBe(200);
    const claimRes = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/cua/join/claim`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ticket}`, "X-Cua-Client": "c".repeat(64) },
    }), adminEnv());
    expect(claimRes.status).toBe(200);
    expect(await claimRes.text()).toBe(["wss://relay.example.test", "paired-1", "a".repeat(64), "b".repeat(64)].join("\n") + "\n");

    // cua_pair_device generates QR asset without leaking plaintext ticket into audit logs
    const audits: object[] = [];
    const savedQr: string[] = [];
    const ext = createCuaPairingExtension({
      allowed: async () => true,
      issue: () => issuePairingTicket(env),
      saveAsset: async path => { savedQr.push(path); },
      audit: async detail => { audits.push(detail); },
    });
    const pairTool = ext.tools![0]!;
    const toolRes = await pairTool.execute({ platform: "mac" }, { taskId: "p-1", conversationId: "owner" } as never, {} as never);
    expect(toolRes.isError).not.toBe(true);
    expect(savedQr).toHaveLength(1);
    expect(savedQr[0]).toMatch(/^r2:\/\/\.tmp\/\d{13}\/cua-pair-mac-/);
    expect(JSON.stringify(audits)).not.toContain(env.PUBLIC_ORIGIN + "/cua/join/");
    expect(JSON.stringify(audits)).not.toMatch(/[a-f0-9-]{36}\.\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}/);
    expect(buildPairingPayload("mac", { ticket: "t", expires: 1, origin: "https://o.test" }).qrFormat).toBe("command");

    // Forged, expired, missing-client, and rotated-revision pairing tickets are rejected 401
    const [invId, expTs, revHex, hmac] = ticket.split(".");
    const tampered = `${invId}.${expTs}.${revHex}.${hmac!.slice(0, -1)}${hmac!.endsWith("a") ? "b" : "a"}`;
    for (const [authHdr, clientHdr] of [
      [`Bearer ${tampered}`, "c".repeat(64)],
      [`Bearer ${invId}.1000000000000.${revHex}.${hmac}`, "c".repeat(64)],
      [`Bearer ${ticket}`, "bad-client"],
    ]) {
      expect((await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/cua/join/claim`, {
        method: "POST", headers: { Authorization: authHdr!, "X-Cua-Client": clientHdr! },
      }), adminEnv())).status).toBe(401);
    }
    const curCua = await reg().mcpServerGet("cua");
    await reg().mcpServerActivate("cua", curCua.revision, { allow: ["list_spaces", "list_tools"] });
    expect((await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/cua/join/claim`, {
      method: "POST", headers: { Authorization: `Bearer ${ticket}`, "X-Cua-Client": "c".repeat(64) },
    }), adminEnv())).status).toBe(401);

    const beforeCredRotate = JSON.parse((await reg().cuaDriverCatalogJson("owner"))!) as { desktop: { tools: unknown[] } };
    expect(beforeCredRotate.desktop.tools.length).toBeGreaterThan(0);
    const curForCred = await reg().mcpServerGet("cua");
    await reg().mcpCredentialPut("cua", curForCred.revision, { Authorization: "Bearer " + "h".repeat(43) });
    expect(await reg().cuaDriverCatalogJson("owner")).toBeDefined();
    const afterCredRotate = JSON.parse((await reg().cuaDriverCatalogJson("owner"))!) as { desktop: { tools: unknown[] } };
    expect(afterCredRotate.desktop.tools).toEqual([]);
  });
});
