import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { JsonObject } from "@earendil-works/pi-durable";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { expect, vi } from "vitest";
import { threadView as adminThreadView } from "../src/admin/read-views";
import type { Env } from "../src/env";
import { GitHubConnections } from "../src/github/connections";
import { GitHubInbox } from "../src/github/inbox";
import worker from "../src/index";
import { isMemoryExtractPrompt } from "../src/memory/extractor";
import { isOutboundPrivacyGuardPrompt } from "../src/mind/privacy-guard";
import * as models from "../src/models";
import { inboundKey, normalizeMessage, type InboundInput } from "../src/policy";
import { relativeSandboxPath, type SandboxClient } from "../src/sandbox/client";
import { sha256Hex } from "../src/shared/hash";
import type { SubagentView } from "../src/subagent/parent";
import { ThreadDO } from "../src/thread";

export const TOKEN = "test-admin-only";
export const TEST_GROUP = "group:200000001";
export const FIXED_CHILD_ID = "11111111-1111-4111-8111-111111111111";
export const TEST_STORE_KEY = "01".repeat(32);
export const ACCESS = "synthetic-access-token";
export const REFRESH = "synthetic-refresh-token";
export const issuer = "https://auth.example.test";
export const callback = `${env.PUBLIC_ORIGIN}/mcp/oauth/callback`;
export const chosenRepository = [{ installationId: 456, repositoryId: 42 }];

export const sampleTools: Tool[] = [
  { name: "notion-search", description: "搜索资料", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } },
  { name: "notion-fetch", inputSchema: { type: "object", properties: {} } },
  { name: "notion-create-pages", inputSchema: { type: "object", properties: { bad: { type: "string", secretKeyword: true } } } },
  { name: "not-allowed", inputSchema: { type: "object" } },
];

export function event(messageId: number, text = "你好", userId = 10000003, groupId?: number, mention = false) {
  const message = [{ type: "text", data: { text } }];
  return {
    post_type: "message",
    message_type: groupId ? "group" : "private",
    self_id: 10000000,
    user_id: userId,
    message_id: messageId,
    time: 1700000000 + messageId,
    sender: { nickname: `成员${userId}` },
    group_id: groupId,
    message: mention ? [{ type: "at", data: { qq: "10000000" } }, ...message] : message,
  };
}

export function input(messageId: number, text = "你好", userId = 10000003, groupId?: number, mention = false): InboundInput {
  const value = normalizeMessage(event(messageId, text, userId, groupId, mention));
  if (!value) throw new Error("invalid fixture");
  return value;
}

const Action = Type.Object({
  action: Type.String(),
  echo: Type.String(),
  params: Type.Object({
    user_id: Type.Optional(Type.String()),
    group_id: Type.Optional(Type.String()),
    message: Type.Optional(Type.Array(Type.Object({
      type: Type.String(),
      data: Type.Object({ text: Type.Optional(Type.String()), qq: Type.Optional(Type.String()) }),
    }))),
  }),
});

export function reply(socket: WebSocket, echo: string, messageId = 90000001) {
  socket.send(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: messageId }, echo }));
}

export async function connect(sockets: WebSocket[], groupNames = true) {
  const response = await SELF.fetch("https://test/onebot", { headers: { Upgrade: "websocket", Authorization: "Bearer t" } });
  if (!response.webSocket) throw new Error("missing websocket");
  const socket = response.webSocket;
  socket.accept();
  sockets.push(socket);
  const frames: unknown[] = [];
  socket.addEventListener("message", ev => {
    const frame: unknown = JSON.parse(String(ev.data));
    frames.push(frame);
    if (groupNames && Check(Action, frame) && frame.action === "get_group_info") {
      socket.send(JSON.stringify({ status: "ok", retcode: 0, data: { group_name: "测试群" }, echo: frame.echo }));
    }
  });
  return { socket, frames };
}

export async function action(frames: unknown[], index = 0, name = "send_group_msg") {
  const matching = () => frames.filter(frame => Check(Action, frame) && frame.action === name);
  await expect.poll(() => matching().length, { timeout: 5000 }).toBeGreaterThan(index);
  const frame = matching()[index];
  if (!Check(Action, frame)) throw new Error("invalid action");
  return frame;
}

export async function sendPrivate(text: string, userId = "10000003") {
  const id = `legacy:${crypto.randomUUID()}`;
  const receipt = await env.BRIDGE.getByName("napcat").systemDeliver({
    id, operationAt: Date.now(), runId: id, target: { kind: "private", userId }, text,
  });
  if (receipt.state !== "sent" || !receipt.messageId) {
    throw new Error(receipt.error ?? (receipt.state === "queued" ? "channel_down" : `onebot_${receipt.state}: API 结果不确定，请先核实，不要重试`));
  }
  return { message_id: receipt.messageId };
}

export function adminHealth() {
  return worker.fetch(new Request("https://test/admin/health", { headers: { Authorization: "Bearer test-health" } }), { ...env, ADMIN_TOKEN: "test-health" });
}

export const threadView = (threadName: string) => adminThreadView(env, threadName);

export function extractTurnContextSection(text: string, key: string): string {
  const sep = text.lastIndexOf("\n\n<turn-context>\n");
  const block = sep >= 0 ? text.slice(sep + 2) : text.startsWith("<turn-context>\n") ? text : "";
  if (!block) return "";
  const match = new RegExp(`<${key}>\\n([\\s\\S]*?)\\n</${key}>`).exec(block);
  return match?.[1] ?? "";
}

export function threadWithBindings(host: Pick<DurableObject, "alarm">, state: DurableObjectState, bindings: Env): ThreadDO {
  const instance = new ThreadDO(state, bindings);
  vi.spyOn(host, "alarm").mockImplementation(() => instance.alarm());
  return instance;
}

export async function seedThreadInput(scope: string, user = 10000001, n = 1, turnId = "test-turn") {
  await runInDurableObject(env.THREAD.getByName(scope), async (instance, state) => {
    await (instance as unknown as { queueInput(i: InboundInput): Promise<unknown> }).queueInput(input(n, "local", user, scope === TEST_GROUP ? 200000001 : undefined));
    state.storage.sql.exec("UPDATE inbound SET turn_id=?,status='done'", turnId);
    await state.storage.deleteAlarm();
  });
}

export async function createSubagentFixture(
  parent = "owner",
  options: { cid?: string; coding?: boolean; endedAt?: number; withSource?: boolean } = {},
) {
  const cid = options.cid ?? crypto.randomUUID();
  const withSource = options.withSource ?? true;
  await seedThreadInput(parent, 10000001, 1);
  const identity = { turn: "message", as: { userId: "10000001", nickname: "", owner: true } };
  const origin = {
    generation: 0,
    target: parent === TEST_GROUP ? { kind: "group", groupId: "200000001" } : { kind: "private", userId: "10000001" },
    selfId: "99999999",
    scopeName: "",
    ...(withSource ? { sourceInputId: inboundKey(input(1, "local", 10000001, parent === TEST_GROUP ? 200000001 : undefined)) } : {}),
    capabilities: { coding: options.coding ?? parent === "owner" },
  };
  await runInDurableObject(env.THREAD.getByName(parent), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO subagents(id,task,created_at,status,identity_json,origin_json,timeout_ms,deadline) VALUES(?,'test',?,'done',?,?,0,0)",
      cid, Date.now(), JSON.stringify(identity), JSON.stringify(origin),
    );
  });
  const address = "sub:" + parent + ":" + cid;
  await env.SUBAGENT.getByName(address).start({ parent, id: cid, task: "test", identity, model: { provider: "faux", id: "test" } } as Parameters<ReturnType<typeof env.SUBAGENT.getByName>["start"]>[0]);
  await runInDurableObject(env.SUBAGENT.getByName(address), async (_instance, state) => {
    const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key='subagent'").one().value);
    const nextMeta = { ...meta, status: "done", ...(options.endedAt !== undefined ? { endedAt: options.endedAt } : {}) };
    state.storage.sql.exec("UPDATE meta SET value=? WHERE key='subagent'", JSON.stringify(nextMeta));
    state.storage.sql.exec("DELETE FROM inbox");
    await state.storage.deleteAlarm();
  });
  return { cid, address, identity, origin };
}

export type Step = { tool: string; args: JsonObject; progress?: string; after?: Promise<void> } | { text: string; after?: Promise<void> } | "hang" | ((outputs: string[]) => Step);
export type Seen = { tools: string[]; user: string; identity: string; sections: Record<string, string | undefined> };

export function twoModels(parentSteps: Step[], childSteps: Step[]) {
  const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
  const seen = { parent: [] as Seen[], child: [] as Seen[] }, outputs = { parent: [] as string[], child: [] as string[] };
  const captured = new Set<string>();
  const respond: FauxResponseFactory = async (transcript, options) => {
    faux.setResponses([respond]);
    if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isMemoryExtractPrompt(m.content))) return fauxAssistantMessage("[]");
    if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isOutboundPrivacyGuardPrompt(m.content))) return fauxAssistantMessage('{"allow":true}');
    let role: "parent" | "child" = "parent";
    const tools = new Set<string>(), sections: Record<string, string | undefined> = {};
    for (const m of transcript.messages) {
      if (m.role !== "system") continue;
      if (m.sections) Object.assign(sections, m.sections);
      if (m.sections?.subagent) role = "child";
      for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
      for (const t of m.toolsAdded ?? []) tools.add(t.name);
    }
    for (const m of transcript.messages) if (m.role === "toolResult" && !captured.has(m.toolCallId)) {
      captured.add(m.toolCallId);
      outputs[role].push(m.content.filter(b => b.type === "text").map(b => b.text).join(""));
    }
    const user = transcript.messages.findLast(m => m.role === "user");
    const userText = typeof user?.content === "string" ? user.content : user?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "";
    seen[role].push({ tools: [...tools], identity: extractTurnContextSection(userText, "turn-identity"), sections, user: userText });
    const last = transcript.messages.findLast(m => m.role !== "system")?.role;
    let step = last === "user" || last === "toolResult" ? (role === "parent" ? parentSteps : childSteps).shift() : undefined;
    while (typeof step === "function") step = step(outputs[role]);
    if (step === "hang") {
      return new Promise((_resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) reject(new Error("aborted"));
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    if (step) await step.after;
    if (step && "tool" in step) return fauxAssistantMessage([...(step.progress ? [{ type: "text" as const, text: step.progress }] : []), fauxToolCall(step.tool, step.args)], { stopReason: "toolUse" });
    if (step) return fauxAssistantMessage(step.text);
    return fauxAssistantMessage("done");
  };
  faux.setResponses([respond]);
  vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
    const registry = createModels({ credentials });
    registry.setProvider(faux.provider);
    return registry;
  });
  return { seen, outputs };
}

export const thread = (key: string) => env.THREAD.getByName(key);
export const child = (key: string, id: string) => env.SUBAGENT.getByName(`sub:${key}:${id}`);
export const rows = <T>(key: string, query: string, ...args: (string | number)[]) =>
  runInDurableObject(thread(key), (_instance, state) => state.storage.sql.exec<T & Record<string, SqlStorageValue>>(query, ...args).toArray() as T[]);
export const spawn = (task: string, extra: JsonObject = {}): Step => ({ tool: "subagent", args: { action: "spawn", task, ...extra } });
export const idOf = (output: string | undefined) => /子 agent ([0-9a-f-]{36})/.exec(output ?? "")?.[1] ?? "";

export async function onlySubagent(key: string): Promise<SubagentView> {
  const list = await threadView(key).subagentList();
  expect(list).toHaveLength(1);
  return list[0]!;
}

export async function reports(key: string, count: number) {
  await vi.waitFor(async () => expect(await rows(key, "SELECT 1 FROM inbound WHERE kind = 'subagent' AND status = 'done'")).toHaveLength(count), { timeout: 10_000 });
  return rows<{ message_id: string; text: string; turn_id: string; user_id: string }>(key, "SELECT * FROM inbound WHERE kind = 'subagent' ORDER BY rowid");
}

export function gate() {
  let open = () => {};
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

export function admin(method: string, path: string, token: string | null = TOKEN) {
  return worker.fetch(new Request(`https://test${path}`, { method, headers: token === null ? {} : { Authorization: `Bearer ${token}` } }), { ...env, ADMIN_TOKEN: TOKEN });
}

export async function adminStatus(method: string, path: string, token: string | null = TOKEN): Promise<number> {
  const response = await admin(method, path, token);
  await response.text();
  return response.status;
}

export async function seedPublishSkill(workspace = "owner") {
  const body = "---\nname: example\ndescription: 测试技能发布\n---\n读取 sources.md。";
  const sources = "中文来源说明";
  const bodyBytes = new TextEncoder().encode(body), sourcesBytes = new TextEncoder().encode(sources);
  const files = [
    { path: "SKILL.md", bytes: bodyBytes.byteLength, sha256: sha256Hex(bodyBytes), text: body },
    { path: "sources.md", bytes: sourcesBytes.byteLength, sha256: sha256Hex(sourcesBytes), text: sources },
  ];
  const packageHash = sha256Hex(new TextEncoder().encode(files.map(f => `${f.path}:${f.sha256}`).join("\n")));
  const sandbox = env.SANDBOX.getByName(workspace);
  await sandbox.writeObject("r2://skills/example/sources.md", sourcesBytes);
  await runInDurableObject(sandbox, instance => {
    const deps = (instance as unknown as { workspace: { deps: Record<string, unknown> } }).workspace.deps;
    Object.assign(deps, {
      runtimeReady: () => true,
      resetRuntime: async () => false,
      layerfsConfig: async () => ({ storeKey: "0".repeat(32), endpoint: "https://test", token: "tok", project: "workspace", branch: "work", expiresAt: Date.now() + 3_600_000 }),
    });
    const rt = deps.runtime as Record<string, unknown>;
    rt.readSkillDir = async () => ({ packageHash, files });
    rt.layerfsMount = async () => ({ mounted: true, path: "/workspace" });
    rt.layerfsUnmount = async () => ({ unmounted: true });
  });
  return { packageHash, files };
}

type Mail = { id: string; from: string; subject: string; snippet: string; labels: string[]; body?: string };
export function fakeGoogle() {
  const state = {
    historyId: 100, history: [] as { id: number; messages: string[] }[], mail: new Map<string, Mail>(),
    historyStatus: 200, failGmail: false, pageSize: 100, sends: 0, tokenRequests: 0, watches: 0, jwks: undefined as unknown,
    requests: [] as string[], missing: new Set<string>(),
  };
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (inReq, init) => {
    const request = new Request(inReq, init), url = new URL(request.url);
    state.requests.push(`${request.method} ${url.href}`);
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return Response.json(state.jwks);
    if (url.href === "https://oauth2.googleapis.com/token") { state.tokenRequests++; return Response.json({ access_token: "synthetic-gmail-access", expires_in: 3600 }); }
    if (url.origin !== "https://gmail.googleapis.com") throw new Error("unexpected_test_destination");
    if (request.headers.get("Authorization") !== "Bearer synthetic-gmail-access") return new Response(null, { status: 401 });
    if (state.failGmail) return new Response("synthetic-upstream-detail", { status: 503 });
    const p = url.pathname.replace("/gmail/v1/users/me/", "");
    if (p === "profile") return Response.json({ historyId: String(state.historyId) });
    if (p === "watch") { state.watches++; return Response.json({ historyId: String(state.historyId), expiration: String(Date.now() + 7 * 86_400_000) }); }
    if (p === "history") {
      if (state.historyStatus !== 200) return new Response(null, { status: state.historyStatus });
      const start = Number(url.searchParams.get("startHistoryId")), offset = Number(url.searchParams.get("pageToken") ?? 0);
      const records = state.history.filter(r => r.id > start), page = records.slice(offset, offset + state.pageSize);
      return Response.json({ historyId: String(state.historyId), history: page.map(r => ({ id: String(r.id), messagesAdded: r.messages.map(id => ({ message: { id } })) })), ...(offset + state.pageSize < records.length ? { nextPageToken: String(offset + state.pageSize) } : {}) });
    }
    if (p === "messages" && request.method === "GET") {
      return Response.json({ messages: [...state.mail.values()].slice(0, Number(url.searchParams.get("maxResults"))).map(m => ({ id: m.id, threadId: "thread-" + m.id })) });
    }
    if (p === "messages/send") { state.sends++; return Response.json({ id: `sent-${state.sends}`, threadId: "thread-sent" }); }
    const id = /^messages\/([^/]+)$/.exec(p)?.[1], mail = id ? state.mail.get(id) : undefined;
    if (!id || !mail || state.missing.has(id)) return new Response(null, { status: 404 });
    const headers = [{ name: "From", value: mail.from }, { name: "Subject", value: mail.subject }, { name: "Date", value: "Tue, 27 Oct 2026 08:18:00 +0000" }, { name: "Message-ID", value: `<${id}@mail.test>` }];
    return Response.json({ id, threadId: "thread-" + id, snippet: mail.snippet, labelIds: mail.labels, internalDate: "1793089080000",
      payload: { mimeType: "multipart/mixed", headers, parts: [
        { mimeType: "text/plain", body: { data: Buffer.from(mail.body ?? "正文", "utf8").toString("base64url") } },
        { mimeType: "application/pdf", filename: "report.pdf", body: { attachmentId: "att", size: 2048 } },
      ] } });
  });
  function addMail(id: string, mail: Partial<Omit<Mail, "id">> = {}, record = true) {
    state.mail.set(id, { id, from: "Alice <alice@example.test>", subject: "主题 " + id, snippet: "摘要 " + id, labels: ["INBOX"], ...mail });
    state.historyId += 1;
    if (record) state.history.push({ id: state.historyId, messages: [id] });
  }
  return { state, spy, addMail };
}

export function eventsSql<T>(query: string, ...args: unknown[]): Promise<T[]> {
  return runInDurableObject(env.EVENTS.getByName("main"), (_instance, state) => state.storage.sql.exec<T & Record<string, SqlStorageValue>>(query, ...args).toArray());
}

export function scriptedModel(steps: { name: string; args: JsonObject }[]) {
  const faux = fauxProvider({ models: [{ id: "test" }], tokensPerSecond: Infinity });
  const requests: { tools: string[]; user: string; sections: Record<string, string | null>; rawMessages: string }[] = [], outputs: string[] = [];
  const pendingCalls = new Set<string>();
  const respond: FauxResponseFactory = transcript => {
    faux.setResponses([respond]);
    if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isMemoryExtractPrompt(m.content))) return fauxAssistantMessage("[]");
    if (transcript.messages.some(m => m.role === "user" && typeof m.content === "string" && isOutboundPrivacyGuardPrompt(m.content))) return fauxAssistantMessage('{"allow":true}');
    const tools = new Set<string>(), sections: Record<string, string | null> = {};
    for (const m of transcript.messages) if (m.role === "system") {
      Object.assign(sections, m.sections);
      for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
      for (const t of m.toolsAdded ?? []) tools.add(t.name);
    }
    const user = transcript.messages.findLast(m => m.role === "user");
    const rawMessages = JSON.stringify(transcript.messages.filter(m => m.role !== "system"));
    requests.push({ tools: [...tools], sections, rawMessages, user: typeof user?.content === "string" ? user.content : user?.content.map(b => b.type === "text" ? b.text : "").join("") ?? "" });
    for (const m of transcript.messages) if (m.role === "toolResult" && pendingCalls.delete(m.toolCallId)) {
      outputs.push(m.content.filter(b => b.type === "text").map(b => b.text).join(""));
    }
    const latest = transcript.messages.findLast(m => m.role !== "system");
    if (latest?.role === "user" || latest?.role === "toolResult") {
      const next = steps.shift();
      if (next?.name) { const call = fauxToolCall(next.name, next.args); pendingCalls.add(call.id); return fauxAssistantMessage(call, { stopReason: "toolUse" }); }
    }
    return fauxAssistantMessage("done");
  };
  faux.setResponses([respond]);
  vi.spyOn(models, "openModels").mockImplementation((_env, credentials) => {
    const registry = createModels({ credentials });
    registry.setProvider(faux.provider);
    return registry;
  });
  return { requests, outputs, steps };
}

const Rpc = Type.Object({ id: Type.Optional(Type.Union([Type.Number(), Type.String()])), method: Type.String(), params: Type.Optional(Type.Record(Type.String(), Type.Unknown())) });
export function fakeRemote(endpoint = "https://mcp.notion.com/mcp") {
  const requests: { url: string; method: string; body: string; headers: Headers; redirect: string }[] = [];
  const state = {
    resources: [{ uri: "notion://docs/start", name: "起步资料" }, { uri: "notion://private/hidden", name: "未授权" }],
    resourceBlob: undefined as { blob: string; mimeType: string } | undefined,
    templates: [{ uriTemplate: "notion://docs/{page}", name: "文档" }], resourceReads: 0,
    tools: structuredClone(sampleTools), refreshes: 0, calls: 0, initializations: 0, pages: 0,
    tokenStatus: 200, tokenError: "invalid_grant", expires: 3600, cimd: true,
    tokenEndpoint: `${issuer}/token`, resourceIssuer: issuer, failCalls: false, failPage: false,
    toolResult: undefined as CallToolResult | undefined,
    beforeResourceRead: undefined as (() => Promise<void>) | undefined,
    beforeCall: undefined as (() => Promise<void>) | undefined,
  };
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (inReq, init) => {
    const request = new Request(inReq, init), url = new URL(request.url), body = new TextDecoder().decode(await request.arrayBuffer());
    requests.push({ url: request.url, method: request.method, body, headers: request.headers, redirect: request.redirect });
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return Response.json({ resource: endpoint, authorization_servers: [state.resourceIssuer] });
    if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) return Response.json({
      issuer: state.resourceIssuer, authorization_endpoint: `${state.resourceIssuer}/authorize`, token_endpoint: state.tokenEndpoint,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: state.cimd, token_endpoint_auth_methods_supported: ["none"],
    });
    if (url.href === `${issuer}/token`) {
      const form = new URLSearchParams(body), refreshing = form.get("grant_type") === "refresh_token";
      if (refreshing) state.refreshes++;
      if (state.tokenStatus !== 200) return Response.json({ error: state.tokenError, error_description: "untrusted-token-response" }, { status: state.tokenStatus });
      return Response.json({ token_type: "Bearer", access_token: refreshing ? `${ACCESS}-refreshed` : ACCESS, ...(refreshing ? {} : { refresh_token: REFRESH }), scope: "default", expires_in: state.expires });
    }
    if (url.href === endpoint) {
      if (request.method === "GET") return new Response(null, { status: 405 });
      if (request.method === "DELETE") return new Response(null, { status: 202 });
      const rpc: unknown = JSON.parse(body);
      if (!Check(Rpc, rpc)) throw new Error("bad_test_rpc");
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      if (rpc.method === "initialize") { state.initializations++; result = { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: { listChanged: true }, resources: {} }, serverInfo: { name: "fixture", version: "1" } }; }
      else if (rpc.method === "tools/list") {
        state.pages++;
        if (state.failPage && rpc.params?.cursor) return new Response("synthetic-private-body", { status: 500 });
        result = rpc.params?.cursor ? { tools: state.tools.slice(2) } : { tools: state.tools.slice(0, 2), nextCursor: "page2" };
      } else if (rpc.method === "resources/list") result = { resources: state.resources };
      else if (rpc.method === "resources/templates/list") result = { resourceTemplates: state.templates };
      else if (rpc.method === "resources/read") { state.resourceReads++; await state.beforeResourceRead?.(); result = { contents: [{ uri: rpc.params?.uri, ...(state.resourceBlob ?? { mimeType: "text/plain", text: "合成文档正文" }) }] }; }
      else if (rpc.method === "tools/call") {
        state.calls++; await state.beforeCall?.();
        if (state.failCalls) throw new Error("synthetic-network-detail");
        result = state.toolResult ?? { content: [{ type: "text", text: "service-result:" + JSON.stringify(rpc.params?.arguments) }, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] };
      } else throw new Error("unexpected_test_method");
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result }, { headers: { "Mcp-Session-Id": "fixture-session" } });
    }
    throw new Error("unexpected_test_destination");
  });
  return { state, requests, spy };
}

export const adminEnv = () => ({ ...env, ADMIN_TOKEN: "synthetic-admin" });
export function adminRequest(token = "synthetic-admin", server = "notion") {
  return new Request(`${env.PUBLIC_ORIGIN}/admin/mcp/${server}/login-link`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
}
export async function ensureNotionServer() {
  const reg = env.REGISTRY.getByName("main");
  if ((await reg.mcpServersList()).some(s => s.server.id === "notion")) return;
  const put = await reg.mcpServerPut({ id: "notion", url: "https://mcp.notion.com/mcp", auth: "oauth" }, "absent");
  const probed = await reg.mcpServerProbe("notion", put.revision, { tools: sampleTools });
  await reg.mcpServerActivate("notion", probed.revision, { allow: ["notion-search", "notion-fetch"], readOnly: ["notion-search", "notion-fetch"], resourceAllow: ["notion://docs/"] });
}
export async function beginLogin() {
  await ensureNotionServer();
  const response = await worker.fetch(adminRequest(), adminEnv());
  const link: unknown = await response.json();
  if (!Check(Type.Object({ url: Type.String() }), link)) throw new Error("missing_test_link");
  const start = await worker.fetch(new Request(link.url), env);
  const location = start.headers.get("location");
  if (!location) throw new Error(`missing_test_redirect:${await start.text()}`);
  return { link: link.url, authorization: new URL(location) };
}
export async function login() {
  const started = await beginLogin();
  const response = await worker.fetch(new Request(`${callback}?code=synthetic-code&state=${started.authorization.searchParams.get("state")}`), env);
  if (response.status !== 200) throw new Error(`test_login_failed:${await response.text()}`);
  return started;
}

export async function installAppFixture() {
  const native = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (inReq, init) => {
    const url = new URL(typeof inReq === "string" ? inReq : inReq instanceof URL ? inReq.href : inReq.url);
    if (!["github.com", "api.github.com"].includes(url.hostname)) return native(inReq, init);
    const json = (value: unknown) => Response.json(value);
    if (url.pathname === "/login/oauth/access_token") return json({ access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "bearer", expires_in: 28800, refresh_token_expires_in: 15897600 });
    if (url.pathname === "/user") return json({ id: 7, login: "owner" });
    if (url.pathname === "/user/installations") return json({ total_count: 1, installations: [{ id: 456, app_id: 123, suspended_at: null }] });
    if (url.pathname === "/app/installations/456") return json({ id: 456, app_id: 123, suspended_at: null });
    if (url.pathname === "/app/installations/456/access_tokens") return json({ token: "fixture-installation", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (url.pathname === "/installation/repositories" || url.pathname === "/user/installations/456/repositories") return json({ total_count: 1, repositories: [{ id: 42, full_name: "SPCDTS/cs_agent" }] });
    throw new Error("unexpected_github_fixture_endpoint");
  });
  try {
    const events = env.EVENTS.getByName("main"), browser = "a".repeat(64);
    const start = await events.startGitHubConnect("fixture-admin", browser, crypto.randomUUID());
    if (!start.ok) throw new Error(start.code);
    const complete = await events.completeGitHubConnect(new URL(start.value.url).searchParams.get("state")!, "fixture-code", "fixture-admin", browser, crypto.randomUUID());
    if (!complete.ok) throw new Error(complete.code);
    const current = (await events.adminStatus()).github;
    await events.putGitHubConfig({ ...current.value, repositoryIds: chosenRepository }, current.revision);
  } finally { spy.mockRestore(); }
}

export function appInbox(storage: DurableObjectStorage) {
  let inbox!: GitHubInbox;
  const connections = new GitHubConnections(storage, env as Env, () => inbox.reauthorize());
  inbox = new GitHubInbox(storage, {
    authorization: (installation, repo) => connections.authorization(installation, repo),
    authorized: (installation, repo) => connections.authorized(installation, repo),
    connectedUser: id => connections.connectedUser(id),
    related: d => connections.related(d),
    lifecycle: d => connections.lifecycle(d),
  });
  return inbox;
}

export function sandboxRuntimeFixture() {
  let files = new Map<string, Uint8Array>(), ready = false, executions = 0, failExec = false;
  const key = (path: string) => relativeSandboxPath(path);
  const client: SandboxClient = {
    async layerfsMount() { ready = true; return { mounted: true, path: "/workspace" }; },
    async layerfsCommit() { return { status: "committed", committed: true, commit: "a".repeat(66) }; },
    async layerfsUnmount() { return { unmounted: true }; },
    async writeFile(path, text) { ready = true; const value = typeof text === "string" ? new TextEncoder().encode(text) : text; files.set(key(path), value); return { bytes: value.length }; },
    async readFile(path) { return { text: new TextDecoder().decode(files.get(key(path))), startLine: 1, endLine: 1, totalLines: 1 }; },
    async exec() { executions++; ready = true; if (failExec) { failExec = false; throw new Error("sandbox_unavailable"); } files.set("binary.bin", new Uint8Array([0, 255, 1])); return { stdout: "ok", stderr: "", code: 0, timedOut: false, truncated: false }; },
    async readBlob(path) { const value = files.get(key(path)); if (!value) throw new Error("not_found"); return value; },
    async editFile() { throw new Error("unused"); },
  };
  return { client, ready: () => ready, reset: async () => { ready = false; files = new Map(); return true; }, executions: () => executions, fail: () => { failExec = true; } };
}
