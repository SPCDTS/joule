import { Check } from "typebox/value";
import type { Env } from "../env";
import { HttpError } from "../shared/http";
import { connectionDigest, MCP_CONFIG, serverDigest } from "../mcp/config";
import { McpConnection } from "../mcp/transport";
import { cuaCards, CuaDeviceId, type CuaCard, type CuaCapsInput, type CuaGrantInput, type CuaDeviceGrantInput } from "../cua/contracts";

export async function cuaDirectory(env: Env) {
  const registry = env.REGISTRY.getByName("main"), config = await registry.mcpConfig();
  const server = config.servers.find(row => row.id === "cua" && row.transport.kind === "reverse-websocket");
  const view = { configured: !!server, enabled: !!(config.enabled && server?.enabled), online: false, available: false,
    revision: server?.access.revision, tools: server?.tools.allow ?? [], devices: [] as CuaCard[], error: undefined as "directory_unavailable" | undefined };
  if (!server) return view;
  const signal = AbortSignal.timeout(MCP_CONFIG.limits.callMs);
  let connection: McpConnection | undefined;
  try {
    view.online = await env.BRIDGE.getByName("mcp-reverse:" + connectionDigest(server)).reverseOnline();
    if (!view.enabled || !view.online || !server.tools.allow.includes("list_spaces")) return view;
    connection = await McpConnection.open(server, env, config.limits, signal, () => {});
    const devices = cuaCards(await connection.callTool("list_spaces", {}, { scope: "owner" }, signal)).filter(row => !row.id.startsWith("android:"));
    if (!await registry.mcpServerCurrent("cua", serverDigest(server))) throw new HttpError(409, "conflict");
    return { ...view, available: true, devices };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return { ...view, error: "directory_unavailable" as const };
  } finally { await connection?.close(); }
}
async function verifyAdditions(env: Env, registry: ReturnType<Env["REGISTRY"]["getByName"]>, ids: string[]) {
  const desktopIds = ids.filter(id => !id.startsWith("android:")), androidIds = ids.filter(id => id.startsWith("android:"));
  let desktopRevision: string | undefined, androidRevisions: Record<string, string> | undefined;
  if (desktopIds.length) {
    const view = await cuaDirectory(env);
    if (!view.available) throw new HttpError(503, "cua_directory_unavailable");
    if (desktopIds.some(id => !view.devices.some(r => r.id === id && Check(CuaDeviceId, r.id)))) throw new HttpError(400, "unknown_space");
    desktopRevision = view.revision;
  }
  if (androidIds.length) {
    const bySpace = new Map((await registry.cuaAndroidList()).map(d => [d.space, d]));
    androidRevisions = {};
    for (const id of androidIds) { const dev = bySpace.get(id); if (!dev || !dev.enabled || !dev.ready || !Check(CuaDeviceId, id)) throw new HttpError(400, "unknown_space"); androidRevisions[id] = dev.revision; }
  }
  return { desktopRevision, androidRevisions };
}
const unwrap = (r: { status: "ok" | "conflict" | "invalid"; revision?: string; grants?: unknown }) => {
  if (r.status !== "ok") throw new HttpError(r.status === "conflict" ? 409 : 400, r.status);
  return { revision: r.revision!, grants: r.grants as Awaited<ReturnType<ReturnType<Env["REGISTRY"]["getByName"]>["cuaGrantsList"]>>["grants"] };
};
export async function setCuaScopeGrants(env: Env, input: CuaGrantInput) {
  const registry = env.REGISTRY.getByName("main"), current = await registry.cuaGrantsList();
  if (current.revision !== input.expectedRevision) throw new HttpError(409, "conflict");
  const prior = current.grants.find(g => g.scope === input.scope)?.spaces ?? [];
  const { desktopRevision, androidRevisions } = await verifyAdditions(env, registry, input.spaces.filter(id => !prior.includes(id)));
  return unwrap(await registry.cuaGrantsPut(input, desktopRevision, androidRevisions));
}
export async function setCuaScopeCaps(env: Env, input: CuaCapsInput) {
  const registry = env.REGISTRY.getByName("main"), list = await registry.cuaGrantsList();
  if (list.revision !== input.expectedRevision) throw new HttpError(409, "conflict");
  const grant = list.grants.find(g => g.scope === input.scope && g.spaces.includes(input.space));
  if (!grant) throw new HttpError(400, "unassigned_space");
  let revision: string | undefined;
  if (input.caps.some(c => !grant.capabilities?.[input.space]?.includes(c))) {
    const dev = await registry.cuaAndroidGet(input.space);
    if (!dev || !dev.enabled || !dev.ready) throw new HttpError(409, "device_unavailable");
    revision = dev.revision;
  }
  return unwrap(await registry.cuaCapsPut(input, revision));
}
export async function setDeviceScopes(env: Env, input: CuaDeviceGrantInput) {
  const registry = env.REGISTRY.getByName("main"), current = await registry.cuaGrantsList();
  if (current.revision !== input.expectedRevision) throw new HttpError(409, "conflict");
  const prior = current.grants.filter(g => g.spaces.includes(input.space)).map(g => g.scope);
  const { desktopRevision, androidRevisions } = input.scopes.some(s => !prior.includes(s)) ? await verifyAdditions(env, registry, [input.space]) : { desktopRevision: undefined, androidRevisions: undefined };
  return unwrap(await registry.cuaDeviceGrantsPut(input, input.space.startsWith("android:") ? androidRevisions?.[input.space] : desktopRevision));
}
