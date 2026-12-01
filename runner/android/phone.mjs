import {
  existsSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  lstatSync,
  openSync,
  fstatSync,
  closeSync,
  constants,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  generateKeyPairSync,
  createPrivateKey,
  createPublicKey,
  sign,
} from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import jsQR from 'jsqr';
import pngjs from 'pngjs';
export function decodeQR(bytes) {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 33 ||
    bytes.length > 2 * 1024 * 1024 ||
    bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  )
    throw Error('invalid_png');
  const h = bytes.readUInt32BE(20),
    w = bytes.readUInt32BE(16);
  if (!w || !h || h > 1536 || w > 1536 || bytes[28] !== 0) throw Error('qr_image_too_large');
  const img = pngjs.PNG.sync.read(bytes),
    code = jsQR(new Uint8ClampedArray(img.data), w, h);
  if (!code || code.data.length > 2048) throw Error('qr_decode_failed');
  return JSON.parse(code.data);
}
function readQR(path) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = fstatSync(fd);
    if (
      !s.isFile() ||
      s.uid !== process.getuid() ||
      s.size > 2 * 1024 * 1024 ||
      s.nlink !== 1
    )
      throw Error('invalid_qr_file');
    return decodeQR(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}
const protocol = 'joule-android-v1';
function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (statSync(dir).mode & 0o077) throw Error('state_dir_insecure');
}
function validHttpsOrigin(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return false;
  try { return new URL(value).origin === value; } catch { return false; }
}
function validWssOrigin(value) {
  if (typeof value !== 'string' || !value.startsWith('wss://')) return false;
  try { return new URL(value).origin === value; } catch { return false; }
}
export async function claim(q, { dir, origin, relayOrigin, request = fetch }) {
  privateDir(dir);
  const now = Date.now();
  if (!validHttpsOrigin(origin)) throw Error('invalid_owner_origin');
  if (!validWssOrigin(relayOrigin)) throw Error('invalid_relay_origin');
  if (existsSync(join(dir, 'route.json'))) throw Error('already_enrolled');
  if (
    !q ||
    q.v !== 1 ||
    q.origin !== origin ||
    q.claimUrl !== origin + '/cua/join/android/claim' ||
    typeof q.ticket !== 'string' ||
    q.ticket.length > 512 ||
    !Number.isSafeInteger(q.expires)
  )
    throw Error('invalid_qr_payload');
  if (now >= q.expires) throw Error('qr_expired');
  // Tolerate up to 60s clock lag on mobile devices relative to edge Worker time.
  if (q.expires > now + 660000) throw Error('qr_clock_skew');
  const key = join(dir, 'device.pem');
  try {
    writeFileSync(
      key,
      generateKeyPairSync('ed25519').privateKey.export({
        format: 'pem',
        type: 'pkcs8',
      }),
      { flag: 'wx', mode: 0o600 },
    );
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const pk = createPublicKey(createPrivateKey(readFileSync(key)))
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('hex');
  const res = await request(q.claimUrl, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + q.ticket,
      'X-Android-Public-Key': pk,
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw Error('claim_http_' + res.status);
  const b = await res.json();
  if (
    !/^android:[a-z0-9-]{1,48}$/.test(b.space) ||
    b.relay !== relayOrigin + '/relay/v1/connect'
  )
    throw Error('invalid_claim_response');
  writeFileSync(
    join(dir, 'route.json'),
    JSON.stringify({ space: b.space, relay: b.relay }),
    { mode: 0o600, flag: 'wx' },
  );
}
export async function connect({ url, space, key, arc, onReady = () => {} }) {
  const tools = await arc.open();
  const ws = new WebSocket(url, protocol, {
    headers: { "X-Joule-Android-Space": space },
    maxPayload: 8 * 1024 * 1024,
    followRedirects: false,
    perMessageDeflate: false,
    rejectUnauthorized: true,
    handshakeTimeout: 8000,
  });
  return phoneLink(ws, { space, key, arc, tools, onReady });
}
// The link owns its own timers and outstanding replies; a new connection never inherits either.
export function phoneLink(ws, { space, key, arc, tools, onReady }, clock = globalThis) {
  const names = new Set(tools.map(t => t.name));
  return new Promise(ok => {
    let stage = 0,
      busy = false;
    let ended = false, timer;
    const stop = () => {
      if (ended) return;
      ended = true;
      clock.clearTimeout(timer);
      ws.terminate();
    };
    const arm = ms => {
      clock.clearTimeout(timer);
      timer = clock.setTimeout(stop, ms);
    };
    arm(10000); // An unauthenticated peer cannot extend the signed handshake.
    const heartbeat = () => { if (!ended && stage === 2) arm(75000); };
    ws.on('ping', heartbeat);
    ws.on('error', stop);
    ws.on('close', () => {
      ended = true;
      clock.clearTimeout(timer);
      ws.off('ping', heartbeat);
      ok();
    });
    ws.on('message', async (b, bin) => {
      try {
        if (ended) return;
        if (bin) throw Error();
        const m = JSON.parse(b);
        if (!stage) {
          if (
            m.type !== 'challenge' ||
            m.space !== space ||
            !/^[a-f0-9]{64}$/.test(m.nonce)
          )
            throw Error();
          stage++;
          ws.send(
            JSON.stringify({
              type: 'hello',
              space,
              sig: sign(
                null,
                Buffer.from(['JOULE-ANDROID/1', space, m.nonce].join('\n')),
                key,
              ).toString('base64'),
              tools,
            }),
          );
          return;
        }
        if (stage === 1) {
          if (m.type !== 'ready') throw Error();
          stage++;
          heartbeat();
          onReady();
          return;
        }
        if (
          m.type !== 'call' ||
          !names.has(m.name) ||
          busy ||
          !/^[a-f0-9]{32}$/.test(m.id)
        )
          throw Error();
        heartbeat();
        busy = true;
        const data = await arc.call(m.name, m.arguments);
        if (!ended && ws.readyState === 1)
          ws.send(JSON.stringify({ type: 'reply', id: m.id, result: data }));
        busy = false;
      } catch {
        stop();
      }
    });
  });
}
// Fixed localhost only. ARC authentication never leaves the phone; do not share its token with the relay.
export function localArc(tokenFile, port = 8080) {
  function token() {
    const fd = openSync(
      tokenFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = fstatSync(fd);
      if (
        !st.isFile() ||
        st.uid !== process.getuid() ||
        st.mode & 0o077 ||
        st.nlink !== 1 ||
        st.size < 1 ||
        st.size > 1024
      )
        throw Error('arc_token_mode_invalid');
      const value = readFileSync(fd, 'utf8').trim();
      if (!value || /[\r\n]/.test(value)) throw Error('arc_token_invalid');
      return value;
    } finally {
      closeSync(fd);
    }
  }
  let seq = 0,
    session,
    version = '2025-11-25';
  const decodeRpcMessage = (method, id, msg) => {
    if (msg?.id !== id || msg.jsonrpc !== '2.0') return;
    if ('result' in msg && msg.result !== undefined) return msg.result;
    if (msg.error && method === 'tools/call') {
      return { isError: true, content: [{ type: 'text', text: String(msg.error?.message || 'arc_error').slice(0, 500) }] };
    }
    throw Error('arc_rpc_error');
  };
  const parseSseData = (frame) => {
    const data = frame
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n');
    return data ? JSON.parse(data) : undefined;
  };
  async function rpc(method, params, note = false) {
    const id = ++seq,
      res = await fetch('http://127.0.0.1:' + port + '/mcp', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(45000),
        headers: {
          Authorization: 'Bearer ' + token(),
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': version,
          ...(session ? { 'Mcp-Session-Id': session } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          ...(note ? {} : { id }),
          method,
          params,
        }),
      });
    if (method === 'initialize') session = res.headers.get('mcp-session-id');
    if (note && [200, 202, 204].includes(res.status)) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    if (!res.ok) throw Error('arc_http_' + res.status);
    let bytes = 0,
      buffer = '';
    const decoder = new TextDecoder();
    const sse = res.headers
      .get('content-type')
      ?.startsWith('text/event-stream');
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > 7 * 1024 * 1024) throw Error('arc_response_too_large');
      buffer += decoder.decode(chunk, { stream: true });
      if (sse) {
        let end;
        while ((end = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, end.index);
          buffer = buffer.slice(end.index + end[0].length);
          const msg = parseSseData(frame);
          if (msg) {
            const decoded = decodeRpcMessage(method, id, msg);
            if (decoded !== undefined) return decoded;
          }
        }
      }
    }
    const tail = buffer + decoder.decode();
    if (sse) {
      for (const frame of tail.split(/\r?\n\r?\n/)) {
        const msg = parseSseData(frame);
        if (msg) {
          const decoded = decodeRpcMessage(method, id, msg);
          if (decoded !== undefined) return decoded;
        }
      }
      throw Error('arc_sse_incomplete');
    }
    const decoded = decodeRpcMessage(method, id, JSON.parse(tail));
    if (decoded === undefined) throw Error('arc_rpc_mismatch');
    return decoded;
  }
  return {
    async open() {
      const init = await rpc('initialize', {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: 'joule-android', version: '1' },
      });
      if (
        !init.capabilities?.tools ||
        !['2025-03-26', '2025-06-18', '2025-11-25'].includes(
          init.protocolVersion,
        )
      )
        throw Error('arc_incompatible_protocol');
      version = init.protocolVersion;
      await rpc('notifications/initialized', {}, true);
      let cursor;
      const out = [],
        seen = new Set();
      do {
        const r = await rpc('tools/list', cursor ? { cursor } : {});
        if (!Array.isArray(r.tools) || seen.has(cursor) || seen.size >= 64)
          throw Error('arc_tools_list_invalid');
        seen.add(cursor);
        out.push(...r.tools);
        cursor = r.nextCursor;
        if (out.length > 256) throw Error('arc_too_many_tools');
      } while (cursor);
      return out;
    },
    call: (name, args) => rpc('tools/call', { name, arguments: args }),
  };
}
async function main() {
  process.umask(0o077);
  const dir = join(process.env.HOME, '.joule-android');
  if (process.argv[2] !== 'check-file') privateDir(dir);
  const options = {
    dir,
    origin: process.env.JOULE_OWNER_ORIGIN,
    relayOrigin: process.env.JOULE_RELAY_ORIGIN,
  };
  if (['enroll-file', 'check-file'].includes(process.argv[2])) {
    const file = process.argv[3],
      downloads = join(process.env.HOME, 'downloads');
    if (
      !file ||
      file.includes('..') ||
      !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}\.png$/i.test(file) ||
      !lstatSync(downloads).isDirectory()
    )
      throw Error('invalid_png_filename');
    const qr = readQR(join(downloads, file));
    if (process.argv[2] === 'check-file') {
      if (
        qr.v !== 1 ||
        qr.probe !== 'joule-android-preflight' ||
        Object.keys(qr).length !== 2
      )
        throw Error('invalid_preflight_qr');
      console.log('Sample verified; no claim attempted');
      return;
    }
    await claim(qr, options);
    return;
  }
  if (process.argv[2] === 'enroll') {
    const tmp = mkdtempSync(join(dir, 'qr-'));
    try {
      const png = join(tmp, 'input.png');
      execFileSync('termux-storage-get', [png], {
        stdio: 'ignore',
        timeout: 120000,
      });
      if (statSync(png).size > 2 * 1024 * 1024) throw Error('qr_image_too_large');
      await claim(readQR(png), options);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    return;
  }
  if (process.argv[2] !== 'run') throw Error('unsupported_command');
  const defaultCache = join(process.env.HOME, '.arc-lan-auth-v1');
  if (!process.env.ARC_TOKEN_FILE) {
    const d = lstatSync(defaultCache);
    if (
      !d.isDirectory() ||
      d.uid !== process.getuid() ||
      (d.mode & 0o777) !== 0o700
    )
      throw Error('arc_cache_dir_insecure');
  }
  const rawPort = process.env.ARC_PORT;
  const arcPort = rawPort === undefined || rawPort === '' ? 8080 : Number(rawPort);
  if (!Number.isInteger(arcPort) || arcPort < 1024 || arcPort > 65535) throw Error('invalid_arc_port');
  const route = JSON.parse(readFileSync(join(dir, 'route.json'))),
    key = createPrivateKey(readFileSync(join(dir, 'device.pem')));
  if (
    !validWssOrigin(process.env.JOULE_RELAY_ORIGIN) ||
    !route.relay.startsWith('wss://') ||
    route.relay !== process.env.JOULE_RELAY_ORIGIN + '/relay/v1/connect'
  )
    throw Error('invalid_relay_origin');
  let backoffMs = 2000;
  for (;;) {
    try {
      await connect({
        url: route.relay,
        space: route.space,
        key,
        arc: localArc(
          process.env.ARC_TOKEN_FILE ||
            join(process.env.HOME, '.arc-lan-auth-v1', 'arc.key'),
          arcPort,
        ),
        onReady: () => { backoffMs = 2000; },
      });
    } catch {}
    await new Promise((r) => setTimeout(r, backoffMs + Math.random() * 1000));
    backoffMs = Math.min(30000, backoffMs * 2);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
)
  main().catch((err) => {
    const code = typeof err?.message === 'string' && /^[a-z0-9_]{1,48}$/.test(err.message) ? err.message : 'error';
    console.error(
      'Android operation failed (' + code + '); do not replay enrollment automatically',
    );
    process.exitCode = 1;
  });
