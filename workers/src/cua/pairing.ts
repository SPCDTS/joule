import { createHmac, randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { CUA_MAC_JOIN, CUA_WINDOWS_JOIN } from '../admin/app.generated';
import { secretsEqual } from '../auth';
import type { Env } from '../env';
import { connectionDigest, MCP_CONFIG, publicOrigin, serverDigest } from '../mcp/config';
import { McpConnection, ReverseTransport } from '../mcp/transport';
import { sha256Hex } from '../shared/hash';
import { adminJson, API_HEADERS, HttpError } from '../shared/http';

const ttl = 10 * 60_000, hex = Type.String({ pattern: '^[a-f0-9]{64}$' });
const claimResult = Type.Object({ status: Type.Literal('ok'), machineId: Type.String({ pattern: '^paired-[1-9][0-9]{0,3}$' }), relay: Type.String({ maxLength: 300 }), registration: hex, deviceToken: hex });
function signature(env: Env, payload: string) {
  if (!env.OAUTH_STORE_KEY || !/^[a-f0-9]{64}$/i.test(env.OAUTH_STORE_KEY)) throw new HttpError(503, 'pairing_unavailable');
  return createHmac('sha256', Buffer.from(env.OAUTH_STORE_KEY, 'hex')).update('cua-pair-v1\n' + publicOrigin(env.PUBLIC_ORIGIN) + '\n' + payload).digest('hex');
}
function verifyTicket(env: Env, request: Request) {
  const parts = /^Bearer ([a-f0-9-]{36})\.(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(request.headers.get('Authorization') ?? ''), client = request.headers.get('X-Cua-Client') ?? '';
  if (!parts || !/^[a-f0-9]{64}$/.test(client)) throw new HttpError(401, 'invalid_pairing');
  const [, invitation, end, revision, mac] = parts, expires = Number(end);
  if (Date.now() >= expires || expires > Date.now() + ttl || !secretsEqual(signature(env, [invitation, end, revision].join('.')), mac!)) throw new HttpError(401, 'invalid_pairing');
  return { invitation: invitation!, revision: revision!, client: sha256Hex(client) };
}
async function current(env: Env) {
  const config = await env.REGISTRY.getByName('main').mcpConfig(), server = config.servers.find(s => s.id === 'cua' && s.enabled && s.transport.kind === 'reverse-websocket' && s.credential.kind === 'managed');
  if (!config.enabled || !server) throw new HttpError(503, 'pairing_unavailable');
  return server;
}
async function control(env: Env, digest: string, params: Record<string, string>) {
  const signal = AbortSignal.timeout(5000), transport = new ReverseTransport(env, digest, 4096, signal), id = randomUUID(), reply = Promise.withResolvers<Record<string, unknown>>();
  const unavailable = () => reply.reject(new HttpError(503, 'pairing_unavailable'));
  transport.onmessage = msg => ('id' in msg && msg.id === id && 'result' in msg) ? reply.resolve(msg.result) : unavailable();
  transport.onerror = unavailable; transport.onclose = unavailable; signal.addEventListener('abort', unavailable, { once: true });
  try {
    const [, result] = await Promise.all([(async () => { await transport.start(); if (signal.aborted) { await transport.close(); signal.throwIfAborted(); } await transport.send({ jsonrpc: '2.0', id, method: 'joule/cua/pair', params }); })(), reply.promise]);
    if (result.status === 'full') throw new HttpError(409, 'pairing_full');
    if (result.status === 'used') throw new HttpError(409, 'pairing_used');
    return result;
  } catch (error) { if (error instanceof HttpError) throw error; throw new HttpError(503, 'pairing_unavailable'); }
  finally { signal.removeEventListener('abort', unavailable); await transport.close(); }
}
export type IssuedPairing = { ticket: string; expires: number; origin: string };
export async function issuePairingTicket(env: Env): Promise<IssuedPairing> {
  const server = await current(env), revision = serverDigest(server);
  if ((await control(env, connectionDigest(server), { action: 'ready' })).status !== 'ready') throw new HttpError(503, 'pairing_unavailable');
  if (!await env.REGISTRY.getByName('main').mcpServerCurrent('cua', revision)) throw new HttpError(409, 'conflict');
  const expires = Date.now() + ttl, payload = [randomUUID(), expires, revision].join('.');
  return { ticket: payload + '.' + signature(env, payload), expires, origin: publicOrigin(env.PUBLIC_ORIGIN) };
}
export const issuePairing = async (env: Env) => adminJson(await issuePairingTicket(env));
export function buildPairingPayload(platform: 'mac' | 'windows', issued: IssuedPairing) {
  const command = platform === 'windows'
    ? `$p = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + '.ps1'); try { Invoke-WebRequest -ErrorAction Stop -UseBasicParsing '${issued.origin}/cua/join/windows.ps1' -OutFile $p; & $p '${issued.origin}' '${issued.ticket}' } finally { Remove-Item -LiteralPath $p -ErrorAction SilentlyContinue }`
    : `(p=$(mktemp) || exit 1; trap 'rm -f "$p"' EXIT; curl -fsS '${issued.origin}/cua/join/mac.sh' -o "$p" && /bin/bash "$p" '${issued.origin}' '${issued.ticket}')`;
  return { platform, qrFormat: 'command' as const, claimUrl: `${issued.origin}/cua/join/claim`, qrText: command, command };
}
export async function devicePairing(request: Request, env: Env) {
  const url = new URL(request.url);
  if (url.search) return adminJson({ error: 'invalid_request' }, 400);
  if (request.method === 'GET' && (url.pathname === '/cua/join/mac.sh' || url.pathname === '/cua/join/windows.ps1')) return new Response(url.pathname.endsWith('.sh') ? CUA_MAC_JOIN : CUA_WINDOWS_JOIN, { headers: { ...API_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });
  if (request.method !== 'POST' || url.pathname !== '/cua/join/claim') return adminJson({ error: 'not_found' }, 404);
  try {
    const { invitation, revision, client } = verifyTicket(env, request), server = await current(env);
    if (serverDigest(server) !== revision) throw new HttpError(401, 'invalid_pairing');
    const result = await control(env, connectionDigest(server), { action: 'claim', invitation, client });
    if (!Check(claimResult, result) || new URL(result.relay).protocol !== 'wss:' || new URL(result.relay).origin !== result.relay) throw new HttpError(503, 'pairing_unavailable');
    if (!await env.REGISTRY.getByName('main').mcpServerCurrent('cua', revision)) throw new HttpError(409, 'conflict');
    return new Response([result.relay, result.machineId, result.registration, result.deviceToken].join('\n') + '\n', { headers: { ...API_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });
  } catch (error) { return error instanceof HttpError ? adminJson({ error: error.code }, error.status) : adminJson({ error: 'pairing_unavailable' }, 503); }
}
export async function finishCuaSetup(env: Env) {
  const registry = env.REGISTRY.getByName('main'), pending = await registry.cuaPendingSetup();
  if (!pending || !await env.BRIDGE.getByName('mcp-reverse:' + connectionDigest(pending.server)).reverseOnline()) return;
  const signal = AbortSignal.timeout(MCP_CONFIG.limits.connectMs);
  let connection: McpConnection | undefined, activated = false;
  try {
    connection = await McpConnection.open(pending.server, env, MCP_CONFIG.limits, signal, () => {});
    activated = await registry.cuaFinishSetup(pending.revision, await connection.listTools(signal));
  } catch { return; } finally { await connection?.close(); }
  if (activated) { const owner = env.THREAD.getByName('owner'); await owner.recordMcpChange({ action: 'activate', server: 'cua' }); await owner.refreshMcp(); }
}
