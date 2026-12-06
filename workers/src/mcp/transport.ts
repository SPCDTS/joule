import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolResultSchema, JSONRPCMessageSchema, ListResourcesResultSchema, ListResourceTemplatesResultSchema, ListToolsResultSchema, ReadResourceResultSchema, ToolListChangedNotificationSchema, type JSONRPCMessage, type Resource, type ResourceTemplate, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Env } from "../env";
import { connectionDigest, type EnvironmentAccess, type McpLimits, type McpServerConfig } from "./config";

type FailureCode = "cua_identity" | "reverse_offline" | "missing_secret" | "auth_required" | "auth_failed" | "rate_limited" | "remote_state_lost" | "transport_error" | "protocol_error" | "catalog_limit" | "message_limit" | "timeout" | "closed";
export class McpConnectionError extends Error { constructor(readonly code: FailureCode, message: string, readonly status?: number) { super(message); this.name = "McpConnectionError"; } }
export function safeError(error: unknown): McpConnectionError {
  if (error instanceof McpConnectionError) return error;
  if (error && typeof error === "object") { const r = error as { name?: unknown; code?: unknown; message?: unknown }; if (r.name === "TimeoutError" || r.name === "AbortError" || r.code === -32001 || r.message === "timeout") return new McpConnectionError("timeout", "timeout"); }
  return new McpConnectionError("protocol_error", "protocol_error");
}
export function boundedFetch(endpoint: URL, messageBytes: number, fail: (error: McpConnectionError) => void, bearer?: {
  accessToken(): Promise<string>; rejected(used: string): Promise<string>; authRequired(used: string): Promise<never>;
}): FetchLike {
  return async (url, init) => {
    if (new URL(url).origin !== endpoint.origin) throw new McpConnectionError("transport_error", "MCP HTTP 来源变化被拒绝");
    const send = async (token?: string) => { const h = new Headers(init?.headers); h.delete("cookie"); if (token) h.set("authorization", `Bearer ${token}`); try { return await fetch(url, { ...init, headers: h, redirect: "manual" }); } catch (e) { const t = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"); throw new McpConnectionError(t ? "timeout" : "transport_error", t ? "MCP HTTP 请求超时" : "MCP HTTP 连接失败"); } };
    const used = await bearer?.accessToken(); let response = await send(used);
    if (bearer && used && response.status === 401) { await response.body?.cancel(); const retry = await bearer.rejected(used); response = await send(retry); if (response.status === 401) { await response.body?.cancel(); await bearer.authRequired(retry); } }
    if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new McpConnectionError("transport_error", "MCP HTTP 重定向被拒绝"); }
    if (!response.ok) { await response.body?.cancel(); if ((init?.method === "GET" || init?.method === "DELETE") && response.status === 405) return response; throw new McpConnectionError(response.status === 401 || response.status === 403 ? "auth_failed" : response.status === 404 ? "remote_state_lost" : response.status === 429 ? "rate_limited" : "transport_error", `MCP HTTP 请求失败（${response.status}）`, response.status); }
    if (!response.body || response.status === 202 || init?.method === "DELETE") return response;
    const isSse = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream";
    let size = 0, lineBytes = 0, previousCr = false;
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
      if (isSse) for (const b of chunk) { if (previousCr && b === 10) { previousCr = false; continue; } previousCr = b === 13; if (++size > messageBytes) { const e = new McpConnectionError("message_limit", "MCP 原始消息超出限额"); fail(e); throw e; } if (b === 10 || b === 13) { if (lineBytes === 0) size = 0; lineBytes = 0; } else lineBytes++; }
      else if ((size += chunk.byteLength) > messageBytes) { const e = new McpConnectionError("message_limit", "MCP 原始消息超出限额"); fail(e); throw e; }
      controller.enqueue(chunk);
    } }));
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
export class ReverseTransport implements Transport {
  private socket?: WebSocket; private closed = false;
  onclose?: () => void; onerror?: (error: Error) => void; onmessage?: (message: JSONRPCMessage) => void;
  constructor(private env: Env, private digest: string, private bytes: number, private connectSignal: AbortSignal) {}
  async start() {
    const response = await this.env.BRIDGE.getByName("mcp-reverse:" + this.digest).fetch("https://relay/session", { headers: { Upgrade: "websocket" }, signal: this.connectSignal });
    const socket = response.webSocket;
    if (!socket) throw new McpConnectionError(response.status === 429 ? "rate_limited" : "reverse_offline", "reverse_unavailable");
    this.socket = socket;
    socket.addEventListener("message", event => { try { if (typeof event.data !== "string") throw new Error(); if (Buffer.byteLength(event.data) > this.bytes) throw new McpConnectionError("message_limit", "message_limit"); this.onmessage?.(JSONRPCMessageSchema.parse(JSON.parse(event.data))); } catch (e) { this.onerror?.(e instanceof McpConnectionError ? e : new McpConnectionError("protocol_error", "protocol_error")); void this.close(); } });
    const lost = () => { if (!this.closed) { this.onerror?.(new McpConnectionError("reverse_offline", "reverse_offline")); void this.close(); } };
    socket.addEventListener("close", lost); socket.addEventListener("error", lost); socket.accept();
  }
  async send(message: JSONRPCMessage) {
    if (this.socket?.readyState !== WebSocket.OPEN || this.closed) throw new McpConnectionError("reverse_offline", "reverse_offline");
    const data = JSON.stringify(message); if (Buffer.byteLength(data) > this.bytes) throw new McpConnectionError("message_limit", "message_limit");
    this.socket.send(data);
  }
  async close() { if (this.closed) return; this.closed = true; try { this.socket?.close(1000); } finally { this.onclose?.(); } }
}

const MESSAGE_BYTES = 12 * 1024 * 1024, REVERSE_BYTES = MESSAGE_BYTES + 4096;
const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/, messageHeader = /^\{"session":"([a-f0-9-]{36})","message":/;
type Peer = { generation: string; session: string; active: boolean };
export class ReverseRelay {
  constructor(private ctx: DurableObjectState) {}
  static isInternalRequest(req: Request) { return req.url === "https://relay/register" || req.url === "https://relay/session"; }
  owns(socket: WebSocket) { return typeof (socket.deserializeAttachment() as Peer | null)?.generation === "string"; }
  private live(tag: string, generation?: string) {
    return this.ctx.getWebSockets(tag).find(s => { const p = s.deserializeAttachment() as Peer; return s.readyState === WebSocket.OPEN && p.active && (generation === undefined || p.generation === generation); });
  }
  online() { return Boolean(this.live("device")); }
  upgrade(req: Request) {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const device = new URL(req.url).pathname === "/register"; let generation: string;
    if (device) { this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); generation = crypto.randomUUID(); for (const prev of this.ctx.getWebSockets("device")) this.disconnect(prev); }
    else { const cur = this.live("device"); if (!cur) return new Response("offline", { status: 503 }); if (this.ctx.getWebSockets("sessions").length >= 16) return new Response("busy", { status: 429 }); generation = (cur.deserializeAttachment() as Peer).generation; }
    const pair = new WebSocketPair(), session = device ? "device" : crypto.randomUUID();
    this.ctx.acceptWebSocket(pair[1], device ? ["device"] : ["sessions", session]);
    pair[1].serializeAttachment({ session, generation, active: true } satisfies Peer);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  message(socket: WebSocket, data: string | ArrayBuffer) {
    const { session, active, generation } = socket.deserializeAttachment() as Peer; if (!active) return;
    try {
      if (typeof data !== "string" || Buffer.byteLength(data) > REVERSE_BYTES) throw new Error();
      if (session === "device") {
        if (data === "ping") { socket.send("pong"); return; }
        const header = messageHeader.exec(data);
        if (header && sessionId.test(header[1]!) && data[header[0].length] === "{" && data.endsWith("}}")) { const msg = data.slice(header[0].length, -1); if (Buffer.byteLength(msg) > MESSAGE_BYTES) throw new Error(); this.live(header[1]!, generation)?.send(msg); return; }
        if (Buffer.byteLength(data) > 1024 * 1024) throw new Error();
        const p = JSON.parse(data); if (!p || typeof p.session !== "string" || !sessionId.test(p.session)) throw new Error();
        if (p.close === true && !("message" in p)) { const peer = this.live(p.session, generation); if (peer) this.disconnect(peer, false); return; }
        if (typeof p.message !== "object" || !p.message) throw new Error(); this.live(p.session, generation)?.send(JSON.stringify(p.message));
      } else {
        const target = this.live("device", generation); if (!target || Buffer.byteLength(data) > MESSAGE_BYTES) throw new Error();
        const payload = JSON.parse(data); if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error();
        target.send('{"session":"' + session + '","message":' + data + '}');
      }
    } catch { this.disconnect(socket); }
  }
  closeAll() { for (const s of this.ctx.getWebSockets("device")) this.disconnect(s); for (const s of this.ctx.getWebSockets("sessions")) this.disconnect(s, false); }
  disconnect(socket: WebSocket, notifyDevice = true) {
    const peer = socket.deserializeAttachment() as Peer; if (!peer.active) return;
    socket.serializeAttachment({ ...peer, active: false });
    try { socket.close(1000, "closed"); } catch {}
    if (peer.session === "device") { for (const s of this.ctx.getWebSockets("sessions")) if ((s.deserializeAttachment() as Peer).generation === peer.generation) this.disconnect(s); }
    else if (notifyDevice) try { this.live("device", peer.generation)?.send(JSON.stringify({ session: peer.session, close: true })); } catch {}
  }
}

export class McpConnection {
  private readonly client = new Client({ name: "joule-workers", version: "1.0.0" }, { capabilities: {} });
  private readonly transport: StreamableHTTPClientTransport | ReverseTransport;
  private failure?: McpConnectionError; private closing?: Promise<void>;
  private constructor(server: McpServerConfig, env: Env, private readonly limits: McpLimits, onChanged: () => void, managedHeaders: Record<string, string>, connectSignal: AbortSignal) {
    const token = async (rejected?: string) => { try { const v = await env.REGISTRY.getByName("main").accessToken(server.id, rejected, connectionDigest(server)); if (!v) throw new Error(); return v; } catch { throw new McpConnectionError("auth_required", "auth_required"); } };
    this.transport = server.transport.kind === "reverse-websocket" ? new ReverseTransport(env, connectionDigest(server), limits.messageBytes, connectSignal)
      : new StreamableHTTPClientTransport(new URL(server.transport.url), {
        requestInit: { headers: new Headers({ ...server.transport.headers, ...managedHeaders }), redirect: "manual" },
        fetch: boundedFetch(new URL(server.transport.url), limits.messageBytes, e => { this.failure = e; void this.close(); },
          server.credential.kind === "oauth" ? { accessToken: () => token(), rejected: token, authRequired: async () => { throw new McpConnectionError("auth_required", "auth_required"); } } : undefined),
        reconnectionOptions: { initialReconnectionDelay: 250, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 2, maxRetries: 0 },
      });
    this.client.onerror = e => { if (e instanceof McpConnectionError) this.failure = e; };
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, () => { if (!this.closing) onChanged(); });
  }
  static async open(server: McpServerConfig, env: Env, limits: McpLimits, signal: AbortSignal, onChanged: () => void): Promise<McpConnection> {
    const managed = server.transport.kind === "streamable-http" && server.credential.kind === "managed" ? await env.REGISTRY.getByName("main").mcpCredentialHeaders(server.id, connectionDigest(server)) : {};
    const conn = new McpConnection(server, env, limits, onChanged, managed, signal);
    try {
      await conn.client.connect(conn.transport, { signal, timeout: limits.connectMs, maxTotalTimeout: limits.connectMs }); signal.throwIfAborted();
      const cua = conn.client.getServerVersion()?.name === "cua-spaces";
      if (cua !== (server.id === "cua" && server.transport.kind === "reverse-websocket") || (cua && server.transport.kind !== "reverse-websocket")) throw new McpConnectionError("cua_identity", "Cua 聚合节点需要以 cua 登记反向连接");
      if (!conn.client.getServerCapabilities()?.tools && !conn.client.getServerCapabilities()?.resources) throw new McpConnectionError("protocol_error", "protocol_error");
      return conn;
    } catch (e) { await conn.close(); throw conn.failure ?? safeError(e); }
  }
  get reverseDisconnected() { return this.transport instanceof ReverseTransport && !!this.failure; }
  private async paginate<T>(method: string, schema: unknown, pick: (res: Record<string, unknown>) => T[], signal: AbortSignal, dedupe = false): Promise<T[]> {
    const rows: T[] = [], seen = new Set<string>(), cursors = new Set<string>(); let cursor: string | undefined, bytes = 0;
    for (let page = 0; page < this.limits.maxPages; page++) {
      const result = await this.client.request({ method, params: cursor === undefined ? {} : { cursor } }, schema as never, { signal, timeout: this.limits.connectMs, maxTotalTimeout: this.limits.connectMs, resetTimeoutOnProgress: false }) as Record<string, unknown> & { nextCursor?: string };
      bytes += Buffer.byteLength(JSON.stringify(result)); const items = pick(result);
      if (bytes > this.limits.catalogBytes || rows.length + items.length > this.limits.maxTools) throw new McpConnectionError("catalog_limit", "catalog_limit");
      for (const item of items) { if (dedupe) { const name = (item as Tool).name; if (seen.has(name)) throw new McpConnectionError("protocol_error", "protocol_error"); seen.add(name); } rows.push(item); }
      if (!result.nextCursor) return rows;
      if (cursors.has(result.nextCursor)) throw new McpConnectionError("protocol_error", "protocol_error");
      cursors.add(result.nextCursor); cursor = result.nextCursor;
    }
    throw new McpConnectionError("catalog_limit", "catalog_limit");
  }
  listTools(s: AbortSignal): Promise<Tool[]> { return this.client.getServerCapabilities()?.tools ? this.paginate<Tool>("tools/list", ListToolsResultSchema, r => r.tools as Tool[], s, true) : Promise.resolve([]); }
  listResources(s: AbortSignal): Promise<Resource[]> { return this.client.getServerCapabilities()?.resources ? this.paginate<Resource>("resources/list", ListResourcesResultSchema, r => r.resources as Resource[], s) : Promise.resolve([]); }
  listResourceTemplates(s: AbortSignal): Promise<ResourceTemplate[]> { return this.client.getServerCapabilities()?.resources ? this.paginate<ResourceTemplate>("resources/templates/list", ListResourceTemplatesResultSchema, r => r.resourceTemplates as ResourceTemplate[], s) : Promise.resolve([]); }
  readResource(uri: string, s: AbortSignal) { return this.client.request({ method: "resources/read", params: { uri } }, ReadResourceResultSchema, { signal: s, timeout: this.limits.callMs, maxTotalTimeout: this.limits.callMs, resetTimeoutOnProgress: false }); }
  async callTool(name: string, args: Record<string, unknown>, caller: { scope: string; environments?: EnvironmentAccess }, signal: AbortSignal) {
    if (this.closing || this.failure) throw this.failure ?? new McpConnectionError("closed", "closed");
    try { return await this.client.request({ method: "tools/call", params: { name, arguments: args, _meta: { "joule/caller": caller } } }, CallToolResultSchema, { signal, timeout: this.limits.callMs, maxTotalTimeout: this.limits.callMs, resetTimeoutOnProgress: false }); }
    catch (e) { throw this.failure ?? safeError(e); }
  }
  close(): Promise<void> {
    return this.closing ??= (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { if (this.transport instanceof StreamableHTTPClientTransport) await Promise.race([this.transport.terminateSession().catch(() => {}), new Promise<void>(r => { timer = setTimeout(r, Math.min(250, this.limits.closePerConnectionMs)); })]); }
      finally { clearTimeout(timer); await this.client.close(); await this.transport.close(); }
    })();
  }
}
