import { createHmac, randomUUID } from 'node:crypto';
import { Check } from 'typebox/value';
import { Type } from 'typebox';
import { adminJson, API_HEADERS, HttpError } from '../admin/http';
import { CUA_MAC_JOIN, CUA_WINDOWS_JOIN } from '../admin/app.generated';
import { secretsEqual } from '../auth';
import type { Env } from '../env';
import { publicOrigin } from '../mcp/config';
import { connectionDigest, serverDigest } from '../mcp/names';
import { ReverseTransport } from '../mcp/transport-reverse';
import { sha256Hex } from '../shared/hash';

const ttl = 10 * 60_000;
const hex = Type.String({pattern:'^[a-f0-9]{64}$'});
const claimResult = Type.Object({status:Type.Literal('ok'), machineId:Type.String({pattern:'^paired-[1-9][0-9]{0,3}$'}),
  relay:Type.String({maxLength:300}), registration:hex, deviceToken:hex});

type Audience = 'cua' | 'android';
function signature(env: Env, payload: string, audience: Audience) {
  if (!env.OAUTH_STORE_KEY || !/^[a-f0-9]{64}$/i.test(env.OAUTH_STORE_KEY)) throw new HttpError(503,'pairing_unavailable');
  return createHmac('sha256',Buffer.from(env.OAUTH_STORE_KEY,'hex')).update(audience+'-pair-v1\n'+publicOrigin(env.PUBLIC_ORIGIN)+'\n'+payload).digest('hex');
}
function verifyTicket(env: Env, request: Request, audience: Audience) {
  const parts = /^Bearer ([a-f0-9-]{36})\.(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(request.headers.get('Authorization') ?? '');
  const client = request.headers.get(audience === 'android' ? 'X-Android-Public-Key' : 'X-Cua-Client') ?? '';
  if (!parts || !/^[a-f0-9]{64}$/.test(client)) throw new HttpError(401,'invalid_pairing');
  const [,invitation,end,revision,mac] = parts;
  const expires = Number(end);
  if (Date.now() >= expires || expires > Date.now()+ttl || !secretsEqual(signature(env,[invitation,end,revision].join('.'),audience),mac!))
    throw new HttpError(401,'invalid_pairing');
  return {invitation:invitation!,revision:revision!,client:sha256Hex(client)};
}

async function current(env: Env, audience: Audience) {
  const config = await env.REGISTRY.getByName('main').mcpConfig();
  const server = config.servers.find(s => s.id === audience && s.enabled && s.transport.kind === 'reverse-websocket' && s.credential.kind === 'managed');
  if (!config.enabled || !server) throw new HttpError(503,'pairing_unavailable');
  return server;
}
/** 管理子协议独占短连接，无 MCP 会话，也不经过工具发现、对话或工具结果存储。 */
async function controlOnce(env: Env, digest: string, method: string, params: Record<string,string>): Promise<{ kind: 'ok'; result: Record<string,unknown> } | { kind: 'rpc_error'; error: unknown }> {
  const signal = AbortSignal.timeout(5000);
  const transport = new ReverseTransport(env,digest,4096,signal);
  const id = randomUUID();
  const reply = Promise.withResolvers<{ kind: 'ok'; result: Record<string,unknown> } | { kind: 'rpc_error'; error: unknown }>();
  const unavailable = () => reply.reject(new HttpError(503,'pairing_unavailable'));
  transport.onmessage = msg => {
    if (!('id' in msg) || msg.id !== id) return unavailable();
    if ('result' in msg) return reply.resolve({ kind: 'ok', result: msg.result });
    if ('error' in msg) return reply.resolve({ kind: 'rpc_error', error: msg.error });
    unavailable();
  };
  transport.onerror = unavailable;
  transport.onclose = unavailable;
  signal.addEventListener('abort',unavailable,{once:true});
  try {
    const send = async () => {
      await transport.start();
      if (signal.aborted) { await transport.close(); signal.throwIfAborted(); }
      await transport.send({jsonrpc:'2.0',id,method,params});
    };
    const [,outcome] = await Promise.all([send(),reply.promise]);
    return outcome;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503,'pairing_unavailable');
  } finally {
    signal.removeEventListener('abort',unavailable);
    await transport.close();
  }
}

async function control(env: Env, digest: string, params: Record<string,string>, audience: Audience) {
  let outcome = await controlOnce(env, digest, 'joule/'+audience+'/pair', params);
  if (audience === 'cua' && outcome.kind === 'rpc_error') {
    outcome = await controlOnce(env, digest, 'cs-agent/cua/pair', params);
  }
  if (outcome.kind !== 'ok') throw new HttpError(503,'pairing_unavailable');
  const { result } = outcome;
  if (result.status === 'full') throw new HttpError(409,'pairing_full');
  if (result.status === 'used') throw new HttpError(409,'pairing_used');
  return result;
}

export type CuaPairPlatform = 'android' | 'mac' | 'windows';
export type IssuedPairing = { ticket: string; expires: number; origin: string };
export type PairingPayload =
  | { platform: 'android'; qrFormat: 'json'; claimUrl: string; qrText: string; command?: undefined }
  | { platform: 'mac' | 'windows'; qrFormat: 'command'; claimUrl: string; qrText: string; command: string };

export async function issuePairingTicket(env: Env, audience: Audience = 'cua'): Promise<IssuedPairing> {
  const server = await current(env,audience), revision = serverDigest(server);
  const result = await control(env,connectionDigest(server),{action:'ready'},audience);
  if (result.status !== 'ready') throw new HttpError(503,'pairing_unavailable');
  if (!await env.REGISTRY.getByName('main').mcpServerCurrent(audience,revision)) throw new HttpError(409,'conflict');
  const expires = Date.now()+ttl;
  const payload = [randomUUID(),expires,revision].join('.');
  return {ticket:payload+'.'+signature(env,payload,audience),expires,origin:publicOrigin(env.PUBLIC_ORIGIN)};
}

export async function issuePairing(env: Env) {
  return adminJson(await issuePairingTicket(env));
}

export function buildPairingPayload(platform: CuaPairPlatform, issued: IssuedPairing): PairingPayload {
  const claimUrl = issued.origin + (platform === 'android' ? '/cua/join/android/claim' : '/cua/join/claim');
  if (platform === 'android') {
    return {
      platform,
      qrFormat: 'json',
      claimUrl,
      qrText: JSON.stringify({ v: 1, origin: issued.origin, claimUrl, ticket: issued.ticket, expires: issued.expires }),
    };
  }
  const command = platform === 'windows'
    ? `$p = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + '.ps1'); try { Invoke-WebRequest -ErrorAction Stop -UseBasicParsing '${issued.origin}/cua/join/windows.ps1' -OutFile $p; & $p '${issued.origin}' '${issued.ticket}' } finally { Remove-Item -LiteralPath $p -ErrorAction SilentlyContinue }`
    : `(p=$(mktemp) || exit 1; trap 'rm -f "$p"' EXIT; curl -fsS '${issued.origin}/cua/join/mac.sh' -o "$p" && /bin/bash "$p" '${issued.origin}' '${issued.ticket}')`;
  return { platform, qrFormat: 'command', claimUrl, qrText: command, command };
}

export async function devicePairing(request: Request, env: Env) {
  const url = new URL(request.url);
  if (url.search) return adminJson({error:'invalid_request'},400);
  if (request.method === 'GET' && (url.pathname === '/cua/join/mac.sh' || url.pathname === '/cua/join/windows.ps1')) {
    return new Response(url.pathname.endsWith('.sh') ? CUA_MAC_JOIN : CUA_WINDOWS_JOIN,{headers:{...API_HEADERS,'Content-Type':'text/plain; charset=utf-8'}});
  }
  const audience: Audience = url.pathname === '/cua/join/android/claim' ? 'android' : 'cua';
  if (request.method !== 'POST' || (audience !== 'android' && url.pathname !== '/cua/join/claim')) return adminJson({error:'not_found'},404);
  try {
    const {invitation,revision,client} = verifyTicket(env,request,audience);
    const server = await current(env,audience);
    if (serverDigest(server) !== revision) throw new HttpError(401,'invalid_pairing');
    const publicKey = request.headers.get('X-Android-Public-Key') ?? '';
    if (audience === 'android' && !/^[0-9a-f]{64}$/.test(publicKey)) throw new HttpError(400,'invalid_request');
    const result = await control(env,connectionDigest(server),audience === 'android'
      ? {action:'claim', invitation, publicKey} : {action:'claim',invitation,client},audience);
    if (audience === 'android') {
      if (result.status !== 'ok' || typeof result.space !== 'string' || !/^android:[a-z0-9-]{1,48}$/.test(result.space) || typeof result.relay !== 'string') throw new HttpError(503,'pairing_unavailable');
      const endpoint = new URL(result.relay);
      if (endpoint.protocol !== 'wss:' || endpoint.pathname !== '/relay/v1/connect' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password) throw new HttpError(503,'pairing_unavailable');
      if (!await env.REGISTRY.getByName('main').mcpServerCurrent(audience,revision)) throw new HttpError(409,'conflict');
      return adminJson({v:1,space:result.space,relay:endpoint.href});
    }
    if (!Check(claimResult,result)) throw new HttpError(503,'pairing_unavailable');
    const relay = new URL(result.relay);
    if (relay.protocol !== 'wss:' || relay.origin !== result.relay) throw new HttpError(503,'pairing_unavailable');
    if (!await env.REGISTRY.getByName('main').mcpServerCurrent(audience,revision)) throw new HttpError(409,'conflict');
    return new Response([result.relay,result.machineId,result.registration,result.deviceToken].join('\n')+'\n',
      {headers:{...API_HEADERS,'Content-Type':'text/plain; charset=utf-8'}});
  } catch (error) {
    return error instanceof HttpError ? adminJson({error:error.code},error.status) : adminJson({error:'pairing_unavailable'},503);
  }
}
