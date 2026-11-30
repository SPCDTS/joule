import { createServer } from 'node:http';
import { realpathSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { android, obj } from './native.mjs';
const space = { type: 'string', pattern: '^android:[a-z0-9-]{1,48}$' };
const tool = (name, description, props, readOnlyHint) => ({
  name,
  description,
  inputSchema: {
    type: 'object',
    properties: props,
    required: Object.keys(props),
    additionalProperties: false,
  },
  annotations: { readOnlyHint },
});
const tools = [
  tool(
    'list_devices',
    'List online Android devices visible to this caller.',
    {},
    true,
  ),
  tool(
    'list_tools',
    'Discover granted native MCP tools, including input/output schemas and annotations.',
    { space },
    true,
  ),
  tool(
    'call_tool',
    'Call one granted native ARC method. Do not retry an uncertain outcome.',
    {
      space,
      tool: { type: 'string' },
      arguments: { type: 'object', additionalProperties: true },
    },
    false,
  ),
];
export function serveReverse(ws, backend, clock = globalThis) {
  const sessions = new Map();
  const send = (id, m) => {
    if (!ended && ws.readyState === 1)
      ws.send(JSON.stringify({ session: id, message: m }));
  };
  let ended = false, awaitingPong = false;
  const retire = () => {
    ended = true;
    clock.clearInterval(beat);
    sessions.clear(); // Discard delivery routes, never replay an in-flight native call.
  };
  const beat = clock.setInterval(() => {
    if (ended || ws.readyState !== 1) return;
    if (awaitingPong) { retire(); ws.terminate(); return; }
    awaitingPong = true;
    ws.send('ping');
  }, 25000);
  ws.once('close', retire);
  ws.on('message', async (data, binary) => {
    let session, id, dispatchSession;
    try {
      if (binary) throw Error();
      if (ended) return;
      if (data.toString() === 'pong') { awaitingPong = false; return; }
      const f = JSON.parse(data);
      session = f.session;
      if (typeof session !== 'string' || !/^[0-9a-f-]{36}$/.test(session))
        throw Error();
      if (f.close === true) {
        sessions.delete(session);
        return;
      }
      const m = f.message;
      if (m?.jsonrpc !== '2.0') throw Error();
      id = m.id;
      const s = sessions.get(session);
      const result = (value) =>
        send(session, { jsonrpc: '2.0', id, result: value });
      if (m.method === 'joule/android/pair' && !s && id !== undefined) {
        result(backend.control(m.params));
        return;
      }
      if (
        m.method === 'initialize' &&
        !s &&
        sessions.size < 32 &&
        id !== undefined
      ) {
        sessions.set(session, { ready: false, pending: new Map() });
        result({
          protocolVersion: ['2025-11-25', '2025-06-18', '2025-03-26'].includes(
            m.params?.protocolVersion,
          )
            ? m.params.protocolVersion
            : '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'android', version: '1' },
        });
        return;
      }
      if (!s) throw Error();
      if (m.method === 'notifications/initialized') {
        s.ready = true;
        return;
      }
      if (m.method === 'notifications/cancelled') {
        // Standard MCP cancellation applies to ONE request, never another device on this session.
        // Suppress delivery but retain its slot until the actual native call finishes.
        const pending = s.pending.get(m.params?.requestId);
        if (pending) pending.cancelled = true;
        return;
      }
      if (id === undefined) return;
      if (m.method === 'ping') {
        result({});
        return;
      }
      if (!s.ready) throw Error();
      if (m.method === 'tools/list') {
        result({ tools });
        return;
      }
      if (m.method !== 'tools/call' || s.pending.size >= 8 || s.pending.has(id)) throw Error();
      dispatchSession = s;
      const pending = { cancelled: false };
      s.pending.set(id,pending);
      try {
        const out = await backend.invoke(
          m.params?._meta?.['joule/caller']?.scope,
          m.params?.name,
          m.params?.arguments ?? {},
        );
        if (sessions.get(session) === s && !pending.cancelled) result(out);
      } catch(error) {
        if (!pending.cancelled) throw error;
      } finally {
        s.pending.delete(id);
      }
    } catch {
      if (dispatchSession && sessions.get(session) !== dispatchSession) return;
      if (session && id !== undefined)
        send(session, {
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: 'denied_or_outcome_unknown' },
        });
      else ws.terminate();
    }
  });
}
async function main() {
  const env = process.env,
    relay = new URL(env.ANDROID_RELAY_URL),
    reverse = new URL(env.ANDROID_REVERSE_URL);
  for (const u of [relay, reverse])
    if (u.protocol !== 'wss:' || u.search || u.hash || u.username || u.password)
      throw Error();
  if (
    relay.pathname !== '/relay/v1/connect' ||
    reverse.pathname !== '/mcp/reverse/android'
  )
    throw Error();
  const port = Number(env.ANDROID_PORT || 18876);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error();
  const http = createServer((_, r) => {
    r.writeHead(404);
    r.end();
  });
  const backend = android({
    http,
    state: env.STATE_DIRECTORY,
    policyFile: env.ANDROID_POLICY,
    review: JSON.parse(readFileSync(new URL('./review.json', import.meta.url))),
    space: env.ANDROID_SPACE,
    maxDevices: Number(env.ANDROID_MAX_DEVICES ?? 1),
    relay: relay.href,
  });
  const token = readFileSync(
    join(env.CREDENTIALS_DIRECTORY, 'reverse-token'),
    'utf8',
  ).trim();
  http.listen(port, '127.0.0.1');
  await once(http, 'listening');
  const ws = new WebSocket(reverse, {
    headers: { Authorization: 'Bearer ' + token },
    maxPayload: 1024 * 1024,
    handshakeTimeout: 10000,
    perMessageDeflate: false,
    followRedirects: false,
  });
  try {
    await once(ws, 'open');
    serveReverse(ws, backend);
    await once(ws, 'close');
  } finally {
    backend.close();
    ws.terminate();
    http.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
)
  main().catch(() => {
    console.error('Android service unavailable');
    process.exitCode = 1;
  });
