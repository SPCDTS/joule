import { Check } from "typebox/value";
import type { Env } from "../env";
import { HttpError } from "../shared/http";
import { MCP_CONFIG } from "../mcp/config";
import { McpConnection } from "../mcp/connection";
import { connectionDigest, serverDigest } from "../mcp/names";
import { cuaCards, CuaDeviceId, type CuaCard, type CuaCapsInput, type CuaGrantInput, type CuaDeviceGrantInput } from "../cua/contracts";

export async function cuaDirectory(env: Env) {
  const registry = env.REGISTRY.getByName('main');
  const config = await registry.mcpConfig();
  const server = config.servers.find(row => row.id === 'cua' && row.transport.kind === 'reverse-websocket');
  const view = {
    configured: !!server,
    enabled: !!(config.enabled && server?.enabled),
    online: false,
    available: false,
    revision: server?.access.revision,
    tools: server?.tools.allow ?? [],
    devices: [] as CuaCard[],
    error: undefined as 'directory_unavailable' | undefined,
  };
  if (!server) return view;
  const bridge = env.BRIDGE.getByName('mcp-reverse:' + connectionDigest(server));
  const signal = AbortSignal.timeout(MCP_CONFIG.limits.callMs);
  let connection: McpConnection | undefined;
  try {
    view.online = await bridge.reverseOnline();
    if (!view.enabled || !view.online || !server.tools.allow.includes('list_spaces')) return view;
    connection = await McpConnection.open(server, env, config.limits, signal, () => {});
    const result = await connection.callTool('list_spaces', {}, { scope: 'owner' }, signal);
    const devices = cuaCards(result).filter(row => !row.id.startsWith('android:'));
    if (!await registry.mcpServerCurrent('cua', serverDigest(server))) throw new HttpError(409, 'conflict');
    return { ...view, available: true, devices };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return { ...view, error: 'directory_unavailable' as const };
  } finally {
    await connection?.close();
  }
}

export async function setCuaScopeGrants(env: Env, input: CuaGrantInput) {
  const registry = env.REGISTRY.getByName('main');
  const current = await registry.cuaGrantsList();
  if (current.revision !== input.expectedRevision) throw new HttpError(409, 'conflict');
  const prior = current.grants.find(grant => grant.scope === input.scope)?.spaces ?? [];
  const additions = input.spaces.filter(id => !prior.includes(id));
  const desktopAdditions = additions.filter(id => !id.startsWith('android:'));
  const androidAdditions = additions.filter(id => id.startsWith('android:'));
  let desktopRevision: string | undefined;
  let androidRevisions: Record<string, string> | undefined;
  if (desktopAdditions.length) {
    const view = await cuaDirectory(env);
    if (!view.available) throw new HttpError(503, 'cua_directory_unavailable');
    if (desktopAdditions.some(id => !view.devices.some(row => row.id === id && Check(CuaDeviceId, row.id)))) {
      throw new HttpError(400, 'unknown_space');
    }
    desktopRevision = view.revision;
  }
  if (androidAdditions.length) {
    const androidDevices = await registry.cuaAndroidList();
    const bySpace = new Map(androidDevices.map(d => [d.space, d]));
    androidRevisions = {};
    for (const id of androidAdditions) {
      const dev = bySpace.get(id);
      if (!dev || !dev.enabled || !dev.ready || !Check(CuaDeviceId, id)) throw new HttpError(400, 'unknown_space');
      androidRevisions[id] = dev.revision;
    }
  }
  const result = await registry.cuaGrantsPut(input, desktopRevision, androidRevisions);
  if (result.status !== 'ok') throw new HttpError(result.status === 'conflict' ? 409 : 400, result.status);
  return { revision: result.revision, grants: result.grants };
}

export async function setCuaScopeCaps(env: Env, input: CuaCapsInput) {
  const registry = env.REGISTRY.getByName('main');
  const list = await registry.cuaGrantsList();
  if (list.revision !== input.expectedRevision) throw new HttpError(409, 'conflict');
  const grant = list.grants.find(g => g.scope === input.scope && g.spaces.includes(input.space));
  if (!grant) throw new HttpError(400, 'unassigned_space');
  let revision: string | undefined;
  if (input.caps.some(c => !grant.capabilities?.[input.space]?.includes(c))) {
    const dev = await registry.cuaAndroidGet(input.space);
    if (!dev || !dev.enabled || !dev.ready) throw new HttpError(409, 'device_unavailable');
    revision = dev.revision;
  }
  const result = await registry.cuaCapsPut(input, revision);
  if (result.status !== 'ok') throw new HttpError(result.status === 'conflict' ? 409 : 400, result.status);
  return { revision: result.revision, grants: result.grants };
}

export async function setDeviceScopes(env: Env, input: CuaDeviceGrantInput) {
  const registry = env.REGISTRY.getByName('main');
  const current = await registry.cuaGrantsList();
  if (current.revision !== input.expectedRevision) throw new HttpError(409, 'conflict');
  const prior = current.grants.filter(grant => grant.spaces.includes(input.space)).map(grant => grant.scope);
  const additions = input.scopes.filter(scope => !prior.includes(scope));
  let revision: string | undefined;
  if (additions.length) {
    if (input.space.startsWith('android:')) {
      const dev = await registry.cuaAndroidGet(input.space);
      if (!dev || !dev.enabled || !dev.ready || !Check(CuaDeviceId, input.space)) throw new HttpError(400, 'unknown_space');
      revision = dev.revision;
    } else {
      const view = await cuaDirectory(env);
      if (!view.available) throw new HttpError(503, 'cua_directory_unavailable');
      if (!view.devices.some(row => row.id === input.space && Check(CuaDeviceId, row.id))) {
        throw new HttpError(400, 'unknown_space');
      }
      revision = view.revision;
    }
  }
  const result = await registry.cuaDeviceGrantsPut(input, revision);
  if (result.status !== 'ok') throw new HttpError(result.status === 'conflict' ? 409 : 400, result.status);
  return { revision: result.revision, grants: result.grants };
}
