import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Context } from "@earendil-works/chord/context";
import { codemodeSection as upstreamCodemodeSection, offeredToolsLine, type DiscoveryCatalog } from "@earendil-works/pi-codemode/discovery";
import type { CodemodeResult, CodemodeRun, CodemodeRunOptions, CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { defineExtension, defineTool, type Extension, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSleepExtension, createSleepTool, SLEEP_MAX_MS, SLEEP_MIN_MS, SleepOutputSchema, SleepParameters } from "../src/tools/sleep";
import {
  countImageBlocks,
  scrubImageText,
  scrubImageValue,
  transformCodemodeResult,
  wrapCodemodeApi,
  wrapCodemodeSandbox,
  type NestedImageTracker,
} from "../src/codemode-guard";
import { NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import {
  CODEMODE_DAILY_CALL_CAP,
  CODEMODE_EXTERNAL_DAILY_CALL_CAP,
  CODEMODE_MAX_KEY_CHARS,
  CODEMODE_MAX_TRACKED_TOOLS,
  CODEMODE_RANK_INLINE_BUDGET,
  CODEMODE_RANK_SCHEMA,
  codemodeToolBlockCost,
  computeCodemodeRankSettlement,
  declarationOfTool,
  declaredNamespacesOf,
  dynamicMcpNamespacesOf,
  migrateCodemodeRankSchema,
  normalizeCodemodeToolKey,
  parseCodemodeWeightsJson,
  recordCodemodeToolUsage,
  recordCodemodeToolUsageBatch,
  recordSubagentCodemodeUsage,
  renderRankedCodemodeForAgent,
  sanitizeCodemodeWeights,
  selectRankedCodemodeTools,
  settleCodemodeRank,
  type CodemodeRankDbTx,
  type CodemodeUsageRow,
} from "../src/codemode-rank";
import { fingerprint, type AgentMessage } from "../src/communication/service";
import { isOwnerTrustedSubagent } from "../src/subagent/model";
import { ANDROID_CAPABILITIES, androidCapability, arcServerConfig, arcServerId, arcSpaceFromServerId, CUA_ANDROID_BASE_TOOLS, normalizeAndroidSpace, virtualCuaServer } from "../src/cua/android";
import { cuaCards, cuaSpacePermitted } from "../src/cua/contracts";
import { buildExposedDriverTools, desktopDriverToolName, isDesktopDriverRemoteName, withDriverSpaceSchema } from "../src/cua/driver-catalog";
import { cuaQueryAllowed, isCuaDesktopDriverReadOnly, isCuaVisibleGatewayTool, parseDesktopDriverDirectory } from "../src/cua/discovery";
import { DEFAULT_MCP_LIMITS, MCP_CONFIG, parseMcpConfig, toolNames } from "../src/mcp/config";
import { mcpCallerScope, type McpAuthority } from "../src/mcp/policy";
import { compileMcpSchema, convertMcpResult, cuaMcpInstructions, makeCatalog } from "../src/mcp/schema";
import { boundedFetch } from "../src/mcp/transport";
import { AGENT_PEER_TOKEN_PATTERN, cleanAgentPeerName, generateAgentPeerToken, peerMcpConfigSnippet } from "../src/mcp/peers";
import { redactInPlace } from "../src/shared/redact";
import { externalScopeOf, isExternalUntrustedRow, isInboundPeer, isOwnerDirectMessage, isSandboxedPeer, isTrustedPeer, isWebAdmin, parsePeerMeta, profileOf } from "../src/thread/model";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { buildMcpToolCall, formatReplyMessage, httpUrl, loadConfig, parseArgs, parseMcpToolResponse, wsWatchUrl } from "../../skills/joule-peer/joule-peer.mjs";
import seedFixture from "./fixtures/mcp.json";

const FIXTURE_CONFIG = parseMcpConfig(seedFixture);

const sampleTools: Tool[] = [
  { name: "notion-search", description: "搜索资料", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } },
  { name: "notion-fetch", inputSchema: { type: "object", properties: {} } },
  { name: "notion-create-pages", inputSchema: { type: "object", properties: { bad: { type: "string", secretKeyword: true } } } },
  { name: "not-allowed", inputSchema: { type: "object" } },
];

afterEach(() => vi.restoreAllMocks());

describe("MCP config, schema, catalog & result conversion", () => {
  it("validates fixture config and rejects unsafe or duplicate config patches", () => {
    expect(MCP_CONFIG.servers).toEqual([]);
    expect(FIXTURE_CONFIG.servers[0]!.credential).toMatchObject({ kind: "oauth", registration: "cimd" });
    expect(FIXTURE_CONFIG.limits.idleMs).toBe(600_000);
    for (const patch of [
      { access: { kind: "public" } },
      { replay: "safe" },
      { transport: { kind: "streamable-http", url: "http://localhost/mcp" } },
      { tools: { allow: ["a", "a"] } },
      { transport: { ...FIXTURE_CONFIG.servers[0]!.transport, headers: { Cookie: "synthetic" } } },
    ]) {
      expect(() => parseMcpConfig({ ...FIXTURE_CONFIG, servers: [{ ...FIXTURE_CONFIG.servers[0], ...patch }] })).toThrow("mcp_config_invalid");
    }
    for (const credential of [{ kind: "none" }, { kind: "managed", accountId: "test", revision: "1" }]) {
      expect(parseMcpConfig({ ...FIXTURE_CONFIG, servers: [{ ...FIXTURE_CONFIG.servers[0], credential }] }).servers).toHaveLength(1);
    }
  });

  it("compiles strict schemas, handles $defs/$ref & x-mcp-header, and hashes contracts", () => {
    const compiled = compileMcpSchema({
      type: "object", $schema: "dialect", $defs: { n: { type: "number", exclusiveMinimum: 1, exclusiveMaximum: 4 } },
      properties: { count: { $ref: "#/$defs/n" }, owner: { type: "string", minLength: 1, "x-mcp-header": "owner" }, title: { const: { $schema: "business-data" } } },
      required: ["count", "owner"], additionalProperties: false,
    }, DEFAULT_MCP_LIMITS);
    expect(compiled.schema).not.toHaveProperty("$schema");
    expect(compiled.check({ count: 2, owner: "gh", title: { $schema: "business-data" } })).toBe(true);
    expect(compiled.check({ count: 1, owner: "gh" })).toBe(false);

    for (const bad of [{ $id: "id" }, { properties: { x: { $ref: "https://outside.test/s" } } }, { properties: { x: { $ref: "#" } } }, { properties: { x: { pattern: "[" } } }]) {
      expect(() => compileMcpSchema({ type: "object", ...bad }, DEFAULT_MCP_LIMITS)).toThrow();
    }

    const server = FIXTURE_CONFIG.servers[0]!, first = makeCatalog(server, sampleTools, DEFAULT_MCP_LIMITS);
    expect(first.revision.tools.map(t => t.name)).toEqual(["notion-fetch", "notion-search"]);
    expect(first.rejectedTools).toEqual([{ name: "notion-create-pages", reason: "unknown_keyword" }]);
    const native = toolNames(first.revision, first.revision.tools[1]!).nativeName;
    expect(native).toMatch(/^mcp_notion_notion_search_[a-f0-9]{12}$/);
    const descChanged = makeCatalog(server, [{ ...sampleTools[0]!, description: "changed" }], DEFAULT_MCP_LIMITS);
    expect(toolNames(descChanged.revision, descChanged.revision.tools[0]!).nativeName).toBe(native);

    const converted = convertMcpResult({ content: [{ type: "text", text: "中".repeat(9000) }], isError: true }, undefined, DEFAULT_MCP_LIMITS);
    expect(converted.isError).toBe(true);
    expect(converted.output?.[0]?.type === "text" && converted.output[0].text.length).toBeLessThanOrEqual(8000);
    const outSchema = compileMcpSchema({ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }, DEFAULT_MCP_LIMITS);
    expect(convertMcpResult({ content: [], structuredContent: { ok: true } }, outSchema, DEFAULT_MCP_LIMITS).structuredOutput).toEqual({ ok: true });
    expect(convertMcpResult({ content: [], structuredContent: { ok: 1 } }, outSchema, DEFAULT_MCP_LIMITS).isError).toBe(true);

    expect(cuaMcpInstructions(false)).toContain("主人会话免管理台审批");
    expect(cuaMcpInstructions(false)).toContain("subagent(action='spawn')");
    expect(cuaMcpInstructions(false)).toContain("structuredContent.imagePath");
    expect(cuaMcpInstructions(true)).toContain("暂停并回报父会话由主人确认");
    expect(cuaMcpInstructions(true)).not.toContain("subagent(action='spawn')");
    for (const delegated of [false, true]) {
      const text = cuaMcpInstructions(delegated);
      expect(text).toContain("android_press_back");
      expect(text).not.toMatch(/(?<!android_)press_back/);
      expect(text).toContain("android_tap");
      expect(text).toContain("android_get_screen_state 默认 include_screenshot:false");
      expect(text).toContain("annotate:true");
      expect(text).toContain("android_get_screen_state({ space, include_screenshot:true })");
      expect(text).toContain("image(block)");
      expect(text).toContain("sendIM.attachments");
      expect(text).toContain("setTimeout");
      expect(text).toContain("android_wait_for_idle");
      expect(text).toContain("tools.sleep");
    }
  });
});

describe("MCP HTTP boundaries", () => {
  const endpoint = new URL("https://mcp.example.test/mcp");
  it("retries 401 once with fresh bearer, rejects redirects/cross-origin, and bounds SSE/JSON bytes", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      return new Headers(init?.headers).get("authorization") === "Bearer old" ? new Response(null, { status: 401 }) : Response.json({ ok: true });
    });
    const rejected = vi.fn(async () => "new"), authRequired = vi.fn(async (): Promise<never> => { throw new Error("auth_required"); });
    const send = boundedFetch(endpoint, 1000, () => {}, { accessToken: async () => "old", rejected, authRequired });
    expect((await send(endpoint.href, { method: "POST", body: "b" })).status).toBe(200);
    expect(rejected).toHaveBeenCalledTimes(1);
    spy.mockResolvedValue(new Response(null, { status: 401 }));
    await expect(send(endpoint.href, { method: "GET" })).rejects.toThrow("auth_required");

    const fail = vi.fn();
    const bounded = boundedFetch(endpoint, 32, fail);
    await expect(bounded("https://other.example.test/mcp")).rejects.toThrow("来源变化");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: endpoint.href } }));
    await expect(bounded(endpoint.href, { headers: { Cookie: "c" } })).rejects.toThrow("重定向");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("x".repeat(33), { headers: { "content-type": "application/json" } }));
    await expect((await bounded(endpoint.href)).text()).rejects.toThrow("超出限额");
  });
});

describe("Cua Android pure helpers", () => {
  it("classifies ARC tools, validates space IDs & URLs, and builds token/OAuth configs", () => {
    expect(ANDROID_CAPABILITIES).toEqual(["screen", "interaction", "sensitive"]);
    expect(androidCapability("android_get_screen_state")).toBe("screen");
    expect(androidCapability("android_tap")).toBe("interaction");
    expect(androidCapability("android_open_app")).toBe("sensitive");
    expect(androidCapability("android_download_from_url")).toBeUndefined();
    expect(normalizeAndroidSpace("Phone-1")).toBe("android:phone-1");
    expect(normalizeAndroidSpace("-bad")).toBeUndefined();
    expect(arcSpaceFromServerId(arcServerId("android:phone-1"))).toBe("android:phone-1");

    expect(() => arcServerConfig({ space: "android:phone-1", url: "https://127.0.0.1/mcp", auth: "token", enabled: true, revision: "r1" }, "https://agent.example.test")).toThrow("mcp_setup:invalid");
    const oauthCfg = arcServerConfig({ space: "android:phone-2", url: "https://phone2.example.test/mcp", auth: "oauth", scope: "mcp:tools", enabled: true, revision: "r2" }, "https://agent.example.test");
    expect(oauthCfg.credential).toMatchObject({ kind: "oauth", registration: "cimd", clientMetadataUrl: "https://agent.example.test/oauth/client-metadata.json" });
    expect(CUA_ANDROID_BASE_TOOLS.map(t => t.name)).toEqual(["list_spaces"]);
    expect(virtualCuaServer("android", "https://agent.example.test").tools.readOnly).toEqual(["list_spaces"]);
    expect(isCuaVisibleGatewayTool("list_spaces")).toBe(true);
    expect(isCuaVisibleGatewayTool("space_bash")).toBe(true);
    expect(isCuaVisibleGatewayTool("list_tools")).toBe(false);
    expect(isCuaVisibleGatewayTool("call_tool")).toBe(false);
    expect(isCuaDesktopDriverReadOnly("get_desktop_state")).toBe(true);
    expect(isCuaDesktopDriverReadOnly("click")).toBe(false);
    expect(desktopDriverToolName("window.get-state")).toBe("desktop_window_get_state");
    expect(isDesktopDriverRemoteName("window.get-state")).toBe(true);
    expect(isDesktopDriverRemoteName("bad tool!")).toBe(false);
    expect(withDriverSpaceSchema("android", { type: "object", properties: { include_screenshot: { type: "boolean" } } })).toMatchObject({
      type: "object",
      required: ["space"],
      properties: { include_screenshot: { type: "boolean" }, space: { type: "string" } },
    });
    expect(withDriverSpaceSchema("desktop", { type: "object", properties: { space: { type: "string" } } })).toBeUndefined();
    const exposed = buildExposedDriverTools("desktop", [
      { name: "foo-bar", description: "first", inputSchema: { type: "object" } },
      { name: "foo.bar", description: "second", inputSchema: { type: "object" } },
      { name: "bad", description: "conflict", inputSchema: { type: "object", properties: { space: { type: "string" } } } },
    ], DEFAULT_MCP_LIMITS);
    expect(exposed.map(e => [e.exposed.name, e.remoteName])).toEqual([["desktop_foo_bar", "foo-bar"]]);
    expect(parseDesktopDriverDirectory({ content: [{ type: "text", text: JSON.stringify({ service: "driver", tools: [{ name: "get_desktop_state", description: "d" }] }) }] })).toEqual([
      { name: "get_desktop_state", description: "d", inputSchema: { type: "object" } },
    ]);
    const instructions = cuaMcpInstructions(false);
    expect(instructions).toContain("android_*");
    expect(instructions).toContain("desktop_*");
    expect(instructions).toContain("include_screenshot:false");
    expect(instructions).toContain("android_wait_for_idle");
    expect(instructions).not.toContain("list_tools(service='driver')");
    expect(instructions).not.toContain("call_tool(service='driver')");
  });
});

describe("Agent peer pure helpers", () => {
  it("generates and redacts peer tokens, builds MCP snippets, and maps peer execution domains", () => {
    const token = generateAgentPeerToken();
    expect(AGENT_PEER_TOKEN_PATTERN.test(token)).toBe(true);
    expect(cleanAgentPeerName("  Claude\u0000 Code  ")).toBe("Claude Code");
    expect(() => cleanAgentPeerName("   ")).toThrow("agent_peer:invalid");
    const snippet = JSON.parse(peerMcpConfigSnippet("https://agent.example.test/mcp/peer", token)) as {
      mcpServers: { joule: { type: string; url: string; headers: { Authorization: string } } };
    };
    expect(snippet.mcpServers.joule.type).toBe("http");
    expect(snippet.mcpServers.joule.url).toBe("https://agent.example.test/mcp/peer");
    expect(snippet.mcpServers.joule.headers.Authorization).toBe(`Bearer ${token}`);
    expect(redactInPlace(`leaked ${token} value`).text).toBe("leaked [令牌已隐藏] value");
    const dashToken = `jp_${"a".repeat(42)}-`;
    expect(redactInPlace(`tok ${dashToken} end`).text).toBe("tok [令牌已隐藏] end");
    expect(redactInPlace(`{"t":"${dashToken}"}`).text).toBe('{"t":"[令牌已隐藏]"}');
    expect(redactInPlace(dashToken).text).toBe("[令牌已隐藏]");
    expect(redactInPlace(`my_${dashToken}_`).text).toBe("my_[令牌已隐藏]_");

    const baseRow = {
      kind: "message" as const,
      reply_channel: "web" as const,
      chat_kind: "private" as const,
      chat_id: "peer:claude",
      user_id: "peer:claude",
      mail_meta: null,
      message_id: "peer:11111111-1111-4111-8111-111111111111",
      platform_message_id: "peer:11111111-1111-4111-8111-111111111111",
      self_id: "",
      text: "hi",
      received_at: 1,
      status: "queued" as const,
      nickname: "Claude",
      session_generation: 0,
      scope_name: "Claude",
      turn_id: null,
      when_busy: null,
    };
    const trustedRow = { ...baseRow, peer_meta: JSON.stringify({ peerId: "claude", peerName: "Claude", trust: "trusted" }) };
    const legacyAutoRow = { ...baseRow, peer_meta: JSON.stringify({ peerId: "legacy-auto", peerName: "Legacy", domain: "autonomous" }) };
    const legacyExtRow = { ...baseRow, peer_meta: JSON.stringify({ peerId: "legacy-ext", peerName: "LegacyExt", domain: "external" }) };
    const sandboxedRow = { ...baseRow, peer_meta: JSON.stringify({ peerId: "ext-bot", peerName: "Ext Bot", trust: "sandboxed" }) };
    const badRow = { ...baseRow, peer_meta: JSON.stringify({ peerId: "BAD", peerName: "Bad", trust: "owner" }) };

    expect(parsePeerMeta(badRow)).toBeUndefined();
    expect(parsePeerMeta(legacyAutoRow)?.trust).toBe("trusted");
    expect(parsePeerMeta(legacyExtRow)?.trust).toBe("sandboxed");
    expect(isInboundPeer(trustedRow)).toBe(true);
    expect(isTrustedPeer(trustedRow)).toBe(true);
    expect(isSandboxedPeer(trustedRow)).toBe(false);
    expect(isWebAdmin(trustedRow)).toBe(false);
    expect(isOwnerDirectMessage({ QQ_OWNER: "1" }, trustedRow)).toBe(false);
    expect(isExternalUntrustedRow({ QQ_OWNER: "1" }, trustedRow)).toBe(false);
    expect(profileOf(trustedRow, { QQ_OWNER: "1" })).toBe("peer_trusted");
    expect(externalScopeOf(trustedRow)).toBe("peer:claude");

    expect(isSandboxedPeer(sandboxedRow)).toBe(true);
    expect(isExternalUntrustedRow({ QQ_OWNER: "1" }, sandboxedRow)).toBe(true);
    expect(profileOf(sandboxedRow, { QQ_OWNER: "1" })).toBe("ext:peer:ext-bot");
    expect(externalScopeOf(sandboxedRow)).toBe("peer:ext-bot");
  });
});

describe("codemode nested image guard", () => {
  const sampleBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const sampleDataUri = `data:image/png;base64,${sampleBase64}`;

  it("counts image blocks across MCP content, read output, data URIs, and ignores non-images", () => {
    expect(countImageBlocks({ content: [{ type: "text", text: "ok" }, { type: "image", data: sampleBase64, mimeType: "image/png" }] })).toBe(1);
    expect(countImageBlocks({ kind: "image", image: { type: "image", data: sampleBase64, mimeType: "image/jpeg" } })).toBe(1);
    expect(countImageBlocks({ nested: [sampleDataUri, { type: "image", data: sampleBase64 }] })).toBe(2);
    expect(countImageBlocks({ content: [{ type: "text", text: "plain" }, { type: "image", omitted: true }] })).toBe(0);
    expect(countImageBlocks("short")).toBe(0);
    const circular: Record<string, unknown> = { image: { type: "image", data: sampleBase64 } };
    circular.self = circular;
    expect(countImageBlocks(circular)).toBe(1);
  });

  it("scrubs base64 from return values, JSON text, mixed console text, and data URIs while preserving sibling fields", () => {
    const rawResult = {
      content: [
        { type: "text", text: "keep-me" },
        { type: "image", data: sampleBase64, mimeType: "image/jpeg" },
      ],
      structuredContent: { imagePath: "r2://.tmp/x.jpg", count: 3 },
    };

    const scrubbedValue = scrubImageValue(rawResult);
    expect(scrubbedValue.omitted).toBe(1);
    const serialized = JSON.stringify(scrubbedValue.value);
    expect(serialized).not.toContain(sampleBase64);
    expect(serialized).toContain("keep-me");
    expect(serialized).toContain("r2://.tmp/x.jpg");
    expect(serialized).toContain("image base64 omitted");

    const scrubbedJsonText = scrubImageText(JSON.stringify(rawResult));
    expect(scrubbedJsonText.omitted).toBe(1);
    expect(scrubbedJsonText.text).not.toContain(sampleBase64);
    expect(scrubbedJsonText.text).toContain("keep-me");
    expect(scrubbedJsonText.text).toContain("r2://.tmp/x.jpg");

    const mixed = scrubImageText(`res: ${JSON.stringify(rawResult)} uri=${sampleDataUri}`);
    expect(mixed.omitted).toBe(2);
    expect(mixed.text).not.toContain(sampleBase64);
    expect(mixed.text).toContain("keep-me");
    expect(mixed.text).toContain("image base64 omitted");
  });

  it("warns on unshown nested images, stays quiet when image() was emitted, and keeps console flag", () => {
    const tracker: NestedImageTracker = { count: 2, tools: new Set(["mcp_cua_call_tool", "read"]) };
    const unshownInput: CodemodeResult = {
      ok: true,
      value: { content: [{ type: "text", text: "kept" }, { type: "image", data: sampleBase64, mimeType: "image/png" }] },
      output: [{ type: "text", text: `log=${sampleDataUri}`, console: true }],
      calls: [],
      storeWrites: { set: {}, delete: [] },
    };
    const unshown = transformCodemodeResult(unshownInput, tracker);
    expect(unshown.ok).toBe(true);
    expect(JSON.stringify(unshown.ok ? unshown.value : null)).not.toContain(sampleBase64);
    expect(JSON.stringify(unshown.ok ? unshown.value : null)).toContain("kept");
    expect(unshown.output[0]).toMatchObject({ type: "text", console: true });
    expect(unshown.output[0]?.type === "text" ? unshown.output[0].text : "").not.toContain(sampleBase64);
    const warning = unshown.output.find((item) => item.type === "text" && item.text.includes("Note: nested tools"));
    expect(warning?.type === "text" ? warning.text : "").toContain("mcp_cua_call_tool, read");
    expect(warning?.type === "text" ? warning.text : "").toContain("returned 2 images");

    const shownInput: CodemodeResult = {
      ok: true,
      value: { content: [{ type: "text", text: "kept" }, { type: "image", data: sampleBase64, mimeType: "image/png" }] },
      output: [{ type: "image", data: sampleBase64, mimeType: "image/png" }],
      calls: [],
      storeWrites: { set: {}, delete: [] },
    };
    const shown = transformCodemodeResult(shownInput, tracker);
    expect(shown.ok).toBe(true);
    expect(JSON.stringify(shown.ok ? shown.value : null)).not.toContain(sampleBase64);
    expect(shown.output.some((item) => item.type === "image")).toBe(true);
    expect(shown.output.some((item) => item.type === "text" && item.text.includes("Note: nested tool"))).toBe(false);
  });

  it("isolates concurrent trackers across wrapped API and sandbox runs and forwards deliver/finished", async () => {
    const trackerA: NestedImageTracker = { count: 0, tools: new Set() };
    const trackerB: NestedImageTracker = { count: 0, tools: new Set() };
    const executeTool = vi.fn(async (name: string) => ({
      output: [],
      structuredOutput: name === "screen_a"
        ? { content: [{ type: "image", data: sampleBase64, mimeType: "image/png" }] }
        : { content: [{ type: "text", text: "no-image" }] },
    }));
    const rawApi = { executeTool } as unknown as ToolExecutionApi;
    const apiA = wrapCodemodeApi(rawApi, trackerA);
    const apiB = wrapCodemodeApi(rawApi, trackerB);

    await Promise.all([
      apiA.executeTool("screen_a", {}, {} as Context),
      apiB.executeTool("text_b", {}, {} as Context),
    ]);

    expect(trackerA.count).toBe(1);
    expect([...trackerA.tools]).toEqual(["screen_a"]);
    expect(trackerB.count).toBe(0);
    expect([...trackerB.tools]).toEqual([]);

    const deliver = vi.fn();
    const fakeRun: CodemodeRun = {
      finished: true,
      deliver,
      result: Promise.resolve({
        ok: true,
        value: { image: { type: "image", data: sampleBase64, mimeType: "image/png" } },
        output: [],
        calls: [],
        storeWrites: { set: {}, delete: [] },
      }),
    };
    const fakeSandbox = { start: vi.fn(() => fakeRun) } as unknown as CodemodeSandboxBase;
    const wrappedSandbox = wrapCodemodeSandbox(fakeSandbox, trackerA);
    const run = wrappedSandbox.start("return 1;", {} as CodemodeRunOptions);
    expect(run.finished).toBe(true);
    run.deliver(1, 100, 1, { ok: true, value: null });
    expect(deliver).toHaveBeenCalledWith(1, 100, 1, { ok: true, value: null });
    const res = await run.result;
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res.ok ? res.value : null)).not.toContain(sampleBase64);
    expect(res.output.some((item) => item.type === "text" && item.text.includes("Note: nested tool (screen_a)"))).toBe(true);
  });

  it("handles adversarial unclosed braces linearly without backtracking", () => {
    const adversarial = `{${'"type":"image"'.repeat(4000)}x`;
    const scrubbed = scrubImageText(adversarial);
    expect(scrubbed.omitted).toBe(0);
    expect(scrubbed.text).toBe(adversarial);
  });

  it("preserves non-base64 image references and short placeholders", () => {
    const refs = [
      { type: "image", data: "https://example.com/a.png", mimeType: "image/png" },
      { type: "image", data: "r2://.tmp/x.png", mimeType: "image/png" },
      { type: "image", data: "short", mimeType: "image/png" },
      { type: "image", data: "data:image/png;base64,short", mimeType: "image/png" },
    ];
    for (const ref of refs) {
      expect(countImageBlocks(ref)).toBe(0);
      expect(scrubImageValue(ref)).toEqual({ value: ref, omitted: 0 });
      const raw = JSON.stringify(ref);
      expect(scrubImageText(raw)).toEqual({ text: raw, omitted: 0 });
    }
  });

  it("detects valid 1x1 GIF, uppercase data URIs, and line-wrapped base64 data URIs", () => {
    const tinyGif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    expect(countImageBlocks({ type: "image", data: tinyGif, mimeType: "image/gif" })).toBe(1);
    const gifScrub = scrubImageValue({ type: "image", data: tinyGif, mimeType: "image/gif" });
    expect(gifScrub.omitted).toBe(1);
    expect(JSON.stringify(gifScrub.value)).not.toContain(tinyGif);

    const upperUri = `DATA:IMAGE/PNG;BASE64,${sampleBase64}`;
    expect(countImageBlocks(upperUri)).toBe(1);
    const upperScrub = scrubImageText(`before ${upperUri} after`);
    expect(upperScrub.omitted).toBe(1);
    expect(upperScrub.text).not.toContain(sampleBase64);
    expect(upperScrub.text).toContain("before ");
    expect(upperScrub.text).toContain(" after");

    const wrappedUri = `data:image/png;base64,${sampleBase64.slice(0, 46)}\n${sampleBase64.slice(46)}`;
    expect(countImageBlocks(wrappedUri)).toBe(1);
    const wrappedScrub = scrubImageText(`img=${wrappedUri}`);
    expect(wrappedScrub.omitted).toBe(1);
    expect(wrappedScrub.text).not.toContain(sampleBase64.slice(0, 46));
    expect(wrappedScrub.text).not.toContain(sampleBase64.slice(46));
    expect(wrappedScrub.text).toContain("image base64 omitted");
  });

  it("memoizes shared-reference diamond DAGs without exponential traversal", () => {
    let dag: Record<string, unknown> = { img: { type: "image", data: sampleBase64, mimeType: "image/png" } };
    for (let i = 0; i < 24; i++) dag = { left: dag, right: dag };
    expect(countImageBlocks(dag)).toBe(2 ** 24);
    const scrubbed = scrubImageValue(dag);
    expect(scrubbed.omitted).toBe(2 ** 24);
    let cursor = scrubbed.value as { left: unknown; right: unknown; img?: { omitted?: boolean; data?: string } };
    for (let i = 0; i < 24; i++) {
      expect(cursor.left).toBe(cursor.right);
      cursor = cursor.left as typeof cursor;
    }
    expect(cursor.img).toMatchObject({ omitted: true });
    expect(cursor.img?.data).toBeUndefined();
  });

  it("scrubs image base64 and data URIs from failed script error messages and stacks", () => {
    const failedInput: CodemodeResult = {
      ok: false,
      error: {
        kind: "script",
        name: "Error",
        message: `boom ${sampleDataUri}`,
        stack: `Error: boom ${JSON.stringify({ type: "image", data: sampleBase64, mimeType: "image/png" })}`,
      },
      output: [],
      calls: [],
    };
    const transformed = transformCodemodeResult(failedInput, { count: 0, tools: new Set() });
    expect(transformed.ok).toBe(false);
    if (!transformed.ok) {
      expect(transformed.error.message).not.toContain(sampleBase64);
      expect(transformed.error.message).toContain("image base64 omitted");
      expect(transformed.error.stack).not.toContain(sampleBase64);
      expect(transformed.error.stack).toContain("image base64 omitted");
    }
  });

  it("scrubs truncated data:image URIs with len % 4 === 1 or partial padding across console output, return values, and errors", () => {
    const truncatedPayload = `iVBORw0KGgo${"A".repeat(4842)}`;
    expect(truncatedPayload.length).toBe(4853);
    expect(truncatedPayload.length % 4).toBe(1);
    const truncatedUri = `data:image/png;base64,${truncatedPayload}`;

    const partialPadPayload = `${"B".repeat(46)}=`;
    expect(partialPadPayload.length % 4).toBe(3);
    const partialPadUri = `data:image/png;base64,${partialPadPayload}`;

    const okResult: CodemodeResult = {
      ok: true,
      value: {
        standalone: truncatedUri,
        embedded: `prefix ${partialPadUri} suffix`,
      },
      output: [{ type: "text", text: `window text ${truncatedUri}`, console: true }],
      calls: [],
      storeWrites: { set: {}, delete: [] },
    };
    const scrubbedOk = transformCodemodeResult(okResult, { count: 0, tools: new Set() });
    expect(scrubbedOk.ok).toBe(true);
    if (scrubbedOk.ok) {
      const valueJson = JSON.stringify(scrubbedOk.value);
      expect(valueJson).not.toContain(truncatedPayload.slice(0, 64));
      expect(valueJson).not.toContain(partialPadPayload);
      expect(valueJson).toContain("image base64 omitted");
      expect(valueJson).toContain("prefix ");
      expect(valueJson).toContain(" suffix");
    }
    const consoleItem = scrubbedOk.output[0];
    expect(consoleItem).toMatchObject({ type: "text", console: true });
    if (consoleItem?.type === "text") {
      expect(consoleItem.text).not.toContain(truncatedPayload.slice(0, 64));
      expect(consoleItem.text).toContain("window text [image base64 omitted");
    }

    const errResult: CodemodeResult = {
      ok: false,
      error: {
        kind: "script",
        name: "Error",
        message: `failed near ${truncatedUri}`,
        stack: `Error: ${partialPadUri}`,
      },
      output: [{ type: "text", text: `dump=${truncatedUri}`, console: true }],
      calls: [],
    };
    const scrubbedErr = transformCodemodeResult(errResult, { count: 0, tools: new Set() });
    expect(scrubbedErr.ok).toBe(false);
    if (!scrubbedErr.ok) {
      expect(scrubbedErr.error.message).not.toContain(truncatedPayload.slice(0, 64));
      expect(scrubbedErr.error.message).toContain("image base64 omitted");
      expect(scrubbedErr.error.stack).not.toContain(partialPadPayload);
      expect(scrubbedErr.error.stack).toContain("image base64 omitted");
    }
    const errConsole = scrubbedErr.output[0];
    expect(errConsole?.type === "text" ? errConsole.text : "").not.toContain(truncatedPayload.slice(0, 64));
  });

  it("scrubs truncated line-wrapped data:image/jpeg URIs with short trailing lines while preserving adjacent lines", () => {
    const line1 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a";
    const line2 = "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIy";
    const shortTail = "MjIyMjIyMjIyMjIyM";
    expect(shortTail.length).toBeLessThan(40);
    const threeLineTruncated = `data:image/jpeg;base64,${line1}\n${line2}\n${shortTail}`;

    const atEof = scrubImageText(`img=${threeLineTruncated}`);
    expect(atEof.omitted).toBe(1);
    expect(atEof.text).not.toContain(line1);
    expect(atEof.text).not.toContain(line2);
    expect(atEof.text).not.toContain(shortTail);
    expect(atEof.text).toContain("image base64 omitted");

    const beforeNextLine = scrubImageText(`${threeLineTruncated}\nstatus: ready`);
    expect(beforeNextLine.omitted).toBe(1);
    expect(beforeNextLine.text).not.toContain(shortTail);
    expect(beforeNextLine.text).toContain("\nstatus: ready");

    const inAttr = scrubImageText(`<img src="${threeLineTruncated}">`);
    expect(inAttr.omitted).toBe(1);
    expect(inAttr.text).not.toContain(shortTail);
    expect(inAttr.text.startsWith('<img src="[image base64 omitted')).toBe(true);
    expect(inAttr.text.endsWith('">')).toBe(true);

    const twoLineTruncated = `data:image/jpeg;base64,${line1.slice(0, 60)}\n${shortTail.slice(0, 13)}`;
    expect(countImageBlocks(twoLineTruncated)).toBe(1);
    const twoLineScrub = scrubImageText(`thumb=${twoLineTruncated}`);
    expect(twoLineScrub.omitted).toBe(1);
    expect(twoLineScrub.text).not.toContain(shortTail.slice(0, 13));

    const unpaddedSingleLine = `data:image/png;base64,${"C".repeat(60)}\nHello world\ntitle: Settings`;
    const preserved = scrubImageText(unpaddedSingleLine);
    expect(preserved.omitted).toBe(1);
    expect(preserved.text).toContain("\nHello world\ntitle: Settings");

    const paddedThenLongLine = `${sampleDataUri}\n${"D".repeat(48)}`;
    const paddedScrub = scrubImageText(paddedThenLongLine);
    expect(paddedScrub.omitted).toBe(1);
    expect(paddedScrub.text).not.toContain(sampleBase64);
    expect(paddedScrub.text).toContain(`\n${"D".repeat(48)}`);

    const adversarialWrapped = `data:image/png;base64,${"A".repeat(44)}${`\n${"B".repeat(39)}:x`.repeat(1000)}`;
    const advScrub = scrubImageText(adversarialWrapped);
    expect(advScrub.omitted).toBe(1);
    expect(advScrub.text).toContain(`\n${"B".repeat(39)}:x`);
  });

  it("leaves short or non-base64 data:image prefixes untouched and keeps bare image blocks strict", () => {
    const untouched = [
      `data:image/png;base64,${"A".repeat(43)}`,
      "data:image/png;base64,not-valid-base64-payload-with-hyphens-exceeding-44-chars",
      `data:image/png;base64,${"=".repeat(50)}`,
    ];
    for (const text of untouched) {
      expect(countImageBlocks(text)).toBe(0);
      expect(scrubImageText(text)).toEqual({ text, omitted: 0 });
      expect(scrubImageValue(text)).toEqual({ value: text, omitted: 0 });
    }

    const strictBareRejects = [
      { type: "image", data: "r2://.tmp/screenshot.png", mimeType: "image/png" },
      { type: "image", data: "https://example.com/assets/image-long-path-over-44-characters.png", mimeType: "image/png" },
      { type: "image", data: "A".repeat(45), mimeType: "image/png" },
      { type: "image", data: "A".repeat(4853), mimeType: "image/png" },
      { type: "image", data: `${"A".repeat(46)}=`, mimeType: "image/png" },
    ];
    for (const block of strictBareRejects) {
      expect(countImageBlocks(block)).toBe(0);
      expect(scrubImageValue(block)).toEqual({ value: block, omitted: 0 });
      const raw = JSON.stringify(block);
      expect(scrubImageText(raw)).toEqual({ text: raw, omitted: 0 });
    }
  });
});

describe("joule-peer CLI helpers", () => {
  const validToken = generateAgentPeerToken();
  const validMsgId = "11111111-2222-4333-8444-555555555555";

  it("loads config with flag/env/file precedence and rejects insecure URLs, --token flag, or invalid tokens", () => {
    const fileCfg = { url: "https://file.example.com/", token: validToken };
    expect(loadConfig({ env: {}, readJson: () => fileCfg })).toMatchObject({ url: "https://file.example.com", token: validToken });
    expect(loadConfig({ flags: { url: "http://127.0.0.1:8787" }, env: { JOULE_PEER_TOKEN: validToken }, readJson: () => { throw new Error("unexpected"); } }))
      .toMatchObject({ url: "http://127.0.0.1:8787", token: validToken });
    expect(() => loadConfig({ flags: { url: "http://example.com" }, env: { JOULE_PEER_TOKEN: validToken } })).toThrow(/invalid_url/);
    expect(() => loadConfig({ flags: { url: "https://example.com" }, env: { JOULE_PEER_TOKEN: "bad" } })).toThrow(/invalid_token/);
    expect(() => parseArgs(["send", "--token", validToken, "hi"])).toThrow(/disallowed_flag/);
    expect(() => loadConfig({ flags: { token: validToken }, env: {} })).toThrow(/disallowed_flag/);
  });

  it("executes CLI normally when invoked through a symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "joule-peer-link-"));
    try {
      const target = resolve(fileURLToPath(import.meta.url), "../../../skills/joule-peer/joule-peer.mjs");
      const link = join(dir, "joule-peer.mjs");
      symlinkSync(target, link);
      const out = execFileSync(process.execPath, [link, "config"], {
        env: { ...process.env, JOULE_URL: "https://joule.example.com", JOULE_PEER_TOKEN: validToken },
        encoding: "utf8",
      });
      expect(JSON.parse(out)).toMatchObject({ url: "https://joule.example.com", tokenPrefix: validToken.slice(0, 10) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("converts watch/http URLs, formats reply-to envelopes, parses CLI args and MCP responses", () => {
    expect(wsWatchUrl("https://joule.example.com/")).toBe("wss://joule.example.com/peer/watch");
    expect(wsWatchUrl("http://localhost:8787")).toBe("ws://localhost:8787/peer/watch");
    expect(httpUrl("https://joule.example.com/", "/peer/inbox")).toBe("https://joule.example.com/peer/inbox");
    expect(formatReplyMessage("done", validMsgId)).toBe(`[reply-to:${validMsgId}]\ndone`);
    expect(() => formatReplyMessage("done", "not-a-uuid")).toThrow(/invalid_reply_to/);
    expect(() => formatReplyMessage("   ")).toThrow(/empty_message/);

    expect(parseArgs(["send", "--reply-to", validMsgId, "--wait=5", "hello", "world"])).toEqual({
      command: "send",
      args: ["hello", "world"],
      flags: { "reply-to": validMsgId, wait: "5" },
    });
    expect(buildMcpToolCall("ask_joule", { message: "hi", wait_seconds: 10 }, 7)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "ask_joule", arguments: { message: "hi", wait_seconds: 10 } },
    });
    expect(parseMcpToolResponse({ result: { content: [{ type: "text", text: JSON.stringify({ ok: true, status: "completed" }) }] } }))
      .toEqual({ ok: true, status: "completed" });
    expect(parseMcpToolResponse({ result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "not_found" }) }] } }))
      .toEqual({ ok: false, error: "not_found" });
  });
});

describe("codemode nightly ranking", () => {
  function makeTool(name: string, padChars: number, structured = false): ToolRegistration {
    return defineTool({
      name,
      description: `Tool ${name}: ${"x".repeat(padChars)}`,
      parameters: Type.Object({
        target: Type.String({ description: "p".repeat(Math.max(8, Math.floor(padChars / 2))) }),
        limit: Type.Optional(Type.Number()),
      }, { additionalProperties: false }),
      ...(structured ? { structuredOutputSchema: Type.Object({ ok: Type.Boolean() }) } : {}),
      callers: ["tools"],
      replay: "safe",
      execute: async () => ({ output: [] }),
    });
  }

  function sumRenderedToolBlockCosts(rendered: string | undefined): number {
    if (!rendered) return 0;
    const blocks = rendered.match(/### `[^`]+`(?:\s+\(`[^`]+`\))?\n[\s\S]*?```ts\n[\s\S]*?\n```/g) ?? [];
    return blocks.reduce((sum, block) => sum + Math.ceil(block.length / 4), 0);
  }

  function inlinedToolNames(rendered: string | undefined): string[] {
    if (!rendered) return [];
    return [...rendered.matchAll(/^### `([^`]+)`/gm)].map((m) => m[1]!);
  }

  it("normalizes dynamic MCP 12-hex digest suffixes while keeping all other tool names verbatim", () => {
    expect(normalizeCodemodeToolKey("mcp_cua_list_tools_0c65854e870f")).toBe("mcp_cua_list_tools");
    expect(normalizeCodemodeToolKey("mcp_notion_notion_search_a1b2c3d4e5f6")).toBe("mcp_notion_notion_search");
    expect(normalizeCodemodeToolKey("mcp_tickets_ticket_lookup_001122334455")).toBe("mcp_tickets_ticket_lookup");
    expect(normalizeCodemodeToolKey("mcp_manage")).toBe("mcp_manage");
    expect(normalizeCodemodeToolKey("mcp_refresh_tools")).toBe("mcp_refresh_tools");
    expect(normalizeCodemodeToolKey("mcp_resources_read")).toBe("mcp_resources_read");
    expect(normalizeCodemodeToolKey("mcp_0c65854e870f")).toBe("mcp_0c65854e870f");
    expect(normalizeCodemodeToolKey("mcp_cua_list_tools_0C65854E870F")).toBe("mcp_cua_list_tools_0C65854E870F");
    expect(normalizeCodemodeToolKey("mcp_cua_list_tools_0c65854e870")).toBe("mcp_cua_list_tools_0c65854e870");
    expect(normalizeCodemodeToolKey("read_0c65854e870f")).toBe("read_0c65854e870f");
    expect(normalizeCodemodeToolKey("read")).toBe("read");
    expect(normalizeCodemodeToolKey("mind_remember")).toBe("mind_remember");
  });

  it("resists 1-day 20-call spikes against 7-day steady hot tools, preserves digest-rotated MCP heat, and prunes below 0.05", async () => {
    const usage = new Map<string, CodemodeUsageRow>();
    let snapshot: { weights_json: string; settled_at: number } | undefined;

    const tx: CodemodeRankDbTx = {
      all: async <T extends object>(sql: string) => {
        if (sql.includes("codemode_rank_snapshot")) {
          return (snapshot ? [{ ...snapshot }] : []) as unknown as T[];
        }
        return [...usage.values()].map((r) => ({ ...r })) as unknown as T[];
      },
      run: async (sql: string, ...params: unknown[]) => {
        if (sql.includes("INSERT INTO codemode_tool_usage")) {
          const [key, pendingCalls, pendingExternalCalls, lastUsed, updated] = params as [string, number, number, number, number];
          const cur = usage.get(key);
          if (cur) {
            cur.pending_calls += pendingCalls;
            cur.pending_external_calls += pendingExternalCalls;
            cur.last_used_at = Math.max(cur.last_used_at, lastUsed);
            cur.updated_at = Math.max(cur.updated_at, updated);
          } else {
            usage.set(key, {
              tool_key: key,
              score: 0,
              pending_calls: pendingCalls,
              pending_external_calls: pendingExternalCalls,
              last_used_at: lastUsed,
              updated_at: updated,
            });
          }
        } else if (sql.includes("DELETE FROM codemode_tool_usage") && sql.includes("OFFSET")) {
          const cap = Number(params[0]);
          if (usage.size > cap) {
            const sorted = [...usage.values()].sort(
              (a, b) =>
                b.score - a.score ||
                b.pending_calls + b.pending_external_calls - (a.pending_calls + a.pending_external_calls) ||
                b.pending_calls - a.pending_calls ||
                b.last_used_at - a.last_used_at ||
                (a.tool_key < b.tool_key ? -1 : a.tool_key > b.tool_key ? 1 : 0),
            );
            for (const item of sorted.slice(cap)) usage.delete(item.tool_key);
          }
        } else if (sql.startsWith("DELETE FROM codemode_tool_usage")) {
          usage.delete(String(params[0]));
        } else if (sql.startsWith("UPDATE codemode_tool_usage")) {
          const [score, updatedAt, key] = params as [number, number, string];
          const cur = usage.get(key);
          if (cur) {
            cur.score = score;
            cur.pending_calls = 0;
            cur.pending_external_calls = 0;
            cur.updated_at = updatedAt;
          }
        } else if (sql.includes("INSERT INTO codemode_rank_snapshot")) {
          const [weightsJson, settledAt] = params as [string, number];
          snapshot = { weights_json: weightsJson, settled_at: settledAt };
        }
      },
    };
    const db = { transaction: <T>(fn: (executor: CodemodeRankDbTx) => Promise<T>) => fn(tx) };

    const steadyHot = ["read", "write", "edit", "bash", "r2_list", "file_copy", "mind_remember", "schedule"];
    const baseNow = 1_760_000_000_000;
    usage.set("stale_tool", { tool_key: "stale_tool", score: 0.05, pending_calls: 0, pending_external_calls: 0, last_used_at: 1, updated_at: 1 });

    for (let day = 1; day <= 7; day++) {
      const dayNow = baseNow + day * 86_400_000;
      const cuaTool = day < 5 ? "mcp_cua_list_tools_0c65854e870f" : "mcp_cua_list_tools_998877665544";
      for (const tool of [...steadyHot, cuaTool]) {
        for (let c = 0; c < 4; c++) {
          await recordCodemodeToolUsage(tx, tool, dayNow + c);
        }
      }
      if (day === 7) {
        for (let c = 0; c < 20; c++) {
          await recordCodemodeToolUsage(tx, "ops_logs", dayNow + 100 + c);
        }
      }
      const settled = await settleCodemodeRank(db, dayNow);
      if (day === 1) {
        expect(usage.has("stale_tool")).toBe(false);
      }
      if (day === 7) {
        expect(settled.report).toEqual({
          kind: "codemode_rank",
          ranked: steadyHot.length + 2,
          settledAt: dayNow,
        });
      }
    }

    expect(snapshot).toBeDefined();
    const weights = parseCodemodeWeightsJson(snapshot!.weights_json);
    expect(Object.keys(weights)).toEqual([...Object.keys(weights)].sort());
    expect(weights.read).toBe(18.1179);
    expect(weights.mcp_cua_list_tools).toBe(18.1179);
    expect(weights.ops_logs).toBe(6);
    expect(weights.read!).toBeGreaterThan(weights.ops_logs! * 3);
    expect(usage.get("read")?.pending_calls).toBe(0);
    expect(usage.get("ops_logs")?.pending_calls).toBe(0);

    const day7Now = snapshot!.settled_at;
    await recordCodemodeToolUsage(tx, "read", day7Now + 1000);
    const sameUtcDay = await settleCodemodeRank(db, day7Now + 60_000);
    expect(sameUtcDay.report.settledAt).toBe(day7Now);
    expect(sameUtcDay.weights.read).toBe(18.1179);
    expect(usage.get("read")?.pending_calls).toBe(1);

    const rollback = await settleCodemodeRank(db, day7Now - 86_400_000);
    expect(rollback.report.settledAt).toBe(day7Now);
    expect(rollback.weights.read).toBe(18.1179);
    expect(usage.get("read")?.pending_calls).toBe(1);

    const badNow = await settleCodemodeRank(db, Number.NaN);
    expect(badNow.report.settledAt).toBe(day7Now);
    expect(badNow.weights.read).toBe(18.1179);

    const directPlan = computeCodemodeRankSettlement([
      { tool_key: "z_keep", score: 0, pending_calls: 1 },
      { tool_key: "a_keep", score: 0.0588, pending_calls: 0 },
      { tool_key: "drop_me", score: 0.058, pending_calls: 0 },
      { tool_key: "nan_both", score: Number.NaN, pending_calls: Number.NaN },
      { tool_key: "nan_score_pos_calls", score: Number.NaN, pending_calls: 2.9 },
      { tool_key: "neg_score_pos_calls", score: -10, pending_calls: 3 },
      { tool_key: "inf_calls", score: 0, pending_calls: Number.POSITIVE_INFINITY },
      { tool_key: "   ", score: 5, pending_calls: 5 },
      { tool_key: "k".repeat(CODEMODE_MAX_KEY_CHARS + 1), score: 5, pending_calls: 5 },
    ], baseNow);
    expect(directPlan.deletes).toContain("drop_me");
    expect(directPlan.deletes).toContain("nan_both");
    expect(directPlan.deletes).toContain("inf_calls");
    expect(directPlan.weights.nan_score_pos_calls).toBe(2);
    expect(directPlan.weights.neg_score_pos_calls).toBe(3);
    expect(Object.keys(directPlan.weights)).toEqual(["a_keep", "nan_score_pos_calls", "neg_score_pos_calls", "z_keep"]);
    expect(directPlan.weights.a_keep).toBe(0.05);

    const overflowRows = Array.from({ length: CODEMODE_MAX_TRACKED_TOOLS + 10 }, (_, idx) => ({
      tool_key: `tool_${String(idx).padStart(3, "0")}`,
      score: idx + 1,
      pending_calls: 0,
    }));
    const cappedPlan = computeCodemodeRankSettlement(overflowRows, baseNow);
    expect(cappedPlan.updates).toHaveLength(CODEMODE_MAX_TRACKED_TOOLS);
    expect(cappedPlan.deletes).toHaveLength(10);
    expect(cappedPlan.weights.tool_000).toBeUndefined();
    expect(cappedPlan.weights[`tool_${CODEMODE_MAX_TRACKED_TOOLS + 9}`]).toBe(
      Math.round((CODEMODE_MAX_TRACKED_TOOLS + 10) * 0.85 * 10000) / 10000,
    );
  });

  it("matches upstream cold-start round-robin byte-for-byte, respects inlineBudget <= 3000, and promotes hot tools + new MCP namespaces", () => {
    const offeredTool = defineTool({
      name: "sendIM",
      description: "Send IM reply",
      parameters: Type.Object({ text: Type.String() }),
      structuredOutputSchema: Type.Object({ status: Type.String() }),
      callers: ["model"],
      replay: "unsafe",
      execute: async () => ({ output: [], structuredOutput: { status: "sent" } }),
    });

    const ungroupedTools = [
      makeTool("read", 380),
      makeTool("write", 420),
      makeTool("edit", 520),
      makeTool("bash", 460, true),
      makeTool("r2_list", 390),
      makeTool("file_copy", 410),
    ];

    const extensions: Extension[] = [
      defineExtension({ name: "cs.top", tools: [offeredTool, ...ungroupedTools] }),
      defineExtension({ name: "cs.mcp.management", namespace: { name: "mcp", description: "Manage MCP servers" }, tools: [makeTool("mcp_manage", 1300)] }),
      defineExtension({ name: "cs.model", namespace: { name: "model", description: "Manage models" }, tools: [makeTool("model_manage", 900)] }),
      defineExtension({ name: "cs.workspace-admin", namespace: { name: "workspace-skills", description: "Publish skills" }, tools: [makeTool("skill_publish", 820), makeTool("skill_inspect", 760)] }),
      defineExtension({ name: "cs.cloudflare", namespace: { name: "cloudflare", description: "Cloudflare inventory" }, tools: [makeTool("cloudflare_inventory", 720), makeTool("cloudflare_propose", 780)] }),
      defineExtension({ name: "cs.peer", namespace: { name: "peer", description: "Agent peers" }, tools: [makeTool("peer_list", 350), makeTool("peer_send", 450)] }),
      defineExtension({ name: "cs.access", namespace: { name: "access", description: "QQ chats" }, tools: [makeTool("qq_chats", 260)] }),
      defineExtension({ name: "cs.mind", namespace: { name: "mind", description: "Mind memory" }, tools: [makeTool("mind_remember", 440), makeTool("mind_profile", 520), makeTool("mind_people", 500)] }),
      defineExtension({ name: "cs.schedule", namespace: { name: "schedule", description: "Schedules" }, tools: [makeTool("schedule", 460), makeTool("schedule_control", 380)] }),
      defineExtension({ name: "cs.ops", namespace: { name: "runtime-ops", description: "Runtime ops" }, tools: [makeTool("ops_logs", 520), makeTool("ops_requests", 540), makeTool("ops_usage", 480), makeTool("ops_health", 280)] }),
      defineExtension({
        name: "cs.mcp.server.cua",
        namespace: { name: "cua", description: "" },
        tools: [
          makeTool("mcp_cua_list_spaces_998877665544", 310, true),
          makeTool("mcp_cua_list_tools_998877665544", 360, true),
          makeTool("mcp_cua_call_tool_998877665544", 430, true),
        ],
      }),
      defineExtension({
        name: "cs.mcp.server.atlas_docs",
        namespace: { name: "atlas_docs", description: "" },
        tools: Array.from({ length: 8 }, (_, idx) => makeTool(`mcp_atlas_docs_op_${idx}_112233445566`, 420 + idx * 40, true)),
      }),
    ];

    const callable = extensions.flatMap((ext) => ext.tools ?? []);
    const agent = { tools: [offeredTool], callable, extensions };
    const nonOffered = callable.filter((t) => t.name !== "sendIM");
    const nsByTool = new Map<string, string>();
    for (const ext of extensions) {
      for (const t of ext.tools ?? []) {
        const ns = t.namespace ?? ext.namespace;
        if (ns) nsByTool.set(t.name, ns.name);
      }
    }
    const rawCatalog: DiscoveryCatalog = {
      tools: nonOffered.map((t) => ({ ...declarationOfTool(t), namespace: nsByTool.get(t.name) })),
      namespaces: declaredNamespacesOf(extensions),
    };
    const totalCatalogCost = rawCatalog.tools.reduce((sum, t) => sum + codemodeToolBlockCost(t), 0);
    expect(totalCatalogCost).toBeGreaterThan(8000);

    const upstreamExpected = [
      offeredToolsLine([declarationOfTool(offeredTool)]),
      upstreamCodemodeSection(rawCatalog, CODEMODE_RANK_INLINE_BUDGET),
    ].filter(Boolean).join("\n");
    const coldRendered = renderRankedCodemodeForAgent(agent, CODEMODE_RANK_INLINE_BUDGET, {});
    expect(coldRendered).toBe(upstreamExpected);
    expect(sumRenderedToolBlockCosts(coldRendered)).toBeLessThanOrEqual(CODEMODE_RANK_INLINE_BUDGET);

    const coldNames = inlinedToolNames(coldRendered);
    expect(coldNames).not.toContain("edit");

    const hotWeights: Record<string, number> = {
      bash: 18.1179,
      edit: 18.1179,
      file_copy: 18.1179,
      mcp_cua_call_tool: 18.1179,
      mcp_cua_list_spaces: 18.1179,
      mcp_cua_list_tools: 18.1179,
      mind_remember: 18.1179,
      r2_list: 18.1179,
      read: 18.1179,
      schedule: 18.1179,
      write: 18.1179,
      ops_logs: 6,
    };

    const rankedRendered = renderRankedCodemodeForAgent(agent, CODEMODE_RANK_INLINE_BUDGET, hotWeights);
    expect(sumRenderedToolBlockCosts(rankedRendered)).toBeLessThanOrEqual(CODEMODE_RANK_INLINE_BUDGET);
    const rankedNames = inlinedToolNames(rankedRendered);
    for (const mustHave of [
      "read",
      "write",
      "edit",
      "bash",
      "r2_list",
      "file_copy",
      "mind_remember",
      "schedule",
      "mcp_cua_list_spaces_998877665544",
      "mcp_cua_list_tools_998877665544",
      "mcp_cua_call_tool_998877665544",
    ]) {
      expect(rankedNames).toContain(mustHave);
    }
    expect(rankedNames).not.toContain("mcp_manage");
    for (const ns of declaredNamespacesOf(extensions)) {
      expect(rankedRendered).toContain(`- ${ns.name}`);
    }

    const withNewMcpExtensions: Extension[] = [
      ...extensions,
      defineExtension({
        name: "cs.mcp.server.tickets",
        namespace: { name: "tickets", description: "" },
        tools: [
          makeTool("mcp_tickets_ticket_lookup_abcdef012345", 40, true),
          makeTool("mcp_tickets_ticket_heavy_abcdef012345", 650, true),
        ],
      }),
      defineExtension({
        name: "cs.mcp.server.oversized",
        namespace: { name: "oversized", description: "" },
        tools: [makeTool("mcp_oversized_huge_abcdef012345", 900, true)],
      }),
    ];
    const agentWithNewMcp = {
      tools: [offeredTool],
      callable: withNewMcpExtensions.flatMap((ext) => ext.tools ?? []),
      extensions: withNewMcpExtensions,
    };
    const newMcpRendered = renderRankedCodemodeForAgent(agentWithNewMcp, CODEMODE_RANK_INLINE_BUDGET, hotWeights);
    expect(sumRenderedToolBlockCosts(newMcpRendered)).toBeLessThanOrEqual(CODEMODE_RANK_INLINE_BUDGET);
    const newMcpNames = inlinedToolNames(newMcpRendered);
    expect(newMcpNames).toContain("mcp_tickets_ticket_lookup_abcdef012345");
    expect(newMcpNames).not.toContain("mcp_tickets_ticket_heavy_abcdef012345");
    expect(newMcpNames).not.toContain("mcp_oversized_huge_abcdef012345");

    const manyNewMcps: Extension[] = [
      ...extensions,
      ...["m1", "m2", "m3", "m4"].map((id) =>
        defineExtension({
          name: `cs.mcp.server.${id}`,
          namespace: { name: id, description: "" },
          tools: [makeTool(`mcp_${id}_ping_abcdef012345`, 280, true)],
        }),
      ),
    ];
    const manyMcpCatalog: DiscoveryCatalog = {
      tools: manyNewMcps
        .flatMap((ext) => (ext.tools ?? []).map((t) => ({ ...declarationOfTool(t), namespace: ext.namespace?.name })))
        .filter((t) => t.name !== "sendIM"),
      namespaces: declaredNamespacesOf(manyNewMcps),
    };
    const preCapCheck = selectRankedCodemodeTools(
      manyMcpCatalog,
      1800,
      hotWeights,
      new Set(["cua", "atlas_docs", "m1", "m2", "m3", "m4"]),
    );
    expect(preCapCheck.totalCost).toBeLessThanOrEqual(1800);
    const selectedNewCount = ["m1", "m2", "m3", "m4"].filter((id) =>
      preCapCheck.selected.has(`mcp_${id}_ping_abcdef012345`),
    ).length;
    expect(selectedNewCount).toBe(2);
    expect(preCapCheck.selected.has("mcp_m1_ping_abcdef012345")).toBe(true);
    expect(preCapCheck.selected.has("mcp_m2_ping_abcdef012345")).toBe(true);
    expect(preCapCheck.selected.has("mcp_m3_ping_abcdef012345")).toBe(false);
    expect(preCapCheck.selected.has("mcp_m4_ping_abcdef012345")).toBe(false);

    for (const budget of [0, 120, 450, 1500, 3000]) {
      const res = renderRankedCodemodeForAgent(agentWithNewMcp, budget, hotWeights);
      expect(sumRenderedToolBlockCosts(res)).toBeLessThanOrEqual(budget);
    }

    const withSleepExtensions: Extension[] = [
      ...extensions,
      defineExtension({
        name: "cs.sleep",
        namespace: { name: "runtime", description: "Durable codemode runtime utilities" },
        tools: [makeTool("sleep", 60, true)],
      }),
    ];
    const agentWithSleep = {
      tools: [offeredTool],
      callable: withSleepExtensions.flatMap((ext) => ext.tools ?? []),
      extensions: withSleepExtensions,
    };
    const sleepRendered = renderRankedCodemodeForAgent(agentWithSleep, CODEMODE_RANK_INLINE_BUDGET, hotWeights);
    expect(sumRenderedToolBlockCosts(sleepRendered)).toBeLessThanOrEqual(CODEMODE_RANK_INLINE_BUDGET);
    expect(inlinedToolNames(sleepRendered)).toContain("sleep");
    const coldSleepRendered = renderRankedCodemodeForAgent(agentWithSleep, CODEMODE_RANK_INLINE_BUDGET, {});
    expect(sumRenderedToolBlockCosts(coldSleepRendered)).toBeLessThanOrEqual(CODEMODE_RANK_INLINE_BUDGET);
    expect(inlinedToolNames(coldSleepRendered)).toContain("sleep");
    expect(inlinedToolNames(renderRankedCodemodeForAgent(agentWithSleep, 0, hotWeights))).not.toContain("sleep");
    expect(sumRenderedToolBlockCosts(renderRankedCodemodeForAgent(agentWithSleep, 10, hotWeights))).toBeLessThanOrEqual(10);
  });

  it("invokes onToolExecuted hook via wrapCodemodeApi only on non-error results, passes api/context, and swallows recording failures", async () => {
    const executed: Array<{ name: string; now: number; hasApi: boolean; hasCtx: boolean }> = [];
    const rawApi = {
      now: () => 123_456,
      executeTool: vi.fn(async (name: string) =>
        name === "fail_tool"
          ? { isError: true, output: [{ type: "text" as const, text: "denied" }] }
          : { output: [{ type: "text" as const, text: "ok" }] },
      ),
    } as unknown as ToolExecutionApi;
    const callCtx = {} as Context;
    const tracker: NestedImageTracker = { count: 0, tools: new Set() };
    const wrapped = wrapCodemodeApi(rawApi, tracker, async (name, now, apiArg, ctxArg) => {
      executed.push({ name, now, hasApi: apiArg === rawApi, hasCtx: ctxArg === callCtx });
      if (name === "throw_hook") throw new Error("sqlite_busy");
    });

    await wrapped.executeTool("mcp_cua_list_tools_0c65854e870f", {}, callCtx);
    await wrapped.executeTool("fail_tool", {}, callCtx);
    await expect(wrapped.executeTool("throw_hook", {}, callCtx)).resolves.toMatchObject({
      output: [{ type: "text", text: "ok" }],
    });
    expect(executed).toEqual([
      { name: "mcp_cua_list_tools_0c65854e870f", now: 123_456, hasApi: true, hasCtx: true },
      { name: "throw_hook", now: 123_456, hasApi: true, hasCtx: true },
    ]);
  });

  it("gates SubagentDO ranking strictly to owner non-sandboxed subagents, detects delegated MCP namespaces, and merges usage batches", async () => {
    expect(isOwnerTrustedSubagent({
      parent: "owner",
      trust: "trusted",
      identity: { turn: "message", as: { userId: "owner", nickname: "主人", owner: true } },
    })).toBe(true);
    expect(isOwnerTrustedSubagent({
      parent: "owner",
      domain: "autonomous",
      identity: { turn: "subagent", as: { userId: "owner", nickname: "定时", owner: true } },
    })).toBe(true);
    expect(isOwnerTrustedSubagent({
      parent: "owner",
      trust: "sandboxed",
      identity: { turn: "message", as: { userId: "10000001", nickname: "主人群聊", owner: true } },
    })).toBe(false);
    expect(isOwnerTrustedSubagent({
      parent: "owner",
      trust: "trusted",
      identity: { turn: "message", as: { userId: "10000003", nickname: "访客", owner: false } },
    })).toBe(false);
    expect(isOwnerTrustedSubagent({
      parent: "owner",
      domain: "external",
      identity: { turn: "message", as: { userId: "10000003", nickname: "访客", owner: true } },
    })).toBe(false);
    expect(isOwnerTrustedSubagent({
      parent: "group:200000001",
      trust: "trusted",
      identity: { turn: "message", as: { userId: "10000001", nickname: "主人", owner: true } },
    })).toBe(false);

    const subagentExtensions: Extension[] = [
      defineExtension({ name: "cs.subagent.mcp" }),
      defineExtension({ name: "cs.subagent.mcp.resources", tools: [makeTool("mcp_resources_list", 40, true)] }),
      defineExtension({
        name: "cs.subagent.mcp.tickets",
        namespace: { name: "tickets", description: "" },
        tools: [makeTool("mcp_tickets_ticket_lookup_abcdef012345", 40, true)],
      }),
      defineExtension({
        name: "cs.subagent.cua.android",
        namespace: { name: "android", description: "" },
        tools: [makeTool("android_get_screen_state", 40, true)],
      }),
      defineExtension({
        name: "cs.subagent.cua.desktop",
        namespace: { name: "desktop", description: "" },
        tools: [makeTool("desktop_get_desktop_state", 40, true)],
      }),
    ];
    expect([...dynamicMcpNamespacesOf(subagentExtensions)].sort()).toEqual(["android", "desktop", "tickets"]);
    expect([...dynamicMcpNamespacesOf([
      defineExtension({ name: "cs.cua.android", namespace: { name: "android", description: "" }, tools: [makeTool("android_tap", 40, true)] }),
      defineExtension({ name: "cs.cua.desktop", namespace: { name: "desktop", description: "" }, tools: [makeTool("desktop_click", 40, true)] }),
    ])].sort()).toEqual(["android", "desktop"]);
    expect(normalizeCodemodeToolKey("android_get_screen_state")).toBe("android_get_screen_state");
    expect(normalizeCodemodeToolKey("desktop_get_desktop_state")).toBe("desktop_get_desktop_state");

    expect(sanitizeCodemodeWeights({
      "mcp_cua_call_tool_0c65854e870f": 12.5,
      read: 8,
      zero: 0,
      neg: -3,
      nan: Number.NaN,
    })).toEqual({
      mcp_cua_call_tool: 12.5,
      read: 8,
    });

    expect(parseCodemodeWeightsJson(JSON.stringify({
      "mcp_cua_call_tool_0c65854e870f": 9.5,
      "mcp_cua_call_tool_998877665544": 12.5,
      read: 8,
    }))).toEqual({
      mcp_cua_call_tool: 12.5,
      read: 8,
    });

    const baseMessage: AgentMessage = {
      id: "agent:" + "a".repeat(64),
      from: "owner",
      to: "sub:owner:11111111-1111-4111-8111-111111111111",
      text: "follow-up",
      files: [],
      targetGeneration: 100,
    };
    expect(fingerprint({ ...baseMessage, codemodeWeights: { read: 6 } })).toBe(fingerprint(baseMessage));
    expect(fingerprint({ ...baseMessage, codemodeWeights: { read: 18.1179, bash: 4 } })).toBe(fingerprint(baseMessage));
    expect(fingerprint({ ...baseMessage, text: "different" })).not.toBe(fingerprint(baseMessage));

    const rows = new Map<string, { calls: number; externalCalls: number; lastUsedAt: number; updatedAt: number }>();
    const db = {
      run: async (sql: string, ...params: unknown[]) => {
        if (!sql.includes("INSERT INTO codemode_tool_usage")) return;
        const [key, pendingCalls, pendingExternalCalls, lastUsed, updated] = params as [string, number, number, number, number];
        const cur = rows.get(key);
        if (cur) {
          cur.calls += pendingCalls;
          cur.externalCalls += pendingExternalCalls;
          cur.lastUsedAt = Math.max(cur.lastUsedAt, lastUsed);
          cur.updatedAt = Math.max(cur.updatedAt, updated);
        } else {
          rows.set(key, {
            calls: pendingCalls,
            externalCalls: pendingExternalCalls,
            lastUsedAt: lastUsed,
            updatedAt: updated,
          });
        }
      },
    };
    await recordCodemodeToolUsageBatch(db, [
      { toolKey: "mcp_cua_call_tool_0c65854e870f", calls: 3, lastUsedAt: 100 },
      { toolKey: "mcp_cua_call_tool_998877665544", calls: 2, lastUsedAt: 250 },
      { toolKey: "r2_list", calls: 4, lastUsedAt: 180 },
      { toolKey: "", calls: 5, lastUsedAt: 100 },
      { toolKey: "bad_zero", calls: 0, lastUsedAt: 100 },
      { toolKey: "bad_neg", calls: -2, lastUsedAt: 100 },
    ], 500);
    await recordCodemodeToolUsageBatch(db, [{ toolKey: "ignored_nan_now", calls: 2, lastUsedAt: 100 }], Number.NaN);
    expect(rows.get("mcp_cua_call_tool")).toEqual({ calls: 5, externalCalls: 0, lastUsedAt: 250, updatedAt: 500 });
    expect(rows.get("r2_list")).toEqual({ calls: 4, externalCalls: 0, lastUsedAt: 180, updatedAt: 500 });
    expect(rows.has("bad_zero")).toBe(false);
    expect(rows.has("bad_neg")).toBe(false);
    expect(rows.has("ignored_nan_now")).toBe(false);

    const subBuf = new Map<string, { calls: number; lastUsedAt: number }>();
    const subDb = {
      run: async (sql: string, ...params: unknown[]) => {
        if (!sql.includes("INSERT INTO codemode_usage_buffer")) return;
        const [key, lastUsed] = params as [string, number];
        const cur = subBuf.get(key);
        if (cur) {
          cur.calls += 1;
          cur.lastUsedAt = Math.max(cur.lastUsedAt, lastUsed);
        } else {
          subBuf.set(key, { calls: 1, lastUsedAt: lastUsed });
        }
      },
    };
    await recordSubagentCodemodeUsage(subDb, "mcp_cua_list_tools_0c65854e870f", 900);
    await recordSubagentCodemodeUsage(subDb, "pi.codemode.internal", 900);
    await recordSubagentCodemodeUsage(subDb, "x".repeat(CODEMODE_MAX_KEY_CHARS + 1), 900);
    await recordSubagentCodemodeUsage(subDb, "read", Number.NaN);
    expect([...subBuf.entries()]).toEqual([["mcp_cua_list_tools", { calls: 1, lastUsedAt: 900 }]]);
  });

  it("caps external sandboxed usage at +2/day (13.3333 ceiling < 40), caps combined trusted+external at 6, sanitizes NaN/negative, and migrates 5-column SQLite tables", async () => {
    expect(CODEMODE_DAILY_CALL_CAP).toBe(6);
    expect(CODEMODE_EXTERNAL_DAILY_CALL_CAP).toBe(2);

    const day1Plan = computeCodemodeRankSettlement([
      { tool_key: "ext_spike", score: 0, pending_calls: 0, pending_external_calls: 50 },
      { tool_key: "combined_over", score: 0, pending_calls: 5, pending_external_calls: 5 },
      { tool_key: "combined_partial", score: 0, pending_calls: 3, pending_external_calls: 5 },
      { tool_key: "ext_nan_dropped", score: 0, pending_calls: 0, pending_external_calls: Number.NaN },
      { tool_key: "ext_neg_dropped", score: 0, pending_calls: 0, pending_external_calls: -7 },
      { tool_key: "ext_inf_dropped", score: 0, pending_calls: 0, pending_external_calls: Number.POSITIVE_INFINITY },
      { tool_key: "trusted_ok_ext_nan", score: 0, pending_calls: 2, pending_external_calls: Number.NaN },
      { tool_key: "trusted_neg_ext_frac", score: 0, pending_calls: -4, pending_external_calls: 1.9 },
    ], 1_760_000_000_000);

    expect(day1Plan.weights.ext_spike).toBe(2);
    expect(day1Plan.weights.combined_over).toBe(6);
    expect(day1Plan.weights.combined_partial).toBe(5);
    expect(day1Plan.weights.trusted_ok_ext_nan).toBe(2);
    expect(day1Plan.weights.trusted_neg_ext_frac).toBe(1);
    expect(day1Plan.deletes).toContain("ext_nan_dropped");
    expect(day1Plan.deletes).toContain("ext_neg_dropped");
    expect(day1Plan.deletes).toContain("ext_inf_dropped");

    const theoreticalExtCeiling =
      Math.round((CODEMODE_EXTERNAL_DAILY_CALL_CAP / (1 - 0.85)) * 10000) / 10000;
    const theoreticalOwnerCeiling =
      Math.round((CODEMODE_DAILY_CALL_CAP / (1 - 0.85)) * 10000) / 10000;
    expect(theoreticalExtCeiling).toBe(13.3333);
    expect(theoreticalOwnerCeiling).toBe(40);

    let extSteady = 0;
    let ownerSteady = 0;
    for (let day = 1; day <= 120; day++) {
      const settled = computeCodemodeRankSettlement([
        { tool_key: "ext_daily", score: extSteady, pending_calls: 0, pending_external_calls: 50 },
        { tool_key: "owner_daily", score: ownerSteady, pending_calls: 50, pending_external_calls: 0 },
      ], 1_760_000_000_000 + day * 86_400_000);
      extSteady = settled.weights.ext_daily!;
      ownerSteady = settled.weights.owner_daily!;
    }
    expect(extSteady).toBeLessThanOrEqual(13.3333);
    expect(extSteady).toBeCloseTo(13.3333, 3);
    expect(ownerSteady).toBeLessThanOrEqual(40);
    expect(ownerSteady).toBeCloseTo(40, 3);
    expect(extSteady).toBeLessThan(ownerSteady);

    const atCeiling = computeCodemodeRankSettlement([
      { tool_key: "ext_ceiling", score: 13.3333, pending_calls: 0, pending_external_calls: 50 },
      { tool_key: "owner_ceiling", score: 40, pending_calls: 50, pending_external_calls: 0 },
    ], 1_760_000_000_000);
    expect(atCeiling.weights.ext_ceiling).toBe(13.3333);
    expect(atCeiling.weights.owner_ceiling).toBe(40);

    const rawSqlite = new DatabaseSync(":memory:");
    const sqliteDb = new NodeSqliteDatabase(rawSqlite);
    try {
      await sqliteDb.exec(`
        CREATE TABLE codemode_tool_usage (
          tool_key TEXT PRIMARY KEY,
          score REAL NOT NULL DEFAULT 0,
          pending_calls INTEGER NOT NULL DEFAULT 0,
          last_used_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE codemode_rank_snapshot (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          weights_json TEXT NOT NULL,
          settled_at INTEGER NOT NULL
        );
        INSERT INTO codemode_tool_usage (tool_key, score, pending_calls, last_used_at, updated_at)
        VALUES ('legacy_owner_tool', 10, 4, 100, 100);
      `);

      await sqliteDb.exec(CODEMODE_RANK_SCHEMA);
      await migrateCodemodeRankSchema(sqliteDb);
      await migrateCodemodeRankSchema(sqliteDb);

      const cols = await sqliteDb.all<{ name: string }>("PRAGMA table_info(codemode_tool_usage)");
      expect(cols.map((c) => c.name)).toContain("pending_external_calls");

      const legacyRow = await sqliteDb.get<CodemodeUsageRow>(
        "SELECT tool_key, score, pending_calls, pending_external_calls, last_used_at, updated_at FROM codemode_tool_usage WHERE tool_key = 'legacy_owner_tool'",
      );
      expect(legacyRow).toEqual({
        tool_key: "legacy_owner_tool",
        score: 10,
        pending_calls: 4,
        pending_external_calls: 0,
        last_used_at: 100,
        updated_at: 100,
      });

      const dayNow = 1_761_000_000_000;
      for (let i = 0; i < 50; i++) {
        await recordCodemodeToolUsage(sqliteDb, "generate_image", dayNow + i, "external");
      }
      await recordCodemodeToolUsageBatch(sqliteDb, [{ toolKey: "legacy_owner_tool", calls: 5, lastUsedAt: dayNow + 60 }], dayNow + 60, "external");
      await recordCodemodeToolUsage(sqliteDb, "z_tie_trusted", dayNow + 200);
      await recordCodemodeToolUsage(sqliteDb, "a_tie_external", dayNow + 200, "external");

      for (let idx = 0; idx < CODEMODE_MAX_TRACKED_TOOLS - 3; idx++) {
        await recordCodemodeToolUsageBatch(
          sqliteDb,
          [{ toolKey: `filler_${String(idx).padStart(3, "0")}`, calls: 2, lastUsedAt: dayNow + 300 }],
          dayNow + 300,
          "external",
        );
      }

      const trackedKeys = new Set(
        (await sqliteDb.all<{ tool_key: string }>("SELECT tool_key FROM codemode_tool_usage")).map((r) => r.tool_key),
      );
      expect(trackedKeys.size).toBe(CODEMODE_MAX_TRACKED_TOOLS);
      expect(trackedKeys.has("z_tie_trusted")).toBe(true);
      expect(trackedKeys.has("a_tie_external")).toBe(false);

      const settled = await settleCodemodeRank(sqliteDb, dayNow + 86_400_000);
      expect(settled.weights.generate_image).toBe(2);
      expect(settled.weights.legacy_owner_tool).toBe(14.5);

      const afterSettle = await sqliteDb.all<CodemodeUsageRow>(
        "SELECT tool_key, score, pending_calls, pending_external_calls, last_used_at, updated_at FROM codemode_tool_usage WHERE tool_key IN ('generate_image', 'legacy_owner_tool') ORDER BY tool_key",
      );
      expect(afterSettle).toEqual([
        {
          tool_key: "generate_image",
          score: 2,
          pending_calls: 0,
          pending_external_calls: 0,
          last_used_at: dayNow + 49,
          updated_at: dayNow + 86_400_000,
        },
        {
          tool_key: "legacy_owner_tool",
          score: 14.5,
          pending_calls: 0,
          pending_external_calls: 0,
          last_used_at: dayNow + 60,
          updated_at: dayNow + 86_400_000,
        },
      ]);
    } finally {
      await sqliteDb.close();
    }
  });
});

describe("Durable sleep tool", () => {
  it("validates bounds, parks with ToolPark on fresh call, resumes with sleptMs on wake, and rejects denied callers", async () => {
    const ext = createSleepExtension({ allowed: async () => true });
    expect(ext.name).toBe("cs.sleep");
    expect(ext.namespace?.name).toBe("runtime");
    expect(ext.tools).toHaveLength(1);
    const tool = ext.tools![0]!;
    expect(tool.name).toBe("sleep");
    expect(tool.replay).toBe("safe");
    expect(tool.callers).toEqual(["tools"]);

    expect(Check(SleepParameters, { ms: SLEEP_MIN_MS })).toBe(true);
    expect(Check(SleepParameters, { ms: SLEEP_MAX_MS })).toBe(true);
    expect(Check(SleepParameters, { ms: SLEEP_MIN_MS - 1 })).toBe(false);
    expect(Check(SleepParameters, { ms: SLEEP_MAX_MS + 1 })).toBe(false);
    expect(Check(SleepParameters, { ms: 25.5 })).toBe(false);
    expect(Check(SleepParameters, { ms: 50, extra: true })).toBe(false);

    const ctx = {} as Context;
    const sleepTool = createSleepTool({ allowed: async () => true });
    const freshApi = {
      wake: undefined,
      checkpoint: undefined,
      now: () => 10_000,
    } as unknown as Parameters<typeof sleepTool.execute>[1];
    const parked = await sleepTool.execute({ ms: 250 }, freshApi, ctx);
    expect(parked).toEqual({
      kind: "sleep",
      until: 10_250,
      checkpoint: { requestedMs: 250, startedAt: 10_000, until: 10_250 },
    });
    expect("output" in parked).toBe(false);
    expect("structuredOutput" in parked).toBe(false);
    expect("isError" in parked).toBe(false);

    const wakeApi = {
      wake: { reason: "time" as const },
      checkpoint: { requestedMs: 250, startedAt: 10_000, until: 10_250 },
      now: () => 10_275,
    } as unknown as Parameters<typeof sleepTool.execute>[1];
    const resumed = await sleepTool.execute({ ms: 250 }, wakeApi, ctx);
    expect(resumed).toEqual({
      output: [{ type: "text", text: "slept 275ms" }],
      structuredOutput: { sleptMs: 275, until: 10_250 },
    });
    expect(Check(SleepOutputSchema, resumed.structuredOutput)).toBe(true);

    const deniedTool = createSleepTool({ allowed: async () => false });
    expect(await deniedTool.execute({ ms: 50 }, freshApi, ctx)).toEqual({
      isError: true,
      output: [{ type: "text", text: "denied" }],
    });
    expect(await deniedTool.execute({ ms: 50 }, wakeApi, ctx)).toEqual({
      isError: true,
      output: [{ type: "text", text: "denied" }],
    });
  });
});

describe("Cua space filter and continuation caller scope", () => {
  it("filters desktop and Android spaces with CuaSpaceFilter and preserves legacy array behavior", () => {
    const desktop = "direct:127.0.0.1:19201";
    expect(cuaSpacePermitted(desktop)).toBe(true);
    expect(cuaSpacePermitted("android:a")).toBe(true);

    expect(cuaSpacePermitted("android:a", ["android:a"])).toBe(true);
    expect(cuaSpacePermitted(desktop, ["android:a"])).toBe(false);

    const mixed = { spaces: ["android:a"], desktop: true };
    expect(cuaSpacePermitted(desktop, mixed)).toBe(true);
    expect(cuaSpacePermitted("android:a", mixed)).toBe(true);
    expect(cuaSpacePermitted("android:b", mixed)).toBe(false);

    const desktopOnly = { spaces: [], desktop: true };
    expect(cuaSpacePermitted(desktop, desktopOnly)).toBe(true);
    expect(cuaSpacePermitted("android:a", desktopOnly)).toBe(false);

    const androidOnly = { spaces: ["android:a"], desktop: false };
    expect(cuaSpacePermitted("android:a", androidOnly)).toBe(true);
    expect(cuaSpacePermitted(desktop, androidOnly)).toBe(false);

    const rawCards = {
      content: [{
        type: "text" as const,
        text: JSON.stringify([
          { id: desktop, name: "mbp", os: "macos", status: "ready" },
          { id: "android:a", name: "phone-a", os: "android", status: "ready" },
          { id: "android:b", name: "phone-b", os: "android", status: "ready" },
        ]),
      }],
    };
    expect(cuaCards(rawCards, mixed).map(c => c.id)).toEqual([desktop, "android:a"]);
    expect(cuaCards(rawCards, desktopOnly).map(c => c.id)).toEqual([desktop]);
    expect(cuaCards(rawCards, androidOnly).map(c => c.id)).toEqual(["android:a"]);

    expect(cuaQueryAllowed("list_spaces", {}, mixed)).toBe(true);
    expect(cuaQueryAllowed("space_bash", { space: desktop, command: "echo ok" }, mixed)).toBe(true);
    expect(cuaQueryAllowed("call_tool", { space: "android:a", service: "driver", tool: "android_get_screen_state" }, mixed)).toBe(true);
    expect(cuaQueryAllowed("call_tool", { space: "android:b", service: "driver", tool: "android_get_screen_state" }, mixed)).toBe(false);

    expect(cuaQueryAllowed("list_spaces", {}, desktopOnly)).toBe(true);
    expect(cuaQueryAllowed("space_bash", { space: desktop, command: "echo ok" }, desktopOnly)).toBe(true);
    expect(cuaQueryAllowed("call_tool", { space: "android:a", service: "driver", tool: "android_get_screen_state" }, desktopOnly)).toBe(false);

    expect(cuaQueryAllowed("call_tool", { space: "android:a", service: "driver", tool: "android_get_screen_state" }, androidOnly)).toBe(true);
    expect(cuaQueryAllowed("space_bash", { space: desktop, command: "echo ok" }, androidOnly)).toBe(false);

    expect(cuaQueryAllowed("list_spaces", {}, { spaces: [], desktop: false })).toBe(false);
    expect(cuaQueryAllowed("list_spaces", {}, [])).toBe(false);
  });

  it("isolates mcpCallerScope per continuationInputId", () => {
    const base: McpAuthority = { trust: "trusted", scope: "owner", actor: "10000001", generation: 1, replyChannel: "qq" };
    const contA: McpAuthority = { ...base, continuationInputId: "subagent-report:child:1" };
    const contB: McpAuthority = { ...base, continuationInputId: "subagent-report:child:2" };
    expect(mcpCallerScope(base, "owner")).toBe(mcpCallerScope({ ...base }, "owner"));
    expect(mcpCallerScope(contA, "owner")).not.toBe(mcpCallerScope(base, "owner"));
    expect(mcpCallerScope(contA, "owner")).not.toBe(mcpCallerScope(contB, "owner"));
  });
});
