import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { Env } from "../env";
import { AGENT_PEER_TOKEN_PATTERN } from "./peers";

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
          domain: peer.domain,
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
