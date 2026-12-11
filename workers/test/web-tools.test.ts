import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentSearchOption, hostedSearchSteps } from "../src/models";
import { DEEPSEEK_SPEC, withDeepSeekSearch } from "../src/models/providers/deepseek";
import { GOOGLE_SPEC } from "../src/models/providers/google";
import { fetchPage, HttpPageError } from "../src/tools/web-page";

afterEach(() => vi.restoreAllMocks());

function fakeWeb(pages: Record<string, () => Response>) {
  const requested: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const request = new Request(url, init);
    requested.push(request.url);
    expect(request.redirect).toBe("manual");
    const page = pages[request.url];
    if (!page) throw new Error(`network disabled in tests: ${request.url}`);
    return page();
  });
  return requested;
}
const redirect = (location: string) => () => new Response(null, { status: 302, headers: { Location: location } });
const html = (body: string) => () => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });

describe("web_page fetch", () => {
  it("blocks private hosts, checks redirect hops, extracts clean text/RSS, and preserves retry headers", async () => {
    const requested = fakeWeb({
      "https://a.example/start": redirect("/hop1"),
      "https://a.example/hop1": redirect("https://b.example/hop2"),
      "https://b.example/hop2": html("<title>终点</title><nav>菜单</nav><h1>标题</h1><p>第一段 &amp; <code>x</code></p><script>alert(1)</script>"),
      "https://a.example/private": redirect("http://169.254.169.254/latest/meta-data"),
      "https://a.example/loop": redirect("https://a.example/loop"),
      "https://a.example/big": () => new Response("x".repeat(4 * 1024 * 1024 + 1), { headers: { "Content-Type": "text/plain" } }),
      "https://a.example/limited": () => new Response("limited", { status: 429, headers: { "Retry-After": "120" } }),
      "https://a.example/rss": () => new Response("<rss><item>公告</item></rss>", { headers: { "Content-Type": "application/rss+xml" } }),
    });
    for (const u of ["http://127.0.0.1/", "http://[::1]/", "http://localhost:8080/", "http://nas.local/"]) {
      await expect(fetchPage(u, 8000)).rejects.toMatchObject({ code: "blocked_host" });
    }
    expect(await fetchPage("https://a.example/start", 8000)).toEqual({ title: "终点", text: "标题\n第一段 & x", truncated: false });
    await expect(fetchPage("https://a.example/private", 8000)).rejects.toMatchObject({ code: "blocked_host" });
    expect(requested).not.toContain("http://169.254.169.254/latest/meta-data");
    await expect(fetchPage("https://a.example/loop", 8000)).rejects.toMatchObject({ code: "too_many_redirects" });
    await expect(fetchPage("https://a.example/big", 8000)).rejects.toMatchObject({ code: "too_large" });
    await expect(fetchPage("https://a.example/limited", 8000)).rejects.toMatchObject({ code: "http_error", status: 429, retryAfterSeconds: 120 });
    expect(new HttpPageError(503, new Date(Date.now() + 60000).toUTCString()).retryAfterSeconds).toBeGreaterThanOrEqual(59);
    expect(await fetchPage("https://a.example/rss", 10)).toEqual({ title: "", text: "<rss><item", truncated: true });
  });
});

describe("DeepSeek 服务端搜索", () => {
  const provider = deepseekProvider(), transport = withDeepSeekSearch(provider, openAIResponsesApi());
  const context = normalizeContext({ messages: [{ role: "user", content: "查官方文档", timestamp: 1 }],
    tools: [{ name: "send_message", description: "发送消息", parameters: { type: "object", properties: {} } }] });

  it.each(provider.getModels())("$id 在同一次模型请求中声明联网和普通工具", async model => {
    let request: Request | undefined;
    const result = await transport.streamSimple(model, context, { ...agentSearchOption, apiKey: "test",
      fetch: async (url, init) => {
        request = new Request(url, init);
        return new Response("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } }) + "\n\n", { headers: { "content-type": "text/event-stream" } });
      } }).result();
    expect(result.stopReason).toBe("stop");
    expect(request?.url).toBe("https://api.deepseek.com/responses");
    const body = await request!.json<{ tools: { type: string; name?: string }[] }>();
    expect(body.tools.map(t => t.name ?? t.type)).toEqual(["send_message", model.id === "deepseek-flash" ? "deepseek_web_search" : "web_search"]);
  });

  it("截断后保留诊断，续轮按原顺序回传已完成搜索及来源，普通请求走 Chat Completions", async () => {
    const model = provider.getModels()[0]!;
    const first = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "文档" } };
    const sources = [{ url: "https://example.org/doc" }];
    const text = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "查到第一份" }] };
    const events = [
      ...[first, text].map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
      { type: "response.output_item.added", output_index: 2, item: { ...first, id: "ws_2", status: "searching" } },
      { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ ...first, action: { sources } }, text, { ...first, id: "ws_2", status: "searching" }] } },
    ];
    const sse = (d: unknown[]) => new Response(d.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""), { headers: { "Content-Type": "text/event-stream" } });
    const answer = await transport.streamSimple(model, context, { ...agentSearchOption, apiKey: "test", fetch: async () => sse(events) }).result();
    expect(answer.stopReason).toBe("length");
    expect(hostedSearchSteps(answer).map(s => s.item.id)).toEqual(["ws_1", "ws_2"]);
    let input: { id?: string }[] = [];
    await transport.streamSimple(model, normalizeContext({ messages: [...context.messages, answer, { role: "user", content: "继续", timestamp: 2 }] }), {
      ...agentSearchOption, apiKey: "test", fetch: async (url, init) => { input = (await new Request(url, init).json<{ input: typeof input }>()).input; return sse([{ type: "response.completed", response: { status: "completed", output: [] } }]); },
    }).result();
    expect(input.filter(i => i.id).map(i => i.id)).toEqual(["ws_1", "msg_1"]);
  });

  it("wires injected fetch into DeepSeek and Google provider streams for ModelAlarm isolation", async () => {
    const requested: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error("unexpected global fetch: " + String(url));
    });
    const customFetch: typeof globalThis.fetch = async (url, init) => {
      const req = new Request(url, init);
      requested.push(req.url);
      if (req.url.includes("generativelanguage.googleapis.com")) {
        return new Response("data: " + JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
      }
      if (req.url.endsWith("/responses")) {
        return new Response("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("data: " + JSON.stringify({ id: "1", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
    };

    const ds = DEEPSEEK_SPEC.create({ fetch: customFetch });
    const dsModel = ds.getModels()[0]!;
    await ds.streamSimple(dsModel, context, { apiKey: "test" }).result();
    await ds.streamSimple(dsModel, context, { ...agentSearchOption, apiKey: "test" }).result();

    const gg = GOOGLE_SPEC.create({ fetch: customFetch });
    const ggModel = gg.getModels()[0]!;
    await gg.streamSimple(ggModel, context, { apiKey: "test" }).result();
    await gg.streamSimple(ggModel, context, { ...agentSearchOption, apiKey: "test" }).result();

    expect(requested).toHaveLength(4);
    expect(requested[0]).toBe("https://api.deepseek.com/chat/completions");
    expect(requested[1]).toBe("https://api.deepseek.com/responses");
    expect(requested[2]).toContain("generativelanguage.googleapis.com");
    expect(requested[3]).toContain("generativelanguage.googleapis.com");
  });
});
