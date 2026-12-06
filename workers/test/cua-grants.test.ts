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

function stubArc(endpoints: Record<string, { token: string; tools?: { name: string; description?: string; inputSchema?: object }[]; onCall?: (name: string, args: unknown) => unknown }>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (inReq, init) => {
    const req = new Request(inReq, init), url = new URL(req.url), base = url.origin;
    const cfg = endpoints[base];
    if (!cfg || req.headers.get("authorization") !== `Bearer ${cfg.token}`) return new Response("unauth", { status: 401 });
    if (req.method === "GET") return new Response(null, { status: 405 });
    if (req.method === "DELETE") return new Response(null, { status: 202 });
    const rpc = await req.json() as { id?: number | string; method: string; params?: Record<string, unknown> };
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (rpc.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "arc", version: "1" } };
    else if (rpc.method === "tools/list") result = { tools: cfg.tools ?? [{ name: "android_get_screen_state", inputSchema: { type: "object" } }, { name: "android_tap", inputSchema: { type: "object" } }, { name: "android_get_clipboard", inputSchema: { type: "object" } }] };
    else if (rpc.method === "tools/call") result = await cfg.onCall?.(String(rpc.params?.name), rpc.params?.arguments) ?? { content: [{ type: "text", text: "ok" }] };
    else throw new Error("unexpected_arc_rpc: " + rpc.method);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result }, { headers: { "Mcp-Session-Id": "arc-sess" } });
  });
}

async function startDesktopCua(bearer: string) {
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
        sdk.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: "text", text: "desktop-ok" }] }));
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
      state.storage.sql.exec("CREATE TABLE IF NOT EXISTS cua_names (space_id TEXT PRIMARY KEY, name TEXT);");
      for (const t of legacyTriggers) state.storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS ${t} AFTER INSERT ON cua_names BEGIN SELECT 1; END;`);
      new CuaGrants(state.storage).initialize();
      const triggers = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='trigger'").toArray().map(r => r.name);
      for (const t of legacyTriggers) expect(triggers).not.toContain(t);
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
    const scope = "private:10000003", space = "android:pixel", desktop = "relay:desktop-1";
    const g0 = await reg().cuaGrantsList(scope);
    const g1 = await reg().cuaGrantsPut({ scope, spaces: [space, desktop], expectedRevision: g0.revision }, desktopRev1, { [space]: pixRev });
    expect(g1.status).toBe("ok");
    expect(await reg().cuaRename({ space: desktop, name: "桌宠主机", expectedName: "", expectedRevision: (g1 as { revision: string }).revision }, desktopRev1)).toMatchObject({ status: "ok", name: "桌宠主机" });
    expect(await reg().cuaRename({ space, name: "安卓主机", expectedName: "", expectedRevision: (g1 as { revision: string }).revision }, pixRev)).toMatchObject({ status: "ok", name: "安卓主机" });

    const c1 = await reg().cuaCapsPut({ scope, space, caps: ["screen", "interaction"], expectedRevision: (g1 as { revision: string }).revision }, pixRev);
    expect(c1.status).toBe("ok");
    const rev1 = (c1 as { revision: string }).revision;
    const epochs1 = await reg().cuaCapEpochs(scope, space);
    expect(Object.keys(epochs1[space] ?? {}).sort()).toEqual(["interaction", "screen"]);

    // Disable -> re-activate -> tool-narrowing re-activate preserves desktop grants/names, updates server_revision & bumps cua_grants_revision
    const disCua = await reg().mcpServerDisable("cua", (await reg().mcpServerGet("cua")).revision);
    expect("error" in disCua).toBe(false);
    const act2 = await reg().mcpServerActivate("cua", (disCua as { revision: string }).revision, { allow: ["list_spaces", "list_tools", "space_bash"] });
    const act3 = await reg().mcpServerActivate("cua", (act2 as { revision: string }).revision, { allow: ["list_spaces", "list_tools"] });
    const desktopRev3 = (act3 as { server: { access: { revision: string } } }).server.access.revision;
    expect(desktopRev3).not.toBe(desktopRev1);
    const afterToggle = await reg().cuaGrantsList(scope);
    expect(afterToggle.revision).not.toBe(rev1);
    expect(afterToggle.grants[0]?.spaces).toEqual([space, desktop]);
    expect(await reg().cuaNames([desktop, space], desktopRev3)).toEqual({ [desktop]: "桌宠主机", [space]: "安卓主机" });

    // Revoking 'screen' and re-granting rotates ONLY 'screen' epoch UUID while keeping 'interaction' epoch unchanged
    const c2 = await reg().cuaCapsPut({ scope, space, caps: ["interaction"], expectedRevision: afterToggle.revision }, pixRev);
    expect(c2.status).toBe("ok");
    const rev2 = (c2 as { revision: string }).revision;
    const c3 = await reg().cuaCapsPut({ scope, space, caps: ["screen", "interaction"], expectedRevision: rev2 }, pixRev);
    expect(c3.status).toBe("ok");
    const epochs3 = await reg().cuaCapEpochs(scope, space);
    expect(epochs3[space]!.interaction).toBe(epochs1[space]!.interaction);
    expect(epochs3[space]!.screen).not.toBe(epochs1[space]!.screen);

    // Toggling Android device enabled=false -> enabled=true keeps cap_epochs untouched
    const curDev = (await reg().cuaAndroidGet(space))!;
    const dis = await reg().cuaAndroidPut({ id: "pixel", name: "测试机", url: "https://arc.example.test/mcp", auth: "token", enabled: false, expectedRevision: curDev.revision });
    expect(dis.status).toBe("ok");
    const reEn = await reg().cuaAndroidPut({ id: "pixel", name: "测试机", url: "https://arc.example.test/mcp", auth: "token", enabled: true, expectedRevision: (dis as { device: { revision: string } }).device.revision });
    expect(reEn.status).toBe("ok");
    expect(await reg().cuaCapEpochs(scope, space)).toEqual(epochs3);

    // CuaGrants.replace() rejects partial/invalid input atomically without committing earlier rows
    const badReplace = await reg().cuaGrantsPut({ scope, spaces: [space, "relay:unverified"], expectedRevision: (await reg().cuaGrantsList(scope)).revision }, undefined, { [space]: pixRev });
    expect(badReplace.status).toBe("invalid");
    expect((await reg().cuaGrantsList(scope)).grants[0]?.spaces).toEqual([space, desktop]);

    // Credential rotation & server removal purge desktop grants/names while preserving Android grants, cap_epochs, and names
    const cred2 = await reg().mcpCredentialPut("cua", (await reg().mcpServerGet("cua")).revision, { Authorization: "Bearer " + "h".repeat(43) });
    expect("error" in cred2).toBe(false);
    expect((await reg().cuaGrantsList(scope)).grants[0]?.spaces).toEqual([space]);
    expect(await reg().cuaNames([desktop, space])).toEqual({ [space]: "安卓主机" });
    expect(await reg().cuaCapEpochs(scope, space)).toEqual(epochs3);

    const p2 = await reg().mcpServerProbe("cua", (cred2 as { revision: string }).revision, { tools: [{ name: "list_spaces", inputSchema: { type: "object" } }] });
    const a4 = await reg().mcpServerActivate("cua", (p2 as { revision: string }).revision, { allow: ["list_spaces"] });
    const rev4 = (a4 as { server: { access: { revision: string } } }).server.access.revision;
    const gRe = await reg().cuaGrantsPut({ scope, spaces: [space, desktop], expectedRevision: (await reg().cuaGrantsList(scope)).revision }, rev4, { [space]: pixRev });
    expect(gRe.status).toBe("ok");
    await reg().cuaRename({ space: desktop, name: "新桌面", expectedName: "", expectedRevision: (gRe as { revision: string }).revision }, rev4);
    await reg().mcpServerRemove("cua", (await reg().mcpServerGet("cua")).revision);
    expect((await reg().cuaGrantsList(scope)).grants[0]?.spaces).toEqual([space]);
    expect(await reg().cuaNames([desktop, space])).toEqual({ [space]: "安卓主机" });
    expect(await reg().cuaCapEpochs(scope, space)).toEqual(epochs3);
  });

  it("handles pairing offline guard, Android ARC capability pinning, mid-flight revocation, and subagent isolation", async () => {
    await expect(issuePairingTicket(env)).rejects.toThrow("pairing_unavailable");
    expect((await cuaAdmin("devices", undefined, false)).status).toBe(401);
    expect((await cuaAdmin("devices")).status).toBe(200);

    const chat = "private:2000000001", space = "android:cap-test";
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    stubArc({
      "https://arc-cap.example.test": {
        token: "tok-cap",
        onCall: async (_name, args) => {
          if ((args as { hold?: boolean }).hold) { entered.resolve(); await release.promise; }
          return { content: [{ type: "text", text: "private-rc2-body" }] };
        },
      },
    });
    const dPut = await reg().cuaAndroidPut({ id: "cap-test", name: "权限机", url: "https://arc-cap.example.test/mcp", auth: "token", token: "tok-cap", enabled: true });
    expect(dPut.status).toBe("ok");
    const capDevRev = (dPut as { device: { revision: string } }).device.revision;
    let list = await reg().cuaGrantsList(chat);
    const gRes = await reg().cuaGrantsPut({ scope: chat, spaces: [space], expectedRevision: list.revision }, undefined, { [space]: capDevRev });
    expect(gRes.status).toBe("ok");
    const cRes = await reg().cuaCapsPut({ scope: chat, space, caps: ["screen", "interaction"], expectedRevision: (gRes as { revision: string }).revision }, capDevRev);
    expect(cRes.status).toBe("ok");

    const cfg = await reg().mcpConfig(chat);
    const who: McpAuthority = { scope: chat, kind: "message", actor: "2000000001", owner: false, generation: 1, replyChannel: "qq" };
    await thread(chat).stats();
    try {
      await runInDurableObject(thread(chat), async (_i, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        await db.exec(MCP_CATALOG_SCHEMA);
        const mcp = new ThreadMcp(db, env, createRegistry(), async () => who, cfg, {
          scope: chat,
          current: ((sid: string, d: string, s: string, g: string) => reg().cuaAccessState(chat, sid, d, s, g)) as never,
        });
        const cuaServer = cfg.servers.find(s => s.id === "cua")!;
        const cat = makeCatalog(cuaServer, [{ name: "call_tool", description: "c", inputSchema: { type: "object", properties: { space: { type: "string" }, service: { type: "string" }, tool: { type: "string" }, arguments: { type: "object" } }, required: ["space", "service", "tool"] } }], MCP_CONFIG.limits);
        await saveCatalog(db, cat.revision);
        await mcp.restore();
        const callName = toolNames(cat.revision, cat.revision.tools[0]!).nativeName;
        const snap = await mcp.captureCapabilities(who);
        const go = (tool: string, opId: string, args: Record<string, unknown> = {}) =>
          mcp.invoke({ name: callName, args: { space, service: "driver", tool, arguments: args }, operationId: opId, snapshot: snap }, async () => who);

        expect((await go("android_get_screen_state", "ok1")).isError).not.toBe(true);
        expect((await go("android_get_clipboard", "denied-cap")).isError).toBe(true);

        // Mid-flight cap revoke redacts result with outcome_unknown
        const waiting = go("android_get_screen_state", "revoked-in-flight", { hold: true });
        await entered.promise;
        const curRev = (await reg().cuaGrantsList(chat)).revision;
        const removed = await reg().cuaCapsPut({ scope: chat, space, caps: ["interaction"], expectedRevision: curRev }, capDevRev);
        await reg().cuaCapsPut({ scope: chat, space, caps: ["screen", "interaction"], expectedRevision: (removed as { revision: string }).revision }, capDevRev);
        release.resolve();
        const withheld = JSON.stringify(await waiting);
        expect(withheld).toContain("outcome_unknown");
        expect(withheld).not.toContain("private-rc2-body");

        // Subagent frozen Cua snapshot denies access once cap epoch or grant rotates
        const subSnap = await mcp.captureCapabilities({ ...who, kind: "subagent", subagentId: "11111111-1111-4111-8111-111111111111" });
        const afterCapRotate = await reg().cuaCapsPut({ scope: chat, space, caps: ["interaction"], expectedRevision: (await reg().cuaGrantsList(chat)).revision }, capDevRev);
        await reg().cuaCapsPut({ scope: chat, space, caps: ["screen", "interaction"], expectedRevision: (afterCapRotate as { revision: string }).revision }, capDevRev);
        expect((await mcp.invoke({ name: callName, args: { space, service: "driver", tool: "android_get_screen_state", arguments: {} }, operationId: "sub-stale-epoch", snapshot: subSnap }, async () => ({ ...who, kind: "subagent", subagentId: "11111111-1111-4111-8111-111111111111" }))).isError).toBe(true);
        await mcp.close();
      });
    } finally { release.resolve(); }
  });

  it("rejects stale desktop-only Cua catalog in ThreadMcp and runs owner subagent Cua tool with cancel safety", async () => {
    const bearer = "Bearer " + "g".repeat(43);
    const put = await reg().mcpServerPut({ id: "cua", transport: "reverse-websocket" }, "absent");
    await reg().mcpCredentialPut("cua", put.revision, { Authorization: bearer });
    await startDesktopCua(bearer);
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
    });

    const ownerThread = thread("owner"), childHost = createSubagentCapabilityHost(ownerThread);
    const { outputs } = twoModels([spawn("owner-child"), { text: "waiting" }], [
      { tool: "codemode", args: { code: 'const n=ALL_TOOLS.find(x=>x.name.startsWith("mcp_cua_call_tool_")).name;text(n+"::"+JSON.stringify(await tools[n]({space:"android:owner-done",service:"driver",tool:"android_get_clipboard",arguments:{}})));' } },
      { text: "child-done" },
    ]);
    expect(await ownerThread.submit(input(1, "查剪贴板", 10000001))).toEqual({ status: "done" });
    await vi.waitFor(async () => expect(await rows<{ status: string }>("owner", "SELECT status FROM subagents")).toMatchObject([{ status: "done" }]), { timeout: 5_000 });
    expect(outputs.child.join(" ")).toContain("owner-clipboard-secret");
    const list = await rows<{ id: string }>("owner", "SELECT id FROM subagents");
    const callName = /(mcp_cua_call_tool_[0-9a-f]+)/.exec(outputs.child.join(" "))![1]!;
    await ownerThread.cancelSubagent(list[0]!.id);
    expect((await childHost.subagentMcp(list[0]!.id, { name: callName, args: {}, operationId: "after-cancel" })).isError).toBe(true);
    expect((await (await cuaAdmin("devices")).json<CuaDirectory>()).grants).toBeDefined();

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
    const ext = createCuaPairingExtension({
      allowed: async () => true,
      issue: () => issuePairingTicket(env),
      repository: new MediaRepository({ bucket: env.ASSETS, scope: "owner" }),
      audit: async detail => { audits.push(detail); },
    });
    const pairTool = ext.tools![0]!;
    const toolRes = await pairTool.execute({ platform: "mac" }, { taskId: "p-1", conversationId: "owner" } as never, {} as never);
    expect(toolRes.isError).not.toBe(true);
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
  });
});
