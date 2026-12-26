import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { Env } from "../env";
import { AGENT_PEER_ID_PATTERN, AGENT_PEER_TOKEN_PATTERN, MAX_PEER_MESSAGE_CHARS } from "./peers";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const MAX_WAIT_SECONDS = 20;
const DEFAULT_WAIT_SECONDS = 15;
const PEER_TURN_ID_PATTERN = "^peer:[0-9a-f-]{36}$";

const AskJouleSchema = Type.Object({
  message: Type.String({ minLength: 1, maxLength: 16_000 }),
  wait_seconds: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_WAIT_SECONDS })),
}, { additionalProperties: false });

const PollJouleSchema = Type.Object({
  turn_id: Type.String({ pattern: PEER_TURN_ID_PATTERN }),
  wait_seconds: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_WAIT_SECONDS })),
}, { additionalProperties: false });

const PEER_TOOLS = [
  {
    name: "ask_joule",
    description: "向 Joule 发送一条消息并等待回复。Joule 运行在连续单会话中，多轮追问或补充说明只需再次调用 ask_joule。若在 wait_seconds 内完成，直接返回 status=\"completed\" 与 replies；若仍在运行或已派出子任务，返回 status=\"working\" 与 turnId，随后调用 poll_joule(turn_id=turnId) 获取最终结果。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["message"],
      properties: {
        message: { type: "string", minLength: 1, maxLength: 16_000, description: "发送给 Joule 的消息内容。" },
        wait_seconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, default: DEFAULT_WAIT_SECONDS, description: "最长同步等待秒数（0～20，默认 15）。" },
      },
    },
  },
  {
    name: "poll_joule",
    description: "查询 ask_joule 返回的 turn_id 执行状态与回复。仅可查询当前接入身份自己发起的回合。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["turn_id"],
      properties: {
        turn_id: { type: "string", pattern: PEER_TURN_ID_PATTERN, description: "ask_joule 返回的回合标识。" },
        wait_seconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, default: DEFAULT_WAIT_SECONDS, description: "若尚未完成，最长继续等待秒数（0～20，默认 15）。" },
      },
    },
  },
];

function extractBearer(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer (\S+)$/.exec(header.trim());
  if (!match) return null;
  const token = match[1]!;
  return AGENT_PEER_TOKEN_PATTERN.test(token) ? token : null;
}

function jsonError(status: number, error: string, extraHeaders?: Record<string, string>): Response {
  return Response.json({ error }, { status, headers: { ...NO_STORE_HEADERS, ...extraHeaders } });
}

function toToolJson(value: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

export async function handlePeerMcpRequest(request: Request, env: Env): Promise<Response> {
  const token = extractBearer(request);
  if (!token) return jsonError(401, "unauthorized");
  const peer = await env.REGISTRY.getByName("main").agentPeerAuthenticate(token);
  if (!peer) return jsonError(401, "unauthorized");
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", { Allow: "POST" });

  const server = new Server(
    { name: "joule", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: PEER_TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async req => {
    const name = req.params.name;
    const args = req.params.arguments ?? {};
    const thread = env.THREAD.getByName("owner");
    if (name === "ask_joule") {
      if (!Check(AskJouleSchema, args)) return toToolJson({ error: "invalid_arguments" }, true);
      const waitMs = Math.round((args.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000);
      try {
        const res = await thread.peerAsk({
          peerId: peer.id,
          peerName: peer.name,
          trust: peer.trust,
          message: args.message,
          waitMs,
        });
        return toToolJson(res, !res.ok);
      } catch (error) {
        const code = error instanceof Error && error.message === "invalid_peer_message" ? "invalid_arguments" : "peer_ask_failed";
        return toToolJson({ error: code }, true);
      }
    }
    if (name === "poll_joule") {
      if (!Check(PollJouleSchema, args)) return toToolJson({ error: "invalid_arguments" }, true);
      const waitMs = Math.round((args.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000);
      try {
        const res = await thread.peerPoll({
          peerId: peer.id,
          turnId: args.turn_id,
          waitMs,
        });
        return toToolJson(res, !res.ok);
      } catch {
        return toToolJson({ error: "peer_poll_failed" }, true);
      }
    }
    throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 128 * 1024,
  });

  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } finally {
    await server.close().catch(() => {});
  }
}

function peerErrorCode(error: unknown): string | undefined {
  if (error instanceof Error && error.message.startsWith("agent_peer:")) {
    return error.message.slice("agent_peer:".length);
  }
  return undefined;
}

export async function handlePeerInboxRequest(request: Request, env: Env): Promise<Response> {
  const token = extractBearer(request);
  if (!token) return jsonError(401, "unauthorized");
  const peer = await env.REGISTRY.getByName("main").agentPeerAuthenticateWatch(token);
  if (!peer) return jsonError(401, "unauthorized");
  if (peer.trust !== "trusted") return jsonError(403, "forbidden");

  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/peer/watch") {
    if (request.method !== "GET") return jsonError(405, "method_not_allowed", { Allow: "GET" });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonError(426, "websocket_required");
    }
    return env.BRIDGE.getByName("peer-watch:" + peer.id).fetch(
      `https://peer-watch/connect?peerId=${encodeURIComponent(peer.id)}&watchKey=${encodeURIComponent(peer.watchKey)}`,
      { headers: { Upgrade: "websocket" } },
    );
  }
  if (path === "/peer/inbox") {
    if (request.method !== "GET") return jsonError(405, "method_not_allowed", { Allow: "GET" });
    const rawLimit = url.searchParams.get("limit");
    let limit = 20;
    if (rawLimit !== null) {
      if (!/^[1-9][0-9]{0,2}$/.test(rawLimit)) return jsonError(400, "invalid_limit");
      limit = Number(rawLimit);
      if (limit > 100) return jsonError(400, "invalid_limit");
    }
    const { messages, pendingCount } = await env.REGISTRY.getByName("main").agentPeerInbox(peer.id, limit);
    return Response.json({ peerId: peer.id, messages, pendingCount }, { headers: NO_STORE_HEADERS });
  }
  const ackMatch = /^\/peer\/inbox\/([^/]+)\/ack$/.exec(path);
  if (ackMatch) {
    if (request.method !== "POST") return jsonError(405, "method_not_allowed", { Allow: "POST" });
    let messageId: string;
    try { messageId = decodeURIComponent(ackMatch[1]!); } catch { return jsonError(400, "invalid"); }
    try {
      const result = await env.REGISTRY.getByName("main").agentPeerAck(peer.id, messageId);
      return Response.json(result, { headers: NO_STORE_HEADERS });
    } catch (error) {
      const code = peerErrorCode(error);
      if (code === "invalid") return jsonError(400, "invalid");
      if (code === "not_found") return jsonError(404, "not_found");
      throw error;
    }
  }
  return jsonError(404, "not_found");
}

const PEER_SEND_ERRORS: Record<string, string> = {
  not_found: "未找到该 Peer ID，请先调用 peer_list 核对已登记的外部 Agent。",
  disabled: "该 Peer 当前已停用，无法投递消息。",
  untrusted: "仅允许向 trust=trusted 的可信己方 Peer 主动投递消息，禁止主动发往 sandboxed 外部 Agent。",
  invalid: "Peer ID 或消息内容无效（正文需为 1～16000 字符）。",
};

export function createPeerOutboundExtension(opts: {
  env: Env;
  allowed(api: ToolExecutionApi, context: Context): Promise<boolean>;
  currentTurnId(api: ToolExecutionApi, context: Context): Promise<string | undefined>;
  audit(detail: object): Promise<unknown>;
}) {
  return defineExtension({
    name: "cs.peer.outbound",
    namespace: {
      name: "peer",
      description: "List registered agent peers and deliver outbound messages to trusted peers",
    },
    tools: [
      defineTool({
        name: "peer_list",
        replay: "safe",
        callers: ["tools"],
        description: "列出已登记的外部 Agent（Peer），包括 id、name、trust、enabled、online（是否在线监听 /peer/watch）与 pendingCount（待签收消息数）。",
        parameters: Type.Object({}, { additionalProperties: false }),
        execute: async (_args, api, context) => {
          if (!await opts.allowed(api, context)) {
            return { isError: true, output: [{ type: "text", text: "peer_denied：当前回合无权查看外部 Agent 列表。" }] };
          }
          const { peers } = await opts.env.REGISTRY.getByName("main").agentPeersList();
          return {
            output: [{
              type: "text",
              text: JSON.stringify({
                peers: peers.map(p => ({
                  id: p.id,
                  name: p.name,
                  trust: p.trust,
                  enabled: p.enabled,
                  online: Boolean(p.online),
                  pendingCount: p.pendingCount ?? 0,
                })),
              }),
            }],
          };
        },
      }),
      defineTool({
        name: "peer_send",
        replay: "unsafe",
        callers: ["tools"],
        description: "向指定 trust=trusted 且已启用的外部 Agent（Peer）投递消息。消息会先脱敏并写入离线信箱；若对方正监听 /peer/watch，会立即推送唤醒；若离线则保留至对方下次连接或拉取收件箱。",
        parameters: Type.Object({
          peer_id: Type.String({ pattern: AGENT_PEER_ID_PATTERN, description: "目标 Peer 的 ID（可通过 peer_list 查询）。" }),
          message: Type.String({ minLength: 1, maxLength: MAX_PEER_MESSAGE_CHARS, description: "发送给目标 Peer 的消息正文。" }),
        }, { additionalProperties: false }),
        execute: async ({ peer_id, message }, api, context) => {
          if (!await opts.allowed(api, context)) {
            return { isError: true, output: [{ type: "text", text: "peer_denied：当前回合无权向外部 Agent 投递消息。" }] };
          }
          try {
            const turnId = await opts.currentTurnId(api, context);
            const res = await opts.env.REGISTRY.getByName("main").agentPeerSend(peer_id, message, turnId);
            await opts.audit({ peerId: peer_id, messageId: res.id, delivered: res.delivered, pendingCount: res.pendingCount });
            return { output: [{ type: "text", text: JSON.stringify(res) }] };
          } catch (error) {
            const code = peerErrorCode(error);
            if (code && Object.hasOwn(PEER_SEND_ERRORS, code)) {
              return { isError: true, output: [{ type: "text", text: `${code}：${PEER_SEND_ERRORS[code]}` }] };
            }
            return { isError: true, output: [{ type: "text", text: "peer_send_failed：投递消息失败，请稍后重试。" }] };
          }
        },
      }),
    ],
  });
}
