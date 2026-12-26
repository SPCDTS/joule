import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Context } from "@earendil-works/chord/context";
import type { CodemodeResult, CodemodeRun, CodemodeRunOptions, CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countImageBlocks,
  scrubImageText,
  scrubImageValue,
  transformCodemodeResult,
  wrapCodemodeApi,
  wrapCodemodeSandbox,
  type NestedImageTracker,
} from "../src/codemode-guard";
import { ANDROID_CAPABILITIES, androidCapability, arcServerConfig, arcServerId, arcSpaceFromServerId, CUA_ANDROID_BASE_TOOLS, normalizeAndroidSpace, virtualCuaServer } from "../src/cua/android";
import { DEFAULT_MCP_LIMITS, MCP_CONFIG, parseMcpConfig, toolNames } from "../src/mcp/config";
import { compileMcpSchema, convertMcpResult, cuaMcpInstructions, makeCatalog } from "../src/mcp/schema";
import { boundedFetch } from "../src/mcp/transport";
import { AGENT_PEER_TOKEN_PATTERN, cleanAgentPeerName, generateAgentPeerToken, peerMcpConfigSnippet } from "../src/mcp/peers";
import { redactInPlace } from "../src/shared/redact";
import { externalScopeOf, isExternalUntrustedRow, isInboundPeer, isOwnerDirectMessage, isSandboxedPeer, isTrustedPeer, isWebAdmin, parsePeerMeta, profileOf } from "../src/thread/model";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
