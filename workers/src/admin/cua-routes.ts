import { cuaDirectory, setCuaScopeCaps, setCuaScopeGrants } from "../cua/access-management";
import { Check } from 'typebox/value';
import {
  AndroidDeviceDeleteInput,
  AndroidDevicePutInput,
  androidCapability,
} from '../cua/android';
import {
  CuaCapsInput,
  CuaDeviceGrantInput,
  CuaDeviceId,
  CuaGrantInput,
  CuaNameInput,
  CuaScope,
  CuaSetupInput,
  deviceAlias,
} from '../cua/contracts';
import { issuePairing } from '../cua/pairing';
import { MCP_CONFIG, publicOrigin } from '../mcp/config';
import { McpConnection, safeError } from '../mcp/connection';
import { setupFailure } from '../mcp/manage';
import { adminJson, HttpError, readAdminBody } from './http';
import type { AdminRoute } from './routes';

const ANDROID_DEVICE_PATH = /^\/admin\/cua\/android\/devices\/(?<space>android:[a-z0-9][a-z0-9-]{0,47})$/;
const ANDROID_TEST_PATH = /^\/admin\/cua\/android\/devices\/(?<space>android:[a-z0-9][a-z0-9-]{0,47})\/test$/;
const ANDROID_OAUTH_PATH = /^\/admin\/cua\/android\/devices\/(?<space>android:[a-z0-9][a-z0-9-]{0,47})\/oauth\/start$/;

export const CUA_ROUTES: AdminRoute[] = [
  { method: 'POST', path: '/admin/cua/pair', handle: ({ env }) => issuePairing(env) },
  {
    method: 'PUT',
    path: '/admin/cua/setup',
    handle: async ({ env, request }) => {
      const { token } = await readAdminBody(request, CuaSetupInput, { maxBytes: 1024 });
      try {
        const result = await env.REGISTRY.getByName('main').cuaSetup(token);
        if (result.created) await env.THREAD.getByName('owner').recordMcpChange({ action: 'credentials', server: 'cua' });
        return adminJson({ saved: true });
      } catch (error) {
        if (setupFailure(error) === 'conflict') throw new HttpError(409, 'conflict');
        throw error;
      }
    },
  },
  {
    method: 'PUT',
    path: '/admin/cua/android/devices',
    handle: async ({ env, request }) => {
      const input = await readAdminBody(request, AndroidDevicePutInput, { maxBytes: 16384 });
      const result = await env.REGISTRY.getByName('main').cuaAndroidPut(input);
      if (result.status !== 'ok') {
        const status = result.status === 'conflict' ? 409 : result.status === 'unconfigured' ? 503 : 400;
        throw new HttpError(status, result.status);
      }
      return adminJson({ device: result.device });
    },
  },
  {
    method: 'DELETE',
    path: ANDROID_DEVICE_PATH,
    handle: async ({ env, params, request }) => {
      const input = await readAdminBody(request, AndroidDeviceDeleteInput, { maxBytes: 1024 });
      const { status } = await env.REGISTRY.getByName('main').cuaAndroidRemove(params.space!, input.expectedRevision);
      if (status === 'not_found') throw new HttpError(404, 'not_found');
      if (status === 'conflict') throw new HttpError(409, 'conflict');
      return adminJson({ removed: true });
    },
  },
  {
    method: 'POST',
    path: ANDROID_TEST_PATH,
    handle: async ({ env, params }) => {
      const space = params.space!;
      const server = await env.REGISTRY.getByName('main').cuaAndroidServer(space);
      if (!server) throw new HttpError(404, 'not_found');
      const signal = AbortSignal.timeout(MCP_CONFIG.limits.connectMs);
      let connection: McpConnection | undefined;
      try {
        connection = await McpConnection.open(server, env, MCP_CONFIG.limits, signal, () => {});
        const tools = await connection.listTools(signal);
        const byCap = { screen: 0, interaction: 0, sensitive: 0 };
        let supportedTools = 0;
        for (const tool of tools) {
          const cap = androidCapability(tool.name);
          if (cap) {
            byCap[cap]++;
            supportedTools++;
          }
        }
        return adminJson({ ok: true, totalTools: tools.length, supportedTools, byCap });
      } catch (error) {
        return adminJson({ ok: false, code: safeError(error).code });
      } finally {
        await connection?.close();
      }
    },
  },
  {
    method: 'POST',
    path: ANDROID_OAUTH_PATH,
    handle: async ({ env, params }) => {
      const result = await env.REGISTRY.getByName('main').cuaAndroidOAuthStart(params.space!);
      if (!result.ok) {
        const status = result.error === 'not_found' ? 404
          : result.error === 'unconfigured' || result.error === 'unavailable' ? 503 : 400;
        return adminJson({ error: result.error }, status);
      }
      return adminJson({ url: result.url });
    },
  },
  { method: 'GET', path: '/admin/cua/grants', handle: async ({ env }) => adminJson(await env.REGISTRY.getByName('main').cuaGrantsList()) },
  {
    method: 'GET',
    path: '/admin/cua/devices',
    handle: async ({ env }) => {
      const registry = env.REGISTRY.getByName('main');
      const [before, threads, setup, androidDevices] = await Promise.all([
        registry.cuaGrantsList(),
        env.BRIDGE.getByName('napcat').threadList(),
        registry.cuaSetupState(),
        registry.cuaAndroidList(),
      ]);
      const view = await cuaDirectory(env);
      const ids = [...view.devices.map(row => row.id), ...androidDevices.map(d => d.space)];
      const names: Record<string, string> = await registry.cuaNames(ids, view.revision);
      const after = await registry.cuaGrantsList();
      if (before.revision !== after.revision) throw new HttpError(409, 'conflict');
      const scopesByDevice = new Map<string, string[]>();
      for (const grant of after.grants) {
        for (const id of grant.spaces) {
          const scopes = scopesByDevice.get(id);
          if (scopes) scopes.push(grant.scope);
          else scopesByDevice.set(id, [grant.scope]);
        }
      }
      const bridgeUrl = new URL('/mcp/reverse/cua', publicOrigin(env.PUBLIC_ORIGIN));
      bridgeUrl.protocol = 'wss:';
      const desktopCards = view.devices.map(row => {
        const alias = deviceAlias(names, row.id);
        return { ...row, defaultName: row.name, alias, name: alias ?? row.name, scopes: scopesByDevice.get(row.id) ?? [] };
      });
      const androidCards = androidDevices.map(dev => {
        const alias = deviceAlias(names, dev.space);
        return {
          id: dev.space,
          name: alias ?? dev.name,
          defaultName: dev.name,
          alias,
          os: 'android',
          status: dev.ready ? 'ready' : !dev.enabled ? 'disabled' : 'auth_required',
          scopes: scopesByDevice.get(dev.space) ?? [],
          arc: {
            url: dev.url,
            auth: dev.auth,
            ...(dev.scope ? { scope: dev.scope } : {}),
            enabled: dev.enabled,
            revision: dev.revision,
            credentialSet: dev.credentialSet,
            ready: dev.ready,
            ...(dev.oauthStatus ? { oauthStatus: dev.oauthStatus } : {}),
          },
        };
      });
      return adminJson({
        setup,
        bridgeUrl: bridgeUrl.href,
        configured: view.configured,
        enabled: view.enabled,
        online: view.online,
        available: view.available || androidDevices.some(d => d.enabled),
        error: view.error,
        tools: view.tools,
        ...after,
        devices: [...desktopCards, ...androidCards],
        threads: threads.filter(row => Check(CuaScope, row.key)).map(({ key, name }) => ({ key, name })),
      });
    },
  },
  {
    method: 'PUT',
    path: '/admin/cua/name',
    handle: async ({ env, request }) => {
      const input = await readAdminBody(request, CuaNameInput, { maxBytes: 2048 });
      const registry = env.REGISTRY.getByName('main');
      let verifiedRevision: string | undefined;
      if (input.space.startsWith('android:')) {
        const dev = await registry.cuaAndroidGet(input.space);
        if (!dev || !dev.enabled) throw new HttpError(400, 'unknown_space');
        verifiedRevision = dev.revision;
      } else {
        const view = await cuaDirectory(env);
        if (!view.available || !view.revision) throw new HttpError(503, 'cua_directory_unavailable');
        if (!view.devices.some(device => device.id === input.space)) throw new HttpError(400, 'unknown_space');
        verifiedRevision = view.revision;
      }
      const result = await registry.cuaRename(input, verifiedRevision);
      if (result.status !== 'ok') throw new HttpError(result.status === 'conflict' ? 409 : 400, result.status);
      return adminJson({ name: result.name });
    },
  },
  {
    method: 'PUT',
    path: '/admin/cua/capabilities',
    handle: async ({ env, request }) => {
      const input = await readAdminBody(request, CuaCapsInput, { maxBytes: 4096 });
      return adminJson(await setCuaScopeCaps(env, input));
    },
  },
  {
    method: 'PUT',
    path: '/admin/cua/grants',
    handle: async ({ env, request }) => {
      const input = await readAdminBody(request, CuaGrantInput, { maxBytes: 32768 });
      return adminJson(await setCuaScopeGrants(env, input));
    },
  },
  {
    method: 'PUT',
    path: '/admin/cua/device-grants',
    handle: async ({ env, request }) => {
      const input = await readAdminBody(request, CuaDeviceGrantInput, { maxBytes: 32768 });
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
      return adminJson({ revision: result.revision, grants: result.grants });
    },
  },
];
