import { Type } from "typebox";
import type { AdminRoute } from "./route-context";
import { adminJson as json, HttpError, readAdminBody } from "../shared/http";
import { McpManageInput, manageMcp, mcpChange, setupFailure } from "../mcp/manage";
import { connectionDigest } from "../mcp/names";

export const MCP_SERVER_ROUTES: AdminRoute[] = [
  { method: "GET", path: "/admin/mcp/servers", handle: async ({ env }) => {
    const records = await env.REGISTRY.getByName("main").mcpServersList();
    const servers = await Promise.all(records.map(async record => {
      if (record.server.transport.kind !== "reverse-websocket" || !record.credentialSet) return record;
      const relay = env.BRIDGE.getByName("mcp-reverse:" + connectionDigest(record.server));
      const online = await relay.reverseOnline().catch(() => undefined);
      return { ...record, online };
    }));
    return json({ servers });
  } },
  { method: "POST", path: "/admin/mcp/manage", handle: async ({ env, request }) => {
    try {
      const input = await readAdminBody(request, McpManageInput);
      const result = await manageMcp(env, input);
      if ("error" in result) return json(result, 400);
      const change = mcpChange(input);
      if (change) await env.THREAD.getByName("owner").recordMcpChange(change);
      if (input.action === "activate") await env.THREAD.getByName("owner").refreshMcp();
      return json(result);
    } catch (error) { if (error instanceof HttpError) return json({ error: "invalid" }, 400); const code = setupFailure(error); return json({ error: code }, code === "conflict" ? 409 : 400); }
  } },
  { method: "PUT", path: /^\/admin\/mcp\/servers\/(?<id>[A-Za-z][A-Za-z0-9_-]{0,63})\/credentials$/, handle: async ({ env, request, params }) => {
    try {
      const input = await readAdminBody(request, Type.Object({ expectedRevision: Type.String({ minLength: 1, maxLength: 64 }), headers: Type.Record(Type.String(), Type.String()) }, { additionalProperties: false }));
      const result = await env.REGISTRY.getByName("main").mcpCredentialPut(params.id!, input.expectedRevision, input.headers);
      await env.THREAD.getByName("owner").recordMcpChange({ action: "credentials", server: params.id! });
      return json(result);
    } catch (error) { if (error instanceof HttpError) return json({ error: "invalid" }, 400); const code = setupFailure(error); return json({ error: code }, code === "conflict" ? 409 : 400); }
  } },
];
