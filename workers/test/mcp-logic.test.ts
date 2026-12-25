import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANDROID_CAPABILITIES, androidCapability, arcServerConfig, arcServerId, arcSpaceFromServerId, CUA_ANDROID_BASE_TOOLS, normalizeAndroidSpace, virtualCuaServer } from "../src/cua/android";
import { DEFAULT_MCP_LIMITS, MCP_CONFIG, parseMcpConfig, toolNames } from "../src/mcp/config";
import { compileMcpSchema, convertMcpResult, cuaMcpInstructions, makeCatalog } from "../src/mcp/schema";
import { boundedFetch } from "../src/mcp/transport";
import { AGENT_PEER_TOKEN_PATTERN, cleanAgentPeerName, generateAgentPeerToken, peerMcpConfigSnippet } from "../src/mcp/peers";
import { redactInPlace } from "../src/shared/redact";
import { externalScopeOf, isExternalUntrustedRow, isInboundPeer, isOwnerDirectMessage, isSandboxedPeer, isTrustedPeer, isWebAdmin, parsePeerMeta, profileOf } from "../src/thread/model";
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
      expect(text).toContain("android_get_screen_state(annotate:true)");
      expect(text).toContain("android_get_screen_state(include_screenshot:true)");
      expect(text).toContain("image(block)");
      expect(text).toContain("sendIM.attachments");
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
    expect(CUA_ANDROID_BASE_TOOLS.map(t => t.name)).toEqual(["list_spaces", "list_tools", "call_tool"]);
    expect(virtualCuaServer("android", "https://agent.example.test").tools.readOnly).toEqual(["list_spaces", "list_tools"]);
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
